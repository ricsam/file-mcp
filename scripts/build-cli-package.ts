/** Builds the dependency-free CLI as one Node ≥ 22 ESM script: cli/dist/file-mcp.mjs (npm package root: cli/). */
import { chmod, copyFile, mkdir, readFile, access } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const outdir = resolve(root, "cli/dist");
await mkdir(outdir, { recursive: true });
const result = await Bun.build({
  entrypoints: [resolve(root, "cli/npm-entry.ts")],
  outdir,
  naming: "file-mcp.mjs",
  target: "node",
  format: "esm",
  minify: false,
  define: { FILE_MCP_BUNDLE: "true" },
});
if (!result.success) throw new AggregateError(result.logs, "CLI package build failed");
const output = resolve(outdir, "file-mcp.mjs");
const code = await readFile(output, "utf8");
if (!code.startsWith("#!/usr/bin/env node\n")) throw new Error("The CLI bundle must start with the Node shebang");
if (/\bBun\./.test(code) || /from\s+["']bun(:[a-z]+)?["']/.test(code) || /require\(["']bun/.test(code)) throw new Error("The CLI bundle must not use Bun APIs");
const external = [...code.matchAll(/^import .* from ["']([^"']+)["']/gm)].map((m) => m[1]!).filter((s) => !s.startsWith("node:"));
if (external.length) throw new Error(`The CLI bundle must not import packages: ${external.join(", ")}`);
await chmod(output, 0o755);
const license = resolve(root, "LICENSE");
if (await access(license).then(() => true, () => false)) await copyFile(license, resolve(root, "cli/LICENSE"));
console.log("Built cli/dist/file-mcp.mjs for Node ≥ 22; the npm package root is cli/.");
