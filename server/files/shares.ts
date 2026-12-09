/** Sharing: per-node shares with users and groups, and the "shared with me" list. */
import { z } from "zod";
import type { SharedItem } from "../../shared/types";
import { MANAGE, getNode, getSpace, pathIds } from "../access";
import { audit } from "../auth/audit";
import { getGroup } from "../groups-core";
import { type App, type AppContext, fail, jsonBody } from "../http";
import { getUser } from "../users-core";
import { loadNode, userCaller, writeCaller } from "./guard";
import { shareRootsFor, spaceOwnerLabel } from "./paths";
import { Presenter, type ShareRow } from "./serialize";
import { marks } from "./util";

const shareBody = z.object({ principalType: z.enum(["user", "group"]), principalId: z.string().min(1), role: z.enum(["viewer", "editor"]) });

export function registerShareRoutes(app: App, ctx: AppContext) {
  const { db } = ctx;

  function loadShare(id: string): ShareRow {
    const row = db.query("SELECT * FROM shares WHERE id = ?").get(id) as ShareRow | null;
    if (!row) throw fail.notFound("Share not found");
    return row;
  }

  app.get("/api/nodes/:id/shares", (c) => {
    const who = userCaller(c);
    const { node } = loadNode(ctx, who, c.req.param("id"), MANAGE, { what: "see who this is shared with" });
    const presenter = new Presenter(ctx, who);
    const own = db.query("SELECT * FROM shares WHERE node_id = ? ORDER BY created_at ASC, id ASC").all(node.id) as ShareRow[];
    const ancestors = pathIds(node.path).filter((id) => id !== node.id);
    let inherited: (ReturnType<Presenter["shares"]>[number] & { fromNodeId: string; fromNodeName: string })[] = [];
    if (ancestors.length > 0) {
      // Outermost ancestor first, then oldest share first.
      const rows = (db.query(`SELECT * FROM shares WHERE node_id IN (${marks(ancestors.length)}) ORDER BY created_at ASC, id ASC`).all(...ancestors) as ShareRow[]).sort(
        (a, b) => ancestors.indexOf(a.node_id) - ancestors.indexOf(b.node_id),
      );
      const names = new Map((db.query(`SELECT id, name FROM nodes WHERE id IN (${marks(ancestors.length)})`).all(...ancestors) as { id: string; name: string }[]).map((r) => [r.id, r.name]));
      const dtos = presenter.shares(rows);
      inherited = dtos.map((dto) => ({ ...dto, fromNodeId: dto.nodeId, fromNodeName: names.get(dto.nodeId) ?? "" }));
    }
    return c.json({ shares: presenter.shares(own), inherited });
  });

  app.post("/api/nodes/:id/shares", async (c) => {
    const who = writeCaller(c);
    const body = await jsonBody(c, shareBody);
    const { node, space } = loadNode(ctx, who, c.req.param("id"), MANAGE, { what: "share this item" });
    let userId: string | null = null;
    let groupId: string | null = null;
    if (body.principalType === "user") {
      const target = getUser(db, body.principalId);
      if (!target || target.status === "disabled") throw fail.notFound("User not found");
      if (target.id === who.userId) throw fail.invalid("You cannot share with yourself");
      if (space.kind === "personal" && space.user_id === target.id) throw fail.invalid("You cannot share with the owner of the space");
      userId = target.id;
    } else {
      const target = getGroup(db, body.principalId);
      if (!target) throw fail.notFound("Group not found");
      if (space.kind === "group" && space.group_id === target.id) throw fail.invalid("This item already belongs to that group's space");
      groupId = target.id;
    }
    const at = new Date().toISOString();
    const existing = (userId
      ? db.query("SELECT * FROM shares WHERE node_id = ? AND user_id = ?").get(node.id, userId)
      : db.query("SELECT * FROM shares WHERE node_id = ? AND group_id = ?").get(node.id, groupId)) as ShareRow | null;
    let id: string;
    if (existing) {
      id = existing.id;
      if (existing.role !== body.role) db.query("UPDATE shares SET role = ?, updated_at = ? WHERE id = ?").run(body.role, at, id);
    } else {
      id = crypto.randomUUID();
      db.query("INSERT INTO shares (id, node_id, user_id, group_id, role, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, node.id, userId, groupId, body.role, who.userId, at, at);
    }
    audit(c, existing ? "share.update" : "share.create", { type: "node", id: node.id }, { shareId: id, principalType: body.principalType, principalId: body.principalId, role: body.role, previousRole: existing?.role ?? null, name: node.name });
    return c.json(new Presenter(ctx, who).shares([loadShare(id)])[0], 201);
  });

  app.patch("/api/shares/:id", async (c) => {
    const who = writeCaller(c);
    const body = await jsonBody(c, z.object({ role: z.enum(["viewer", "editor"]) }));
    const share = loadShare(c.req.param("id"));
    const { node } = loadShareNode(share, who);
    db.query("UPDATE shares SET role = ?, updated_at = ? WHERE id = ?").run(body.role, new Date().toISOString(), share.id);
    audit(c, "share.update", { type: "node", id: node.id }, { shareId: share.id, role: body.role, previousRole: share.role, name: node.name });
    return c.json(new Presenter(ctx, who).shares([loadShare(share.id)])[0]);
  });

  app.delete("/api/shares/:id", (c) => {
    const who = writeCaller(c);
    const share = loadShare(c.req.param("id"));
    const { node } = loadShareNode(share, who);
    db.query("DELETE FROM shares WHERE id = ?").run(share.id);
    audit(c, "share.delete", { type: "node", id: node.id }, { shareId: share.id, userId: share.user_id, groupId: share.group_id, role: share.role, name: node.name });
    return c.body(null, 204);
  });

  /** The node of a share, requiring manage access to it (not-found for callers who cannot see the node). */
  function loadShareNode(share: ShareRow, who: ReturnType<typeof writeCaller>) {
    const node = getNode(db, share.node_id);
    if (!node || node.deleted_at !== null) throw fail.notFound("Share not found");
    return loadNode(ctx, who, node.id, MANAGE, { what: "change shares" });
  }

  app.get("/api/shared", (c) => {
    const who = userCaller(c);
    const presenter = new Presenter(ctx, who);
    const roots = shareRootsFor(db, who.principal);
    const nodes = presenter.nodesFor(roots.map((r) => r.node));
    presenter.preloadUsers(roots.map((r) => r.sharedBy));
    const items: SharedItem[] = roots.map((root, i) => ({
      node: nodes[i]!,
      label: root.label,
      role: root.role,
      via: root.via,
      sharedBy: presenter.user(root.sharedBy),
      sharedAt: root.sharedAt,
      ownerLabel: spaceOwnerLabel(db, getSpace(db, root.node.space_id)!),
    }));
    return c.json({ items });
  });
}
