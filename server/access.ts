/**
 * The access engine: who may do what to which node. Every file route and MCP tool goes through it.
 *
 * Effective access to a node is the maximum of three sources (internal-docs/architecture.md#access-model):
 *  1. Space role:  personal space owner → manage; group admin → manage, editor → write, viewer → read.
 *  2. Shares on the node or any ancestor, to the user or a group they belong to: editor → write, viewer → read.
 *  3. Visibility of the node or any ancestor: public → view for everyone, internal → view for signed-in users.
 *     With the instance's allowPublicSharing off, public counts as internal.
 * Instance administrators get nothing implicitly. Trashed nodes are handled by callers (normal routes treat them as
 * missing); this module ignores deletion state.
 */
import type { AccessLevel, GroupRole, ShareRole, Visibility } from "../shared/types";
import type { DB } from "./db";
import type { Actor } from "./http";
import { getInstanceSettings } from "./settings-core";
import { groupRolesOf } from "./users-core";

export type Level = 0 | 1 | 2 | 3 | 4;
export const NONE = 0 as const;
export const VIEW = 1 as const;
export const READ = 2 as const;
export const WRITE = 3 as const;
export const MANAGE = 4 as const;

const NAMES: AccessLevel[] = ["none", "view", "read", "write", "manage"];
export const levelName = (level: Level): AccessLevel => NAMES[level]!;
export const levelOf = (name: AccessLevel): Level => NAMES.indexOf(name) as Level;

const GROUP_LEVEL: Record<GroupRole, Level> = { admin: MANAGE, editor: WRITE, viewer: READ };
const SHARE_LEVEL: Record<ShareRole, Level> = { editor: WRITE, viewer: READ };
const VIS_RANK: Record<Visibility, number> = { private: 0, internal: 1, public: 2 };
const VIS_BY_RANK: Visibility[] = ["private", "internal", "public"];

const max = (...levels: Level[]): Level => Math.max(...levels) as Level;

export interface NodeRow {
  seq: number;
  id: string;
  space_id: string;
  parent_id: string | null;
  kind: "file" | "folder";
  name: string;
  name_key: string;
  path: string;
  depth: number;
  visibility: Visibility;
  current_version_id: string | null;
  size: number;
  mime_type: string | null;
  created_by: string | null;
  created_at: string;
  updated_by: string | null;
  updated_at: string;
  deleted_at: string | null;
  deleted_by: string | null;
  trash_root_id: string | null;
}

export interface SpaceRow {
  id: string;
  kind: "personal" | "group";
  user_id: string | null;
  group_id: string | null;
  quota_bytes: number | null;
  used_bytes: number;
  created_at: string;
}

export function getNode(db: DB, id: string): NodeRow | null {
  return (db.query("SELECT * FROM nodes WHERE id = ?").get(id) as NodeRow | null) ?? null;
}

export function getSpace(db: DB, id: string): SpaceRow | null {
  return (db.query("SELECT * FROM spaces WHERE id = ?").get(id) as SpaceRow | null) ?? null;
}

/** IDs in a materialized path, outermost first; the node itself is last. */
export function pathIds(path: string): string[] {
  return path.split("/").filter(Boolean);
}

/** Whether `path` is `ancestorPath` or inside it. */
export function isWithin(path: string, ancestorPath: string): boolean {
  return path.startsWith(ancestorPath);
}

/** Who is asking: a user (with group roles) or an anonymous visitor. */
export interface Principal {
  userId: string | null;
  groupRoles: Map<string, GroupRole>;
}

export const ANONYMOUS: Principal = { userId: null, groupRoles: new Map() };

export function principalOf(db: DB, current: Actor): Principal {
  if (current.kind !== "user") return ANONYMOUS;
  current.groupRoles ??= groupRolesOf(db, current.user.id);
  return { userId: current.user.id, groupRoles: current.groupRoles };
}

