/**
 * Operations on the node tree: creating folders, renaming, moving, copying, trashing, restoring and deleting.
 * These are synchronous and are meant to run inside one transaction (see `tx`); they check structural invariants
 * (name uniqueness, depth, quota) but not the caller's permissions, which the routes verify first.
 */
import { nameKey, nameProblem } from "../../shared/names";
import type { ConflictPolicy, Visibility } from "../../shared/types";
import { type NodeRow, type SpaceRow, getNode } from "../access";
import { type DB, now } from "../db";
import { fail } from "../http";
import { findChild, freeName } from "./paths";
import { addUsage, assertQuota } from "./quota";
import { indexNewNode, removeSubtreeFromIndex, syncNodeMeta } from "./search-index";
import { rethrowNameConflict, subtreeRange } from "./util";

/** Folders may be nested at most this deep (a node in the space root has depth 0). */
export const MAX_DEPTH = 100;
/** A copy runs in one transaction on the request thread, so it is bounded. */
export const MAX_COPY_NODES = 50_000;

/** Runs `fn` in an immediate transaction (one writer at a time). */
export function tx<T>(db: DB, fn: () => T): T {
  return db.transaction(fn).immediate();
}

/** Validates and NFC-normalizes a name, or throws a 400. */
export function validName(raw: string): string {
  const problem = nameProblem(raw);
  if (problem) throw fail.invalid(problem);
  return raw.normalize("NFC");
}

interface NewNodeInput {
  space: { id: string };
  parent: NodeRow | null;
  name: string;
  kind: "file" | "folder";
  userId: string | null;
  visibility?: Visibility;
  size?: number;
  mimeType?: string | null;
}

