/**
 * GET /api/search and GET /api/public.
 *
 * What a search matches. A term matches a node when it occurs in the node's own name or text, or in the name of a
 * folder above the node that the caller can view: every folder of the spaces they belong to, and from the shared or
 * visible folder downwards for everything else. The names of folders the caller cannot see take no part in matching,
 * ranking, snippets or any returned field. Which folders are visible depends on the caller, so ancestor names are not
 * stored with the node; matching through folders is done here, from `search_folders` (the names of all folders) cut down
 * with accessFilter() and expanded to subtree ranges of `nodes.path`.
 *
 * Results come in two groups: first the nodes that contain every term themselves, ranked by bm25 (a name weighs ten
 * times as much as the text), then the nodes that match only because of the folders they are in, newest first, with
 * score 0.
 */
import { z } from "zod";
import type { Page, PublicItem, SearchHit, SearchResults, SnippetPart } from "../../shared/types";
import { VIEW, accessFilter, getSpace, topmostPaths, type NodeRow } from "../access";
import type { DB } from "../db";
import { type App, type AppContext, fail, queryParams } from "../http";
import { getInstanceSettings } from "../settings-core";
import { loadNode, readCaller } from "./guard";
import { intParam, optionalParam } from "./params";
import { spaceOwnerLabel } from "./paths";
import { Presenter } from "./serialize";
import { decodeCursor, encodeCursor, marks, parseDateParam, subtreeRange } from "./util";

/** Limits of a search. An object so that tests can lower them. */
export const SEARCH_LIMITS = {
  /**
   * How many visible folders the terms of one query may be expanded to (summed over the terms). A term that names more
   * folders than are left only matches nodes by their own name and text.
   */
  ancestorFolders: 5000,
};

const WORD = /[\p{L}\p{N}\p{M}]+/gu;
const MAX_TERMS = 16;

/** One term of a query: a bare word (several when it contains punctuation, e.g. `report_final`) or a "quoted phrase". */
export interface Term {
  words: string[];
  quoted: boolean;
}

/** Splits what a user typed into terms. Operators, punctuation and column filters are dropped; at most 16 terms are kept. */
export function parseTerms(input: string): Term[] {
  const terms: Term[] = [];
  for (const match of input.matchAll(/"([^"]*)"|(\S+)/g)) {
    const quoted = match[1] !== undefined;
    const words = (match[1] ?? match[2] ?? "").match(WORD)?.map((w) => w.slice(0, 100)) ?? [];
    if (words.length === 0) continue;
    terms.push({ words, quoted });
    if (terms.length >= MAX_TERMS) break;
  }
  return terms;
}

/** The FTS5 phrases of a query: the terms are AND-ed and the last one, unless quoted, is prefix-matched. */
function phrasesOf(terms: Term[]): string[] {
  return terms.map((term, i) => `"${term.words.join(" ")}"${i === terms.length - 1 && !term.quoted ? "*" : ""}`);
}

/**
 * Turns what a user typed into a safe FTS5 expression: bare words are AND-ed and the last one is prefix-matched,
 * "quoted phrases" must match as a phrase, and anything else (operators, punctuation, column filters) is dropped.
 * Returns null when nothing searchable remains.
 */
export function buildMatch(input: string): string | null {
  const terms = parseTerms(input);
  return terms.length ? phrasesOf(terms).join(" ") : null;
}

const START = "\u0002";
const END = "\u0003";

/** Splits an FTS5 snippet that uses control-character markers into highlighted and plain parts; null when nothing is highlighted. */
export function parseSnippet(raw: string | null | undefined): SnippetPart[] | null {
  if (!raw || !raw.includes(START)) return null;
  const parts: SnippetPart[] = [];
  let highlight = false;
  for (const piece of raw.split(/([\u0002\u0003])/)) {
    if (piece === START) highlight = true;
    else if (piece === END) highlight = false;
    else if (piece) parts.push({ text: piece.replace(/\s+/g, " "), highlight });
  }
  return parts.length ? parts : null;
}

