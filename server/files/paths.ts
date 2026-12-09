/**
 * Virtual paths (shared/paths.ts): computing the caller's path to a node, share roots and their labels, and walking
 * names down the tree.
 */
import type { Breadcrumb, ShareRole } from "../../shared/types";
import { MAX_NAME_LENGTH, nameKey, numberedName, splitExtension } from "../../shared/names";
import { type AccessResult, type NodeRow, type Principal, type SpaceRow, getSpace, memberSpaces, pathIds, spaceLevel, NONE } from "../access";
import type { DB } from "../db";
import { marks, chunks } from "./util";

/** A node shared with the caller (directly or through a group), outside spaces where the caller has a role. */
export interface ShareRoot {
  node: NodeRow;
  /** Unique name of the root under /shared. */
  label: string;
  role: ShareRole;
  via: { type: "user" } | { type: "group"; group: { id: string; slug: string; name: string } };
  sharedBy: string | null;
  sharedAt: string;
}

const ROLE_RANK: Record<ShareRole, number> = { viewer: 1, editor: 2 };

interface ShareJoinRow extends NodeRow {
  share_id: string;
  share_role: ShareRole;
  share_user: string | null;
  share_group: string | null;
  share_by: string | null;
  share_at: string;
}

/** Computes the caller's share roots with unique labels, sorted by label. */
export function shareRootsFor(db: DB, p: Principal): ShareRoot[] {
  if (!p.userId) return [];
  const groups = [...p.groupRoles.keys()];
  const groupClause = groups.length ? ` OR s.group_id IN (${marks(groups.length)})` : "";
  const rows = db
    .query(
      `SELECT n.*, s.id AS share_id, s.role AS share_role, s.user_id AS share_user, s.group_id AS share_group, s.created_by AS share_by, s.created_at AS share_at
       FROM shares s JOIN nodes n ON n.id = s.node_id
       WHERE (s.user_id = ?${groupClause}) AND n.deleted_at IS NULL`,
    )
    .all(p.userId, ...groups) as ShareJoinRow[];
  if (rows.length === 0) return [];
  const mine = new Set(memberSpaces(db, p).map((s) => s.id));
  const groupIds = [...new Set(rows.map((r) => r.share_group).filter((g): g is string => !!g))];
  const groupInfo = new Map<string, { id: string; slug: string; name: string }>();
  for (const part of chunks(groupIds)) for (const g of db.query(`SELECT id, slug, name FROM groups WHERE id IN (${marks(part.length)})`).all(...part) as { id: string; slug: string; name: string }[]) groupInfo.set(g.id, g);

  // One entry per node: the strongest share, preferring a direct share on ties, then the oldest.
  const best = new Map<string, ShareJoinRow>();
  for (const row of rows) {
    if (mine.has(row.space_id)) continue;
    const current = best.get(row.id);
    if (!current) best.set(row.id, row);
    else {
      const better =
        ROLE_RANK[row.share_role] > ROLE_RANK[current.share_role] ||
        (ROLE_RANK[row.share_role] === ROLE_RANK[current.share_role] && ((row.share_user && !current.share_user) || (!!row.share_user === !!current.share_user && row.share_at < current.share_at)));
      if (better) best.set(row.id, row);
    }
  }
  const list = [...best.values()].sort((a, b) => (a.name_key < b.name_key ? -1 : a.name_key > b.name_key ? 1 : a.id < b.id ? -1 : 1));
  const counts = new Map<string, number>();
  for (const row of list) counts.set(row.name_key, (counts.get(row.name_key) ?? 0) + 1);
  return list.map((row) => {
    const { share_id, share_role, share_user, share_group, share_by, share_at, ...node } = row;
    void share_id;
    return {
      node: node as NodeRow,
      label: (counts.get(row.name_key) ?? 0) > 1 ? `${row.name}~${row.id.slice(0, 8)}` : row.name,
      role: share_role,
      via: share_group ? { type: "group" as const, group: groupInfo.get(share_group) ?? { id: share_group, slug: "", name: "" } } : { type: "user" as const },
      sharedBy: share_by,
      sharedAt: share_at,
    };
  });
}

/** Display name of a space for its owner/members: "My files" for a personal space, the group name otherwise. */
export function spaceName(db: DB, space: SpaceRow): string {
  if (space.kind === "personal") return "My files";
  const group = db.query("SELECT name FROM groups WHERE id = ?").get(space.group_id!) as { name: string } | null;
  return group?.name ?? "Group";
}

/** The label shown for the owner of a space (a user's name or the group's name), e.g. in the shared-with-me list. */
export function spaceOwnerLabel(db: DB, space: SpaceRow): string {
  if (space.kind === "personal") {
    const user = db.query("SELECT name FROM users WHERE id = ?").get(space.user_id!) as { name: string } | null;
    return user?.name ?? "Unknown user";
  }
  const group = db.query("SELECT name FROM groups WHERE id = ?").get(space.group_id!) as { name: string } | null;
  return group?.name ?? "Group";
}

/** Per-request cache for virtual paths and node names. */
export class PathContext {
  private bases = new Map<string, string | null>();
  private names = new Map<string, string>();
  private roots: ShareRoot[] | null = null;
  private rootLabels: Map<string, string> | null = null;

