import { afterEach, describe, expect, test } from "bun:test";
import { createApiToken, createSession, sha256Hex } from "./core";
import { createUser } from "../users-core";
import { TEST_BASE_URL, testApp, type TestApp } from "../test-utils";
import { hashPassword } from "./util";
import { ORIGIN, asSession, auditActions, post, readJson, setCookieLine, setCookieValue } from "./testing";

let t: TestApp;
afterEach(async () => {
  await t?.cleanup();
});

const PASSWORD = "correct horse battery";

/** A user with a local password (the helper's users only have tokens). */
async function localUser(email: string, options: { role?: "admin" | "user"; status?: "active" | "disabled" | "invited"; password?: string | null } = {}) {
  const password = options.password === undefined ? PASSWORD : options.password;
  return createUser(t.ctx.db, {
    email,
    name: email.split("@")[0]!,
    role: options.role ?? "user",
    status: options.status ?? "active",
    passwordHash: password ? await hashPassword(password) : null,
  });
}

const login = (email: string, password: string) => post(t, "/api/auth/login", { email, password });

describe("password login", () => {
  test("signs in with a session cookie and returns Me", async () => {
    t = await testApp();
    const user = await localUser("grace@example.com");
    const res = await login("  Grace@Example.com ", PASSWORD);
    expect(res.status).toBe(200);
    const me = await readJson(res);
    expect(me.user).toMatchObject({ id: user.id, email: "grace@example.com", role: "user" });
    expect(me.auth).toEqual({ method: "session", scopes: ["read", "write", "admin"], tokenId: null });
    expect(setCookieLine(res, "fm_session")).toContain("HttpOnly");
    const session = setCookieValue(res, "fm_session")!;
    // Only a hash of the session token is stored.
    expect(t.ctx.db.query("SELECT id FROM sessions WHERE user_id = ?").get(user.id)).toEqual({ id: sha256Hex(session) });
    expect((await t.request("/api/me", { headers: { Cookie: `fm_session=${session}` } })).status).toBe(200);
    expect((t.ctx.db.query("SELECT last_login_at FROM users WHERE id = ?").get(user.id) as { last_login_at: string }).last_login_at).toBeString();
    expect(auditActions(t)).toEqual(["auth.login"]);
  });

  test("every failure looks the same: one generic 401", async () => {
    t = await testApp();
    await localUser("active@example.com");
    await localUser("disabled@example.com", { status: "disabled" });
    await localUser("invited@example.com", { status: "invited" });
    await localUser("sso-only@example.com", { password: null });
    const attempts: [string, string][] = [
      ["active@example.com", "wrong password here"],
      ["nobody@example.com", PASSWORD],
      ["disabled@example.com", PASSWORD],
      ["invited@example.com", PASSWORD],
      ["sso-only@example.com", PASSWORD],
    ];
    const bodies = [];
    for (const [email, password] of attempts) {
      const res = await login(email, password);
      expect(res.status).toBe(401);
      expect(setCookieValue(res, "fm_session")).toBeNull();
      bodies.push(await readJson(res));
    }
    for (const body of bodies) expect(body).toEqual(bodies[0]);
    expect(bodies[0].error).toEqual({ code: "unauthorized", message: "Invalid email or password" });
    // The audit log records the failures without the password or the typed address.
    const log = JSON.stringify(t.ctx.db.query("SELECT * FROM audit_log").all());
    expect(log).not.toContain(PASSWORD);
    expect(log).not.toContain("wrong password here");
    expect(log).not.toContain("nobody@example.com");
    expect(auditActions(t)).toEqual(Array(5).fill("auth.login_failed"));
  });

  test("validates the shape, and reports a missing setup", async () => {
    t = await testApp();
    // No users at all: the client should open /setup.
    const none = await login("a@example.com", PASSWORD);
    expect(none.status).toBe(503);
    expect((await readJson(none)).error.code).toBe("setup_required");
    await localUser("a@example.com");
    expect((await post(t, "/api/auth/login", { email: "a@example.com" })).status).toBe(400);
    expect((await post(t, "/api/auth/login", { password: "x" })).status).toBe(400);
    expect((await post(t, "/api/auth/login", { email: "a@example.com", password: "" })).status).toBe(400);
  });

  test("failed attempts per email are rate limited, and success is not throttled", async () => {
    t = await testApp();
    await localUser("victim@example.com");
    for (let i = 0; i < 10; i++) expect((await login("victim@example.com", "wrong password " + i)).status).toBe(401);
    const blocked = await login("victim@example.com", PASSWORD); // even the right password waits
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await readJson(blocked)).error.code).toBe("rate_limited");
    // Another account is unaffected.
    await localUser("bystander@example.com");
    expect((await login("bystander@example.com", PASSWORD)).status).toBe(200);
  });

  test("a successful login resets the email's failure count", async () => {
    t = await testApp();
    await localUser("tired@example.com");
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 8; i++) expect((await login("tired@example.com", "nope nope nope")).status).toBe(401);
      expect((await login("tired@example.com", PASSWORD)).status).toBe(200);
    }
  });

  test("failed attempts per client address are rate limited too", async () => {
    t = await testApp();
    await localUser("someone@example.com");
    for (let i = 0; i < 30; i++) expect((await login(`unknown${i}@example.com`, "wrong password here")).status).toBe(401);
    const blocked = await login("someone@example.com", PASSWORD);
    expect(blocked.status).toBe(429);
  });

  test("signing in again ends the browser's previous session", async () => {
    t = await testApp();
    const user = await localUser("twice@example.com");
    const first = setCookieValue(await login("twice@example.com", PASSWORD), "fm_session")!;
    const second = await t.request("/api/auth/login", {
      method: "POST",
      headers: { ...ORIGIN, Cookie: `fm_session=${first}` },
      body: JSON.stringify({ email: "twice@example.com", password: PASSWORD }),
    });
    expect(second.status).toBe(200);
    expect((await t.request("/api/me", { headers: { Cookie: `fm_session=${first}` } })).status).toBe(401);
    const rows = t.ctx.db.query("SELECT count(*) AS n FROM sessions WHERE user_id = ?").get(user.id);
    expect(rows).toEqual({ n: 1 });
  });
});

