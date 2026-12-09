import type { Group, GroupMember, GroupRole } from "../shared/types";
import { slugify } from "../shared/names";
import { type DB, now } from "./db";

export interface GroupRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export function getGroup(db: DB, id: string): GroupRow | null {
  return (db.query("SELECT * FROM groups WHERE id = ?").get(id) as GroupRow | null) ?? null;
}

export function getGroupBySlug(db: DB, slug: string): GroupRow | null {
  return (db.query("SELECT * FROM groups WHERE slug = ?").get(slug) as GroupRow | null) ?? null;
}

/** A free slug derived from the preferred value ("design-team", "design-team-2", …). */
export function uniqueSlug(db: DB, preferred: string): string {
  const base = slugify(preferred);
  const taken = db.query("SELECT 1 FROM groups WHERE slug = ?");
  if (!taken.get(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base.slice(0, 50 - String(n).length - 1)}-${n}`;
    if (!taken.get(candidate)) return candidate;
  }
}

export interface CreateGroupInput {
  name: string;
  /** Validated by the caller (shared/names.ts slugProblem); derived from the name when omitted. */
  slug?: string;
  description?: string;
  createdBy: string | null;
  /** Initial group admin (usually the creator). */
  adminUserId: string | null;
}

/** Creates a group, its space and the initial admin membership atomically. */
export function createGroup(db: DB, input: CreateGroupInput): GroupRow {
  const id = crypto.randomUUID();
  const at = now();
  db.transaction(() => {
    db.query("INSERT INTO groups (id, slug, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      id,
      input.slug ?? uniqueSlug(db, input.name),
      input.name.trim(),
      input.description?.trim() ?? "",
      input.createdBy,
      at,
      at,
    );
    db.query("INSERT INTO spaces (id, kind, group_id, created_at) VALUES (?, 'group', ?, ?)").run(crypto.randomUUID(), id, at);
    if (input.adminUserId)
      db.query("INSERT INTO group_members (group_id, user_id, role, added_by, added_at) VALUES (?, ?, 'admin', ?, ?)").run(id, input.adminUserId, input.createdBy, at);
  })();
  return getGroup(db, id)!;
}

export function groupSpaceId(db: DB, groupId: string): string {
  const row = db.query("SELECT id FROM spaces WHERE group_id = ?").get(groupId) as { id: string } | null;
  if (!row) throw new Error(`Group ${groupId} has no space`);
  return row.id;
}

export function toGroup(db: DB, row: GroupRow, myRole: GroupRole | null): Group {
  const count = db.query("SELECT count(*) AS n FROM group_members WHERE group_id = ?").get(row.id) as { n: number };
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    spaceId: groupSpaceId(db, row.id),
    memberCount: count.n,
    myRole,
    createdAt: row.created_at,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a string has the shape of a UUID (slugs must not, so that /api/groups/:idOrSlug is unambiguous). */
export function looksLikeUuid(value: string): boolean {
  return UUID.test(value);
}

/** A group by ID or slug. */
export function findGroup(db: DB, idOrSlug: string): GroupRow | null {
  return looksLikeUuid(idOrSlug) ? getGroup(db, idOrSlug.toLowerCase()) : getGroupBySlug(db, idOrSlug);
}

export function memberRole(db: DB, groupId: string, userId: string): GroupRole | null {
  const row = db.query("SELECT role FROM group_members WHERE group_id = ? AND user_id = ?").get(groupId, userId) as { role: GroupRole } | null;
  return row?.role ?? null;
}

export function countGroupAdmins(db: DB, groupId: string): number {
  return (db.query("SELECT count(*) AS n FROM group_members WHERE group_id = ? AND role = 'admin'").get(groupId) as { n: number }).n;
}

interface GroupListRow extends GroupRow {
  space_id: string;
  member_count: number;
  my_role: GroupRole | null;
}

const GROUP_LIST_SQL = `
  SELECT g.*,
         (SELECT s.id FROM spaces s WHERE s.group_id = g.id) AS space_id,
         (SELECT count(*) FROM group_members m WHERE m.group_id = g.id) AS member_count,
         (SELECT m.role FROM group_members m WHERE m.group_id = g.id AND m.user_id = ?) AS my_role
  FROM groups g`;

function toListedGroup(row: GroupListRow): Group {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    spaceId: row.space_id,
    memberCount: row.member_count,
    myRole: row.my_role,
    createdAt: row.created_at,
  };
}

/** The groups a user belongs to, by name, with their role in each. */
export function groupsOfUser(db: DB, userId: string): Group[] {
  const rows = db
    .query(`${GROUP_LIST_SQL} WHERE EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = g.id AND m.user_id = ?) ORDER BY lower(g.name), g.id`)
    .all(userId, userId) as GroupListRow[];
  return rows.map(toListedGroup);
}

/** Every group (for administrators); `myRole` is the viewer's role or null. */
export function allGroups(db: DB, viewerId: string): Group[] {
  const rows = db.query(`${GROUP_LIST_SQL} ORDER BY lower(g.name), g.id`).all(viewerId) as GroupListRow[];
  return rows.map(toListedGroup);
}

/** One group as the DTO, with the viewer's role. */
export function groupFor(db: DB, row: GroupRow, viewerId: string): Group {
  return toGroup(db, row, memberRole(db, row.id, viewerId));
}

/** Members, group admins first, then by name. */
export function groupMembers(db: DB, groupId: string): GroupMember[] {
  const rows = db
    .query(
      `SELECT u.id, u.name, u.handle, u.email, m.role, m.added_at
       FROM group_members m JOIN users u ON u.id = m.user_id
       WHERE m.group_id = ?
       ORDER BY CASE m.role WHEN 'admin' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, lower(u.name), u.id`,
    )
    .all(groupId) as { id: string; name: string; handle: string; email: string | null; role: GroupRole; added_at: string }[];
  return rows.map((r) => ({ user: { id: r.id, name: r.name, handle: r.handle, email: r.email }, role: r.role, addedAt: r.added_at }));
}

export function groupMember(db: DB, groupId: string, userId: string): GroupMember | null {
  return groupMembers(db, groupId).find((m) => m.user.id === userId) ?? null;
}

/**
 * Permanently deletes a group with its space and everything in it (the schema's cascades remove members, nodes,
 * versions, shares and upload sessions). Search rows are not covered by foreign keys, so they are removed here.
 * Blobs that no version references any more are left to the garbage collector. Returns the IDs of the group's
 * resumable upload sessions so the caller can remove their staged bytes from disk.
 */
export function deleteGroup(db: DB, groupId: string): string[] {
  return db
    .transaction(() => {
      const space = db.query("SELECT id FROM spaces WHERE group_id = ?").get(groupId) as { id: string } | null;
      let uploadIds: string[] = [];
      if (space) {
        uploadIds = (db.query("SELECT id FROM uploads WHERE space_id = ?").all(space.id) as { id: string }[]).map((r) => r.id);
        db.query("DELETE FROM search_index WHERE rowid IN (SELECT seq FROM nodes WHERE space_id = ?)").run(space.id);
        db.query("DELETE FROM search_state WHERE node_seq IN (SELECT seq FROM nodes WHERE space_id = ?)").run(space.id);
      }
      db.query("DELETE FROM groups WHERE id = ?").run(groupId);
      return uploadIds;
    })
    .immediate();
}
