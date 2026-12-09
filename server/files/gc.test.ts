import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir as mkdirp, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { recordBlob } from "../blobs";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { BLOB_GRACE_MS, cleanupTempFiles, collectBlobs, reconcileSearch, removeOrphanBlobFiles, repairStorageUsage, startJobs } from "./gc";
import { groupSpace, mkdir, personal, upload } from "./testing";

let t: TestApp;
let alice: TestUser;

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice" });
});
afterAll(() => t.cleanup());

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const blobRow = (hash: string) => t.ctx.db.query("SELECT * FROM blobs WHERE sha256 = ?").get(hash) as { sha256: string; unreferenced_at: string | null; created_at: string } | null;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe("blob collection", () => {
  test("a blob nothing references is removed after the grace period, not before", async () => {
    const space = personal(t, alice);
    const file = (await upload(alice, space, "temp.txt", "garbage-collect me")).node;
    const hash = sha("garbage-collect me");
    expect(blobRow(hash)!.unreferenced_at).toBeNull();
    expect(await collectBlobs(t.ctx)).toBe(0);

    await alice.request(`/api/nodes/${file.id}?permanent=true`, { method: "DELETE" });
    expect(blobRow(hash)!.unreferenced_at).not.toBeNull(); // the trigger noted when it became unreferenced
    expect(await collectBlobs(t.ctx)).toBe(0); // within the hour: kept
    expect(await t.ctx.blobs.exists(hash)).toBe(true);
    t.ctx.db.query("UPDATE blobs SET unreferenced_at = ? WHERE sha256 = ?").run(ago(BLOB_GRACE_MS + 1000), hash);
    expect(await collectBlobs(t.ctx)).toBe(1);
    expect(blobRow(hash)).toBeNull();
    expect(await t.ctx.blobs.exists(hash)).toBe(false);
  });

  test("shared content survives until its last version is gone and is re-protected when used again", async () => {
    const space = personal(t, alice);
    const one = (await upload(alice, space, "one.txt", "shared bytes")).node;
    const two = (await upload(alice, space, "two.txt", "shared bytes")).node;
    const hash = sha("shared bytes");
    await alice.request(`/api/nodes/${one.id}?permanent=true`, { method: "DELETE" });
    expect(blobRow(hash)!.unreferenced_at).toBeNull(); // still used by two.txt
    expect(await collectBlobs(t.ctx, { graceMs: 0 })).toBe(0);
    await alice.request(`/api/nodes/${two.id}?permanent=true`, { method: "DELETE" });
    expect(blobRow(hash)!.unreferenced_at).not.toBeNull();
    // Uploading the same content again within the grace period revives the blob.
    await upload(alice, space, "again.txt", "shared bytes");
    expect(blobRow(hash)!.unreferenced_at).toBeNull();
    expect(await collectBlobs(t.ctx, { graceMs: 0 })).toBe(0);
    expect(await t.ctx.blobs.exists(hash)).toBe(true);
  });

  test("pinned blobs are never collected, so an upload in flight cannot lose its bytes", async () => {
    const content = "in flight content";
    const hash = sha(content);
    const blob = await t.ctx.blobs.put(new Blob([content]).stream(), { maxBytes: 1000 });
    recordBlob(t.ctx.db, blob); // recorded but no version yet
    t.ctx.db.query("UPDATE blobs SET created_at = ? WHERE sha256 = ?").run(ago(2 * BLOB_GRACE_MS), hash);
    expect(await collectBlobs(t.ctx, { graceMs: 0 })).toBe(0);
    expect(await t.ctx.blobs.exists(hash)).toBe(true);
    t.ctx.blobs.release(blob.sha256);
    expect(await collectBlobs(t.ctx)).toBe(1); // abandoned: collected once released
    expect(await t.ctx.blobs.exists(hash)).toBe(false);
  });

  test("collection racing with an upload of the same content is safe", async () => {
    const space = personal(t, alice);
    const content = "racing content ".repeat(1000);
    const hash = sha(content);
    // The content exists as an unreferenced blob that is due for collection...
    const seed = await t.ctx.blobs.put(new Blob([content]).stream(), { maxBytes: 1_000_000 });
    recordBlob(t.ctx.db, seed);
    t.ctx.blobs.release(seed.sha256);
    t.ctx.db.query("UPDATE blobs SET unreferenced_at = ? WHERE sha256 = ?").run(ago(2 * BLOB_GRACE_MS), hash);
    // ...while a client uploads the same bytes and the collector runs at the same moment.
    const [uploaded] = await Promise.all([upload(alice, space, "racing.txt", content), collectBlobs(t.ctx), collectBlobs(t.ctx)]);
    expect(await t.ctx.blobs.exists(hash)).toBe(true);
    expect(await (await alice.request(`/api/nodes/${uploaded.node.id}/content`)).text()).toBe(content);
    expect(blobRow(hash)).not.toBeNull();
  });

  test("deleting a group frees the blobs of its space once the grace period passes", async () => {
    const group = t.group({ name: "Cascade Group", admin: alice });
    await upload(alice, groupSpace(t, group), "g.txt", "group only bytes");
    const hash = sha("group only bytes");
    t.ctx.db.query("DELETE FROM groups WHERE id = ?").run(group.id);
    expect(blobRow(hash)!.unreferenced_at).not.toBeNull();
    expect(await collectBlobs(t.ctx, { graceMs: 0 })).toBeGreaterThanOrEqual(1);
    expect(await t.ctx.blobs.exists(hash)).toBe(false);
  });

  test("files in the store that no row knows about are removed after the grace period", async () => {
    const orphan = sha("orphan on disk");
    const dir = join(t.ctx.blobs.root, orphan.slice(0, 2), orphan.slice(2, 4));
    await mkdirp(dir, { recursive: true });
    const path = join(dir, orphan);
    await writeFile(path, "orphan on disk");
    expect(await removeOrphanBlobFiles(t.ctx)).toBe(0); // fresh: might belong to a write in progress
    const old = new Date(Date.now() - 2 * BLOB_GRACE_MS);
    await utimes(path, old, old);
    // A file with a row is kept, however old.
    await upload(alice, personal(t, alice), "known.txt", "known bytes");
    const knownPath = t.ctx.blobs.path(sha("known bytes"));
    await utimes(knownPath, old, old);
    expect(await removeOrphanBlobFiles(t.ctx)).toBe(1);
    expect(await Bun.file(path).exists()).toBe(false);
    expect(await Bun.file(knownPath).exists()).toBe(true);
  });

  test("old temp files are removed", async () => {
    const stale = join(t.ctx.blobs.tmp, "stale.part");
    const fresh = join(t.ctx.blobs.tmp, "fresh.part");
    await writeFile(stale, "x");
    await writeFile(fresh, "y");
    const old = new Date(Date.now() - 2 * 24 * 3600_000);
    await utimes(stale, old, old);
    expect(await cleanupTempFiles(t.ctx)).toBe(1);
    expect(await readdir(t.ctx.blobs.tmp)).toEqual(["fresh.part"]);
    await Bun.file(fresh).delete();
  });
});

