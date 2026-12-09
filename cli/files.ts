/** File commands: ls, tree, stat, cat, get, put, write, mkdir, mv, cp, rm, trash, versions, search, sharing and links. */
import { mkdir, readdir, stat as fsStat, lstat } from "node:fs/promises";
import { basename, join, resolve as resolveLocal } from "node:path";
import type {
  FileNode,
  Group,
  NodeDetail,
  SearchResults,
  Share,
  SharedItem,
  TrashItem,
  VersionDiff,
  VersionSummary,
  WriteResult,
  UserSummary,
  ConflictPolicy,
} from "../shared/types";
import { formatVirtualPath, parseVirtualPath } from "../shared/paths";
import { CLI_NAME } from "../shared/brand";
import { CliError, clean, safeBody, type Api } from "./core";
import { formatBytes, formatDate, table, type Command, type Context } from "./cli";
import {
  checkPath,
  containerOf,
  destination,
  displayPath,
  downloadTo,
  listChildren,
  pipeTo,
  resolveFile,
  resolveNode,
  resolvePath,
  resolveSpace,
  tryResolve,
  uploadFile,
  versionByNumber,
  type Container,
} from "./remote";

const kindLabel = (n: FileNode) => (n.kind === "folder" ? "dir" : "file");
const nameOf = (n: FileNode) => (n.kind === "folder" ? `${n.name}/` : n.name);

function longRows(items: FileNode[]) {
  return table(
    ["TYPE", "SIZE", "MODIFIED", "VER", "VISIBILITY", "NAME"],
    items.map((n) => [kindLabel(n), n.kind === "folder" ? `${n.childCount ?? 0} items` : formatBytes(n.size), formatDate(n.updatedAt), n.kind === "file" ? n.versionCount : "", n.effectiveVisibility + (n.shared ? ",shared" : ""), nameOf(n)]),
  );
}

async function containerFor(api: Api, path: string): Promise<Container> {
  return containerOf(await resolvePath(api, path), path);
}

const ls: Command = {
  name: "ls",
  summary: "List a folder, a space, your groups or items shared with you",
  usage: "ls [PATH] [-l] [--all]",
  help: `PATH defaults to /, which lists /me, /groups and /shared.\n\nExamples:\n  ${CLI_NAME} ls /me\n  ${CLI_NAME} ls -l /groups/design/specs\n  ${CLI_NAME} ls id:0b6c…`,
  flags: {
    long: { type: "bool", short: "l", desc: "Long format: type, size, modified, versions, visibility" },
    all: { type: "bool", short: "a", desc: "Fetch every page (default: the first 1000 entries)" },
  },
  args: [0, 1],
  async run(ctx) {
    const api = await ctx.api();
    const path = ctx.args[0] ?? "/";
    const target = await resolvePath(api, path);
    if (target.type === "root") {
      const items = [
        { name: "me", path: "/me", description: "Your files" },
        { name: "groups", path: "/groups", description: "Your groups' spaces" },
        { name: "shared", path: "/shared", description: "Shared with you" },
      ];
      return ctx.out({ path: "/", items }, ctx.bool("long") ? table(["NAME", "DESCRIPTION"], items.map((i) => [`${i.name}/`, i.description])) : items.map((i) => `${i.name}/`).join("\n"));
    }
    if (target.type === "groups") {
      const { groups } = await api.get<{ groups: Group[] }>("/api/groups");
      return ctx.out({ path: "/groups", groups }, ctx.bool("long") ? table(["SLUG", "ROLE", "MEMBERS", "NAME"], groups.map((g) => [`${g.slug}/`, g.myRole ?? "-", g.memberCount, g.name])) : groups.map((g) => `${g.slug}/`).join("\n"));
    }
    if (target.type === "shared") {
      const { items } = await api.get<{ items: SharedItem[] }>("/api/shared");
      return ctx.out(
        { path: "/shared", items },
        ctx.bool("long")
          ? table(["ROLE", "OWNER", "SHARED BY", "LABEL"], items.map((i) => [i.role, i.ownerLabel, i.sharedBy?.name ?? "-", i.node.kind === "folder" ? `${i.label}/` : i.label]))
          : items.map((i) => (i.node.kind === "folder" ? `${i.label}/` : i.label)).join("\n"),
      );
    }
    if (target.type === "node" && target.node.kind === "file") return ctx.out({ path, items: [target.node], nextCursor: null }, ctx.bool("long") ? longRows([target.node]) : target.node.name);
    const listing = await listChildren(api, containerOf(target, path), { all: ctx.bool("all") });
    ctx.out({ path, items: listing.items, nextCursor: listing.nextCursor }, () => {
      const body = ctx.bool("long") ? (listing.items.length ? longRows(listing.items) : "") : listing.items.map(nameOf).join("\n");
      return listing.nextCursor ? `${body}\n… more entries; use --all` : body;
    });
  },
};