export function spaceLevel(space: SpaceRow, p: Principal): Level {
  if (!p.userId) return NONE;
  if (space.kind === "personal") return space.user_id === p.userId ? MANAGE : NONE;
  const role = p.groupRoles.get(space.group_id!);
  return role ? GROUP_LEVEL[role] : NONE;
}

export interface AccessResult {
  level: Level;
  /** From the space role alone. */
  spaceLevel: Level;
  /** From shares on the node or its ancestors. */
  shareLevel: Level;
  /** From internal/public visibility. */
  visibilityLevel: Level;
  effectiveVisibility: Visibility;
  /**
   * The outermost node from which the caller has any access, or null when access comes from the space role
   * (the space root). Breadcrumbs start here so that inaccessible ancestors are never revealed.
   */
  accessRootId: string | null;
}

function cappedVisibility(db: DB, rank: number): Visibility {
  const allowPublic = getInstanceSettings(db).allowPublicSharing;
  return VIS_BY_RANK[allowPublic ? rank : Math.min(rank, 1)]!;
}

function visibilityLevel(p: Principal, visibility: Visibility): Level {
  if (visibility === "public") return VIEW;
  if (visibility === "internal" && p.userId) return VIEW;
  return NONE;
}

/** Share grants on `nodeIds` for the principal: node id -> best level. */
function shareGrants(db: DB, p: Principal, nodeIds: string[]): Map<string, Level> {
  const grants = new Map<string, Level>();
  if (!p.userId || nodeIds.length === 0) return grants;
  const groups = [...p.groupRoles.keys()];
  const nodeMarks = nodeIds.map(() => "?").join(",");
  const groupClause = groups.length ? ` OR group_id IN (${groups.map(() => "?").join(",")})` : "";
  const rows = db
    .query(`SELECT node_id, role FROM shares WHERE node_id IN (${nodeMarks}) AND (user_id = ?${groupClause})`)
    .all(...nodeIds, p.userId, ...groups) as { node_id: string; role: ShareRole }[];
  for (const row of rows) grants.set(row.node_id, max(grants.get(row.node_id) ?? NONE, SHARE_LEVEL[row.role]));
  return grants;
}

