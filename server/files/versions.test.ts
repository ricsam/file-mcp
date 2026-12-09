import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { FileNode, VersionDiff, VersionSummary, WriteResult } from "../../shared/types";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { collectBlobs } from "./gc";
import { DIFF_LIMITS } from "./versions";
import { errorOf, mkdir, personal, sendJson, upload } from "./testing";

let t: TestApp;
let alice: TestUser, bob: TestUser, carol: TestUser;

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice" });
  bob = t.user({ name: "Bob" });
  carol = t.user({ name: "Carol" });
});
afterAll(() => t.cleanup());

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const used = (spaceId: string) => (t.ctx.db.query("SELECT used_bytes FROM spaces WHERE id = ?").get(spaceId) as { used_bytes: number }).used_bytes;
const share = (nodeId: string, user: TestUser, role: "viewer" | "editor") =>
  t.ctx.db.query("INSERT INTO shares (id, node_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(crypto.randomUUID(), nodeId, user.user.id, role, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
const versions = async (user: TestUser, node: FileNode) => (await user.json<{ versions: VersionSummary[] }>(`/api/nodes/${node.id}/versions`)).versions;

async function threeVersions(user: TestUser, name = "history.txt") {
  const space = personal(t, user);
  const v1 = await upload(user, space, name, "line one\nline two\nline three\n", { message: "initial" });
  const v2 = await upload(user, space, name, "line one\nline 2\nline three\nline four\n", { message: "edit" });
  const v3 = await upload(user, space, name, "completely different\n", { message: "rewrite" });
  return { space, node: v1.node, v1: v1.version, v2: v2.version, v3: v3.version };
}

describe("history", () => {
  test("lists versions newest first", async () => {
    const { node, v1, v2, v3 } = await threeVersions(alice);
    const list = await versions(alice, node);
    expect(list.map((v) => [v.number, v.message, v.source])).toEqual([[3, "rewrite", "upload"], [2, "edit", "upload"], [1, "initial", "upload"]]);
    expect(list.map((v) => v.id)).toEqual([v3.id, v2.id, v1.id]);
    expect(list[0]).toMatchObject({ size: 21, mimeType: "text/plain", sha256: sha("completely different\n"), restoredFrom: null, createdBy: { id: alice.user.id } });
  });

  test("history needs read access: not view, not outsiders", async () => {
    const owner = t.user({ name: "History Owner" });
    const sp = personal(t, owner);
    const folder = await mkdir(owner, sp, null, "H");
    const file = (await upload(owner, sp, "h.txt", "one", { parentId: folder.id })).node;
    await upload(owner, sp, "h.txt", "two", { parentId: folder.id });
    const list = (user: TestUser | null) => (user ? user.request(`/api/nodes/${file.id}/versions`) : t.request(`/api/nodes/${file.id}/versions`));
    expect((await errorOf(await list(bob))).status).toBe(404);
    await sendJson(owner, `/api/nodes/${folder.id}`, "PATCH", { visibility: "public" });
    expect((await errorOf(await list(bob))).status).toBe(403); // can see the file, not its history
    expect((await errorOf(await list(null))).status).toBe(403);
    share(folder.id, carol, "viewer");
    expect((await (await list(carol)).json()) as { versions: unknown[] }).toMatchObject({ versions: [{ number: 2 }, { number: 1 }] });
    expect((await list(owner)).status).toBe(200);
    const folderNode = await owner.request(`/api/nodes/${folder.id}/versions`);
    expect((await errorOf(folderNode)).code).toBe("invalid_request");
  });
});

describe("restore", () => {
  test("restoring adds a new version with the old content", async () => {
    const { space, node, v1 } = await threeVersions(alice, "restore-me.txt");
    const before = used(space);
    const res = await alice.request(`/api/nodes/${node.id}/versions/${v1.id}/restore`, { method: "POST" });
    expect(res.status).toBe(200);
    const result = (await res.json()) as WriteResult;
    expect(result.created).toBe(false);
    expect(result.version).toMatchObject({ number: 4, source: "restore", restoredFrom: 1, message: "Restored version 1", sha256: v1.sha256, size: v1.size, mimeType: "text/plain" });
    expect(result.node).toMatchObject({ id: node.id, size: v1.size, versionCount: 4, currentVersion: { id: result.version.id } });
    expect(used(space)).toBe(before + v1.size); // every version counts
    expect(await (await alice.request(`/api/nodes/${node.id}/content`)).text()).toBe("line one\nline two\nline three\n");
    // The blob is shared, not copied.
    expect(t.ctx.db.query("SELECT count(*) AS n FROM blobs WHERE sha256 = ?").get(v1.sha256)).toEqual({ n: 1 });
    // A custom message and an empty body are both fine; unknown versions are not found.
    const custom = await alice.request(`/api/nodes/${node.id}/versions/${v1.id}/restore`, { method: "POST", body: JSON.stringify({ message: "back again" }) });
    expect(((await custom.json()) as WriteResult).version).toMatchObject({ number: 5, message: "back again", restoredFrom: 1 });
    expect((await errorOf(await alice.request(`/api/nodes/${node.id}/versions/${crypto.randomUUID()}/restore`, { method: "POST" }))).status).toBe(404);
    expect((await errorOf(await alice.request(`/api/nodes/${node.id}/versions/${v1.id}/restore`, { method: "POST", body: "{bad" }))).status).toBe(400);
  });

  test("needs write access and respects the quota", async () => {
    const owner = t.user({ name: "Restore Owner" });
    const sp = personal(t, owner);
    const folder = await mkdir(owner, sp, null, "R");
    const first = await upload(owner, sp, "r.txt", "x".repeat(40), { parentId: folder.id });
    await upload(owner, sp, "r.txt", "y", { parentId: folder.id });
    share(folder.id, bob, "editor");
    share(folder.id, carol, "viewer");
    const restore = (user: TestUser) => user.request(`/api/nodes/${first.node.id}/versions/${first.version.id}/restore`, { method: "POST" });
    expect((await errorOf(await restore(carol))).status).toBe(403);
    expect((await errorOf(await restore(t.user({ name: "Outsider" })))).status).toBe(404);
    t.ctx.db.query("UPDATE spaces SET quota_bytes = ? WHERE id = ?").run(used(sp) + 10, sp);
    expect((await errorOf(await restore(bob))).status).toBe(507);
    t.ctx.db.query("UPDATE spaces SET quota_bytes = NULL WHERE id = ?").run(sp);
    const done = await restore(bob);
    expect(done.status).toBe(200);
    expect(((await done.json()) as WriteResult).version.createdBy?.id).toBe(bob.user.id);
  });

  test("maxVersionsPerFile also applies to restores", async () => {
    const user = t.user({ name: "Limited" });
    const sp = personal(t, user);
    const first = await upload(user, sp, "l.txt", "aaa");
    await upload(user, sp, "l.txt", "bb");
    const before = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...before, maxVersionsPerFile: 2 });
    try {
      await user.request(`/api/nodes/${first.node.id}/versions/${first.version.id}/restore`, { method: "POST" });
    } finally {
      setInstanceSettings(t.ctx.db, before);
    }
    expect((await versions(user, first.node)).map((v) => v.number)).toEqual([3, 2]);
    expect(used(sp)).toBe(2 + 3);
  });
});