interface Sql {
  sql: string;
  params: (string | number)[];
}

/** Parenthesizes and combines conditions. */
function join(parts: Sql[], operator: "AND" | "OR"): Sql {
  return { sql: parts.map((part) => `(${part.sql})`).join(` ${operator} `), params: parts.flatMap((part) => part.params) };
}

/** Matches phrases in the node's own name and text, never in the legacy `folder_path` column. */
const ownMatch = (phrases: string[]) => `{name content} : (${phrases.join(" ")})`;

/**
 * For each phrase, the topmost folders the caller can view whose name matches it. A phrase that names more folders than
 * SEARCH_LIMITS.ancestorFolders (summed over the phrases) gets none, so it only matches nodes by their own name or text.
 */
function visibleFolders(db: DB, phrases: string[], access: Sql): string[][] {
  let budget = SEARCH_LIMITS.ancestorFolders;
  return phrases.map((match) => {
    if (budget <= 0) return [];
    const rows = db
      .query(`SELECT n.path FROM search_folders f JOIN nodes n ON n.seq = f.rowid WHERE search_folders MATCH ? AND n.deleted_at IS NULL AND ${access.sql} LIMIT ?`)
      .all(match, ...access.params, budget + 1) as { path: string }[];
    if (rows.length > budget) return [];
    const paths = topmostPaths(rows.map((row) => row.path));
    budget -= paths.length;
    return paths;
  });
}

/** One stretch of the path order, `lo <= path < hi`, and the phrases (bit i = phrase i) that a visible folder above it matched. */
export type Piece = [lo: string, hi: string, mask: number];

/**
 * Cuts the subtrees of the folders that matched phrases (`folders[i]` for phrase i, topmost folders only, so a subtree
 * is either inside another one or apart from it) into consecutive pieces of the path order on which the set of phrases
 * is constant, so that the search can walk the pieces with the `nodes_path` index and read off, for every node, which
 * phrases its ancestors satisfy. A folder's own row is part of its piece: it satisfies the phrase with its own name anyway.
 * Stretches that no folder covers are left out.
 */
export function coverage(folders: string[][]): Piece[] {
  const events = new Map<string, { bit: number; delta: 1 | -1 }[]>();
  const add = (at: string, bit: number, delta: 1 | -1) => {
    const list = events.get(at);
    if (list) list.push({ bit, delta });
    else events.set(at, [{ bit, delta }]);
  };
  folders.forEach((paths, bit) => {
    for (const path of paths) {
      add(path, bit, 1);
      add(subtreeRange(path)[1], bit, -1);
    }
  });
  const cuts = [...events.keys()].sort(); // paths are ASCII, so this is also SQLite's BINARY order
  const open = new Array<number>(folders.length).fill(0);
  const pieces: Piece[] = [];
  for (let k = 0; k < cuts.length - 1; k++) {
    for (const { bit, delta } of events.get(cuts[k]!)!) open[bit]! += delta;
    const mask = open.reduce((bits, count, bit) => (count > 0 ? bits | (1 << bit) : bits), 0);
    if (mask) pieces.push([cuts[k]!, cuts[k + 1]!, mask]);
  }
  return pieces;
}

interface Ranked {
  seq: number;
  tier: number;
  score: number;
}

/**
 * The SQL that lists the hits for a query in result order (`seq, tier, score`): tier 0 are nodes that match every
 * phrase themselves, tier 1 nodes that match only with the help of the names of visible folders above them. `where` are
 * the conditions every hit must meet (not deleted, visible to the caller, filters).
 */
