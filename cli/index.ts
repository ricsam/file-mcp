/** Entry point: `bun cli/index.ts …` from source; cli/npm-entry.ts for the Node bundle. */
import { spawn } from "node:child_process";
import { CLI_ENV_PREFIX, CLI_NAME, PRODUCT_NAME } from "../shared/brand";
import { accountCommands } from "./account";
import { Context, GLOBAL_FLAGS, parseArgs, type Command, type FlagSpec, type IO } from "./cli";
import { CliError, clean, VERSION } from "./core";
import { fileCommands } from "./files";
import { mcpCommands } from "./mcp";

export const commands: Command[] = [...accountCommands, ...fileCommands, ...mcpCommands];
const byName = new Map(commands.map((c) => [c.name, c]));
const groupNames = new Set(commands.filter((c) => c.name.includes(" ")).flatMap((c) => {
  const words = c.name.split(" ");
  return words.slice(0, -1).map((_, i) => words.slice(0, i + 1).join(" "));
}));

const SECTIONS: [string, string[]][] = [
  ["Sign-in", ["auth config", "auth login", "auth logout", "auth status", "whoami", "tokens ls", "tokens create", "tokens revoke"]],
  ["Files", ["ls", "tree", "stat", "cat", "get", "put", "write", "mkdir", "mv", "cp", "rm", "search"]],
  ["Trash and versions", ["trash ls", "trash restore", "trash rm", "trash empty", "versions ls", "versions get", "versions restore", "versions diff"]],
  ["Sharing", ["share add", "share ls", "share rm", "shared", "visibility", "link"]],
  ["Groups and users", ["groups ls", "groups create", "groups show", "groups add-member", "groups set-role", "groups remove-member", "groups leave", "groups delete", "users search"]],
  ["Administration", commands.filter((c) => c.name.startsWith("admin ")).map((c) => c.name)],
  ["MCP", ["mcp tools", "mcp call"]],
];

function flagLines(flags: Record<string, FlagSpec>): string[] {
  return Object.entries(flags).map(([name, spec]) => {
    const left = `${spec.short ? `-${spec.short}, ` : "    "}--${name}${spec.type === "bool" ? "" : ` ${spec.value ?? "VALUE"}`}`;
    return `  ${left.padEnd(30)} ${spec.desc}`;
  });
}

export function mainHelp(): string {
  const width = Math.max(...commands.map((c) => c.name.length)) + 2;
  return [
    `${CLI_NAME} ${VERSION}: the ${PRODUCT_NAME} command line for people and AI agents.`,
    "",
    `Usage: ${CLI_NAME} <command> [options]`,
    "",
    ...SECTIONS.flatMap(([title, names]) => [`${title}:`, ...names.map((n) => `  ${n.padEnd(width)}${byName.get(n)!.summary}`), ""]),
    "Paths: /me/…, /groups/<slug>/…, /shared/<label>/…, id:<uuid>[/…]; ~ is /me.",
    "",
    "Global options:",
    ...flagLines(GLOBAL_FLAGS),
    "  -V, --version                  Print the version",
    "",
    `Environment: ${CLI_ENV_PREFIX}_HOST, ${CLI_ENV_PREFIX}_TOKEN, ${CLI_ENV_PREFIX}_CONFIG_DIR (default $XDG_CONFIG_HOME/${CLI_NAME} or ~/.config/${CLI_NAME}).`,
    "Exit codes: 0 ok, 1 error, 2 usage, 4 authentication.",
    `Run ${CLI_NAME} <command> --help for a command's options.`,
  ].join("\n");
}

export function commandHelp(c: Command): string {
  return [
    `Usage: ${CLI_NAME} ${c.usage}`,
    "",
    c.summary + ".",
    ...(c.help ? ["", c.help] : []),
    "",
    "Options:",
    ...flagLines({ ...(c.flags ?? {}), ...GLOBAL_FLAGS }),
  ].join("\n");
}

function groupHelp(group: string): string {
  const subs = commands.filter((c) => c.name.startsWith(group + " "));
  const width = Math.max(...subs.map((c) => c.name.length)) + 2;
  return [`Usage: ${CLI_NAME} ${group} <command>`, "", ...subs.map((c) => `  ${c.name.padEnd(width)}${c.summary}`), "", `Run ${CLI_NAME} ${group} <command> --help for options.`].join("\n");
}

