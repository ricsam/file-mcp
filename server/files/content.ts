/**
 * Serving stored content: bytes (Range, ETag, safe disposition), text, and folder archives.
 * User files are served from the application origin, so every response carries the headers from
 * internal-docs/architecture.md#serving-user-content.
 */
import { z } from "zod";
import { READ, VIEW, type NodeRow } from "../access";
import { ApiError, type App, type AppC, type AppContext, fail, queryParams } from "../http";
import { type Caller, type Loaded, loadNode, readCaller, requireLevel } from "./guard";
import { looksTextual, servingPlan } from "./mime";
import { intParam, optionalParam } from "./params";
import type { VersionRow } from "./serialize";
import { decodeText } from "./textdetect";
import { subtreeRange } from "./util";
import { ZIP_LIMITS, type ZipSource, zipStream } from "./zip";

export const CONTENT_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";
/** PDF viewers cannot run inside a sandboxed document. */
export const PDF_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";

const encodeRfc5987 = (value: string) => encodeURIComponent(value).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

/** Content-Disposition with an ASCII fallback and the RFC 6266 / 5987 UTF-8 `filename*`. */
export function contentDisposition(type: "inline" | "attachment", filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\%;]/g, "_");
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encodeRfc5987(filename)}`;
}

/** Headers every response with user content (or anything derived from it) must carry. */
export function contentHeaders(sandbox = true): Record<string, string> {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Content-Security-Policy": sandbox ? CONTENT_CSP : PDF_CSP,
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "private, no-cache",
    Vary: "Cookie, Authorization",
  };
}

function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
}

type ParsedRange = { start: number; end: number } | "unsatisfiable" | null;

/** A single byte range ("bytes=a-b", "bytes=a-", "bytes=-n"); null when the header should be ignored. */
export function parseRange(header: string | undefined, size: number): ParsedRange {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  if (size === 0) return null;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  if (start >= size) return "unsatisfiable";
  const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (end < start) return null;
  return { start, end };
}

export interface ServedContent {
  sha256: string;
  size: number;
  mimeType: string;
  name: string;
}

/**
 * Bun's HTTP server has Range handling of its own for responses whose body is file-backed (a BunFile, a slice of one,
 * even `file.stream()`) and whose status is 200: it ignores If-Range, answers 416 for an empty file and appends a second
 * Accept-Ranges header. A body built by hand is left alone, so when a request carries a Range header that we decided
 * not to honour, the whole file goes out through this wrapper and the response is exactly the one we built. The price is
 * that Bun sends such a body chunked, without Content-Length; that only concerns requests with a Range header that was
 * ignored (a resumed download of a file that changed, a multi-range request). Without a Range header the file body is
 * fine and sendfile and Content-Length stay in play, and a 206 is never touched by Bun.
 */
function plainStream(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** Streams a stored blob with conditional-request and Range support. */
export async function serveBlob(c: AppC, ctx: AppContext, content: ServedContent, requested: "inline" | "attachment" | undefined): Promise<Response> {
  const plan = servingPlan(content.mimeType, requested);
  const etag = `"${content.sha256}"`;
  const base = { ...contentHeaders(plan.sandbox), ETag: etag, "Accept-Ranges": "bytes" };
  if (matchesEtag(c.req.header("If-None-Match"), etag)) return new Response(null, { status: 304, headers: base });

  const file = ctx.blobs.file(content.sha256);
  if (!(await file.exists())) {
    console.error(`Blob ${content.sha256} is missing from the store`);
    throw new ApiError("internal", "The stored content is unavailable");
  }
  const headers = { ...base, "Content-Type": plan.contentType, "Content-Disposition": contentDisposition(plan.disposition, content.name) };

  // If-Range: only honour the Range header when the validator still matches.
  const ifRange = c.req.header("If-Range");
  const range = !ifRange || ifRange.trim() === etag ? parseRange(c.req.header("Range"), content.size) : null;
  if (range === "unsatisfiable") return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${content.size}` } });
  if (range) {
    return new Response(file.slice(range.start, range.end + 1), {
      status: 206,
      headers: { ...headers, "Content-Range": `bytes ${range.start}-${range.end}/${content.size}`, "Content-Length": String(range.end - range.start + 1) },
    });
  }
  // The whole file. A 206 needs no such care: Bun leaves responses that already have that status alone.
  const body = c.req.header("Range") === undefined ? file : plainStream(file.stream() as ReadableStream<Uint8Array>);
  return new Response(body, { status: 200, headers: { ...headers, "Content-Length": String(content.size) } });
}

const dispositionParam = z.enum(["inline", "attachment"]).optional();

/** The version of a file addressed by `versionId` (the current one by default); other versions need read access. */
export function versionFor(ctx: AppContext, loaded: Loaded, versionId: string | undefined): VersionRow {
  const { node } = loaded;
  if (node.kind !== "file" || !node.current_version_id) throw fail.invalid("Only files have content");
  const id = versionId ?? node.current_version_id;
  if (id !== node.current_version_id) requireLevel(loaded.access.level, READ, "see old versions");
  const row = ctx.db.query("SELECT * FROM versions WHERE id = ? AND node_id = ?").get(id, node.id) as VersionRow | null;
  if (!row) throw fail.notFound("Version not found");
  return row;
}

