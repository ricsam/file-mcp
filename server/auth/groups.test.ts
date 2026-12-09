import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createUser } from "../users-core";
import { testApp, type TestApp, type TestUser } from "../test-utils";
import { asSession, asToken, auditActions, readJson } from "./testing";

let t: TestApp;
afterEach(async () => {
  await t?.cleanup();
});

const api = (user: TestUser, path: string, body?: unknown, method?: string) => asToken(user, path, body, method);

async function createGroup(user: TestUser, body: Record<string, unknown> = { name: "Design Team" }) {
  const res = await api(user, "/api/groups", body);
  expect(res.status).toBe(201);
  return readJson(res);
}

describe("creating groups", () => {
  test("by default only administrators create groups; the creator becomes group admin", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin", name: "Ada" });
    const user = t.user();
    const denied = await api(user, "/api/groups", { name: "Nope" });
    expect(denied.status).toBe(403);
    expect((await readJson(denied)).error.code).toBe("forbidden");

    const created = await createGroup(admin, { name: "Design Team!", description: "  Pixels and paper  " });
    expect(created.group).toMatchObject({ slug: "design-team", name: "Design Team!", description: "Pixels and paper", memberCount: 1, myRole: "admin" });
    expect(created.group.spaceId).toBeString();
    expect(created.group.id).toBeString();
    expect(created.members).toEqual([{ user: { id: admin.user.id, name: "Ada", handle: admin.user.handle, email: admin.user.email }, role: "admin", addedAt: expect.any(String) }]);
    // The group has a space of its own.
    expect(t.ctx.db.query("SELECT kind, group_id FROM spaces WHERE id = ?").get(created.group.spaceId)).toEqual({ kind: "group", group_id: created.group.id });
    expect(auditActions(t)).toContain("group.create");
  });

  test("with groupCreation set to everyone, any user may", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user();
    expect((await api(admin, "/api/admin/settings", { groupCreation: "everyone" }, "PUT")).status).toBe(200);
    const created = await createGroup(user, { name: "Book Club" });
    expect(created.group.myRole).toBe("admin");
    expect(created.members[0].user.id).toBe(user.user.id);
    expect((await api(admin, "/api/admin/settings", { groupCreation: "admins" }, "PUT")).status).toBe(200);
    expect((await api(user, "/api/groups", { name: "Another" })).status).toBe(403);
  });

  test("a token needs the write scope, and an administrator's token needs the admin scope for admin-only creation", async () => {
    t = await testApp();
    const reader = t.user({ role: "admin", scopes: ["read", "admin"] });
    expect((await api(reader, "/api/groups", { name: "x" })).status).toBe(403);
    const adminWithoutScope = t.user({ role: "admin", scopes: ["read", "write"] });
    expect((await api(adminWithoutScope, "/api/groups", { name: "Needs scope" })).status).toBe(403);
    const full = t.user({ role: "admin" });
    expect((await api(full, "/api/groups", { name: "Fine" })).status).toBe(201);
  });

  test("slugs: derived from the name and made unique, or chosen and validated", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    expect((await createGroup(admin, { name: "Design Team" })).group.slug).toBe("design-team");
    expect((await createGroup(admin, { name: "Design Team" })).group.slug).toBe("design-team-2");
    expect((await createGroup(admin, { name: "Ünïcode Crew" })).group.slug).toBe("unicode-crew");
    expect((await createGroup(admin, { name: "Admin" })).group.slug).toBe("admin-group"); // "admin" is reserved
    expect((await createGroup(admin, { name: "Chosen", slug: "my-slug" })).group.slug).toBe("my-slug");

    const taken = await api(admin, "/api/groups", { name: "Other", slug: "my-slug" });
    expect(taken.status).toBe(409);
    for (const slug of ["Upper", "a", "has space", "double--dash", "-lead", "trail-", "admin", "me", "groups", "x".repeat(51), "123e4567-e89b-12d3-a456-426614174000"]) {
      const bad = await api(admin, "/api/groups", { name: "Bad", slug });
      expect(bad.status, slug).toBe(400);
    }
    expect((await api(admin, "/api/groups", { name: "" })).status).toBe(400);
    expect((await api(admin, "/api/groups", { name: "n", description: "d".repeat(1001) })).status).toBe(400);
    expect((await api(admin, "/api/groups", { name: "n", extra: true })).status).toBe(400);
  });
});