describe("maintenance jobs", () => {
  test("storage usage is repaired when it drifted", async () => {
    const user = t.user({ name: "Drifter" });
    const space = personal(t, user);
    await upload(user, space, "a.txt", "12345");
    t.ctx.db.query("UPDATE spaces SET used_bytes = 99999 WHERE id = ?").run(space);
    const quiet = console.warn;
    console.warn = () => {};
    const drifted = repairStorageUsage(t.ctx);
    console.warn = quiet;
    expect(drifted).toContainEqual({ spaceId: space, was: 99999, now: 5 });
    expect((t.ctx.db.query("SELECT used_bytes FROM spaces WHERE id = ?").get(space) as { used_bytes: number }).used_bytes).toBe(5);
    expect(repairStorageUsage(t.ctx).filter((d) => d.spaceId === space)).toEqual([]);
  });

  test("reconcileSearch is idempotent on a healthy index", () => {
    reconcileSearch(t.ctx);
    expect(reconcileSearch(t.ctx)).toEqual({ registered: 0, removed: 0 });
  });

  test("the scheduler starts and stops cleanly", async () => {
    const stop = startJobs(t.ctx);
    stop();
    stop();
    const stats = await stat(t.dataDir);
    expect(stats.isDirectory()).toBe(true);
  });

  test("a folder tree with many nodes is deleted promptly (cascades use indexes)", async () => {
    const user = t.user({ name: "Bulk" });
    const space = personal(t, user);
    const root = await mkdir(user, space, null, "Bulk");
    // 3,000 nodes inserted directly: the point is the cost of deleting them.
    const insert = t.ctx.db.query(
      `INSERT INTO nodes (id, space_id, parent_id, kind, name, name_key, path, depth, created_at, updated_at) VALUES (?, ?, ?, 'folder', ?, ?, ?, 1, ?, ?)`,
    );
    const rootRow = t.ctx.db.query("SELECT path FROM nodes WHERE id = ?").get(root.id) as { path: string };
    const at = new Date().toISOString();
    t.ctx.db.transaction(() => {
      for (let i = 0; i < 3000; i++) {
        const id = crypto.randomUUID();
        insert.run(id, space, root.id, `child ${i}`, `child ${i}`, `${rootRow.path}${id}/`, at, at);
      }
    })();
    const started = performance.now();
    const res = await user.request(`/api/nodes/${root.id}?permanent=true`, { method: "DELETE" });
    expect(res.status).toBe(204);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM nodes WHERE space_id = ?").get(space)).toEqual({ n: 0 });
  });
});
