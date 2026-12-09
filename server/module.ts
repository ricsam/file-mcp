import type { Migration } from "./db";
import type { App, AppContext } from "./http";

/**
 * A server module owns a set of routes, migrations and background jobs. Modules are registered in server/app.ts:
 * auth (server/auth), files (server/files) and mcp (server/mcp, which also serves OAuth for MCP clients).
 */
export interface ServerModule {
  name: string;
  migrations?: Migration[];
  register(app: App, ctx: AppContext): void;
  /** Starts background jobs; returns a function that stops them. Not called in tests unless a test asks for it. */
  start?(ctx: AppContext): () => void;
}
