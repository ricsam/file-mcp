import { afterEach, describe, expect, test } from "bun:test";
import { createUser } from "../users-core";
import { testApp, type TestApp, type TestUser } from "../test-utils";
import { asSession, asToken, auditActions, post, readJson } from "./testing";
import { hashPassword } from "./util";

let t: TestApp;
afterEach(async () => {
  await t?.cleanup();
});

const adminApi = (admin: TestUser, path: string, body?: unknown, method?: string) => asToken(admin, path, body, method);

describe("admin access", () => {
  test("every admin route needs an administrator, with the admin scope for tokens", async () => {
    t = await testApp();
    const user = t.user();
    const target = t.user();
    const noScope = t.user({ role: "admin", scopes: ["read", "write"] });
    const readOnlyAdmin = t.user({ role: "admin", scopes: ["read", "admin"] });
    const routes: [string, string, unknown?][] = [
      ["GET", "/api/admin/users"],
      ["POST", "/api/admin/users", { name: "x", email: "x@example.com", role: "user" }],
      ["PATCH", `/api/admin/users/${target.user.id}`, { name: "y" }],
      ["POST", `/api/admin/users/${target.user.id}/password`, { password: "a long enough password" }],
      ["DELETE", `/api/admin/users/${target.user.id}/sessions`],
      ["GET", "/api/admin/settings"],
      ["PUT", "/api/admin/settings", { trashRetentionDays: 7 }],
      ["GET", "/api/admin/audit"],
      ["GET", "/api/admin/oidc"],
    ];
    for (const [method, path, body] of routes) {
      for (const who of [user, noScope]) {
        const res = await who.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
        expect(res.status, `${method} ${path} as ${who.user.role}`).toBe(403);
      }
      expect((await t.request(path, { method, headers: { Origin: "http://127.0.0.1:3999" }, body: body === undefined ? undefined : JSON.stringify(body) })).status).toBe(401);
    }
    // Mutations additionally need the write scope.
    expect((await asToken(readOnlyAdmin, "/api/admin/settings")).status).toBe(200);
    expect((await asToken(readOnlyAdmin, "/api/admin/settings", { trashRetentionDays: 7 }, "PUT")).status).toBe(403);
    expect((await asToken(readOnlyAdmin, "/api/admin/users", { name: "x", email: "x@example.com", role: "user" })).status).toBe(403);
  });
});

