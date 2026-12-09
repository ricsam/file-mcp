/**
 * Storage accounting. `spaces.used_bytes` is the sum of the sizes of all versions of all files in a space, trash
 * included. Every code path that adds, removes or moves versions adjusts it inside the same transaction.
 */
import { type SpaceRow, getSpace } from "../access";
import type { DB } from "../db";
import { fail } from "../http";
import { getInstanceSettings } from "../settings-core";

/** The quota that applies to a space in bytes (its own override or the instance default), or null for unlimited. */
export function quotaOf(db: DB, space: SpaceRow): number | null {
  if (space.quota_bytes !== null) return space.quota_bytes;
  const settings = getInstanceSettings(db);
  return space.kind === "personal" ? settings.defaultPersonalQuotaBytes : settings.defaultGroupQuotaBytes;
}

/** Throws 507 when adding `extra` bytes would exceed the space's quota. */
export function assertQuota(db: DB, spaceId: string, extra: number) {
  if (extra <= 0) return;
  const space = getSpace(db, spaceId);
  if (!space) throw fail.notFound("Space not found");
  const quota = quotaOf(db, space);
  if (quota !== null && space.used_bytes + extra > quota) {
    const free = Math.max(0, quota - space.used_bytes);
    throw fail.quota(`Storage quota exceeded: ${extra} bytes needed, ${free} bytes free of ${quota}`);
  }
}

/** Adds (or, when negative, removes) bytes from a space's usage. */
export function addUsage(db: DB, spaceId: string, delta: number) {
  if (delta === 0) return;
  db.query("UPDATE spaces SET used_bytes = MAX(0, used_bytes + ?) WHERE id = ?").run(delta, spaceId);
}

/** The true usage of a space: the sum of every version of every node in it. */
export function measureUsage(db: DB, spaceId: string): number {
  const row = db.query("SELECT COALESCE(SUM(v.size), 0) AS total FROM versions v JOIN nodes n ON n.id = v.node_id WHERE n.space_id = ?").get(spaceId) as { total: number };
  return row.total;
}

/** Recomputes used_bytes for every space (or one) and returns the spaces whose stored value was wrong. */
export function repairUsage(db: DB, spaceId?: string): { spaceId: string; was: number; now: number }[] {
  const rows = db
    .query(
      `SELECT s.id, s.used_bytes AS was, COALESCE((SELECT SUM(v.size) FROM versions v JOIN nodes n ON n.id = v.node_id WHERE n.space_id = s.id), 0) AS now
       FROM spaces s ${spaceId ? "WHERE s.id = ?" : ""}`,
    )
    .all(...(spaceId ? [spaceId] : [])) as { id: string; was: number; now: number }[];
  const drifted = rows.filter((r) => r.was !== r.now);
  for (const row of drifted) db.query("UPDATE spaces SET used_bytes = ? WHERE id = ?").run(row.now, row.id);
  return drifted.map((r) => ({ spaceId: r.id, was: r.was, now: r.now }));
}