describe("seeing groups", () => {
  test("lists the caller's groups, and all of them for administrators with all=1", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const alice = t.user();
    const mine = t.group({ name: "Zebra", admin: alice });
    const other = t.group({ name: "Alpha", admin: admin });
    t.group({ name: "Mid", admin: admin, members: [[alice, "viewer"]] });

    const own = await readJson(await api(alice, "/api/groups"));
    expect(own.groups.map((g: any) => [g.slug, g.myRole])).toEqual([["mid", "viewer"], ["zebra", "admin"]]);
    expect(own.groups[1]).toMatchObject({ id: mine.id, memberCount: 1 });
    expect(own.groups[0].memberCount).toBe(2);

    const all = await readJson(await api(admin, "/api/groups?all=1"));
    expect(all.groups.map((g: any) => [g.slug, g.myRole])).toEqual([["alpha", "admin"], ["mid", "admin"], ["zebra", null]]);
    expect(all.groups[0].id).toBe(other.id);
    expect((await api(alice, "/api/groups?all=1")).status).toBe(403);
    // Without all=1 an administrator sees only their own.
    expect((await readJson(await api(admin, "/api/groups"))).groups).toHaveLength(2);
    expect((await t.request("/api/groups")).status).toBe(401);
  });

  test("members and administrators can read a group, by ID or slug; everybody else gets 404", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const owner = t.user({ name: "Olive" });
    const viewer = t.user({ name: "Vic" });
    const outsider = t.user();
    const group = t.group({ name: "Secret Club", slug: "secret-club", admin: owner, members: [[viewer, "viewer"]] });

    for (const key of [group.id, "secret-club", group.id.toUpperCase()]) {
      const detail = await readJson(await api(viewer, `/api/groups/${key}`));
      expect(detail.group).toMatchObject({ id: group.id, slug: "secret-club", myRole: "viewer", memberCount: 2 });
      expect(detail.members.map((m: any) => [m.user.name, m.role])).toEqual([["Olive", "admin"], ["Vic", "viewer"]]);
    }
    const asAdmin = await readJson(await api(admin, "/api/groups/secret-club"));
    expect(asAdmin.group.myRole).toBeNull();
    expect(asAdmin.members).toHaveLength(2);
    const hidden = await api(outsider, "/api/groups/secret-club");
    expect(hidden.status).toBe(404);
    expect(await readJson(hidden)).toEqual({ error: { code: "not_found", message: "Group not found" } });
    expect((await api(outsider, "/api/groups/no-such-group")).status).toBe(404); // indistinguishable from a hidden one
    // An administrator's token without the admin scope is an ordinary user to the group.
    const scopeless = t.user({ role: "admin", scopes: ["read", "write"] });
    expect((await api(scopeless, "/api/groups/secret-club")).status).toBe(404);
  });
});

describe("changing groups", () => {
  test("group admins and administrators may rename and re-slug; others may not", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const owner = t.user();
    const editor = t.user();
    const outsider = t.user();
    const group = t.group({ name: "Old", slug: "old", admin: owner, members: [[editor, "editor"]] });

    const renamed = await api(owner, `/api/groups/${group.id}`, { name: "New Name", slug: "new-slug", description: "About" }, "PATCH");
    expect(renamed.status).toBe(200);
    expect(await readJson(renamed)).toMatchObject({ id: group.id, name: "New Name", slug: "new-slug", description: "About", myRole: "admin", memberCount: 2 });
    expect((await api(editor, `/api/groups/${group.id}`, { name: "Hijack" }, "PATCH")).status).toBe(403);
    expect((await api(outsider, `/api/groups/${group.id}`, { name: "Hijack" }, "PATCH")).status).toBe(404);
    const viaAdmin = await api(admin, "/api/groups/new-slug", { description: "By an administrator" }, "PATCH");
    expect(viaAdmin.status).toBe(200);
    expect((await readJson(viaAdmin)).myRole).toBeNull();
    // Validation and conflicts.
    t.group({ name: "Other", slug: "other-one", admin: owner });
    expect((await api(owner, `/api/groups/${group.id}`, { slug: "other-one" }, "PATCH")).status).toBe(409);
    expect((await api(owner, `/api/groups/${group.id}`, { slug: "new-slug" }, "PATCH")).status).toBe(200); // unchanged slug is fine
    expect((await api(owner, `/api/groups/${group.id}`, { slug: "Bad Slug" }, "PATCH")).status).toBe(400);
    expect((await api(owner, `/api/groups/${group.id}`, { name: "" }, "PATCH")).status).toBe(400);
    expect((await api(owner, `/api/groups/${group.id}`, {}, "PATCH")).status).toBe(200);
    expect(auditActions(t).filter((a) => a === "group.update")).toHaveLength(2);
  });
});

