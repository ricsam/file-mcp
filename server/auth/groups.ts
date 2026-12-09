import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { GroupDetail, GroupRole } from "../../shared/types";
import { slugProblem } from "../../shared/names";
import { now } from "../db";
import {
  allGroups,
  countGroupAdmins,
  createGroup,
  deleteGroup,
  findGroup,
  getGroupBySlug,
  groupFor,
  groupMember,
  groupMembers,
  groupsOfUser,
  looksLikeUuid,
  memberRole,
  uniqueSlug,
  type GroupRow,
} from "../groups-core";
import { type App, type AppC, type UserActor, fail, requireAdmin, requireUser } from "../http";
import { getInstanceSettings } from "../settings-core";
import { getUser } from "../users-core";
import { isUniqueViolation } from "./admin";
import { audit } from "./audit";
import type { AuthRuntime } from "./runtime";
import { isInstanceAdmin, nameField, readJson } from "./util";

const roleSchema = z.enum(["admin", "editor", "viewer"]);

const descriptionField = z.string().trim().max(1000, "Description is too long (1000 characters at most)").refine((value) => !value.includes("\u0000"), "Invalid description");

const slugField = z
  .string()
  .trim()
  .max(50)
  .superRefine((slug, ctx) => {
    const problem = slugProblem(slug) ?? (looksLikeUuid(slug) ? "A slug cannot look like an ID" : null);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });

const createSchema = z.object({ name: nameField, slug: slugField.optional(), description: descriptionField.optional() }).strict();
const updateSchema = z.object({ name: nameField.optional(), slug: slugField.optional(), description: descriptionField.optional() }).strict();
const deleteSchema = z.object({ confirm: z.string().max(100) }).strict();
const memberSchema = z.object({ role: roleSchema }).strict();

