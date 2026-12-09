import { z } from "zod";
import type { AuditEntry, InstanceSettings } from "../../shared/types";
import { now } from "../db";
import { type App, fail, queryParams, requireAdmin } from "../http";
import { DEFAULT_SETTINGS, getInstanceSettings, setInstanceSettings } from "../settings-core";
import { countActiveAdmins, createUser, deleteUserSessions, getUser, getUserByEmail, toUser, type UserRow } from "../users-core";
import { audit } from "./audit";
import type { AuthRuntime } from "./runtime";
import { emailField, hashPassword, nameField, passwordField, readJson, requireAdminWrite } from "./util";

const roleField = z.enum(["admin", "user"]);

const createSchema = z
  .object({
    name: nameField,
    email: emailField,
    role: roleField,
    password: passwordField.optional(),
    mustChangePassword: z.boolean().optional(),
    status: z.enum(["active", "invited"]).optional(),
  })
  .strict();

const patchSchema = z
  .object({
    name: nameField.optional(),
    role: roleField.optional(),
    status: z.enum(["active", "disabled"]).optional(),
  })
  .strict();

const passwordResetSchema = z.object({ password: passwordField, mustChangePassword: z.boolean().optional() }).strict();

const listSchema = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(["active", "disabled", "invited"]).optional(),
  cursor: z.string().max(600).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const MAX_BYTES = Number.MAX_SAFE_INTEGER;
const settingsSchema = z
  .object({
    groupCreation: z.enum(["admins", "everyone"]),
    allowPublicSharing: z.boolean(),
    publicListing: z.boolean(),
    trashRetentionDays: z.int().min(0).max(3650),
    defaultPersonalQuotaBytes: z.int().min(0).max(MAX_BYTES).nullable(),
    defaultGroupQuotaBytes: z.int().min(0).max(MAX_BYTES).nullable(),
    maxUploadBytes: z.int().min(1).max(MAX_BYTES),
    maxVersionsPerFile: z.int().min(1).max(1_000_000).nullable(),
  })
  .strict() satisfies z.ZodType<InstanceSettings>;

const auditSchema = z.object({
  cursor: z.string().regex(/^\d{1,15}$/, "Invalid cursor").optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  action: z.string().trim().min(1).max(100).optional(),
});

const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");
const encodeCursor = (parts: string[]) => Buffer.from(JSON.stringify(parts)).toString("base64url");
function decodeCursor(cursor: string): [string, string] {
  try {
    const parts = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(parts) && parts.length === 2 && parts.every((part) => typeof part === "string")) return parts as [string, string];
  } catch {
    // falls through to the error below
  }
  throw fail.invalid("Invalid cursor");
}

/** Whether the database refused a write because of a UNIQUE constraint. */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

