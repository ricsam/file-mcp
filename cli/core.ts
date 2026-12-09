/** Host validation, configuration storage and the HTTP client. Node ≥ 22 APIs only (no Bun APIs): this ends up in the npm bundle. */
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { CLI_ENV_PREFIX, CLI_NAME } from "../shared/brand";
import pkg from "./package.json";

export const VERSION: string = pkg.version;

/** Exit codes: 0 ok, 1 error, 2 usage, 4 authentication. */
export class CliError extends Error {
  constructor(message: string, public code = 1, public extra: { status?: number; apiCode?: string; details?: unknown } = {}) {
    super(message);
  }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A server origin: https, or http on loopback only; no credentials, path, query or fragment. */
export function hostUrl(raw: string | undefined): string {
  if (!raw) throw new CliError(`No server configured. Run ${CLI_NAME} auth config --host https://files.example.com, or set ${CLI_ENV_PREFIX}_HOST.`, 2);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError(`Invalid host URL: ${clean(raw)}`, 2);
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== ""))
    throw new CliError("Host must be an origin without credentials, path, query or fragment, e.g. https://files.example.com", 2);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname))))
    throw new CliError("Host must use https (http is allowed only for localhost, 127.0.0.1 and [::1]).", 2);
  return url.origin;
}

/** Text from the server, safe for one terminal line. */
export function clean(value: unknown): string {
  return String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}
/** Multi-line text: keeps tabs and newlines, drops other control characters. */
export function safeBody(body: string): string {
  return body.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export interface HostEntry {
  token: string;
  /** Token ID when known (device login), so logout can revoke it. */
  tokenId?: string;
  user?: string;
}
type Hosts = Record<string, HostEntry>;

/** ~/.config/file-mcp/{config.json,hosts.json}: 0600 files in a 0700 directory, written atomically, never followed through symlinks. */
export class Store {
  readonly directory: string;
  readonly hostsFile: string;
  readonly configFile: string;
  constructor(env: Record<string, string | undefined>) {
    this.directory = resolve(env[`${CLI_ENV_PREFIX}_CONFIG_DIR`] || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), CLI_NAME));
    this.hostsFile = join(this.directory, "hosts.json");
    this.configFile = join(this.directory, "config.json");
  }
  private async secureDirectory(create: boolean): Promise<boolean> {
    try {
      const st = await lstat(this.directory);
      if (!st.isDirectory()) throw new CliError(`Configuration path ${this.directory} is not a directory.`);
      return true;
    } catch (e) {
      if (e instanceof CliError) throw e;
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new CliError(`Cannot access ${this.directory}.`);
      if (!create) return false;
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await chmod(this.directory, 0o700);
      return true;
    }
  }
  private async readJson(path: string, label: string): Promise<Record<string, any>> {
    if (!(await this.secureDirectory(false))) return {};
    let file;
    try {
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return {};
      if (code === "ELOOP") throw new CliError(`Refusing to follow a symlink at ${path}.`);
      throw new CliError(`Cannot read the ${label} file ${path}.`);
    }
    try {
      const st = await file.stat();
      if (!st.isFile()) throw new CliError(`Unsafe ${label} file ${path}.`);
      if ((st.mode & 0o077) !== 0) await file.chmod(0o600);
      const data = JSON.parse((await file.readFile("utf8")) || "{}");
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not an object");
      return data;
    } catch (e) {
      if (e instanceof CliError) throw e;
      throw new CliError(`Invalid ${label} file ${path}; fix or delete it.`);
    } finally {
      await file.close();
    }
  }
  private async writeJson(path: string, data: unknown): Promise<void> {
    await this.secureDirectory(true);
    const temporary = join(dirname(path), `.${CLI_NAME}-${randomUUID()}.tmp`);
    const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(data, null, 2) + "\n");
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, path);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
  async readConfig(): Promise<{ host?: string }> {
    const data = await this.readJson(this.configFile, "configuration");
    if (data.host !== undefined && (typeof data.host !== "string" || hostUrl(data.host) !== data.host))
      throw new CliError(`Invalid host in ${this.configFile}.`);
    return data;
  }
  async saveConfig(host: string | undefined): Promise<void> {
    const current = await this.readConfig();
    const next = { ...current };
    if (host === undefined) delete next.host;
    else next.host = hostUrl(host);
    await this.writeJson(this.configFile, next);
  }
  async readHosts(): Promise<Hosts> {
    const data = await this.readJson(this.hostsFile, "credential");
    for (const [host, entry] of Object.entries(data)) {
      if (typeof entry?.token !== "string") throw new CliError(`Invalid credential file ${this.hostsFile}; fix or delete it.`);
      void host;
    }
    return data as Hosts;
  }
  async saveHost(host: string, entry: HostEntry | undefined): Promise<void> {
    const hosts = await this.readHosts();
    if (entry) hosts[host] = entry;
    else delete hosts[host];
    await this.writeJson(this.hostsFile, hosts);
  }
}