export function registerGroupRoutes(app: App, rt: AuthRuntime) {
  const { ctx } = rt;
  const { db, config } = ctx;

  /**
   * The group, as far as the caller may know it: members and administrators see it, anybody else gets 404 so that
   * the existence of a group is not revealed. Returns the caller's group role (null for a non-member administrator).
   */
  const visibleGroup = (c: AppC, current: UserActor): { row: GroupRow; role: GroupRole | null; instanceAdmin: boolean } => {
    const row = findGroup(db, c.req.param("id") ?? c.req.param("idOrSlug") ?? "");
    const role = row ? memberRole(db, row.id, current.user.id) : null;
    const instanceAdmin = isInstanceAdmin(current);
    if (!row || (!role && !instanceAdmin)) throw fail.notFound("Group not found");
    return { row, role, instanceAdmin };
  };

  const detail = (row: GroupRow, viewerId: string): GroupDetail => ({ group: groupFor(db, row, viewerId), members: groupMembers(db, row.id) });

  // ---------------------------------------------------------------------------------------------------------------

  app.get("/api/groups", (c) => {
    const current = requireUser(c, "read");
    const all = c.req.query("all");
    if (all === "1" || all === "true") {
      requireAdmin(c);
      return c.json({ groups: allGroups(db, current.user.id) });
    }
    return c.json({ groups: groupsOfUser(db, current.user.id) });
  });

  app.post("/api/groups", async (c) => {
    const current = requireUser(c, "write");
    if (getInstanceSettings(db).groupCreation === "admins" && !isInstanceAdmin(current)) throw fail.forbidden("Only administrators can create groups");
    const input = await readJson(c, createSchema);
    if (input.slug && getGroupBySlug(db, input.slug)) throw fail.conflict(`The slug "${input.slug}" is already taken`);
    let row: GroupRow;
    try {
      row = createGroup(db, { name: input.name, slug: input.slug ?? uniqueSlug(db, input.name), description: input.description, createdBy: current.user.id, adminUserId: current.user.id });
    } catch (error) {
      if (isUniqueViolation(error)) throw fail.conflict("That slug is already taken");
      throw error;
    }
    audit(c, "group.create", { type: "group", id: row.id }, { slug: row.slug, name: row.name });
    return c.json(detail(row, current.user.id), 201);
  });

  app.get("/api/groups/:idOrSlug", (c) => {
    const current = requireUser(c, "read");
    const { row } = visibleGroup(c, current);
    return c.json(detail(row, current.user.id));
  });

  app.patch("/api/groups/:id", async (c) => {
    const current = requireUser(c, "write");
    const { row, role, instanceAdmin } = visibleGroup(c, current);
    if (role !== "admin" && !instanceAdmin) throw fail.forbidden("Only group admins can change the group");
    const input = await readJson(c, updateSchema);
    if (input.slug && input.slug !== row.slug && getGroupBySlug(db, input.slug)) throw fail.conflict(`The slug "${input.slug}" is already taken`);
    try {
      db.query("UPDATE groups SET name = ?, slug = ?, description = ?, updated_at = ? WHERE id = ?").run(input.name ?? row.name, input.slug ?? row.slug, input.description ?? row.description, now(), row.id);
    } catch (error) {
      if (isUniqueViolation(error)) throw fail.conflict("That slug is already taken");
      throw error;
    }
    const updated = findGroup(db, row.id)!;
    const changes: Record<string, { from: string; to: string }> = {};
    for (const key of ["name", "slug", "description"] as const) if (updated[key] !== row[key]) changes[key] = { from: row[key], to: updated[key] };
    if (Object.keys(changes).length > 0) audit(c, "group.update", { type: "group", id: row.id }, { changes });
    return c.json(groupFor(db, updated, current.user.id));
  });

  app.delete("/api/groups/:id", async (c) => {
    const current = requireUser(c, "write");
    const { row, instanceAdmin } = visibleGroup(c, current);
    if (!instanceAdmin) throw fail.forbidden("Only administrators can delete groups");
    const input = await readJson(c, deleteSchema);
    if (input.confirm !== row.slug) throw fail.invalid(`Type the group's slug ("${row.slug}") to confirm the deletion`);
    const uploadIds = deleteGroup(db, row.id);
    audit(c, "group.delete", { type: "group", id: row.id }, { slug: row.slug, name: row.name });
    // Staged bytes of the group's unfinished resumable uploads (best effort; the blobs themselves are garbage collected).
    await Promise.all(uploadIds.map((id) => rm(join(config.dataDir, "uploads", id), { recursive: true, force: true }).catch(() => {})));
    return c.body(null, 204);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Members

  app.put("/api/groups/:id/members/:userId", async (c) => {
    const current = requireUser(c, "write");
    const { row, role: callerRole, instanceAdmin } = visibleGroup(c, current);
    if (callerRole !== "admin" && !instanceAdmin) throw fail.forbidden("Only group admins can manage members");
    const { role } = await readJson(c, memberSchema);
    const target = getUser(db, c.req.param("userId"));
    if (!target) throw fail.notFound("User not found");
    if (target.status === "disabled") throw fail.conflict("Disabled users cannot be added to groups");
    const previous = db
      .transaction(() => {
        const existing = memberRole(db, row.id, target.id);
        if (existing === "admin" && role !== "admin" && !instanceAdmin && countGroupAdmins(db, row.id) <= 1) throw fail.conflict("A group needs at least one admin: make someone else an admin first");
        db.query(
          `INSERT INTO group_members (group_id, user_id, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(group_id, user_id) DO UPDATE SET role = excluded.role`,
        ).run(row.id, target.id, role, current.user.id, now());
        return existing;
      })
      .immediate();
    if (previous === null) audit(c, "group.member.add", { type: "group", id: row.id }, { userId: target.id, role });
    else if (previous !== role) audit(c, "group.member.update", { type: "group", id: row.id }, { userId: target.id, from: previous, to: role });
    return c.json(groupMember(db, row.id, target.id));
  });

  app.delete("/api/groups/:id/members/:userId", (c) => {
    const current = requireUser(c, "write");
    const { row, role: callerRole, instanceAdmin } = visibleGroup(c, current);
    const userId = c.req.param("userId");
    const self = userId === current.user.id;
    if (!self && callerRole !== "admin" && !instanceAdmin) throw fail.forbidden("Only group admins can remove members");
    const removed = db
      .transaction(() => {
        const existing = memberRole(db, row.id, userId);
        if (!existing) throw fail.notFound("This user is not a member of the group");
        if (existing === "admin" && !instanceAdmin && countGroupAdmins(db, row.id) <= 1) throw fail.conflict("A group needs at least one admin: make someone else an admin first");
        db.query("DELETE FROM group_members WHERE group_id = ? AND user_id = ?").run(row.id, userId);
        return existing;
      })
      .immediate();
    audit(c, "group.member.remove", { type: "group", id: row.id }, { userId, role: removed, self });
    return c.body(null, 204);
  });
}