describe("edit and delete", () => {
  test("the message of a version can be edited by writers", async () => {
    const owner = t.user({ name: "Msg Owner" });
    const sp = personal(t, owner);
    const folder = await mkdir(owner, sp, null, "M");
    const file = await upload(owner, sp, "m.txt", "x", { parentId: folder.id, message: "typo" });
    share(folder.id, bob, "editor");
    share(folder.id, carol, "viewer");
    const patch = (user: TestUser, body: unknown) => sendJson(user, `/api/nodes/${file.node.id}/versions/${file.version.id}`, "PATCH", body);
    const res = await patch(bob, { message: "fixed" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: file.version.id, message: "fixed", number: 1 });
    expect((await versions(owner, file.node))[0]!.message).toBe("fixed");
    expect((await errorOf(await patch(carol, { message: "no" }))).status).toBe(403);
    expect((await errorOf(await patch(owner, { message: "x".repeat(1001) }))).status).toBe(400);
    expect((await errorOf(await patch(owner, {}))).status).toBe(400);
    expect((await patch(owner, { message: "" })).status).toBe(200);
  });

  test("deleting an old version needs manage, refuses the current one and frees storage", async () => {
    const owner = t.user({ name: "Del Owner" });
    const sp = personal(t, owner);
    const folder = await mkdir(owner, sp, null, "D");
    const v1 = await upload(owner, sp, "d.txt", "first content", { parentId: folder.id });
    const v2 = await upload(owner, sp, "d.txt", "second", { parentId: folder.id });
    share(folder.id, bob, "editor");
    const del = (user: TestUser, id: string) => user.request(`/api/nodes/${v1.node.id}/versions/${id}`, { method: "DELETE" });
    expect((await errorOf(await del(bob, v1.version.id))).status).toBe(403);
    expect(await errorOf(await del(owner, v2.version.id))).toMatchObject({ status: 409, code: "conflict" });
    expect((await errorOf(await del(owner, crypto.randomUUID()))).status).toBe(404);
    const before = used(sp);
    expect((await del(owner, v1.version.id)).status).toBe(204);
    expect(used(sp)).toBe(before - 13);
    expect((await versions(owner, v1.node)).map((v) => v.number)).toEqual([2]);
    expect((await errorOf(await owner.request(`/api/nodes/${v1.node.id}/content?versionId=${v1.version.id}`))).status).toBe(404);
    // Its blob is collected once nothing references it (after the grace period).
    expect(await t.ctx.blobs.exists(sha("first content"))).toBe(true);
    expect(await collectBlobs(t.ctx)).toBe(0);
    expect(await collectBlobs(t.ctx, { graceMs: 0 })).toBeGreaterThanOrEqual(1);
    expect(await t.ctx.blobs.exists(sha("first content"))).toBe(false);
    expect(await t.ctx.blobs.exists(sha("second"))).toBe(true);
  });
});

