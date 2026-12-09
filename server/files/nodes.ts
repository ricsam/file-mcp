/** /api/nodes/:id, children, resolve, recent, folders, rename/visibility, move, copy and delete. */
import { z } from "zod";
import { nameKey } from "../../shared/names";
import { PathError, parseVirtualPath, type VirtualPath } from "../../shared/paths";
import type { ResolvedTarget } from "../../shared/types";
import { MANAGE, VIEW, WRITE, directAccessFilter, getSpace, nodeAccess, type NodeRow } from "../access";
import { audit } from "../auth/audit";
import { getGroupBySlug, groupSpaceId } from "../groups-core";
import { type App, type AppContext, fail, jsonBody, queryParams } from "../http";
import { getInstanceSettings } from "../settings-core";
import { personalSpaceId } from "../users-core";
import { type Caller, loadNode, loadSpace, parentLevel, readCaller, requireLevel, resolveParent, writeCaller } from "./guard";
import { listChildren, listQuery } from "./listing";
import { findChild, freeName } from "./paths";
import { conflictPolicy, intParam } from "./params";
import { filesRuntime } from "./runtime";
import { Presenter } from "./serialize";
import { type Destination, copyTree, createFolder, deleteTree, ensureFolderPath, moveNode, renameNode, resolveNameConflict, trashTree, tx, validName } from "./tree";

const UUID_LIKE = z.string().min(1).max(100);

const folderBody = z
  .object({
    spaceId: UUID_LIKE.optional(),
    parentId: z.string().nullable().optional(),
    name: z.string().optional(),
    path: z.string().optional(),
    ifExists: z.enum(["fail", "rename", "return"]).optional(),
  })
  .refine((b) => (b.name === undefined) !== (b.path === undefined), "Provide either name or path");

const patchBody = z
  .object({ name: z.string().optional(), visibility: z.enum(["private", "internal", "public"]).optional() })
  .refine((b) => b.name !== undefined || b.visibility !== undefined, "Provide name or visibility");

const moveBody = z.object({
  targetSpaceId: UUID_LIKE.optional(),
  targetParentId: z.string().nullable().optional(),
  name: z.string().optional(),
  onConflict: z.enum(["fail", "rename"]).optional(),
});

/** Where a move or copy goes: a folder (write access), or the root of a space (write role). */
function resolveDestination(ctx: AppContext, who: Caller, source: NodeRow, body: z.infer<typeof moveBody>): Destination {
  if (typeof body.targetParentId === "string" && body.targetParentId !== "") {
    const { node, space } = loadNode(ctx, who, body.targetParentId, WRITE, { what: "add files there" });
    if (node.kind !== "folder") throw fail.invalid("The destination is not a folder");
    if (body.targetSpaceId && body.targetSpaceId !== node.space_id) throw fail.invalid("targetParentId does not belong to targetSpaceId");
    return { space, parent: node };
  }
  const toRoot = body.targetParentId === null || body.targetParentId === "" || (body.targetSpaceId !== undefined && body.targetSpaceId !== source.space_id);
  if (toRoot) {
    const { space } = loadSpace(ctx, who, body.targetSpaceId ?? source.space_id, WRITE, "add files there");
    return { space, parent: null };
  }
  // Same folder as the source (a rename or an in-place copy).
  const space = getSpace(ctx.db, source.space_id)!;
  if (source.parent_id === null) return { space, parent: null };
  const parent = loadNode(ctx, who, source.parent_id, WRITE, { what: "add files there" });
  return { space, parent: parent.node };
}

/** Walks names below a folder (or the space root when `start` is null). */
function walk(ctx: AppContext, spaceId: string, start: NodeRow | null, segments: string[], shown: string): NodeRow | null {
  let current = start;
  for (const segment of segments) {
    if (current && current.kind !== "folder") throw fail.notFound(`Not a folder: ${shown}`);
    const next = findChild(ctx.db, spaceId, current?.id ?? null, segment);
    if (!next) throw fail.notFound(`No such file or folder: ${shown}`);
    current = next;
  }
  return current;
}

