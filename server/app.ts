import { Hono } from "hono";
import { authenticate, originCheck } from "./auth/core";
import { authModule } from "./auth";
import { BlobStore } from "./blobs";
import { type Config, loadConfig } from "./config";
import { migrate, openDatabase, registerMigrations } from "./db";
import { filesModule } from "./files";
import { type App, type AppContext, type AppEnv, errorResponse } from "./http";
import { mcpModule } from "./mcp";
import type { ServerModule } from "./module";
import { join } from "node:path";

export const modules: ServerModule[] = [authModule, filesModule, mcpModule];

/** Opens (and migrates) the database and blob store for a configuration. */
export async function createContext(config: Config = loadConfig()): Promise<AppContext> {
  for (const module of modules) if (module.migrations) registerMigrations(module.migrations);
  const db = openDatabase(join(config.dataDir, "file-mcp.sqlite"));
  migrate(db);
  const blobs = new BlobStore(config.dataDir);
  await blobs.init();
  return { config, db, blobs };
}

export function createApp(ctx: AppContext): App {
  const app = new Hono<AppEnv>();
  app.onError((error, c) => errorResponse(c, error));
  app.use("*", async (c, next) => {
    c.set("ctx", ctx);
    await next();
  });
  app.get("/healthz", (c) => c.json({ ok: true }));
  app.get("/readyz", (c) => {
    ctx.db.query("SELECT 1").get();
    return c.json({ ok: true, version: ctx.config.version });
  });
  app.use("/api/*", async (c, next) => {
    await next();
    if (!c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
  });
  app.use("*", authenticate(ctx));
  app.use("*", originCheck(ctx));
  for (const module of modules) module.register(app, ctx);
  // The CLI bundle built into the image (bun run build:cli:npm), so a server always offers a matching CLI.
  app.get("/downloads/file-mcp.mjs", async (c) => {
    const file = Bun.file(join(process.cwd(), "cli/dist/file-mcp.mjs"));
    if (!(await file.exists())) return c.json({ error: { code: "not_found", message: "This server was built without the CLI bundle" } }, 404);
    return new Response(file, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Content-Disposition": 'attachment; filename="file-mcp.mjs"', "Cache-Control": "no-cache" } });
  });
  app.all("/api/*", (c) => c.json({ error: { code: "not_found", message: "No such API endpoint" } }, 404));
  return app;
}

/** Starts every module's background jobs; returns a function stopping them all. */
export function startBackgroundJobs(ctx: AppContext): () => void {
  const stops = modules.map((m) => m.start?.(ctx)).filter((s): s is () => void => !!s);
  return () => stops.forEach((stop) => stop());
}