describe("creating users", () => {
  test("with a password: an active account that must change it at first sign-in", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const res = await adminApi(admin, "/api/admin/users", { name: "Pat", email: "Pat@Example.com", role: "user", password: "temporary passphrase" });
    expect(res.status).toBe(201);
    const created = await readJson(res);
    expect(created).toMatchObject({ name: "Pat", email: "pat@example.com", role: "user", status: "active", hasPassword: true, mustChangePassword: true, oidcLinked: false });
    expect(created.personalSpaceId).toBeString();
    expect(JSON.stringify(created)).not.toContain("temporary passphrase");
    const login = await post(t, "/api/auth/login", { email: "pat@example.com", password: "temporary passphrase" });
    expect(login.status).toBe(200);
    expect((await readJson(login)).user.mustChangePassword).toBe(true);
    expect(auditActions(t)).toContain("user.create");
    expect(JSON.stringify(t.ctx.db.query("SELECT details FROM audit_log").all())).not.toContain("temporary passphrase");
  });

  test("the administrator may choose that no change is needed, and may create administrators", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const res = await readJson(await adminApi(admin, "/api/admin/users", { name: "Sam", email: "sam@example.com", role: "admin", password: "a long enough password", mustChangePassword: false }));
    expect(res).toMatchObject({ role: "admin", status: "active", mustChangePassword: false });
  });

  test("without a password the user is invited and can only sign in through OIDC", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const invited = await readJson(await adminApi(admin, "/api/admin/users", { name: "Ivy", email: "ivy@example.com", role: "user" }));
    expect(invited).toMatchObject({ status: "invited", hasPassword: false, oidcLinked: false, mustChangePassword: false });
    expect((await post(t, "/api/auth/login", { email: "ivy@example.com", password: "whatever password" })).status).toBe(401);
    // Invited users show up in the directory so that they can be added to groups and shares ahead of time.
    expect((await readJson(await asToken(admin, "/api/users?q=ivy"))).users).toHaveLength(1);
  });

  test("rejects contradictory or incomplete requests", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const bad = async (body: unknown, status = 400) => expect((await adminApi(admin, "/api/admin/users", body)).status).toBe(status);
    await bad({ name: "A", email: "a@example.com", role: "user", status: "invited", password: "a long enough password" }); // invited users have no password
    await bad({ name: "A", email: "a@example.com", role: "user", status: "active" }); // active needs a way to sign in
    await bad({ name: "A", email: "a@example.com", role: "user", password: "short" });
    await bad({ name: "A", email: "nope", role: "user" });
    await bad({ name: "A", email: "a@example.com", role: "owner" });
    await bad({ name: "A", email: "a@example.com" });
    await bad({ email: "a@example.com", role: "user" });
    await bad({ name: "A", email: "a@example.com", role: "user", status: "disabled" });
    await bad({ name: "A", email: "a@example.com", role: "user", extra: 1 });
  });

  test("an email can only be used once, whatever its case", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin", email: "taken@example.com" });
    const res = await adminApi(admin, "/api/admin/users", { name: "Dup", email: "TAKEN@example.com", role: "user" });
    expect(res.status).toBe(409);
    expect((await readJson(res)).error.code).toBe("conflict");
    const concurrent = await Promise.all([1, 2].map(() => adminApi(admin, "/api/admin/users", { name: "Race", email: "race@example.com", role: "user" })));
    expect(concurrent.map((r) => r.status).sort()).toEqual([201, 409]);
  });
});

describe("listing users", () => {
  test("pages through users by name, with search and a status filter", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin", name: "Admin A" });
    const names = ["Åsa", "bob", "Carl", "dana", "Erik", "Fay"];
    names.forEach((name, i) => t.user({ name, email: `u${i}@example.com` }));
    createUser(t.ctx.db, { email: "off@example.com", name: "Zed Off", role: "user", status: "disabled" });
    createUser(t.ctx.db, { email: "wait@example.com", name: "Yan Wait", role: "user", status: "invited" });

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: any = await readJson(await adminApi(admin, `/api/admin/users?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`));
      expect(page.items.length).toBeLessThanOrEqual(3);
      seen.push(...page.items.map((u: any) => u.name));
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(9);
    expect(new Set(seen).size).toBe(9); // no duplicates, nothing skipped
    expect(seen.map((n) => n.toLowerCase())).toEqual([...seen.map((n) => n.toLowerCase())].sort());

    expect((await readJson(await adminApi(admin, "/api/admin/users?status=disabled"))).items.map((u: any) => u.name)).toEqual(["Zed Off"]);
    expect((await readJson(await adminApi(admin, "/api/admin/users?status=invited"))).items.map((u: any) => u.name)).toEqual(["Yan Wait"]);
    expect((await readJson(await adminApi(admin, "/api/admin/users?q=carl"))).items.map((u: any) => u.name)).toEqual(["Carl"]);
    expect((await readJson(await adminApi(admin, "/api/admin/users?q=u3@"))).items.map((u: any) => u.name)).toEqual(["dana"]);
    const full = (await readJson(await adminApi(admin, "/api/admin/users?q=carl"))).items[0];
    expect(Object.keys(full).sort()).toEqual(["createdAt", "email", "handle", "hasPassword", "id", "lastLoginAt", "mustChangePassword", "name", "oidcLinked", "personalSpaceId", "role", "status"]);
    expect((await adminApi(admin, "/api/admin/users?cursor=garbage")).status).toBe(400);
    expect((await adminApi(admin, "/api/admin/users?status=banned")).status).toBe(400);
    expect((await adminApi(admin, "/api/admin/users?limit=500")).status).toBe(400);
  });
});