interface TreeEntry {
  node: FileNode;
  children?: TreeEntry[];
}
async function buildTree(api: Api, container: Container, depth: number): Promise<TreeEntry[]> {
  const { items } = await listChildren(api, container);
  const out: TreeEntry[] = [];
  for (const node of items) {
    const entry: TreeEntry = { node };
    if (node.kind === "folder" && depth > 1) entry.children = await buildTree(api, { spaceId: node.spaceId, parentId: node.id, path: displayPath(node) }, depth - 1);
    out.push(entry);
  }
  return out;
}
function renderTree(entries: TreeEntry[], prefix = ""): string[] {
  return entries.flatMap((e, i) => {
    const last = i === entries.length - 1;
    const line = `${prefix}${last ? "└── " : "├── "}${clean(nameOf(e.node))}${e.node.kind === "file" ? `  (${formatBytes(e.node.size)})` : ""}`;
    return [line, ...(e.children ? renderTree(e.children, prefix + (last ? "    " : "│   ")) : [])];
  });
}

const tree: Command = {
  name: "tree",
  summary: "Show a folder recursively",
  usage: "tree [PATH] [--depth N]",
  flags: { depth: { type: "string", value: "N", desc: "Maximum depth (default 5)" } },
  args: [0, 1],
  async run(ctx) {
    const api = await ctx.api();
    const path = ctx.args[0] ?? "/me";
    const depth = ctx.int("depth", 1, 100) ?? 5;
    const entries = await buildTree(api, await containerFor(api, path), depth);
    ctx.out({ path, tree: entries }, [clean(path), ...renderTree(entries)].join("\n"));
  },
};

const statCmd: Command = {
  name: "stat",
  summary: "Show details of a file, folder or space",
  usage: "stat PATH",
  args: [1, 1],
  async run(ctx) {
    const api = await ctx.api();
    const target = await resolvePath(api, ctx.args[0]!);
    if (target.type === "space") {
      const s = target.space;
      return ctx.out({ space: s }, table(["FIELD", "VALUE"], [["space", s.name], ["id", s.id], ["kind", s.kind], ["path", s.vpath], ["role", s.role], ["used", formatBytes(s.usedBytes)], ["quota", s.quotaBytes === null ? "unlimited" : formatBytes(s.quotaBytes)]]));
    }
    if (target.type !== "node") return ctx.out({ target }, `${clean(ctx.args[0])}: virtual folder (${target.type})`);
    const detail = await api.get<NodeDetail>(`/api/nodes/${target.node.id}`);
    const n = detail.node;
    const rows: unknown[][] = [
      ["name", n.name],
      ["id", n.id],
      ["type", n.kind],
      ["path", displayPath(n)],
      ...(n.kind === "file" ? [["size", `${formatBytes(n.size)} (${n.size} bytes)`], ["mime type", n.mimeType ?? "-"], ["version", `${n.currentVersion?.number ?? "-"} of ${n.versionCount}`], ["sha256", n.currentVersion?.sha256 ?? "-"]] : [["items", n.childCount ?? 0]]),
      ["visibility", n.visibility === n.effectiveVisibility ? n.visibility : `${n.visibility} (effective: ${n.effectiveVisibility})`],
      ["access", n.access],
      ["shared", n.shared ? "yes" : "no"],
      ["created", `${formatDate(n.createdAt)}${n.createdBy ? ` by ${n.createdBy.name}` : ""}`],
      ["modified", `${formatDate(n.updatedAt)}${n.updatedBy ? ` by ${n.updatedBy.name}` : ""}`],
    ];
    ctx.out(detail, table(["FIELD", "VALUE"], rows));
  },
};

const cat: Command = {
  name: "cat",
  summary: "Print a file's content to stdout",
  usage: "cat PATH [--version N]",
  flags: { version: { type: "string", value: "N", desc: "Print an older version" } },
  args: [1, 1],
  async run(ctx) {
    const api = await ctx.api();
    const node = await resolveFile(api, ctx.args[0]!);
    const v = ctx.str("version");
    const versionId = v ? (await versionByNumber(api, node, v)).id : undefined;
    const res = await api.fetch("GET", `/api/nodes/${node.id}/content`, { query: { versionId, disposition: "attachment" }, timeout: 0, headers: { Accept: "*/*" } });
    await pipeTo(res, (chunk) => ctx.io.stdout.write(chunk));
  },
};

async function isDir(path: string): Promise<boolean> {
  try {
    return (await fsStat(path)).isDirectory();
  } catch {
    return false;
  }
}
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}
function safeLocalName(name: string): string {
  if (!name || name === "." || name === ".." || /[\/\\\x00]/.test(name)) throw new CliError(`Refusing to write unsafe local name ${clean(name)}.`);
  return name;
}

interface Downloaded {
  path: string;
  dest: string;
  size: number;
}

async function downloadNode(ctx: Context, api: Api, node: FileNode, dest: string, versionId?: string): Promise<Downloaded> {
  const res = await api.fetch("GET", `/api/nodes/${node.id}/${versionId ? `versions/${versionId}/content` : "content"}`, { query: { disposition: "attachment" }, timeout: 0, headers: { Accept: "*/*" } });
  const size = await downloadTo(ctx, res, dest, node.name, node.size);
  return { path: displayPath(node), dest, size };
}

async function downloadFolder(ctx: Context, api: Api, folder: FileNode, dest: string, out: Downloaded[]): Promise<void> {
  await mkdir(dest, { recursive: true });
  const { items } = await listChildren(api, { spaceId: folder.spaceId, parentId: folder.id, path: displayPath(folder) });
  for (const child of items) {
    const target = join(dest, safeLocalName(child.name));
    if (child.kind === "folder") await downloadFolder(ctx, api, child, target, out);
    else out.push(await downloadNode(ctx, api, child, target));
  }
}

