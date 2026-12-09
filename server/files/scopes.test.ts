import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApiToken } from "../auth/core";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { errorOf, mkdir, personal, upload } from "./testing";

let t: TestApp;
let owner: TestUser, reader: TestUser, writer: TestUser;
let space: string, fileId: string, folderId: string, versionId: string;

beforeAll(async () => {
  t = await testApp();
  owner = t.user({ name: "Owner" });
  space = personal(t, owner);
  folderId = (await mkdir(owner, space, null, "Folder")).id;
  const first = await upload(owner, space, "f.txt", "content");
  fileId = first.node.id;
  versionId = first.version.id;
  // Tokens of the same user with limited scopes.
  const withScopes = (scopes: ("read" | "write" | "admin")[]): TestUser => {
    const { token } = createApiToken(t.ctx.db, { userId: owner.user.id, name: "scoped", scopes, source: "manual", expiresAt: null });
    const headers = { Authorization: `Bearer ${token}` };
    const request = (path: string, init: RequestInit = {}) => {
      const merged = new Headers(init.headers);
      for (const [k, v] of Object.entries(headers)) merged.set(k, v);
      if (typeof init.body === "string" && !merged.has("Content-Type")) merged.set("Content-Type", "application/json");
      return t.request(path, { ...init, headers: merged });
    };
    return { ...owner, token, headers, request } as TestUser;
  };
  reader = withScopes(["read"]);
  writer = withScopes(["write"]);
});
afterAll(() => t.cleanup());

const json = (body: unknown) => JSON.stringify(body);

describe("token scopes", () => {
  test("a read-only token can read everything but change nothing", async () => {
    const gets = [
      "/api/spaces",
      `/api/spaces/${space}`,
      `/api/spaces/${space}/children`,
      `/api/nodes/${fileId}`,
      `/api/nodes/${folderId}/children`,
      `/api/nodes/${fileId}/content`,
      `/api/nodes/${fileId}/text`,
      `/api/nodes/${folderId}/archive`,
      `/api/nodes/${fileId}/versions`,
      `/api/nodes/${fileId}/versions/${versionId}/content`,
      `/api/nodes/${fileId}/shares`,
      `/api/resolve?path=/me`,
      "/api/recent",
      "/api/shared",
      "/api/trash",
      "/api/search?q=content",
      "/api/public",
    ];
    for (const path of gets) {
      const res = await reader.request(path);
      expect([path, res.status]).toEqual([path, 200]);
      await res.arrayBuffer();
    }
    const writes: [string, string, unknown][] = [
      ["POST", "/api/folders", { spaceId: space, parentId: null, name: "x" }],
      ["POST", `/api/files?spaceId=${space}&name=y.txt`, "data"],
      ["PUT", `/api/nodes/${fileId}/content`, "data"],
      ["PATCH", `/api/nodes/${fileId}`, { name: "z.txt" }],
      ["POST", `/api/nodes/${fileId}/move`, { targetParentId: folderId }],
      ["POST", `/api/nodes/${fileId}/copy`, { targetParentId: folderId }],
      ["DELETE", `/api/nodes/${fileId}`, undefined],
      ["POST", "/api/uploads", { spaceId: space, parentId: null, name: "u", size: 1 }],
      ["POST", `/api/nodes/${fileId}/versions/${versionId}/restore`, undefined],
      ["PATCH", `/api/nodes/${fileId}/versions/${versionId}`, { message: "m" }],
      ["DELETE", `/api/nodes/${fileId}/versions/${versionId}`, undefined],
      ["POST", `/api/nodes/${fileId}/shares`, { principalType: "user", principalId: owner.user.id, role: "viewer" }],
      ["POST", `/api/trash/${fileId}/restore`, undefined],
      ["DELETE", `/api/trash/${fileId}`, undefined],
      ["POST", "/api/trash/empty", { spaceId: space }],
    ];
    for (const [method, path, body] of writes) {
      const res = await reader.request(path, { method, body: typeof body === "string" ? body : body === undefined ? undefined : json(body) });
      expect([`${method} ${path}`, res.status, (await errorOf(res)).message]).toEqual([`${method} ${path}`, 403, "This token lacks the write scope"]);
    }
    expect((await owner.json<{ node: { name: string } }>(`/api/nodes/${fileId}`)).node.name).toBe("f.txt"); // nothing changed
  });

  test("a write-only token cannot read: GET routes need the read scope", async () => {
    for (const path of ["/api/spaces", `/api/nodes/${fileId}`, `/api/nodes/${fileId}/content`, "/api/search?q=content", "/api/shared", "/api/recent", "/api/public", "/api/trash"]) {
      const res = await writer.request(path);
      expect([path, res.status, (await errorOf(res)).message]).toEqual([path, 403, "This token lacks the read scope"]);
    }
    const created = await writer.request("/api/folders", { method: "POST", body: json({ spaceId: space, parentId: null, name: "ByWriter" }) });
    expect(created.status).toBe(201);
    const session = await writer.request("/api/uploads", { method: "POST", body: json({ spaceId: space, parentId: null, name: "w.bin", size: 3 }) });
    expect(session.status).toBe(201);
    const id = ((await session.json()) as { id: string }).id;
    expect((await errorOf(await writer.request(`/api/uploads/${id}`))).status).toBe(403); // polling the session is a read
    expect((await writer.request(`/api/uploads/${id}`, { method: "DELETE" })).status).toBe(204);
  });

  test("anonymous visitors are refused on mutations and on routes that need a user", async () => {
    const origin = { Origin: "http://127.0.0.1:3999", "Content-Type": "application/json" };
    for (const [method, path] of [["POST", "/api/folders"], ["PATCH", `/api/nodes/${fileId}`], ["DELETE", `/api/nodes/${fileId}`], ["POST", "/api/uploads"], ["PUT", `/api/nodes/${fileId}/content`]] as const) {
      const res = await t.request(path, { method, headers: origin, body: method === "DELETE" ? undefined : "{}" });
      expect([`${method} ${path}`, res.status]).toEqual([`${method} ${path}`, 401]);
    }
    for (const path of ["/api/spaces", "/api/recent", "/api/shared", "/api/trash", `/api/nodes/${fileId}/shares`]) {
      const res = await t.request(path);
      expect([path, res.status]).toEqual([path, 401]);
    }
    // Private nodes do not exist for anonymous visitors.
    expect((await t.request(`/api/nodes/${fileId}/versions`)).status).toBe(404);
  });
});