export function registerNodeRoutes(app: App, ctx: AppContext) {
  const { db } = ctx;

  app.get("/api/nodes/:id", (c) => {
    const who = readCaller(c);
    const loaded = loadNode(ctx, who, c.req.param("id"), VIEW);
    return c.json(new Presenter(ctx, who).detail(loaded));
  });

  app.get("/api/nodes/:id/children", (c) => {
    const who = readCaller(c);
    const loaded = loadNode(ctx, who, c.req.param("id"), VIEW);
    if (loaded.node.kind !== "folder") throw fail.invalid("Only folders have children");
    const query = queryParams(c, listQuery);
    return c.json(listChildren(db, new Presenter(ctx, who), who, loaded.space, { row: loaded.node, access: loaded.access }, query));
  });

  // -- virtual paths ------------------------------------------------------------------------------------------

  app.get("/api/resolve", (c) => {
    const query = queryParams(c, z.object({ path: z.string().min(1).max(4096) }));
    let parsed: VirtualPath;
    try {
      parsed = parseVirtualPath(query.path);
    } catch (error) {
      if (error instanceof PathError) throw fail.invalid(error.message);
      throw error;
    }
    const who = readCaller(c);
    const presenter = new Presenter(ctx, who);
    const nodeTarget = (node: NodeRow): ResolvedTarget => ({ type: "node", node: presenter.node(node, nodeAccess(db, who.principal, node)) });
    const spaceTarget = (spaceId: string): ResolvedTarget => ({ type: "space", space: presenter.space(getSpace(db, spaceId)!) });
    const inSpace = (spaceId: string, segments: string[]): ResolvedTarget => {
      const node = walk(ctx, spaceId, null, segments, query.path);
      return node ? nodeTarget(node) : spaceTarget(spaceId);
    };

    if (parsed.kind === "id") {
      const loaded = loadNode(ctx, who, parsed.id, VIEW);
      const node = walk(ctx, loaded.node.space_id, loaded.node, parsed.segments, query.path)!;
      return c.json({ target: nodeTarget(node) });
    }
    if (!who.userId) throw fail.unauthorized();
    switch (parsed.kind) {
      case "root":
        return c.json({ target: { type: "root" } satisfies ResolvedTarget });
      case "groups":
        return c.json({ target: { type: "groups" } satisfies ResolvedTarget });
      case "me":
        return c.json({ target: inSpace(personalSpaceId(db, who.userId), parsed.segments) });
      case "group": {
        const group = getGroupBySlug(db, parsed.slug);
        if (!group || !who.principal.groupRoles.has(group.id)) throw fail.notFound(`No such group: ${parsed.slug}`);
        return c.json({ target: inSpace(groupSpaceId(db, group.id), parsed.segments) });
      }
      case "shared": {
        if (parsed.label === null) return c.json({ target: { type: "shared" } satisfies ResolvedTarget });
        const key = nameKey(parsed.label);
        const roots = presenter.paths.shareRoots();
        const root = roots.find((r) => nameKey(r.label) === key);
        if (!root) {
          const similar = roots.filter((r) => nameKey(r.node.name) === key);
          if (similar.length > 1) throw fail.notFound(`"${parsed.label}" is ambiguous; use one of: ${similar.map((r) => r.label).join(", ")}`);
          throw fail.notFound(`Nothing is shared with you as "${parsed.label}"`);
        }
        const node = walk(ctx, root.node.space_id, root.node, parsed.segments, query.path)!;
        return c.json({ target: nodeTarget(node) });
      }
    }
  });

  app.get("/api/recent", (c) => {
    const who = readCaller(c);
    if (!who.userId) throw fail.unauthorized();
    const { limit } = queryParams(c, z.object({ limit: intParam(1, 100, 20) }));
    const filter = directAccessFilter(db, who.principal);
    const rows = db
      .query(`SELECT n.* FROM nodes n WHERE n.kind = 'file' AND n.deleted_at IS NULL AND ${filter.sql} ORDER BY n.updated_at DESC, n.id ASC LIMIT ?`)
      .all(...filter.params, limit) as NodeRow[];
    return c.json({ items: new Presenter(ctx, who).nodesFor(rows) });
  });

  // -- folders ------------------------------------------------------------------------------------------------

  app.post("/api/folders", async (c) => {
    const who = writeCaller(c);
    const body = await jsonBody(c, folderBody);
    const target = resolveParent(ctx, who, body.spaceId, body.parentId || null, WRITE, "create folders here");
    const presenter = new Presenter(ctx, who);
    if (body.path !== undefined) {
      const segments = body.path.split("/").filter((s) => s !== "" && s !== ".");
      if (segments.length === 0) throw fail.invalid("path must name at least one folder");
      const result = tx(db, () => ensureFolderPath(db, target.space, target.parent, segments, who.userId));
      return c.json({ node: presenter.nodeFor(result.folder, target.space) }, result.created ? 201 : 200);
    }
    const name = validName(body.name!);
    const policy = body.ifExists ?? "fail";
    const result = tx(db, () => {
      const existing = findChild(db, target.space.id, target.parent?.id ?? null, name);
      if (existing) {
        if (policy === "return") {
          if (existing.kind !== "folder") throw fail.conflict(`"${existing.name}" is a file, not a folder`);
          return { node: existing, created: false };
        }
        if (policy === "fail") throw fail.conflict(`A ${existing.kind} named "${existing.name}" already exists here`);
      }
      const finalName = existing ? freeName(db, target.space.id, target.parent?.id ?? null, name) : name;
      return { node: createFolder(db, target.space, target.parent, finalName, who.userId), created: true };
    });
    if (result.created) filesRuntime(ctx).indexer.kick();
    return c.json({ node: presenter.nodeFor(result.node, target.space) }, result.created ? 201 : 200);
  });

  // -- rename and visibility ----------------------------------------------------------------------------------

  app.patch("/api/nodes/:id", async (c) => {
    const who = writeCaller(c);
    const body = await jsonBody(c, patchBody);
    const loaded = loadNode(ctx, who, c.req.param("id"), WRITE, { what: "change this item" });
    let { node } = loaded;
    const wantsRename = body.name !== undefined;
    const wantsVisibility = body.visibility !== undefined && body.visibility !== node.visibility;
    if (wantsVisibility) {
      requireLevel(loaded.access.level, MANAGE, "change who can see this item");
      if (body.visibility === "public" && !getInstanceSettings(db).allowPublicSharing) throw fail.forbidden("Public sharing is disabled on this server");
    }
    const name = wantsRename ? validName(body.name!) : node.name;
    if (wantsRename && name !== node.name) {
      const clash = findChild(db, node.space_id, node.parent_id, name);
      if (clash && clash.id !== node.id) throw fail.conflict(`A ${clash.kind} named "${clash.name}" already exists here`);
    }
    node = tx(db, () => {
      let current = node;
      if (wantsRename) current = renameNode(db, current, name, who.userId);
      if (wantsVisibility) {
        db.query("UPDATE nodes SET visibility = ?, updated_at = ?, updated_by = ? WHERE id = ?").run(body.visibility!, new Date().toISOString(), who.userId, node.id);
        current = db.query("SELECT * FROM nodes WHERE id = ?").get(node.id) as NodeRow;
      }
      return current;
    });
    if (wantsVisibility) audit(c, "node.visibility", { type: "node", id: node.id }, { from: loaded.node.visibility, to: body.visibility, name: node.name, kind: node.kind });
    filesRuntime(ctx).indexer.kick();
    return c.json({ node: new Presenter(ctx, who).nodeFor(node, loaded.space) });
  });

  // -- move and copy ------------------------------------------------------------------------------------------

  app.post("/api/nodes/:id/move", async (c) => {
    const who = writeCaller(c);
    const body = await jsonBody(c, moveBody);
    const source = loadNode(ctx, who, c.req.param("id"), WRITE, { what: "move this item" });
    if (parentLevel(ctx, who, source.node, source.space) < WRITE) throw fail.forbidden("You need write access to the folder containing this item to move it");
    const dest = resolveDestination(ctx, who, source.node, body);
    if (dest.space.id !== source.node.space_id) requireLevel(source.access.level, MANAGE, "move this item to another space");
    const name = body.name !== undefined ? validName(body.name) : source.node.name;
    const result = tx(db, () => {
      const finalName = resolveNameConflict(db, dest, name, body.onConflict ?? "fail", source.node.id);
      return moveNode(db, source.node, dest, finalName, who.userId);
    });
    if (result.crossSpace) audit(c, "node.move.cross_space", { type: "node", id: source.node.id }, { from: source.node.space_id, to: dest.space.id, bytes: result.bytes, droppedShares: result.droppedShares, name: result.node.name });
    filesRuntime(ctx).indexer.kick();
    return c.json({ node: new Presenter(ctx, who).nodeFor(result.node, dest.space) });
  });

  app.post("/api/nodes/:id/copy", async (c) => {
    const who = writeCaller(c);
    const body = await jsonBody(c, moveBody);
    const source = loadNode(ctx, who, c.req.param("id"), VIEW);
    const dest = resolveDestination(ctx, who, source.node, body);
    const name = body.name !== undefined ? validName(body.name) : source.node.name;
    const result = tx(db, () => {
      const finalName = resolveNameConflict(db, dest, name, body.onConflict ?? "fail");
      return copyTree(db, source.node, dest, finalName, who.userId);
    });
    filesRuntime(ctx).indexer.kick();
    return c.json({ node: new Presenter(ctx, who).nodeFor(result.root, dest.space) }, 201);
  });

  // -- delete -------------------------------------------------------------------------------------------------

  app.delete("/api/nodes/:id", (c) => {
    const who = writeCaller(c);
    const { permanent } = queryParams(c, z.object({ permanent: z.enum(["true", "1", "false", "0"]).optional().transform((v) => v === "true" || v === "1") }));
    const loaded = loadNode(ctx, who, c.req.param("id"), permanent ? MANAGE : WRITE, { what: permanent ? "permanently delete this item" : "delete this item" });
    if (parentLevel(ctx, who, loaded.node, loaded.space) < WRITE) throw fail.forbidden("You need write access to the folder containing this item to delete it");
    if (permanent) {
      const result = tx(db, () => deleteTree(db, loaded.node));
      audit(c, "node.delete", { type: "node", id: loaded.node.id }, { name: loaded.node.name, kind: loaded.node.kind, spaceId: loaded.node.space_id, nodes: result.nodes, bytes: result.bytes });
    } else {
      tx(db, () => trashTree(db, loaded.node, who.userId));
    }
    return c.body(null, 204);
  });
}
