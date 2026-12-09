import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AdminSpace, FileNode, SpaceSummary } from "../../shared/types";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { errorOf, groupSpace, mkdir, personal, sendJson, upload, uploadRaw } from "./testing";

let t: TestApp;
let admin: TestUser, alice: TestUser, bob: TestUser;

beforeAll(async () => {
  t = await testApp();
  admin = t.user({ name: "Root Admin", role: "admin" });
  alice = t.user({ name: "Alice" });
  bob = t.user({ name: "Bob" });
});
afterAll(() => t.cleanup());

describe("admin spaces", () => {
  test("lists every space with usage and quota for administrators only", async () => {
    const group = t.group({ name: "Quota Group", slug: "quota-group", admin: alice });
    await upload(alice, personal(t, alice), "a.txt", "12345");
    await upload(alice, groupSpace(t, group), "g.txt", "123");
    const trashed = (await upload(alice, personal(t, alice), "t.txt", "1234567")).node;
    await alice.request(`/api/nodes/${trashed.id}`, { method: "DELETE" });

    const res = await admin.request("/api/admin/spaces");
    expect(res.status).toBe(200);
    const { spaces } = (await res.json()) as { spaces: AdminSpace[] };
    const mine = spaces.find((s) => s.ownerId === alice.user.id)!;
    expect(mine).toMatchObject({ kind: "personal", name: "Alice", groupId: null, groupSlug: null, usedBytes: 12, quotaBytes: null, effectiveQuotaBytes: null, fileCount: 1 });
    expect(spaces.find((s) => s.groupId === group.id)).toMatchObject({ kind: "group", name: "Quota Group", groupSlug: "quota-group", ownerId: null, usedBytes: 3, fileCount: 1 });
    expect(spaces.length).toBeGreaterThanOrEqual(4); // admin, alice, bob and the group

    expect((await errorOf(await alice.request("/api/admin/spaces"))).status).toBe(403);
    expect((await errorOf(await t.request("/api/admin/spaces"))).status).toBe(401);
    const noScope = t.user({ name: "Scopeless Admin", role: "admin", scopes: ["read", "write"] });
    expect((await errorOf(await noScope.request("/api/admin/spaces"))).status).toBe(403);
  });

  test("quotas can be set, enforced and cleared", async () => {
    const user = t.user({ name: "Quota Target" });
    const space = personal(t, user);
    const patch = (id: string, body: unknown, who: TestUser = admin) => sendJson(who, `/api/admin/spaces/${id}`, "PATCH", body);
    const res = await patch(space, { quotaBytes: 100 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: space, quotaBytes: 100, effectiveQuotaBytes: 100 });
    expect((await user.json<SpaceSummary>(`/api/spaces/${space}`)).quotaBytes).toBe(100);
    expect((await uploadRaw(user, space, "fits.txt", "x".repeat(90))).status).toBe(201);
    expect((await errorOf(await uploadRaw(user, space, "too-much.txt", "x".repeat(20)))).status).toBe(507);
    expect((await patch(space, { quotaBytes: 0 })).status).toBe(200);
    expect((await errorOf(await uploadRaw(user, space, "none.txt", "x"))).status).toBe(507);

    // null falls back to the instance default.
    const before = getInstanceSettings(t.ctx.db);
    setInstanceSettings(t.ctx.db, { ...before, defaultPersonalQuotaBytes: 500 });
    try {
      const cleared = await patch(space, { quotaBytes: null });
      expect(await cleared.json()).toMatchObject({ quotaBytes: null, effectiveQuotaBytes: 500, usedBytes: 90 });
      expect((await user.json<SpaceSummary>(`/api/spaces/${space}`)).quotaBytes).toBe(500);
      expect((await uploadRaw(user, space, "again.txt", "x".repeat(300))).status).toBe(201);
      expect((await errorOf(await uploadRaw(user, space, "over.txt", "x".repeat(300)))).status).toBe(507);
    } finally {
      setInstanceSettings(t.ctx.db, before);
    }
    const entries = t.ctx.db.query("SELECT * FROM audit_log WHERE action = 'space.quota' AND target_id = ? ORDER BY id").all(space) as { actor_id: string; details: string }[];
    expect(entries.map((e) => JSON.parse(e.details))).toMatchObject([{ from: null, to: 100 }, { from: 100, to: 0 }, { from: 0, to: null }]);
    expect(entries[0]!.actor_id).toBe(admin.user.id);

    for (const bad of [{ quotaBytes: -1 }, { quotaBytes: 1.5 }, { quotaBytes: "100" }, {}]) expect([JSON.stringify(bad), (await errorOf(await patch(space, bad))).status]).toEqual([JSON.stringify(bad), 400]);
    expect((await errorOf(await patch(crypto.randomUUID(), { quotaBytes: 1 }))).status).toBe(404);
    expect((await errorOf(await patch(space, { quotaBytes: 1 }, alice))).status).toBe(403);
    // Being an administrator grants no access to the files themselves.
    expect((await errorOf(await admin.request(`/api/spaces/${space}/children`))).status).toBe(404);
  });
});

