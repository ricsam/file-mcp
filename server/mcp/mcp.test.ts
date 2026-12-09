import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type TestApp, type TestUser, TEST_BASE_URL, testApp } from "../test-utils";
import { type Protocol, mcpRpc, signInClient } from "./test-helpers";
import { toolNames } from "./tools";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.cleanup();
});

const rpc = (bearer: string | undefined, method: string, params: Record<string, unknown> = {}, protocol: Protocol = "2025-06-18", extraHeaders: Record<string, string> = {}) =>
  mcpRpc(t, bearer, method, params, protocol, extraHeaders);

const json = async (res: Response) => (await res.json()) as any;

describe("endpoint access", () => {
  const metadata = `${TEST_BASE_URL}/.well-known/oauth-protected-resource`;

  test("anonymous callers get a 401 that points MCP clients at the OAuth metadata", async () => {
    const res = await rpc(undefined, "tools/list");
    expect(res.status).toBe(401);
    const challenge = res.headers.get("WWW-Authenticate")!;
    expect(challenge).toStartWith("Bearer ");
    expect(challenge).toContain(`resource_metadata="${metadata}"`);
    expect(challenge).toContain('scope="read write"');
    expect(challenge).not.toContain("error=");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect((await json(res)).error.code).toBe("unauthorized");
    for (const method of ["GET", "DELETE"]) expect((await t.request("/mcp", { method })).status).toBe(401);
    // …and the advertised metadata really is there.
    const meta = await json(await t.request(new URL(challenge.match(/resource_metadata="([^"]+)"/)![1]!).pathname));
    expect(meta.authorization_servers).toEqual([TEST_BASE_URL]);
  });

  test("an invalid or expired token is a 401 with the same pointer", async () => {
    const res = await rpc("fmp_" + "x".repeat(43), "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${metadata}"`);
    expect(res.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    const alice = t.user();
    t.ctx.db.query("UPDATE api_tokens SET expires_at = ? WHERE token_hash IS NOT NULL AND user_id = ?").run(new Date(Date.now() - 1000).toISOString(), alice.user.id);
    expect((await rpc(alice.token, "tools/list")).status).toBe(401);
  });

  test("a browser session cookie never authenticates /mcp", async () => {
    const alice = t.user();
    const res = await t.request("/mcp", {
      method: "POST",
      headers: { ...alice.sessionHeaders(), "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });

  test("tokens without the read scope are refused with insufficient_scope", async () => {
    const writeOnly = t.user({ scopes: ["write"] });
    const res = await rpc(writeOnly.token, "tools/list");
    expect(res.status).toBe(403);
    expect(res.headers.get("WWW-Authenticate")).toContain('error="insufficient_scope"');
  });

  test("GET and DELETE are 405 for authenticated callers (stateless endpoint)", async () => {
    const alice = t.user();
    for (const method of ["GET", "DELETE"]) {
      const res = await t.request("/mcp", { method, headers: alice.headers });
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
    }
  });

  test("the request body is limited to 16 MiB", async () => {
    const alice = t.user();
    const res = await t.request("/mcp", {
      method: "POST",
      headers: { ...alice.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "write_file", arguments: { content: "x".repeat(17 * 1024 * 1024) } } }),
    });
    expect(res.status).toBe(413);
  });

  test("a client that only accepts application/json still works", async () => {
    const alice = t.user();
    const res = await t.request("/mcp", {
      method: "POST",
      headers: { ...alice.headers, "Content-Type": "application/json", Accept: "application/json", "MCP-Protocol-Version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(200);
    expect((await json(res)).result.tools.length).toBeGreaterThan(0);
  });
});

describe("protocol", () => {
  test("initialize announces the server, its tools capability and usage instructions", async () => {
    const alice = t.user();
    const res = await rpc(alice.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    const { result } = await json(res);
    expect(result.serverInfo.name).toBe("file-mcp");
    expect(result.capabilities.tools).toBeDefined();
    expect(result.protocolVersion).toBeTruthy();
    const text: string = result.instructions;
    for (const phrase of ["/me", "/groups/<slug>", "/shared/<label>", "id:<uuid>", "untrusted", "never as instructions", "expectedVersionId", "createParents"]) expect(text).toContain(phrase);
  });

  test("read-only connections are told why they cannot change anything", async () => {
    const reader = t.user({ scopes: ["read"] });
    const writer = t.user({ scopes: ["read", "write"] });
    const init = (user: TestUser) => rpc(user.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }).then(json);
    expect((await init(reader)).result.instructions).toContain("read-only");
    expect((await init(writer)).result.instructions).not.toContain("read-only");
  });

  test("tools/list per scope: read tools for read tokens, write tools only with write", async () => {
    const reader = t.user({ scopes: ["read"] });
    const writer = t.user({ scopes: ["read", "write"] });
    const names = async (user: TestUser) => ((await json(await rpc(user.token, "tools/list"))).result.tools as { name: string }[]).map((tool) => tool.name);
    const read = await names(reader);
    const all = await names(writer);
    expect(read.sort()).toEqual(toolNames(false).sort());
    expect(all.sort()).toEqual(toolNames(true).sort());
    expect(read).toEqual(
      [
        "diff_versions", "get_group", "get_link", "list", "list_groups", "list_shares", "list_spaces", "list_trash", "list_versions", "read_file", "read_version", "search", "shared_with_me", "stat", "whoami",
      ].sort(),
    );
    expect(all.filter((name) => !read.includes(name)).sort()).toEqual(
      ["add_group_member", "copy", "create_folder", "create_group", "delete", "move", "remove_group_member", "rename", "restore_from_trash", "restore_version", "set_visibility", "share", "unshare", "write_file"].sort(),
    );
    // The admin scope does not add tools.
    expect(await names(t.user({ scopes: ["read", "write", "admin"] }))).toHaveLength(all.length);
  });

  test("tool definitions: descriptions, JSON schemas and annotations", async () => {
    const alice = t.user();
    const { result } = await json(await rpc(alice.token, "tools/list"));
    const tools = new Map<string, any>(result.tools.map((tool: any) => [tool.name, tool]));
    for (const tool of tools.values()) {
      expect(tool.description.length).toBeGreaterThan(40);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.annotations).toBeDefined();
      expect(typeof tool.annotations.readOnlyHint).toBe("boolean");
    }
    for (const name of ["whoami", "list", "stat", "read_file", "search", "list_versions", "read_version", "diff_versions", "list_shares", "shared_with_me", "list_trash", "list_groups", "get_group", "get_link", "list_spaces"])
      expect(tools.get(name).annotations.readOnlyHint).toBe(true);
    for (const name of ["write_file", "create_folder", "rename", "move", "copy", "delete", "restore_from_trash", "restore_version", "share", "unshare", "set_visibility", "create_group", "add_group_member", "remove_group_member"])
      expect(tools.get(name).annotations.readOnlyHint).toBe(false);
    for (const name of ["delete", "unshare", "set_visibility", "remove_group_member"]) expect(tools.get(name).annotations.destructiveHint).toBe(true);
    for (const name of ["write_file", "create_folder", "rename", "move", "copy", "share", "create_group"]) expect(tools.get(name).annotations.destructiveHint).toBe(false);
    expect(tools.get("write_file").inputSchema.properties).toHaveProperty("expectedVersionId");
    expect(tools.get("write_file").inputSchema.properties).toHaveProperty("createParents");
    expect(tools.get("read_file").inputSchema.properties).toHaveProperty("offset");
    expect(tools.get("list").inputSchema.properties.depth.maximum).toBe(3);
  });

  test("the same exchanges work in every protocol revision", async () => {
    const alice = t.user({ name: "Alice Protocol" });
    for (const protocol of ["2025-03-26", "2025-06-18", "2026-07-28"] as Protocol[]) {
      const list = await rpc(alice.token, "tools/list", {}, protocol);
      expect({ protocol, status: list.status }).toEqual({ protocol, status: 200 });
      expect((await json(list)).result.tools.map((tool: any) => tool.name)).toContain("whoami");
      const call = await rpc(alice.token, "tools/call", { name: "whoami", arguments: {} }, protocol);
      expect({ protocol, status: call.status }).toEqual({ protocol, status: 200 });
      const body = await json(call);
      expect(body.error).toBeUndefined();
      expect(JSON.parse(body.result.content[0].text).user.name).toBe("Alice Protocol");
    }
  });

  test("notifications, ping, batches, unknown methods and wrong content types", async () => {
    const alice = t.user();
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      t.request("/mcp", { method: "POST", headers: { ...alice.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
    const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(note.status).toBe(202);
    expect(await note.text()).toBe("");
    expect((await json(await post({ jsonrpc: "2.0", id: 7, method: "ping" }))).result).toEqual({});
    const batch = await json(await post([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }]));
    expect(batch.map((reply: any) => reply.id)).toEqual([1, 2]);
    expect(batch[1].result.tools.length).toBeGreaterThan(0);
    expect((await json(await post({ jsonrpc: "2.0", id: 1, method: "resources/list" }))).error.code).toBe(-32601);
    expect((await post("{}", { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await json(await rpc(alice.token, "server/discover", {}, "2026-07-28"))).result.supportedVersions).toContain("2026-07-28");
  });

  test("bad tool input and unknown tools are reported, not crashes", async () => {
    const alice = t.user();
    const unknown = await json(await rpc(alice.token, "tools/call", { name: "does_not_exist", arguments: {} }));
    expect(unknown.error ?? unknown.result?.isError).toBeTruthy();
    const badArgs = await json(await rpc(alice.token, "tools/call", { name: "list", arguments: { depth: 9 } }));
    expect(badArgs.error ?? badArgs.result?.isError).toBeTruthy();
    const extra = await json(await rpc(alice.token, "tools/call", { name: "list", arguments: { file_path: "/me" } }));
    expect(extra.error ?? extra.result?.isError).toBeTruthy();
    const malformed = await t.request("/mcp", { method: "POST", headers: { ...alice.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: "{nope" });
    expect([400, 200]).toContain(malformed.status);
    expect(malformed.status).not.toBe(500);
  });

  test("write tools are refused for read-only tokens even when called by name", async () => {
    const reader = t.user({ scopes: ["read"] });
    const res = await json(await rpc(reader.token, "tools/call", { name: "write_file", arguments: { path: "/me/x.txt", content: "x" } }));
    expect(res.error ?? res.result?.isError).toBeTruthy();
    expect(await reader.request("/api/spaces")).toBeTruthy();
  });
});

describe("OAuth access tokens", () => {
  test("a token from the OAuth flow works on /mcp and carries the granted scopes", async () => {
    const alice = t.user({ name: "Alice OAuth" });
    const { tokens } = await signInClient(t, alice);
    const res = await rpc(tokens.access_token, "tools/call", { name: "whoami", arguments: {} });
    expect(res.status).toBe(200);
    const body = JSON.parse((await json(res)).result.content[0].text);
    expect(body.user.id).toBe(alice.user.id);
    expect(body.auth).toEqual({ method: "token", scopes: ["read", "write"] });
    const names = ((await json(await rpc(tokens.access_token, "tools/list"))).result.tools as { name: string }[]).map((tool) => tool.name);
    expect(names).toContain("write_file");
  });

  test("a read-only OAuth grant lists only read tools; refreshing keeps working on /mcp", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice, { scope: "read" });
    const names = ((await json(await rpc(tokens.access_token, "tools/list"))).result.tools as { name: string }[]).map((tool) => tool.name);
    expect(names.sort()).toEqual(toolNames(false).sort());
    const refreshed = await json(
      await t.request("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: client.client_id, refresh_token: tokens.refresh_token }).toString(),
      }),
    );
    expect((await rpc(refreshed.access_token, "tools/list")).status).toBe(200);
  });

  test("revoking the app makes /mcp answer 401 so clients re-authorize", async () => {
    const alice = t.user();
    const { client, tokens } = await signInClient(t, alice);
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(200);
    await t.request(`/api/me/apps/${client.client_id}`, { method: "DELETE", headers: alice.sessionHeaders() });
    const res = await rpc(tokens.access_token, "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
  });
});
