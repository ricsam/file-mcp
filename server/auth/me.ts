import { z } from "zod";
import type { Me, UserSummary } from "../../shared/types";
import type { DB } from "../db";
import { groupsOfUser } from "../groups-core";
import { type App, queryParams, requireUser } from "../http";
import { fail } from "../http";
import { deleteUserSessions, getUser, toUser, type UserRow } from "../users-core";
import { audit } from "./audit";
import type { AuthRuntime } from "./runtime";
import { hashPassword, nameField, passwordField, readJson, requireSession, verifyPassword } from "./util";

/** The `Me` document for a user and how this request authenticated. */
export function buildMe(db: DB, user: UserRow, auth: Me["auth"]): Me {
  return { user: toUser(db, user), groups: groupsOfUser(db, user.id), auth };
}

const updateSchema = z.object({ name: nameField.optional() }).strict();

const passwordSchema = z
  .object({
    currentPassword: z.string().max(1024).optional(),
    newPassword: passwordField,
  })
  .strict();

const directorySchema = z.object({
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

export function registerMeRoutes(app: App, rt: AuthRuntime) {
  const { db } = rt.ctx;

  app.get("/api/me", (c) => {
    const current = requireUser(c, "read");
    return c.json(buildMe(db, current.user, { method: current.via, scopes: current.scopes, tokenId: current.tokenId }));
  });

  app.patch("/api/me", async (c) => {
    const current = requireUser(c, "write");
    const input = await readJson(c, updateSchema);
    if (input.name !== undefined) db.query("UPDATE users SET name = ?, updated_at = ? WHERE id = ?").run(input.name, new Date().toISOString(), current.user.id);
    return c.json(buildMe(db, getUser(db, current.user.id)!, { method: current.via, scopes: current.scopes, tokenId: current.tokenId }));
  });

  app.post("/api/me/password", async (c) => {
    const current = requireSession(c);
    const input = await readJson(c, passwordSchema);
    const user = getUser(db, current.user.id)!;
    const hash = user.password_hash;
    if (hash && !user.must_change_password) {
      if (!input.currentPassword) throw fail.invalid("Enter your current password", [{ code: "custom", path: ["currentPassword"], message: "Required" }]);
      rt.limits.passwordChange.assertAllowed(user.id, c);
      if (!(await verifyPassword(input.currentPassword, hash))) {
        rt.limits.passwordChange.record(user.id);
        throw fail.forbidden("Current password is incorrect");
      }
    }
    if (hash && (await verifyPassword(input.newPassword, hash))) throw fail.invalid("Choose a password that is different from the current one");
    const newHash = await hashPassword(input.newPassword);
    db.transaction(() => {
      db.query("UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?").run(newHash, new Date().toISOString(), user.id);
      deleteUserSessions(db, user.id, current.sessionId);
    })();
    rt.limits.passwordChange.clear(user.id);
    audit(c, "user.password_change", { type: "user", id: user.id });
    return c.body(null, 204);
  });

  // The directory: any signed-in user may find others by name, handle or email (pickers for shares and groups).
  app.get("/api/users", (c) => {
    requireUser(c, "read");
    const { q, limit } = queryParams(c, directorySchema);
    const contains = `%${escapeLike(q ?? "")}%`;
    const prefix = `${escapeLike(q ?? "")}%`;
    const users = db
      .query(
        `SELECT id, name, handle, email FROM users
         WHERE status IN ('active', 'invited')
           AND (name LIKE ?1 ESCAPE '\\' OR handle LIKE ?1 ESCAPE '\\' OR email LIKE ?1 ESCAPE '\\')
         ORDER BY (name LIKE ?2 ESCAPE '\\' OR handle LIKE ?2 ESCAPE '\\' OR email LIKE ?2 ESCAPE '\\') DESC, lower(name), id
         LIMIT ?3`,
      )
      .all(contains, prefix, limit) as UserSummary[];
    return c.json({ users });
  });
}