/** Reads at most `limit` bytes from the start of a blob. */
async function readPrefix(ctx: AppContext, sha256: string, limit: number): Promise<Uint8Array> {
  return new Uint8Array(await ctx.blobs.file(sha256).slice(0, limit).arrayBuffer());
}

export function registerContentRoutes(app: App, ctx: AppContext) {
  const { db } = ctx;

  app.get("/api/nodes/:id/content", async (c) => {
    const who = readCaller(c);
    const query = queryParams(c, z.object({ versionId: optionalParam, disposition: dispositionParam }));
    const loaded = loadNode(ctx, who, c.req.param("id"), VIEW);
    const version = versionFor(ctx, loaded, query.versionId);
    return serveBlob(c, ctx, { sha256: version.blob_sha256, size: version.size, mimeType: version.mime_type, name: loaded.node.name }, query.disposition);
  });

  app.get("/api/nodes/:id/text", async (c) => {
    const who = readCaller(c);
    const query = queryParams(c, z.object({ versionId: optionalParam, maxBytes: intParam(1, 1024 * 1024, 256 * 1024) }));
    const loaded = loadNode(ctx, who, c.req.param("id"), VIEW);
    const version = versionFor(ctx, loaded, query.versionId);
    const bytes = await readPrefix(ctx, version.blob_sha256, query.maxBytes);
    const truncated = version.size > bytes.length;
    const out = decodeText(bytes, { truncated });
    if (out === null) throw fail.invalid("This file does not contain text", { mimeType: version.mime_type, size: version.size });
    return c.json({ text: out, truncated, mimeType: version.mime_type, size: version.size }, 200, { "Cache-Control": "private, no-cache", "X-Content-Type-Options": "nosniff" });
  });

  app.get("/api/nodes/:id/archive", (c) => {
    const who = readCaller(c);
    const loaded = loadNode(ctx, who, c.req.param("id"), VIEW);
    const { node } = loaded;
    if (node.kind !== "folder") throw fail.invalid("Only folders can be downloaded as an archive");
    const entries = archiveEntries(ctx, who, node);
    const body = zipStream(entries);
    return new Response(body, {
      headers: {
        ...contentHeaders(true),
        "Content-Type": "application/zip",
        "Content-Disposition": contentDisposition("attachment", `${node.name}.zip`),
      },
    });
  });

  function archiveEntries(ctx: AppContext, _who: Caller, folder: NodeRow): ZipSource[] {
    const [lo, hi] = subtreeRange(folder.path);
    // Everything below a folder the caller can view is viewable too (access only widens down the tree).
    const rows = ctx.db
      .query(
        `SELECT n.id, n.parent_id, n.kind, n.name, n.size, n.updated_at, v.blob_sha256 AS sha, v.mime_type AS mime
         FROM nodes n LEFT JOIN versions v ON v.id = n.current_version_id
         WHERE n.path > ? AND n.path < ? AND n.deleted_at IS NULL`,
      )
      .all(lo, hi) as { id: string; parent_id: string; kind: "file" | "folder"; name: string; size: number; updated_at: string; sha: string | null; mime: string | null }[];
    if (rows.length + 1 > ZIP_LIMITS.entries) throw fail.tooLarge(`This folder has more than ${ZIP_LIMITS.entries} items; download it in parts`);
    const total = rows.reduce((sum, r) => sum + (r.kind === "file" ? r.size : 0), 0);
    if (total > ZIP_LIMITS.bytes) throw fail.tooLarge("This folder is larger than 3.9 GB; download it in parts");

    const byId = new Map(rows.map((r) => [r.id, r]));
    const rel = new Map<string, string>();
    const relative = (row: (typeof rows)[number]): string => {
      let known = rel.get(row.id);
      if (known === undefined) {
        const parent = row.parent_id === folder.id ? null : byId.get(row.parent_id);
        known = parent === undefined ? row.name : parent === null ? row.name : `${relative(parent)}/${row.name}`;
        rel.set(row.id, known);
      }
      return known;
    };
    const root = folder.name;
    const sources: ZipSource[] = [{ name: `${root}/`, mtime: new Date(folder.updated_at) }];
    const sorted = rows.map((row) => ({ row, path: relative(row) })).sort((a, b) => (a.path.toLowerCase() < b.path.toLowerCase() ? -1 : a.path.toLowerCase() > b.path.toLowerCase() ? 1 : 0));
    for (const { row, path } of sorted) {
      if (row.kind === "folder") sources.push({ name: `${root}/${path}/`, mtime: new Date(row.updated_at) });
      else if (row.sha) {
        const sha = row.sha;
        sources.push({
          name: `${root}/${path}`,
          mtime: new Date(row.updated_at),
          compress: row.size <= 8 * 1024 * 1024 && looksTextual(row.mime ?? "", row.name),
          open: () => ctx.blobs.file(sha).stream() as unknown as AsyncIterable<Uint8Array>,
        });
      }
    }
    return sources;
  }
}
