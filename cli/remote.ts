/** Resolving virtual paths and moving bytes: listings, downloads to disk, simple and resumable uploads. */
import { createHash, randomUUID } from "node:crypto";
import { open, readFile, rename, unlink, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { FileNode, Listing, ResolvedTarget, SpaceSummary, UploadSession, VersionSummary, WriteResult, ConflictPolicy } from "../shared/types";
import { PathError, parseVirtualPath, splitParent } from "../shared/paths";
import { CLI_NAME } from "../shared/brand";
import type { Api } from "./core";
import { CliError, clean } from "./core";
import { Progress, type Context } from "./cli";

export interface ServerConfig {
  productName: string;
  version: string;
  maxUploadBytes: number;
  uploadChunkBytes: number;
  maxSimpleUploadBytes: number;
  allowPublicSharing: boolean;
  [key: string]: unknown;
}

export function checkPath(path: string): string {
  try {
    parseVirtualPath(path);
  } catch (e) {
    if (e instanceof PathError) throw new CliError(e.message, 2);
    throw e;
  }
  return path;
}

export async function resolvePath(api: Api, path: string): Promise<ResolvedTarget> {
  checkPath(path);
  const res = await api.get<{ target: ResolvedTarget }>("/api/resolve", { path });
  return res.target;
}

/** Resolves a path; null when nothing exists there. */
export async function tryResolve(api: Api, path: string): Promise<ResolvedTarget | null> {
  try {
    return await resolvePath(api, path);
  } catch (e) {
    if (e instanceof CliError && e.extra.status === 404) return null;
    throw e;
  }
}

export async function resolveNode(api: Api, path: string): Promise<FileNode> {
  const target = await resolvePath(api, path);
  if (target.type !== "node") throw new CliError(`${clean(path)} is not a file or folder.`, 2);
  return target.node;
}

export async function resolveFile(api: Api, path: string): Promise<FileNode> {
  const node = await resolveNode(api, path);
  if (node.kind !== "file") throw new CliError(`${clean(path)} is a folder.`, 2);
  return node;
}

export interface Container {
  spaceId: string;
  parentId: string | null;
  /** Display path. */
  path: string;
}

export function containerOf(target: ResolvedTarget, path: string): Container {
  if (target.type === "space") return { spaceId: target.space.id, parentId: null, path: target.space.vpath };
  if (target.type === "node" && target.node.kind === "folder") return { spaceId: target.node.spaceId, parentId: target.node.id, path: target.node.vpath ?? `id:${target.node.id}` };
  if (target.type === "node") throw new CliError(`${clean(path)} is a file, not a folder.`, 2);
  throw new CliError(`${clean(path)} is not inside a space; use /me/…, /groups/<slug>/…, /shared/<label>/… or id:<uuid>.`, 2);
}

/** Resolves a space by virtual path (/me, /groups/x) or space ID. */
export async function resolveSpace(api: Api, ref: string): Promise<SpaceSummary> {
  if (/^[0-9a-f-]{36}$/i.test(ref)) return api.get<SpaceSummary>(`/api/spaces/${ref}`);
  const target = await resolvePath(api, ref);
  if (target.type !== "space") throw new CliError(`${clean(ref)} is not a space; use /me or /groups/<slug>.`, 2);
  return target.space;
}

/**
 * Where a write to `remote` goes. An existing folder/space receives `defaultName` inside it; an existing file is the target itself;
 * a missing path names a new entry in its (existing) parent.
 */
export async function destination(api: Api, remote: string, defaultName: string | null): Promise<{ container: Container; name: string; existing: FileNode | null }> {
  const target = await tryResolve(api, remote);
  if (target && (target.type === "space" || (target.type === "node" && target.node.kind === "folder"))) {
    if (defaultName === null) throw new CliError(`${clean(remote)} is a folder; give a file path.`, 2);
    return { container: containerOf(target, remote), name: defaultName, existing: null };
  }
  if (target && target.type === "node") {
    const node = target.node;
    return { container: { spaceId: node.spaceId, parentId: node.parentId, path: node.vpath ?? "" }, name: node.name, existing: node };
  }
  if (target) throw new CliError(`${clean(remote)} is not inside a space.`, 2);
  let parent: string, name: string;
  try {
    [parent, name] = splitParent(remote);
  } catch (e) {
    if (e instanceof PathError) throw new CliError(e.message, 2);
    throw e;
  }
  const parentTarget = await tryResolve(api, parent);
  if (!parentTarget) throw new CliError(`No such folder: ${clean(parent)}. Create it with ${CLI_NAME} mkdir -p.`, 1);
  return { container: containerOf(parentTarget, parent), name, existing: null };
}

/** Every child of a space root or folder (or the first page unless all). */
export async function listChildren(api: Api, container: Container, options: { all?: boolean; limit?: number; sort?: string; order?: string } = {}): Promise<Listing> {
  const base = container.parentId ? `/api/nodes/${container.parentId}/children` : `/api/spaces/${container.spaceId}/children`;
  const items: FileNode[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page: Listing = await api.get<Listing>(base, { limit: options.limit ?? 1000, cursor, sort: options.sort, order: options.order });
    items.push(...page.items);
    cursor = page.nextCursor;
    if (!cursor || options.all === false) break;
  }
  return { items, nextCursor: cursor };
}

let cachedConfig: Map<string, ServerConfig> = new Map();
export async function serverConfig(api: Api): Promise<ServerConfig> {
  let config = cachedConfig.get(api.host);
  if (!config) {
    config = await api.get<ServerConfig>("/api/config", undefined, { anonymous: true });
    cachedConfig.set(api.host, config);
  }
  return config;
}

/** Version number → version, for `--version N` arguments. */
export async function versionByNumber(api: Api, node: FileNode, number: string): Promise<VersionSummary> {
  if (!/^\d+$/.test(number)) throw new CliError(`Expected a version number, got ${clean(number)}.`, 2);
  const { versions } = await api.get<{ versions: VersionSummary[] }>(`/api/nodes/${node.id}/versions`);
  const version = versions.find((v) => v.number === Number(number));
  if (!version) throw new CliError(`${clean(node.name)} has no version ${number} (versions: ${versions.map((v) => v.number).join(", ")}).`, 1);
  return version;
}

/** Streams a response body to a file: writes a temporary file in the same folder, then renames it into place. */
export async function downloadTo(ctx: Context, response: Response, dest: string, label: string, expectedSize: number | null): Promise<number> {
  const temp = join(dirname(dest), `.${basename(dest)}.${randomUUID().slice(0, 8)}.part`);
  const file = await open(temp, "wx", 0o644);
  const total = Number(response.headers.get("content-length")) || expectedSize;
  const progress = new Progress(ctx, label, total || null);
  let done = 0;
  try {
    try {
      if (response.body) {
        const reader = response.body.getReader();
        for (;;) {
          const { done: end, value } = await reader.read();
          if (end) break;
          await file.write(value);
          done += value.byteLength;
          progress.update(done);
        }
      }
      await file.sync();
    } finally {
      await file.close();
      progress.done();
    }
    await rename(temp, dest);
  } catch (e) {
    await unlink(temp).catch(() => {});
    if (e instanceof CliError) throw e;
    throw new CliError(`Download of ${clean(label)} failed: ${clean((e as Error).message)}`);
  }
  return done;
}

/** Streams a response body to a writer (stdout). */
export async function pipeTo(response: Response, write: (chunk: Uint8Array) => unknown): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    await write(value);
  }
}