  constructor(
    private readonly db: DB,
    readonly principal: Principal,
  ) {}

  /** /me or /groups/<slug> when the caller has a role in the space, else null. */
  spaceBase(spaceId: string): string | null {
    if (this.bases.has(spaceId)) return this.bases.get(spaceId)!;
    const space = getSpace(this.db, spaceId);
    let base: string | null = null;
    if (space && spaceLevel(space, this.principal) > NONE) {
      if (space.kind === "personal") base = "/me";
      else {
        const group = this.db.query("SELECT slug FROM groups WHERE id = ?").get(space.group_id!) as { slug: string } | null;
        base = group ? `/groups/${group.slug}` : null;
      }
    }
    this.bases.set(spaceId, base);
    return base;
  }

  shareRoots(): ShareRoot[] {
    return (this.roots ??= shareRootsFor(this.db, this.principal));
  }

  private labels(): Map<string, string> {
    return (this.rootLabels ??= new Map(this.shareRoots().map((r) => [r.node.id, r.label])));
  }

  /** Loads the names of every ancestor of the given nodes in one go. */
  prefetch(nodes: NodeRow[]) {
    const missing = new Set<string>();
    for (const node of nodes) {
      this.names.set(node.id, node.name);
      for (const id of pathIds(node.path)) if (!this.names.has(id)) missing.add(id);
    }
    this.loadNames([...missing]);
  }

  private loadNames(ids: string[]) {
    for (const part of chunks(ids)) {
      for (const row of this.db.query(`SELECT id, name FROM nodes WHERE id IN (${marks(part.length)})`).all(...part) as { id: string; name: string }[]) this.names.set(row.id, row.name);
    }
  }

  nameOf(id: string): string {
    if (!this.names.has(id)) this.loadNames([id]);
    return this.names.get(id) ?? "?";
  }

  /** Names of the ancestors of a node, outermost first, excluding the node itself. */
  ancestorNames(node: NodeRow): string[] {
    const ids = pathIds(node.path).slice(0, -1);
    this.prefetch([node]);
    return ids.map((id) => this.nameOf(id));
  }

  /** The caller's virtual path to the node, or null when it is reachable only by ID. */
  vpathOf(node: NodeRow): string | null {
    const ids = pathIds(node.path);
    this.names.set(node.id, node.name);
    const base = this.spaceBase(node.space_id);
    if (base) {
      this.prefetch([node]);
      return [base, ...ids.map((id) => this.nameOf(id))].join("/");
    }
    const labels = this.labels();
    if (labels.size === 0) return null;
    const at = ids.findIndex((id) => labels.has(id));
    if (at < 0) return null;
    this.prefetch([node]);
    return ["/shared", labels.get(ids[at]!)!, ...ids.slice(at + 1).map((id) => this.nameOf(id))].join("/");
  }

  /** Breadcrumbs for a node: from the outermost accessible ancestor down to the parent (never the node itself). */
  breadcrumbs(node: NodeRow, access: AccessResult, space: SpaceRow, spaceDisplayName: () => string): Breadcrumb[] {
    const ancestors = pathIds(node.path).slice(0, -1);
    const crumbs: Breadcrumb[] = [];
    let from = 0;
    if (access.accessRootId === null) crumbs.push({ id: null, name: spaceDisplayName(), kind: "space", spaceId: space.id });
    else {
      from = ancestors.indexOf(access.accessRootId);
      if (from < 0) return [];
    }
    this.prefetch([node]);
    for (const id of ancestors.slice(from)) crumbs.push({ id, name: this.nameOf(id), kind: "folder", spaceId: space.id });
    return crumbs;
  }
}

/** The live (not trashed) child of a folder or space root with the given name, compared case-insensitively. */
export function findChild(db: DB, spaceId: string, parentId: string | null, name: string): NodeRow | null {
  return (
    (db
      .query("SELECT * FROM nodes WHERE space_id = ? AND ifnull(parent_id, '') = ? AND name_key = ? AND deleted_at IS NULL")
      .get(spaceId, parentId ?? "", nameKey(name)) as NodeRow | null) ?? null
  );
}

/** "a.txt" -> "a (2).txt", shortening the stem when the result would exceed the name length limit. */
export function numbered(name: string, n: number): string {
  const candidate = numberedName(name, n);
  if (candidate.length <= MAX_NAME_LENGTH) return candidate;
  const [stem, ext] = splitExtension(name);
  const suffix = ` (${n})${ext}`;
  let cut = stem.slice(0, Math.max(1, MAX_NAME_LENGTH - suffix.length));
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}${suffix}`;
}

/** The first "name (n).ext" that is free in the folder (or `name` itself when it is free). `ignoreId` is the node being renamed or moved. */
export function freeName(db: DB, spaceId: string, parentId: string | null, name: string, ignoreId?: string): string {
  const taken = (candidate: string) => {
    const hit = findChild(db, spaceId, parentId, candidate);
    return !!hit && hit.id !== ignoreId;
  };
  if (!taken(name)) return name;
  for (let n = 2; ; n++) {
    const candidate = numbered(name, n);
    if (!taken(candidate)) return candidate;
  }
}
