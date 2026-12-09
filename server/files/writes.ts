/**
 * Committing content: creating files and adding versions. The bytes are already in the blob store (and pinned) when
 * these run; everything here happens in one transaction so a file never exists without its first version.
 */
import type { ConflictPolicy } from "../../shared/types";
import { type NodeRow, type SpaceRow, getNode, getSpace } from "../access";
import { type StoredBlob, recordBlob } from "../blobs";
import { type DB, now } from "../db";
import { fail } from "../http";
import { getInstanceSettings } from "../settings-core";
import type { VersionRow } from "./serialize";
import { findChild, freeName } from "./paths";
import { addUsage, assertQuota } from "./quota";
import { indexNewNode, markContentPending } from "./search-index";
import { insertNode, touch, tx } from "./tree";

export interface CommitInput {
  userId: string;
  spaceId: string;
  /** Folder for a new file (null: the space root). Ignored when `nodeId` is set. */
  parentId: string | null;
  /** The file receiving a new version (PUT content, resumable version upload). */
  nodeId?: string | null;
  /** Name of a new file. */
  name?: string;
  onConflict: ConflictPolicy;
  expectedVersionId?: string | null;
  /** Compare against the current content hash (If-Match). */
  expectedSha256?: string | null;
  blob: StoredBlob;
  mime: string;
  message: string;
  source: "upload" | "edit";
}

export interface CommitResult {
  node: NodeRow;
  version: VersionRow;
  created: boolean;
  space: SpaceRow;
}

function nextVersionNumber(db: DB, nodeId: string): number {
  return (db.query("SELECT COALESCE(MAX(number), 0) + 1 AS n FROM versions WHERE node_id = ?").get(nodeId) as { n: number }).n;
}