const MIME: Record<string, string> = {
  txt: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv", tsv: "text/tab-separated-values", html: "text/html", htm: "text/html",
  css: "text/css", js: "text/javascript", mjs: "text/javascript", ts: "text/x-typescript", tsx: "text/x-typescript", jsx: "text/javascript",
  json: "application/json", xml: "application/xml", yaml: "application/yaml", yml: "application/yaml", toml: "application/toml",
  py: "text/x-python", rb: "text/x-ruby", go: "text/x-go", rs: "text/x-rust", java: "text/x-java", c: "text/x-c", h: "text/x-c", cpp: "text/x-c++",
  sh: "application/x-sh", sql: "application/sql", log: "text/plain", ini: "text/plain", env: "text/plain",
  pdf: "application/pdf", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", avif: "image/avif", ico: "image/x-icon",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
};
export function mimeType(name: string): string {
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  return MIME[ext] ?? "application/octet-stream";
}

export interface UploadTarget {
  container?: Container;
  name?: string;
  /** Existing file: adds a version. */
  nodeId?: string;
  onConflict?: ConflictPolicy;
  message?: string;
  expectedVersionId?: string;
}

/** Uploads a local file (or in-memory bytes), choosing a single request or a resumable chunked upload by size. Verifies sha256. */
export async function uploadFile(ctx: Context, api: Api, source: { path: string } | { bytes: Uint8Array }, target: UploadTarget, label: string): Promise<WriteResult> {
  const config = await serverConfig(api);
  const size = "bytes" in source ? source.bytes.byteLength : (await stat(source.path)).size;
  const name = target.name ?? label;
  const type = mimeType(name);
  if (size > config.maxUploadBytes) throw new CliError(`${clean(label)} is larger than the server's upload limit.`, 1);
  const progress = new Progress(ctx, label, size);
  try {
    if (size <= config.maxSimpleUploadBytes) {
      const bytes = "bytes" in source ? source.bytes : new Uint8Array(await readAll(source.path));
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      progress.update(0, true);
      const query = { message: target.message, expectedVersionId: target.expectedVersionId };
      const result = target.nodeId
        ? await api.json<WriteResult>("PUT", `/api/nodes/${target.nodeId}/content`, { raw: bytes, contentType: type, query, timeout: 0 })
        : await api.json<WriteResult>("POST", "/api/files", {
            raw: bytes,
            contentType: type,
            timeout: 0,
            query: { spaceId: target.container!.spaceId, parentId: target.container!.parentId ?? undefined, name, onConflict: target.onConflict, ...query },
          });
      if (result.version?.sha256 && result.version.sha256 !== sha256) throw new CliError(`Checksum mismatch after uploading ${clean(label)}.`);
      return result;
    }
    const session = await api.post<UploadSession>(
      "/api/uploads",
      target.nodeId
        ? { nodeId: target.nodeId, size, mimeType: type, expectedVersionId: target.expectedVersionId, message: target.message }
        : { spaceId: target.container!.spaceId, parentId: target.container!.parentId, name, size, mimeType: type, onConflict: target.onConflict, message: target.message },
    );
    const hash = createHash("sha256");
    const chunkSize = session.chunkSize;
    const file = "path" in source ? await open(source.path, "r") : null;
    try {
      let offset = 0;
      let index = 0;
      const buffer = new Uint8Array(chunkSize);
      while (offset < size) {
        const length = Math.min(chunkSize, size - offset);
        let chunk: Uint8Array;
        if (file) {
          let read = 0;
          while (read < length) {
            const r = await file.read(buffer, read, length - read, offset + read);
            if (r.bytesRead === 0) throw new CliError(`${clean(label)} changed while uploading.`);
            read += r.bytesRead;
          }
          chunk = buffer.subarray(0, length);
        } else chunk = (source as { bytes: Uint8Array }).bytes.subarray(offset, offset + length);
        hash.update(chunk);
        await api.json("PUT", `/api/uploads/${session.id}/chunks/${index}`, { raw: chunk, timeout: 0 });
        offset += length;
        index++;
        progress.update(offset);
      }
    } catch (e) {
      await api.delete(`/api/uploads/${session.id}`).catch(() => {});
      throw e;
    } finally {
      await file?.close();
    }
    return await api.post<WriteResult>(`/api/uploads/${session.id}/complete`, { sha256: hash.digest("hex") }, { timeout: 0 });
  } finally {
    progress.done();
  }
}

function readAll(path: string): Promise<Buffer> {
  return readFile(path);
}

export function displayPath(node: FileNode): string {
  return node.vpath ?? `id:${node.id}`;
}
