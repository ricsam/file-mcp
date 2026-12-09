import { afterEach, describe, expect, test } from "bun:test";
import { TEST_BASE_URL, testApp, type TestApp, type TestUser } from "../test-utils";
import { ORIGIN, asSession, asToken, auditActions, readJson } from "./testing";
import { normalizeUserCode } from "./device";

let t: TestApp;
afterEach(async () => {
  await t?.cleanup();
});

// The CLI calls these two endpoints without cookies or an Origin header.
const start = (name = "file-mcp CLI on laptop", scopes?: string[]) => t.request("/api/auth/device/code", { method: "POST", body: JSON.stringify({ name, scopes }) });
const poll = (deviceCode: string) => t.request("/api/auth/device/token", { method: "POST", body: JSON.stringify({ deviceCode }) });
/** Pretend the client waited its interval since the last poll. */
const waited = () => t.ctx.db.query("UPDATE device_codes SET last_polled_at = NULL").run();
const info = (user: TestUser, userCode: string) => asSession(t, user, `/api/auth/device/${userCode}`);
const decide = (user: TestUser, userCode: string, approve: boolean) => asSession(t, user, `/api/auth/device/${userCode}`, { approve });

async function begin(name?: string, scopes?: string[]) {
  const res = await start(name, scopes);
  expect(res.status).toBe(200);
  return (await readJson(res)) as { deviceCode: string; userCode: string; verificationUri: string; verificationUriComplete: string; expiresIn: number; interval: number };
}

