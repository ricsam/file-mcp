import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { loadConfig } from "./config";
import { clientIp, type AppEnv } from "./http";

const dataDir = mkdtempSync(join(tmpdir(), "file-mcp-http-test-"));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

function ipFor(trust: string, xff: string | null) {
  const config = loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir, TRUST_PROXY: trust, SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64") });
  const app = new Hono<AppEnv>();
  app.get("/", (c) => {
    c.set("ctx", { config } as never);
    return c.text(clientIp(c) ?? "none");
  });
  return Promise.resolve(app.request("/", { headers: xff === null ? {} : { "X-Forwarded-For": xff } }, { remoteAddress: "10.0.0.1" })).then((r) => r.text());
}

test("clientIp ignores X-Forwarded-For unless proxies are trusted, then counts hops from the right", async () => {
  expect(await ipFor("false", "1.1.1.1")).toBe("10.0.0.1");
  expect(await ipFor("true", null)).toBe("10.0.0.1");
  // A client-supplied (spoofed) entry on the left is ignored with one trusted hop.
  expect(await ipFor("true", "6.6.6.6, 2.2.2.2")).toBe("2.2.2.2");
  expect(await ipFor("2", "6.6.6.6, 3.3.3.3, 172.16.0.5")).toBe("3.3.3.3");
  expect(await ipFor("3", "3.3.3.3")).toBe("3.3.3.3");
});
