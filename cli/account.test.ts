import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { harness, type Harness } from "./test-harness";

let h: Harness;
let admin: ReturnType<Harness["t"]["user"]>;
let bob: ReturnType<Harness["t"]["user"]>;

beforeAll(async () => {
  h = await harness();
  admin = h.t.user({ name: "Ada Admin", email: "ada@example.com", role: "admin" });
  bob = h.t.user({ name: "Bob", email: "bob@example.com" });
});
afterAll(async () => h.close());

const as = (user: { token: string }) => (argv: string[], stdin?: string) => h.run(argv, { token: user.token, stdin });

/** Runs a device-flow command and approves it from bob's browser session once the code appears. */
async function approveDevice(argv: string[], approve = true) {
  let resolveCode!: (code: string) => void;
  const code = new Promise<string>((r) => (resolveCode = r));
  let buffer = "";
  const running = h.run(argv, {
    realSleep: true,
    onStderr: (text) => {
      buffer += text;
      const m = /code: ([A-Z0-9-]+)/.exec(buffer);
      if (m) resolveCode(m[1]!);
    },
  });
  const userCode = await code;
  const res = await h.t.request(`/api/auth/device/${userCode}`, { method: "POST", headers: { ...bobSession(), "Content-Type": "application/json" }, body: JSON.stringify({ approve }) });
  expect(res.status).toBe(200);
  return running;
}
let session: Record<string, string> | undefined;
const bobSession = () => (session ??= bob.sessionHeaders());

describe("auth", () => {
  test("config validates and stores the host", async () => {
    expect((await h.run(["auth", "config", "--host", "http://example.com"])).code).toBe(2);
    const r = await h.run(["auth", "config", "--host", h.host, "--json"], { env: { FILE_MCP_HOST: "" } });
    expect(r.json()).toEqual({ host: h.host });
    expect((await h.run(["auth", "status"], { env: { FILE_MCP_HOST: "" } })).code).toBe(4);
  });

  test(
    "device login, status, tokens, logout",
    async () => {
      const login = await approveDevice(["auth", "login", "--no-browser", "--name", "test laptop", "--json"]);
      expect(login.code).toBe(0);
      expect(login.json().user.email).toBe("bob@example.com");
      const saved = Object.values(JSON.parse(await Bun.file(`${h.configDir}/hosts.json`).text()))[0] as { token: string };
      expect(saved.token).toStartWith("fmp_");
      expect(login.stdout + login.stderr).not.toContain(saved.token);

      const who = await h.run(["whoami", "--json"]);
      expect(who.json().user.email).toBe("bob@example.com");
      const status = await h.run(["auth", "status", "--json"]);
      expect(status.json()).toMatchObject({ authenticated: true, tokenSource: "config" });
      const tokens = await h.run(["tokens", "ls", "--json"]);
      expect(tokens.json().tokens.some((t: any) => t.name === "test laptop")).toBe(true);

      const created = await approveDevice(["tokens", "create", "ci", "--scopes", "read", "--no-browser", "--json"]);
      expect(created.json().token).toStartWith("fmp_");
      expect(created.json().apiToken.scopes).toEqual(["read"]);
      const viaNew = await h.run(["whoami", "--json"], { env: { FILE_MCP_TOKEN: created.json().token } });
      expect(viaNew.json().auth.scopes).toEqual(["read"]);
      expect((await h.run(["tokens", "revoke", created.json().apiToken.id])).code).toBe(0);
      expect((await h.run(["whoami"], { env: { FILE_MCP_TOKEN: created.json().token } })).code).toBe(4);

      const logout = await h.run(["auth", "logout", "--json"]);
      expect(logout.json()).toMatchObject({ loggedOut: true, revoked: true });
      expect((await h.run(["whoami"])).code).toBe(4);

      const dave = h.t.user({ name: "Dave" });
      const withToken = await h.run(["auth", "login", "--with-token", "--json"], { stdin: dave.token + "\n" });
      expect(withToken.code).toBe(0);
      expect((await h.run(["whoami"])).code).toBe(0);
      await h.run(["auth", "logout"]);
    },
    30_000,
  );

  test("denied device login exits 4", async () => {
    const denied = await approveDevice(["auth", "login", "--no-browser"], false);
    expect(denied.code).toBe(4);
  }, 20_000);
});