describe("device flow", () => {
  test("end to end: request, wait, approve in the browser, receive a CLI token once", async () => {
    t = await testApp();
    const user = t.user({ name: "Dana" });
    const code = await begin();
    expect(code.deviceCode).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(code.userCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(code.verificationUri).toBe(`${TEST_BASE_URL}/device`);
    expect(code.verificationUriComplete).toBe(`${TEST_BASE_URL}/device?code=${code.userCode}`);
    expect(code.expiresIn).toBe(600);
    expect(code.interval).toBe(5);

    const pending = await poll(code.deviceCode);
    expect(pending.status).toBe(400);
    expect((await readJson(pending)).error.code).toBe("authorization_pending");
    // Polling again right away is too fast.
    const fast = await poll(code.deviceCode);
    expect(fast.status).toBe(400);
    expect((await readJson(fast)).error.code).toBe("slow_down");

    // The approval page shows what is being asked for.
    const shown = await readJson(await info(user, code.userCode));
    expect(shown).toMatchObject({ userCode: code.userCode, name: "file-mcp CLI on laptop", scopes: ["read", "write"], status: "pending" });
    expect(Date.parse(shown.expiresAt) - Date.now()).toBeGreaterThan(9 * 60_000);

    const decided = await readJson(await decide(user, code.userCode, true));
    expect(decided.status).toBe("approved");

    waited();
    const done = await poll(code.deviceCode);
    expect(done.status).toBe(200);
    const issued = await readJson(done);
    expect(issued.tokenType).toBe("Bearer");
    expect(issued.accessToken).toMatch(/^fmp_[A-Za-z0-9_-]{43}$/);
    expect(issued.apiToken).toMatchObject({ name: "file-mcp CLI on laptop", source: "cli", scopes: ["read", "write"], clientName: null });
    expect(Date.parse(issued.apiToken.expiresAt) - Date.now()).toBeGreaterThan(89 * 86400_000);
    expect(Date.parse(issued.apiToken.expiresAt) - Date.now()).toBeLessThanOrEqual(90 * 86400_000);
    expect(issued.user).toMatchObject({ id: user.user.id, name: "Dana" });

    // The token works, and says what it is.
    const me = await readJson(await t.request("/api/me", { headers: { Authorization: `Bearer ${issued.accessToken}` } }));
    expect(me.auth).toEqual({ method: "token", scopes: ["read", "write"], tokenId: issued.apiToken.id });

    // Single use: replays never return a token.
    waited();
    const replay = await poll(code.deviceCode);
    expect(replay.status).toBe(400);
    expect((await readJson(replay)).error.code).toBe("expired_token");
    expect(t.ctx.db.query("SELECT count(*) AS n FROM api_tokens WHERE source = 'cli'").get()).toEqual({ n: 1 });
    expect(await readJson(await info(user, code.userCode))).toMatchObject({ status: "consumed" });

    expect(auditActions(t)).toEqual(expect.arrayContaining(["device.approve", "token.create"]));
    // The device code and the token are never written to the audit log.
    expect(JSON.stringify(t.ctx.db.query("SELECT * FROM audit_log").all())).not.toContain(code.deviceCode);
    expect(JSON.stringify(t.ctx.db.query("SELECT * FROM audit_log").all())).not.toContain(issued.accessToken);
  });

  test("concurrent polls after approval mint exactly one token", async () => {
    t = await testApp();
    const user = t.user();
    const code = await begin();
    await decide(user, code.userCode, true);
    const results = await Promise.all([1, 2, 3, 4].map(() => poll(code.deviceCode)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400, 400]);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM api_tokens WHERE source = 'cli'").get()).toEqual({ n: 1 });
  });

  test("a denied request answers access_denied", async () => {
    t = await testApp();
    const user = t.user();
    const code = await begin();
    expect(await readJson(await decide(user, code.userCode, false))).toMatchObject({ status: "denied" });
    waited();
    const res = await poll(code.deviceCode);
    expect(res.status).toBe(400);
    expect((await readJson(res)).error.code).toBe("access_denied");
    expect(t.ctx.db.query("SELECT count(*) AS n FROM api_tokens WHERE source = 'cli'").get()).toEqual({ n: 0 });
    expect(auditActions(t)).toContain("device.deny");
  });

  test("unknown, malformed and expired codes", async () => {
    t = await testApp();
    const user = t.user();
    const unknown = await poll("A".repeat(43));
    expect(unknown.status).toBe(400);
    expect((await readJson(unknown)).error.code).toBe("expired_token");
    expect((await poll("short")).status).toBe(400); // malformed: invalid_request
    expect((await t.request("/api/auth/device/token", { method: "POST", body: "{}" })).status).toBe(400);

    const code = await begin();
    t.ctx.db.query("UPDATE device_codes SET expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
    const expired = await poll(code.deviceCode);
    expect((await readJson(expired)).error.code).toBe("expired_token");
    expect(await readJson(await info(user, code.userCode))).toMatchObject({ status: "expired" });
    expect((await decide(user, code.userCode, true)).status).toBe(409);
  });

  test("an approved request that expired before it was collected gives no token", async () => {
    t = await testApp();
    const user = t.user();
    const code = await begin();
    await decide(user, code.userCode, true);
    t.ctx.db.query("UPDATE device_codes SET expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
    expect((await readJson(await poll(code.deviceCode))).error.code).toBe("expired_token");
  });

  test("approving grants only the scopes the approver may hold", async () => {
    t = await testApp();
    const user = t.user();
    const admin = t.user({ role: "admin" });

    const asked = await begin("admin tool", ["read", "write", "admin"]);
    // The approval page shows what this user would actually grant.
    expect((await readJson(await info(user, asked.userCode))).scopes).toEqual(["read", "write"]);
    expect((await readJson(await info(admin, asked.userCode))).scopes).toEqual(["read", "write", "admin"]);
    await decide(user, asked.userCode, true);
    waited();
    expect((await readJson(await poll(asked.deviceCode))).apiToken.scopes).toEqual(["read", "write"]);

    const again = await begin("admin tool", ["write", "admin"]);
    await decide(admin, again.userCode, true);
    waited();
    const issued = await readJson(await poll(again.deviceCode));
    expect(issued.apiToken.scopes).toEqual(["read", "write", "admin"]);
    expect(issued.user.id).toBe(admin.user.id);
  });

  test("read-only requests stay read-only", async () => {
    t = await testApp();
    const user = t.user();
    const code = await begin("reader", ["read"]);
    await decide(user, code.userCode, true);
    waited();
    expect((await readJson(await poll(code.deviceCode))).apiToken.scopes).toEqual(["read"]);
  });

  test("a request is decided once", async () => {
    t = await testApp();
    const user = t.user();
    const other = t.user();
    const code = await begin();
    expect((await decide(user, code.userCode, true)).status).toBe(200);
    const second = await decide(other, code.userCode, false);
    expect(second.status).toBe(409);
    expect((await readJson(await info(other, code.userCode))).status).toBe("approved");
  });

  test("the approval page needs a browser session", async () => {
    t = await testApp();
    const user = t.user();
    const code = await begin();
    expect((await t.request(`/api/auth/device/${code.userCode}`)).status).toBe(401);
    // A token cannot approve requests (that would let a leaked token mint more tokens).
    expect((await asToken(user, `/api/auth/device/${code.userCode}`)).status).toBe(403);
    expect((await asToken(user, `/api/auth/device/${code.userCode}`, { approve: true })).status).toBe(403);
    // Cookie-authenticated approvals need the Origin header.
    const noOrigin = await t.request(`/api/auth/device/${code.userCode}`, { method: "POST", headers: { Cookie: user.sessionHeaders().Cookie! }, body: JSON.stringify({ approve: true }) });
    expect(noOrigin.status).toBe(403);
    expect((await readJson(await info(user, code.userCode))).status).toBe("pending");
    expect((await asSession(t, user, `/api/auth/device/${code.userCode}`, { approve: "yes" })).status).toBe(400);
  });

  test("user codes may be typed loosely; unknown ones are 404", async () => {
    t = await testApp();
    const user = t.user();
    const code = await begin();
    const loose = code.userCode.toLowerCase().replace("-", " ");
    expect((await info(user, encodeURIComponent(loose))).status).toBe(200);
    expect((await info(user, code.userCode.replace("-", ""))).status).toBe(200);
    expect((await info(user, "ZZZZ-ZZZZ")).status).toBe(404);
    expect((await info(user, "not-a-code")).status).toBe(404);
    expect(normalizeUserCode("abcd efgh")).toBe("ABCD-EFGH");
    expect(normalizeUserCode("ABCD-EFG0")).toBeNull(); // 0 is not in the alphabet
    expect(normalizeUserCode("ABCD-EFG")).toBeNull();
  });

  test("looking up unknown codes is rate limited per user", async () => {
    t = await testApp();
    const user = t.user();
    for (let i = 0; i < 10; i++) expect((await info(user, "ZZZZ-ZZZ" + (i % 8 + 2))).status).toBe(404);
    expect((await info(user, "ZZZZ-ZZZZ")).status).toBe(429);
  });

  test("a user disabled before collecting gets nothing", async () => {
    t = await testApp();
    const user = t.user();
    const code = await begin();
    await decide(user, code.userCode, true);
    t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(user.user.id);
    waited();
    expect((await readJson(await poll(code.deviceCode))).error.code).toBe("access_denied");
    expect(t.ctx.db.query("SELECT count(*) AS n FROM api_tokens WHERE source = 'cli'").get()).toEqual({ n: 0 });
  });

  test("validates the request for a code", async () => {
    t = await testApp();
    for (const body of [{}, { name: "" }, { name: "cli", scopes: [] }, { name: "cli", scopes: ["root"] }, { name: "cli", extra: 1 }, { name: "x".repeat(101) }]) {
      const res = await t.request("/api/auth/device/code", { method: "POST", body: JSON.stringify(body) });
      expect(res.status).toBe(400);
    }
  });

  test("an anonymous endpoint with limits: codes per address, pending requests overall, polls per address", async () => {
    t = await testApp();
    for (let i = 0; i < 30; i++) expect((await start(`cli ${i}`)).status).toBe(200);
    const limited = await start("one too many");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBeString();

    // Polls: 120 per minute per address.
    await t.cleanup();
    t = await testApp();
    for (let i = 0; i < 120; i++) await poll("B".repeat(43));
    expect((await poll("B".repeat(43))).status).toBe(429);

    // The server never holds more than 10,000 pending requests.
    await t.cleanup();
    t = await testApp();
    const insert = t.ctx.db.query("INSERT INTO device_codes (id, device_code_hash, user_code, name, scopes, status, created_at, expires_at) VALUES (?, ?, ?, 'x', '[\"read\"]', 'pending', ?, ?)");
    const at = new Date().toISOString();
    const later = new Date(Date.now() + 600_000).toISOString();
    t.ctx.db.transaction(() => {
      for (let i = 0; i < 10_000; i++) insert.run(`id${i}`, `hash${i}`, `code${i}`, at, later);
    })();
    expect((await start()).status).toBe(429);
  });

  test("the origin check does not apply to the CLI's endpoints but ORIGIN does not hurt", async () => {
    t = await testApp();
    const res = await t.request("/api/auth/device/code", { method: "POST", headers: ORIGIN, body: JSON.stringify({ name: "cli" }) });
    expect(res.status).toBe(200);
  });
});
