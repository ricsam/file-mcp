/**
 * The search indexer: a background loop that brings `search_index` in line with the nodes table.
 *
 * Mutations mark work in `search_state` (see search-index.ts); this loop does it in small steps so requests never
 * wait for text extraction:
 *  - `meta_dirty` rows get their index rows created or brought in line with the nodes table;
 *  - `pending` rows (a new current version) get their content extracted in a Worker and written to the index;
 *  - extraction results are recorded per version: indexed, skipped (with a reason) or failed (with the error).
 * `kick()` schedules a run soon after a write; `drain()` runs until nothing is left (used by tests and shutdown).
 */
import { type NodeRow } from "../access";
import { type DB, now } from "../db";
import type { AppContext } from "../http";
import { ExtractionRunner } from "./extract/runner";
import { syncNodeMeta } from "./search-index";

const BATCH = 25;
const KICK_DELAY_MS = 40;
const POLL_MS = 30_000;

interface StateRow {
  node_seq: number;
  version_id: string | null;
  status: "pending" | "indexed" | "skipped" | "failed";
  meta_dirty: number;
}

export class Indexer {
  readonly runner: ExtractionRunner;
  private started = false;
  /** Set by stop(): a run in progress finishes its current node and ends (the database is about to close). */
  private closed = false;
  private running: Promise<void> | null = null;
  private again = false;
  private kickTimer: Timer | null = null;
  private pollTimer: Timer | null = null;

  constructor(
    readonly ctx: AppContext,
    runner?: ExtractionRunner,
  ) {
    this.runner = runner ?? new ExtractionRunner();
  }

  /** Starts the background loop (the files module's start()); returns a function stopping it. */
  start(): () => void {
    this.started = true;
    this.closed = false;
    this.pollTimer = setInterval(() => this.kick(), POLL_MS);
    this.pollTimer.unref?.();
    this.kick();
    return () => this.stop();
  }

  stop() {
    this.started = false;
    this.closed = true;
    if (this.kickTimer) clearTimeout(this.kickTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.kickTimer = this.pollTimer = null;
    this.runner.close();
  }

  /** Something changed: process pending work soon. A no-op until start() (tests call drain() instead). */
  kick() {
    if (!this.started || this.kickTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      void this.drain().catch((error) => console.error("Search indexing failed", error));
    }, KICK_DELAY_MS);
    this.kickTimer.unref?.();
  }

  /** Processes everything that is pending, including work added meanwhile. */
  drain(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.processAll();
      } while (this.again);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async processAll() {
    const { db } = this.ctx;
    for (;;) {
      if (this.closed) return;
      const batch = db.query("SELECT node_seq FROM search_state WHERE status = 'pending' OR meta_dirty = 1 ORDER BY updated_at ASC, node_seq ASC LIMIT ?").all(BATCH) as { node_seq: number }[];
      if (batch.length === 0) return;
      for (const { node_seq } of batch) {
        if (this.closed) return;
        try {
          await this.processNode(node_seq);
        } catch (error) {
          console.error(`Indexing node #${node_seq} failed`, error);
          // Never retry a broken node in a tight loop.
          db.query("UPDATE search_state SET status = 'failed', error = ?, meta_dirty = 0, updated_at = ? WHERE node_seq = ?").run(String((error as Error)?.message ?? error).slice(0, 500), now(), node_seq);
        }
      }
    }
  }