const get: Command = {
  name: "get",
  summary: "Download files (and folders with -r or --zip)",
  usage: "get PATH [DEST] [-r] [--zip] [--force]",
  help: `DEST defaults to the current directory; "-" writes a file to stdout. An existing local directory receives the item inside it.\nDownloads stream to a temporary file that is renamed into place.\n\nExamples:\n  ${CLI_NAME} get /me/report.pdf\n  ${CLI_NAME} get -r /groups/design/specs ./specs\n  ${CLI_NAME} get --zip /groups/design/specs`,
  flags: {
    recursive: { type: "bool", short: "r", desc: "Download a folder recursively" },
    zip: { type: "bool", desc: "Download a folder as one zip archive" },
    force: { type: "bool", short: "f", desc: "Overwrite existing local files" },
  },
  args: [1, 2],
  async run(ctx) {
    const api = await ctx.api();
    const node = await resolveNode(api, ctx.args[0]!);
    const destArg = ctx.args[1];
    if (destArg === "-") {
      if (node.kind !== "file") throw new CliError("Only files can be written to stdout.", 2);
      const res = await api.fetch("GET", `/api/nodes/${node.id}/content`, { query: { disposition: "attachment" }, timeout: 0, headers: { Accept: "*/*" } });
      return pipeTo(res, (c) => ctx.io.stdout.write(c));
    }
    const base = resolveLocal(ctx.io.cwd, destArg ?? ".");
    const localName = node.kind === "folder" && ctx.bool("zip") ? `${safeLocalName(node.name)}.zip` : safeLocalName(node.name);
    const dest = !destArg || (await isDir(base)) ? join(base, localName) : base;
    const results: Downloaded[] = [];
    if (node.kind === "file" || ctx.bool("zip")) {
      if (!ctx.bool("force") && (await exists(dest))) throw new CliError(`${clean(dest)} exists; use --force to overwrite.`);
      if (node.kind === "file") results.push(await downloadNode(ctx, api, node, dest));
      else {
        const res = await api.fetch("GET", `/api/nodes/${node.id}/archive`, { timeout: 0, headers: { Accept: "application/zip" } });
        results.push({ path: displayPath(node), dest, size: await downloadTo(ctx, res, dest, `${node.name}.zip`, null) });
      }
    } else {
      if (!ctx.bool("recursive")) throw new CliError(`${clean(ctx.args[0])} is a folder; use -r to download it recursively or --zip for an archive.`, 2);
      if (!ctx.bool("force") && (await exists(dest)) && !(await isDir(dest))) throw new CliError(`${clean(dest)} exists and is not a directory.`);
      await downloadFolder(ctx, api, node, dest, results);
    }
    ctx.out({ downloaded: results }, results.map((r) => `${clean(r.path)} -> ${clean(r.dest)} (${formatBytes(r.size)})`).join("\n"));
  },
};

type PutConflict = ConflictPolicy | "skip";
interface PutResult {
  local: string;
  path: string;
  created: boolean;
  version: number | null;
  size: number;
}

class PutRun {
  uploaded: PutResult[] = [];
  skipped: { local: string; path: string }[] = [];
  private names = new Map<string, Set<string>>();
  constructor(private ctx: Context, private api: Api, private policy: PutConflict, private message?: string) {}
  private async existingNames(c: Container): Promise<Set<string>> {
    const key = `${c.spaceId}/${c.parentId}`;
    let set = this.names.get(key);
    if (!set) {
      set = new Set((await listChildren(this.api, c)).items.map((n) => n.name.normalize("NFC").toLowerCase()));
      this.names.set(key, set);
    }
    return set;
  }
  async file(local: string, container: Container, name: string, existing: FileNode | null) {
    const path = `${container.path}/${name}`;
    if (this.policy === "skip" && (existing || (await this.existingNames(container)).has(name.normalize("NFC").toLowerCase()))) {
      this.skipped.push({ local, path });
      if (!this.ctx.json) this.ctx.note(`skipped ${clean(path)} (exists)`);
      return;
    }
    const result: WriteResult = await uploadFile(
      this.ctx,
      this.api,
      { path: local },
      existing && this.policy === "version"
        ? { nodeId: existing.id, message: this.message }
        : { container, name, onConflict: this.policy === "skip" ? "fail" : this.policy, message: this.message },
      name,
    );
    this.uploaded.push({ local, path: displayPath(result.node), created: result.created, version: result.version?.number ?? null, size: result.node.size });
  }
  async dir(local: string, container: Container) {
    const entries = await readdir(local, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(local, entry.name);
      if (entry.isDirectory()) {
        const folder = await mkFolder(this.api, container, entry.name);
        await this.dir(full, { spaceId: folder.spaceId, parentId: folder.id, path: displayPath(folder) });
      } else if (entry.isFile()) await this.file(full, container, entry.name, null);
      else if (!this.ctx.json) this.ctx.note(`skipped ${clean(full)} (not a regular file)`);
    }
  }
}

async function mkFolder(api: Api, container: Container, name: string): Promise<FileNode> {
  const { node } = await api.post<{ node: FileNode }>("/api/folders", { spaceId: container.spaceId, parentId: container.parentId, name, ifExists: "return" });
  return node;
}