describe("changing users", () => {
  test("renames, changes the role and audits each change", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user({ name: "Before" });
    const res = await adminApi(admin, `/api/admin/users/${user.user.id}`, { name: "After", role: "admin" }, "PATCH");
    expect(res.status).toBe(200);
    expect(await readJson(res)).toMatchObject({ id: user.user.id, name: "After", role: "admin" });
    expect(auditActions(t)).toEqual(expect.arrayContaining(["user.update", "user.role"]));
    const demoted = await readJson(await adminApi(admin, `/api/admin/users/${user.user.id}`, { role: "user" }, "PATCH"));
    expect(demoted.role).toBe("user");
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}`, {}, "PATCH")).status).toBe(200);
    expect((await adminApi(admin, "/api/admin/users/not-a-user", { name: "x" }, "PATCH")).status).toBe(404);
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}`, { role: "root" }, "PATCH")).status).toBe(400);
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}`, { status: "invited" }, "PATCH")).status).toBe(400);
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}`, { email: "new@example.com" }, "PATCH")).status).toBe(400); // not changeable
  });

  test("disabling ends sessions and makes tokens unusable; enabling restores access", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user();
    const session = user.sessionHeaders();
    expect((await t.request("/api/me", { headers: { Cookie: session.Cookie! } })).status).toBe(200);
    expect((await user.request("/api/me")).status).toBe(200);

    const disabled = await readJson(await adminApi(admin, `/api/admin/users/${user.user.id}`, { status: "disabled" }, "PATCH"));
    expect(disabled.status).toBe("disabled");
    expect(t.ctx.db.query("SELECT count(*) AS n FROM sessions WHERE user_id = ?").get(user.user.id)).toEqual({ n: 0 });
    expect((await t.request("/api/me", { headers: { Cookie: session.Cookie! } })).status).toBe(401);
    expect((await user.request("/api/me")).status).toBe(401);
    expect(auditActions(t)).toContain("user.status");

    const enabled = await readJson(await adminApi(admin, `/api/admin/users/${user.user.id}`, { status: "active" }, "PATCH"));
    // The helper's user has no password and no OIDC identity, so it has no way to sign in: it goes back to being an invitation.
    expect(enabled.status).toBe("invited");
    t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(user.user.id);
    t.ctx.db.query("UPDATE users SET password_hash = ? WHERE id = ?").run(await hashPassword("a long enough password"), user.user.id);
    expect((await readJson(await adminApi(admin, `/api/admin/users/${user.user.id}`, { status: "active" }, "PATCH"))).status).toBe("active");
    expect((await user.request("/api/me")).status).toBe(200); // the token works again
  });

  test("administrators cannot disable themselves", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    t.user({ role: "admin" }); // another administrator exists, so this is about self-protection
    const res = await adminApi(admin, `/api/admin/users/${admin.user.id}`, { status: "disabled" }, "PATCH");
    expect(res.status).toBe(409);
    expect((await readJson(res)).error.message).toContain("own account");
    expect((await admin.request("/api/me")).status).toBe(200);
  });

  test("the last active administrator cannot be demoted or disabled", async () => {
    t = await testApp();
    const only = t.user({ role: "admin" });
    const other = t.user({ role: "admin" });
    const disabledAdmin = createUser(t.ctx.db, { email: "dormant@example.com", name: "Dormant", role: "admin", status: "disabled" });
    expect((await adminApi(only, `/api/admin/users/${other.user.id}`, { role: "user" }, "PATCH")).status).toBe(200); // `only` remains
    // Now `only` is the sole active administrator: even another route to remove them is closed.
    const demoteSelf = await adminApi(only, `/api/admin/users/${only.user.id}`, { role: "user" }, "PATCH");
    expect(demoteSelf.status).toBe(409);
    expect((await readJson(demoteSelf)).error.code).toBe("conflict");
    expect((await adminApi(only, `/api/admin/users/${only.user.id}`, { status: "disabled" }, "PATCH")).status).toBe(409);
    // A disabled administrator does not count as one.
    expect((await adminApi(only, `/api/admin/users/${disabledAdmin.id}`, { role: "user" }, "PATCH")).status).toBe(200);
    // With a second active administrator, demotion is fine.
    expect((await adminApi(only, `/api/admin/users/${other.user.id}`, { role: "admin" }, "PATCH")).status).toBe(200);
    expect((await adminApi(only, `/api/admin/users/${only.user.id}`, { role: "user" }, "PATCH")).status).toBe(200);
    // And the remaining one is protected from being disabled by the others' perspective too.
    expect((await adminApi(other, `/api/admin/users/${other.user.id}`, { status: "disabled" }, "PATCH")).status).toBe(409);
  });
});

