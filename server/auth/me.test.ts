import { afterEach, describe, expect, test } from "bun:test";
import { testApp, type TestApp } from "../test-utils";
import { createApiToken } from "./core";
import { ORIGIN, auditActions, asSession, asToken, readJson } from "./testing";
import { createUser } from "../users-core";
import { hashPassword } from "./util";

let t: TestApp;
afterEach(async () => {
  await t?.cleanup();
});

describe("GET/PATCH /api/me", () => {
  test("describes the caller and how they authenticated", async () => {
    t = await testApp();
    const user = t.user({ name: "Mia", email: "mia@example.com" });
    const group = t.group({ name: "Design", admin: user });

    const viaToken = await readJson(await asToken(user, "/api/me"));
    expect(viaToken.user).toMatchObject({ id: user.user.id, name: "Mia", email: "mia@example.com", role: "user", status: "active", hasPassword: false, oidcLinked: false });
    expect(viaToken.groups).toMatchObject([{ id: group.id, slug: "design", myRole: "admin", memberCount: 1 }]);
    expect(viaToken.auth.method).toBe("token");
    expect(viaToken.auth.scopes).toEqual(["read", "write", "admin"]);
    const tokenRow = t.ctx.db.query("SELECT id FROM api_tokens WHERE user_id = ?").get(user.user.id) as { id: string };
    expect(viaToken.auth.tokenId).toBe(tokenRow.id);

    const viaSession = await readJson(await asSession(t, user, "/api/me"));
    expect(viaSession.auth).toEqual({ method: "session", scopes: ["read", "write", "admin"], tokenId: null });
  });

  test("requires a credential, and the read scope for tokens", async () => {
    t = await testApp();
    expect((await t.request("/api/me")).status).toBe(401);
    const writeOnly = t.user({ scopes: ["write"] });
    expect((await asToken(writeOnly, "/api/me")).status).toBe(403);
  });

  test("renames the user", async () => {
    t = await testApp();
    const user = t.user({ name: "Old Name" });
    const res = await asToken(user, "/api/me", { name: "  New Name  " }, "PATCH");
    expect(res.status).toBe(200);
    expect((await readJson(res)).user.name).toBe("New Name");
    expect((await asToken(user, "/api/me", { name: "" }, "PATCH")).status).toBe(400);
    expect((await asToken(user, "/api/me", { name: "x".repeat(101) }, "PATCH")).status).toBe(400);
    expect((await asToken(user, "/api/me", { name: "bad\u0007name" }, "PATCH")).status).toBe(400);
    expect((await asToken(user, "/api/me", { role: "admin" }, "PATCH")).status).toBe(400); // not changeable here
    expect((await readJson(await asToken(user, "/api/me"))).user.name).toBe("New Name");
    // Nothing to change is fine.
    expect((await asToken(user, "/api/me", {}, "PATCH")).status).toBe(200);
  });

  test("a token without write cannot rename", async () => {
    t = await testApp();
    const reader = t.user({ scopes: ["read"] });
    expect((await asToken(reader, "/api/me", { name: "Nope" }, "PATCH")).status).toBe(403);
  });
});

