import { afterEach, describe, expect, test } from "bun:test";
import { createUser } from "../users-core";
import { testApp, type TestApp } from "../test-utils";
import { recoverAdmin } from "./recover-admin";
import { auditActions, post, readJson } from "./testing";
import { hashPassword } from "./util";

let t: TestApp;
afterEach(async () => {
  await t?.cleanup();
});

describe("recovering an administrator", () => {
  test("resets an existing account: administrator, active, temporary password that must be changed, no sessions", async () => {
    t = await testApp();
    const lost = createUser(t.ctx.db, { email: "lost@example.com", name: "Lost", role: "user", status: "disabled", passwordHash: await hashPassword("forgotten forever") });
    const session = t.user({ email: "other@example.com" }).sessionHeaders(); // an unrelated session stays
    t.ctx.db.query("INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at) VALUES ('old', ?, ?, ?, ?)").run(lost.id, "2026-01-01", "2099-01-01", "2026-01-01");

    const result = await recoverAdmin(t.ctx, " Lost@Example.com ");
    expect(result.created).toBe(false);
    expect(result.user.id).toBe(lost.id);
    expect(result.password.length).toBeGreaterThanOrEqual(20);

    const login = await post(t, "/api/auth/login", { email: "lost@example.com", password: result.password });
    expect(login.status).toBe(200);
    expect((await readJson(login)).user).toMatchObject({ id: lost.id, role: "admin", status: "active", mustChangePassword: true });
    expect((await post(t, "/api/auth/login", { email: "lost@example.com", password: "forgotten forever" })).status).toBe(401);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM sessions WHERE id = 'old'").get()).toEqual({ n: 0 });
    expect((await t.request("/api/me", { headers: { Cookie: session.Cookie! } })).status).toBe(200);
    expect(auditActions(t)).toContain("user.recover");
    expect(JSON.stringify(t.ctx.db.query("SELECT details FROM audit_log").all())).not.toContain(result.password);
  });

  test("creates the account when there is none", async () => {
    t = await testApp();
    const result = await recoverAdmin(t.ctx, "brand-new@example.com", "Brand New");
    expect(result.created).toBe(true);
    const login = await readJson(await post(t, "/api/auth/login", { email: "brand-new@example.com", password: result.password }));
    expect(login.user).toMatchObject({ name: "Brand New", role: "admin", mustChangePassword: true });
    // Without a name, the part before the @ is used.
    expect((await recoverAdmin(t.ctx, "second@example.com")).user.name).toBe("second");
  });

  test("refuses things that are not email addresses", async () => {
    t = await testApp();
    await expect(recoverAdmin(t.ctx, "not-an-email")).rejects.toThrow("not an email");
    expect(t.ctx.db.query("SELECT count(*) AS n FROM users").get()).toEqual({ n: 0 });
  });
});