describe("resetting passwords and ending sessions", () => {
  test("resets the password, signs the user out everywhere and asks for a change", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user({ email: "reset@example.com" });
    const session = user.sessionHeaders();
    const res = await adminApi(admin, `/api/admin/users/${user.user.id}/password`, { password: "freshly reset passphrase" });
    expect(res.status).toBe(204);
    expect((await t.request("/api/me", { headers: { Cookie: session.Cookie! } })).status).toBe(401);
    const login = await post(t, "/api/auth/login", { email: "reset@example.com", password: "freshly reset passphrase" });
    expect(login.status).toBe(200);
    expect((await readJson(login)).user.mustChangePassword).toBe(true);
    expect(auditActions(t)).toContain("user.password_reset");
    expect(JSON.stringify(t.ctx.db.query("SELECT details FROM audit_log").all())).not.toContain("freshly reset passphrase");
    // The administrator can say that no change is needed.
    const keep = await adminApi(admin, `/api/admin/users/${user.user.id}/password`, { password: "another reset passphrase", mustChangePassword: false });
    expect(keep.status).toBe(204);
    expect((await readJson(await post(t, "/api/auth/login", { email: "reset@example.com", password: "another reset passphrase" }))).user.mustChangePassword).toBe(false);
  });

  test("validates, and 404s for unknown users", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user();
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}/password`, { password: "short" })).status).toBe(400);
    expect((await adminApi(admin, `/api/admin/users/${user.user.id}/password`, {})).status).toBe(400);
    expect((await adminApi(admin, "/api/admin/users/nobody/password", { password: "a long enough password" })).status).toBe(404);
    expect((await adminApi(admin, "/api/admin/users/nobody/sessions", undefined, "DELETE")).status).toBe(404);
  });

  test("an invitation that gets a password becomes a regular account", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const invited = await readJson(await adminApi(admin, "/api/admin/users", { name: "Ivy", email: "ivy@example.com", role: "user" }));
    expect(invited.status).toBe("invited");
    await adminApi(admin, `/api/admin/users/${invited.id}/password`, { password: "an invited passphrase", mustChangePassword: false });
    expect((await post(t, "/api/auth/login", { email: "ivy@example.com", password: "an invited passphrase" })).status).toBe(200);
  });

  test("an administrator keeps their own session when changing their own password here", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const here = admin.sessionHeaders();
    const other = admin.sessionHeaders();
    const res = await t.request(`/api/admin/users/${admin.user.id}/password`, { method: "POST", headers: here, body: JSON.stringify({ password: "my new admin passphrase" }) });
    expect(res.status).toBe(204);
    expect((await t.request("/api/me", { headers: { Cookie: here.Cookie! } })).status).toBe(200);
    expect((await t.request("/api/me", { headers: { Cookie: other.Cookie! } })).status).toBe(401);
    expect((await readJson(await t.request("/api/me", { headers: { Cookie: here.Cookie! } }))).user.mustChangePassword).toBe(false);
  });

  test("DELETE sessions signs a user out everywhere but leaves their tokens", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const user = t.user();
    const a = user.sessionHeaders();
    const b = user.sessionHeaders();
    const res = await adminApi(admin, `/api/admin/users/${user.user.id}/sessions`, undefined, "DELETE");
    expect(res.status).toBe(204);
    for (const s of [a, b]) expect((await t.request("/api/me", { headers: { Cookie: s.Cookie! } })).status).toBe(401);
    expect((await user.request("/api/me")).status).toBe(200);
    expect(auditActions(t)).toContain("user.sessions_revoked");
    // An administrator may sign themselves out everywhere, too, including this very session.
    const mine = admin.sessionHeaders();
    expect((await t.request(`/api/admin/users/${admin.user.id}/sessions`, { method: "DELETE", headers: mine })).status).toBe(204);
    expect((await t.request("/api/me", { headers: { Cookie: mine.Cookie! } })).status).toBe(401);
  });
});

describe("instance settings", () => {
  test("defaults, update, partial update", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const defaults = await readJson(await adminApi(admin, "/api/admin/settings"));
    expect(defaults).toEqual({
      groupCreation: "admins",
      allowPublicSharing: true,
      publicListing: true,
      trashRetentionDays: 30,
      defaultPersonalQuotaBytes: null,
      defaultGroupQuotaBytes: null,
      maxUploadBytes: 10 * 1024 ** 3,
      maxVersionsPerFile: null,
    });
    const full = { ...defaults, groupCreation: "everyone", allowPublicSharing: false, publicListing: false, trashRetentionDays: 0, defaultPersonalQuotaBytes: 5_000_000_000, defaultGroupQuotaBytes: 0, maxUploadBytes: 1_000_000, maxVersionsPerFile: 25 };
    const saved = await readJson(await adminApi(admin, "/api/admin/settings", full, "PUT"));
    expect(saved).toEqual(full);
    expect(await readJson(await adminApi(admin, "/api/admin/settings"))).toEqual(full);
    // Unspecified settings keep their values.
    const partial = await readJson(await adminApi(admin, "/api/admin/settings", { trashRetentionDays: 14, maxVersionsPerFile: null }, "PUT"));
    expect(partial).toEqual({ ...full, trashRetentionDays: 14, maxVersionsPerFile: null });
    // The public config follows.
    expect(await readJson(await t.request("/api/config"))).toMatchObject({ groupCreation: "everyone", allowPublicSharing: false, publicListing: false, maxUploadBytes: 1_000_000 });
    const entries = (await readJson(await adminApi(admin, "/api/admin/audit?action=settings.update"))).items;
    expect(entries).toHaveLength(2);
    expect(entries[0].details.changes).toEqual({ trashRetentionDays: { from: 0, to: 14 }, maxVersionsPerFile: { from: 25, to: null } });
  });

  test("a PUT that changes nothing is not audited", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const current = await readJson(await adminApi(admin, "/api/admin/settings"));
    expect((await adminApi(admin, "/api/admin/settings", current, "PUT")).status).toBe(200);
    expect(auditActions(t)).not.toContain("settings.update");
  });

  test("validates every field", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin" });
    const bad = async (body: unknown) => {
      const res = await adminApi(admin, "/api/admin/settings", body, "PUT");
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await readJson(res)).error.code).toBe("invalid_request");
    };
    await bad({ groupCreation: "nobody" });
    await bad({ allowPublicSharing: "yes" });
    await bad({ publicListing: 1 });
    await bad({ trashRetentionDays: -1 });
    await bad({ trashRetentionDays: 1.5 });
    await bad({ trashRetentionDays: 100000 });
    await bad({ defaultPersonalQuotaBytes: -5 });
    await bad({ defaultGroupQuotaBytes: "10GB" });
    await bad({ defaultGroupQuotaBytes: 1e300 });
    await bad({ maxUploadBytes: 0 });
    await bad({ maxUploadBytes: null });
    await bad({ maxVersionsPerFile: 0 });
    await bad({ maxVersionsPerFile: "all" });
    await bad({ unknownSetting: true });
    // Nothing was saved by the rejected requests.
    expect(await readJson(await adminApi(admin, "/api/admin/settings"))).toMatchObject({ groupCreation: "admins", trashRetentionDays: 30 });
  });
});

describe("audit log", () => {
  test("lists entries newest first with actors, pages and filters", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin", name: "Aud Admin" });
    for (let i = 0; i < 5; i++) await adminApi(admin, "/api/admin/users", { name: `U${i}`, email: `u${i}@example.com`, role: "user" });
    await adminApi(admin, "/api/admin/settings", { trashRetentionDays: 5 }, "PUT");

    const all = await readJson(await adminApi(admin, "/api/admin/audit?limit=100"));
    expect(all.nextCursor).toBeNull();
    expect(all.items.map((e: any) => e.action)).toEqual(["settings.update", "user.create", "user.create", "user.create", "user.create", "user.create"]);
    const ids = all.items.map((e: any) => e.id);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    expect(all.items[0]).toMatchObject({ actor: { id: admin.user.id, name: "Aud Admin" }, targetType: "settings", targetId: "instance", ip: "127.0.0.1" });
    expect(all.items[0].details.changes.trashRetentionDays).toEqual({ from: 30, to: 5 });
    expect(Date.parse(all.items[0].at)).toBeGreaterThan(Date.now() - 60_000);

    // Paging.
    const first = await readJson(await adminApi(admin, "/api/admin/audit?limit=4"));
    expect(first.items).toHaveLength(4);
    expect(first.nextCursor).toBeString();
    const second = await readJson(await adminApi(admin, `/api/admin/audit?limit=4&cursor=${first.nextCursor}`));
    expect(second.items).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
    expect([...first.items, ...second.items].map((e: any) => e.id)).toEqual(ids);

    // Filters: a prefix matches everything below it, a full action only itself.
    expect((await readJson(await adminApi(admin, "/api/admin/audit?action=user"))).items).toHaveLength(5);
    expect((await readJson(await adminApi(admin, "/api/admin/audit?action=user.create"))).items).toHaveLength(5);
    expect((await readJson(await adminApi(admin, "/api/admin/audit?action=user.role"))).items).toHaveLength(0);
    expect((await readJson(await adminApi(admin, "/api/admin/audit?action=sett"))).items).toHaveLength(0); // not a dotted prefix
    expect((await adminApi(admin, "/api/admin/audit?cursor=abc")).status).toBe(400);
    expect((await adminApi(admin, "/api/admin/audit?limit=0")).status).toBe(400);
  });

  test("covers sign-ins, token changes, group and membership changes and never holds secrets", async () => {
    t = await testApp();
    const admin = t.user({ role: "admin", email: "root@example.com" });
    const member = t.user();
    const created = await readJson(await asSession(t, admin, "/api/me/tokens", { name: "ci", scopes: ["read"], expiresInDays: 7 }));
    await asSession(t, admin, `/api/me/tokens/${created.apiToken.id}`, undefined, "DELETE");
    const group = await readJson(await adminApi(admin, "/api/groups", { name: "Audit Crew" }));
    await adminApi(admin, `/api/groups/${group.group.id}/members/${member.user.id}`, { role: "editor" }, "PUT");
    await adminApi(admin, `/api/groups/${group.group.id}/members/${member.user.id}`, { role: "viewer" }, "PUT");
    await adminApi(admin, `/api/groups/${group.group.id}`, { name: "Audit Crew 2" }, "PATCH");
    await adminApi(admin, `/api/groups/${group.group.id}/members/${member.user.id}`, undefined, "DELETE");
    await adminApi(admin, `/api/groups/${group.group.id}`, { confirm: group.group.slug }, "DELETE");
    expect(auditActions(t)).toEqual(["token.create", "token.revoke", "group.create", "group.member.add", "group.member.update", "group.update", "group.member.remove", "group.delete"]);
    const dump = JSON.stringify(t.ctx.db.query("SELECT * FROM audit_log").all());
    expect(dump).not.toContain(created.token);
    expect(dump).not.toMatch(/password|secret/i);
  });
});

