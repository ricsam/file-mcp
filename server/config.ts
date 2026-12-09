import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { version } from "../package.json";

export interface Config {
  /** Browser-visible origin, e.g. https://files.example.com (no path). */
  baseUrl: string;
  dataDir: string;
  host: string;
  port: number;
  production: boolean;
  /** 32-byte key for encrypting stored secrets (OIDC client secret). */
  encryptionKey: Buffer;
  /** When set, creating the first (admin) account requires this claim token. */
  setupToken: string | null;
  /** Allow http:// OIDC issuers on localhost/127.0.0.1/[::1] (development and tests). */
  allowInsecureLocalhostOidc: boolean;
  /** Use X-Forwarded-For for client IPs (only behind trusted proxies); see trustedProxyHops. */
  trustProxy: boolean;
  /** Number of trusted proxy hops in front of the server (TRUST_PROXY: true = 1, false = 0, or a number). */
  trustedProxyHops: number;
  /** Chunk size for resumable uploads; also bounds single-request bodies (see maxRequestBodyBytes). */
  uploadChunkBytes: number;
  /** Largest request body Bun accepts: the larger of a chunk and the single-request upload limit, plus headroom. */
  maxRequestBodyBytes: number;
  /** Largest body accepted by single-request uploads (POST /api/files, PUT /api/nodes/:id/content). */
  maxSimpleUploadBytes: number;
  version: string;
}

const MiB = 1024 * 1024;

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function int(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return n;
}

function proxyHops(value: string | undefined): number {
  if (value !== undefined && /^\d+$/.test(value.trim())) return int("TRUST_PROXY", value.trim(), 0, 0, 10);
  return bool(value, false) ? 1 : 0;
}

export function parseBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("BASE_URL must be an absolute URL such as https://files.example.com");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== ""))
    throw new Error("BASE_URL must be an http(s) origin without credentials, path, query or fragment");
  return url.origin;
}

function loadKey(raw: string | undefined, dataDir: string, production: boolean): Buffer {
  if (raw) {
    const key = Buffer.from(raw, "base64");
    if (key.length !== 32) throw new Error("SETTINGS_ENCRYPTION_KEY must be base64 for exactly 32 bytes (openssl rand -base64 32)");
    return key;
  }
  if (production) throw new Error("SETTINGS_ENCRYPTION_KEY is required in production (openssl rand -base64 32)");
  // Development convenience: a generated key kept next to the data it protects.
  const file = join(dataDir, ".dev-encryption-key");
  if (existsSync(file)) return Buffer.from(readFileSync(file, "utf8").trim(), "base64");
  const key = randomBytes(32);
  writeFileSync(file, key.toString("base64") + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
  console.warn(`SETTINGS_ENCRYPTION_KEY not set; generated a development key in ${file}`);
  return key;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const production = env.NODE_ENV === "production";
  const port = int("PORT", env.PORT, 3000, 1, 65535);
  const dataDir = resolve(env.DATA_DIR || "./data");
  mkdirSync(dataDir, { recursive: true });
  if (production && !env.BASE_URL) throw new Error("BASE_URL is required in production");
  const baseUrl = parseBaseUrl(env.BASE_URL || `http://127.0.0.1:${port}`);
  if (production && new URL(baseUrl).protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseUrl).hostname))
    throw new Error("BASE_URL must use https in production");
  const uploadChunkBytes = int("UPLOAD_CHUNK_BYTES", env.UPLOAD_CHUNK_BYTES, 16 * MiB, 1 * MiB, 512 * MiB);
  const maxSimpleUploadBytes = int("MAX_SIMPLE_UPLOAD_BYTES", env.MAX_SIMPLE_UPLOAD_BYTES, 64 * MiB, 1 * MiB, 4096 * MiB);
  return {
    baseUrl,
    dataDir,
    host: env.HOST || "0.0.0.0",
    port,
    production,
    encryptionKey: loadKey(env.SETTINGS_ENCRYPTION_KEY, dataDir, production),
    setupToken: env.SETUP_TOKEN ? env.SETUP_TOKEN : null,
    allowInsecureLocalhostOidc: bool(env.ALLOW_INSECURE_LOCALHOST_OIDC, !production),
    trustProxy: proxyHops(env.TRUST_PROXY) > 0,
    trustedProxyHops: proxyHops(env.TRUST_PROXY),
    uploadChunkBytes,
    maxSimpleUploadBytes,
    maxRequestBodyBytes: Math.max(uploadChunkBytes, maxSimpleUploadBytes) + 1 * MiB,
    version,
  };
}