  private async processNode(seq: number) {
    const { db, blobs } = this.ctx;
    const node = db.query("SELECT * FROM nodes WHERE seq = ?").get(seq) as NodeRow | null;
    if (!node) {
      removeRows(db, seq);
      return;
    }
    const state = db.query("SELECT node_seq, version_id, status, meta_dirty FROM search_state WHERE node_seq = ?").get(seq) as StateRow | null;
    if (!state) return;

    // The node's own name: cheap, always brought up to date.
    syncNodeMeta(db, node);
    if (state.meta_dirty) db.query("UPDATE search_state SET meta_dirty = 0 WHERE node_seq = ?").run(seq);
    if (state.status !== "pending") return;

    if (node.kind !== "file" || !node.current_version_id) {
      db.query("UPDATE search_state SET status = 'indexed', version_id = NULL, error = NULL, updated_at = ? WHERE node_seq = ?").run(now(), seq);
      return;
    }
    const versionId = node.current_version_id;
    const version = db.query("SELECT blob_sha256, size, mime_type FROM versions WHERE id = ?").get(versionId) as { blob_sha256: string; size: number; mime_type: string } | null;
    if (!version) return;

    let outcome: { status: "indexed" | "skipped" | "failed"; text: string; message: string | null };
    try {
      const result = await this.runner.run({ path: blobs.path(version.blob_sha256), mime: version.mime_type, name: node.name, size: version.size });
      outcome = result.status === "indexed" ? { status: "indexed", text: result.text, message: null } : { status: "skipped", text: "", message: result.reason };
    } catch (error) {
      outcome = { status: "failed", text: "", message: String((error as Error)?.message ?? error).slice(0, 500) };
    }

    // Only record the result when the file still has the version we read (it may have changed meanwhile).
    db.transaction(() => {
      const current = db.query("SELECT current_version_id FROM nodes WHERE seq = ?").get(seq) as { current_version_id: string | null } | null;
      if (!current || current.current_version_id !== versionId) return;
      db.query("UPDATE search_index SET content = ? WHERE rowid = ?").run(outcome.text, seq);
      db.query("UPDATE search_state SET version_id = ?, status = ?, error = ?, updated_at = ? WHERE node_seq = ?").run(versionId, outcome.status, outcome.message, now(), seq);
    }).immediate();
  }

  /** Repairs the index: nodes without state get registered, rows of deleted nodes are removed. Returns what changed. */
  reconcile(): { registered: number; removed: number } {
    return reconcileIndex(this.ctx.db);
  }
}

function removeRows(db: DB, seq: number) {
  db.query("DELETE FROM search_index WHERE rowid = ?").run(seq);
  db.query("DELETE FROM search_folders WHERE rowid = ?").run(seq);
  db.query("DELETE FROM search_state WHERE node_seq = ?").run(seq);
}

/**
 * Registers nodes that have no search_state row (they get indexed by the loop), restores folder names missing from
 * search_folders, and deletes index rows whose node no longer exists, e.g. after a group was deleted and its nodes were
 * removed by cascade.
 */
export function reconcileIndex(db: DB): { registered: number; removed: number } {
  return db.transaction(() => {
    const at = now();
    // Statements on FTS5 tables report the rows FTS5 writes to its own tables as changes too (a single row can be 7 or
    // 38), so the rows to repair are counted first.
    const count = (sql: string) => (db.query(sql).get() as { n: number }).n;
    const registered = db
      .query(
        `INSERT OR IGNORE INTO search_state (node_seq, version_id, status, error, updated_at, meta_dirty)
         SELECT seq, NULL, CASE kind WHEN 'folder' THEN 'indexed' ELSE 'pending' END, NULL, ?, 1 FROM nodes WHERE seq NOT IN (SELECT node_seq FROM search_state)`,
      )
      .run(at).changes;
    const missingFolders = count("SELECT count(*) AS n FROM nodes WHERE kind = 'folder' AND seq NOT IN (SELECT rowid FROM search_folders)");
    if (missingFolders) db.query("INSERT INTO search_folders (rowid, name) SELECT seq, name FROM nodes WHERE kind = 'folder' AND seq NOT IN (SELECT rowid FROM search_folders)").run();
    const orphanStates = db.query("DELETE FROM search_state WHERE node_seq NOT IN (SELECT seq FROM nodes)").run().changes;
    const orphanRows = count("SELECT count(*) AS n FROM search_index WHERE rowid NOT IN (SELECT seq FROM nodes)");
    if (orphanRows) db.query("DELETE FROM search_index WHERE rowid NOT IN (SELECT seq FROM nodes)").run();
    const orphanFolders = count("SELECT count(*) AS n FROM search_folders WHERE rowid NOT IN (SELECT seq FROM nodes WHERE kind = 'folder')");
    if (orphanFolders) db.query("DELETE FROM search_folders WHERE rowid NOT IN (SELECT seq FROM nodes WHERE kind = 'folder')").run();
    return { registered: Math.max(registered, missingFolders), removed: Math.max(orphanStates, orphanRows, orphanFolders) };
  }).immediate();
}
