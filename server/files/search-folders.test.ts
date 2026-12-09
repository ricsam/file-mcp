/**
 * Searching through the names of the folders a node is in: which pieces of the path order a folder name covers, how
 * several terms combine over nested folders, very common folder names, and that the query is driven by the path index.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SearchResults } from "../../shared/types";
import { accessFilter, topmostPaths } from "../access";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { indexerOf } from "./runtime";
import { type Piece, buildMatch, coverage, parseTerms, rankQuery } from "./search";
import { indexNewNode } from "./search-index";
import { mkdir, personal, upload } from "./testing";
import { createFolder, insertNode } from "./tree";

describe("coverage of folder subtrees", () => {
  /** What the pieces say about a path: the phrases of the piece that contains it. */
  const maskAt = (pieces: Piece[], path: string) => pieces.reduce((mask, [lo, hi, bits]) => (lo <= path && path < hi ? mask | bits : mask), 0);

  test("nothing is covered by no folders", () => {
    expect(coverage([])).toEqual([]);
    expect(coverage([[], []])).toEqual([]);
  });

  test("a folder covers itself and everything inside it, and nothing beside it", () => {
    const pieces = coverage([["/a/b/"]]);
    expect(pieces).toEqual([["/a/b/", "/a/b0", 1]]);
    expect(maskAt(pieces, "/a/b/")).toBe(1);
    expect(maskAt(pieces, "/a/b/c/d/")).toBe(1);
    expect(maskAt(pieces, "/a/")).toBe(0);
    expect(maskAt(pieces, "/a/bb/")).toBe(0);
    expect(maskAt(pieces, "/a/c/")).toBe(0);
  });

  test("nested folders of different phrases split the outer one around the inner one", () => {
    const pieces = coverage([["/x/"], ["/x/y/"]]);
    expect(pieces).toEqual([
      ["/x/", "/x/y/", 0b01],
      ["/x/y/", "/x/y0", 0b11],
      ["/x/y0", "/x0", 0b01],
    ]);
  });

  test("a folder that matches two phrases carries both", () => {
    expect(coverage([["/x/"], ["/x/"]])).toEqual([["/x/", "/x0", 0b11]]);
    expect(coverage([["/x/", "/z/"], ["/z/"]])).toEqual([
      ["/x/", "/x0", 0b01],
      ["/z/", "/z0", 0b11],
    ]);
  });

  test("pieces agree with the folders for random trees and phrases", () => {
    let seed = 99;
    const random = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
    const id = () => Array.from({ length: 3 }, () => "0123456789abcdef"[Math.floor(random() * 16)]).join("");
    for (let round = 0; round < 200; round++) {
      // A random tree of ids (a path is "/id/id/.../").
      const paths: string[] = [];
      const grow = (prefix: string, depth: number) => {
        for (let i = 0, n = 1 + Math.floor(random() * 3); i < n; i++) {
          const path = `${prefix}${id()}/`;
          if (paths.includes(path)) continue;
          paths.push(path);
          if (depth < 3 && random() < 0.7) grow(path, depth + 1);
        }
      };
      grow("/", 0);
      const phraseCount = 1 + Math.floor(random() * 4);
      const folders = Array.from({ length: phraseCount }, () => topmostPaths(paths.filter(() => random() < 0.3)));
      const pieces = coverage(folders);
      // Ordered, apart from each other, never empty.
      for (const [i, [lo, hi, mask]] of pieces.entries()) {
        expect(lo < hi).toBe(true);
        expect(mask).toBeGreaterThan(0);
        if (i > 0) expect(pieces[i - 1]![1] <= lo).toBe(true);
      }
      for (const path of paths) {
        const expected = folders.reduce((mask, list, bit) => (list.some((folder) => path.startsWith(folder)) ? mask | (1 << bit) : mask), 0);
        expect([round, path, maskAt(pieces, path)]).toEqual([round, path, expected]);
      }
    }
  });
});

