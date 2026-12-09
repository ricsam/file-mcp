import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostUrl, Store, CliError, Api } from "./core";
import { parseArgs } from "./cli";
import { commands, main } from "./index";
import type { IO } from "./cli";

function io(env: Record<string, string> = {}) {
  let stdout = "", stderr = "";
  const value: IO = {
    stdout: { write: (c) => void (stdout += typeof c === "string" ? c : new TextDecoder().decode(c)) },
    stderr: { write: (c) => void (stderr += String(c)) },
    readStdin: async () => new Uint8Array(),
    env,
    stdoutIsTTY: false,
    stderrIsTTY: false,
    stdinIsTTY: false,
    cwd: tmpdir(),
    openBrowser() {},
    sleep: async () => {},
  };
  return { io: value, out: () => stdout, err: () => stderr };
}

describe("hostUrl", () => {
  test("accepts https origins and loopback http", () => {
    expect(hostUrl("https://files.example.com/")).toBe("https://files.example.com");
    expect(hostUrl("http://127.0.0.1:3131")).toBe("http://127.0.0.1:3131");
    expect(hostUrl("http://localhost:8080")).toBe("http://localhost:8080");
  });
  test("rejects http, paths, credentials and queries", () => {
    for (const bad of ["http://files.example.com", "https://files.example.com/app", "https://u:p@files.example.com", "https://x.com?a=1", "ftp://x.com", "nope"])
      expect(() => hostUrl(bad)).toThrow(CliError);
  });
});

describe("parseArgs", () => {
  test("flags, values, combined shorts and --", () => {
    const specs = { recursive: { type: "bool" as const, short: "r", desc: "" }, force: { type: "bool" as const, short: "f", desc: "" }, message: { type: "string" as const, short: "m", desc: "" } };
    expect(parseArgs(["a", "-rf", "--message=hi", "b", "--json", "--", "--x"], specs)).toEqual({ args: ["a", "b", "--x"], flags: { recursive: true, force: true, message: "hi", json: true } });
    expect(parseArgs(["-m", "x"], specs).flags.message).toBe("x");
    expect(() => parseArgs(["--nope"], specs)).toThrow("Unknown option");
    expect(() => parseArgs(["--message"], specs)).toThrow("needs a value");
  });
});

describe("Store", () => {
  test("writes 0600 files atomically and refuses symlinks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fmcp-cli-store-"));
    try {
      const store = new Store({ FILE_MCP_CONFIG_DIR: join(dir, "cfg") });
      await store.saveConfig("https://files.example.com");
      await store.saveHost("https://files.example.com", { token: "fmp_secret" });
      expect((await stat(store.hostsFile)).mode & 0o777).toBe(0o600);
      expect((await stat(store.configFile)).mode & 0o777).toBe(0o600);
      expect((await stat(store.directory)).mode & 0o777).toBe(0o700);
      expect(await store.readConfig()).toEqual({ host: "https://files.example.com" });
      expect((await store.readHosts())["https://files.example.com"]!.token).toBe("fmp_secret");
      await store.saveConfig(undefined);
      expect(await store.readConfig()).toEqual({});

      const linked = new Store({ FILE_MCP_CONFIG_DIR: join(dir, "linked") });
      await new Store({ FILE_MCP_CONFIG_DIR: join(dir, "linked") }).saveConfig("https://a.example.com");
      await writeFile(join(dir, "target.json"), "{}");
      await rm(linked.hostsFile, { force: true });
      await symlink(join(dir, "target.json"), linked.hostsFile);
      await expect(linked.readHosts()).rejects.toThrow("symlink");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("XDG_CONFIG_HOME relocates the directory", () => {
    expect(new Store({ XDG_CONFIG_HOME: "/x/y" }).directory).toBe("/x/y/file-mcp");
  });
});

describe("main", () => {
  test("help for every command", async () => {
    for (const c of commands) {
      const { io: value, out } = io();
      expect(await main([...c.name.split(" "), "--help"], value)).toBe(0);
      expect(out()).toContain(`Usage: file-mcp ${c.usage}`);
    }
    const { io: value, out } = io();
    expect(await main(["--help"], value)).toBe(0);
    expect(out()).toContain("Exit codes");
  });
  test("version, usage errors and missing host", async () => {
    let r = io();
    expect(await main(["--version"], r.io)).toBe(0);
    expect(r.out()).toMatch(/^file-mcp \d+\.\d+\.\d+/);
    r = io();
    expect(await main(["frobnicate"], r.io)).toBe(2);
    r = io();
    expect(await main(["ls", "a", "b"], r.io)).toBe(2);
    r = io();
    expect(await main(["auth"], r.io)).toBe(2);
    r = io({ FILE_MCP_CONFIG_DIR: join(tmpdir(), "fmcp-cli-none-" + Date.now()) });
    expect(await main(["ls"], r.io)).toBe(2);
    expect(r.err()).toContain("auth config --host");
    r = io({ FILE_MCP_CONFIG_DIR: join(tmpdir(), "fmcp-cli-none-" + Date.now()), FILE_MCP_HOST: "https://files.example.com" });
    expect(await main(["whoami"], r.io)).toBe(4);
    expect(r.err()).toContain("auth login");
  });
});

describe("Api", () => {
  test("refuses redirects and redacts the token", async () => {
    const token = "fmp_supersecret";
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) =>
        new URL(req.url).pathname === "/api/redirect"
          ? new Response(null, { status: 302, headers: { Location: "https://evil.example.com/" } })
          : Response.json({ error: { code: "forbidden", message: `bad ${req.headers.get("authorization")}` } }, { status: 403 }),
    });
    try {
      const api = new Api(`http://127.0.0.1:${server.port}`, token);
      await expect(api.get("/api/redirect")).rejects.toThrow("redirect refused");
      const err = await api.get("/api/x").catch((e) => e);
      expect(err.message).not.toContain(token);
      expect(err.message).toContain("[redacted]");
    } finally {
      server.stop(true);
    }
  });
});