describe("POST /api/me/password", () => {
  const PASSWORD = "the first passphrase";

  async function withPassword() {
    const user = t.user();
    t.ctx.db.query("UPDATE users SET password_hash = ? WHERE id = ?").run(await hashPassword(PASSWORD), user.user.id);
    return user;
  }

  test("changes the password, keeps this session and signs out the others", async () => {
    t = await testApp();
    const user = await withPassword();
    const here = user.sessionHeaders();
    const other = user.sessionHeaders();
    const res = await t.request("/api/me/password", { method: "POST", headers: here, body: JSON.stringify({ currentPassword: PASSWORD, newPassword: "the second passphrase" }) });
    expect(res.status).toBe(204);
    expect((await t.request("/api/me", { headers: { Cookie: here.Cookie! } })).status).toBe(200);
    expect((await t.request("/api/me", { headers: { Cookie: other.Cookie! } })).status).toBe(401);
    const login = (password: string) => t.request("/api/auth/login", { method: "POST", headers: { Origin: here.Origin! }, body: JSON.stringify({ email: user.user.email, password }) });
    expect((await login(PASSWORD)).status).toBe(401);
    expect((await login("the second passphrase")).status).toBe(200);
    expect(auditActions(t)).toContain("user.password_change");
  });

  test("checks the current password and the new one", async () => {
    t = await testApp();
    const user = await withPassword();
    const change = (body: unknown) => asSession(t, user, "/api/me/password", body);
    const wrong = await change({ currentPassword: "not my password", newPassword: "the second passphrase" });
    expect(wrong.status).toBe(403);
    expect((await readJson(wrong)).error.message).toBe("Current password is incorrect");
    expect((await change({ newPassword: "the second passphrase" })).status).toBe(400); // current is required
    expect((await change({ currentPassword: PASSWORD, newPassword: "short" })).status).toBe(400);
    expect((await change({ currentPassword: PASSWORD, newPassword: PASSWORD })).status).toBe(400); // must differ
  });

  test("guessing the current password is rate limited", async () => {
    t = await testApp();
    const user = await withPassword();
    for (let i = 0; i < 5; i++) expect((await asSession(t, user, "/api/me/password", { currentPassword: "guess " + i + " guess", newPassword: "the second passphrase" })).status).toBe(403);
    const blocked = await asSession(t, user, "/api/me/password", { currentPassword: PASSWORD, newPassword: "the second passphrase" });
    expect(blocked.status).toBe(429);
  });

  test("a user without a password (SSO only) can set one without a current password", async () => {
    t = await testApp();
    const user = t.user();
    const res = await asSession(t, user, "/api/me/password", { newPassword: "my very own passphrase" });
    expect(res.status).toBe(204);
    expect((await readJson(await asSession(t, user, "/api/me"))).user.hasPassword).toBe(true);
  });

  test("is only available to a browser session", async () => {
    t = await testApp();
    const user = await withPassword();
    const res = await asToken(user, "/api/me/password", { currentPassword: PASSWORD, newPassword: "the second passphrase" });
    expect(res.status).toBe(403);
    expect((await t.request("/api/me/password", { method: "POST", body: "{}" })).status).toBe(403); // anonymous: no Origin
  });
});

