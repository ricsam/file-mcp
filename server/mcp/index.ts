import type { ServerModule } from "../module";
import { mcpMigrations } from "./migrations";
import { registerMcpEndpoint } from "./endpoint";
import { registerOAuth, startOAuthMaintenance } from "./oauth";

/**
 * MCP module (owner: mcp): the Streamable HTTP MCP endpoint at /mcp and OAuth 2.1 authorization for MCP clients
 * (/.well-known metadata, /oauth/register, /oauth/authorize, /oauth/token, /oauth/revoke, /api/me/apps). See internal-docs/api.md.
 */
export const mcpModule: ServerModule = {
  name: "mcp",
  migrations: mcpMigrations,
  register(app, ctx) {
    registerOAuth(app, ctx);
    registerMcpEndpoint(app, ctx);
  },
  start: startOAuthMaintenance,
};