/** Creates the folder at a virtual path and any missing parents; returns it. */
async function mkdirP(api: Api, path: string): Promise<FileNode | null> {
  checkPath(path);
  const parsed = parseVirtualPath(path);
  if (!("segments" in parsed)) throw new CliError(`${clean(path)} is not inside a space.`, 2);
  if (parsed.kind === "shared" && parsed.label === null) throw new CliError(`${clean(path)} is not inside a space.`, 2);
  const segments = parsed.segments as string[];
  const base = formatVirtualPath({ ...parsed, segments: [] } as never);
  const container = await containerFor(api, base);
  if (!segments.length) return null;
  const { node } = await api.post<{ node: FileNode }>("/api/folders", { spaceId: container.spaceId, parentId: container.parentId, path: segments.join("/") });
  return node;
}

const conflictFlag = { type: "string" as const, value: "POLICY", desc: "When a file exists: version (default, add a version), rename, fail or skip" };
function policy(ctx: Context, allowed: string[]): string {
  const value = ctx.str("on-conflict") ?? allowed[0]!;
  if (!allowed.includes(value)) throw new CliError(`--on-conflict must be one of ${allowed.join(", ")}.`, 2);
  return value;
}

const put: Command = {
  name: "put",
  summary: "Upload files and directories",
  usage: "put LOCAL... REMOTE [-r] [--on-conflict version|rename|fail|skip] [--message MSG]",
  help: `REMOTE is a folder (the files keep their names) or, for a single file, the target file path.\nAn existing file gets a new version by default. Large files are uploaded in resumable chunks and verified with SHA-256.\nWith -r, a directory is uploaded into REMOTE/<dirname> when REMOTE exists, otherwise REMOTE is created for it.\n\nExamples:\n  ${CLI_NAME} put report.pdf /me/Docs\n  ${CLI_NAME} put notes.md /me/Docs/notes-2026.md --message "January notes"\n  ${CLI_NAME} put -r ./site /groups/web/releases --on-conflict skip`,
  flags: {
    recursive: { type: "bool", short: "r", desc: "Upload directories recursively" },
    "on-conflict": conflictFlag,
    message: { type: "string", short: "m", value: "MSG", desc: "Version message" },
  },
  args: [2, 10_000],
  async run(ctx) {
    const api = await ctx.api();
    const locals = ctx.args.slice(0, -1).map((p) => resolveLocal(ctx.io.cwd, p));
    const remote = checkPath(ctx.args[ctx.args.length - 1]!);
    const run = new PutRun(ctx, api, policy(ctx, ["version", "rename", "fail", "skip"]) as PutConflict, ctx.str("message"));
    const stats = await Promise.all(locals.map(async (l) => {
      try {
        return await fsStat(l);
      } catch {
        throw new CliError(`No such local file: ${clean(l)}`);
      }
    }));
    const target = await tryResolve(api, remote);
    const remoteIsContainer = !!target && (target.type === "space" || (target.type === "node" && target.node.kind === "folder"));
    if (locals.length > 1 && !remoteIsContainer) throw new CliError(`${clean(remote)} must be an existing folder when uploading several items.`, 2);
    for (let i = 0; i < locals.length; i++) {
      const local = locals[i]!;
      if (stats[i]!.isDirectory()) {
        if (!ctx.bool("recursive")) throw new CliError(`${clean(local)} is a directory; use -r.`, 2);
        let container: Container;
        if (remoteIsContainer) {
          const folder = await mkFolder(api, containerOf(target!, remote), basename(local));
          container = { spaceId: folder.spaceId, parentId: folder.id, path: displayPath(folder) };
        } else {
          if (target) throw new CliError(`${clean(remote)} is a file.`, 2);
          const folder = await mkdirP(api, remote);
          container = folder ? { spaceId: folder.spaceId, parentId: folder.id, path: displayPath(folder) } : await containerFor(api, remote);
        }
        await run.dir(local, container);
      } else if (stats[i]!.isFile()) {
        const dest = remoteIsContainer ? { container: containerOf(target!, remote), name: basename(local), existing: null } : await destination(api, remote, basename(local));
        await run.file(local, dest.container, dest.name, dest.existing);
      } else throw new CliError(`${clean(local)} is not a regular file or directory.`, 2);
    }
    ctx.out({ uploaded: run.uploaded, skipped: run.skipped }, run.uploaded.map((u) => `${u.created ? "created" : `version ${u.version}`}  ${clean(u.path)} (${formatBytes(u.size)})`).join("\n"));
  },
};