export function rankQuery(db: DB, phrases: string[], access: Sql, where: Sql, limit: number, offset: number): Sql {
  const own = ownMatch(phrases);
  const arms: Sql[] = [
    {
      sql: `SELECT n.seq AS seq, 0 AS tier, bm25(search_index, 10.0, 0.0, 1.0) AS score, '' AS ts
            FROM search_index JOIN nodes n ON n.seq = search_index.rowid
            WHERE search_index MATCH ? AND ${where.sql}`,
      params: [own, ...where.params],
    },
  ];
  const folders = visibleFolders(db, phrases, access);
  const pieces = coverage(folders);
  if (pieces.length) {
    // Every phrase has to be found in the node itself or in a visible folder above it, and at least one of them in
    // a folder (which is what being in a piece means). The pieces drive the query through the path index; the planner
    // would otherwise rather read the whole space once per piece.
    const perPhrase = phrases.map((phrase, bit): Sql => {
      const itself: Sql = { sql: "n.seq IN (SELECT rowid FROM search_index WHERE search_index MATCH ?)", params: [ownMatch([phrase])] };
      return folders[bit]!.length ? join([{ sql: `s.mask & ${1 << bit}`, params: [] }, itself], "OR") : itself;
    });
    const notTier0: Sql = { sql: "n.seq NOT IN (SELECT rowid FROM search_index WHERE search_index MATCH ?)", params: [own] };
    const all = join([where, ...perPhrase, notTier0], "AND");
    arms.push({
      sql: `SELECT n.seq AS seq, 1 AS tier, 0.0 AS score, n.updated_at AS ts
            FROM (SELECT json_extract(value, '$[0]') AS lo, json_extract(value, '$[1]') AS hi, json_extract(value, '$[2]') AS mask FROM json_each(?)) s
            CROSS JOIN nodes n INDEXED BY nodes_path
            WHERE n.path >= s.lo AND n.path < s.hi AND ${all.sql}`,
      params: [JSON.stringify(pieces), ...all.params],
    });
  }
  return {
    sql: `SELECT seq, tier, score FROM (${arms.map((arm) => arm.sql).join(" UNION ALL ")}) ORDER BY tier, score, ts DESC, seq LIMIT ? OFFSET ?`,
    params: [...arms.flatMap((arm) => arm.params), limit, offset],
  };
}

const searchQuery = z.object({
  q: z.string().min(1).max(500),
  spaceId: optionalParam,
  folderId: optionalParam,
  kind: z.enum(["file", "folder"]).optional(),
  mimePrefix: optionalParam,
  modifiedAfter: optionalParam,
  modifiedBefore: optionalParam,
  limit: intParam(1, 100, 20),
  cursor: z.string().optional(),
});

