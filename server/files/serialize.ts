/**
 * DTO builders for the files API (shared/types/files.ts). A Presenter is created per request: it batches the queries
 * behind a list of nodes (versions, counts, authors, share flags) and caches users and paths.
 * Exported for other modules (MCP) that need the same shapes.
 */
import type { FileNode, NodeDetail, Share, SharePrincipal, SpaceSummary, TrashItem, UserSummary, VersionSummary } from "../../shared/types";
import { type AccessResult, type NodeRow, type SpaceRow, MANAGE, READ, WRITE, VIEW, levelName, nodeAccess, spaceLevel } from "../access";
import type { DB } from "../db";
import type { AppContext } from "../http";
import { getInstanceSettings } from "../settings-core";
import { toUserSummary, userSummaries } from "../users-core";
import type { Caller, Loaded } from "./guard";
import { PathContext, spaceName } from "./paths";
import { quotaOf } from "./quota";
import { chunks, marks } from "./util";

export interface VersionRow {
  id: string;
  node_id: string;
  number: number;
  blob_sha256: string;
  size: number;
  mime_type: string;
  message: string;
  source: VersionSummary["source"];
  restored_from: number | null;
  created_by: string | null;
  created_at: string;
}

export interface ShareRow {
  id: string;
  node_id: string;
  user_id: string | null;
  group_id: string | null;
  role: "viewer" | "editor";
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface NodeWithAccess {
  row: NodeRow;
  access: AccessResult;
}

export class Presenter {
  readonly db: DB;
  readonly paths: PathContext;
  private users = new Map<string, UserSummary>();
  private groups = new Map<string, { id: string; slug: string; name: string }>();

  constructor(
    readonly ctx: AppContext,
    readonly who: Caller,
  ) {
    this.db = ctx.db;
    this.paths = new PathContext(ctx.db, who.principal);
  }

  // -- users ----------------------------------------------------------------------------------------------------

  preloadUsers(ids: Iterable<string | null | undefined>) {
    const missing = [...new Set([...ids].filter((id): id is string => !!id && !this.users.has(id)))];
    if (missing.length === 0) return;
    for (const [id, summary] of userSummaries(this.db, missing)) this.users.set(id, summary);
  }

  user(id: string | null | undefined): UserSummary | null {
    if (!id) return null;
    if (!this.users.has(id)) this.preloadUsers([id]);
    return this.users.get(id) ?? null;
  }

  group(id: string): { id: string; slug: string; name: string } {
    let group = this.groups.get(id);
    if (!group) {
      group = (this.db.query("SELECT id, slug, name FROM groups WHERE id = ?").get(id) as { id: string; slug: string; name: string } | null) ?? { id, slug: "", name: "" };
      this.groups.set(id, group);
    }
    return group;
  }

  // -- versions -------------------------------------------------------------------------------------------------

  versions(rows: VersionRow[]): VersionSummary[] {
    this.preloadUsers(rows.map((r) => r.created_by));
    return rows.map((row) => ({
      id: row.id,
      number: row.number,
      size: row.size,
      mimeType: row.mime_type,
      sha256: row.blob_sha256,
      message: row.message,
      source: row.source,
      restoredFrom: row.restored_from,
      createdAt: row.created_at,
      createdBy: this.user(row.created_by),
    }));
  }

  version(row: VersionRow): VersionSummary {
    return this.versions([row])[0]!;
  }

  // -- nodes ----------------------------------------------------------------------------------------------------

  /**
   * FileNodes for a batch of nodes. When all nodes share one parent whose virtual path is known, pass it as
   * `parentVpath` (a path, or null when the parent has none) to avoid looking up ancestor names.
   */
  nodes(items: NodeWithAccess[], options: { parentVpath?: string | null } = {}): FileNode[] {
    if (items.length === 0) return [];
    const files = items.filter((i) => i.row.kind === "file").map((i) => i.row);
    const folders = items.filter((i) => i.row.kind === "folder").map((i) => i.row);

    const currentVersions = new Map<string, VersionRow>();
    const versionIds = files.map((f) => f.current_version_id).filter((id): id is string => !!id);
    for (const part of chunks(versionIds)) for (const v of this.db.query(`SELECT * FROM versions WHERE id IN (${marks(part.length)})`).all(...part) as VersionRow[]) currentVersions.set(v.id, v);

    const versionCounts = new Map<string, number>();
    for (const part of chunks(files.map((f) => f.id)))
      for (const r of this.db.query(`SELECT node_id, count(*) AS n FROM versions WHERE node_id IN (${marks(part.length)}) GROUP BY node_id`).all(...part) as { node_id: string; n: number }[]) versionCounts.set(r.node_id, r.n);

    const childCounts = new Map<string, number>();
    for (const part of chunks(folders.map((f) => f.id)))
      for (const r of this.db.query(`SELECT parent_id, count(*) AS n FROM nodes WHERE parent_id IN (${marks(part.length)}) AND deleted_at IS NULL GROUP BY parent_id`).all(...part) as { parent_id: string; n: number }[]) childCounts.set(r.parent_id, r.n);

    const sharedFlags = new Set<string>();
    const manageable = items.filter((i) => i.access.level >= MANAGE).map((i) => i.row.id);
    for (const part of chunks(manageable)) for (const r of this.db.query(`SELECT DISTINCT node_id FROM shares WHERE node_id IN (${marks(part.length)})`).all(...part) as { node_id: string }[]) sharedFlags.add(r.node_id);

    this.preloadUsers([...items.flatMap((i) => [i.row.created_by, i.row.updated_by]), ...[...currentVersions.values()].map((v) => v.created_by)]);

    const hasParentVpath = "parentVpath" in options;
    if (!hasParentVpath) this.paths.prefetch(items.map((i) => i.row));

    return items.map(({ row, access }) => {
      const isFile = row.kind === "file";
      const current = isFile && row.current_version_id ? currentVersions.get(row.current_version_id) : undefined;
      let vpath: string | null;
      if (hasParentVpath) vpath = options.parentVpath === null || options.parentVpath === undefined ? null : `${options.parentVpath === "/" ? "" : options.parentVpath}/${row.name}`;
      else vpath = this.paths.vpathOf(row);
      return {
        id: row.id,
        kind: row.kind,
        name: row.name,
        spaceId: row.space_id,
        parentId: row.parent_id,
        size: isFile ? row.size : 0,
        mimeType: isFile ? row.mime_type : null,
        visibility: row.visibility,
        effectiveVisibility: access.effectiveVisibility,
        access: levelName(access.level),
        currentVersion: current ? this.version(current) : null,
        versionCount: isFile ? (versionCounts.get(row.id) ?? 0) : 0,
        childCount: isFile ? null : (childCounts.get(row.id) ?? 0),
        shared: sharedFlags.has(row.id),
        createdAt: row.created_at,
        createdBy: this.user(row.created_by),
        updatedAt: row.updated_at,
        updatedBy: this.user(row.updated_by),
        vpath,
        deletedAt: row.deleted_at,
      };
    });
  }