const write: Command = {
  name: "write",
  summary: "Write stdin to a file (creates it or adds a version)",
  usage: "write PATH [--expected-version VERSION_ID] [--message MSG]",
  help: `Example:\n  echo "hello" | ${CLI_NAME} write /me/notes/hello.txt`,
  flags: {
    "expected-version": { type: "string", value: "ID", desc: "Fail (412) unless this is the current version ID (optimistic concurrency)" },
    message: { type: "string", short: "m", value: "MSG", desc: "Version message" },
  },
  args: [1, 1],
  async run(ctx) {
    const api = await ctx.api();
    const path = checkPath(ctx.args[0]!);
    const bytes = await ctx.io.readStdin();
    const dest = await destination(api, path, null);
    if (dest.existing && dest.existing.kind !== "file") throw new CliError(`${clean(path)} is a folder.`, 2);
    const expected = ctx.str("expected-version");
    if (expected && !dest.existing) throw new CliError(`${clean(path)} does not exist; --expected-version needs an existing file.`, 1);
    const result = await uploadFile(ctx, api, { bytes }, dest.existing ? { nodeId: dest.existing.id, expectedVersionId: expected, message: ctx.str("message") } : { container: dest.container, name: dest.name, onConflict: "version", message: ctx.str("message") }, dest.name);
    ctx.out(result, `${result.created ? "created" : `version ${result.version.number}`}  ${clean(displayPath(result.node))} (${formatBytes(result.node.size)})`);
  },
};

const mkdirCmd: Command = {
  name: "mkdir",
  summary: "Create a folder",
  usage: "mkdir [-p] PATH",
  flags: { parents: { type: "bool", short: "p", desc: "Create missing parents; no error when it exists" } },
  args: [1, 100],
  async run(ctx) {
    const api = await ctx.api();
    const nodes: FileNode[] = [];
    for (const path of ctx.args) {
      checkPath(path);
      if (ctx.bool("parents")) {
        const node = await mkdirP(api, path);
        if (node) nodes.push(node);
        continue;
      }
      if (await tryResolve(api, path)) throw new CliError(`${clean(path)} already exists.`, 1, { status: 409 });
      const dest = await destination(api, path, null);
      const { node } = await api.post<{ node: FileNode }>("/api/folders", { spaceId: dest.container.spaceId, parentId: dest.container.parentId, name: dest.name, ifExists: "fail" });
      nodes.push(node);
    }
    ctx.out({ folders: nodes }, nodes.map((n) => `created ${clean(displayPath(n))}`).join("\n"));
  },
};

function moveCopy(kind: "mv" | "cp"): Command {
  const verb = kind === "mv" ? "move" : "copy";
  return {
    name: kind,
    summary: kind === "mv" ? "Move or rename a file or folder" : "Copy a file or folder (current versions)",
    usage: `${kind} SRC DEST [--on-conflict fail|rename]`,
    help: `DEST is a folder (the item keeps its name) or a new path. Moving to another space needs manage access.\n\nExamples:\n  ${CLI_NAME} ${kind} /me/draft.md /me/Docs/final.md\n  ${CLI_NAME} ${kind} /me/Docs /groups/team`,
    flags: { "on-conflict": { type: "string", value: "POLICY", desc: "fail (default) or rename when the name is taken" } },
    args: [2, 2],
    async run(ctx) {
      const api = await ctx.api();
      const src = await resolveNode(api, ctx.args[0]!);
      const dest = await destination(api, checkPath(ctx.args[1]!), src.name);
      if (dest.existing) {
        if (dest.existing.id === src.id) throw new CliError("Source and destination are the same.", 2);
        throw new CliError(`${clean(ctx.args[1])} already exists.`, 1, { status: 409 });
      }
      const body = { targetSpaceId: dest.container.spaceId, targetParentId: dest.container.parentId, name: dest.name === src.name ? undefined : dest.name, onConflict: policy(ctx, ["fail", "rename"]) };
      const { node } = await api.post<{ node: FileNode }>(`/api/nodes/${src.id}/${verb}`, body);
      ctx.out({ node }, `${kind === "mv" ? "moved" : "copied"} ${clean(ctx.args[0])} -> ${clean(displayPath(node))}`);
    },
  };
}

const rm: Command = {
  name: "rm",
  summary: "Move files or folders to the trash (or delete permanently)",
  usage: "rm PATH... [--permanent]",
  flags: { permanent: { type: "bool", desc: "Delete permanently instead of trashing (needs manage access)" } },
  args: [1, 1000],
  async run(ctx) {
    const api = await ctx.api();
    const removed: { path: string; id: string }[] = [];
    for (const path of ctx.args) {
      const node = await resolveNode(api, path);
      await api.delete(`/api/nodes/${node.id}`, { query: { permanent: ctx.bool("permanent") || undefined } });
      removed.push({ path: displayPath(node), id: node.id });
    }
    ctx.out({ removed, permanent: ctx.bool("permanent") }, removed.map((r) => `${ctx.bool("permanent") ? "deleted" : "trashed"} ${clean(r.path)}`).join("\n"));
  },
};

function nodeIdArg(raw: string): string {
  const id = raw.startsWith("id:") ? raw.slice(3) : raw;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new CliError(`Expected an item ID from ${CLI_NAME} trash ls, got ${clean(raw)}.`, 2);
  return id.toLowerCase();
}