describe("personal tokens", () => {
  const create = (user: ReturnType<TestApp["user"]>, body: unknown) => asSession(t, user, "/api/me/tokens", body);

  test("a session creates a token that is shown once and works as a bearer token", async () => {
    t = await testApp();
    const user = t.user();
    const res = await create(user, { name: "laptop", scopes: ["read", "write"], expiresInDays: 30 });
    expect(res.status).toBe(201);
    const body = await readJson(res);
    expect(body.token).toMatch(/^fmp_[A-Za-z0-9_-]{43}$/);
    expect(body.apiToken).toMatchObject({ name: "laptop", scopes: ["read", "write"], source: "manual", clientName: null, lastUsedAt: null });
    expect(body.apiToken.prefix).toBe(body.token.slice(0, 12));
    expect(Date.parse(body.apiToken.expiresAt) - Date.now()).toBeGreaterThan(29 * 86400_000);
    expect(Date.parse(body.apiToken.expiresAt) - Date.now()).toBeLessThanOrEqual(30 * 86400_000);
    // Only the hash is stored.
    const stored = JSON.stringify(t.ctx.db.query("SELECT * FROM api_tokens WHERE id = ?").get(body.apiToken.id));
    expect(stored).not.toContain(body.token);

    const me = await t.request("/api/me", { headers: { Authorization: `Bearer ${body.token}` } });
    expect((await readJson(me)).auth).toEqual({ method: "token", scopes: ["read", "write"], tokenId: body.apiToken.id });

    // The list never repeats the secret.
    const list = await readJson(await asSession(t, user, "/api/me/tokens"));
    expect(JSON.stringify(list)).not.toContain(body.token);
    expect(list.tokens.map((x: any) => x.id)).toContain(body.apiToken.id);
    expect(auditActions(t)).toContain("token.create");
    expect(JSON.stringify(t.ctx.db.query("SELECT details FROM audit_log").all())).not.toContain(body.token);
  });

  test("read is implied, the lifetime may be unlimited, and the input is validated", async () => {
    t = await testApp();
    const user = t.user();
    const forever = await readJson(await create(user, { name: "forever", scopes: ["write"], expiresInDays: null }));
    expect(forever.apiToken.scopes).toEqual(["read", "write"]);
    expect(forever.apiToken.expiresAt).toBeNull();
    const bad = async (body: unknown) => expect((await create(user, body)).status).toBe(400);
    await bad({ name: "x", scopes: ["read"], expiresInDays: 366 });
    await bad({ name: "x", scopes: ["read"], expiresInDays: 0 });
    await bad({ name: "x", scopes: ["read"], expiresInDays: 1.5 });
    await bad({ name: "x", scopes: ["read"] }); // the lifetime must be chosen
    await bad({ name: "x", scopes: [], expiresInDays: 7 });
    await bad({ name: "x", scopes: ["root"], expiresInDays: 7 });
    await bad({ name: "", scopes: ["read"], expiresInDays: 7 });
    await bad({ scopes: ["read"], expiresInDays: 7 });
  });

  test("only administrators may create tokens with the admin scope", async () => {
    t = await testApp();
    const user = t.user();
    const admin = t.user({ role: "admin" });
    const forbidden = await create(user, { name: "x", scopes: ["admin"], expiresInDays: 7 });
    expect(forbidden.status).toBe(403);
    const ok = await readJson(await create(admin, { name: "x", scopes: ["admin"], expiresInDays: 7 }));
    expect(ok.apiToken.scopes).toEqual(["read", "admin"]);
    // And such a token really administers.
    const res = await t.request("/api/admin/settings", { headers: { Authorization: `Bearer ${ok.token}` } });
    expect(res.status).toBe(200);
  });

  test("tokens cannot create tokens", async () => {
    t = await testApp();
    const user = t.user();
    const res = await asToken(user, "/api/me/tokens", { name: "x", scopes: ["read"], expiresInDays: 7 });
    expect(res.status).toBe(403);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM api_tokens").get()).toEqual({ n: 1 }); // just the helper's own token
  });

  test("a user can hold at most 100 active tokens", async () => {
    t = await testApp();
    const user = t.user(); // its own helper token is the first active one
    for (let i = 0; i < 99; i++) createApiToken(t.ctx.db, { userId: user.user.id, name: `t${i}`, scopes: ["read"], source: "manual", expiresAt: null });
    const full = await create(user, { name: "one more", scopes: ["read"], expiresInDays: 7 });
    expect(full.status).toBe(409);
    expect((await readJson(full)).error.code).toBe("conflict");
    t.ctx.db.query("UPDATE api_tokens SET revoked_at = ? WHERE name = 't0'").run(new Date().toISOString());
    expect((await create(user, { name: "now it fits", scopes: ["read"], expiresInDays: 7 })).status).toBe(201);
  });

  test("the list shows active tokens of the caller only, to sessions and to tokens with read", async () => {
    t = await testApp();
    const user = t.user({ scopes: ["read"] });
    const other = t.user();
    const mk = (userId: string, name: string, expiresAt: string | null = null) => createApiToken(t.ctx.db, { userId, name, scopes: ["read"], source: "manual", expiresAt });
    mk(user.user.id, "live");
    mk(user.user.id, "expired", new Date(Date.now() - 1000).toISOString());
    const revoked = mk(user.user.id, "revoked");
    t.ctx.db.query("UPDATE api_tokens SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), revoked.row.id);
    mk(other.user.id, "someone else's");
    const names = (body: any) => body.tokens.map((x: any) => x.name).sort();
    expect(names(await readJson(await asToken(user, "/api/me/tokens")))).toEqual(["live", "test"]);
    expect(names(await readJson(await asSession(t, user, "/api/me/tokens")))).toEqual(["live", "test"]);
    // A token without the read scope cannot list.
    const writeOnly = t.user({ scopes: ["write"] });
    expect((await asToken(writeOnly, "/api/me/tokens")).status).toBe(403);
  });

  test("OAuth tokens are listed with their client's name", async () => {
    t = await testApp();
    const user = t.user();
    t.ctx.db.query("INSERT INTO oauth_clients (id, name, redirect_uris, metadata, created_at) VALUES ('c1', 'Claude Desktop', '[]', '{}', ?)").run(new Date().toISOString());
    createApiToken(t.ctx.db, { userId: user.user.id, name: "MCP", scopes: ["read"], source: "oauth", oauthClientId: "c1", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    const list = await readJson(await asSession(t, user, "/api/me/tokens"));
    expect(list.tokens.find((x: any) => x.source === "oauth")).toMatchObject({ clientName: "Claude Desktop", prefix: expect.stringMatching(/^fmo_/) });
  });
});

describe("revoking tokens", () => {
  function tokenOf(user: ReturnType<TestApp["user"]>, scopes: ("read" | "write")[] = ["read", "write"]) {
    return createApiToken(t.ctx.db, { userId: user.user.id, name: "extra", scopes, source: "manual", expiresAt: null });
  }
  const bearer = (token: string, path: string, method = "GET") => t.request(path, { method, headers: { Authorization: `Bearer ${token}` } });

  test("a session revokes any token of the user", async () => {
    t = await testApp();
    const user = t.user();
    const extra = tokenOf(user);
    expect((await bearer(extra.token, "/api/me")).status).toBe(200);
    expect((await asSession(t, user, `/api/me/tokens/${extra.row.id}`, undefined, "DELETE")).status).toBe(204);
    expect((await bearer(extra.token, "/api/me")).status).toBe(401);
    expect(auditActions(t)).toContain("token.revoke");
    // Revoking again is harmless.
    expect((await asSession(t, user, `/api/me/tokens/${extra.row.id}`, undefined, "DELETE")).status).toBe(204);
  });

  test("a token may revoke itself with any scope (CLI logout), using Me.auth.tokenId", async () => {
    t = await testApp();
    const user = t.user();
    const readOnly = tokenOf(user, ["read"]);
    const me = await readJson(await bearer(readOnly.token, "/api/me"));
    expect(me.auth.tokenId).toBe(readOnly.row.id);
    expect((await bearer(readOnly.token, `/api/me/tokens/${me.auth.tokenId}`, "DELETE")).status).toBe(204);
    expect((await bearer(readOnly.token, "/api/me")).status).toBe(401);
  });

  test("a token revokes another token of the same user only with the write scope", async () => {
    t = await testApp();
    const user = t.user();
    const victim = tokenOf(user);
    const readOnly = tokenOf(user, ["read"]);
    const writer = tokenOf(user, ["read", "write"]);
    expect((await bearer(readOnly.token, `/api/me/tokens/${victim.row.id}`, "DELETE")).status).toBe(403);
    expect((await bearer(victim.token, "/api/me")).status).toBe(200);
    expect((await bearer(writer.token, `/api/me/tokens/${victim.row.id}`, "DELETE")).status).toBe(204);
    expect((await bearer(victim.token, "/api/me")).status).toBe(401);
  });

  test("other users' tokens do not exist for you", async () => {
    t = await testApp();
    const alice = t.user();
    const bob = t.user();
    const bobsToken = tokenOf(bob);
    expect((await asSession(t, alice, `/api/me/tokens/${bobsToken.row.id}`, undefined, "DELETE")).status).toBe(404);
    expect((await asToken(alice, `/api/me/tokens/${bobsToken.row.id}`, undefined, "DELETE")).status).toBe(404);
    expect((await asSession(t, alice, "/api/me/tokens/not-a-token", undefined, "DELETE")).status).toBe(404);
    expect((await bearer(bobsToken.token, "/api/me")).status).toBe(200);
    expect((await t.request(`/api/me/tokens/${bobsToken.row.id}`, { method: "DELETE", headers: ORIGIN })).status).toBe(401);
  });
});

describe("GET /api/users (the directory)", () => {
  test("finds active and invited users by name, handle or email", async () => {
    t = await testApp();
    const me = t.user({ name: "Searcher" });
    const names = ["Anna Andersson", "Bo Berg", "Cecilia Bergström"];
    for (const name of names) t.user({ name, email: `${name.split(" ")[0]!.toLowerCase()}@corp.example` });
    createUser(t.ctx.db, { email: "invitee@corp.example", name: "Ivan Invited", role: "user", status: "invited" });
    createUser(t.ctx.db, { email: "gone@corp.example", name: "Gone Disabled", role: "user", status: "disabled" });
    const search = async (query: string) => (await readJson(await asToken(me, `/api/users${query}`))).users.map((u: any) => u.name);

    expect(await search("?q=berg")).toEqual(["Bo Berg", "Cecilia Bergström"]); // substring in both
    expect(await search("?q=anna")).toEqual(["Anna Andersson"]);
    expect(await search("?q=corp.example")).toHaveLength(4); // active + invited, never the disabled one
    expect(await search("?q=invitee")).toEqual(["Ivan Invited"]);
    expect(await search("?q=gone")).toEqual([]);
    expect(await search("?q=%25")).toEqual([]); // a literal percent sign, not a wildcard
    expect(await search("?q=zzz")).toEqual([]);
    expect(await search("?limit=2")).toHaveLength(2);
    expect((await search("")).length).toBeGreaterThanOrEqual(5);
  });

  test("lists prefix matches before substring matches and exposes only the summary fields", async () => {
    t = await testApp();
    const me = t.user({ name: "Zed" });
    t.user({ name: "Marta Berg", email: "marta@example.com" });
    t.user({ name: "Bergit Lund", email: "bergit@example.com" });
    const res = await readJson(await asToken(me, "/api/users?q=berg"));
    expect(res.users.map((u: any) => u.name)).toEqual(["Bergit Lund", "Marta Berg"]);
    expect(Object.keys(res.users[0]).sort()).toEqual(["email", "handle", "id", "name"]);
  });

  test("needs a user, the read scope and a sane limit", async () => {
    t = await testApp();
    const me = t.user();
    expect((await t.request("/api/users")).status).toBe(401);
    expect((await asToken(t.user({ scopes: ["write"] }), "/api/users")).status).toBe(403);
    expect((await asToken(me, "/api/users?limit=51")).status).toBe(400);
    expect((await asToken(me, "/api/users?limit=0")).status).toBe(400);
    expect((await asToken(me, "/api/users?limit=abc")).status).toBe(400);
    expect((await asToken(me, "/api/users?limit=50")).status).toBe(200);
  });
});