export function registerAdminRoutes(app: App, rt: AuthRuntime) {
  const { db } = rt.ctx;

  const userOr404 = (id: string): UserRow => {
    const user = getUser(db, id);
    if (!user) throw fail.notFound("User not found");
    return user;
  };

  // ---------------------------------------------------------------------------------------------------------------
  // Users

  app.get("/api/admin/users", (c) => {
    requireAdmin(c);
    const { q, status, cursor, limit } = queryParams(c, listSchema);
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (status) {
      where.push("status = ?");
      params.push(status);
    }
    if (q) {
      const like = `%${escapeLike(q)}%`;
      where.push("(name LIKE ? ESCAPE '\\' OR handle LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\')");
      params.push(like, like, like);
    }
    if (cursor) {
      const [key, id] = decodeCursor(cursor);
      where.push("(lower(name), id) > (?, ?)");
      params.push(key, id);
    }
    const rows = db
      .query(`SELECT *, lower(name) AS sort_key FROM users ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY lower(name), id LIMIT ?`)
      .all(...params, limit + 1) as (UserRow & { sort_key: string })[];
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return c.json({ items: page.map((row) => toUser(db, row)), nextCursor: rows.length > limit && last ? encodeCursor([last.sort_key, last.id]) : null });
  });

  app.post("/api/admin/users", async (c) => {
    const admin = requireAdminWrite(c);
    const input = await readJson(c, createSchema);
    const status = input.status ?? (input.password ? "active" : "invited");
    if (status === "invited" && input.password) throw fail.invalid("Invited users sign in through SSO and cannot have a password");
    if (status === "active" && !input.password) throw fail.invalid("Provide a password, or invite the user so that they sign in through SSO");
    if (getUserByEmail(db, input.email)) throw fail.conflict("A user with this email already exists");
    const passwordHash = input.password ? await hashPassword(input.password) : null;
    // The administrator chose this password, so by default the user has to replace it.
    const mustChangePassword = passwordHash ? (input.mustChangePassword ?? true) : false;
    let user: UserRow;
    try {
      user = db
        .transaction(() => {
          if (getUserByEmail(db, input.email)) throw fail.conflict("A user with this email already exists");
          return createUser(db, { email: input.email, name: input.name, role: input.role, status, passwordHash, mustChangePassword });
        })
        .immediate();
    } catch (error) {
      if (isUniqueViolation(error)) throw fail.conflict("A user with this email already exists");
      throw error;
    }
    audit(c, "user.create", { type: "user", id: user.id }, { role: user.role, status: user.status, hasPassword: !!passwordHash, by: admin.user.id });
    return c.json(toUser(db, user), 201);
  });

  app.patch("/api/admin/users/:id", async (c) => {
    const admin = requireAdminWrite(c);
    const input = await readJson(c, patchSchema);
    const id = c.req.param("id");
    const { before, after } = db
      .transaction(() => {
        const target = userOr404(id);
        const role = input.role ?? target.role;
        let status = input.status ?? target.status;
        if (input.status === "disabled" && target.id === admin.user.id) throw fail.conflict("You cannot disable your own account");
        if (input.status === "active" && target.status !== "active") {
          // A user with no way to sign in (no password, no linked SSO identity) stays an invitation until claimed.
          const identity = db.query("SELECT 1 FROM oidc_identities WHERE user_id = ? LIMIT 1").get(target.id);
          if (!target.password_hash && !identity) status = "invited";
        }
        const wasActiveAdmin = target.role === "admin" && target.status === "active";
        const staysActiveAdmin = role === "admin" && status === "active";
        if (wasActiveAdmin && !staysActiveAdmin && countActiveAdmins(db, target.id) === 0) throw fail.conflict("This would leave the server without an active administrator");
        db.query("UPDATE users SET name = ?, role = ?, status = ?, updated_at = ? WHERE id = ?").run(input.name ?? target.name, role, status, now(), target.id);
        if (status === "disabled" && target.status !== "disabled") deleteUserSessions(db, target.id);
        return { before: target, after: getUser(db, target.id)! };
      })
      .immediate();
    const target = { type: "user", id: before.id };
    if (after.name !== before.name) audit(c, "user.update", target, { name: { from: before.name, to: after.name } });
    if (after.role !== before.role) audit(c, "user.role", target, { from: before.role, to: after.role });
    if (after.status !== before.status) audit(c, "user.status", target, { from: before.status, to: after.status });
    return c.json(toUser(db, after));
  });

  app.post("/api/admin/users/:id/password", async (c) => {
    const admin = requireAdminWrite(c);
    const input = await readJson(c, passwordResetSchema);
    const target = userOr404(c.req.param("id"));
    const hash = await hashPassword(input.password);
    // A password the administrator picked for somebody else is known to them: default to forcing a change.
    const mustChange = input.mustChangePassword ?? target.id !== admin.user.id;
    db.transaction(() => {
      // An invitation that gets a password becomes a regular account.
      db.query("UPDATE users SET password_hash = ?, must_change_password = ?, status = CASE WHEN status = 'invited' THEN 'active' ELSE status END, updated_at = ? WHERE id = ?").run(hash, mustChange ? 1 : 0, now(), target.id);
      // Changing your own password elsewhere keeps the session you are doing it from.
      deleteUserSessions(db, target.id, target.id === admin.user.id ? admin.sessionId : null);
    })();
    audit(c, "user.password_reset", { type: "user", id: target.id }, { mustChangePassword: mustChange });
    return c.body(null, 204);
  });

  app.delete("/api/admin/users/:id/sessions", (c) => {
    requireAdminWrite(c);
    const target = userOr404(c.req.param("id"));
    const removed = deleteUserSessions(db, target.id);
    audit(c, "user.sessions_revoked", { type: "user", id: target.id }, { sessions: removed });
    return c.body(null, 204);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Instance settings

  app.get("/api/admin/settings", (c) => {
    requireAdmin(c);
    return c.json(getInstanceSettings(db));
  });

  // The body may omit settings to keep them; every given value is validated.
  app.put("/api/admin/settings", async (c) => {
    requireAdminWrite(c);
    const input = await readJson(c, settingsSchema.partial());
    const current = getInstanceSettings(db);
    const next = { ...current, ...input } as InstanceSettings;
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof InstanceSettings)[]) if (current[key] !== next[key]) changes[key] = { from: current[key], to: next[key] };
    if (Object.keys(changes).length === 0) return c.json(current);
    const saved = setInstanceSettings(db, next);
    audit(c, "settings.update", { type: "settings", id: "instance" }, { changes });
    return c.json(saved);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Audit log

  app.get("/api/admin/audit", (c) => {
    requireAdmin(c);
    const { cursor, limit, action } = queryParams(c, auditSchema);
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (cursor) {
      where.push("a.id < ?");
      params.push(Number(cursor));
    }
    if (action) {
      // "user" matches user and everything below it (user.role, user.create, …); a full action matches itself.
      where.push("(a.action = ? OR a.action LIKE ? ESCAPE '\\')");
      params.push(action, `${escapeLike(action)}.%`);
    }
    const rows = db
      .query(
        `SELECT a.*, u.name AS actor_name, u.handle AS actor_handle, u.email AS actor_email
         FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY a.id DESC LIMIT ?`,
      )
      .all(...params, limit + 1) as {
      id: number;
      at: string;
      actor_id: string | null;
      action: string;
      target_type: string | null;
      target_id: string | null;
      details: string | null;
      ip: string | null;
      actor_name: string | null;
      actor_handle: string | null;
      actor_email: string | null;
    }[];
    const page = rows.slice(0, limit);
    const items: AuditEntry[] = page.map((row) => ({
      id: row.id,
      at: row.at,
      actor: row.actor_id ? { id: row.actor_id, name: row.actor_name ?? "Deleted user", handle: row.actor_handle ?? "", email: row.actor_email } : null,
      action: row.action,
      targetType: row.target_type,
      targetId: row.target_id,
      details: row.details ? (JSON.parse(row.details) as Record<string, unknown>) : null,
      ip: row.ip,
    }));
    return c.json({ items, nextCursor: rows.length > limit ? String(page[page.length - 1]!.id) : null });
  });
}