describe("terms", () => {
  test("parseTerms keeps words and phrases, drops syntax, and caps the number of terms", () => {
    expect(parseTerms(`Quarterly "exact phrase" report_final -x`)).toEqual([
      { words: ["Quarterly"], quoted: false },
      { words: ["exact", "phrase"], quoted: true },
      { words: ["report", "final"], quoted: false },
      { words: ["x"], quoted: false },
    ]);
    expect(parseTerms("!!! ---")).toEqual([]);
    expect(parseTerms(Array.from({ length: 40 }, (_, i) => `w${i}`).join(" "))).toHaveLength(16);
    // buildMatch is still what the terms say.
    expect(buildMatch(`a "b c" d`)).toBe(`"a" "b c" "d"*`);
  });
});

describe("folder names as search terms", () => {
  let t: TestApp;
  let alice: TestUser;
  let bob: TestUser;

  beforeAll(async () => {
    t = await testApp();
    alice = t.user({ name: "Alice" });
    bob = t.user({ name: "Bob" });
  });
  afterAll(async () => {
    indexerOf(t.ctx).stop();
    await t.cleanup();
  });

  const index = () => indexerOf(t.ctx).drain();
  const hits = async (who: TestUser, q: string, params: Record<string, string> = {}) => {
    const res = await who.request(`/api/search?${new URLSearchParams({ q, ...params })}`);
    if (!res.ok) throw new Error(`search ${q} -> ${res.status} ${await res.text()}`);
    return (await res.json()) as SearchResults;
  };
  const names = async (who: TestUser, q: string, params: Record<string, string> = {}) => (await hits(who, q, params)).hits.map((h) => h.node.name);
  const sorted = async (who: TestUser, q: string, params: Record<string, string> = {}) => (await names(who, q, params)).sort();

  test("every term may be satisfied by a different folder above the file, or by the file itself", async () => {
    const space = personal(t, alice);
    const acme = await mkdir(alice, space, null, "Acme");
    const invoices = await mkdir(alice, space, acme.id, "Invoices");
    const year = await mkdir(alice, space, acme.id, "2024");
    const zebra = await mkdir(alice, space, acme.id, "Zebra");
    await upload(alice, space, "notes.txt", "payment terms", { parentId: invoices.id });
    await upload(alice, space, "summary.txt", "totals for the year", { parentId: year.id });
    await upload(alice, space, "tail.txt", "last words", { parentId: zebra.id });
    await upload(alice, space, "acme-2024.txt", "mentions both", { parentId: null });
    await index();

    // "acme" only through the folder, "2024" only through the nested folder: not the siblings, wherever they sort.
    expect(await sorted(alice, "acme 2024")).toEqual(["2024", "acme-2024.txt", "summary.txt"]);
    expect(await sorted(alice, "acme invoices")).toEqual(["Invoices", "notes.txt"]);
    expect(await sorted(alice, "acme 2024 summary")).toEqual(["summary.txt"]);
    expect(await sorted(alice, "acme 2024 totals")).toEqual(["summary.txt"]);
    expect(await sorted(alice, "acme invoices 2024")).toEqual([]);
    expect(await sorted(alice, "invoices 2024")).toEqual([]);
    expect(await sorted(alice, "acme")).toEqual(["2024", "Acme", "Invoices", "Zebra", "acme-2024.txt", "notes.txt", "summary.txt", "tail.txt"]);
    // The first group holds the nodes that contain every term themselves.
    const found = (await hits(alice, "acme 2024")).hits;
    expect(found[0]!.node.name).toBe("acme-2024.txt");
    expect(found[0]!.score).toBeGreaterThan(0);
    expect(found.slice(1).every((hit) => hit.score === 0)).toBe(true);
    // Text matches inside a hit found through a folder are still highlighted.
    const text = (await hits(alice, "acme totals")).hits;
    expect(text.map((hit) => hit.node.name)).toEqual(["summary.txt"]);
    expect(text[0]!.snippet?.filter((part) => part.highlight).map((part) => part.text.toLowerCase())).toEqual(["totals"]);
  });

  test("one folder can satisfy several terms, and sibling folders with the same word all count", async () => {
    const user = t.user({ name: "Siblings" });
    const space = personal(t, user);
    const one = await mkdir(user, space, null, "Shared Project");
    const two = await mkdir(user, space, null, "Shared Project Archive");
    const other = await mkdir(user, space, null, "Elsewhere");
    await upload(user, space, "in-one.txt", "x", { parentId: one.id });
    await upload(user, space, "in-two.txt", "x", { parentId: two.id });
    await upload(user, space, "in-other.txt", "x", { parentId: other.id });
    await index();
    expect(await sorted(user, "shared project in")).toEqual(["in-one.txt", "in-two.txt"]);
    expect(await sorted(user, "shared archive in")).toEqual(["in-two.txt"]);
    expect(await sorted(user, "project in")).toEqual(["in-one.txt", "in-two.txt"]);
    expect(await sorted(user, "elsewhere in")).toEqual(["in-other.txt"]);
    // A quoted phrase has to be in one folder name.
    expect(await sorted(user, `"shared project" in`)).toEqual(["in-one.txt", "in-two.txt"]);
    expect(await sorted(user, `"project shared" in`)).toEqual([]);
    expect(await sorted(user, `"shared archive" in`)).toEqual([]);
  });

  test("a folder name that is common is still expanded, however many folders have it", async () => {
    const user = t.user({ name: "Many Clients" });
    const space = personal(t, user);
    const clients = 220; // more than the first implementation's limit of 200 folders
    // Straight into the tree (a file row without a version is enough for searching), as 220 uploads would take seconds.
    t.ctx.db.transaction(() => {
      const db = t.ctx.db;
      const owner = { id: space };
      for (let i = 0; i < clients; i++) {
        const docs = createFolder(db, owner, createFolder(db, owner, null, `client ${i}`, user.user.id), "invoices", user.user.id);
        const file = insertNode(db, { space: owner, parent: docs, name: `doc-${i}.txt`, kind: "file", userId: user.user.id, size: 10, mimeType: "text/plain" });
        indexNewNode(db, file, { versionId: "none", content: `invoice number ${i}` });
      }
    })();
    const everyone: string[] = [];
    let cursor: string | null = null;
    do {
      const page: SearchResults = await hits(user, "invoices doc", { limit: "100", ...(cursor ? { cursor } : {}) });
      everyone.push(...page.hits.map((hit) => hit.node.name));
      cursor = page.nextCursor;
    } while (cursor);
    expect(everyone).toHaveLength(clients);
    expect(new Set(everyone).size).toBe(clients);
    expect(await names(user, "invoices", { kind: "file" })).toHaveLength(20); // paged
    // None of them contains "invoices" itself: all are found through their folder.
    expect((await hits(user, "invoices doc")).hits.every((hit) => hit.score === 0)).toBe(true);
    // The index drives the query: each covered subtree is a range of the path index, never a scan of the space.
    const principal = { userId: user.user.id, groupRoles: new Map() };
    const access = accessFilter(t.ctx.db, principal, "n");
    const where = { sql: `n.deleted_at IS NULL AND ${access.sql}`, params: access.params };
    const ranking = rankQuery(t.ctx.db, ['"invoices"', '"doc"*'], access, where, 21, 0);
    const plan = (t.ctx.db.query(`EXPLAIN QUERY PLAN ${ranking.sql}`).all(...ranking.params) as { detail: string }[]).map((row) => row.detail);
    expect(plan.some((line) => /SEARCH n USING INDEX nodes_path \(path>\? AND path<\?\)/.test(line))).toBe(true);
    expect(plan.some((line) => /nodes_parent/.test(line))).toBe(false);
  });
});