export function registerSearchRoutes(app: App, ctx: AppContext) {
  const { db } = ctx;

  app.get("/api/search", (c) => {
    const who = readCaller(c);
    if (!who.userId && !getInstanceSettings(db).publicListing) throw fail.unauthorized();
    const query = queryParams(c, searchQuery);
    const terms = parseTerms(query.q);
    if (terms.length === 0) return c.json({ hits: [], nextCursor: null } satisfies SearchResults);
    const phrases = phrasesOf(terms);

    const access: Sql = accessFilter(db, who.principal, "n");
    const conditions: Sql[] = [{ sql: "n.deleted_at IS NULL", params: [] }, access];
    if (query.spaceId) conditions.push({ sql: "n.space_id = ?", params: [query.spaceId] });
    if (query.folderId) {
      const folder = loadNode(ctx, who, query.folderId, VIEW);
      if (folder.node.kind !== "folder") throw fail.invalid("folderId must be a folder");
      const [lo, hi] = subtreeRange(folder.node.path);
      conditions.push({ sql: "n.path > ? AND n.path < ?", params: [lo, hi] });
    }
    if (query.kind) conditions.push({ sql: "n.kind = ?", params: [query.kind] });
    if (query.mimePrefix) {
      const prefix = query.mimePrefix.toLowerCase();
      conditions.push({ sql: "substr(n.mime_type, 1, ?) = ?", params: [prefix.length, prefix] });
    }
    if (query.modifiedAfter) conditions.push({ sql: "n.updated_at >= ?", params: [parseDateParam("modifiedAfter", query.modifiedAfter)] });
    if (query.modifiedBefore) conditions.push({ sql: "n.updated_at <= ?", params: [parseDateParam("modifiedBefore", query.modifiedBefore)] });
    const cursor = decodeCursor<{ o: number }>(query.cursor);
    const offset = cursor && Number.isSafeInteger(cursor.o) && cursor.o >= 0 ? cursor.o : 0;

    let ranked: Ranked[];
    try {
      const ranking = rankQuery(db, phrases, access, join(conditions, "AND"), query.limit + 1, offset);
      ranked = db.query(ranking.sql).all(...ranking.params) as Ranked[];
    } catch (error) {
      if (/fts5|syntax/i.test(String((error as Error).message))) throw fail.invalid("That search could not be understood");
      throw error;
    }
    const more = ranked.length > query.limit;
    const page = more ? ranked.slice(0, query.limit) : ranked;
    const bySeq = new Map(
      page.length ? (db.query(`SELECT * FROM nodes WHERE seq IN (${marks(page.length)})`).all(...page.map((hit) => hit.seq)) as NodeRow[]).map((row) => [row.seq, row]) : [],
    );
    const found = page.flatMap((hit) => {
      const row = bySeq.get(hit.seq);
      return row ? [{ row, tier: hit.tier, score: hit.score }] : [];
    });
    const nodes = new Presenter(ctx, who).nodesFor(found.map((hit) => hit.row));
    // The excerpt shows where the text of a file contains any of the terms (also for hits found through a folder).
    const snippetOf = db.query("SELECT snippet(search_index, 2, char(2), char(3), '…', 24) AS s FROM search_index WHERE search_index MATCH ? AND rowid = ?");
    const textMatch = `{content} : (${phrases.join(" OR ")})`;
    const hits: SearchHit[] = found.map((hit, i) => ({
      node: nodes[i]!,
      snippet: hit.row.kind === "file" ? parseSnippet((snippetOf.get(textMatch, hit.row.seq) as { s: string } | null)?.s) : null,
      score: hit.tier === 0 ? -hit.score : 0,
    }));
    const out: SearchResults = { hits, nextCursor: more ? encodeCursor({ o: offset + query.limit }) : null };
    return c.json(out);
  });

  app.get("/api/public", (c) => {
    const who = readCaller(c);
    if (!who.userId && !getInstanceSettings(db).publicListing) throw fail.unauthorized();
    const query = queryParams(c, z.object({ limit: intParam(1, 100, 50), cursor: z.string().optional() }));
    if (!getInstanceSettings(db).allowPublicSharing) return c.json({ items: [], nextCursor: null } satisfies Page<PublicItem>);
    const cursor = decodeCursor<{ u: string; i: string }>(query.cursor);
    const rows = db
      .query(
        `SELECT n.* FROM nodes n
         WHERE n.visibility != 'private' AND n.visibility = 'public' AND n.deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM nodes a WHERE a.visibility != 'private' AND a.visibility = 'public' AND a.id != n.id AND substr(n.path, 1, length(a.path)) = a.path)
           ${cursor ? "AND (n.updated_at < ? OR (n.updated_at = ? AND n.id > ?))" : ""}
         ORDER BY n.updated_at DESC, n.id ASC LIMIT ?`,
      )
      .all(...(cursor ? [cursor.u, cursor.u, cursor.i] : []), query.limit + 1) as NodeRow[];
    const more = rows.length > query.limit;
    const page = more ? rows.slice(0, query.limit) : rows;
    const nodes = new Presenter(ctx, who).nodesFor(page);
    const items: PublicItem[] = page.map((row, i) => ({ node: nodes[i]!, ownerLabel: spaceOwnerLabel(db, getSpace(db, row.space_id)!) }));
    const last = page[page.length - 1];
    return c.json({ items, nextCursor: more && last ? encodeCursor({ u: last.updated_at, i: last.id }) : null } satisfies Page<PublicItem>);
  });
}