describe("members", () => {
  test("group admins add members, change roles and remove them", async () => {
    t = await testApp();
    const owner = t.user({ name: "Owner" });
    const ann = t.user({ name: "Ann" });
    const group = t.group({ name: "Team", admin: owner });
    const put = (who: TestUser, target: TestUser, role: string) => api(who, `/api/groups/${group.id}/members/${target.user.id}`, { role }, "PUT");

    const added = await put(owner, ann, "viewer");
    expect(added.status).toBe(200);
    expect(await readJson(added)).toEqual({ user: { id: ann.user.id, name: "Ann", handle: ann.user.handle, email: ann.user.email }, role: "viewer", addedAt: expect.any(String) });
    const addedAt = (await readJson(await put(owner, ann, "editor"))).addedAt; // changing the role keeps the original date
    expect(addedAt).toBeString();
    const detail = await readJson(await api(ann, `/api/groups/${group.id}`));
    expect(detail.group).toMatchObject({ myRole: "editor", memberCount: 2 });
    expect(auditActions(t)).toEqual(expect.arrayContaining(["group.member.add", "group.member.update"]));

    expect((await api(owner, `/api/groups/${group.id}/members/${ann.user.id}`, undefined, "DELETE")).status).toBe(204);
    expect((await api(ann, `/api/groups/${group.id}`)).status).toBe(404); // no longer a member
    expect(auditActions(t)).toContain("group.member.remove");
    // Not a member any more.
    expect((await api(owner, `/api/groups/${group.id}/members/${ann.user.id}`, undefined, "DELETE")).status).toBe(404);
  });

  test("only group admins and administrators manage members", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const owner = t.user();
    const editor = t.user();
    const viewer = t.user();
    const outsider = t.user();
    const newbie = t.user();
    const group = t.group({ name: "Team", admin: owner, members: [[editor, "editor"], [viewer, "viewer"]] });
    const url = (u: TestUser) => `/api/groups/${group.id}/members/${u.user.id}`;
    for (const who of [editor, viewer]) {
      expect((await api(who, url(newbie), { role: "viewer" }, "PUT")).status).toBe(403);
      expect((await api(who, url(owner), undefined, "DELETE")).status).toBe(403);
      expect((await api(who, url(who === editor ? viewer : editor), undefined, "DELETE")).status).toBe(403);
    }
    expect((await api(outsider, url(newbie), { role: "viewer" }, "PUT")).status).toBe(404);
    expect((await api(outsider, url(owner), undefined, "DELETE")).status).toBe(404);
    // An administrator who is not a member can manage them (and add themselves; it is audited).
    expect((await api(admin, url(newbie), { role: "editor" }, "PUT")).status).toBe(200);
    expect((await api(admin, url(admin), { role: "admin" }, "PUT")).status).toBe(200);
    expect(auditActions(t).filter((a) => a === "group.member.add")).toHaveLength(2);
    expect((await readJson(await api(admin, `/api/groups/${group.id}`))).group.myRole).toBe("admin");
  });

  test("members may leave on their own", async () => {
    t = await testApp();
    const owner = t.user();
    const editor = t.user();
    const group = t.group({ name: "Team", admin: owner, members: [[editor, "editor"]] });
    expect((await api(editor, `/api/groups/${group.id}/members/${editor.user.id}`, undefined, "DELETE")).status).toBe(204);
    expect((await api(editor, `/api/groups/${group.id}`)).status).toBe(404);
    const entry = (await readJson(await api(owner, "/api/groups/" + group.id))).members;
    expect(entry).toHaveLength(1);
    expect(t.ctx.db.query("SELECT details FROM audit_log WHERE action = 'group.member.remove'").get()).toEqual({ details: expect.stringContaining('"self":true') });
  });

  test("the last group admin cannot be removed or demoted, except by an administrator", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const owner = t.user();
    const second = t.user();
    const group = t.group({ name: "Team", admin: owner, members: [[second, "editor"]] });
    const url = (u: TestUser) => `/api/groups/${group.id}/members/${u.user.id}`;

    const demote = await api(owner, url(owner), { role: "editor" }, "PUT");
    expect(demote.status).toBe(409);
    expect((await readJson(demote)).error.code).toBe("conflict");
    expect((await api(owner, url(owner), undefined, "DELETE")).status).toBe(409); // leaving included
    // Once there are two admins, either may step down.
    expect((await api(owner, url(second), { role: "admin" }, "PUT")).status).toBe(200);
    expect((await api(owner, url(owner), { role: "viewer" }, "PUT")).status).toBe(200);
    // `second` is the last admin now.
    expect((await api(second, url(second), undefined, "DELETE")).status).toBe(409);
    expect((await api(second, url(second), { role: "editor" }, "PUT")).status).toBe(409);
    // Re-asserting the role is not a demotion.
    expect((await api(second, url(second), { role: "admin" }, "PUT")).status).toBe(200);
    // An instance administrator may leave a group without admins.
    expect((await api(admin, url(second), undefined, "DELETE")).status).toBe(204);
    expect((await readJson(await api(admin, `/api/groups/${group.id}`))).members.map((m: any) => m.role).sort()).toEqual(["viewer"]);
  });

  test("only active or invited users can be added; roles are validated", async () => {
    t = await testApp();
    const owner = t.user();
    const group = t.group({ name: "Team", admin: owner });
    const invited = createUser(t.ctx.db, { email: "invited@example.com", name: "Invited", role: "user", status: "invited" });
    const disabled = createUser(t.ctx.db, { email: "disabled@example.com", name: "Disabled", role: "user", status: "disabled" });
    const url = (id: string) => `/api/groups/${group.id}/members/${id}`;
    expect((await api(owner, url(invited.id), { role: "viewer" }, "PUT")).status).toBe(200); // placed ahead of their first sign-in
    expect((await api(owner, url(disabled.id), { role: "viewer" }, "PUT")).status).toBe(409);
    expect((await api(owner, url("00000000-0000-0000-0000-000000000000"), { role: "viewer" }, "PUT")).status).toBe(404);
    for (const body of [{ role: "owner" }, {}, { role: "viewer", extra: 1 }]) expect((await api(owner, url(invited.id), body, "PUT")).status).toBe(400);
  });
});

