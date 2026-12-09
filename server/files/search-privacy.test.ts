/**
 * Search and ancestor names. A folder's name may take part in matching for a caller only when the caller can see that
 * folder: members of a space see every ancestor, a share recipient or a visitor of an internal/public item only the
 * folders from the item they were given access to downwards. The names of folders above that point must not match,
 * not by full word, not by prefix, and must not influence ranking, snippets or any returned field.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Page, PublicItem, SearchResults } from "../../shared/types";
import { migrate } from "../db";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { indexerOf } from "./runtime";
import { SEARCH_LIMITS } from "./search";
import { errorOf, groupSpace, mkdir, personal, sendJson, upload } from "./testing";

let t: TestApp;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser, eve: TestUser;

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice" });
  bob = t.user({ name: "Bob" });
  carol = t.user({ name: "Carol" });
  dave = t.user({ name: "Dave", role: "admin" });
  eve = t.user({ name: "Eve" });
});
afterAll(async () => {
  indexerOf(t.ctx).stop();
  await t.cleanup();
});

const index = () => indexerOf(t.ctx).drain();
const hits = async (who: TestUser | null, q: string, params: Record<string, string> = {}) => {
  const query = new URLSearchParams({ q, ...params });
  const res = await (who ? who.request(`/api/search?${query}`) : t.request(`/api/search?${query}`));
  if (!res.ok) throw new Error(`search ${q} -> ${res.status} ${await res.text()}`);
  return (await res.json()) as SearchResults;
};
const names = async (who: TestUser | null, q: string, params: Record<string, string> = {}) => (await hits(who, q, params)).hits.map((h) => h.node.name);
const sorted = async (who: TestUser | null, q: string, params: Record<string, string> = {}) => (await names(who, q, params)).sort();
const shareWith = (nodeId: string, who: TestUser, role: "viewer" | "editor" = "viewer") =>
  t.ctx.db.query("INSERT INTO shares (id, node_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(crypto.randomUUID(), nodeId, who.user.id, role, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
const patch = (who: TestUser, id: string, body: unknown) => sendJson(who, `/api/nodes/${id}`, "PATCH", body);

/** Words that must never match for the caller, as full words, as prefixes and as phrases. */
async function expectNoMatch(who: TestUser | null, words: string[], label: string) {
  for (const word of words) {
    for (const q of [word, word.slice(0, Math.max(3, word.length - 2)), word.toUpperCase(), `${word} notes`]) {
      expect([label, q, await names(who, q)]).toEqual([label, q, []]);
    }
  }
}

describe("a public file inside a private folder (the reported prefix oracle)", () => {
  for (const [i, hidden] of ["acquisitionmercury", "secretprojectzephyr"].entries()) {
    test(`the private parent "${hidden}" cannot be found by visitors or other users`, async () => {
      const space = personal(t, alice);
      const parent = await mkdir(alice, space, null, hidden);
      const file = (await upload(alice, space, `readme-${i}.txt`, `Nothing but visibletoken${i} here.`, { parentId: parent.id })).node;
      expect((await patch(alice, file.id, { visibility: "public" })).status).toBe(200);
      await index();
      // The visible file itself is findable; its private parent's name is not, in full or by prefix.
      for (const who of [null, bob, dave]) {
        expect(await names(who, `visibletoken${i}`)).toEqual([`readme-${i}.txt`]);
        await expectNoMatch(who, [hidden], who ? who.user.name : "anonymous");
        expect(await names(who, "nonexistentzzzz")).toEqual([]);
      }
      // The owner can still search by folder name.
      expect(await sorted(alice, hidden)).toEqual([`readme-${i}.txt`, hidden].sort());
      expect(await sorted(alice, hidden.slice(0, hidden.length - 2))).toEqual([`readme-${i}.txt`, hidden].sort());
    });
  }
});

