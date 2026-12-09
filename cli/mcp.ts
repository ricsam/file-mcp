/** Escape hatch to the server's /mcp tools: one stateless JSON-RPC POST per call. */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { CLI_NAME } from "../shared/brand";
import { CliError, clean, safeBody, type Api } from "./core";
import { table, type Command, type Context } from "./cli";

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
type Tool = { name: string; title?: string; description?: string; annotations?: { readOnlyHint?: boolean }; inputSchema?: { properties?: Record<string, unknown>; required?: string[] } };
type Block = { type?: string; text?: string; mimeType?: string; data?: string; uri?: string; resource?: { uri?: string; text?: string } };
type ToolResult = { content?: Block[]; structuredContent?: unknown; isError?: boolean };

const pretty = (v: unknown) => JSON.stringify(v ?? null, null, 2).replace(/[\x7f-\x9f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
function text(value: string) {
  try {
    const parsed = JSON.parse(value);
    if (parsed !== null && typeof parsed === "object") return pretty(parsed);
  } catch {}
  return safeBody(value);
}
function render(result: ToolResult) {
  const parts = (result.content ?? []).map((b) => {
    if (b.type === "text") return text(b.text ?? "");
    if (b.type === "resource" && typeof b.resource?.text === "string") return text(b.resource.text);
    if (b.type === "resource_link") return `[resource link ${clean(b.uri)}]`;
    return `[${clean(b.type ?? "unknown")} content${b.mimeType ? ` ${clean(b.mimeType)}` : ""}; --json includes it]`;
  });
  if (!parts.length && result.structuredContent !== undefined) parts.push(pretty(result.structuredContent));
  return parts.join("\n") || "The tool returned no content.";
}
const access = (t: Tool) => (t.annotations?.readOnlyHint ? "read" : "write");
const inputs = (t: Tool) => {
  const req = new Set(t.inputSchema?.required ?? []);
  return Object.keys(t.inputSchema?.properties ?? {}).map((k) => (req.has(k) ? k : `${k}?`)).join(", ") || "none";
};

async function listTools(api: Api): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const r = await api.mcp<{ tools?: Tool[]; nextCursor?: string }>("tools/list", cursor ? { cursor } : {});
    if (!Array.isArray(r.tools)) throw new CliError("Invalid MCP tool list.");
    tools.push(...r.tools);
    if (!r.nextCursor || r.nextCursor === cursor) return tools;
    cursor = r.nextCursor;
  }
  throw new CliError("The MCP tool list did not end after 20 pages.");
}

function toolArguments(raw: string, source: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new CliError(`${source} must be valid JSON.`, 2);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new CliError(`${source} must be a JSON object of tool arguments.`, 2);
  return v as Record<string, unknown>;
}

export const mcpCommands: Command[] = [
  {
    name: "mcp tools",
    summary: "List the server's MCP tools (or describe the named ones)",
    usage: "mcp tools [NAME...]",
    args: [0, 100],
    async run(ctx) {
      for (const n of ctx.args) if (!TOOL_NAME.test(n)) throw new CliError(`Invalid tool name ${clean(n)}.`, 2);
      const tools = await listTools(await ctx.api());
      if (!ctx.args.length) return ctx.out({ tools }, tools.length ? `${table(["NAME", "ACCESS", "INPUTS"], tools.map((t) => [t.name, access(t), inputs(t)]))}\n\nRun ${CLI_NAME} mcp tools NAME for a tool's description and input schema.` : "No MCP tools for this token.");
      const named = ctx.args.map((n) => tools.find((t) => t.name === n) ?? (() => { throw new CliError(`No MCP tool ${clean(n)} for this token (read-only tokens have no write tools).`, 2); })());
      ctx.out({ tools: named }, named.map((t) => [`${clean(t.name)} (${access(t)})`, ...(t.title ? [clean(t.title)] : []), safeBody(t.description ?? ""), "", "Input schema:", pretty(t.inputSchema ?? {})].join("\n")).join("\n\n"));
    },
  },
  {
    name: "mcp call",
    summary: "Call an MCP tool with JSON arguments",
    usage: "mcp call NAME [JSON | --file PATH|-]",
    help: `Prints the tool's text (JSON pretty-printed); --json prints the complete MCP result. Never retried.\n\nExample:\n  ${CLI_NAME} mcp call search '{"query": "roadmap"}'`,
    flags: { file: { type: "string", value: "PATH", desc: "Read the JSON arguments from a file, or - for stdin" } },
    args: [1, 2],
    async run(ctx: Context) {
      const name = ctx.args[0]!;
      if (!TOOL_NAME.test(name)) throw new CliError(`Invalid tool name ${clean(name)}.`, 2);
      const file = ctx.str("file");
      if (file && ctx.args[1] !== undefined) throw new CliError("Use only one of a JSON argument and --file.", 2);
      const input = file
        ? toolArguments(file === "-" ? new TextDecoder().decode(await ctx.io.readStdin()) : await readFile(resolve(ctx.io.cwd, file), "utf8").catch(() => { throw new CliError(`Cannot read ${clean(file)}.`, 2); }), "--file")
        : ctx.args[1] === undefined ? {} : toolArguments(ctx.args[1], "The JSON argument");
      const result = await (await ctx.api()).mcp<ToolResult>("tools/call", { name, arguments: input });
      if (result.isError) {
        if (ctx.json) ctx.out(result, "");
        const message = (result.content ?? []).flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join(" ").trim() || "the tool reported an error";
        throw new CliError(`${name} failed: ${clean(message)}`, 1);
      }
      ctx.out(result, render(result));
    },
  },
];