describe("behind https", () => {
  test("the session cookie is Secure when BASE_URL is https, and the Origin must match it", async () => {
    t = await testApp({ BASE_URL: "https://files.example.com" });
    await localUser("secure@example.com");
    const body = JSON.stringify({ email: "secure@example.com", password: PASSWORD });
    expect((await t.request("/api/auth/login", { method: "POST", body, headers: ORIGIN })).status).toBe(403); // the http test origin
    const res = await t.request("/api/auth/login", { method: "POST", body, headers: { Origin: "https://files.example.com" } });
    expect(res.status).toBe(200);
    const cookie = setCookieLine(res, "fm_session")!;
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
  });
});

describe("logout and sessions", () => {
  test("logout deletes the session and clears the cookie; it is fine without a session", async () => {
    t = await testApp();
    const user = t.user();
    const headers = user.sessionHeaders();
    const res = await t.request("/api/auth/logout", { method: "POST", headers });
    expect(res.status).toBe(204);
    expect(setCookieLine(res, "fm_session")).toMatch(/fm_session=;|Max-Age=0/);
    expect((await t.request("/api/me", { headers: { Cookie: headers.Cookie! } })).status).toBe(401);
    expect((await post(t, "/api/auth/logout")).status).toBe(204);
  });

  test("a disabled user's session stops working", async () => {
    t = await testApp();
    const user = t.user();
    const headers = user.sessionHeaders();
    expect((await t.request("/api/me", { headers })).status).toBe(200);
    t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(user.user.id);
    expect((await t.request("/api/me", { headers })).status).toBe(401);
  });

  test("an expired session is rejected and sliding expiry renews an active one", async () => {
    t = await testApp();
    const user = t.user();
    const { token } = createSession(t.ctx.db, user.user.id);
    const id = sha256Hex(token);
    const cookie = { Cookie: `fm_session=${token}` };
    // Seen long ago: the next request refreshes expiry and re-sends the cookie with the new lifetime.
    const longAgo = new Date(Date.now() - 3600_000).toISOString();
    t.ctx.db.query("UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?").run(longAgo, new Date(Date.now() + 3600_000).toISOString(), id);
    const renewed = await t.request("/api/me", { headers: cookie });
    expect(renewed.status).toBe(200);
    expect(setCookieLine(renewed, "fm_session")).toContain("Expires=");
    const row = t.ctx.db.query("SELECT expires_at FROM sessions WHERE id = ?").get(id) as { expires_at: string };
    expect(Date.parse(row.expires_at)).toBeGreaterThan(Date.now() + 29 * 86400_000);
    // Expired.
    t.ctx.db.query("UPDATE sessions SET expires_at = ? WHERE id = ?").run(longAgo, id);
    expect((await t.request("/api/me", { headers: cookie })).status).toBe(401);
  });

  test("a user keeps at most 50 sessions", async () => {
    t = await testApp();
    const user = t.user();
    for (let i = 0; i < 55; i++) createSession(t.ctx.db, user.user.id);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM sessions WHERE user_id = ?").get(user.user.id)).toEqual({ n: 50 });
  });
});