  node(row: NodeRow, access: AccessResult, options: { parentVpath?: string | null } = {}): FileNode {
    return this.nodes([{ row, access }], options)[0]!;
  }

  /** A FileNode with the caller's access computed from scratch. */
  nodeFor(row: NodeRow, space?: SpaceRow): FileNode {
    return this.node(row, nodeAccess(this.db, this.who.principal, row, space));
  }

  /** FileNodes for rows whose access is computed individually (search hits, recent files, shared items). */
  nodesFor(rows: NodeRow[]): FileNode[] {
    return this.nodes(rows.map((row) => ({ row, access: nodeAccess(this.db, this.who.principal, row) })));
  }

  // -- spaces ---------------------------------------------------------------------------------------------------

  /** A space the caller has a role in. */
  space(row: SpaceRow): SpaceSummary {
    const level = spaceLevel(row, this.who.principal);
    const group = row.group_id ? this.group(row.group_id) : null;
    return {
      id: row.id,
      kind: row.kind,
      name: row.kind === "personal" ? "My files" : (group?.name ?? "Group"),
      groupId: row.group_id,
      groupSlug: group?.slug ?? null,
      ownerId: row.user_id,
      role: row.kind === "personal" ? "owner" : (this.who.principal.groupRoles.get(row.group_id!) ?? "viewer"),
      access: levelName(level),
      usedBytes: row.used_bytes,
      quotaBytes: quotaOf(this.db, row),
      vpath: row.kind === "personal" ? "/me" : `/groups/${group?.slug ?? ""}`,
    };
  }

  // -- node detail ----------------------------------------------------------------------------------------------

  detail(loaded: Loaded): NodeDetail {
    const { node, space, access } = loaded;
    return {
      node: this.node(node, access),
      breadcrumbs: this.paths.breadcrumbs(node, access, space, () => spaceName(this.db, space)),
      space: access.spaceLevel > 0 ? this.space(space) : null,
      permissions: {
        canRead: access.level >= VIEW,
        canReadHistory: access.level >= READ,
        canWrite: access.level >= WRITE,
        canManage: access.level >= MANAGE,
      },
    };
  }

  // -- shares ---------------------------------------------------------------------------------------------------

  shares(rows: ShareRow[]): Share[] {
    this.preloadUsers([...rows.map((r) => r.user_id), ...rows.map((r) => r.created_by)]);
    return rows.map((row) => {
      const principal: SharePrincipal = row.user_id
        ? { type: "user", user: this.user(row.user_id) ?? toUserSummary({ id: row.user_id, name: "Unknown user", handle: "", email: null }) }
        : { type: "group", group: this.group(row.group_id!) };
      return { id: row.id, nodeId: row.node_id, principal, role: row.role, createdAt: row.created_at, createdBy: this.user(row.created_by) };
    });
  }

  // -- trash ----------------------------------------------------------------------------------------------------

  trashItems(rows: NodeRow[]): TrashItem[] {
    this.preloadUsers(rows.map((r) => r.deleted_by));
    const retention = getInstanceSettings(this.db).trashRetentionDays;
    const nodes = this.nodes(rows.map((row) => ({ row, access: nodeAccess(this.db, this.who.principal, row) })));
    return rows.map((row, i) => {
      const base = this.paths.spaceBase(row.space_id) ?? "";
      const originalPath = [base, ...this.paths.ancestorNames(row), row.name].join("/");
      const deletedAt = row.deleted_at!;
      return {
        node: nodes[i]!,
        deletedAt,
        deletedBy: this.user(row.deleted_by),
        originalPath,
        purgeAt: retention > 0 ? new Date(Date.parse(deletedAt) + retention * 86_400_000).toISOString() : null,
      };
    });
  }
}