/** Full access computation for one node (one query for ancestor visibility, one for shares). */
export function nodeAccess(db: DB, p: Principal, node: NodeRow, space?: SpaceRow): AccessResult {
  const ids = pathIds(node.path);
  const sp = space ?? getSpace(db, node.space_id)!;
  const sLevel = spaceLevel(sp, p);
  const vis = new Map(
    (db.query(`SELECT id, visibility FROM nodes WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as { id: string; visibility: Visibility }[]).map((r) => [r.id, r.visibility]),
  );
  vis.set(node.id, node.visibility);
  const grants = shareGrants(db, p, ids);
  let rank = 0;
  let shareLvl: Level = NONE;
  let accessRootId: string | null = null;
  for (const id of ids) {
    rank = Math.max(rank, VIS_RANK[vis.get(id) ?? "private"]);
    shareLvl = max(shareLvl, grants.get(id) ?? NONE);
    if (accessRootId === null && sLevel === NONE && (shareLvl > NONE || visibilityLevel(p, cappedVisibility(db, rank)) > NONE)) accessRootId = id;
  }
  const effectiveVisibility = cappedVisibility(db, rank);
  const vLevel = visibilityLevel(p, effectiveVisibility);
  return {
    level: max(sLevel, shareLvl, vLevel),
    spaceLevel: sLevel,
    shareLevel: shareLvl,
    visibilityLevel: vLevel,
    effectiveVisibility,
    accessRootId: sLevel > NONE ? null : accessRootId,
  };
}

/**
 * Access for the children of a folder (or of a space root when parent is null), given the parent's access.
 * Children inherit the parent's access and may add their own shares and visibility.
 */
export function childrenAccess(
  db: DB,
  p: Principal,
  parent: { level: Level; spaceLevel: Level; shareLevel: Level; effectiveVisibility: Visibility; accessRootId: string | null },
  children: NodeRow[],
): Map<string, AccessResult> {
  const grants = shareGrants(
    db,
    p,
    children.map((c) => c.id),
  );
  const parentRank = VIS_RANK[parent.effectiveVisibility];
  const result = new Map<string, AccessResult>();
  for (const child of children) {
    const effectiveVisibility = cappedVisibility(db, Math.max(parentRank, VIS_RANK[child.visibility]));
    const vLevel = visibilityLevel(p, effectiveVisibility);
    const shareLvl = max(parent.shareLevel, grants.get(child.id) ?? NONE);
    const level = max(parent.spaceLevel, shareLvl, vLevel);
    result.set(child.id, {
      level,
      spaceLevel: parent.spaceLevel,
      shareLevel: shareLvl,
      visibilityLevel: vLevel,
      effectiveVisibility,
      accessRootId: parent.spaceLevel > NONE ? null : parent.level > NONE ? parent.accessRootId : level > NONE ? child.id : null,
    });
  }
  return result;
}

/** Access to a space root (listing its top level), as a parent for childrenAccess. */
export function spaceRootAccess(space: SpaceRow, p: Principal) {
  const level = spaceLevel(space, p);
  return { level, spaceLevel: level, shareLevel: NONE as Level, effectiveVisibility: "private" as Visibility, accessRootId: null };
}

/** Spaces where the principal has a role: their personal space and their groups' spaces. */
export function memberSpaces(db: DB, p: Principal): SpaceRow[] {
  if (!p.userId) return [];
  const groups = [...p.groupRoles.keys()];
  const groupClause = groups.length ? ` OR group_id IN (${groups.map(() => "?").join(",")})` : "";
  return db.query(`SELECT * FROM spaces WHERE user_id = ?${groupClause}`).all(p.userId, ...groups) as SpaceRow[];
}

/** Above this many access roots the filters fall back to per-row subqueries instead of one path range per root. */
const MAX_RANGE_ROOTS = 300;

type Filter = { sql: string; params: (string | number)[] };

/** Keeps only paths that are not inside another path of the list (the topmost subtree roots). */
export function topmostPaths(paths: string[]): string[] {
  const sorted = [...new Set(paths)].sort();
  const out: string[] = [];
  for (const path of sorted) {
    const last = out[out.length - 1];
    if (last === undefined || !path.startsWith(last)) out.push(path);
  }
  return out;
}

/** Paths of the nodes shared with the principal (directly or through a group). */
function sharedRootPaths(db: DB, p: Principal): string[] {
  const groups = [...p.groupRoles.keys()];
  const groupClause = groups.length ? ` OR s.group_id IN (${groups.map(() => "?").join(",")})` : "";
  return (db.query(`SELECT n.path FROM shares s JOIN nodes n ON n.id = s.node_id WHERE s.user_id = ?${groupClause}`).all(p.userId!, ...groups) as { path: string }[]).map((r) => r.path);
}

/** Paths of the nodes whose own visibility is one of `visibilities` (via the partial index on non-private nodes). */
function visibleRootPaths(db: DB, visibilities: Visibility[]): string[] {
  return (db.query(`SELECT path FROM nodes WHERE visibility != 'private' AND visibility IN (${visibilities.map(() => "?").join(",")})`).all(...visibilities) as { path: string }[]).map((r) => r.path);
}

/** `(alias.path >= ? AND alias.path < ?)` for each root: an indexable test for "inside one of these subtrees". */
function rangeFilter(alias: string, roots: string[]): Filter {
  return {
    sql: roots.map(() => `(${alias}.path >= ? AND ${alias}.path < ?)`).join(" OR "),
    params: roots.flatMap((path) => [path, `${path.slice(0, -1)}0`]),
  };
}

/**
 * A SQL condition (for a nodes alias) that is true exactly when the principal has at least view access: they are in
 * the node's space, or the node lies inside a subtree shared with them, or inside a subtree made internal/public.
 * Used to filter search results and listings in SQL. Deletion state is not checked here.
 *
 * Shares and visible subtrees are resolved to their path prefixes once, so the condition becomes a handful of path
 * range tests that SQLite can evaluate (or drive) with the path index, however large the table is. With very many
 * such roots it falls back to correlated subqueries, which stay correct but cost more per row.
 */
export function accessFilter(db: DB, p: Principal, alias = "n"): Filter {
  const allowPublic = getInstanceSettings(db).allowPublicSharing;
  const visibilities: Visibility[] = p.userId ? ["internal", "public"] : allowPublic ? ["public"] : [];
  const spaces = p.userId ? memberSpaces(db, p).map((s) => s.id) : [];
  const roots = topmostPaths([...(p.userId ? sharedRootPaths(db, p) : []), ...(visibilities.length ? visibleRootPaths(db, visibilities) : [])]);

  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (spaces.length) {
    clauses.push(`${alias}.space_id IN (${spaces.map(() => "?").join(",")})`);
    params.push(...spaces);
  }
  if (roots.length <= MAX_RANGE_ROOTS) {
    if (roots.length) {
      const ranges = rangeFilter(alias, roots);
      clauses.push(`(${ranges.sql})`);
      params.push(...ranges.params);
    }
  } else {
    const groups = [...p.groupRoles.keys()];
    if (p.userId) {
      const groupClause = groups.length ? ` OR s.group_id IN (${groups.map(() => "?").join(",")})` : "";
      clauses.push(`EXISTS (SELECT 1 FROM shares s JOIN nodes sn ON sn.id = s.node_id WHERE (s.user_id = ?${groupClause}) AND substr(${alias}.path, 1, length(sn.path)) = sn.path)`);
      params.push(p.userId, ...groups);
    }
    if (visibilities.length)
      clauses.push(`EXISTS (SELECT 1 FROM nodes vn WHERE vn.visibility != 'private' AND vn.visibility IN (${visibilities.map(() => "?").join(",")}) AND substr(${alias}.path, 1, length(vn.path)) = vn.path)`);
    params.push(...visibilities);
  }
  return clauses.length ? { sql: `(${clauses.join(" OR ")})`, params } : { sql: "0", params: [] };
}

/**
 * Like accessFilter, but only counting the principal's own spaces and shares (not internal/public visibility).
 * Used for "my" views such as recent files, where other people's internal items do not belong.
 */
export function directAccessFilter(db: DB, p: Principal, alias = "n"): Filter {
  if (!p.userId) return { sql: "0", params: [] };
  const spaces = memberSpaces(db, p).map((s) => s.id);
  const roots = topmostPaths(sharedRootPaths(db, p));
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (spaces.length) {
    clauses.push(`${alias}.space_id IN (${spaces.map(() => "?").join(",")})`);
    params.push(...spaces);
  }
  if (roots.length <= MAX_RANGE_ROOTS) {
    if (roots.length) {
      const ranges = rangeFilter(alias, roots);
      clauses.push(`(${ranges.sql})`);
      params.push(...ranges.params);
    }
  } else {
    const groups = [...p.groupRoles.keys()];
    const groupClause = groups.length ? ` OR s.group_id IN (${groups.map(() => "?").join(",")})` : "";
    clauses.push(`EXISTS (SELECT 1 FROM shares s JOIN nodes sn ON sn.id = s.node_id WHERE (s.user_id = ?${groupClause}) AND substr(${alias}.path, 1, length(sn.path)) = sn.path)`);
    params.push(p.userId, ...groups);
  }
  return clauses.length ? { sql: `(${clauses.join(" OR ")})`, params } : { sql: "0", params: [] };
}
