/** /api/spaces and /api/admin/spaces */
import { z } from "zod";
import type { AdminSpace, SpaceSummary } from "../../shared/types";
import { VIEW, memberSpaces, getSpace, type SpaceRow } from "../access";
import { audit } from "../auth/audit";
import type { DB } from "../db";
import { type App, type AppContext, fail, jsonBody, queryParams, requireAdmin } from "../http";
import { loadSpace, userCaller } from "./guard";
import { listChildren, listQuery } from "./listing";
import { quotaOf } from "./quota";
import { Presenter } from "./serialize";

interface AdminSpaceRow extends SpaceRow {
  user_name: string | null;
  group_name: string | null;
  group_slug: string | null;
  file_count: number;
}

export function adminSpaceDto(db: DB, row: AdminSpaceRow): AdminSpace {
  return {
    id: row.id,
    kind: row.kind,
    name: row.kind === "personal" ? (row.user_name ?? "Unknown user") : (row.group_name ?? "Group"),
    ownerId: row.user_id,
    groupId: row.group_id,
    groupSlug: row.group_slug,
    usedBytes: row.used_bytes,
    quotaBytes: row.quota_bytes,
    effectiveQuotaBytes: quotaOf(db, row),
    fileCount: row.file_count,
  };
}

const ADMIN_SELECT = `
  SELECT s.*, u.name AS user_name, g.name AS group_name, g.slug AS group_slug,
    (SELECT count(*) FROM nodes n WHERE n.space_id = s.id AND n.kind = 'file' AND n.deleted_at IS NULL) AS file_count
  FROM spaces s LEFT JOIN users u ON u.id = s.user_id LEFT JOIN groups g ON g.id = s.group_id`;

export function registerSpaceRoutes(app: App, ctx: AppContext) {
  const { db } = ctx;

  app.get("/api/spaces", (c) => {
    const who = userCaller(c);
    const presenter = new Presenter(ctx, who);
    const spaces: SpaceSummary[] = memberSpaces(db, who.principal).map((row) => presenter.space(row));
    spaces.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || (a.id < b.id ? -1 : 1) : a.kind === "personal" ? -1 : 1));
    return c.json({ spaces });
  });

  app.get("/api/spaces/:id", (c) => {
    const who = userCaller(c);
    const { space } = loadSpace(ctx, who, c.req.param("id"), VIEW);
    return c.json(new Presenter(ctx, who).space(space));
  });

  app.get("/api/spaces/:id/children", (c) => {
    const who = userCaller(c);
    const { space } = loadSpace(ctx, who, c.req.param("id"), VIEW);
    const query = queryParams(c, listQuery);
    return c.json(listChildren(db, new Presenter(ctx, who), who, space, null, query));
  });

  // -- administration -----------------------------------------------------------------------------------------

  app.get("/api/admin/spaces", (c) => {
    requireAdmin(c);
    const rows = db.query(`${ADMIN_SELECT} ORDER BY s.kind ASC, lower(coalesce(g.name, u.name)) ASC, s.id ASC`).all() as AdminSpaceRow[];
    return c.json({ spaces: rows.map((row) => adminSpaceDto(db, row)) });
  });

  app.patch("/api/admin/spaces/:id", async (c) => {
    const admin = requireAdmin(c);
    void admin;
    const id = c.req.param("id");
    const body = await jsonBody(c, z.object({ quotaBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable() }));
    const space = getSpace(db, id);
    if (!space) throw fail.notFound("Space not found");
    db.query("UPDATE spaces SET quota_bytes = ? WHERE id = ?").run(body.quotaBytes, id);
    audit(c, "space.quota", { type: "space", id }, { from: space.quota_bytes, to: body.quotaBytes, kind: space.kind });
    const row = db.query(`${ADMIN_SELECT} WHERE s.id = ?`).get(id) as AdminSpaceRow;
    return c.json(adminSpaceDto(db, row));
  });
}
