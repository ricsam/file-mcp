import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { FileNode, UploadSession, WriteResult } from "../../shared/types";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { cleanupUploads } from "./gc";
import { errorOf, groupSpace, mkdir, personal, sendJson, upload, uploadRaw, uploadUrl } from "./testing";

const MiB = 1024 * 1024;
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

let t: TestApp;
let alice: TestUser, bob: TestUser, carol: TestUser;

beforeAll(async () => {
  t = await testApp({ UPLOAD_CHUNK_BYTES: String(MiB), MAX_SIMPLE_UPLOAD_BYTES: String(MiB) });
  alice = t.user({ name: "Alice" });
  bob = t.user({ name: "Bob" });
  carol = t.user({ name: "Carol" });
});
afterAll(() => t.cleanup());

const settings = () => getInstanceSettings(t.ctx.db);
const withSettings = async (patch: Partial<ReturnType<typeof settings>>, fn: () => Promise<void>) => {
  const before = settings();
  setInstanceSettings(t.ctx.db, { ...before, ...patch });
  try {
    await fn();
  } finally {
    setInstanceSettings(t.ctx.db, before);
  }
};
const usedBytes = (spaceId: string) => (t.ctx.db.query("SELECT used_bytes FROM spaces WHERE id = ?").get(spaceId) as { used_bytes: number }).used_bytes;

