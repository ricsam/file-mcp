import { extname, resolve, sep } from "node:path";
import { countUsers } from "./users-core";
import { createApp, createContext, startBackgroundJobs } from "./app";
import { loadConfig } from "./config";

export { createApp, createContext } from "./app";

/** Headers for the web app's own HTML/JS/CSS. User content routes set their own stricter policy. */
export const securityHeaders: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'",
};

export function secureResponse(response: Response): Response {
  for (const [name, value] of Object.entries(securityHeaders)) if (!response.headers.has(name)) response.headers.set(name, value);
  return response;
}

const API_PREFIXES = ["/api/", "/oauth/", "/.well-known/", "/downloads/"];
const API_PATHS = new Set(["/api", "/mcp", "/healthz", "/readyz"]);
/** Web app pages that live under an API prefix (the OAuth consent page under /oauth/). */
export const SPA_PATHS = new Set(["/oauth/consent"]);

export function isApiPath(pathname: string): boolean {
  if (SPA_PATHS.has(pathname)) return false;
  return API_PATHS.has(pathname) || API_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

if (import.meta.main) {
  const config = loadConfig();
  const ctx = await createContext(config);
  const app = createApp(ctx);
  const stopJobs = startBackgroundJobs(ctx);
  const dist = resolve("dist");

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    maxRequestBodySize: config.maxRequestBodyBytes,
    // Long uploads/downloads and MCP calls: close only connections idle for two minutes.
    idleTimeout: 120,
    async fetch(request, server) {
      // Read before any rewrite: requestIP only knows the original request object.
      const remoteAddress = server.requestIP(request)?.address;
      let url = new URL(request.url);
      // MCP clients are sometimes configured with a trailing slash.
      if (url.pathname === "/mcp/") {
        url = new URL(url);
        url.pathname = "/mcp";
        request = new Request(url, request);
      }
      if (isApiPath(url.pathname)) return secureResponse(await app.fetch(request, { remoteAddress }));
      if (!["GET", "HEAD"].includes(request.method)) return secureResponse(new Response("Not found", { status: 404 }));
      let path: string;
      try {
        path = resolve(dist, "." + decodeURIComponent(url.pathname));
      } catch {
        return secureResponse(new Response("Bad request", { status: 400 }));
      }
      if (!path.startsWith(dist + sep) && path !== dist) return secureResponse(new Response("Not found", { status: 404 }));
      const asset = Bun.file(path);
      // Client-side routes (no extension) get the SPA shell.
      const file = path !== dist && (await asset.exists()) ? asset : !extname(path) ? Bun.file(resolve(dist, "index.html")) : null;
      if (!file || !(await file.exists())) return secureResponse(new Response("Not found", { status: 404 }));
      const immutable = url.pathname.startsWith("/assets/");
      return secureResponse(
        new Response(request.method === "HEAD" ? null : file, {
          headers: {
            "Content-Type": file.type,
            "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
          },
        }),
      );
    },
  });

  console.log(`file-mcp ${config.version} listening on http://${server.hostname}:${server.port} (BASE_URL ${config.baseUrl})`);
  if (countUsers(ctx.db) === 0)
    console.log(`No administrator yet: open ${config.baseUrl}/setup to create the first account${config.setupToken ? " (the setup claim token is required)" : ""}.`);

  const shutdown = () => {
    stopJobs();
    server.stop();
    ctx.db.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