function insertVersion(db: DB, input: { nodeId: string; blob: StoredBlob; mime: string; message: string; source: VersionRow["source"]; restoredFrom?: number | null; userId: string }): VersionRow {
  const id = crypto.randomUUID();
  const number = nextVersionNumber(db, input.nodeId);
  const at = now();
  db.query(
    `INSERT INTO versions (id, node_id, number, blob_sha256, size, mime_type, message, source, restored_from, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.nodeId, number, input.blob.sha256, input.blob.size, input.mime, input.message, input.source, input.restoredFrom ?? null, input.userId, at);
  return { id, node_id: input.nodeId, number, blob_sha256: input.blob.sha256, size: input.blob.size, mime_type: input.mime, message: input.message, source: input.source, restored_from: input.restoredFrom ?? null, created_by: input.userId, created_at: at };
}

/** Points a file at a new current version and refreshes its summary columns. */
function setCurrent(db: DB, node: NodeRow, version: VersionRow, userId: string): NodeRow {
  db.query("UPDATE nodes SET current_version_id = ?, size = ?, mime_type = ?, updated_at = ?, updated_by = ? WHERE id = ?").run(version.id, version.size, version.mime_type, now(), userId, node.id);
  return getNode(db, node.id)!;
}

/** The versions that keeping at most maxVersionsPerFile leaves out once `adding` more versions exist (oldest first). */
function pruneVictims(db: DB, nodeId: string, keepId: string | null, adding: number): { id: string; size: number }[] {
  const max = getInstanceSettings(db).maxVersionsPerFile;
  if (!max || max < 1) return [];
  const total = (db.query("SELECT count(*) AS n FROM versions WHERE node_id = ?").get(nodeId) as { n: number }).n + adding;
  if (total <= max) return [];
  return db.query("SELECT id, size FROM versions WHERE node_id = ? AND id != ? ORDER BY number ASC LIMIT ?").all(nodeId, keepId ?? "", total - max) as { id: string; size: number }[];
}

/** Deletes the oldest versions beyond the instance's maxVersionsPerFile (never the current one); returns the bytes freed. */
export function pruneVersions(db: DB, node: NodeRow): number {
  const victims = pruneVictims(db, node.id, node.current_version_id, 0);
  let freed = 0;
  for (const victim of victims) {
    db.query("DELETE FROM versions WHERE id = ?").run(victim.id);
    freed += victim.size;
  }
  addUsage(db, node.space_id, -freed);
  return freed;
}

/** Bytes that pruning will free when one more version is added to a file (so a full quota does not block an upgrade). */
function prunableBytes(db: DB, nodeId: string): number {
  return pruneVictims(db, nodeId, null, 1).reduce((sum, v) => sum + v.size, 0);
}

/**
 * Creates a file or adds a version to one, resolving name conflicts per `onConflict`. Throws 404/409/412/507 as
 * appropriate; the blob row is recorded here, the caller releases the blob pin afterwards.
 */
export function commitWrite(db: DB, input: CommitInput): CommitResult {
  return tx(db, () => {
    const space = getSpace(db, input.spaceId);
    if (!space) throw fail.notFound("Space not found");
    let parent: NodeRow | null = null;
    let target: NodeRow | null = null;
    let name = input.name ?? "";

    if (input.nodeId) {
      target = getNode(db, input.nodeId);
      if (!target || target.deleted_at !== null) throw fail.notFound("The file no longer exists");
      if (target.kind !== "file") throw fail.invalid("Content can only be written to files");
    } else {
      if (input.parentId) {
        parent = getNode(db, input.parentId);
        if (!parent || parent.deleted_at !== null || parent.kind !== "folder" || parent.space_id !== space.id) throw fail.notFound("The destination folder no longer exists");
      }
      const existing = findChild(db, space.id, parent?.id ?? null, name);
      if (existing) {
        if (input.onConflict === "rename") name = freeName(db, space.id, parent?.id ?? null, name);
        else if (input.onConflict === "fail") throw fail.conflict(`A ${existing.kind} named "${existing.name}" already exists here`);
        else if (existing.kind === "folder") throw fail.conflict(`A folder named "${existing.name}" already exists here`);
        else target = existing;
      }
    }

    if (input.expectedVersionId !== undefined && input.expectedVersionId !== null) {
      if (!target || target.current_version_id !== input.expectedVersionId)
        throw fail.precondition("The file was changed by someone else", { currentVersionId: target?.current_version_id ?? null });
    }
    if (input.expectedSha256 && target) {
      const current = target.current_version_id ? (db.query("SELECT blob_sha256 FROM versions WHERE id = ?").get(target.current_version_id) as { blob_sha256: string } | null) : null;
      if (input.expectedSha256 !== "*" && current?.blob_sha256 !== input.expectedSha256) throw fail.precondition("The file was changed by someone else", { currentVersionId: target.current_version_id });
    }

    assertQuota(db, space.id, Math.max(0, input.blob.size - (target ? prunableBytes(db, target.id) : 0)));
    recordBlob(db, input.blob);

    if (target) {
      const version = insertVersion(db, { nodeId: target.id, blob: input.blob, mime: input.mime, message: input.message, source: input.source, userId: input.userId });
      let node = setCurrent(db, target, version, input.userId);
      addUsage(db, space.id, input.blob.size);
      pruneVersions(db, node);
      markContentPending(db, node.seq);
      node = getNode(db, node.id)!;
      return { node, version, created: false, space };
    }

    let node = insertNode(db, { space, parent, name, kind: "file", userId: input.userId, size: input.blob.size, mimeType: input.mime });
    const version = insertVersion(db, { nodeId: node.id, blob: input.blob, mime: input.mime, message: input.message, source: input.source, userId: input.userId });
    node = setCurrent(db, node, version, input.userId);
    addUsage(db, space.id, input.blob.size);
    indexNewNode(db, node);
    touch(db, parent, input.userId);
    return { node: getNode(db, node.id)!, version, created: true, space };
  });
}

/** Adds a version that reuses an existing version's blob (restore). */
export function commitRestore(db: DB, nodeId: string, versionId: string, userId: string, message: string | null): CommitResult {
  return tx(db, () => {
    const node = getNode(db, nodeId);
    if (!node || node.deleted_at !== null || node.kind !== "file") throw fail.notFound();
    const old = db.query("SELECT * FROM versions WHERE id = ? AND node_id = ?").get(versionId, nodeId) as VersionRow | null;
    if (!old) throw fail.notFound("Version not found");
    const space = getSpace(db, node.space_id)!;
    assertQuota(db, space.id, Math.max(0, old.size - prunableBytes(db, nodeId)));
    const version = insertVersion(db, {
      nodeId,
      blob: { sha256: old.blob_sha256, size: old.size },
      mime: old.mime_type,
      message: message ?? `Restored version ${old.number}`,
      source: "restore",
      restoredFrom: old.number,
      userId,
    });
    const updated = setCurrent(db, node, version, userId);
    addUsage(db, space.id, old.size);
    pruneVersions(db, updated);
    markContentPending(db, updated.seq);
    return { node: getNode(db, nodeId)!, version, created: false, space };
  });
}

/** Deletes a non-current version and releases its storage. */
export function removeVersion(db: DB, nodeId: string, versionId: string) {
  return tx(db, () => {
    const node = getNode(db, nodeId);
    if (!node || node.deleted_at !== null) throw fail.notFound();
    const version = db.query("SELECT * FROM versions WHERE id = ? AND node_id = ?").get(versionId, nodeId) as VersionRow | null;
    if (!version) throw fail.notFound("Version not found");
    if (node.current_version_id === version.id) throw fail.conflict("The current version cannot be deleted");
    db.query("DELETE FROM versions WHERE id = ?").run(version.id);
    addUsage(db, node.space_id, -version.size);
    return version;
  });
}

/**
 * Cheap early checks for a write (before an upload is read): name conflicts and the expected-version precondition.
 * commitWrite repeats them atomically, so this only saves the client from sending a body that would be refused.
 */
export function precheckWrite(db: DB, input: { space: SpaceRow; parent: NodeRow | null; name: string; onConflict: ConflictPolicy; expectedVersionId?: string | null }) {
  const existing = findChild(db, input.space.id, input.parent?.id ?? null, input.name);
  if (existing) {
    if (input.onConflict === "fail") throw fail.conflict(`A ${existing.kind} named "${existing.name}" already exists here`);
    if (input.onConflict === "version" && existing.kind === "folder") throw fail.conflict(`A folder named "${existing.name}" already exists here`);
  }
  if (input.expectedVersionId) {
    const target = existing && existing.kind === "file" && input.onConflict === "version" ? existing : null;
    if (!target || target.current_version_id !== input.expectedVersionId) throw fail.precondition("The file was changed by someone else", { currentVersionId: target?.current_version_id ?? null });
  }
}