describe("single-request uploads", () => {
  test("creates a file with its first version", async () => {
    const space = personal(t, alice);
    const result = await upload(alice, space, "hello.txt", "hello world", { contentType: "text/plain; charset=utf-8", message: "first" });
    expect(result.created).toBe(true);
    expect(result.version).toMatchObject({ number: 1, size: 11, mimeType: "text/plain", sha256: sha("hello world"), message: "first", source: "upload", restoredFrom: null, createdBy: { id: alice.user.id } });
    expect(result.node).toMatchObject({ kind: "file", name: "hello.txt", size: 11, mimeType: "text/plain", access: "manage", versionCount: 1, parentId: null, vpath: "/me/hello.txt", createdBy: { id: alice.user.id } });
    expect(result.node.currentVersion?.id).toBe(result.version.id);
    expect(await Bun.file(t.ctx.blobs.path(sha("hello world"))).text()).toBe("hello world");
  });

  test("guesses the type from the name when the client sends none", async () => {
    const space = personal(t, alice);
    expect((await upload(alice, space, "a.md", "# hi", { contentType: "application/octet-stream" })).node.mimeType).toBe("text/markdown");
    expect((await upload(alice, space, "b.unknownext", "x", { contentType: "application/octet-stream" })).node.mimeType).toBe("application/octet-stream");
    expect((await upload(alice, space, "c.png", new Uint8Array([1, 2, 3]), { contentType: "IMAGE/PNG" })).node.mimeType).toBe("image/png");
  });

  test("conflict policies: version, rename, fail", async () => {
    const space = personal(t, alice);
    const first = await upload(alice, space, "doc.txt", "one");
    const second = await upload(alice, space, "doc.txt", "two!");
    expect(second).toMatchObject({ created: false, version: { number: 2, size: 4 }, node: { id: first.node.id, size: 4, versionCount: 2 } });
    const renamed = await upload(alice, space, "doc.txt", "three", { onConflict: "rename" });
    expect(renamed.node.name).toBe("doc (2).txt");
    expect((await upload(alice, space, "doc.txt", "four", { onConflict: "rename" })).node.name).toBe("doc (3).txt");
    const failed = await uploadRaw(alice, space, "doc.txt", "x", { onConflict: "fail" });
    expect((await errorOf(failed)).status).toBe(409);
    // A folder with the same name: versions cannot be added to it, renaming works.
    await mkdir(alice, space, null, "folder.d");
    expect((await errorOf(await uploadRaw(alice, space, "folder.d", "x"))).status).toBe(409);
    expect((await upload(alice, space, "folder.d", "x", { onConflict: "rename" })).node.name).toBe("folder (2).d");
    // Names are case-insensitive.
    expect((await upload(alice, space, "DOC.TXT", "five")).node.id).toBe(first.node.id);
  });

  test("expectedVersionId and If-Match guard against lost updates", async () => {
    const space = personal(t, alice);
    const v1 = await upload(alice, space, "guard.txt", "v1");
    const v2 = await upload(alice, space, "guard.txt", "v2", { expectedVersionId: v1.version.id });
    expect(v2.version.number).toBe(2);
    const stale = await uploadRaw(alice, space, "guard.txt", "v3", { expectedVersionId: v1.version.id });
    expect(await errorOf(stale)).toMatchObject({ status: 412, code: "precondition_failed", details: { currentVersionId: v2.version.id } });
    // The file does not exist: the precondition fails as well.
    expect((await errorOf(await uploadRaw(alice, space, "missing.txt", "x", { expectedVersionId: v1.version.id }))).status).toBe(412);

    const put = (body: string, headers: Record<string, string> = {}, query = "") => alice.request(`/api/nodes/${v1.node.id}/content${query}`, { method: "PUT", body, headers: { "Content-Type": "text/plain", ...headers } });
    expect((await errorOf(await put("x", {}, `?expectedVersionId=${v1.version.id}`))).status).toBe(412);
    expect((await errorOf(await put("x", { "If-Match": `"${sha("v1")}"` }))).status).toBe(412);
    const ok = await put("v3 via put", { "If-Match": `"${sha("v2")}"` }, "?message=edited");
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as WriteResult;
    expect(body).toMatchObject({ created: false, version: { number: 3, source: "edit", message: "edited", mimeType: "text/plain" } });
    expect((await put("y", { "If-Match": "garbage" })).status).toBe(412);
    expect((await put("z", { "If-Match": "*" })).status).toBe(200);
  });

  test("PUT keeps the previous type when the client sends none", async () => {
    const space = personal(t, alice);
    const first = await upload(alice, space, "page.html", "<p>x</p>", { contentType: "text/html" });
    const res = await alice.request(`/api/nodes/${first.node.id}/content`, { method: "PUT", body: "<p>y</p>", headers: { "Content-Type": "application/octet-stream" } });
    expect(((await res.json()) as WriteResult).version.mimeType).toBe("text/html");
    const folder = await mkdir(alice, space, null, "putfolder");
    expect((await errorOf(await alice.request(`/api/nodes/${folder.id}/content`, { method: "PUT", body: "x" }))).code).toBe("invalid_request");
  });

  test("identical content is stored once but counts against the quota every time", async () => {
    const user = t.user({ name: "Dedupe" });
    const space = personal(t, user);
    await upload(user, space, "one.bin", "same bytes");
    await upload(user, space, "two.bin", "same bytes");
    await upload(user, space, "two.bin", "same bytes");
    expect(usedBytes(space)).toBe(30);
    expect((t.ctx.db.query("SELECT count(*) AS n FROM blobs WHERE sha256 = ?").get(sha("same bytes")) as { n: number }).n).toBe(1);
    expect(t.ctx.blobs.isPinned(sha("same bytes"))).toBe(false);
    expect(await readdir(t.ctx.blobs.tmp)).toEqual([]);
  });

  test("size limits and quotas", async () => {
    const user = t.user({ name: "Limits" });
    const space = personal(t, user);
    // Over the single-request limit: use resumable uploads.
    const big = new Uint8Array(MiB + 1);
    const res = await uploadRaw(user, space, "big.bin", big);
    expect(await errorOf(res)).toMatchObject({ status: 413, code: "payload_too_large" });
    // Over the instance-wide file size limit.
    await withSettings({ maxUploadBytes: 10 }, async () => {
      expect((await errorOf(await uploadRaw(user, space, "x.txt", "01234567890"))).status).toBe(413);
      expect((await uploadRaw(user, space, "y.txt", "0123456789")).status).toBe(201);
    });
    // Quota from the instance default, then a per-space override.
    await withSettings({ defaultPersonalQuotaBytes: 100 }, async () => {
      expect((await uploadRaw(user, space, "q1.txt", "x".repeat(90))).status).toBe(201);
      expect(await errorOf(await uploadRaw(user, space, "q2.txt", "x".repeat(20)))).toMatchObject({ status: 507, code: "quota_exceeded" });
      t.ctx.db.query("UPDATE spaces SET quota_bytes = 1000 WHERE id = ?").run(space);
      expect((await uploadRaw(user, space, "q2.txt", "x".repeat(20))).status).toBe(201);
      t.ctx.db.query("UPDATE spaces SET quota_bytes = NULL WHERE id = ?").run(space);
    });
    // Every version counts: an edit that grows the file needs room for the whole new version.
    t.ctx.db.query("UPDATE spaces SET quota_bytes = ? WHERE id = ?").run(usedBytes(space) + 5, space);
    expect((await errorOf(await uploadRaw(user, space, "q1.txt", "y".repeat(90)))).status).toBe(507);
    expect(await readdir(t.ctx.blobs.tmp)).toEqual([]);
    t.ctx.db.query("UPDATE spaces SET quota_bytes = NULL WHERE id = ?").run(space);
  });

  test("old versions beyond maxVersionsPerFile are pruned and release their storage", async () => {
    const user = t.user({ name: "Pruner" });
    const space = personal(t, user);
    await withSettings({ maxVersionsPerFile: 2 }, async () => {
      for (const content of ["a", "bb", "ccc", "dddd"]) await upload(user, space, "p.txt", content);
    });
    const file = (await user.json<{ items: FileNode[] }>(`/api/spaces/${space}/children`)).items.find((n) => n.name === "p.txt")!;
    expect(file.versionCount).toBe(2);
    const versions = (await user.json<{ versions: { number: number; size: number }[] }>(`/api/nodes/${file.id}/versions`)).versions;
    expect(versions.map((v) => v.number)).toEqual([4, 3]);
    expect(usedBytes(space)).toBe(7);
  });

  test("pruning makes room: a new version fits when the versions it replaces free enough space", async () => {
    const user = t.user({ name: "Prune Quota" });
    const space = personal(t, user);
    await withSettings({ maxVersionsPerFile: 1 }, async () => {
      await upload(user, space, "swap.txt", "a".repeat(60));
      t.ctx.db.query("UPDATE spaces SET quota_bytes = 100 WHERE id = ?").run(space);
      // 60 + 80 would exceed 100, but the old version is pruned: the file simply grows by 20 bytes.
      expect((await uploadRaw(user, space, "swap.txt", "b".repeat(80))).status).toBe(200);
      expect(usedBytes(space)).toBe(80);
      expect((await errorOf(await uploadRaw(user, space, "swap.txt", "c".repeat(120)))).status).toBe(507);
      expect(usedBytes(space)).toBe(80);
      t.ctx.db.query("UPDATE spaces SET quota_bytes = NULL WHERE id = ?").run(space);
    });
  });

  test("permission matrix", async () => {
    const owner = t.user({ name: "Matrix Owner" });
    const group = t.group({ name: "Upload Matrix", admin: owner, members: [[bob, "editor"], [carol, "viewer"]] });
    const gspace = groupSpace(t, group);
    expect((await uploadRaw(bob, gspace, "by-bob.txt", "x")).status).toBe(201);
    expect((await errorOf(await uploadRaw(carol, gspace, "by-carol.txt", "x"))).status).toBe(403);
    const stranger = t.user({ name: "Stranger" });
    expect((await errorOf(await uploadRaw(stranger, gspace, "s.txt", "x"))).status).toBe(404);
    const anon = await t.request(uploadUrl(gspace, "anon.txt"), { method: "POST", headers: { Origin: "http://127.0.0.1:3999" }, body: "x" });
    expect((await errorOf(anon)).status).toBe(401);
    // A read-only token cannot write even for the owner.
    const readOnly = t.user({ name: "Reader", scopes: ["read"] });
    expect((await errorOf(await uploadRaw(readOnly, personal(t, readOnly), "r.txt", "x"))).status).toBe(403);
    // Shares: an editor share allows uploading below the shared folder, a viewer share does not.
    const shared = await mkdir(owner, personal(t, owner), null, "SharedUp");
    t.ctx.db.query("INSERT INTO shares (id, node_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, 'editor', ?, ?)").run(crypto.randomUUID(), shared.id, bob.user.id, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    t.ctx.db.query("INSERT INTO shares (id, node_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, 'viewer', ?, ?)").run(crypto.randomUUID(), shared.id, carol.user.id, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    const url = (name: string) => `/api/files?parentId=${shared.id}&name=${name}`;
    expect((await bob.request(url("b.txt"), { method: "POST", body: "x" })).status).toBe(201);
    expect((await errorOf(await carol.request(url("c.txt"), { method: "POST", body: "x" }))).status).toBe(403);
    expect((await errorOf(await stranger.request(url("s.txt"), { method: "POST", body: "x" }))).status).toBe(404);
    // Internal/public visibility never grants write access.
    await sendJson(owner, `/api/nodes/${shared.id}`, "PATCH", { visibility: "public" });
    expect((await errorOf(await stranger.request(url("s.txt"), { method: "POST", body: "x" }))).status).toBe(403);
  });

  test("a folder trashed during the upload is reported, not silently recreated", async () => {
    const user = t.user({ name: "Racer" });
    const space = personal(t, user);
    const folder = await mkdir(user, space, null, "Gone");
    await user.request(`/api/nodes/${folder.id}`, { method: "DELETE" });
    expect((await errorOf(await user.request(`/api/files?parentId=${folder.id}&name=x.txt`, { method: "POST", body: "x" }))).status).toBe(404);
  });
});

describe("concurrent uploads", () => {
  test("the quota is enforced atomically when uploads race", async () => {
    const user = t.user({ name: "Racer Quota" });
    const space = personal(t, user);
    t.ctx.db.query("UPDATE spaces SET quota_bytes = 100 WHERE id = ?").run(space);
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => uploadRaw(user, space, `race-${i}.txt`, "x".repeat(60))));
    const statuses = results.map((r) => r.status).sort();
    for (const r of results) await r.arrayBuffer();
    expect(statuses).toEqual([201, 507, 507, 507, 507]);
    expect(usedBytes(space)).toBe(60);
    expect(await readdir(t.ctx.blobs.tmp)).toEqual([]);
  });

  test("simultaneous uploads of the same name never both create the file", async () => {
    const user = t.user({ name: "Racer Names" });
    const space = personal(t, user);
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) => uploadRaw(user, space, "same.txt", `content ${i}`, { onConflict: "fail" })));
    const statuses = results.map((r) => r.status).sort();
    for (const r of results) await r.arrayBuffer();
    expect(statuses).toEqual([201, 409, 409, 409]);
    const renamed = await Promise.all(Array.from({ length: 4 }, (_, i) => uploadRaw(user, space, "other.txt", `content ${i}`, { onConflict: "rename" })));
    const names = await Promise.all(renamed.map(async (r) => ((await r.json()) as WriteResult).node.name));
    expect(new Set(names).size).toBe(4);
    const versioned = await Promise.all(Array.from({ length: 4 }, (_, i) => uploadRaw(user, space, "versions.txt", `content ${i}`)));
    for (const r of versioned) await r.arrayBuffer();
    expect(versioned.map((r) => r.status).sort()).toEqual([200, 200, 200, 201]);
    const file = (await user.json<{ items: FileNode[] }>(`/api/spaces/${space}/children`)).items.find((n) => n.name === "versions.txt")!;
    expect(file.versionCount).toBe(4);
  });
});

