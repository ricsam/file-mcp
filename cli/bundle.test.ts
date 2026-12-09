import { expect, test } from "bun:test";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

test("the npm bundle builds and runs on Node", async () => {
  const build = Bun.spawnSync(["bun", "scripts/build-cli-package.ts"], { cwd: root, stderr: "pipe" });
  expect(build.exitCode).toBe(0);
  const help = Bun.spawnSync(["node", "cli/dist/file-mcp.mjs", "--help"], { cwd: root, stdout: "pipe" });
  expect(help.exitCode).toBe(0);
  expect(help.stdout.toString()).toContain("Usage: file-mcp <command>");
  const version = Bun.spawnSync(["node", "cli/dist/file-mcp.mjs", "--version"], { cwd: root, stdout: "pipe" });
  expect(version.stdout.toString().trim()).toBe("file-mcp 0.1.0");
  const usage = Bun.spawnSync(["node", "cli/dist/file-mcp.mjs", "nope"], { cwd: root, stderr: "pipe" });
  expect(usage.exitCode).toBe(2);
}, 60_000);

test("runs from source with bun", () => {
  const r = Bun.spawnSync(["bun", "cli/index.ts", "--version"], { cwd: root, stdout: "pipe" });
  expect(r.stdout.toString().trim()).toBe("file-mcp 0.1.0");
});