describe("deleting groups", () => {
  test("needs an administrator and the group's slug as confirmation", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const owner = t.user();
    const viewer = t.user();
    const outsider = t.user();
    const group = t.group({ name: "Doomed", slug: "doomed", admin: owner, members: [[viewer, "viewer"]] });
    const del = (who: TestUser, body: unknown) => api(who, `/api/groups/${group.id}`, body, "DELETE");

    expect((await del(owner, { confirm: "doomed" })).status).toBe(403); // group admins cannot delete their group
    expect((await del(viewer, { confirm: "doomed" })).status).toBe(403);
    expect((await del(outsider, { confirm: "doomed" })).status).toBe(404);
    expect((await del(admin, { confirm: "wrong" })).status).toBe(400);
    expect((await del(admin, {})).status).toBe(400);
    expect((await api(admin, `/api/groups/${group.id}`, undefined, "DELETE")).status).toBe(400); // no body
    expect(t.ctx.db.query("SELECT count(*) AS n FROM groups").get()).toEqual({ n: 1 });
    expect((await del(admin, { confirm: "doomed" })).status).toBe(204);
    expect((await api(admin, `/api/groups/${group.id}`)).status).toBe(404);
    expect(auditActions(t)).toContain("group.delete");
  });

  test("removes the group's space and everything in it, and nothing else", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const owner = t.user();
    const stranger = t.user();
    const doomed = t.group({ name: "Doomed", slug: "doomed", admin: owner });
    const kept = t.group({ name: "Kept", slug: "kept", admin: owner });
    const spaceOf = (id: string) => (t.ctx.db.query("SELECT id FROM spaces WHERE group_id = ?").get(id) as { id: string }).id;
    const at = new Date().toISOString();
    const db = t.ctx.db;
    db.query("INSERT INTO blobs (sha256, size, created_at) VALUES ('aa', 4, ?)").run(at);

    /** A file with a version, a search entry and a share, in the given space. */
    function addFile(spaceId: string, id: string, shareWith: TestUser | null) {
      db.query(
        `INSERT INTO nodes (id, space_id, parent_id, kind, name, name_key, path, depth, current_version_id, size, mime_type, created_by, created_at, updated_by, updated_at)
         VALUES (?, ?, NULL, 'file', ?, ?, ?, 0, ?, 4, 'text/plain', ?, ?, ?, ?)`,
      ).run(id, spaceId, `${id}.txt`, `${id}.txt`, `/${id}/`, `v-${id}`, owner.user.id, at, owner.user.id, at);
      db.query("INSERT INTO versions (id, node_id, number, blob_sha256, size, mime_type, source, created_by, created_at) VALUES (?, ?, 1, 'aa', 4, 'text/plain', 'upload', ?, ?)").run(`v-${id}`, id, owner.user.id, at);
      const seq = (db.query("SELECT seq FROM nodes WHERE id = ?").get(id) as { seq: number }).seq;
      db.query("INSERT INTO search_index (rowid, name, folder_path, content) VALUES (?, ?, '', 'hello')").run(seq, `${id}.txt`);
      db.query("INSERT INTO search_state (node_seq, version_id, status, updated_at) VALUES (?, ?, 'indexed', ?)").run(seq, `v-${id}`, at);
      if (shareWith) db.query("INSERT INTO shares (id, node_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, 'viewer', ?, ?)").run(`s-${id}`, id, shareWith.user.id, at, at);
      return seq;
    }
    const doomedSeq = addFile(spaceOf(doomed.id), "doomed-file", stranger);
    const keptSeq = addFile(spaceOf(kept.id), "kept-file", stranger);
    // A file of somebody else shared with the doomed group, and a resumable upload in progress.
    addFile(spaceOf(kept.id), "shared-to-group", null);
    db.query("INSERT INTO shares (id, node_id, group_id, role, created_at, updated_at) VALUES ('s-group', 'shared-to-group', ?, 'editor', ?, ?)").run(doomed.id, at, at);
    db.query("INSERT INTO uploads (id, user_id, space_id, name, size, chunk_size, on_conflict, created_at, expires_at) VALUES ('up1', ?, ?, 'big.bin', 100, 10, 'fail', ?, ?)").run(owner.user.id, spaceOf(doomed.id), at, at);
    await mkdir(join(t.dataDir, "uploads"), { recursive: true });
    await writeFile(join(t.dataDir, "uploads", "up1"), "partial bytes");

    expect((await api(admin, `/api/groups/${doomed.id}`, { confirm: "doomed" }, "DELETE")).status).toBe(204);

    const count = (sql: string, ...params: any[]) => (db.query(sql).get(...params) as { n: number }).n;
    expect(count("SELECT count(*) AS n FROM groups WHERE id = ?", doomed.id)).toBe(0);
    expect(count("SELECT count(*) AS n FROM group_members WHERE group_id = ?", doomed.id)).toBe(0);
    expect(count("SELECT count(*) AS n FROM spaces WHERE group_id = ?", doomed.id)).toBe(0);
    expect(count("SELECT count(*) AS n FROM nodes WHERE id = 'doomed-file'")).toBe(0);
    expect(count("SELECT count(*) AS n FROM versions WHERE node_id = 'doomed-file'")).toBe(0);
    expect(count("SELECT count(*) AS n FROM shares WHERE node_id = 'doomed-file'")).toBe(0);
    expect(count("SELECT count(*) AS n FROM search_index WHERE rowid = ?", doomedSeq)).toBe(0);
    expect(count("SELECT count(*) AS n FROM search_state WHERE node_seq = ?", doomedSeq)).toBe(0);
    expect(count("SELECT count(*) AS n FROM uploads WHERE id = 'up1'")).toBe(0);
    expect(count("SELECT count(*) AS n FROM shares WHERE group_id = ?", doomed.id)).toBe(0);
    expect(await Bun.file(join(t.dataDir, "uploads", "up1")).exists()).toBe(false);
    // The other group, the share's recipient and the blob (left to the garbage collector) are untouched.
    expect(count("SELECT count(*) AS n FROM groups WHERE id = ?", kept.id)).toBe(1);
    expect(count("SELECT count(*) AS n FROM nodes WHERE id IN ('kept-file', 'shared-to-group')")).toBe(2);
    expect(count("SELECT count(*) AS n FROM search_index WHERE rowid = ?", keptSeq)).toBe(1);
    expect(count("SELECT count(*) AS n FROM shares WHERE id = 's-kept-file'")).toBe(1);
    expect(count("SELECT count(*) AS n FROM blobs WHERE sha256 = 'aa'")).toBe(1);
    expect(count("SELECT count(*) AS n FROM users")).toBe(3); // nobody is deleted with a group
  });
});

describe("a session works like a token", () => {
  test("browser sessions can create and manage groups (with the Origin header)", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const created = await readJson(await asSession(t, admin, "/api/groups", { name: "From the browser" }));
    expect(created.group.slug).toBe("from-the-browser");
    const noOrigin = await t.request("/api/groups", { method: "POST", headers: { Cookie: admin.sessionHeaders().Cookie! }, body: JSON.stringify({ name: "CSRF" }) });
    expect(noOrigin.status).toBe(403);
  });
});
