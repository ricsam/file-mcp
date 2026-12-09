import { afterEach, describe, expect, test } from "bun:test";
import { TEST_BASE_URL, testApp, type TestApp } from "../test-utils";
import { auditActions, post, readJson, setCookieLine, setCookieValue } from "./testing";

let t: TestApp;
afterEach(async () => {
  await t?.cleanup();
});

const first = { name: "Ada Admin", email: "Ada@Example.com", password: "correct horse battery" };

describe("setup", () => {
  test("GET /api/setup and /api/config report the first-run state", async () => {
    t = await testApp();
    expect(await readJson(await t.request("/api/setup"))).toEqual({ needsSetup: true, claimTokenRequired: false });
    const config = await readJson(await t.request("/api/config"));
    expect(config).toMatchObject({
      productName: "file-mcp",
      needsSetup: true,
      oidc: null,
      allowPublicSharing: true,
      publicListing: true,
      groupCreation: "admins",
      maxUploadBytes: 10 * 1024 ** 3,
      uploadChunkBytes: t.ctx.config.uploadChunkBytes,
      maxSimpleUploadBytes: t.ctx.config.maxSimpleUploadBytes,
      version: t.ctx.config.version,
    });
    // The config is public: no credentials needed, and nothing secret in it.
    expect(JSON.stringify(config)).not.toMatch(/secret|token|password/i);
  });

  test("the first account becomes an administrator, is signed in and gets a personal space", async () => {
    t = await testApp();
    const res = await post(t, "/api/setup", first);
    expect(res.status).toBe(201);
    const me = await readJson(res);
    expect(me.user).toMatchObject({ name: "Ada Admin", email: "ada@example.com", role: "admin", status: "active", hasPassword: true, mustChangePassword: false });
    expect(me.user.personalSpaceId).toBeString();
    expect(me.auth).toEqual({ method: "session", scopes: ["read", "write", "admin"], tokenId: null });
    expect(me.groups).toEqual([]);

    const cookie = setCookieLine(res, "fm_session")!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).not.toContain("Secure"); // the test BASE_URL is http
    const session = setCookieValue(res, "fm_session")!;
    const mine = await t.request("/api/me", { headers: { Cookie: `fm_session=${session}` } });
    expect(mine.status).toBe(200);

    expect(await readJson(await t.request("/api/setup"))).toEqual({ needsSetup: false, claimTokenRequired: false });
    expect(auditActions(t)).toEqual(["setup.complete"]);
    // The password is stored as an Argon2id hash, never in the clear.
    const row = t.ctx.db.query("SELECT password_hash FROM users").get() as { password_hash: string };
    expect(row.password_hash).toStartWith("$argon2id$");
    expect(row.password_hash).not.toContain(first.password);
  });

  test("setup works once: afterwards it is a conflict", async () => {
    t = await testApp();
    expect((await post(t, "/api/setup", first)).status).toBe(201);
    const again = await post(t, "/api/setup", { ...first, email: "other@example.com" });
    expect(again.status).toBe(409);
    expect((await readJson(again)).error.code).toBe("conflict");
  });

  test("two concurrent setups create exactly one administrator", async () => {
    t = await testApp();
    const attempts = await Promise.all(
      [1, 2, 3].map((n) => post(t, "/api/setup", { name: `Admin ${n}`, email: `admin${n}@example.com`, password: "correct horse battery" })),
    );
    expect(attempts.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    const users = t.ctx.db.query("SELECT role FROM users").all() as { role: string }[];
    expect(users).toEqual([{ role: "admin" }]);
  });

  test("validates the input", async () => {
    t = await testApp();
    const bad = async (body: unknown) => {
      const res = await post(t, "/api/setup", body);
      expect(res.status).toBe(400);
      expect((await readJson(res)).error.code).toBe("invalid_request");
    };
    await bad({ ...first, password: "short" }); // at least 10 characters
    await bad({ ...first, password: "123456789" });
    await bad({ ...first, email: "not-an-email" });
    await bad({ ...first, name: "   " });
    await bad({ email: first.email, password: first.password });
    await bad({ ...first, unexpected: true });
    const garbage = await t.request("/api/setup", { method: "POST", headers: { Origin: TEST_BASE_URL }, body: "not json" });
    expect(garbage.status).toBe(400);
    // A password of exactly ten characters is fine.
    expect((await post(t, "/api/setup", { ...first, password: "1234567890" })).status).toBe(201);
  });

  test("an oversized body is refused before it is parsed", async () => {
    t = await testApp();
    const res = await post(t, "/api/setup", { ...first, name: "x".repeat(200_000) });
    expect(res.status).toBe(413);
  });

  test("setup is a browser request: it needs a same-origin Origin header", async () => {
    t = await testApp();
    const body = JSON.stringify(first);
    expect((await t.request("/api/setup", { method: "POST", body })).status).toBe(403);
    expect((await t.request("/api/setup", { method: "POST", body, headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM users").get()).toEqual({ n: 0 });
  });
});

describe("setup with a claim token", () => {
  const token = "claim-me-0123456789";

  test("requires the token when SETUP_TOKEN is set", async () => {
    t = await testApp({ SETUP_TOKEN: token });
    expect(await readJson(await t.request("/api/setup"))).toEqual({ needsSetup: true, claimTokenRequired: true });

    for (const body of [first, { ...first, claimToken: "wrong" }, { ...first, claimToken: token + "x" }, { ...first, claimToken: token.slice(1) }]) {
      const res = await post(t, "/api/setup", body);
      expect(res.status).toBe(403);
      expect((await readJson(res)).error.code).toBe("forbidden");
    }
    expect(t.ctx.db.query("SELECT count(*) AS n FROM users").get()).toEqual({ n: 0 });

    const ok = await post(t, "/api/setup", { ...first, claimToken: token });
    expect(ok.status).toBe(201);
    expect((await readJson(ok)).user.role).toBe("admin");
    expect(await readJson(await t.request("/api/setup"))).toEqual({ needsSetup: false, claimTokenRequired: false });
  });

  test("guessing the token is rate limited", async () => {
    t = await testApp({ SETUP_TOKEN: token });
    for (let i = 0; i < 10; i++) expect((await post(t, "/api/setup", { ...first, claimToken: `guess-${i}` })).status).toBe(403);
    const blocked = await post(t, "/api/setup", { ...first, claimToken: token });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await readJson(blocked)).error.code).toBe("rate_limited");
  });
});
