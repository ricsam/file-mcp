import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const api = process.env.FILE_MCP_DEV_API ?? "http://127.0.0.1:3000";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  server: {
    host: "127.0.0.1",
    port: Number(process.env.VITE_PORT ?? 5173),
    strictPort: true,
    proxy: {
      "/api": api,
      "/mcp": api,
      // /oauth/consent is a page of this app; every other /oauth path belongs to the API.
      "/oauth": { target: api, bypass: (req) => (req.url?.split("?")[0] === "/oauth/consent" ? "/index.html" : undefined) },
      "/.well-known": api,
      "/healthz": api,
      "/downloads": api,
    },
  },
});
