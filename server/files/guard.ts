/**
 * Request-level access helpers: who is calling, loading nodes and spaces with the access they require.
 * Anything the caller cannot see is a 404; anything they can see but not change is a 403.
 */
import {
  ANONYMOUS,
  type AccessResult,
  type Level,
  NONE,
  VIEW,
  WRITE,
  getNode,
  getSpace,
  levelName,
  nodeAccess,
  principalOf,
  spaceLevel,
  type NodeRow,
  type Principal,
  type SpaceRow,
} from "../access";
import { type Actor, type AppC, type AppContext, actor, fail, requireUser } from "../http";
import type { UserRow } from "../users-core";

export interface Caller {
  actor: Actor;
  principal: Principal;
  userId: string | null;
  user: UserRow | null;
}

export interface UserCaller extends Caller {
  userId: string;
  user: UserRow;
}

/** The caller of a read route: a signed-in user (token needs the read scope) or an anonymous visitor. */
export function readCaller(c: AppC): Caller {
  const current = actor(c);
  if (current.kind === "user") {
    requireUser(c, "read");
    return { actor: current, principal: principalOf(c.get("ctx").db, current), userId: current.user.id, user: current.user };
  }
  return { actor: current, principal: ANONYMOUS, userId: null, user: null };
}

/** A signed-in user holding the given scope (401 for anonymous visitors). */
export function userCaller(c: AppC, scope: "read" | "write" = "read"): UserCaller {
  const current = requireUser(c, scope);
  return { actor: current, principal: principalOf(c.get("ctx").db, current), userId: current.user.id, user: current.user };
}

export const writeCaller = (c: AppC) => userCaller(c, "write");

/** Throws 404 when the caller has no access at all, 403 when it is below `need`. */
export function requireLevel(level: Level, need: Level, what = "do this") {
  if (level >= need) return;
  if (level === NONE) throw fail.notFound();
  throw fail.forbidden(`You need ${levelName(need)} access to ${what}`);
}

export interface Loaded {
  node: NodeRow;
  space: SpaceRow;
  access: AccessResult;
}

export type TrashMode = "exclude" | "only" | "any";

/** Loads a node the caller may access at `need` or better. Trashed nodes are missing unless `trashed` says otherwise. */
export function loadNode(ctx: AppContext, who: Caller, id: string, need: Level = VIEW, options: { trashed?: TrashMode; what?: string } = {}): Loaded {
  const node = getNode(ctx.db, id);
  if (!node) throw fail.notFound();
  const mode = options.trashed ?? "exclude";
  if ((mode === "exclude" && node.deleted_at !== null) || (mode === "only" && node.deleted_at === null)) throw fail.notFound();
  const space = getSpace(ctx.db, node.space_id)!;
  const access = nodeAccess(ctx.db, who.principal, node, space);
  requireLevel(access.level, need, options.what);
  return { node, space, access };
}

/** A space where the caller has a role of at least `need` (404 for outsiders, 403 for too low a role). */
export function loadSpace(ctx: AppContext, who: Caller, id: string, need: Level = VIEW, what?: string): { space: SpaceRow; level: Level } {
  const space = getSpace(ctx.db, id);
  if (!space) throw fail.notFound("Space not found");
  const level = spaceLevel(space, who.principal);
  if (level === NONE) throw fail.notFound("Space not found");
  requireLevel(level, need, what);
  return { space, level };
}

export interface ParentTarget {
  space: SpaceRow;
  /** null: the space root. */
  parent: NodeRow | null;
  /** The caller's level on the parent (for the space root: their space role). */
  level: Level;
  parentAccess: AccessResult | null;
}

/**
 * The folder (or space root) a write goes into: needs `need` (write by default) on the parent folder, or a space
 * role of that level for the root. `spaceId` may be omitted when `parentId` identifies the folder.
 */
export function resolveParent(ctx: AppContext, who: Caller, spaceId: string | null | undefined, parentId: string | null | undefined, need: Level = WRITE, what = "add files here"): ParentTarget {
  if (parentId) {
    const { node, space, access } = loadNode(ctx, who, parentId, need, { what });
    if (node.kind !== "folder") throw fail.invalid("The parent is not a folder");
    if (spaceId && spaceId !== node.space_id) throw fail.invalid("parentId does not belong to spaceId");
    return { space, parent: node, level: access.level, parentAccess: access };
  }
  if (!spaceId) throw fail.invalid("spaceId is required when parentId is empty");
  const { space, level } = loadSpace(ctx, who, spaceId, need, what);
  return { space, parent: null, level, parentAccess: null };
}

/** The level needed on the parent of a node for structural changes (trash, move): a folder's write level or the space role. */
export function parentLevel(ctx: AppContext, who: Caller, node: NodeRow, space: SpaceRow): Level {
  if (node.parent_id === null) return spaceLevel(space, who.principal);
  const parent = getNode(ctx.db, node.parent_id);
  if (!parent) return NONE;
  return nodeAccess(ctx.db, who.principal, parent, space).level;
}
