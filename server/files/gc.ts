/**
 * Background maintenance for the files module:
 *  - blob garbage collection (blobs no version references for over an hour, and orphan files without a row),
 *  - trash retention purge,
 *  - expired resumable upload sessions and stale temp files,
 *  - search index reconciliation (rows of nodes deleted by cascade),
 *  - storage usage repair.
 * Every job is safe to run at any time and to run twice; `startJobs` schedules them.
 */
import { opendir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { NodeRow } from "../access";
import { recordAudit } from "../auth/audit";
import type { AppContext } from "../http";
import { getInstanceSettings } from "../settings-core";
import { filesRuntime } from "./runtime";
import { reconcileIndex } from "./indexer";
import { repairUsage } from "./quota";
import { purgeTrashRoots } from "./trash";
import { uploadsDir } from "./uploads";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export const BLOB_GRACE_MS = HOUR;

/** Removes blobs that have had no version for `graceMs`. Returns how many were deleted. */
export async function collectBlobs(ctx: AppContext, options: { graceMs?: number; limit?: number } = {}): Promise<number> {
  const { db, blobs } = ctx;
  const cutoff = new Date(Date.now() - (options.graceMs ?? BLOB_GRACE_MS)).toISOString();
  let removed = 0;
  for (;;) {
    const rows = db
      .query(
        `SELECT sha256 FROM blobs b
         WHERE NOT EXISTS (SELECT 1 FROM versions v WHERE v.blob_sha256 = b.sha256)
           AND ((b.unreferenced_at IS NOT NULL AND b.unreferenced_at <= ?1) OR (b.unreferenced_at IS NULL AND b.created_at <= ?1))
         LIMIT 200`,
      )
      .all(cutoff) as { sha256: string }[];
    if (rows.length === 0) return removed;
    let progress = 0;
    for (const { sha256 } of rows) {
      if (await blobs.collect(db, sha256)) {
        removed++;
        progress++;
      }
    }
    // Pinned blobs stay in the result set; stop instead of spinning.
    if (progress === 0 || (options.limit !== undefined && removed >= options.limit)) return removed;
  }
}

/** Deletes blob files that are not in the blobs table and are older than `graceMs` (leftovers of crashed writes). */
export async function removeOrphanBlobFiles(ctx: AppContext, options: { graceMs?: number } = {}): Promise<number> {
  const { db, blobs } = ctx;
  const cutoff = Date.now() - (options.graceMs ?? BLOB_GRACE_MS);
  const known = db.query("SELECT 1 FROM blobs WHERE sha256 = ?");
  let removed = 0;
  const root = blobs.root;
  let top;
  try {
    top = await readdir(root);
  } catch {
    return 0;
  }
  for (const a of top) {
    let second: string[];
    try {
      second = await readdir(join(root, a));
    } catch {
      continue;
    }
    for (const b of second) {
      let names: string[];
      try {
        names = await readdir(join(root, a, b));
      } catch {
        continue;
      }
      for (const name of names) {
        if (!/^[0-9a-f]{64}$/.test(name) || blobs.isPinned(name) || known.get(name)) continue;
        try {
          const path = join(root, a, b, name);
          if ((await stat(path)).mtimeMs > cutoff) continue;
          // Re-check right before deleting: a writer may have recorded the blob meanwhile.
          if (blobs.isPinned(name) || known.get(name)) continue;
          await rm(path, { force: true });
          removed++;
        } catch {
          /* gone already */
        }
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  return removed;
}

/** Permanently deletes trash items older than the retention period (0 keeps them forever). */
export async function purgeExpiredTrash(ctx: AppContext, options: { now?: number } = {}): Promise<{ items: number; nodes: number; bytes: number }> {
  const { db } = ctx;
  const days = getInstanceSettings(db).trashRetentionDays;
  if (!days || days <= 0) return { items: 0, nodes: 0, bytes: 0 };
  const cutoff = new Date((options.now ?? Date.now()) - days * DAY).toISOString();
  const result = await purgeTrashRoots(db, () => db.query("SELECT * FROM nodes WHERE trash_root_id = id AND deleted_at < ? ORDER BY deleted_at ASC LIMIT 50").all(cutoff) as NodeRow[]);
  if (result.items > 0) recordAudit(db, { actorId: null, action: "trash.purge", details: { items: result.items, nodes: result.nodes, bytes: result.bytes, retentionDays: days } });
  return result;
}

/** Removes expired upload sessions and their data, and upload files nobody owns. Returns the number of sessions removed. */
export async function cleanupUploads(ctx: AppContext, options: { now?: number } = {}): Promise<number> {
  const { db } = ctx;
  const at = new Date(options.now ?? Date.now()).toISOString();
  const { busyUploads } = filesRuntime(ctx);
  const expired = db.query("SELECT id FROM uploads WHERE expires_at <= ?").all(at) as { id: string }[];
  let removed = 0;
  for (const { id } of expired) {
    if (busyUploads.has(id)) continue;
    db.query("DELETE FROM uploads WHERE id = ?").run(id);
    await rm(join(uploadsDir(ctx), id), { force: true });
    removed++;
  }
  // Files without a session (a crash between creating the file and the row, or a user that was deleted).
  let names: string[] = [];
  try {
    names = await readdir(uploadsDir(ctx));
  } catch {
    /* no uploads yet */
  }
  const sessionExists = db.query("SELECT 1 FROM uploads WHERE id = ?");
  for (const name of names) {
    if (busyUploads.has(name) || sessionExists.get(name)) continue;
    try {
      const path = join(uploadsDir(ctx), name);
      if ((await stat(path)).mtimeMs < (options.now ?? Date.now()) - DAY) await rm(path, { force: true, recursive: true });
    } catch {
      /* gone already */
    }
  }
  return removed;
}

/** Deletes leftover temp files (`DATA_DIR/tmp/*.part`) older than a day. */
export async function cleanupTempFiles(ctx: AppContext, options: { now?: number } = {}): Promise<number> {
  let removed = 0;
  let dir;
  try {
    dir = await opendir(ctx.blobs.tmp);
  } catch {
    return 0;
  }
  const cutoff = (options.now ?? Date.now()) - DAY;
  for await (const entry of dir) {
    if (!entry.isFile()) continue;
    try {
      const path = join(ctx.blobs.tmp, entry.name);
      if ((await stat(path)).mtimeMs < cutoff) {
        await rm(path, { force: true });
        removed++;
      }
    } catch {
      /* gone already */
    }
  }
  return removed;
}

/** Recomputes every space's used_bytes; logs and returns the spaces that had drifted. */
export function repairStorageUsage(ctx: AppContext) {
  const drifted = repairUsage(ctx.db);
  for (const d of drifted) console.warn(`Storage usage of space ${d.spaceId} was ${d.was} bytes, corrected to ${d.now}`);
  return drifted;
}

/** Repairs the search index and wakes the indexer when it found work. */
export function reconcileSearch(ctx: AppContext) {
  const result = reconcileIndex(ctx.db);
  if (result.registered > 0) filesRuntime(ctx).indexer.kick();
  return result;
}

interface Job {
  name: string;
  everyMs: number;
  firstDelayMs: number;
  run: (ctx: AppContext) => Promise<unknown> | unknown;
}

const JOBS: Job[] = [
  { name: "trash retention", everyMs: 15 * 60 * 1000, firstDelayMs: 20_000, run: (ctx) => purgeExpiredTrash(ctx) },
  { name: "blob collection", everyMs: 15 * 60 * 1000, firstDelayMs: 40_000, run: (ctx) => collectBlobs(ctx) },
  { name: "upload cleanup", everyMs: 30 * 60 * 1000, firstDelayMs: 30_000, run: async (ctx) => { await cleanupUploads(ctx); await cleanupTempFiles(ctx); } },
  { name: "search reconcile", everyMs: HOUR, firstDelayMs: 10_000, run: (ctx) => reconcileSearch(ctx) },
  { name: "usage repair", everyMs: DAY, firstDelayMs: 15_000, run: (ctx) => repairStorageUsage(ctx) },
  { name: "orphan blob files", everyMs: DAY, firstDelayMs: 120_000, run: (ctx) => removeOrphanBlobFiles(ctx) },
];

/** Schedules the maintenance jobs; returns a function that stops them. */
export function startJobs(ctx: AppContext): () => void {
  const timers: Timer[] = [];
  let stopped = false;
  for (const job of JOBS) {
    let running = false;
    const tick = async () => {
      if (stopped || running) return;
      running = true;
      try {
        await job.run(ctx);
      } catch (error) {
        console.error(`Files job "${job.name}" failed`, error);
      } finally {
        running = false;
      }
    };
    const first = setTimeout(() => {
      void tick();
      const repeat = setInterval(() => void tick(), job.everyMs);
      repeat.unref?.();
      timers.push(repeat);
    }, job.firstDelayMs);
    first.unref?.();
    timers.push(first);
  }
  return () => {
    stopped = true;
    for (const timer of timers) {
      clearTimeout(timer);
      clearInterval(timer);
    }
  };
}
