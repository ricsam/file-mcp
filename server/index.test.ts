import { expect, test } from "bun:test";
import { isApiPath } from "./index";

test("API paths go to the API, web app pages (including the OAuth consent page) to the SPA", () => {
  for (const path of ["/api/me", "/mcp", "/oauth/authorize", "/oauth/token", "/oauth/authorize/decision", "/.well-known/oauth-authorization-server", "/downloads/file-mcp.mjs", "/healthz"])
    expect([path, isApiPath(path)]).toEqual([path, true]);
  for (const path of ["/oauth/consent", "/files", "/f/123", "/login", "/p/abc", "/"]) expect([path, isApiPath(path)]).toEqual([path, false]);
});
