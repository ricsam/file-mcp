/** Folder and space-root listings: sorting with keyset pagination (folders first). */
import { z } from "zod";
import type { Listing } from "../../shared/types";
import { type AccessResult, type NodeRow, type SpaceRow, childrenAccess, spaceRootAccess } from "../access";
import type { DB } from "../db";
import { fail } from "../http";
import { intParam } from "./params";
import type { Caller } from "./guard";
import type { Presenter } from "./serialize";
import { decodeCursor, encodeCursor } from "./util";

export const listQuery = z.object({
  sort: z.enum(["name", "updated", "size"]).optional().default("name"),
  order: z.enum(["asc", "desc"]).optional().default("asc"),
  limit: intParam(1, 1000, 200),
  cursor: z.string().optional(),
});
export type ListQuery = z.infer<typeof listQuery>;

const KEY = { name: "name_key", updated: "updated_at", size: "size" } as const;
const RANK = "(CASE kind WHEN 'folder' THEN 0 ELSE 1 END)";

interface Cursor {
  s: string;
  o: string;
  r: number;
  k: string | number;
  i: string;
}

/** Live children of a folder (or of a space root when `parent` is null), as FileNodes with the caller's access. */
export function listChildren(db: DB, presenter: Presenter, who: Caller, space: SpaceRow, parent: { row: NodeRow; access: AccessResult } | null, query: ListQuery): Listing {
  const key = KEY[query.sort];
  const dir = query.order === "asc" ? "ASC" : "DESC";
  const cmp = query.order === "asc" ? ">" : "<";
  const where: string[] = ["deleted_at IS NULL"];
  const params: (string | number)[] = [];
  if (parent) {
    where.push("parent_id = ?");
    params.push(parent.row.id);
  } else {
    where.push("space_id = ?", "parent_id IS NULL");
    params.push(space.id);
  }
  const cursor = decodeCursor<Cursor>(query.cursor);
  if (cursor) {
    if (cursor.s !== query.sort || cursor.o !== query.order || typeof cursor.i !== "string") throw fail.invalid("This cursor belongs to a different sort order");
    where.push(`(${RANK} > ? OR (${RANK} = ? AND (${key} ${cmp} ? OR (${key} = ? AND id > ?))))`);
    params.push(cursor.r, cursor.r, cursor.k, cursor.k, cursor.i);
  }
  const rows = db.query(`SELECT * FROM nodes WHERE ${where.join(" AND ")} ORDER BY ${RANK} ASC, ${key} ${dir}, id ASC LIMIT ?`).all(...params, query.limit + 1) as NodeRow[];
  const more = rows.length > query.limit;
  const page = more ? rows.slice(0, query.limit) : rows;

  const parentAccess = parent ? parent.access : spaceRootAccess(space, who.principal);
  const access = childrenAccess(db, who.principal, parentAccess, page);
  const parentVpath = parent ? presenter.paths.vpathOf(parent.row) : presenter.paths.spaceBase(space.id);
  const items = presenter.nodes(
    page.map((row) => ({ row, access: access.get(row.id)! })),
    { parentVpath },
  );
  const last = page[page.length - 1];
  const nextCursor = more && last ? encodeCursor({ s: query.sort, o: query.order, r: last.kind === "folder" ? 0 : 1, k: query.sort === "name" ? last.name_key : query.sort === "updated" ? last.updated_at : last.size, i: last.id } satisfies Cursor) : null;
  return { items, nextCursor };
}