describe("CSRF: the Origin rule", () => {
  test("cookie-authenticated mutations need the app's own Origin", async () => {
    t = await testApp();
    const user = t.user();
    const cookie = user.sessionHeaders().Cookie!;
    const patch = (headers: Record<string, string>) => t.request("/api/me", { method: "PATCH", headers: { Cookie: cookie, ...headers }, body: JSON.stringify({ name: "Renamed" }) });
    expect((await patch({})).status).toBe(403); // no Origin
    expect((await patch({ Origin: "https://evil.example" })).status).toBe(403);
    expect((await patch({ Origin: "null" })).status).toBe(403);
    expect((await patch({ Origin: TEST_BASE_URL + ".evil.example" })).status).toBe(403);
    expect((await patch({ Origin: TEST_BASE_URL })).status).toBe(200);
    // Reading needs no Origin.
    expect((await t.request("/api/me", { headers: { Cookie: cookie } })).status).toBe(200);
  });

  test("anonymous mutations (login) need it as well", async () => {
    t = await testApp();
    await localUser("csrf@example.com");
    const body = JSON.stringify({ email: "csrf@example.com", password: PASSWORD });
    expect((await t.request("/api/auth/login", { method: "POST", body })).status).toBe(403);
    expect((await t.request("/api/auth/login", { method: "POST", body, headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect((await t.request("/api/auth/login", { method: "POST", body, headers: ORIGIN })).status).toBe(200);
  });

  test("token requests need no Origin but a foreign one is refused", async () => {
    t = await testApp();
    const user = t.user();
    const patch = (headers: Record<string, string> = {}) => user.request("/api/me", { method: "PATCH", headers, body: JSON.stringify({ name: "Via token" }) });
    expect((await patch()).status).toBe(200);
    expect((await patch({ Origin: TEST_BASE_URL })).status).toBe(200);
    expect((await patch({ Origin: "https://evil.example" })).status).toBe(403);
  });

  test("the device-flow endpoints for the CLI work without an Origin", async () => {
    t = await testApp();
    t.user();
    const res = await t.request("/api/auth/device/code", { method: "POST", body: JSON.stringify({ name: "cli" }), headers: { "Content-Type": "application/json" } });
    expect(res.status).toBe(200);
  });
});

describe("bearer tokens", () => {
  test("an invalid Authorization header is 401, never anonymous", async () => {
    t = await testApp();
    for (const header of ["Bearer nope", "Bearer fmp_" + "a".repeat(43), "Basic abc", "Bearer"]) {
      const res = await t.request("/api/config", { headers: { Authorization: header } });
      expect(res.status).toBe(401);
    }
  });

  test("a token stops working when revoked, expired or its user is disabled", async () => {
    t = await testApp();
    const user = t.user();
    const mk = (expiresAt: string | null) => createApiToken(t.ctx.db, { userId: user.user.id, name: "t", scopes: ["read"], source: "manual", expiresAt });
    const live = mk(null);
    const expired = mk(new Date(Date.now() - 1000).toISOString());
    const revoked = mk(null);
    t.ctx.db.query("UPDATE api_tokens SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), revoked.row.id);
    const call = (token: string) => t.request("/api/me", { headers: { Authorization: `Bearer ${token}` } });
    expect((await call(live.token)).status).toBe(200);
    expect((await call(expired.token)).status).toBe(401);
    expect((await call(revoked.token)).status).toBe(401);
    t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(user.user.id);
    expect((await call(live.token)).status).toBe(401);
  });
});

describe("providers", () => {
  test("lists local sign-in and no OIDC until it is configured", async () => {
    t = await testApp();
    expect(await readJson(await t.request("/api/auth/providers"))).toEqual({ local: true, oidc: null });
  });
});

describe("a password the administrator chose must be changed", () => {
  test("a session with mustChangePassword can only change the password", async () => {
    t = await testApp();
    const user = await localUser("temp@example.com");
    t.ctx.db.query("UPDATE users SET must_change_password = 1 WHERE id = ?").run(user.id);
    const res = await login("temp@example.com", PASSWORD);
    expect(res.status).toBe(200);
    const session = { Cookie: `fm_session=${setCookieValue(res, "fm_session")!}`, ...ORIGIN };
    const me = await readJson(await t.request("/api/me", { headers: session }));
    expect(me.user.mustChangePassword).toBe(true);
    for (const path of ["/api/groups", "/api/users", "/api/me/tokens", "/api/spaces"]) {
      const blocked = await t.request(path, { headers: session });
      expect(blocked.status).toBe(403);
      expect((await readJson(blocked)).error.details).toEqual({ reason: "password_change_required" });
    }
    expect((await t.request("/api/config")).status).toBe(200);
    // The current password is not asked for: they just signed in with the temporary one.
    const change = await t.request("/api/me/password", { method: "POST", headers: session, body: JSON.stringify({ newPassword: "a brand new passphrase" }) });
    expect(change.status).toBe(204);
    expect((await t.request("/api/groups", { headers: session })).status).toBe(200);
    expect((await login("temp@example.com", "a brand new passphrase")).status).toBe(200);
  });

  test("API tokens are not affected", async () => {
    t = await testApp();
    const user = t.user();
    t.ctx.db.query("UPDATE users SET must_change_password = 1 WHERE id = ?").run(user.user.id);
    expect((await user.request("/api/groups")).status).toBe(200);
    const asBrowser = await asSession(t, user, "/api/groups");
    expect(asBrowser.status).toBe(403);
  });
});
