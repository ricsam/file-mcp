/**
 * Synchronous search-index maintenance, called inside the transactions that change nodes.
 *
 * Every node has a `search_index` row (rowid = nodes.seq) holding its own name and, for files, extracted text; every
 * folder also has a row in `search_folders` (its name). The names of a node's ancestors are deliberately not stored:
 * which ancestors a caller may see depends on the caller, so matching through ancestors happens when searching, from
 * the folders the caller can view (server/files/search.ts). `search_index.folder_path` is a leftover of the first
 * implementation and stays empty.
 *
 * `search_state` says what the background indexer still has to do for a node:
 *  - `status` is the outcome of content extraction for `version_id`: `pending` means the node's current version still
 *    has to be extracted;
 *  - `meta_dirty` means the node's rows may be missing or stale (the indexer repairs them, see reconcileIndex).
 * New nodes are searchable by name immediately; content follows. Renaming or moving a folder touches only that folder's
 * rows. Trashing does not touch the index (queries filter deleted_at); permanent deletion removes the rows.
 */
import type { NodeRow } from "../access";
import { type DB, now } from "../db";

/** Registers a new node. Files start `pending` (content not extracted yet) unless `extracted` text is supplied. */
export function indexNewNode(db: DB, node: Pick<NodeRow, "seq" | "name" | "kind">, extracted?: { versionId: string; content: string }) {
  db.query("INSERT INTO search_index (rowid, name, folder_path, content) VALUES (?, ?, '', ?)").run(node.seq, node.name, extracted?.content ?? "");
  if (node.kind === "folder") db.query("INSERT OR REPLACE INTO search_folders (rowid, name) VALUES (?, ?)").run(node.seq, node.name);
  const status = node.kind === "folder" || extracted ? "indexed" : "pending";
  db.query("INSERT OR REPLACE INTO search_state (node_seq, version_id, status, error, updated_at, meta_dirty) VALUES (?, ?, ?, NULL, ?, 0)").run(node.seq, extracted?.versionId ?? null, status, now());
}

/** A file got a new current version: its content has to be extracted again. */
export function markContentPending(db: DB, seq: number) {
  db.query(
    `INSERT INTO search_state (node_seq, version_id, status, error, updated_at, meta_dirty) VALUES (?, NULL, 'pending', NULL, ?, 0)
     ON CONFLICT(node_seq) DO UPDATE SET status = 'pending', error = NULL, updated_at = excluded.updated_at`,
  ).run(seq, now());
}

/** Brings a node's own name in the index in line with the nodes table (and registers the node when it has no rows). */
export function syncNodeMeta(db: DB, node: NodeRow) {
  const row = db.query("SELECT name, folder_path FROM search_index WHERE rowid = ?").get(node.seq) as { name: string; folder_path: string } | null;
  if (!row) {
    // Not indexed yet (e.g. created by raw SQL): register it; the indexer extracts content later.
    indexNewNode(db, node);
    return;
  }
  // folder_path must stay empty: clearing it also repairs rows written by earlier versions.
  if (row.name !== node.name || row.folder_path !== "") db.query("UPDATE search_index SET name = ?, folder_path = '' WHERE rowid = ?").run(node.name, node.seq);
  if (node.kind === "folder") {
    const folder = db.query("SELECT name FROM search_folders WHERE rowid = ?").get(node.seq) as { name: string } | null;
    if (!folder) db.query("INSERT INTO search_folders (rowid, name) VALUES (?, ?)").run(node.seq, node.name);
    else if (folder.name !== node.name) db.query("UPDATE search_folders SET name = ? WHERE rowid = ?").run(node.name, node.seq);
  }
}

/** Removes a subtree's rows from the index. Call before deleting the nodes themselves. */
export function removeSubtreeFromIndex(db: DB, path: string) {
  const [lo, hi] = [path, `${path.slice(0, -1)}0`];
  db.query("DELETE FROM search_index WHERE rowid IN (SELECT seq FROM nodes WHERE path >= ? AND path < ?)").run(lo, hi);
  db.query("DELETE FROM search_folders WHERE rowid IN (SELECT seq FROM nodes WHERE path >= ? AND path < ?)").run(lo, hi);
  db.query("DELETE FROM search_state WHERE node_seq IN (SELECT seq FROM nodes WHERE path >= ? AND path < ?)").run(lo, hi);
}