/** Inserts a node (a file still needs its first version) and returns it. */
export function insertNode(db: DB, input: NewNodeInput): NodeRow {
  const id = crypto.randomUUID();
  const at = now();
  const depth = input.parent ? input.parent.depth + 1 : 0;
  if (depth >= MAX_DEPTH) throw fail.invalid(`Folders cannot be nested deeper than ${MAX_DEPTH} levels`);
  const path = `${input.parent?.path ?? "/"}${id}/`;
  let seq: number;
  try {
    const result = db
      .query(
        `INSERT INTO nodes (id, space_id, parent_id, kind, name, name_key, path, depth, visibility, size, mime_type, created_by, created_at, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.space.id, input.parent?.id ?? null, input.kind, input.name, nameKey(input.name), path, depth, input.visibility ?? "private", input.size ?? 0, input.mimeType ?? null, input.userId, at, input.userId, at);
    seq = Number(result.lastInsertRowid);
  } catch (error) {
    rethrowNameConflict(error);
  }
  return {
    seq,
    id,
    space_id: input.space.id,
    parent_id: input.parent?.id ?? null,
    kind: input.kind,
    name: input.name,
    name_key: nameKey(input.name),
    path,
    depth,
    visibility: input.visibility ?? "private",
    current_version_id: null,
    size: input.size ?? 0,
    mime_type: input.mimeType ?? null,
    created_by: input.userId,
    created_at: at,
    updated_by: input.userId,
    updated_at: at,
    deleted_at: null,
    deleted_by: null,
    trash_root_id: null,
  };
}

/** Creates a folder and registers it in the search index. */
export function createFolder(db: DB, space: { id: string }, parent: NodeRow | null, name: string, userId: string): NodeRow {
  const node = insertNode(db, { space, parent, name, kind: "folder", userId });
  indexNewNode(db, node);
  touch(db, parent, userId);
  return node;
}

/** Marks a folder as modified (its content listing changed). */
export function touch(db: DB, folder: NodeRow | null, userId: string | null) {
  if (folder) db.query("UPDATE nodes SET updated_at = ?, updated_by = ? WHERE id = ?").run(now(), userId, folder.id);
}

export interface EnsurePathResult {
  folder: NodeRow;
  created: boolean;
}

/** mkdir -p: the deepest folder of `segments` below `parent`, creating missing ones (a file in the way is a 409). */
export function ensureFolderPath(db: DB, space: SpaceRow, parent: NodeRow | null, segments: string[], userId: string): EnsurePathResult {
  let current = parent;
  let created = false;
  for (const raw of segments) {
    const name = validName(raw);
    const existing = findChild(db, space.id, current?.id ?? null, name);
    if (existing) {
      if (existing.kind !== "folder") throw fail.conflict(`"${existing.name}" is a file, not a folder`);
      current = existing;
    } else {
      current = createFolder(db, space, current, name, userId);
      created = true;
    }
  }
  if (!current) throw fail.invalid("Expected at least one folder name");
  return { folder: current, created };
}

// ---------------------------------------------------------------------------------------------------------------
// Rename, visibility, move

/** Renames a node in place. The caller has checked the name for conflicts (the unique index is the backstop). */
export function renameNode(db: DB, node: NodeRow, name: string, userId: string): NodeRow {
  if (name === node.name) return node;
  try {
    db.query("UPDATE nodes SET name = ?, name_key = ?, updated_at = ?, updated_by = ? WHERE id = ?").run(name, nameKey(name), now(), userId, node.id);
  } catch (error) {
    rethrowNameConflict(error);
  }
  const renamed = getNode(db, node.id)!;
  syncNodeMeta(db, renamed);
  return renamed;
}

/** Total size of every version of every file in a subtree (trashed descendants included). */
export function subtreeBytes(db: DB, path: string): number {
  const [lo, hi] = subtreeRange(path);
  return (db.query("SELECT COALESCE(SUM(v.size), 0) AS total FROM versions v JOIN nodes n ON n.id = v.node_id WHERE n.path >= ? AND n.path < ?").get(lo, hi) as { total: number }).total;
}

/** The target of a move or copy: a folder, or the root of a space. */
export interface Destination {
  space: SpaceRow;
  parent: NodeRow | null;
}

/** Resolves a name conflict at a destination per `policy`; returns the name to use. `ignoreId` is the node being moved. */
export function resolveNameConflict(db: DB, dest: Destination, name: string, policy: ConflictPolicy | "fail" | "rename", ignoreId?: string): string {
  const existing = findChild(db, dest.space.id, dest.parent?.id ?? null, name);
  if (!existing || existing.id === ignoreId) return name;
  if (policy === "rename") return freeName(db, dest.space.id, dest.parent?.id ?? null, name, ignoreId);
  throw fail.conflict(`A ${existing.kind} named "${existing.name}" already exists in the destination`);
}

export interface MoveResult {
  node: NodeRow;
  bytes: number;
  droppedShares: number;
  crossSpace: boolean;
}

/**
 * Moves a node (with its subtree) to a folder or space root and gives it `name`. The destination must not be inside
 * the node. A cross-space move transfers the subtree's storage usage and drops shares that would be redundant or
 * unsafe in the new space (to the destination's owner or its own group).
 */
export function moveNode(db: DB, node: NodeRow, dest: Destination, name: string, userId: string): MoveResult {
  if (dest.parent && (dest.parent.id === node.id || dest.parent.path.startsWith(node.path))) throw fail.invalid("A folder cannot be moved into itself or one of its subfolders");
  const crossSpace = dest.space.id !== node.space_id;
  const [lo, hi] = subtreeRange(node.path);
  const newDepth = dest.parent ? dest.parent.depth + 1 : 0;
  const delta = newDepth - node.depth;
  const deepest = (db.query("SELECT MAX(depth) AS d FROM nodes WHERE path >= ? AND path < ?").get(lo, hi) as { d: number }).d;
  if (deepest + delta >= MAX_DEPTH) throw fail.invalid(`Folders cannot be nested deeper than ${MAX_DEPTH} levels`);

  if (!crossSpace && (dest.parent?.id ?? null) === node.parent_id && name === node.name) return { node, bytes: 0, droppedShares: 0, crossSpace: false };

  let bytes = 0;
  if (crossSpace) {
    bytes = subtreeBytes(db, node.path);
    assertQuota(db, dest.space.id, bytes);
  }
  const newPath = `${dest.parent?.path ?? "/"}${node.id}/`;
  try {
    db.query("UPDATE nodes SET path = ? || substr(path, ?), depth = depth + ?, space_id = ? WHERE path >= ? AND path < ?").run(newPath, node.path.length + 1, delta, dest.space.id, lo, hi);
    db.query("UPDATE nodes SET parent_id = ?, name = ?, name_key = ?, updated_at = ?, updated_by = ? WHERE id = ?").run(dest.parent?.id ?? null, name, nameKey(name), now(), userId, node.id);
  } catch (error) {
    rethrowNameConflict(error);
  }
  let droppedShares = 0;
  if (crossSpace) {
    addUsage(db, node.space_id, -bytes);
    addUsage(db, dest.space.id, bytes);
    const [nlo, nhi] = subtreeRange(newPath);
    droppedShares = db
      .query("DELETE FROM shares WHERE node_id IN (SELECT id FROM nodes WHERE path >= ? AND path < ?) AND ((user_id IS NOT NULL AND user_id = ?) OR (group_id IS NOT NULL AND group_id = ?))")
      .run(nlo, nhi, dest.space.user_id, dest.space.group_id).changes;
  }
  touch(db, dest.parent, userId);
  const moved = getNode(db, node.id)!;
  syncNodeMeta(db, moved);
  return { node: moved, bytes, droppedShares, crossSpace };
}

// ---------------------------------------------------------------------------------------------------------------
// Copy

export interface CopyResult {
  root: NodeRow;
  bytes: number;
  nodes: number;
}

interface CurrentVersionRow {
  id: string;
  node_id: string;
  blob_sha256: string;
  size: number;
  mime_type: string;
}

/**
 * Copies a node (recursively) to a destination. Each file gets one version (source "copy") that reuses the blob of
 * the source's current version; trashed descendants are not copied; visibility and shares are not copied.
 */
export function copyTree(db: DB, source: NodeRow, dest: Destination, name: string, userId: string): CopyResult {
  if (dest.parent && (dest.parent.id === source.id || dest.parent.path.startsWith(source.path))) throw fail.invalid("A folder cannot be copied into itself or one of its subfolders");
  const [lo, hi] = subtreeRange(source.path);
  const rows = db.query("SELECT * FROM nodes WHERE path >= ? AND path < ? AND deleted_at IS NULL ORDER BY depth, seq").all(lo, hi) as NodeRow[];
  if (rows.length > MAX_COPY_NODES) throw fail.tooLarge(`A copy is limited to ${MAX_COPY_NODES} items; copy parts of this folder separately`);
  const newDepth = dest.parent ? dest.parent.depth + 1 : 0;
  const deepest = rows.reduce((max, r) => Math.max(max, r.depth), source.depth);
  if (deepest - source.depth + newDepth >= MAX_DEPTH) throw fail.invalid(`Folders cannot be nested deeper than ${MAX_DEPTH} levels`);

  const versions = new Map<string, CurrentVersionRow>();
  const versionIds = rows.map((r) => r.current_version_id).filter((id): id is string => !!id);
  for (let i = 0; i < versionIds.length; i += 400) {
    const part = versionIds.slice(i, i + 400);
    for (const v of db.query(`SELECT id, node_id, blob_sha256, size, mime_type FROM versions WHERE id IN (${part.map(() => "?").join(",")})`).all(...part) as CurrentVersionRow[]) versions.set(v.id, v);
  }
  const bytes = [...versions.values()].reduce((sum, v) => sum + v.size, 0);
  assertQuota(db, dest.space.id, bytes);

  const copies = new Map<string, NodeRow>();
  let root: NodeRow | null = null;
  const at = now();
  for (const row of rows) {
    const isRoot = row.id === source.id;
    const parent = isRoot ? dest.parent : copies.get(row.parent_id!)!;
    const copyName = isRoot ? name : row.name;
    const current = row.kind === "file" && row.current_version_id ? versions.get(row.current_version_id) : undefined;
    const node = insertNode(db, { space: dest.space, parent, name: copyName, kind: row.kind, userId, size: current?.size ?? 0, mimeType: current?.mime_type ?? null });
    if (current) {
      const versionId = crypto.randomUUID();
      db.query(
        `INSERT INTO versions (id, node_id, number, blob_sha256, size, mime_type, message, source, restored_from, created_by, created_at)
         VALUES (?, ?, 1, ?, ?, ?, '', 'copy', NULL, ?, ?)`,
      ).run(versionId, node.id, current.blob_sha256, current.size, current.mime_type, userId, at);
      db.query("UPDATE nodes SET current_version_id = ? WHERE id = ?").run(versionId, node.id);
      node.current_version_id = versionId;
      // Reuse the extracted text when the source's current version has been indexed.
      let extracted: { versionId: string; content: string } | undefined;
      const state = db.query("SELECT version_id, status FROM search_state WHERE node_seq = ?").get(row.seq) as { version_id: string | null; status: string } | null;
      if (state && state.status === "indexed" && state.version_id === row.current_version_id) {
        const text = db.query("SELECT content FROM search_index WHERE rowid = ?").get(row.seq) as { content: string } | null;
        if (text) extracted = { versionId, content: text.content };
      }
      indexNewNode(db, node, extracted);
    } else {
      indexNewNode(db, node);
    }
    copies.set(row.id, node);
    if (isRoot) root = node;
  }
  addUsage(db, dest.space.id, bytes);
  touch(db, dest.parent, userId);
  return { root: getNode(db, root!.id)!, bytes, nodes: rows.length };
}

// ---------------------------------------------------------------------------------------------------------------
// Trash

/** Moves a node and everything below it that is not already trashed to the trash. */
export function trashTree(db: DB, node: NodeRow, userId: string) {
  const [lo, hi] = subtreeRange(node.path);
  db.query("UPDATE nodes SET deleted_at = ?, deleted_by = ?, trash_root_id = ? WHERE path >= ? AND path < ? AND deleted_at IS NULL").run(now(), userId, node.id, lo, hi);
  if (node.parent_id) touch(db, getNode(db, node.parent_id), userId);
}

export interface RestoreResult {
  node: NodeRow;
  /** The original folder is gone: the node is now in the space root. */
  movedToRoot: boolean;
  renamed: boolean;
}

/**
 * Restores a trash root to its original folder, or to the space root when that folder is trashed or gone, giving it
 * a numbered name when its name is taken. Descendants trashed together with it come back with it.
 */
export function restoreTree(db: DB, node: NodeRow, userId: string): RestoreResult {
  const parent = node.parent_id ? getNode(db, node.parent_id) : null;
  const parentUsable = !!parent && parent.deleted_at === null && parent.space_id === node.space_id && parent.kind === "folder";
  const target: NodeRow | null = parentUsable ? parent : null;
  const name = freeName(db, node.space_id, target?.id ?? null, node.name);
  const renamed = name !== node.name;
  const movedToRoot = !parentUsable && node.parent_id !== null;

  if (movedToRoot) {
    const [lo, hi] = subtreeRange(node.path);
    const newPath = `/${node.id}/`;
    db.query("UPDATE nodes SET path = ? || substr(path, ?), depth = depth + ? WHERE path >= ? AND path < ?").run(newPath, node.path.length + 1, -node.depth, lo, hi);
  }
  try {
    // Rename while the node is still trashed (the unique name index only covers live nodes), then revive the subtree.
    db.query("UPDATE nodes SET parent_id = ?, name = ?, name_key = ?, updated_at = ?, updated_by = ? WHERE id = ?").run(target?.id ?? null, name, nameKey(name), now(), userId, node.id);
    db.query("UPDATE nodes SET deleted_at = NULL, deleted_by = NULL, trash_root_id = NULL WHERE trash_root_id = ?").run(node.id);
  } catch (error) {
    rethrowNameConflict(error);
  }
  const restored = getNode(db, node.id)!;
  if (renamed) syncNodeMeta(db, restored);
  return { node: restored, movedToRoot, renamed };
}

export interface DeleteResult {
  nodes: number;
  bytes: number;
}

/** Permanently deletes a node and its subtree (versions and shares cascade); blobs are collected later. */
export function deleteTree(db: DB, node: NodeRow): DeleteResult {
  const [lo, hi] = subtreeRange(node.path);
  const count = (db.query("SELECT count(*) AS n FROM nodes WHERE path >= ? AND path < ?").get(lo, hi) as { n: number }).n;
  const bytes = subtreeBytes(db, node.path);
  removeSubtreeFromIndex(db, node.path);
  db.query("DELETE FROM nodes WHERE id = ?").run(node.id);
  addUsage(db, node.space_id, -bytes);
  return { nodes: count, bytes };
}
