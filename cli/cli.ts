/** Command framework: argument parsing, the per-command context, output helpers. */
import { CLI_ENV_PREFIX, CLI_NAME } from "../shared/brand";
import { Api, CliError, clean, hostUrl, Store } from "./core";

export interface Writer {
  write(chunk: string | Uint8Array): unknown;
}
export interface IO {
  stdout: Writer;
  stderr: Writer;
  /** Reads all of stdin. */
  readStdin(): Promise<Uint8Array>;
  env: Record<string, string | undefined>;
  stdoutIsTTY: boolean;
  stderrIsTTY: boolean;
  stdinIsTTY: boolean;
  cwd: string;
  /** Opens a URL in the user's browser (best effort, never through a shell). */
  openBrowser(url: string): void;
  /** Sleeps (tests may shorten it). */
  sleep(ms: number): Promise<void>;
}

export type FlagType = "bool" | "string" | "list";
export interface FlagSpec {
  type: FlagType;
  short?: string;
  /** Value name in help, e.g. MSG. */
  value?: string;
  desc: string;
}
export interface Command {
  name: string;
  summary: string;
  usage: string;
  /** Extra help text (examples, notes). */
  help?: string;
  flags?: Record<string, FlagSpec>;
  args?: [number, number];
  run(ctx: Context): Promise<void>;
}

export const GLOBAL_FLAGS: Record<string, FlagSpec> = {
  host: { type: "string", value: "URL", desc: `Server origin (overrides ${CLI_ENV_PREFIX}_HOST and the configured host)` },
  json: { type: "bool", desc: "Machine-readable JSON output" },
  help: { type: "bool", short: "h", desc: "Show help" },
};

export type Flags = Record<string, string | boolean | string[] | undefined>;

/** Splits argv into positionals and flags according to the command's flag specs (plus the global ones). */
export function parseArgs(argv: string[], specs: Record<string, FlagSpec>): { args: string[]; flags: Flags } {
  const all = { ...GLOBAL_FLAGS, ...specs };
  const byShort = new Map(Object.entries(all).flatMap(([name, spec]) => (spec.short ? [[spec.short, name] as const] : [])));
  const args: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      args.push(...argv.slice(i + 1));
      break;
    }
    let name: string | undefined;
    let inline: string | undefined;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      inline = eq === -1 ? undefined : token.slice(eq + 1);
      if (!all[name]) throw new CliError(`Unknown option --${name}. Run ${CLI_NAME} help for usage.`, 2);
    } else if (token.startsWith("-") && token.length > 1 && token !== "-") {
      const letters = token.slice(1);
      // Combined boolean short flags such as -rf are allowed.
      if (letters.length > 1 && [...letters].every((l) => all[byShort.get(l) ?? ""]?.type === "bool")) {
        for (const l of letters) flags[byShort.get(l)!] = true;
        continue;
      }
      name = byShort.get(letters);
      if (!name) {
        if (/^-\d/.test(token)) {
          args.push(token);
          continue;
        }
        throw new CliError(`Unknown option ${token}. Run ${CLI_NAME} help for usage.`, 2);
      }
    } else {
      args.push(token);
      continue;
    }
    const spec = all[name]!;
    if (spec.type === "bool") {
      if (inline !== undefined) {
        if (!/^(true|false|1|0|yes|no)$/i.test(inline)) throw new CliError(`--${name} takes no value (or true/false).`, 2);
        flags[name] = /^(true|1|yes)$/i.test(inline);
      } else flags[name] = true;
      continue;
    }
    let value = inline;
    if (value === undefined) {
      if (i + 1 >= argv.length) throw new CliError(`--${name} needs a value.`, 2);
      value = argv[++i]!;
    }
    if (spec.type === "list") flags[name] = [...((flags[name] as string[]) ?? []), value];
    else flags[name] = value;
  }
  return { args, flags };
}

export class Context {
  private apiInstance?: Api;
  readonly store: Store;
  constructor(
    public io: IO,
    public command: Command,
    public args: string[],
    public flags: Flags,
  ) {
    this.store = new Store(io.env);
  }
  get json(): boolean {
    return this.flags.json === true;
  }
  str(name: string): string | undefined {
    const v = this.flags[name];
    return typeof v === "string" ? v : undefined;
  }
  bool(name: string): boolean {
    return this.flags[name] === true;
  }
  list(name: string): string[] {
    const v = this.flags[name];
    return Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
  }
  int(name: string, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined {
    const v = this.str(name);
    if (v === undefined) return undefined;
    if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) throw new CliError(`--${name} must be an integer from ${min} to ${max}.`, 2);
    return Number(v);
  }
  /** The selected host: --host, then FILE_MCP_HOST, then config.json. */
  async host(): Promise<string> {
    const explicit = this.str("host") ?? this.io.env[`${CLI_ENV_PREFIX}_HOST`];
    if (explicit) return hostUrl(explicit);
    const config = await this.store.readConfig();
    return hostUrl(config.host);
  }
  /** Where the token comes from: FILE_MCP_TOKEN, then hosts.json. */
  async token(host: string): Promise<{ token?: string; source: "env" | "config" | "none"; tokenId?: string }> {
    const env = this.io.env[`${CLI_ENV_PREFIX}_TOKEN`];
    if (env) return { token: env.trim(), source: "env" };
    const entry = (await this.store.readHosts())[host];
    return entry ? { token: entry.token, source: "config", tokenId: entry.tokenId } : { source: "none" };
  }
  async api(): Promise<Api> {
    if (!this.apiInstance) {
      const host = await this.host();
      this.apiInstance = new Api(host, (await this.token(host)).token);
    }
    return this.apiInstance;
  }
  /** Prints data as JSON with --json, otherwise the human text (nothing when empty). */
  out(data: unknown, human: string | (() => string)): void {
    if (this.json) this.io.stdout.write(JSON.stringify(data, null, 2) + "\n");
    else {
      const text = typeof human === "function" ? human() : human;
      if (text) this.io.stdout.write(text.endsWith("\n") ? text : text + "\n");
    }
  }
  /** Diagnostics and progress: stderr. */
  note(text: string): void {
    this.io.stderr.write(text + "\n");
  }
}

export function table(headers: string[], rows: unknown[][]): string {
  const all = [headers, ...rows].map((row) => row.map((c) => clean(c)));
  const widths = headers.map((_, i) => Math.max(...all.map((row) => row[i]?.length ?? 0)));
  return all.map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  ").trimEnd()).join("\n");
}

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "-";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[u]}`;
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return clean(iso);
  return d.toISOString().slice(0, 16).replace("T", " ");
}

/** Progress line on stderr when it is a TTY. */
export class Progress {
  private last = 0;
  private active: boolean;
  constructor(private ctx: Context, private label: string, private total: number | null) {
    this.active = ctx.io.stderrIsTTY && !ctx.json;
  }
  update(done: number, force = false) {
    if (!this.active) return;
    const now = Date.now();
    if (!force && now - this.last < 100) return;
    this.last = now;
    const pct = this.total ? ` ${Math.floor((done / this.total) * 100)}%` : "";
    this.ctx.io.stderr.write(`\r\x1b[K${clean(this.label)}${pct} ${formatBytes(done)}${this.total ? ` / ${formatBytes(this.total)}` : ""}`);
  }
  done() {
    if (this.active) this.ctx.io.stderr.write("\r\x1b[K");
  }
}
