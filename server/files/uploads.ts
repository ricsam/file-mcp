/**
 * Uploading content: single-request uploads (POST /api/files, PUT /api/nodes/:id/content) and resumable chunked
 * uploads (/api/uploads). Bytes stream into the content-addressed blob store (or, for resumable uploads, into
 * DATA_DIR/uploads/<id> first); the version row is committed in one transaction afterwards.
 */
import { link, copyFile, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { UploadSession, WriteResult } from "../../shared/types";
import { WRITE } from "../access";
import type { StoredBlob } from "../blobs";
import { now } from "../db";
import { ApiError, type App, type AppC, type AppContext, fail, jsonBody, queryParams } from "../http";
import { getInstanceSettings } from "../settings-core";
import { type UserCaller, loadNode, resolveParent, userCaller, writeCaller } from "./guard";
import { resolveMime } from "./mime";
import { conflictPolicy, messageText, optionalParam } from "./params";
import { assertQuota } from "./quota";
import { filesRuntime } from "./runtime";
import { Presenter } from "./serialize";
import { validName } from "./tree";
import { type CommitResult, commitWrite, precheckWrite } from "./writes";

const DAY = 24 * 60 * 60 * 1000;
const MAX_ACTIVE_UPLOADS = 100;

export interface UploadRow {
  id: string;
  user_id: string;
  space_id: string;
  parent_id: string | null;
  node_id: string | null;
  name: string;
  size: number;
  mime_type: string | null;
  chunk_size: number;
  received_bytes: number;
  next_chunk: number;
  on_conflict: "version" | "rename" | "fail";
  expected_version_id: string | null;
  message: string;
  created_at: string;
  expires_at: string;
}

export const uploadsDir = (ctx: AppContext) => join(ctx.config.dataDir, "uploads");
export const uploadPath = (ctx: AppContext, id: string) => join(uploadsDir(ctx), id);

export function uploadDto(row: UploadRow): UploadSession {
  return { id: row.id, chunkSize: row.chunk_size, size: row.size, receivedBytes: row.received_bytes, nextChunk: row.next_chunk, expiresAt: row.expires_at };
}

/** The largest single file the instance accepts. */
function maxUploadBytes(ctx: AppContext): number {
  return getInstanceSettings(ctx.db).maxUploadBytes;
}

/** Parses the Content-Length header; null when absent or malformed. */
function declaredLength(c: AppC): number | null {
  const raw = c.req.header("Content-Length");
  return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : null;
}

/** Reads the request body into the blob store (pinned; the caller releases it), enforcing the single-request limit. */
async function storeBody(c: AppC, ctx: AppContext): Promise<StoredBlob> {
  const limit = Math.min(ctx.config.maxSimpleUploadBytes, maxUploadBytes(ctx));
  const declared = declaredLength(c);
  if (declared !== null && declared > limit) {
    if (declared > maxUploadBytes(ctx)) throw fail.tooLarge(`The file is larger than the ${maxUploadBytes(ctx)} byte upload limit`);
    throw fail.tooLarge(`Files over ${ctx.config.maxSimpleUploadBytes} bytes must be uploaded with resumable uploads (POST /api/uploads)`);
  }
  try {
    return await ctx.blobs.put(c.req.raw.body, { maxBytes: limit });
  } catch (error) {
    if (error instanceof ApiError && error.code === "payload_too_large" && limit === ctx.config.maxSimpleUploadBytes && limit < maxUploadBytes(ctx))
      throw fail.tooLarge(`Files over ${ctx.config.maxSimpleUploadBytes} bytes must be uploaded with resumable uploads (POST /api/uploads)`);
    throw error;
  }
}

async function writeResult(presenter: Presenter, result: CommitResult): Promise<WriteResult> {
  return { node: presenter.nodeFor(result.node, result.space), version: presenter.version(result.version), created: result.created };
}

/** Parses an If-Match header into a content hash ("*" matches any existing file). */
function ifMatch(c: AppC): string | null {
  const raw = c.req.header("If-Match");
  if (!raw) return null;
  const first = raw.split(",")[0]!.trim();
  if (first === "*") return "*";
  const m = /^(?:W\/)?"?([0-9a-f]{64})"?$/i.exec(first);
  if (!m) throw fail.precondition("If-Match must be the ETag of the current content");
  return m[1]!.toLowerCase();
}

export function registerUploadRoutes(app: App, ctx: AppContext) {
  const { db } = ctx;

  // -- single request ------------------------------------------------------------------------------------------

  app.post("/api/files", async (c) => {
    const who = writeCaller(c);
    const q = queryParams(
      c,
      z.object({
        spaceId: optionalParam,
        parentId: optionalParam,
        name: z.string().min(1),
        onConflict: conflictPolicy.optional().default("version"),
        message: messageText.optional().default(""),
        expectedVersionId: optionalParam,
      }),
    );
    const name = validName(q.name);
    const target = resolveParent(ctx, who, q.spaceId, q.parentId, WRITE, "upload files here");
    precheckWrite(db, { space: target.space, parent: target.parent, name, onConflict: q.onConflict, expectedVersionId: q.expectedVersionId });
    const declared = declaredLength(c);
    if (declared !== null) assertQuota(db, target.space.id, declared);
    const mime = resolveMime(c.req.header("Content-Type"), name);

    const blob = await storeBody(c, ctx);
    try {
      const result = commitWrite(db, {
        userId: who.userId,
        spaceId: target.space.id,
        parentId: target.parent?.id ?? null,
        name,
        onConflict: q.onConflict,
        expectedVersionId: q.expectedVersionId ?? null,
        blob,
        mime,
        message: q.message,
        source: "upload",
      });
      filesRuntime(ctx).indexer.kick();
      return c.json(await writeResult(new Presenter(ctx, who), result), result.created ? 201 : 200);
    } finally {
      ctx.blobs.release(blob.sha256);
    }
  });

  app.put("/api/nodes/:id/content", async (c) => {
    const who = writeCaller(c);
    const q = queryParams(c, z.object({ message: messageText.optional().default(""), expectedVersionId: optionalParam }));
    const loaded = loadNode(ctx, who, c.req.param("id"), WRITE, { what: "change this file" });
    if (loaded.node.kind !== "file") throw fail.invalid("Content can only be written to files");
    const expectedSha256 = ifMatch(c);
    if (q.expectedVersionId && loaded.node.current_version_id !== q.expectedVersionId) throw fail.precondition("The file was changed by someone else", { currentVersionId: loaded.node.current_version_id });
    const declared = declaredLength(c);
    if (declared !== null) assertQuota(db, loaded.space.id, declared);
    const mime = resolveMime(c.req.header("Content-Type"), loaded.node.name, loaded.node.mime_type);

    const blob = await storeBody(c, ctx);
    try {
      const result = commitWrite(db, {
        userId: who.userId,
        spaceId: loaded.space.id,
        parentId: loaded.node.parent_id,
        nodeId: loaded.node.id,
        onConflict: "version",
        expectedVersionId: q.expectedVersionId ?? null,
        expectedSha256,
        blob,
        mime,
        message: q.message,
        source: "edit",
      });
      filesRuntime(ctx).indexer.kick();
      return c.json(await writeResult(new Presenter(ctx, who), result));
    } finally {
      ctx.blobs.release(blob.sha256);
    }
  });

  // -- resumable uploads ---------------------------------------------------------------------------------------

  const createBody = z
    .object({
      spaceId: z.string().optional(),
      parentId: z.string().nullable().optional(),
      name: z.string().optional(),
      nodeId: z.string().optional(),
      size: z.number().int().min(0),
      mimeType: z.string().max(255).optional(),
      onConflict: conflictPolicy.optional(),
      expectedVersionId: z.string().nullable().optional(),
      message: messageText.optional(),
    })
    .refine((b) => (b.nodeId === undefined) !== (b.name === undefined), "Provide either nodeId (a new version) or spaceId, parentId and name (a new file)");

  function loadUpload(who: UserCaller, id: string): UploadRow {
    const row = db.query("SELECT * FROM uploads WHERE id = ? AND user_id = ?").get(id, who.userId) as UploadRow | null;
    if (!row || row.expires_at <= now()) throw fail.notFound("Upload not found or expired");
    return row;
  }

  async function discardUpload(id: string) {
    db.query("DELETE FROM uploads WHERE id = ?").run(id);
    await rm(uploadPath(ctx, id), { force: true });
  }

  app.post("/api/uploads", async (c) => {
    const who = writeCaller(c);
    const body = await jsonBody(c, createBody);
    const limit = maxUploadBytes(ctx);
    if (body.size > limit) throw fail.tooLarge(`The file is larger than the ${limit} byte upload limit`);

    let spaceId: string;
    let parentId: string | null;
    let nodeId: string | null = null;
    let name: string;
    let onConflict: "version" | "rename" | "fail" = body.onConflict ?? "version";
    let fallbackMime: string | null = null;
    if (body.nodeId !== undefined) {
      const loaded = loadNode(ctx, who, body.nodeId, WRITE, { what: "change this file" });
      if (loaded.node.kind !== "file") throw fail.invalid("Content can only be written to files");
      if (body.expectedVersionId && loaded.node.current_version_id !== body.expectedVersionId) throw fail.precondition("The file was changed by someone else", { currentVersionId: loaded.node.current_version_id });
      assertQuota(db, loaded.space.id, body.size);
      spaceId = loaded.space.id;
      parentId = loaded.node.parent_id;
      nodeId = loaded.node.id;
      name = loaded.node.name;
      onConflict = "version";
      fallbackMime = loaded.node.mime_type;
    } else {
      name = validName(body.name!);
      const target = resolveParent(ctx, who, body.spaceId, body.parentId || null, WRITE, "upload files here");
      precheckWrite(db, { space: target.space, parent: target.parent, name, onConflict, expectedVersionId: body.expectedVersionId });
      assertQuota(db, target.space.id, body.size);
      spaceId = target.space.id;
      parentId = target.parent?.id ?? null;
    }
    const active = (db.query("SELECT count(*) AS n FROM uploads WHERE user_id = ? AND expires_at > ?").get(who.userId, now()) as { n: number }).n;
    if (active >= MAX_ACTIVE_UPLOADS) throw fail.rateLimited("Too many unfinished uploads; finish or cancel some first");

    const id = crypto.randomUUID();
    const at = now();
    const expiresAt = new Date(Date.now() + DAY).toISOString();
    const mime = resolveMime(body.mimeType, name, fallbackMime);
    await mkdir(uploadsDir(ctx), { recursive: true });
    await (await open(uploadPath(ctx, id), "w", 0o600)).close();
    db.query(
      `INSERT INTO uploads (id, user_id, space_id, parent_id, node_id, name, size, mime_type, chunk_size, received_bytes, next_chunk, on_conflict, expected_version_id, message, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)`,
    ).run(id, who.userId, spaceId, parentId, nodeId, name, body.size, mime, ctx.config.uploadChunkBytes, onConflict, body.expectedVersionId ?? null, body.message ?? "", at, expiresAt);
    return c.json(uploadDto(loadUpload(who, id)), 201);
  });

  app.get("/api/uploads/:id", (c) => {
    const who = userCaller(c, "read");
    return c.json(uploadDto(loadUpload(who, c.req.param("id"))));
  });

  app.put("/api/uploads/:id/chunks/:index", async (c) => {
    const who = writeCaller(c);
    const session = loadUpload(who, c.req.param("id"));
    const indexParam = c.req.param("index");
    if (!/^\d{1,12}$/.test(indexParam)) throw fail.invalid("The chunk index must be a non-negative integer");
    const index = Number(indexParam);
    const total = Math.ceil(session.size / session.chunk_size);
    if (index !== session.next_chunk || index >= total) throw new ApiError("conflict", `Expected chunk ${session.next_chunk}${session.next_chunk >= total ? " (no more chunks are expected; complete the upload)" : ""}`, uploadDto(session));
    const expected = Math.min(session.chunk_size, session.size - session.received_bytes);
    const declared = declaredLength(c);
    if (declared !== null && declared !== expected) throw fail.invalid(`Chunk ${index} must be exactly ${expected} bytes`, { expected, received: declared });

    const { busyUploads } = filesRuntime(ctx);
    if (busyUploads.has(session.id)) throw new ApiError("conflict", "Another request is writing to this upload", uploadDto(session));
    busyUploads.add(session.id);
    try {
      const handle = await open(uploadPath(ctx, session.id), "r+");
      let written = 0;
      try {
        // A previous attempt may have left partial bytes behind: always continue from the committed offset.
        await handle.truncate(session.received_bytes);
        const body = c.req.raw.body;
        if (body) {
          for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
            if (written + chunk.byteLength > expected) throw fail.invalid(`Chunk ${index} must be exactly ${expected} bytes`, { expected });
            await handle.write(chunk, 0, chunk.byteLength, session.received_bytes + written);
            written += chunk.byteLength;
          }
        }
        if (written !== expected) throw fail.invalid(`Chunk ${index} must be exactly ${expected} bytes`, { expected, received: written });
        await handle.sync();
      } finally {
        await handle.close();
      }
      db.query("UPDATE uploads SET received_bytes = received_bytes + ?, next_chunk = next_chunk + 1, expires_at = ? WHERE id = ? AND next_chunk = ?").run(written, new Date(Date.now() + DAY).toISOString(), session.id, index);
    } finally {
      busyUploads.delete(session.id);
    }
    return c.json(uploadDto(loadUpload(who, session.id)));
  });

  app.post("/api/uploads/:id/complete", async (c) => {
    const who = writeCaller(c);
    const session = loadUpload(who, c.req.param("id"));
    const raw = await c.req.text();
    let sha256: string | undefined;
    if (raw.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw fail.invalid("Expected a JSON body");
      }
      const body = z.object({ sha256: z.string().regex(/^[0-9a-fA-F]{64}$/, "sha256 must be 64 hex digits").optional() }).safeParse(parsed);
      if (!body.success) throw fail.invalid(z.prettifyError(body.error), body.error.issues);
      sha256 = body.data.sha256;
    }
    if (session.received_bytes !== session.size) throw fail.invalid(`Upload incomplete: ${session.received_bytes} of ${session.size} bytes received`, uploadDto(session));

    const { busyUploads } = filesRuntime(ctx);
    if (busyUploads.has(session.id)) throw new ApiError("conflict", "Another request is using this upload", uploadDto(session));
    busyUploads.add(session.id);
    try {
      // Permissions may have changed since the upload started.
      let space;
      let parent = null;
      let fallbackMime: string | null = null;
      if (session.node_id) {
        const loaded = loadNode(ctx, who, session.node_id, WRITE, { what: "change this file" });
        space = loaded.space;
        fallbackMime = loaded.node.mime_type;
      } else {
        // The folder may have been moved to another space since the session started: its ID alone identifies it.
        const target = resolveParent(ctx, who, session.parent_id ? null : session.space_id, session.parent_id, WRITE, "upload files here");
        space = target.space;
        parent = target.parent;
      }
      const mime = resolveMime(session.mime_type, session.name, fallbackMime);

      // Hard-link the data into the store's temp dir so a failed commit leaves the session retryable.
      const staged = ctx.blobs.tempPath();
      try {
        await link(uploadPath(ctx, session.id), staged);
      } catch {
        await copyFile(uploadPath(ctx, session.id), staged);
      }
      let blob: StoredBlob;
      try {
        blob = await ctx.blobs.putFile(staged, { expectedSha256: sha256 });
      } catch (error) {
        await rm(staged, { force: true });
        throw error;
      }
      try {
        const result = commitWrite(db, {
          userId: who.userId,
          spaceId: space.id,
          parentId: parent?.id ?? null,
          nodeId: session.node_id,
          name: session.name,
          onConflict: session.on_conflict,
          expectedVersionId: session.expected_version_id,
          blob,
          mime,
          message: session.message,
          source: "upload",
        });
        await discardUpload(session.id);
        filesRuntime(ctx).indexer.kick();
        return c.json(await writeResult(new Presenter(ctx, who), result), result.created ? 201 : 200);
      } finally {
        ctx.blobs.release(blob.sha256);
      }
    } finally {
      busyUploads.delete(session.id);
    }
  });

  app.delete("/api/uploads/:id", async (c) => {
    const who = writeCaller(c);
    const session = loadUpload(who, c.req.param("id"));
    if (filesRuntime(ctx).busyUploads.has(session.id)) throw new ApiError("conflict", "Another request is using this upload", uploadDto(session));
    await discardUpload(session.id);
    return c.body(null, 204);
  });
}
