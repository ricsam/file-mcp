/** Runs CLI commands in-process against a real server (testApp + Bun.serve on a random port). */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testApp, type TestApp } from "../server/test-utils";
import { main } from "./index";
import type { IO } from "./cli";

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  bytes: Uint8Array;
  json<T = any>(): T;
}

export interface Harness {
  t: TestApp;
  host: string;
  configDir: string;
  workDir: string;
  /** Runs the CLI with FILE_MCP_HOST set and FILE_MCP_TOKEN = token (when given). */
  run(argv: string[], options?: { token?: string; stdin?: string | Uint8Array; env?: Record<string, string>; onStderr?: (text: string) => void; realSleep?: boolean }): Promise<CliResult>;
  close(): Promise<void>;
}

export async function harness(env: Record<string, string> = {}): Promise<Harness> {
  const t = await testApp(env);
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", maxRequestBodySize: 1024 * 1024 * 1024, fetch: (req) => t.app.fetch(req, { remoteAddress: "127.0.0.1" }) });
  const host = `http://127.0.0.1:${server.port}`;
  const configDir = await mkdtemp(join(tmpdir(), "fmcp-cli-config-"));
  const workDir = await mkdtemp(join(tmpdir(), "fmcp-cli-work-"));
  return {
    t,
    host,
    configDir,
    workDir,
    async run(argv, options = {}) {
      const out: Uint8Array[] = [];
      let stderr = "";
      const enc = new TextEncoder();
      const io: IO = {
        stdout: { write: (c) => void out.push(typeof c === "string" ? enc.encode(c) : new Uint8Array(c)) },
        stderr: {
          write: (c) => {
            const s = typeof c === "string" ? c : new TextDecoder().decode(c);
            stderr += s;
            options.onStderr?.(s);
          },
        },
        readStdin: async () => (typeof options.stdin === "string" ? enc.encode(options.stdin) : (options.stdin ?? new Uint8Array())),
        env: { FILE_MCP_CONFIG_DIR: configDir, FILE_MCP_HOST: host, ...(options.token ? { FILE_MCP_TOKEN: options.token } : {}), ...options.env },
        stdoutIsTTY: false,
        stderrIsTTY: false,
        stdinIsTTY: false,
        cwd: workDir,
        openBrowser: () => {},
        sleep: (ms) => new Promise((r) => setTimeout(r, options.realSleep ? ms : Math.min(ms, 50))),
      };
      const code = await main(argv, io);
      const bytes = new Uint8Array(Buffer.concat(out));
      const stdout = new TextDecoder().decode(bytes);
      return {
        code,
        stdout,
        stderr,
        bytes,
        json() {
          try {
            return JSON.parse(stdout);
          } catch {
            throw new Error(`not JSON (exit ${code}): ${stdout}\n${stderr}`);
          }
        },
      };
    },
    async close() {
      server.stop(true);
      await t.cleanup();
      await rm(configDir, { recursive: true, force: true });
      await rm(workDir, { recursive: true, force: true });
    },
  };
}