describe("recent files", () => {
  test("lists recently updated files from the caller's spaces and shares, newest first", async () => {
    const owner = t.user({ name: "Recent Owner" });
    const group = t.group({ name: "Recent Group", admin: owner, members: [[bob, "viewer"]] });
    const p = personal(t, owner);
    const folder = await mkdir(owner, p, null, "Folder");
    const old = (await upload(owner, p, "old.txt", "1")).node;
    await new Promise((r) => setTimeout(r, 5));
    const inFolder = (await upload(owner, p, "in-folder.txt", "2", { parentId: folder.id })).node;
    await new Promise((r) => setTimeout(r, 5));
    const grp = (await upload(owner, groupSpace(t, group), "group.txt", "3")).node;
    await new Promise((r) => setTimeout(r, 5));
    await upload(owner, p, "old.txt", "updated"); // a new version moves it to the top
    const trashed = (await upload(owner, p, "trashed.txt", "4")).node;
    await owner.request(`/api/nodes/${trashed.id}`, { method: "DELETE" });

    const recent = async (user: TestUser, query = "") => (await user.json<{ items: FileNode[] }>(`/api/recent${query}`)).items;
    expect((await recent(owner)).map((n) => n.name)).toEqual(["old.txt", "group.txt", "in-folder.txt"]);
    expect((await recent(owner, "?limit=2")).map((n) => n.name)).toEqual(["old.txt", "group.txt"]);
    expect((await recent(owner))[0]).toMatchObject({ id: old.id, vpath: "/me/old.txt", kind: "file" });
    // Group members see the group's files; a share adds a folder's files; others' internal files do not count.
    expect((await recent(bob)).map((n) => n.id)).toEqual([grp.id]);
    t.ctx.db.query("INSERT INTO shares (id, node_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, 'viewer', ?, ?)").run(crypto.randomUUID(), folder.id, bob.user.id, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    expect((await recent(bob)).map((n) => n.id).sort()).toEqual([grp.id, inFolder.id].sort());
    expect((await recent(bob)).find((n) => n.id === inFolder.id)!.vpath).toBe("/shared/Folder/in-folder.txt");
    await sendJson(owner, `/api/nodes/${old.id}`, "PATCH", { visibility: "internal" });
    expect((await recent(bob)).map((n) => n.id)).not.toContain(old.id);
    expect(await recent(t.user({ name: "Nobody Recent" }))).toEqual([]);
    expect((await errorOf(await t.request("/api/recent"))).status).toBe(401);
    expect((await errorOf(await owner.request("/api/recent?limit=0"))).status).toBe(400);
    expect((await errorOf(await owner.request("/api/recent?limit=101"))).status).toBe(400);
  });
});
