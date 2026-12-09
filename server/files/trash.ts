/** Trash: listing, restoring, permanent deletion and emptying. Restricted to space roles of editor or above. */
import { z } from "zod";
import { MANAGE, NONE, WRITE, getNode, getSpace, memberSpaces, spaceLevel, type Level, type NodeRow } from "../access";
import { audit } from "../auth/audit";
import type { DB } from "../db";
import { type App, type AppContext, fail, jsonBody, queryParams } from "../http";
import { loadSpace, requireLevel, writeCaller, userCaller, type Caller } from "./guard";
import { optionalParam } from "./params";
import { filesRuntime } from "./runtime";
import { Presenter } from "./serialize";
import { type DeleteResult, deleteTree, restoreTree, tx } from "./tree";

const MAX_LISTED = 2000;

/** A trash root the caller may act on, with their space role required to be at least `need`. */
function loadTrashRoot(ctx: AppContext, who: Caller, id: string, need: Level): NodeRow {
  const node = getNode(ctx.db, id);
  if (!node || node.deleted_at === null || node.trash_root_id !== node.id) throw fail.notFound();
  const space = getSpace(ctx.db, node.space_id)!;
  const level = spaceLevel(space, who.principal);
  if (level === NONE) throw fail.notFound();
  requireLevel(level, need, need >= MANAGE ? "permanently delete items" : "restore items");
  return node;
}

/** Permanently deletes trash roots in batches, yielding to the event loop between batches. Returns totals. */
export async function purgeTrashRoots(db: DB, roots: () => NodeRow[]): Promise<{ items: number; nodes: number; bytes: number }> {
  const total = { items: 0, nodes: 0, bytes: 0 };
  for (;;) {
    const batch = roots();
    if (batch.length === 0) return total;
    tx(db, () => {
      for (const root of batch) {
        const fresh = getNode(db, root.id);
        if (!fresh || fresh.trash_root_id !== fresh.id) continue;
        const result: DeleteResult = deleteTree(db, fresh);
        total.items += 1;
        total.nodes += result.nodes;
        total.bytes += result.bytes;
      }
    });
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export function registerTrashRoutes(app: App, ctx: AppContext) {
  const { db } = ctx;

  app.get("/api/trash", (c) => {
    const who = userCaller(c);
    const { spaceId } = queryParams(c, z.object({ spaceId: optionalParam }));
    let spaceIds: string[];
    if (spaceId) {
      loadSpace(ctx, who, spaceId, WRITE, "see the trash");
      spaceIds = [spaceId];
    } else {
      spaceIds = memberSpaces(db, who.principal).filter((s) => spaceLevel(s, who.principal) >= WRITE).map((s) => s.id);
    }
    if (spaceIds.length === 0) return c.json({ items: [] });
    const rows = db
      .query(`SELECT * FROM nodes WHERE space_id IN (${spaceIds.map(() => "?").join(",")}) AND trash_root_id = id ORDER BY deleted_at DESC, id ASC LIMIT ?`)
      .all(...spaceIds, MAX_LISTED) as NodeRow[];
    return c.json({ items: new Presenter(ctx, who).trashItems(rows) });
  });

  app.post("/api/trash/empty", async (c) => {
    const who = writeCaller(c);
    const body = await jsonBody(c, z.object({ spaceId: z.string().min(1) }));
    const { space } = loadSpace(ctx, who, body.spaceId, MANAGE, "empty the trash");
    const result = await purgeTrashRoots(db, () => db.query("SELECT * FROM nodes WHERE space_id = ? AND trash_root_id = id ORDER BY deleted_at ASC LIMIT 50").all(space.id) as NodeRow[]);
    audit(c, "trash.empty", { type: "space", id: space.id }, { items: result.items, nodes: result.nodes, bytes: result.bytes });
    return c.json({ deleted: result.items });
  });

  app.post("/api/trash/:nodeId/restore", (c) => {
    const who = writeCaller(c);
    const node = loadTrashRoot(ctx, who, c.req.param("nodeId"), WRITE);
    const result = tx(db, () => restoreTree(db, node, who.userId));
    filesRuntime(ctx).indexer.kick();
    return c.json({ node: new Presenter(ctx, who).nodeFor(result.node) });
  });

  app.delete("/api/trash/:nodeId", (c) => {
    const who = writeCaller(c);
    const node = loadTrashRoot(ctx, who, c.req.param("nodeId"), MANAGE);
    const result = tx(db, () => deleteTree(db, node));
    audit(c, "node.delete", { type: "node", id: node.id }, { name: node.name, kind: node.kind, spaceId: node.space_id, nodes: result.nodes, bytes: result.bytes, fromTrash: true });
    return c.body(null, 204);
  });
}