export type Query = Record<string, string | number | boolean | null | undefined>;
export interface RequestOptions {
  query?: Query;
  body?: unknown;
  /** Raw body (uploads); sent as-is with contentType. */
  raw?: Uint8Array | string;
  contentType?: string;
  /** Anonymous route: never sends the token. */
  anonymous?: boolean;
  /** Milliseconds; 0 disables. */
  timeout?: number;
  headers?: Record<string, string>;
}

export const MCP_PROTOCOL_VERSION = "2025-06-18";

export class Api {
  constructor(public host: string, private token: string | undefined, private defaultTimeout = 30_000) {}

  get authenticated(): boolean {
    return !!this.token;
  }

  redact(text: string): string {
    return this.token ? text.split(this.token).join("[redacted]") : text;
  }

  url(path: string, query?: Query): string {
    if (!path.startsWith("/")) throw new CliError("Unsafe API path.", 2);
    const url = new URL(path, this.host);
    if (url.origin !== this.host) throw new CliError("Unsafe API path.", 2);
    for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    return url.toString();
  }

  /** One HTTP request; returns the successful Response (body unread). Redirects are refused; errors become CliErrors. */
  async fetch(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    if (!options.anonymous && !this.token)
      throw new CliError(`Not signed in. Run ${CLI_NAME} auth login, or set ${CLI_ENV_PREFIX}_TOKEN.`, 4);
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": `${CLI_NAME}-cli/${VERSION}`, ...options.headers };
    if (!options.anonymous) headers.Authorization = `Bearer ${this.token}`;
    let body: BodyInit | undefined;
    if (options.raw !== undefined) {
      body = options.raw as BodyInit;
      headers["Content-Type"] = options.contentType ?? "application/octet-stream";
    } else if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers["Content-Type"] = "application/json";
    }
    const timeout = options.timeout ?? this.defaultTimeout;
    let response: Response;
    try {
      response = await fetch(this.url(path, options.query), {
        method,
        headers,
        body,
        redirect: "manual",
        signal: timeout ? AbortSignal.timeout(timeout) : undefined,
      });
    } catch (e) {
      if (e instanceof CliError) throw e;
      throw new CliError(
        `Request to ${this.host} failed or timed out${method === "GET" ? "" : "; mutations are never retried, check the server state before retrying"}.`,
      );
    }
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      await response.body?.cancel().catch(() => {});
      throw new CliError("Server redirect refused; credentials were not forwarded. Check the configured host.");
    }
    if (!response.ok) throw await this.errorFrom(response);
    return response;
  }

  private async errorFrom(response: Response): Promise<CliError> {
    let text = "";
    try {
      text = await response.text();
    } catch {}
    let code: string | undefined;
    let message = `HTTP ${response.status}`;
    let details: unknown;
    try {
      const data = JSON.parse(text);
      if (data?.error && typeof data.error === "object") {
        code = typeof data.error.code === "string" ? data.error.code : undefined;
        if (typeof data.error.message === "string") message = data.error.message;
        details = data.error.details;
      } else if (typeof data?.error === "string") message = data.error;
    } catch {}
    message = clean(this.redact(message));
    const exit = response.status === 401 ? 4 : 1;
    const hint = response.status === 401 ? ` Run ${CLI_NAME} auth login.` : "";
    return new CliError(`${message}${code && code !== "internal" ? ` (${code})` : ""}.${hint}`.replace(/\.\.( |$)/, ".$1"), exit, {
      status: response.status,
      apiCode: code,
      details,
    });
  }

  async json<T = any>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.fetch(method, path, options);
    if (response.status === 204) return {} as T;
    const text = await response.text();
    if (!text) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new CliError(`Server returned non-JSON (HTTP ${response.status}) for ${path}.`);
    }
  }
  get<T = any>(path: string, query?: Query, options: RequestOptions = {}) {
    return this.json<T>("GET", path, { ...options, query });
  }
  post<T = any>(path: string, body?: unknown, options: RequestOptions = {}) {
    return this.json<T>("POST", path, { ...options, body: body ?? {} });
  }
  put<T = any>(path: string, body?: unknown, options: RequestOptions = {}) {
    return this.json<T>("PUT", path, { ...options, body });
  }
  patch<T = any>(path: string, body?: unknown, options: RequestOptions = {}) {
    return this.json<T>("PATCH", path, { ...options, body });
  }
  delete<T = any>(path: string, options: RequestOptions = {}) {
    return this.json<T>("DELETE", path, options);
  }

  /** One stateless JSON-RPC request to /mcp. Never retried: a tool may have committed. */
  async mcp<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.token) throw new CliError(`Not signed in. Run ${CLI_NAME} auth login, or set ${CLI_ENV_PREFIX}_TOKEN.`, 4);
    let response: Response;
    try {
      response = await fetch(this.url("/mcp"), {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(120_000),
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.token}`,
          "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
          "User-Agent": `${CLI_NAME}-cli/${VERSION}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    } catch {
      throw new CliError("MCP request failed or timed out; tool calls are never retried, check the server state before retrying.");
    }
    if (response.status >= 300 && response.status < 400) throw new CliError("Server redirect refused; credentials were not forwarded.");
    const exit = response.status === 401 ? 4 : 1;
    const body = await response.text().catch(() => "");
    let message: any;
    try {
      message = /^\s*text\/event-stream/i.test(response.headers.get("content-type") ?? "") ? eventStreamResponse(body) : JSON.parse(body);
    } catch {
      throw new CliError(`Server returned non-JSON from /mcp (HTTP ${response.status}).`, exit, { status: response.status });
    }
    if (message?.error && typeof message.error === "object" && typeof message.error.code === "string")
      throw new CliError(`${clean(this.redact(String(message.error.message)))} (${message.error.code})`, exit, { status: response.status });
    if (message?.error && typeof message.error === "object") {
      const { code, message: text } = message.error;
      throw new CliError(`MCP error ${Number.isInteger(code) ? code : "unknown"}: ${clean(this.redact(String(text ?? "request failed")))}`, response.ok && code === -32602 ? 2 : exit, {
        status: response.status,
        apiCode: String(code),
      });
    }
    if (!response.ok || message?.jsonrpc !== "2.0" || !message.result || typeof message.result !== "object")
      throw new CliError(`Invalid MCP response (HTTP ${response.status}).`, exit);
    return message.result as T;
  }
}

function eventStreamResponse(body: string): unknown {
  let data: string[] = [];
  for (const line of [...body.split(/\r\n|\r|\n/), ""]) {
    if (line.startsWith("data:")) {
      data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
      continue;
    }
    if (line !== "" || !data.length) continue;
    const message = JSON.parse(data.join("\n"));
    data = [];
    if (message && typeof message === "object" && message.id === 1 && ("result" in message || "error" in message)) return message;
  }
  throw new Error("No JSON-RPC response in the event stream");
}