const spaceFlag = { type: "string" as const, value: "SPACE", desc: "Space: /me, /groups/<slug> or a space ID" };
const trash: Command[] = [
  {
    name: "trash ls",
    summary: "List trashed items",
    usage: "trash ls [--space SPACE]",
    flags: { space: spaceFlag },
    args: [0, 0],
    async run(ctx) {
      const api = await ctx.api();
      const space = ctx.str("space");
      const spaceId = space ? (await resolveSpace(api, space)).id : undefined;
      const { items } = await api.get<{ items: TrashItem[] }>("/api/trash", { spaceId });
      ctx.out({ items }, items.length ? table(["ID", "TYPE", "DELETED", "PURGE", "ORIGINAL PATH"], items.map((i) => [i.node.id, kindLabel(i.node), formatDate(i.deletedAt), formatDate(i.purgeAt), i.originalPath])) : "Trash is empty.");
    },
  },
  {
    name: "trash restore",
    summary: "Restore a trashed item to its original folder",
    usage: "trash restore ID",
    args: [1, 1],
    async run(ctx) {
      const api = await ctx.api();
      const { node } = await api.post<{ node: FileNode }>(`/api/trash/${nodeIdArg(ctx.args[0]!)}/restore`);
      ctx.out({ node }, `restored ${clean(displayPath(node))}`);
    },
  },
  {
    name: "trash rm",
    summary: "Permanently delete a trashed item",
    usage: "trash rm ID",
    args: [1, 1],
    async run(ctx) {
      const api = await ctx.api();
      const id = nodeIdArg(ctx.args[0]!);
      await api.delete(`/api/trash/${id}`);
      ctx.out({ deleted: id }, `deleted ${id}`);
    },
  },
  {
    name: "trash empty",
    summary: "Permanently delete everything in a space's trash",
    usage: "trash empty --space SPACE",
    flags: { space: spaceFlag },
    args: [0, 0],
    async run(ctx) {
      const space = ctx.str("space");
      if (!space) throw new CliError("trash empty needs --space (e.g. --space /me).", 2);
      const api = await ctx.api();
      const { id } = await resolveSpace(api, space);
      const result = await api.post<{ deleted: number }>("/api/trash/empty", { spaceId: id });
      ctx.out(result, `deleted ${result.deleted} item(s)`);
    },
  },
];

const versions: Command[] = [
  {
    name: "versions ls",
    summary: "List a file's versions",
    usage: "versions ls PATH",
    args: [1, 1],
    async run(ctx) {
      const api = await ctx.api();
      const node = await resolveFile(api, ctx.args[0]!);
      const { versions } = await api.get<{ versions: VersionSummary[] }>(`/api/nodes/${node.id}/versions`);
      ctx.out(
        { node, versions },
        table(["VER", "SIZE", "CREATED", "BY", "SOURCE", "MESSAGE"], versions.map((v) => [`${v.number}${v.id === node.currentVersion?.id ? "*" : ""}`, formatBytes(v.size), formatDate(v.createdAt), v.createdBy?.name ?? "-", v.source + (v.restoredFrom ? ` of ${v.restoredFrom}` : ""), v.message])),
      );
    },
  },
  {
    name: "versions get",
    summary: "Download an older version",
    usage: "versions get PATH NUMBER [DEST]",
    help: `DEST defaults to "<name> (vN).<ext>" in the current directory; "-" writes to stdout.`,
    flags: { force: { type: "bool", short: "f", desc: "Overwrite an existing local file" } },
    args: [2, 3],
    async run(ctx) {
      const api = await ctx.api();
      const node = await resolveFile(api, ctx.args[0]!);
      const version = await versionByNumber(api, node, ctx.args[1]!);
      if (ctx.args[2] === "-") {
        const res = await api.fetch("GET", `/api/nodes/${node.id}/versions/${version.id}/content`, { timeout: 0, headers: { Accept: "*/*" } });
        return pipeTo(res, (c) => ctx.io.stdout.write(c));
      }
      const dot = node.name.lastIndexOf(".");
      const name = safeLocalName(dot > 0 ? `${node.name.slice(0, dot)} (v${version.number})${node.name.slice(dot)}` : `${node.name} (v${version.number})`);
      const base = resolveLocal(ctx.io.cwd, ctx.args[2] ?? ".");
      const dest = !ctx.args[2] || (await isDir(base)) ? join(base, name) : base;
      if (!ctx.bool("force") && (await exists(dest))) throw new CliError(`${clean(dest)} exists; use --force to overwrite.`);
      const result = await downloadNode(ctx, api, { ...node, size: version.size }, dest, version.id);
      ctx.out({ ...result, version }, `${clean(result.path)} v${version.number} -> ${clean(dest)} (${formatBytes(result.size)})`);
    },
  },
  {
    name: "versions restore",
    summary: "Restore an older version (adds it as a new version)",
    usage: "versions restore PATH NUMBER",
    args: [2, 2],
    async run(ctx) {
      const api = await ctx.api();
      const node = await resolveFile(api, ctx.args[0]!);
      const version = await versionByNumber(api, node, ctx.args[1]!);
      const result = await api.post<WriteResult>(`/api/nodes/${node.id}/versions/${version.id}/restore`);
      ctx.out(result, `restored version ${version.number} as version ${result.version.number} of ${clean(displayPath(result.node))}`);
    },
  },
  {
    name: "versions diff",
    summary: "Show a unified diff between two text versions",
    usage: "versions diff PATH [FROM] [TO]",
    help: "FROM and TO are version numbers; the defaults are the previous and the current version.",
    args: [1, 3],
    async run(ctx) {
      const api = await ctx.api();
      const node = await resolveFile(api, ctx.args[0]!);
      const from = ctx.args[1] ? (await versionByNumber(api, node, ctx.args[1])).id : undefined;
      const to = ctx.args[2] ? (await versionByNumber(api, node, ctx.args[2])).id : undefined;
      const diff = await api.get<VersionDiff>(`/api/nodes/${node.id}/diff`, { from, to });
      ctx.out(diff, safeBody(diff.unified) + (diff.truncated ? "\n… diff truncated" : ""));
    },
  },
];

