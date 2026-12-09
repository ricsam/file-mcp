/** Version history: list, content, restore, message edits, deletion and diffs. */
import { createTwoFilesPatch } from "diff";
import { z } from "zod";
import type { VersionDiff, WriteResult } from "../../shared/types";
import { MANAGE, READ, WRITE, type Level, type NodeRow } from "../access";
import { type App, type AppC, type AppContext, fail, jsonBody, queryParams } from "../http";
import { type Loaded, loadNode, readCaller, writeCaller } from "./guard";
import { messageText, optionalParam } from "./params";
import { filesRuntime } from "./runtime";
import { type VersionRow, Presenter } from "./serialize";
import { decodeText } from "./textdetect";
import { commitRestore, removeVersion } from "./writes";
import { serveBlob } from "./content";

/** Limits that keep comparisons cheap: inputs and output are capped, the diff yields to the event loop and times out. */
export const DIFF_LIMITS = { maxBytes: 1024 * 1024, maxPatchChars: 1024 * 1024, timeoutMs: 4000, concurrent: 2 };
let diffsRunning = 0;

/** A unified diff computed without blocking the event loop; undefined when it took too long. */
function unifiedDiff(name: string, before: string, after: string, fromNumber: number, toNumber: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    createTwoFilesPatch(`a/${name}`, `b/${name}`, before, after, `version ${fromNumber}`, `version ${toNumber}`, { context: 3, timeout: DIFF_LIMITS.timeoutMs, callback: (patch) => resolve(patch) });
  });
}

function getVersion(ctx: AppContext, node: NodeRow, versionId: string): VersionRow {
  const row = ctx.db.query("SELECT * FROM versions WHERE id = ? AND node_id = ?").get(versionId, node.id) as VersionRow | null;
  if (!row) throw fail.notFound("Version not found");
  return row;
}

async function versionText(ctx: AppContext, version: VersionRow): Promise<{ text: string; truncated: boolean }> {
  const bytes = new Uint8Array(await ctx.blobs.file(version.blob_sha256).slice(0, DIFF_LIMITS.maxBytes).arrayBuffer());
  const truncated = version.size > bytes.length;
  const text = decodeText(bytes, { truncated });
  if (text === null) throw fail.invalid(`Version ${version.number} is not a text file; only text can be compared`, { versionId: version.id });
  return { text, truncated };
}

export function registerVersionRoutes(app: App, ctx: AppContext) {
  const { db } = ctx;

  function asFile(loaded: Loaded): Loaded {
    if (loaded.node.kind !== "file") throw fail.invalid("Only files have versions");
    return loaded;
  }
  /** A file the caller may read the history of (anonymous visitors cannot: that needs read access). */
  function fileForRead(c: AppC, id: string) {
    const who = readCaller(c);
    return { who, loaded: asFile(loadNode(ctx, who, id, READ, { what: "see the version history" })) };
  }
  function fileForWrite(c: AppC, id: string, need: Level) {
    const who = writeCaller(c);
    return { who, loaded: asFile(loadNode(ctx, who, id, need, { what: need === MANAGE ? "delete versions" : "change this file" })) };
  }

  app.get("/api/nodes/:id/versions", (c) => {
    const { who, loaded } = fileForRead(c, c.req.param("id"));
    const rows = db.query("SELECT * FROM versions WHERE node_id = ? ORDER BY number DESC").all(loaded.node.id) as VersionRow[];
    return c.json({ versions: new Presenter(ctx, who).versions(rows) });
  });

  app.get("/api/nodes/:id/versions/:versionId/content", async (c) => {
    const { loaded } = fileForRead(c, c.req.param("id"));
    const version = getVersion(ctx, loaded.node, c.req.param("versionId"));
    const { disposition } = queryParams(c, z.object({ disposition: z.enum(["inline", "attachment"]).optional() }));
    return serveBlob(c, ctx, { sha256: version.blob_sha256, size: version.size, mimeType: version.mime_type, name: loaded.node.name }, disposition);
  });

  app.post("/api/nodes/:id/versions/:versionId/restore", async (c) => {
    const { who, loaded } = fileForWrite(c, c.req.param("id"), WRITE);
    const raw = await c.req.text();
    let message: string | null = null;
    if (raw.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw fail.invalid("Expected a JSON body");
      }
      const body = z.object({ message: messageText.optional() }).safeParse(parsed);
      if (!body.success) throw fail.invalid(z.prettifyError(body.error), body.error.issues);
      message = body.data.message ?? null;
    }
    getVersion(ctx, loaded.node, c.req.param("versionId"));
    const result = commitRestore(db, loaded.node.id, c.req.param("versionId"), who.userId, message);
    filesRuntime(ctx).indexer.kick();
    const presenter = new Presenter(ctx, who);
    const out: WriteResult = { node: presenter.nodeFor(result.node, result.space), version: presenter.version(result.version), created: false };
    return c.json(out);
  });

  app.patch("/api/nodes/:id/versions/:versionId", async (c) => {
    const { who, loaded } = fileForWrite(c, c.req.param("id"), WRITE);
    const body = await jsonBody(c, z.object({ message: messageText }));
    const version = getVersion(ctx, loaded.node, c.req.param("versionId"));
    db.query("UPDATE versions SET message = ? WHERE id = ?").run(body.message, version.id);
    return c.json(new Presenter(ctx, who).version({ ...version, message: body.message }));
  });

  app.delete("/api/nodes/:id/versions/:versionId", (c) => {
    const { loaded } = fileForWrite(c, c.req.param("id"), MANAGE);
    getVersion(ctx, loaded.node, c.req.param("versionId"));
    removeVersion(db, loaded.node.id, c.req.param("versionId"));
    return c.body(null, 204);
  });

  app.get("/api/nodes/:id/diff", async (c) => {
    const { who, loaded } = fileForRead(c, c.req.param("id"));
    const query = queryParams(c, z.object({ from: optionalParam, to: optionalParam }));
    const node = loaded.node;
    const to = query.to ? getVersion(ctx, node, query.to) : getVersion(ctx, node, node.current_version_id!);
    const from = query.from
      ? getVersion(ctx, node, query.from)
      : (db.query("SELECT * FROM versions WHERE node_id = ? AND number < ? ORDER BY number DESC LIMIT 1").get(node.id, to.number) as VersionRow | null);
    if (!from) throw fail.invalid("There is no earlier version to compare with");

    const [before, after] = [await versionText(ctx, from), await versionText(ctx, to)];
    if (diffsRunning >= DIFF_LIMITS.concurrent) throw fail.rateLimited("Too many comparisons are running; try again in a moment");
    diffsRunning++;
    let patch: string | undefined;
    try {
      patch = await unifiedDiff(node.name, before.text, after.text, from.number, to.number);
    } finally {
      diffsRunning--;
    }
    let unified = patch ?? "";
    let truncated = before.truncated || after.truncated || patch === undefined;
    if (unified.length > DIFF_LIMITS.maxPatchChars) {
      unified = unified.slice(0, DIFF_LIMITS.maxPatchChars);
      truncated = true;
    }
    const presenter = new Presenter(ctx, who);
    const [fromDto, toDto] = presenter.versions([from, to]);
    const out: VersionDiff = { from: fromDto!, to: toDto!, unified, truncated };
    return c.json(out);
  });
}