/** Finds the command among the leading words (global options may come first). */
function locate(argv: string[]): { command?: Command; group?: string; rest: string[] } {
  const words: number[] = [];
  for (let i = 0; i < argv.length && words.length < 3; i++) {
    const a = argv[i]!;
    if (a === "--host") {
      i++;
      continue;
    }
    if (a.startsWith("-")) {
      if (a === "--json" || a.startsWith("--host=") || a === "--help" || a === "-h") continue;
      break;
    }
    words.push(i);
  }
  for (let n = words.length; n > 0; n--) {
    const name = words.slice(0, n).map((i) => argv[i]).join(" ");
    const command = byName.get(name);
    if (command) return { command, rest: argv.filter((_, i) => !words.slice(0, n).includes(i)) };
  }
  for (let n = words.length; n > 0; n--) {
    const name = words.slice(0, n).map((i) => argv[i]).join(" ");
    if (groupNames.has(name)) return { group: name, rest: argv.filter((_, i) => !words.slice(0, n).includes(i)) };
  }
  return { rest: argv };
}

/** Runs one command; returns the exit code. Never throws. */
export async function main(argv: string[], io: IO = nodeIO()): Promise<number> {
  const print = (text: string) => io.stdout.write(text + "\n");
  try {
    if (argv[0] === "--version" || argv[0] === "-V" || argv[0] === "version") {
      print(argv.includes("--json") ? JSON.stringify({ version: VERSION }) : `${CLI_NAME} ${VERSION}`);
      return 0;
    }
    if (argv[0] === "help") {
      const { command, group } = locate(argv.slice(1));
      print(command ? commandHelp(command) : group ? groupHelp(group) : mainHelp());
      return 0;
    }
    const { command, group, rest } = locate(argv);
    if (!command) {
      const help = argv.length === 0 || argv.includes("--help") || argv.includes("-h");
      if (group) {
        (help ? io.stdout : io.stderr).write(groupHelp(group) + "\n");
        return help ? 0 : 2;
      }
      if (help) {
        print(mainHelp());
        return 0;
      }
      const unknown = argv.find((a) => !a.startsWith("-")) ?? argv[0];
      io.stderr.write(`${CLI_NAME}: unknown command ${clean(unknown)}. Run ${CLI_NAME} --help.\n`);
      return 2;
    }
    const { args, flags } = parseArgs(rest, command.flags ?? {});
    if (flags.help) {
      print(commandHelp(command));
      return 0;
    }
    const [min, max] = command.args ?? [0, 0];
    if (args.length < min || args.length > max) throw new CliError(`Usage: ${CLI_NAME} ${command.usage}`, 2);
    await command.run(new Context(io, command, args, flags));
    return 0;
  } catch (e) {
    if (e instanceof CliError) {
      if (e.message) io.stderr.write(`${CLI_NAME}: ${clean(e.message)}\n`);
      return e.code;
    }
    const code = (e as NodeJS.ErrnoException)?.code;
    io.stderr.write(`${CLI_NAME}: ${clean((e as Error)?.message ?? "Operation failed.")}${code ? ` (${code})` : ""}\n`);
    return 1;
  }
}

export function nodeIO(): IO {
  return {
    stdout: { write: (c) => writeAndWait(process.stdout, c) },
    stderr: { write: (c) => process.stderr.write(c) },
    async readStdin() {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      return new Uint8Array(Buffer.concat(chunks));
    },
    env: process.env,
    stdoutIsTTY: !!process.stdout.isTTY,
    stderrIsTTY: !!process.stderr.isTTY,
    stdinIsTTY: !!process.stdin.isTTY,
    cwd: process.cwd(),
    openBrowser(url) {
      const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
      try {
        const child = spawn(cmd as string, args as string[], { stdio: "ignore", detached: true, shell: false });
        child.on("error", () => {});
        child.unref();
      } catch {}
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

/** Respects backpressure so large downloads to stdout do not buffer in memory. */
function writeAndWait(stream: NodeJS.WriteStream, chunk: string | Uint8Array): Promise<void> | void {
  if (stream.write(chunk)) return;
  return new Promise((r) => stream.once("drain", () => r()));
}

export async function run(argv = process.argv.slice(2)): Promise<void> {
  process.stdout.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code === "EPIPE") process.exit(0);
  });
  process.exitCode = await main(argv);
}

// The npm bundle defines FILE_MCP_BUNDLE and runs through npm-entry.ts instead (Node ≥ 24 also sets import.meta.main).
declare const FILE_MCP_BUNDLE: boolean | undefined;
if (typeof FILE_MCP_BUNDLE === "undefined" && (import.meta as { main?: boolean }).main) await run();
