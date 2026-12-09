import type { GroupRole, SystemRole, User, UserStatus, UserSummary } from "../shared/types";
import { handleFrom, normalizeEmail } from "../shared/names";
import { type DB, now } from "./db";

export interface UserRow {
  id: string;
  email: string | null;
  name: string;
  handle: string;
  role: SystemRole;
  status: UserStatus;
  password_hash: string | null;
  must_change_password: number;
  created_at: string;
  updated_at: string;
  last_login_at: string | null;
}

export function getUser(db: DB, id: string): UserRow | null {
  return (db.query("SELECT * FROM users WHERE id = ?").get(id) as UserRow | null) ?? null;
}

export function getUserByEmail(db: DB, email: string): UserRow | null {
  return (db.query("SELECT * FROM users WHERE email = ?").get(normalizeEmail(email)) as UserRow | null) ?? null;
}

export function countUsers(db: DB): number {
  return (db.query("SELECT count(*) AS n FROM users").get() as { n: number }).n;
}

/** A handle not used by any user, derived from the preferred value. */
export function uniqueHandle(db: DB, preferred: string): string {
  const base = handleFrom(preferred);
  const taken = db.query("SELECT 1 FROM users WHERE handle = ?");
  if (!taken.get(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base.slice(0, 39 - String(n).length - 1)}-${n}`;
    if (!taken.get(candidate)) return candidate;
  }
}

export interface CreateUserInput {
  email: string | null;
  name: string;
  handle?: string;
  role: SystemRole;
  status?: UserStatus;
  passwordHash?: string | null;
  mustChangePassword?: boolean;
}

/** Creates a user and their personal space. Call inside a transaction when combined with other writes. */
export function createUser(db: DB, input: CreateUserInput): UserRow {
  const id = crypto.randomUUID();
  const at = now();
  const email = input.email ? normalizeEmail(input.email) : null;
  const handle = input.handle ?? uniqueHandle(db, email ?? input.name);
  const create = db.transaction(() => {
    db.query(
      `INSERT INTO users (id, email, name, handle, role, status, password_hash, must_change_password, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, email, input.name.trim(), handle, input.role, input.status ?? "active", input.passwordHash ?? null, input.mustChangePassword ? 1 : 0, at, at);
    db.query("INSERT INTO spaces (id, kind, user_id, created_at) VALUES (?, 'personal', ?, ?)").run(crypto.randomUUID(), id, at);
  });
  create();
  return getUser(db, id)!;
}

export function personalSpaceId(db: DB, userId: string): string {
  const row = db.query("SELECT id FROM spaces WHERE user_id = ?").get(userId) as { id: string } | null;
  if (!row) throw new Error(`User ${userId} has no personal space`);
  return row.id;
}

export function toUserSummary(row: Pick<UserRow, "id" | "name" | "handle" | "email">): UserSummary {
  return { id: row.id, name: row.name, handle: row.handle, email: row.email };
}

export function toUser(db: DB, row: UserRow): User {
  const oidc = db.query("SELECT 1 FROM oidc_identities WHERE user_id = ? LIMIT 1").get(row.id);
  return {
    ...toUserSummary(row),
    role: row.role,
    status: row.status,
    hasPassword: !!row.password_hash,
    oidcLinked: !!oidc,
    mustChangePassword: !!row.must_change_password,
    personalSpaceId: personalSpaceId(db, row.id),
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

/** Summaries for authorship fields; missing (deleted) users map to null. */
export function userSummaries(db: DB, ids: Iterable<string | null | undefined>): Map<string, UserSummary> {
  const unique = [...new Set([...ids].filter((id): id is string => !!id))];
  const result = new Map<string, UserSummary>();
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const rows = db.query(`SELECT id, name, handle, email FROM users WHERE id IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as UserRow[];
    for (const row of rows) result.set(row.id, toUserSummary(row));
  }
  return result;
}

/** group id -> role for the user's memberships. */
export function groupRolesOf(db: DB, userId: string): Map<string, GroupRole> {
  const rows = db.query("SELECT group_id, role FROM group_members WHERE user_id = ?").all(userId) as { group_id: string; role: GroupRole }[];
  return new Map(rows.map((r) => [r.group_id, r.role]));
}

/** Number of active administrators, optionally not counting one user (for "would this leave none?" checks). */
export function countActiveAdmins(db: DB, exceptUserId?: string): number {
  const row = db.query("SELECT count(*) AS n FROM users WHERE role = 'admin' AND status = 'active' AND id != ?").get(exceptUserId ?? "") as { n: number };
  return row.n;
}

export interface OidcIdentityRow {
  issuer: string;
  subject: string;
  user_id: string;
  email: string | null;
  created_at: string;
  last_login_at: string | null;
}

/** The identity bound to an OIDC issuer + subject pair (the only way an OIDC sign-in finds its account). */
export function getIdentity(db: DB, issuer: string, subject: string): OidcIdentityRow | null {
  return (db.query("SELECT * FROM oidc_identities WHERE issuer = ? AND subject = ?").get(issuer, subject) as OidcIdentityRow | null) ?? null;
}

/** Ends every browser session of a user, optionally keeping one (by session id). Returns how many were removed. */
export function deleteUserSessions(db: DB, userId: string, exceptSessionId?: string | null): number {
  return db.query("DELETE FROM sessions WHERE user_id = ? AND id != ?").run(userId, exceptSessionId ?? "").changes;
}