function snippetText(ctx: Context, parts: { text: string; highlight: boolean }[] | null): string {
  if (!parts) return "";
  const color = ctx.io.stdoutIsTTY && !ctx.io.env.NO_COLOR;
  return parts.map((p) => (p.highlight ? (color ? `\x1b[1;33m${clean(p.text)}\x1b[0m` : `[${clean(p.text)}]`) : clean(p.text))).join("").trim();
}

const search: Command = {
  name: "search",
  summary: "Full-text search over names, content and the names of folders you can see",
  usage: "search QUERY [--in PATH] [--type file|folder] [--mime PREFIX] [--limit N]",
  help: `Words are AND-ed, the last word is prefix-matched, "quoted phrases" match exactly.\n\nExamples:\n  ${CLI_NAME} search "quarterly report" --in /groups/finance\n  ${CLI_NAME} search invoice --type file --mime application/pdf --json`,
  flags: {
    in: { type: "string", value: "PATH", desc: "Search only this space or folder subtree" },
    type: { type: "string", value: "KIND", desc: "file or folder" },
    mime: { type: "string", value: "PREFIX", desc: "MIME type prefix, e.g. image/ or application/pdf" },
    limit: { type: "string", value: "N", desc: "Maximum results, 1–100 (default 20)" },
    cursor: { type: "string", value: "CURSOR", desc: "Continue from nextCursor" },
  },
  args: [1, 1],
  async run(ctx) {
    const api = await ctx.api();
    const type = ctx.str("type");
    if (type && type !== "file" && type !== "folder") throw new CliError("--type must be file or folder.", 2);
    let spaceId: string | undefined, folderId: string | undefined;
    const within = ctx.str("in");
    if (within) {
      const target = await resolvePath(api, within);
      const c = containerOf(target, within);
      spaceId = c.spaceId;
      folderId = c.parentId ?? undefined;
    }
    const results = await api.get<SearchResults>("/api/search", { q: ctx.args[0], spaceId, folderId, kind: type, mimePrefix: ctx.str("mime"), limit: ctx.int("limit", 1, 100), cursor: ctx.str("cursor") });
    ctx.out(results, () => {
      if (!results.hits.length) return "No results.";
      const lines = results.hits.flatMap((h) => {
        const head = `${clean(displayPath(h.node))}${h.node.kind === "folder" ? "/" : ""}  ${h.node.kind === "file" ? formatBytes(h.node.size) : "folder"}  ${formatDate(h.node.updatedAt)}`;
        const snip = snippetText(ctx, h.snippet);
        return snip ? [head, `    ${snip}`] : [head];
      });
      if (results.nextCursor) lines.push(`… more results: --cursor ${results.nextCursor}`);
      return lines.join("\n");
    });
  },
};

/** A user by exact email, handle or ID. */
export async function findUser(api: Api, ref: string): Promise<UserSummary> {
  const needle = ref.replace(/^@/, "").toLowerCase();
  const { users } = await api.get<{ users: UserSummary[] }>("/api/users", { q: needle, limit: 50 });
  const match = users.find((u) => u.id === needle || u.handle.toLowerCase() === needle || u.email?.toLowerCase() === needle);
  if (!match) throw new CliError(`No user with email, handle or ID ${clean(ref)}.${users.length ? ` Did you mean: ${users.slice(0, 5).map((u) => u.email ?? u.handle).join(", ")}?` : ""}`);
  return match;
}

async function findGroup(api: Api, slug: string): Promise<{ id: string; slug: string; name: string }> {
  const { group } = await api.get<{ group: Group }>(`/api/groups/${encodeURIComponent(slug.toLowerCase())}`);
  return group;
}

function principalLabel(s: Share): string {
  return s.principal.type === "user" ? `user ${s.principal.user.email ?? s.principal.user.handle}` : `group ${s.principal.group.slug}`;
}