describe("groups and users", () => {
  test("lifecycle", async () => {
    const run = as(admin);
    const created = await run(["groups", "create", "Design Team", "--slug", "design", "--json"]);
    expect(created.code).toBe(0);
    expect(created.json().group.slug).toBe("design");
    expect((await run(["groups", "add-member", "design", "bob@example.com", "--role", "editor"])).code).toBe(0);
    let show = await run(["groups", "show", "design", "--json"]);
    expect(show.json().members.find((m: any) => m.user.email === "bob@example.com").role).toBe("editor");
    expect((await run(["groups", "set-role", "design", "bob@example.com", "viewer"])).code).toBe(0);
    show = await run(["groups", "show", "design", "--json"]);
    expect(show.json().members.find((m: any) => m.user.email === "bob@example.com").role).toBe("viewer");

    const bobRun = as(bob);
    expect((await bobRun(["groups", "ls", "--json"])).json().groups.map((g: any) => g.slug)).toEqual(["design"]);
    expect((await bobRun(["ls", "/groups", "--json"])).json().groups[0].slug).toBe("design");
    expect((await bobRun(["write", "/groups/design/x.txt"], "x")).code).toBe(1); // viewer
    expect((await run(["write", "/groups/design/x.txt"], "x")).code).toBe(0);
    expect((await bobRun(["cat", "/groups/design/x.txt"])).stdout).toBe("x");
    expect((await bobRun(["groups", "leave", "design"])).code).toBe(0);
    expect((await bobRun(["groups", "ls", "--json"])).json().groups).toEqual([]);
    expect((await run(["groups", "add-member", "design", "bob", "--role", "nope"])).code).toBe(2);
    expect((await run(["groups", "add-member", "design", "@" + bob.user.handle, "--role", "viewer"])).code).toBe(0);
    expect((await run(["groups", "remove-member", "design", "bob@example.com"])).code).toBe(0);

    expect((await run(["groups", "ls", "--all", "--json"])).json().groups.length).toBeGreaterThanOrEqual(1);
    expect((await run(["groups", "delete", "design"])).code).toBe(2);
    expect((await run(["groups", "delete", "design", "--confirm", "design"])).code).toBe(0);
    expect((await run(["groups", "show", "design"])).code).toBe(1);

    const users = await bobRun(["users", "search", "ada", "--json"]);
    expect(users.json().users[0].email).toBe("ada@example.com");
  });
});

describe("admin", () => {
  test("users, settings, oidc, audit", async () => {
    const run = as(admin);
    const created = await run(["admin", "users", "create", "--name", "Carol", "--email", "carol@example.com", "--password-stdin", "--json"], "a-long-password-123\n");
    expect(created.code).toBe(0);
    expect(created.json()).toMatchObject({ email: "carol@example.com", hasPassword: true });
    expect((await run(["admin", "users", "set-role", "carol@example.com", "admin", "--json"])).json().role).toBe("admin");
    expect((await run(["admin", "users", "disable", "carol@example.com", "--json"])).json().status).toBe("disabled");
    expect((await run(["admin", "users", "enable", "carol@example.com", "--json"])).json().status).toBe("active");
    expect((await run(["admin", "users", "reset-password", "carol@example.com"], "another-long-password")).code).toBe(0);
    expect((await run(["admin", "users", "ls", "--json"])).json().items.length).toBeGreaterThanOrEqual(3);

    const settings = await run(["admin", "settings", "set", "groupCreation=everyone", "trashRetentionDays=7", "--json"]);
    expect(settings.json()).toMatchObject({ groupCreation: "everyone", trashRetentionDays: 7 });
    expect((await run(["admin", "settings", "set", "bogus=1"])).code).toBe(2);
    expect((await run(["admin", "settings", "show", "--json"])).json().trashRetentionDays).toBe(7);

    const oidc = await run(["admin", "oidc", "set", "--issuer", "https://accounts.example.com", "--client-id", "abc", "--client-secret-stdin", "--display-name", "Sign in with Example", "--json"], "s3cret\n");
    expect(oidc.code).toBe(0);
    expect(oidc.json()).toMatchObject({ clientId: "abc", hasClientSecret: true });
    expect(oidc.stdout).not.toContain("s3cret");
    expect((await run(["admin", "oidc", "show", "--json"])).json().issuer).toBe("https://accounts.example.com");

    expect((await run(["admin", "audit", "--json"])).json().items.length).toBeGreaterThan(0);
    expect((await as(bob)(["admin", "users", "ls"])).code).toBe(1);
  });
});

describe("mcp", () => {
  test("tools and call", async () => {
    const run = as(admin);
    const tools = await run(["mcp", "tools", "--json"]);
    expect(tools.code).toBe(0);
    const names = tools.json().tools.map((t: any) => t.name);
    expect(names.length).toBeGreaterThan(0);
    expect((await run(["mcp", "tools", "no_such_tool"])).code).toBe(2);
    expect((await run(["mcp", "call", names[0], "not json"])).code).toBe(2);
  });
});