describe("a shared folder below a private parent", () => {
  let parent: { id: string };
  let shared: { id: string };
  let notes: { id: string };
  let deep: { id: string };
  let sub: { id: string };

  beforeAll(async () => {
    const space = personal(t, alice);
    parent = await mkdir(alice, space, null, "TOP-SECRET-PARENT");
    shared = await mkdir(alice, space, parent.id, "Shared Project");
    sub = await mkdir(alice, space, shared.id, "Roadmap");
    notes = (await upload(alice, space, "notes.txt", "meeting minutes about hiring", { parentId: shared.id })).node;
    deep = (await upload(alice, space, "deep.txt", "details of the launch", { parentId: sub.id })).node;
    await upload(alice, space, "private-sibling.txt", "hiring budget", { parentId: parent.id }); // not shared with anyone
    shareWith(shared.id, bob);
    const readers = t.group({ name: "Readers", admin: alice, members: [[carol, "viewer"]] });
    t.ctx.db.query("INSERT INTO shares (id, node_id, group_id, role, created_at, updated_at) VALUES (?, ?, ?, 'viewer', ?, ?)").run(crypto.randomUUID(), shared.id, readers.id, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    await index();
  });

  test("a share recipient cannot match the names above the shared folder", async () => {
    for (const who of [bob, carol]) {
      await expectNoMatch(who, ["TOP-SECRET-PARENT", "top", "secret"], who.user.name);
      expect(await names(who, "parent")).toEqual([]);
      expect(await names(who, "TOP-SECRET")).toEqual([]);
      expect(await names(who, "top secret parent shared")).toEqual([]);
    }
    // ...and the private sibling beside the shared folder is not theirs at all.
    expect(await names(bob, "hiring")).toEqual(["notes.txt"]);
  });

  test("but the shared folder and the folders below it still take part", async () => {
    for (const who of [bob, carol]) {
      // The folder itself first, then everything inside it by the folder's name.
      expect(await sorted(who, "shared project")).toEqual(["Roadmap", "Shared Project", "deep.txt", "notes.txt"]);
      expect((await hits(who, "shared project")).hits[0]!.node.name).toBe("Shared Project");
      expect(await sorted(who, "roadmap")).toEqual(["Roadmap", "deep.txt"]);
      // Terms may be satisfied by different ancestors, by the name and by the content.
      expect(await names(who, "shared notes")).toEqual(["notes.txt"]);
      expect(await names(who, "roadmap deep")).toEqual(["deep.txt"]);
      expect(await names(who, "roadmap launch")).toEqual(["deep.txt"]);
      expect(await names(who, "shared roadmap launch")).toEqual(["deep.txt"]);
    }
    // Hits do not carry the private path.
    const found = (await hits(bob, "notes")).hits[0]!;
    expect(found.node).toMatchObject({ name: "notes.txt", vpath: "/shared/Shared Project/notes.txt" });
    expect(JSON.stringify(await hits(bob, "shared project"))).not.toContain("TOP-SECRET");
  });

  test("renaming the private parent does not make its new name searchable either", async () => {
    expect((await patch(alice, parent.id, { name: "CONFIDENTIAL-MERGER-ORION" })).status).toBe(200);
    // No indexer run: ancestor names are never copied into the index, so there is nothing to catch up on.
    for (const who of [bob, carol]) {
      await expectNoMatch(who, ["CONFIDENTIAL-MERGER-ORION", "orion", "merger"], who.user.name);
      expect(await names(who, "ORIO")).toEqual([]);
      expect(await names(who, "confid")).toEqual([]);
      expect(await names(who, "TOP-SECRET-PARENT")).toEqual([]);
    }
    // The owner finds everything below it by the new name, and no longer by the old one.
    expect(await sorted(alice, "orion")).toEqual(["CONFIDENTIAL-MERGER-ORION", "Roadmap", "Shared Project", "deep.txt", "notes.txt", "private-sibling.txt"].sort());
    expect(await names(alice, "orion notes")).toEqual(["notes.txt"]);
    expect(await names(alice, "top secret")).toEqual([]);
  });

  test("renaming or moving the shared folder takes effect at once, without losing the boundary", async () => {
    const space = personal(t, alice);
    expect((await patch(alice, shared.id, { name: "Renamed Share" })).status).toBe(200);
    expect(await names(bob, "shared project")).toEqual([]);
    expect(await sorted(bob, "renamed share")).toEqual(["Renamed Share", "Roadmap", "deep.txt", "notes.txt"].sort());
    // Moved below another private parent: the new parent does not match, the shared folder keeps working.
    const elsewhere = await mkdir(alice, space, null, "ANOTHER-HIDDEN");
    expect((await sendJson(alice, `/api/nodes/${shared.id}/move`, "POST", { targetParentId: elsewhere.id })).status).toBe(200);
    expect(await names(bob, "another hidden")).toEqual([]);
    expect(await names(bob, "ANOTHER")).toEqual([]);
    expect(await names(bob, "orion")).toEqual([]);
    expect(await sorted(bob, "renamed share")).toEqual(["Renamed Share", "Roadmap", "deep.txt", "notes.txt"].sort());
    // Once the parent itself is shared, its name is theirs to search.
    shareWith(elsewhere.id, bob);
    expect(await sorted(bob, "another hidden")).toEqual(["ANOTHER-HIDDEN", "Renamed Share", "Roadmap", "deep.txt", "notes.txt"].sort());
    t.ctx.db.query("DELETE FROM shares WHERE node_id = ? AND user_id = ?").run(elsewhere.id, bob.user.id);
    expect(await names(bob, "another hidden")).toEqual([]);
    // Revoking the share removes everything.
    t.ctx.db.query("DELETE FROM shares WHERE node_id = ? AND user_id = ?").run(shared.id, bob.user.id);
    expect(await names(bob, "renamed share")).toEqual([]);
    expect(await names(bob, "hiring")).toEqual([]);
    await patch(alice, shared.id, { name: "Shared Project" });
    await sendJson(alice, `/api/nodes/${shared.id}/move`, "POST", { targetParentId: parent.id });
    shareWith(shared.id, bob);
  });

  test("internal and public visibility behave the same way", async () => {
    // Internal: every signed-in user, but only from the shared folder downwards.
    expect((await patch(alice, shared.id, { visibility: "internal" })).status).toBe(200);
    for (const who of [dave, eve]) {
      expect(await sorted(who, "shared project")).toEqual(["Roadmap", "Shared Project", "deep.txt", "notes.txt"].sort());
      await expectNoMatch(who, ["CONFIDENTIAL-MERGER-ORION", "orion", "ANOTHER-HIDDEN"], who.user.name);
    }
    expect(await names(null, "shared project")).toEqual([]);
    // Public: visitors too, never the parent.
    expect((await patch(alice, shared.id, { visibility: "public" })).status).toBe(200);
    expect(await sorted(null, "shared project")).toEqual(["Roadmap", "Shared Project", "deep.txt", "notes.txt"].sort());
    expect(await sorted(null, "roadmap launch")).toEqual(["deep.txt"]);
    await expectNoMatch(null, ["CONFIDENTIAL-MERGER-ORION", "orion"], "anonymous");
    // The public listing and the node endpoints do not show it either.
    const listing = (await (await t.request("/api/public?limit=100")).json()) as Page<PublicItem>;
    expect(JSON.stringify(listing)).not.toContain("CONFIDENTIAL");
    // An item that is public on its own, without its folder, does not make the folder searchable.
    expect((await patch(alice, shared.id, { visibility: "private" })).status).toBe(200);
    expect((await patch(alice, deep.id, { visibility: "public" })).status).toBe(200);
    expect(await names(null, "roadmap")).toEqual([]); // "Roadmap" is a private folder for visitors
    expect(await names(null, "launch")).toEqual(["deep.txt"]);
    expect(await names(null, "shared project")).toEqual([]);
    expect((await patch(alice, deep.id, { visibility: "private" })).status).toBe(200);
  });

  test("a share recipient in a group space sees only their part of it", async () => {
    const team = t.group({ name: "Hidden Team", admin: alice, members: [[eve, "viewer"]] });
    const space = groupSpace(t, team);
    const board = await mkdir(alice, space, null, "BoardOnly");
    const open = await mkdir(alice, space, board.id, "OpenCorner");
    await upload(alice, space, "agenda.txt", "agenda for friday", { parentId: open.id });
    shareWith(open.id, bob);
    await index();
    // Members of the group search every folder name; the outside recipient only the shared corner and below.
    expect(await sorted(eve, "boardonly")).toEqual(["BoardOnly", "OpenCorner", "agenda.txt"].sort());
    expect(await names(bob, "boardonly")).toEqual([]);
    expect(await names(bob, "board")).toEqual([]);
    expect(await sorted(bob, "opencorner")).toEqual(["OpenCorner", "agenda.txt"].sort());
    expect(await names(bob, "opencorner friday")).toEqual(["agenda.txt"]);
    expect(await names(bob, "boardonly friday")).toEqual([]);
  });
});

describe("ranking", () => {
  test("the private path of a hit does not change its score or its place", async () => {
    const space = personal(t, alice);
    const short = await mkdir(alice, space, null, "P");
    const long = await mkdir(alice, space, null, "A very long private parent folder name with many many many secret words in it");
    const a = (await upload(alice, space, "report.txt", "zebra zebra zebra", { parentId: short.id })).node;
    const b = (await upload(alice, space, "report.txt", "zebra zebra zebra", { parentId: long.id })).node;
    shareWith(a.id, bob);
    shareWith(b.id, bob);
    await index();
    const result = await hits(bob, "zebra");
    expect(result.hits).toHaveLength(2);
    // Same name, same content: whatever the length of their private parents' names, the scores are the same.
    expect(result.hits[0]!.score).toBeGreaterThan(0);
    expect(result.hits[0]!.score).toBe(result.hits[1]!.score);
    // The words of the private path never match, so they cannot lift a hit either.
    expect(await names(bob, "secret")).toEqual([]);
    expect(await names(bob, "very long private parent")).toEqual([]);
    // Members search their own paths, and a match in the name outranks a match through a folder.
    expect(await names(alice, "very long private")).toContain("report.txt");
  });

  test("hits found through an ancestor follow the hits found in the item itself", async () => {
    const user = t.user({ name: "Tiers" });
    const space = personal(t, user);
    const reports = await mkdir(user, space, null, "Reports");
    for (let i = 0; i < 5; i++) await upload(user, space, `quarter-${i}.txt`, `figures ${i}`, { parentId: reports.id });
    await upload(user, space, "reports-summary.txt", "summary");
    await index();
    const all = (await hits(user, "reports")).hits;
    expect(all.map((h) => h.node.name).slice(0, 2).sort()).toEqual(["Reports", "reports-summary.txt"]);
    expect(all).toHaveLength(7);
    expect(all.slice(0, 2).every((h) => h.score > 0)).toBe(true);
    expect(all.slice(2).every((h) => h.score === 0 && h.snippet === null)).toBe(true);
    // Paging through both groups has no gaps or repeats.
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: SearchResults = await hits(user, "reports", { limit: "2", ...(cursor ? { cursor } : {}) });
      seen.push(...page.hits.map((h) => h.node.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(all.map((h) => h.node.id));
    expect(new Set(seen).size).toBe(7);
    // The filters apply to both groups.
    expect(await names(user, "reports", { kind: "folder" })).toEqual(["Reports"]);
    expect((await names(user, "reports", { kind: "file" })).length).toBe(6);
    expect((await names(user, "reports quarter", { folderId: reports.id })).length).toBe(5);
    expect(await names(user, "reports", { mimePrefix: "image/" })).toEqual([]);
  });
});

describe("old data and limits", () => {
  test("ancestor names left in the index by an earlier version can neither match nor rank", async () => {
    const space = personal(t, alice);
    const parent = await mkdir(alice, space, null, "PRIOR-VERSION-SECRET");
    const file = (await upload(alice, space, "legacy.txt", "plain content", { parentId: parent.id })).node;
    await patch(alice, file.id, { visibility: "internal" });
    await index();
    const seq = (t.ctx.db.query("SELECT seq FROM nodes WHERE id = ?").get(file.id) as { seq: number }).seq;
    // What the previous implementation stored: the names of all ancestors in the folder_path column.
    t.ctx.db.query("UPDATE search_index SET folder_path = ? WHERE rowid = ?").run("PRIOR-VERSION-SECRET", seq);
    await expectNoMatch(bob, ["PRIOR-VERSION-SECRET"], "bob");
    await expectNoMatch(null, ["PRIOR-VERSION-SECRET"], "anonymous");
    expect(await names(bob, "legacy")).toEqual(["legacy.txt"]);
    // Re-indexing the name cleans it up.
    await patch(alice, file.id, { name: "legacy2.txt" });
    expect((t.ctx.db.query("SELECT folder_path FROM search_index WHERE rowid = ?").get(seq) as { folder_path: string }).folder_path).toBe("");
  });

  test("the migration moves existing databases to the new layout", async () => {
    const space = personal(t, alice);
    const outer = await mkdir(alice, space, null, "MIGRATION-OUTER");
    const inner = await mkdir(alice, space, outer.id, "MigrationInner");
    const file = (await upload(alice, space, "moved.txt", "migrated text", { parentId: inner.id })).node;
    shareWith(inner.id, bob);
    await index();
    // Put the database back into the state the previous version left behind.
    const db = t.ctx.db;
    db.exec("DROP TABLE search_folders");
    db.query("DELETE FROM schema_migrations WHERE name LIKE 'files:003%'").run();
    const seq = (db.query("SELECT seq FROM nodes WHERE id = ?").get(file.id) as { seq: number }).seq;
    db.query("UPDATE search_index SET folder_path = ? WHERE rowid = ?").run("MIGRATION-OUTER MigrationInner", seq);
    migrate(db);
    expect((db.query("SELECT count(*) AS n FROM search_index WHERE folder_path != ''").get() as { n: number }).n).toBe(0);
    expect((db.query("SELECT count(*) AS n FROM search_folders").get() as { n: number }).n).toBe((db.query("SELECT count(*) AS n FROM nodes WHERE kind = 'folder'").get() as { n: number }).n);
    expect(await sorted(bob, "migrationinner")).toEqual(["MigrationInner", "moved.txt"]);
    expect(await names(bob, "migration-outer")).toEqual([]);
    expect(await sorted(alice, "migration-outer")).toEqual(["MIGRATION-OUTER", "MigrationInner", "moved.txt"].sort());
  });

  test("a word that names too many folders is not expanded to their contents", async () => {
    const user = t.user({ name: "Broad" });
    const space = personal(t, user);
    const before = SEARCH_LIMITS.ancestorFolders;
    SEARCH_LIMITS.ancestorFolders = 2;
    try {
      for (const n of [1, 2, 3]) {
        const folder = await mkdir(user, space, null, `wombatfolder ${n}`);
        await upload(user, space, `inside${n}.txt`, `content ${n}`, { parentId: folder.id });
      }
      // Three folders match "wombatfolder": more than the limit, so the term only matches the folders themselves.
      expect((await names(user, "wombatfolder")).sort()).toEqual(["wombatfolder 1", "wombatfolder 2", "wombatfolder 3"]);
      SEARCH_LIMITS.ancestorFolders = 3;
      expect((await names(user, "wombatfolder")).length).toBe(6);
    } finally {
      SEARCH_LIMITS.ancestorFolders = before;
    }
  });

  test("searching for nothing, or for junk, is harmless", async () => {
    for (const q of ["!!!", `"`, "(", "AND OR NOT", "a*", "*", "name:evil"]) expect((await hits(bob, q)).hits).toBeInstanceOf(Array);
    expect((await errorOf(await bob.request("/api/search?q="))).status).toBe(400);
  });
});