const share: Command[] = [
  {
    name: "share add",
    summary: "Share a file or folder with a user or group",
    usage: "share add PATH (--user EMAIL|HANDLE | --group SLUG) --role viewer|editor",
    help: `Examples:\n  ${CLI_NAME} share add /me/Docs --user alice@example.com --role editor\n  ${CLI_NAME} share add /me/Docs/plan.md --group design --role viewer`,
    flags: {
      user: { type: "string", value: "USER", desc: "Email, handle or user ID" },
      group: { type: "string", value: "SLUG", desc: "Group slug" },
      role: { type: "string", value: "ROLE", desc: "viewer or editor (default viewer)" },
    },
    args: [1, 1],
    async run(ctx) {
      const role = ctx.str("role") ?? "viewer";
      if (role !== "viewer" && role !== "editor") throw new CliError("--role must be viewer or editor.", 2);
      const user = ctx.str("user"), group = ctx.str("group");
      if (!!user === !!group) throw new CliError("Give exactly one of --user and --group.", 2);
      const api = await ctx.api();
      const node = await resolveNode(api, ctx.args[0]!);
      const principal = user ? { principalType: "user", principalId: (await findUser(api, user)).id } : { principalType: "group", principalId: (await findGroup(api, group!)).id };
      const created = await api.post<Share>(`/api/nodes/${node.id}/shares`, { ...principal, role });
      ctx.out(created, `shared ${clean(displayPath(node))} with ${clean(principalLabel(created))} as ${created.role}`);
    },
  },
  {
    name: "share ls",
    summary: "List the shares of a file or folder (including inherited ones)",
    usage: "share ls PATH",
    args: [1, 1],
    async run(ctx) {
      const api = await ctx.api();
      const node = await resolveNode(api, ctx.args[0]!);
      const data = await api.get<{ shares: Share[]; inherited: (Share & { fromNodeName: string })[] }>(`/api/nodes/${node.id}/shares`);
      ctx.out(data, () => {
        const rows = [...data.shares.map((s) => [s.id, principalLabel(s), s.role, "-"]), ...data.inherited.map((s) => [s.id, principalLabel(s), s.role, s.fromNodeName])];
        return rows.length ? table(["ID", "WITH", "ROLE", "INHERITED FROM"], rows) + `\nvisibility: ${node.effectiveVisibility}` : `Not shared (visibility: ${node.effectiveVisibility}).`;
      });
    },
  },
  {
    name: "share rm",
    summary: "Remove a share",
    usage: "share rm PATH (--user USER | --group SLUG | SHARE_ID)",
    flags: { user: { type: "string", value: "USER", desc: "Email, handle or user ID" }, group: { type: "string", value: "SLUG", desc: "Group slug" } },
    args: [1, 2],
    async run(ctx) {
      const api = await ctx.api();
      const node = await resolveNode(api, ctx.args[0]!);
      const user = ctx.str("user"), group = ctx.str("group"), id = ctx.args[1];
      if ([user, group, id].filter(Boolean).length !== 1) throw new CliError("Give exactly one of --user, --group and SHARE_ID.", 2);
      const { shares } = await api.get<{ shares: Share[] }>(`/api/nodes/${node.id}/shares`);
      let match: Share | undefined;
      if (id) match = shares.find((s) => s.id === id);
      else if (user) {
        const u = await findUser(api, user);
        match = shares.find((s) => s.principal.type === "user" && s.principal.user.id === u.id);
      } else match = shares.find((s) => s.principal.type === "group" && s.principal.group.slug === group!.toLowerCase());
      if (!match) throw new CliError(`No such share on ${clean(displayPath(node))} (inherited shares are removed on the folder they come from).`);
      await api.delete(`/api/shares/${match.id}`);
      ctx.out({ removed: match }, `removed share with ${clean(principalLabel(match))}`);
    },
  },
];

const shared: Command = {
  name: "shared",
  summary: "List items shared with you",
  usage: "shared",
  args: [0, 0],
  async run(ctx) {
    const api = await ctx.api();
    const { items } = await api.get<{ items: SharedItem[] }>("/api/shared");
    ctx.out({ items }, items.length ? table(["PATH", "ROLE", "OWNER", "SHARED BY", "SHARED"], items.map((i) => [`/shared/${i.label}${i.node.kind === "folder" ? "/" : ""}`, i.role, i.ownerLabel, i.sharedBy?.name ?? "-", formatDate(i.sharedAt)])) : "Nothing is shared with you.");
  },
};

const visibility: Command = {
  name: "visibility",
  summary: "Set visibility: private, internal (signed-in users) or public (anyone with the link)",
  usage: "visibility PATH private|internal|public",
  args: [2, 2],
  async run(ctx) {
    const value = ctx.args[1]!;
    if (!["private", "internal", "public"].includes(value)) throw new CliError("Visibility must be private, internal or public.", 2);
    const api = await ctx.api();
    const node = await resolveNode(api, ctx.args[0]!);
    const res = await api.patch<{ node: FileNode }>(`/api/nodes/${node.id}`, { visibility: value });
    ctx.out(res, `${clean(displayPath(res.node))}: ${res.node.visibility}${res.node.effectiveVisibility !== res.node.visibility ? ` (effective: ${res.node.effectiveVisibility})` : ""}`);
  },
};

const link: Command = {
  name: "link",
  summary: "Print the web app, public and download URLs of an item",
  usage: "link PATH",
  args: [1, 1],
  async run(ctx) {
    const api = await ctx.api();
    const node = await resolveNode(api, ctx.args[0]!);
    const links = {
      app: `${api.host}/f/${node.id}`,
      public: node.effectiveVisibility === "public" ? `${api.host}/p/${node.id}` : null,
      download: node.kind === "file" ? `${api.host}/api/nodes/${node.id}/content?disposition=attachment` : `${api.host}/api/nodes/${node.id}/archive`,
      visibility: node.effectiveVisibility,
    };
    ctx.out(links, table(["LINK", "URL"], [["app", links.app], ["public", links.public ?? `(not public; ${CLI_NAME} visibility PATH public)`], ["download", links.download]]));
  },
};

export const fileCommands: Command[] = [ls, tree, statCmd, cat, get, put, write, mkdirCmd, moveCopy("mv"), moveCopy("cp"), rm, ...trash, ...versions, search, ...share, shared, visibility, link];
