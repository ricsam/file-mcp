/**
 * Test helpers: an isolated context (temporary DATA_DIR, migrated SQLite, blob store) and an app, plus helpers to
 * create users, groups and tokens directly. Use from any module's *.test.ts:
 *
 *   const t = await testApp();
 *   const alice = t.user({ name: "Alice" });            // { user, token, headers, request }
 *   const res = await alice.request("/api/spaces");      // Bearer-authenticated, read+write+admin scopes
 *   await t.cleanup();
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GroupRole, SystemRole, TokenScope } from "../shared/types";
import { createApp, createContext } from "./app";
import { createApiToken, createSession } from "./auth/core";
import { loadConfig } from "./config";
import { createGroup, type GroupRow } from "./groups-core";
import type { App, AppContext } from "./http";
import { now } from "./db";
import { createUser, type UserRow } from "./users-core";

export const TEST_BASE_URL = "http://127.0.0.1:3999";

export interface TestUser {
  user: UserRow;
  token: string;
  headers: Record<string, string>;
  /** app.request with this user's bearer token (JSON content type when a string body is given). */
  request(path: string, init?: RequestInit): Promise<Response>;
  /** Like request, but parses JSON and throws with the error body on non-2xx. */
  json<T = any>(path: string, init?: RequestInit): Promise<T>;
  /** A browser-style session cookie header for this user (cookie + same-origin Origin for mutations). */
  sessionHeaders(): Record<string, string>;
}

export interface TestApp {
  ctx: AppContext;
  app: App;
  dataDir: string;
  /** Anonymous request. */
  request(path: string, init?: RequestInit): Promise<Response>;
  user(options?: { name?: string; email?: string; role?: SystemRole; scopes?: TokenScope[] }): TestUser;
  group(options: { name: string; slug?: string; admin?: TestUser | null; members?: [TestUser, GroupRole][] }): GroupRow;
  addMember(group: GroupRow, member: TestUser, role: GroupRole): void;
  cleanup(): Promise<void>;
}

let counter = 0;

export async function testApp(env: Record<string, string> = {}): Promise<TestApp> {
  const dataDir = await mkdtemp(join(tmpdir(), "file-mcp-test-"));
  const config = loadConfig({
    NODE_ENV: "test",
    DATA_DIR: dataDir,
    BASE_URL: TEST_BASE_URL,
    SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    ...env,
  });
  const ctx = await createContext(config);
  const app = createApp(ctx);

  const request = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (typeof init.body === "string" && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    return Promise.resolve(app.request(path, { ...init, headers }, { remoteAddress: "127.0.0.1" }));
  };

  const t: TestApp = {
    ctx,
    app,
    dataDir,
    request,
    user(options = {}) {
      const n = ++counter;
      const user = createUser(ctx.db, {
        name: options.name ?? `User ${n}`,
        email: options.email ?? `user${n}@example.com`,
        role: options.role ?? "user",
      });
      const { token } = createApiToken(ctx.db, {
        userId: user.id,
        name: "test",
        scopes: options.scopes ?? ["read", "write", "admin"],
        source: "manual",
        expiresAt: null,
      });
      const headers = { Authorization: `Bearer ${token}` };
      const userRequest = (path: string, init: RequestInit = {}) => {
        const merged = new Headers(init.headers);
        for (const [k, v] of Object.entries(headers)) merged.set(k, v);
        return request(path, { ...init, headers: merged });
      };
      return {
        user,
        token,
        headers,
        request: userRequest,
        async json(path, init) {
          const res = await userRequest(path, init);
          const text = await res.text();
          const body = text ? JSON.parse(text) : null;
          if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${path} -> ${res.status}: ${text}`);
          return body;
        },
        sessionHeaders() {
          const { token: session } = createSession(ctx.db, user.id);
          return { Cookie: `fm_session=${session}`, Origin: TEST_BASE_URL };
        },
      };
    },
    group({ name, slug, admin = null, members = [] }) {
      const group = createGroup(ctx.db, { name, slug, createdBy: admin?.user.id ?? null, adminUserId: admin?.user.id ?? null });
      for (const [member, role] of members) t.addMember(group, member, role);
      return group;
    },
    addMember(group, member, role) {
      ctx.db
        .query("INSERT INTO group_members (group_id, user_id, role, added_at) VALUES (?, ?, ?, ?) ON CONFLICT(group_id, user_id) DO UPDATE SET role = excluded.role")
        .run(group.id, member.user.id, role, now());
    },
    async cleanup() {
      ctx.db.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
  return t;
}