describe("resumable uploads", () => {
  const start = (user: TestUser, body: Record<string, unknown>) => user.request("/api/uploads", { method: "POST", body: JSON.stringify(body) });
  const chunk = (user: TestUser, id: string, index: number, bytes: Uint8Array | string) => user.request(`/api/uploads/${id}/chunks/${index}`, { method: "PUT", body: bytes as BodyInit });
  const complete = (user: TestUser, id: string, body?: unknown) => user.request(`/api/uploads/${id}/complete`, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
  const data = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 31 + 7) % 251);

  test("uploads a file in chunks and verifies its hash", async () => {
    const user = t.user({ name: "Chunker" });
    const space = personal(t, user);
    const content = data(2 * MiB + 1234);
    const created = await start(user, { spaceId: space, parentId: null, name: "big.bin", size: content.length, mimeType: "application/x-custom" });
    expect(created.status).toBe(201);
    const session = (await created.json()) as UploadSession;
    expect(session).toMatchObject({ chunkSize: MiB, size: content.length, receivedBytes: 0, nextChunk: 0 });
    expect(Date.parse(session.expiresAt)).toBeGreaterThan(Date.now() + 23 * 3600_000);

    let current = (await (await chunk(user, session.id, 0, content.subarray(0, MiB))).json()) as UploadSession;
    expect(current).toMatchObject({ receivedBytes: MiB, nextChunk: 1 });
    current = (await user.json<UploadSession>(`/api/uploads/${session.id}`)) as UploadSession;
    expect(current.nextChunk).toBe(1);
    await chunk(user, session.id, 1, content.subarray(MiB, 2 * MiB));
    const last = await chunk(user, session.id, 2, content.subarray(2 * MiB));
    expect(((await last.json()) as UploadSession).receivedBytes).toBe(content.length);

    const done = await complete(user, session.id, { sha256: sha(content) });
    expect(done.status).toBe(201);
    const result = (await done.json()) as WriteResult;
    expect(result).toMatchObject({ created: true, version: { size: content.length, sha256: sha(content), mimeType: "application/x-custom", source: "upload" }, node: { name: "big.bin", size: content.length } });
    const served = new Uint8Array(await (await user.request(`/api/nodes/${result.node.id}/content`)).arrayBuffer());
    expect(sha(served)).toBe(sha(content));
    expect((await errorOf(await user.request(`/api/uploads/${session.id}`))).status).toBe(404);
    expect(await readdir(join(t.dataDir, "uploads"))).not.toContain(session.id);
    expect(usedBytes(space)).toBe(content.length);
  });

  test("chunk order and sizes are enforced", async () => {
    const user = t.user({ name: "Strict" });
    const space = personal(t, user);
    const content = data(MiB + 10);
    const session = (await (await start(user, { spaceId: space, parentId: null, name: "strict.bin", size: content.length })).json()) as UploadSession;
    // Out of order: 409 carrying the session, so the client can resynchronize.
    const outOfOrder = await errorOf(await chunk(user, session.id, 1, content.subarray(MiB)));
    expect(outOfOrder).toMatchObject({ status: 409, code: "conflict", details: { id: session.id, nextChunk: 0, receivedBytes: 0 } });
    // Every chunk but the last has exactly chunkSize bytes; the last has the remainder.
    expect((await errorOf(await chunk(user, session.id, 0, content.subarray(0, MiB - 1)))).status).toBe(400);
    expect((await errorOf(await chunk(user, session.id, 0, data(MiB + 1)))).status).toBe(400);
    expect((await user.json<UploadSession>(`/api/uploads/${session.id}`)).receivedBytes).toBe(0);
    expect((await chunk(user, session.id, 0, content.subarray(0, MiB))).status).toBe(200);
    // Re-sending a chunk that was already accepted is a conflict as well.
    expect((await errorOf(await chunk(user, session.id, 0, content.subarray(0, MiB)))).details).toMatchObject({ nextChunk: 1 });
    expect((await errorOf(await chunk(user, session.id, 1, content.subarray(MiB, MiB + 9)))).status).toBe(400);
    // Completing early is refused and leaves the session usable.
    expect(await errorOf(await complete(user, session.id))).toMatchObject({ status: 400, code: "invalid_request" });
    expect((await chunk(user, session.id, 1, content.subarray(MiB))).status).toBe(200);
    // No more chunks are expected once everything arrived.
    expect((await errorOf(await chunk(user, session.id, 2, "x"))).status).toBe(409);
    expect((await errorOf(await chunk(user, session.id, -1 as never, "x"))).status).toBe(400);
    expect((await complete(user, session.id)).status).toBe(201);
  });

  test("a hash mismatch is rejected without storing anything", async () => {
    const user = t.user({ name: "Hasher" });
    const space = personal(t, user);
    const content = data(100);
    const session = (await (await start(user, { spaceId: space, parentId: null, name: "h.bin", size: 100 })).json()) as UploadSession;
    await chunk(user, session.id, 0, content);
    const bad = await complete(user, session.id, { sha256: "0".repeat(64) });
    expect(await errorOf(bad)).toMatchObject({ status: 400, code: "invalid_request" });
    expect((await errorOf(await complete(user, session.id, { sha256: "nope" }))).status).toBe(400);
    expect(await readdir(t.ctx.blobs.tmp)).toEqual([]);
    expect(t.ctx.db.query("SELECT 1 FROM blobs WHERE sha256 = ?").get(sha(content))).toBeNull();
    // The session is intact: the right hash still completes it.
    expect((await complete(user, session.id, { sha256: sha(content).toUpperCase() })).status).toBe(201);
  });

  test("a failed chunk can be retried and a failed completion can be retried", async () => {
    const user = t.user({ name: "Retrier" });
    const space = personal(t, user);
    const content = data(MiB + 5);
    const session = (await (await start(user, { spaceId: space, parentId: null, name: "retry.bin", size: content.length })).json()) as UploadSession;
    // The connection dies halfway through chunk 0.
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(content.subarray(0, 1000));
        controller.error(new Error("connection reset"));
      },
    });
    const quiet = console.error;
    console.error = () => {};
    const failed = await user.request(`/api/uploads/${session.id}/chunks/0`, { method: "PUT", body: broken, headers: { "Content-Type": "application/octet-stream" } }).catch(() => null);
    console.error = quiet;
    if (failed) expect(failed.status).toBeGreaterThanOrEqual(400);
    expect((await user.json<UploadSession>(`/api/uploads/${session.id}`)).receivedBytes).toBe(0);
    expect((await chunk(user, session.id, 0, content.subarray(0, MiB))).status).toBe(200);
    expect((await chunk(user, session.id, 1, content.subarray(MiB))).status).toBe(200);

    // A file with that name appears meanwhile and the session says "fail on conflict".
    const guarded = (await (await start(user, { spaceId: space, parentId: null, name: "taken.bin", size: 3, onConflict: "fail" })).json()) as UploadSession;
    await upload(user, space, "taken.bin", "xyz");
    await chunk(user, guarded.id, 0, "abc");
    expect((await errorOf(await complete(user, guarded.id))).status).toBe(409);
    expect((await user.json<UploadSession>(`/api/uploads/${guarded.id}`)).receivedBytes).toBe(3);
    const taken = (await user.json<{ items: FileNode[] }>(`/api/spaces/${space}/children`)).items.find((n) => n.name === "taken.bin")!;
    expect((await user.request(`/api/nodes/${taken.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await complete(user, guarded.id)).status).toBe(201);
    expect((await complete(user, session.id)).status).toBe(201);
  });

  test("adds a version to an existing file", async () => {
    const user = t.user({ name: "Versioner" });
    const space = personal(t, user);
    const first = await upload(user, space, "doc.txt", "version one");
    const stale = await start(user, { nodeId: first.node.id, size: 5, expectedVersionId: crypto.randomUUID() });
    expect((await errorOf(stale)).status).toBe(412);
    const session = (await (await start(user, { nodeId: first.node.id, size: 11, expectedVersionId: first.version.id, message: "via chunks" })).json()) as UploadSession;
    await chunk(user, session.id, 0, "version two");
    const result = (await (await complete(user, session.id)).json()) as WriteResult;
    expect(result).toMatchObject({ created: false, version: { number: 2, message: "via chunks", size: 11 }, node: { id: first.node.id, size: 11 } });
    expect((await complete(user, session.id)).status).toBe(404);
  });

  test("validates the request up front: permissions, names, size limit and quota", async () => {
    const owner = t.user({ name: "Gatekeeper" });
    const space = personal(t, owner);
    const group = t.group({ name: "Chunk Group", admin: owner, members: [[carol, "viewer"]] });
    const gspace = groupSpace(t, group);
    expect((await errorOf(await start(carol, { spaceId: gspace, parentId: null, name: "x.bin", size: 1 }))).status).toBe(403);
    expect((await errorOf(await start(bob, { spaceId: gspace, parentId: null, name: "x.bin", size: 1 }))).status).toBe(404);
    expect((await errorOf(await start(owner, { spaceId: space, parentId: null, name: "a/b", size: 1 }))).status).toBe(400);
    expect((await errorOf(await start(owner, { spaceId: space, parentId: null, size: 1 }))).status).toBe(400);
    expect((await errorOf(await start(owner, { spaceId: space, parentId: null, name: "x", nodeId: crypto.randomUUID(), size: 1 }))).status).toBe(400);
    expect((await errorOf(await start(owner, { spaceId: space, parentId: null, name: "x", size: -1 }))).status).toBe(400);
    await upload(owner, space, "exists.bin", "x");
    expect((await errorOf(await start(owner, { spaceId: space, parentId: null, name: "exists.bin", size: 1, onConflict: "fail" }))).status).toBe(409);
    await withSettings({ maxUploadBytes: 100 }, async () => {
      expect((await errorOf(await start(owner, { spaceId: space, parentId: null, name: "big.bin", size: 101 }))).status).toBe(413);
      expect((await start(owner, { spaceId: space, parentId: null, name: "ok.bin", size: 100 })).status).toBe(201);
    });
    await withSettings({ defaultPersonalQuotaBytes: 50 }, async () => {
      expect((await errorOf(await start(owner, { spaceId: space, parentId: null, name: "q.bin", size: 5000 }))).status).toBe(507);
    });
  });

  test("sessions belong to their creator and can be cancelled or expire", async () => {
    const user = t.user({ name: "Owner Of Session" });
    const space = personal(t, user);
    const session = (await (await start(user, { spaceId: space, parentId: null, name: "mine.bin", size: 4 })).json()) as UploadSession;
    expect((await errorOf(await bob.request(`/api/uploads/${session.id}`))).status).toBe(404);
    expect((await errorOf(await chunk(bob, session.id, 0, "abcd"))).status).toBe(404);
    expect((await errorOf(await complete(bob, session.id))).status).toBe(404);
    expect((await errorOf(await bob.request(`/api/uploads/${session.id}`, { method: "DELETE" }))).status).toBe(404);
    await chunk(user, session.id, 0, "abcd");
    expect((await user.request(`/api/uploads/${session.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await errorOf(await user.request(`/api/uploads/${session.id}`))).status).toBe(404);

    const expiring = (await (await start(user, { spaceId: space, parentId: null, name: "old.bin", size: 4 })).json()) as UploadSession;
    await chunk(user, expiring.id, 0, "abcd");
    t.ctx.db.query("UPDATE uploads SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), expiring.id);
    expect((await errorOf(await user.request(`/api/uploads/${expiring.id}`))).status).toBe(404);
    expect(await cleanupUploads(t.ctx)).toBe(1);
    expect(t.ctx.db.query("SELECT 1 FROM uploads WHERE id = ?").get(expiring.id)).toBeNull();
    expect(await readdir(join(t.dataDir, "uploads"))).not.toContain(expiring.id);
  });

  test("a session survives its folder being moved to another space", async () => {
    const user = t.user({ name: "Folder Mover" });
    const group = t.group({ name: "Move Target", admin: user });
    const space = personal(t, user);
    const folder = await mkdir(user, space, null, "Moving");
    const session = (await (await start(user, { spaceId: space, parentId: folder.id, name: "late.txt", size: 4 })).json()) as UploadSession;
    await chunk(user, session.id, 0, "late");
    expect((await user.request(`/api/nodes/${folder.id}/move`, { method: "POST", body: JSON.stringify({ targetSpaceId: groupSpace(t, group), targetParentId: null }) })).status).toBe(200);
    const result = (await (await complete(user, session.id)).json()) as WriteResult;
    expect(result.node).toMatchObject({ name: "late.txt", spaceId: groupSpace(t, group), parentId: folder.id });
  });

  test("zero-byte files need no chunks", async () => {
    const user = t.user({ name: "Empty" });
    const space = personal(t, user);
    const session = (await (await start(user, { spaceId: space, parentId: null, name: "empty.txt", size: 0 })).json()) as UploadSession;
    expect((await errorOf(await chunk(user, session.id, 0, ""))).status).toBe(409);
    const result = (await (await complete(user, session.id)).json()) as WriteResult;
    expect(result.version).toMatchObject({ size: 0, sha256: sha("") });
    const direct = await upload(user, space, "empty2.txt", "");
    expect(direct.node.size).toBe(0);
  });
});