describe("diff", () => {
  test("compares the previous with the current version by default", async () => {
    const { node, v1, v2, v3 } = await threeVersions(alice, "diff-me.txt");
    const diff = (await (await alice.request(`/api/nodes/${node.id}/diff`)).json()) as VersionDiff;
    expect(diff).toMatchObject({ from: { id: v2.id, number: 2 }, to: { id: v3.id, number: 3 }, truncated: false });
    expect(diff.unified).toContain("--- a/diff-me.txt\tversion 2");
    expect(diff.unified).toContain("+++ b/diff-me.txt\tversion 3");
    expect(diff.unified).toContain("-line four");
    expect(diff.unified).toContain("+completely different");

    const explicit = (await (await alice.request(`/api/nodes/${node.id}/diff?from=${v1.id}&to=${v2.id}`)).json()) as VersionDiff;
    expect(explicit.from.number).toBe(1);
    expect(explicit.unified).toContain("-line two");
    expect(explicit.unified).toContain("+line 2");
    expect(explicit.unified).toContain("+line four");
    // Only `to` given: compared with the version before it; only `from` given: against the current one.
    expect(((await (await alice.request(`/api/nodes/${node.id}/diff?to=${v2.id}`)).json()) as VersionDiff).from.number).toBe(1);
    expect(((await (await alice.request(`/api/nodes/${node.id}/diff?from=${v1.id}`)).json()) as VersionDiff).to.number).toBe(3);
    // Identical versions: no hunks.
    const same = (await (await alice.request(`/api/nodes/${node.id}/diff?from=${v1.id}&to=${v1.id}`)).json()) as VersionDiff;
    expect(same.unified).not.toContain("@@");
  });

  test("only text can be compared, and there must be something to compare", async () => {
    const sp = personal(t, alice);
    const single = (await upload(alice, sp, "single.txt", "only one")).node;
    expect((await errorOf(await alice.request(`/api/nodes/${single.id}/diff`))).status).toBe(400);
    const bin = await upload(alice, sp, "bin.dat", new Uint8Array([0, 1, 2, 3]), { contentType: "application/octet-stream" });
    await upload(alice, sp, "bin.dat", new Uint8Array([0, 1, 2, 4]), { contentType: "application/octet-stream" });
    expect(await errorOf(await alice.request(`/api/nodes/${bin.node.id}/diff`))).toMatchObject({ status: 400, code: "invalid_request" });
    const other = await upload(alice, sp, "other.txt", "x");
    expect((await errorOf(await alice.request(`/api/nodes/${single.id}/diff?from=${other.version.id}`))).status).toBe(404);
  });

  test("huge texts are truncated, and diffs need read access", async () => {
    const owner = t.user({ name: "Big Diff" });
    const sp = personal(t, owner);
    const lines = (n: number, head: string) => [head, ...Array.from({ length: n }, (_, i) => `shared line number ${i}`)].join("\n");
    const first = await upload(owner, sp, "big.txt", lines(100_000, "first head"));
    await upload(owner, sp, "big.txt", lines(100_000, "second head"));
    const started = performance.now();
    const diff = (await (await owner.request(`/api/nodes/${first.node.id}/diff`)).json()) as VersionDiff;
    expect(diff.truncated).toBe(true); // the inputs were cut at 1 MiB
    expect(diff.unified).toContain("-first head");
    expect(diff.unified).toContain("+second head");
    expect(performance.now() - started).toBeLessThan(3000);
    await sendJson(owner, `/api/nodes/${first.node.id}`, "PATCH", { visibility: "internal" });
    expect((await errorOf(await bob.request(`/api/nodes/${first.node.id}/diff`))).status).toBe(403);
  });

  test("a comparison that takes too long is cut off without blocking the server", async () => {
    const owner = t.user({ name: "Slow Diff" });
    const sp = personal(t, owner);
    const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag} ${i} ${Math.sin(i)}`).join("\n");
    const first = await upload(owner, sp, "slow.txt", lines(20_000, "left"));
    await upload(owner, sp, "slow.txt", lines(20_000, "right"));
    const before = DIFF_LIMITS.timeoutMs;
    DIFF_LIMITS.timeoutMs = 150;
    try {
      const pending = owner.request(`/api/nodes/${first.node.id}/diff`);
      // Other requests are served while the comparison is running.
      const ticks = await Promise.all(Array.from({ length: 5 }, () => owner.request(`/api/nodes/${first.node.id}`).then((r) => r.status)));
      expect(ticks).toEqual([200, 200, 200, 200, 200]);
      const diff = (await (await pending).json()) as VersionDiff;
      expect(diff.truncated).toBe(true);
      expect(diff.unified).toBe("");
    } finally {
      DIFF_LIMITS.timeoutMs = before;
    }
  });
});
