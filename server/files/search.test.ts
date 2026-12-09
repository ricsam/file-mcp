import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Page, PublicItem, SearchResults } from "../../shared/types";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { MIME, makeDocx, makePdf } from "./fixtures";
import { reconcileIndex } from "./indexer";
import { indexerOf } from "./runtime";
import { buildMatch, parseSnippet } from "./search";
import { errorOf, groupSpace, mkdir, personal, sendJson, upload } from "./testing";

let t: TestApp;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser;

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice" });
  bob = t.user({ name: "Bob" });
  carol = t.user({ name: "Carol" });
  dave = t.user({ name: "Dave", role: "admin" });
});
afterAll(async () => {
  indexerOf(t.ctx).stop();
  await t.cleanup();
});

const index = () => indexerOf(t.ctx).drain();
const search = async (user: TestUser | null, q: string, params: Record<string, string> = {}) => {
  const query = new URLSearchParams({ q, ...params });
  const res = await (user ? user.request(`/api/search?${query}`) : t.request(`/api/search?${query}`));
  if (!res.ok) throw new Error(`search ${q} -> ${res.status} ${await res.text()}`);
  return (await res.json()) as SearchResults;
};
const names = async (user: TestUser | null, q: string, params: Record<string, string> = {}) => (await search(user, q, params)).hits.map((h) => h.node.name);
const share = (nodeId: string, user: TestUser, role: "viewer" | "editor" = "viewer") =>
  t.ctx.db.query("INSERT INTO shares (id, node_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(crypto.randomUUID(), nodeId, user.user.id, role, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
const withSettings = async (patch: Partial<ReturnType<typeof getInstanceSettings>>, fn: () => Promise<void>) => {
  const before = getInstanceSettings(t.ctx.db);
  setInstanceSettings(t.ctx.db, { ...before, ...patch });
  try {
    await fn();
  } finally {
    setInstanceSettings(t.ctx.db, before);
  }
};

describe("query building", () => {
  test("words are AND-ed, the last one is a prefix, phrases stay together", () => {
    expect(buildMatch("quarterly report")).toBe(`"quarterly" "report"*`);
    expect(buildMatch("  one  ")).toBe(`"one"*`);
    expect(buildMatch(`"exact phrase" other`)).toBe(`"exact phrase" "other"*`);
    expect(buildMatch(`other "exact phrase"`)).toBe(`"other" "exact phrase"`);
    expect(buildMatch("report_final-v2.pdf")).toBe(`"report final v2 pdf"*`);
    expect(buildMatch("Überprüfung café")).toBe(`"Überprüfung" "café"*`);
  });

  test("operators, syntax characters and unbalanced quotes are neutralized", () => {
    expect(buildMatch("foo AND bar OR baz NOT qux NEAR(a b)")).toBe(`"foo" "AND" "bar" "OR" "baz" "NOT" "qux" "NEAR a" "b"*`);
    expect(buildMatch(`name:secret -x ^y *z (a)`)).toBe(`"name secret" "x" "y" "z" "a"*`);
    expect(buildMatch(`"unbalanced quote`)).toBe(`"unbalanced" "quote"*`);
    expect(buildMatch(`say "" nothing`)).toBe(`"say" "nothing"*`);
    expect(buildMatch(`foo" OR 1=1 --`)).toBe(`"foo" "OR" "1 1"*`);
    expect(buildMatch("!!! ---")).toBeNull();
    expect(buildMatch("")).toBeNull();
    expect(buildMatch(Array.from({ length: 50 }, (_, i) => `w${i}`).join(" "))!.split(" ")).toHaveLength(16);
  });

  test("snippets are split into plain and highlighted parts", () => {
    expect(parseSnippet("a \u0002match\u0003 here")).toEqual([
      { text: "a ", highlight: false },
      { text: "match", highlight: true },
      { text: " here", highlight: false },
    ]);
    expect(parseSnippet("\u0002one\u0003 \u0002two\u0003")?.map((p) => p.highlight)).toEqual([true, false, true]);
    expect(parseSnippet("no highlight")).toBeNull();
    expect(parseSnippet("")).toBeNull();
    expect(parseSnippet("multi\nline   \u0002x\u0003")?.[0]).toEqual({ text: "multi line ", highlight: false });
  });
});

describe("indexing and search", () => {
  test("finds files by content with a highlighted snippet, by name and by folder name", async () => {
    const space = personal(t, alice);
    const folder = await mkdir(alice, space, null, "Invoices 2024");
    const file = (await upload(alice, space, "march.txt", "The quarterly revenue exceeded every forecast we made.", { parentId: folder.id })).node;
    // Names (and folders) are searchable immediately; content once the indexer has run.
    expect(await names(alice, "march")).toEqual(["march.txt"]);
    expect(await names(alice, "quarterly")).toEqual([]);
    await index();

    const byContent = await search(alice, "quarterly revenue");
    expect(byContent.hits).toHaveLength(1);
    expect(byContent.hits[0]).toMatchObject({ node: { id: file.id, name: "march.txt", vpath: "/me/Invoices 2024/march.txt" } });
    expect(Array.isArray(byContent.hits[0]!.snippet)).toBe(true); // (Bun's toMatchObject would clobber the value with the matcher)
    expect(byContent.hits[0]!.score).toBeGreaterThan(0);
    const highlights = byContent.hits[0]!.snippet!.filter((p) => p.highlight).map((p) => p.text.toLowerCase());
    expect(highlights).toEqual(["quarterly", "revenue"]);
    expect(byContent.hits[0]!.snippet!.map((p) => p.text).join("")).toContain("exceeded every forecast");

    // Prefix on the last word, phrases, case and diacritics.
    expect(await names(alice, "quart")).toEqual(["march.txt"]);
    expect(await names(alice, `"quarterly revenue"`)).toEqual(["march.txt"]);
    expect(await names(alice, `"revenue quarterly"`)).toEqual([]);
    expect(await names(alice, "QUARTERLY")).toEqual(["march.txt"]);
    expect(await names(alice, "forecast nonexistentword")).toEqual([]);
    // The folder's name matches the files inside it (and the folder itself), without a content snippet.
    const byFolder = await search(alice, "invoices");
    expect(byFolder.hits.map((h) => h.node.name).sort()).toEqual(["Invoices 2024", "march.txt"]);
    expect(byFolder.hits.every((h) => h.snippet === null)).toBe(true);
    // Operators and junk never break the query.
    for (const q of [`foo" OR 1=1 --`, "AND", "NEAR(", "name:march", "*", "(((", `"`, "\\", "%_"]) expect((await search(alice, q)).hits).toBeInstanceOf(Array);
    expect(await names(alice, "name:march")).toEqual([]); // column filters are not supported: "name march" is just a phrase
    expect((await search(alice, "!!!")).hits).toEqual([]);
  });

  test("name matches rank above content-only matches", async () => {
    const user = t.user({ name: "Ranker" });
    const space = personal(t, user);
    await upload(user, space, "notes.txt", "meeting about the zebrafish project and other things");
    await upload(user, space, "zebrafish.txt", "completely unrelated text");
    await upload(user, space, "also.txt", "zebrafish zebrafish zebrafish");
    await index();
    const hits = await names(user, "zebrafish");
    expect(hits[0]).toBe("zebrafish.txt");
    expect(hits).toHaveLength(3);
    expect(await names(user, "zebrafish", { kind: "file" })).toHaveLength(3);
  });

  test("a new version replaces the searchable content", async () => {
    const user = t.user({ name: "Versioned Search" });
    const space = personal(t, user);
    const first = await upload(user, space, "evolving.txt", "alpha content only in version one");
    await index();
    expect(await names(user, "alpha")).toEqual(["evolving.txt"]);
    await upload(user, space, "evolving.txt", "beta content only in version two");
    await index();
    expect(await names(user, "alpha")).toEqual([]);
    expect(await names(user, "beta")).toEqual(["evolving.txt"]);
    // Restoring the first version brings its text back.
    await user.request(`/api/nodes/${first.node.id}/versions/${first.version.id}/restore`, { method: "POST" });
    await index();
    expect(await names(user, "alpha")).toEqual(["evolving.txt"]);
    expect(await names(user, "beta")).toEqual([]);
    const state = t.ctx.db.query("SELECT status, version_id, error FROM search_state WHERE node_seq = (SELECT seq FROM nodes WHERE id = ?)").get(first.node.id) as { status: string; version_id: string };
    expect(state.status).toBe("indexed");
  });

  test("PDF and Office documents are searchable by their text; binary files only by name", async () => {
    const user = t.user({ name: "Documents" });
    const space = personal(t, user);
    await upload(user, space, "contract.pdf", makePdf("Indemnification clause applies"), { contentType: MIME.pdf });
    await upload(user, space, "letter.docx", makeDocx("Dear customer thank you for the purchase of the gizmo"), { contentType: MIME.docx });
    await upload(user, space, "photo.png", new Uint8Array([137, 80, 78, 71, 0, 0, 0]), { contentType: "image/png" });
    await index();
    expect(await names(user, "indemnification")).toEqual(["contract.pdf"]);
    expect(await names(user, "gizmo")).toEqual(["letter.docx"]);
    expect(await names(user, "photo")).toEqual(["photo.png"]);
    const states = t.ctx.db.query("SELECT n.name, s.status, s.error FROM search_state s JOIN nodes n ON n.seq = s.node_seq WHERE n.space_id = ? ORDER BY n.name").all(space) as { name: string; status: string; error: string | null }[];
    expect(states).toEqual([
      { name: "contract.pdf", status: "indexed", error: null },
      { name: "letter.docx", status: "indexed", error: null },
      { name: "photo.png", status: "skipped", error: "not a text-based format" },
    ]);
  });

  test("corrupt documents are marked failed with the reason and do not stop the indexer", async () => {
    const user = t.user({ name: "Corrupt" });
    const space = personal(t, user);
    await upload(user, space, "broken.pdf", "%PDF-1.4 definitely broken", { contentType: MIME.pdf });
    await upload(user, space, "fine.txt", "fine content here");
    const quiet = console.error;
    console.error = () => {};
    await index();
    console.error = quiet;
    expect(await names(user, "fine")).toEqual(["fine.txt"]);
    const failed = t.ctx.db.query("SELECT s.status, s.error FROM search_state s JOIN nodes n ON n.seq = s.node_seq WHERE n.name = 'broken.pdf' AND n.space_id = ?").get(space) as { status: string; error: string };
    expect(failed.status).toBe("failed");
    expect(failed.error.length).toBeGreaterThan(0);
    expect(await names(user, "broken")).toEqual(["broken.pdf"]); // still found by name
  });

  test("renaming and moving keep the index current, including folder paths of descendants", async () => {
    const user = t.user({ name: "Mover Search" });
    const space = personal(t, user);
    const folder = await mkdir(user, space, null, "Budgets");
    const inner = await mkdir(user, space, folder.id, "Drafts");
    const file = (await upload(user, space, "plan.txt", "marketing plan details", { parentId: inner.id })).node;
    await index();
    expect(await names(user, "budgets")).toContain("plan.txt");
    expect(await names(user, "plan", { folderId: folder.id })).toEqual(["plan.txt"]);

    await sendJson(user, `/api/nodes/${file.id}`, "PATCH", { name: "roadmap.txt" });
    expect(await names(user, "roadmap")).toEqual(["roadmap.txt"]); // immediately
    expect(await names(user, "marketing")).toEqual(["roadmap.txt"]); // content survives a rename

    await sendJson(user, `/api/nodes/${folder.id}`, "PATCH", { name: "Forecasts" });
    await index();
    expect(await names(user, "forecasts")).toContain("roadmap.txt");
    expect(await names(user, "budgets")).toEqual([]);

    const other = await mkdir(user, space, null, "Archive");
    await sendJson(user, `/api/nodes/${inner.id}/move`, "POST", { targetParentId: other.id });
    await index();
    expect(await names(user, "archive")).toContain("roadmap.txt");
    expect(await names(user, "forecasts")).toEqual(["Forecasts"]);
    expect(await names(user, "roadmap", { folderId: other.id })).toEqual(["roadmap.txt"]);
    expect(await names(user, "roadmap", { folderId: folder.id })).toEqual([]);
  });

  test("copies are searchable at once and reuse the extracted text", async () => {
    const user = t.user({ name: "Copy Search" });
    const space = personal(t, user);
    const file = (await upload(user, space, "original.txt", "uniquewordforcopy appears here")).node;
    await index();
    await sendJson(user, `/api/nodes/${file.id}/copy`, "POST", { name: "duplicate.txt" });
    expect((await names(user, "uniquewordforcopy")).sort()).toEqual(["duplicate.txt", "original.txt"]); // no indexer run in between
    const pending = t.ctx.db.query("SELECT count(*) AS n FROM search_state s JOIN nodes n ON n.seq = s.node_seq WHERE n.space_id = ? AND s.status = 'pending'").get(space) as { n: number };
    expect(pending.n).toBe(0);
  });

  test("trashed items are never found; restored items are again; deleted items leave no index rows", async () => {
    const user = t.user({ name: "Trash Search" });
    const space = personal(t, user);
    const folder = await mkdir(user, space, null, "Wastebasket");
    const file = (await upload(user, space, "scrap.txt", "paperclip paperclip", { parentId: folder.id })).node;
    await index();
    expect((await names(user, "paperclip")).length).toBe(1);
    await user.request(`/api/nodes/${folder.id}`, { method: "DELETE" });
    expect(await names(user, "paperclip")).toEqual([]);
    expect(await names(user, "wastebasket")).toEqual([]);
    await user.request(`/api/trash/${folder.id}/restore`, { method: "POST" });
    expect(await names(user, "paperclip")).toEqual(["scrap.txt"]);
    const seq = (t.ctx.db.query("SELECT seq FROM nodes WHERE id = ?").get(file.id) as { seq: number }).seq;
    const folderSeq = (t.ctx.db.query("SELECT seq FROM nodes WHERE id = ?").get(folder.id) as { seq: number }).seq;
    expect(t.ctx.db.query("SELECT count(*) AS n FROM search_folders WHERE rowid = ?").get(folderSeq)).toEqual({ n: 1 });
    await user.request(`/api/nodes/${folder.id}?permanent=true`, { method: "DELETE" });
    expect(await names(user, "paperclip")).toEqual([]);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM search_index WHERE rowid = ?").get(seq)).toEqual({ n: 0 });
    expect(t.ctx.db.query("SELECT count(*) AS n FROM search_state WHERE node_seq = ?").get(seq)).toEqual({ n: 0 });
    // The folder's name leaves the folder index with it.
    expect(t.ctx.db.query("SELECT count(*) AS n FROM search_folders WHERE rowid = ?").get(folderSeq)).toEqual({ n: 0 });
  });
});

describe("search respects access", () => {
  test("private files are invisible to others; shares, groups, internal and public visibility make them findable", async () => {
    const owner = t.user({ name: "Search Owner" });
    const space = personal(t, owner);
    const file = (await upload(owner, space, "secret-plan.txt", "kryptonite formula inside")).node;
    const folder = await mkdir(owner, space, null, "Shared Folder");
    const shared = (await upload(owner, space, "in-shared.txt", "kryptonite shared notes", { parentId: folder.id })).node;
    await index();
    expect((await names(owner, "kryptonite")).sort()).toEqual(["in-shared.txt", "secret-plan.txt"]);
    for (const other of [bob, carol, dave]) expect(await names(other, "kryptonite")).toEqual([]);
    expect(await names(null, "kryptonite").catch(() => "denied")).toEqual([]); // anonymous: public items only

    // A share makes the folder's contents findable by the recipient only.
    share(folder.id, bob, "viewer");
    expect(await names(bob, "kryptonite")).toEqual(["in-shared.txt"]);
    expect(await names(bob, "shared folder")).toContain("Shared Folder");
    expect(await names(carol, "kryptonite")).toEqual([]);
    const hit = (await search(bob, "kryptonite")).hits[0]!;
    expect(hit.node).toMatchObject({ id: shared.id, access: "read", vpath: "/shared/Shared Folder/in-shared.txt" });
    // Revoking the share removes the hits.
    t.ctx.db.query("DELETE FROM shares WHERE node_id = ?").run(folder.id);
    expect(await names(bob, "kryptonite")).toEqual([]);

    // Group membership.
    const group = t.group({ name: "Search Group", admin: owner, members: [[carol, "viewer"]] });
    const gfile = (await upload(owner, groupSpace(t, group), "group-doc.txt", "kryptonite group wiki")).node;
    await index();
    expect(await names(carol, "kryptonite")).toEqual(["group-doc.txt"]);
    expect(await names(bob, "kryptonite")).toEqual([]);
    t.ctx.db.query("DELETE FROM group_members WHERE group_id = ? AND user_id = ?").run(group.id, carol.user.id);
    expect(await names(carol, "kryptonite")).toEqual([]);
    expect(gfile.id).toBeString();

    // Internal: every signed-in user, not anonymous visitors. Public: everyone.
    await sendJson(owner, `/api/nodes/${file.id}`, "PATCH", { visibility: "internal" });
    expect(await names(dave, "kryptonite")).toEqual(["secret-plan.txt"]);
    expect(await names(null, "kryptonite")).toEqual([]);
    await sendJson(owner, `/api/nodes/${file.id}`, "PATCH", { visibility: "public" });
    expect(await names(null, "kryptonite")).toEqual(["secret-plan.txt"]);
    expect((await search(null, "kryptonite")).hits[0]!.node).toMatchObject({ access: "view", vpath: null });
    await withSettings({ allowPublicSharing: false }, async () => {
      expect(await names(null, "kryptonite")).toEqual([]);
      expect(await names(dave, "kryptonite")).toEqual(["secret-plan.txt"]);
    });
    // Anonymous search can be switched off entirely.
    await withSettings({ publicListing: false }, async () => {
      expect((await errorOf(await t.request("/api/search?q=kryptonite"))).status).toBe(401);
      expect((await dave.request("/api/search?q=kryptonite")).status).toBe(200);
    });
  });

  test("inheritance: public folders expose everything below them", async () => {
    const owner = t.user({ name: "Inherit" });
    const space = personal(t, owner);
    const folder = await mkdir(owner, space, null, "Open Data");
    const deep = await mkdir(owner, space, folder.id, "deep");
    await upload(owner, space, "leaf.txt", "ubiquitous leaf text", { parentId: deep.id });
    await upload(owner, space, "outside.txt", "ubiquitous outside text");
    await sendJson(owner, `/api/nodes/${folder.id}`, "PATCH", { visibility: "public" });
    await index();
    expect(await names(null, "ubiquitous")).toEqual(["leaf.txt"]);
    expect(await names(bob, "ubiquitous")).toEqual(["leaf.txt"]);
    expect((await names(owner, "ubiquitous")).sort()).toEqual(["leaf.txt", "outside.txt"]);
  });
});

describe("filters and paging", () => {
  test("spaceId, folderId, kind, mimePrefix and modification time", async () => {
    const user = t.user({ name: "Filterer" });
    const space = personal(t, user);
    const group = t.group({ name: "Filter Group", admin: user });
    const gspace = groupSpace(t, group);
    const folder = await mkdir(user, space, null, "wombat-folder");
    const a = (await upload(user, space, "wombat-a.txt", "text a", { parentId: folder.id, contentType: "text/plain" })).node;
    await upload(user, space, "wombat-b.png", new Uint8Array([1, 2, 3]), { contentType: "image/png" });
    await upload(user, gspace, "wombat-c.txt", "text c");
    await index();

    expect((await names(user, "wombat")).sort()).toEqual(["wombat-a.txt", "wombat-b.png", "wombat-c.txt", "wombat-folder"]);
    expect((await names(user, "wombat", { spaceId: gspace }))).toEqual(["wombat-c.txt"]);
    expect((await names(user, "wombat", { folderId: folder.id }))).toEqual(["wombat-a.txt"]);
    expect((await names(user, "wombat", { kind: "folder" }))).toEqual(["wombat-folder"]);
    expect((await names(user, "wombat", { kind: "file" })).sort()).toEqual(["wombat-a.txt", "wombat-b.png", "wombat-c.txt"]);
    expect(await names(user, "wombat", { mimePrefix: "image/" })).toEqual(["wombat-b.png"]);
    expect((await names(user, "wombat", { mimePrefix: "TEXT/" })).sort()).toEqual(["wombat-a.txt", "wombat-c.txt"]);
    const future = new Date(Date.now() + 3600_000).toISOString();
    const past = new Date(Date.now() - 3600_000).toISOString();
    expect(await names(user, "wombat", { modifiedAfter: future })).toEqual([]);
    expect((await names(user, "wombat", { modifiedAfter: past })).length).toBe(4);
    expect(await names(user, "wombat", { modifiedBefore: past })).toEqual([]);
    expect((await names(user, "wombat", { modifiedBefore: future })).length).toBe(4);
    expect((await errorOf(await user.request("/api/search?q=wombat&modifiedAfter=yesterday-ish"))).status).toBe(400);
    expect((await errorOf(await user.request("/api/search?q="))).status).toBe(400);
    expect((await errorOf(await user.request(`/api/search?q=${"x".repeat(501)}`))).status).toBe(400);
    expect((await errorOf(await user.request("/api/search"))).status).toBe(400);
    expect((await errorOf(await user.request(`/api/search?q=wombat&limit=101`))).status).toBe(400);
    // The folder filter needs access to the folder.
    expect((await errorOf(await bob.request(`/api/search?q=wombat&folderId=${folder.id}`))).status).toBe(404);
    expect((await errorOf(await user.request(`/api/search?q=wombat&folderId=${a.id}`))).status).toBe(400);
  });

  test("results are paged with an opaque cursor", async () => {
    const user = t.user({ name: "Pager" });
    const space = personal(t, user);
    for (let i = 0; i < 7; i++) await upload(user, space, `pageword-${i}.txt`, `pageword ${"filler ".repeat(i)}`);
    await index();
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: SearchResults = await search(user, "pageword", { limit: "3", ...(cursor ? { cursor } : {}) });
      seen.push(...page.hits.map((h) => h.node.name));
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(7);
    expect((await errorOf(await user.request("/api/search?q=pageword&cursor=%25%25"))).status).toBe(400);
  });
});

describe("index maintenance", () => {
  test("rows of nodes removed by cascade (a deleted group) are cleaned up", async () => {
    const user = t.user({ name: "Orphans" });
    const group = t.group({ name: "Doomed Group", admin: user });
    const gspace = groupSpace(t, group);
    const folder = await mkdir(user, gspace, null, "Doomedfolder");
    const file = (await upload(user, gspace, "orphan.txt", "orphanedcontent here", { parentId: folder.id })).node;
    await index();
    const seq = (t.ctx.db.query("SELECT seq FROM nodes WHERE id = ?").get(file.id) as { seq: number }).seq;
    const folderSeq = (t.ctx.db.query("SELECT seq FROM nodes WHERE id = ?").get(folder.id) as { seq: number }).seq;
    expect(await names(user, "orphanedcontent")).toEqual(["orphan.txt"]);
    expect((await names(user, "doomedfolder")).sort()).toEqual(["Doomedfolder", "orphan.txt"]);
    // The auth module deletes the group; the space, its nodes and versions go with it by cascade.
    t.ctx.db.query("DELETE FROM groups WHERE id = ?").run(group.id);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM nodes WHERE id = ?").get(file.id)).toEqual({ n: 0 });
    expect(await names(user, "orphanedcontent")).toEqual([]); // join with nodes already hides it
    expect(t.ctx.db.query("SELECT count(*) AS n FROM search_index WHERE rowid = ?").get(seq)).toEqual({ n: 1 });
    expect(t.ctx.db.query("SELECT count(*) AS n FROM search_folders WHERE rowid = ?").get(folderSeq)).toEqual({ n: 1 });
    expect(reconcileIndex(t.ctx.db).removed).toBeGreaterThan(0);
    expect(t.ctx.db.query("SELECT count(*) AS n FROM search_index WHERE rowid = ?").get(seq)).toEqual({ n: 0 });
    expect(t.ctx.db.query("SELECT count(*) AS n FROM search_state WHERE node_seq = ?").get(seq)).toEqual({ n: 0 });
    expect(t.ctx.db.query("SELECT count(*) AS n FROM search_folders WHERE rowid = ?").get(folderSeq)).toEqual({ n: 0 });
  });

  test("reconciliation restores folder names that went missing from the folder index", async () => {
    const user = t.user({ name: "Missing Folder Names" });
    const space = personal(t, user);
    const folder = await mkdir(user, space, null, "Lostfoldername");
    await upload(user, space, "inside.txt", "plain words", { parentId: folder.id });
    await index();
    reconcileIndex(t.ctx.db); // whatever earlier tests left behind
    const seq = (t.ctx.db.query("SELECT seq FROM nodes WHERE id = ?").get(folder.id) as { seq: number }).seq;
    expect(await names(user, "lostfoldername inside")).toEqual(["inside.txt"]);
    t.ctx.db.query("DELETE FROM search_folders WHERE rowid = ?").run(seq);
    expect(await names(user, "lostfoldername inside")).toEqual([]);
    expect(reconcileIndex(t.ctx.db)).toEqual({ registered: 1, removed: 0 });
    expect(await names(user, "lostfoldername inside")).toEqual(["inside.txt"]);
    expect(reconcileIndex(t.ctx.db)).toEqual({ registered: 0, removed: 0 });
  });

  test("nodes created without index rows are registered and indexed by reconciliation", async () => {
    const user = t.user({ name: "Raw" });
    const space = personal(t, user);
    const file = (await upload(user, space, "raw.txt", "rawcontentword")).node;
    const seq = (t.ctx.db.query("SELECT seq FROM nodes WHERE id = ?").get(file.id) as { seq: number }).seq;
    await index();
    t.ctx.db.query("DELETE FROM search_index WHERE rowid = ?").run(seq);
    t.ctx.db.query("DELETE FROM search_state WHERE node_seq = ?").run(seq);
    expect(await names(user, "rawcontentword")).toEqual([]);
    expect(reconcileIndex(t.ctx.db).registered).toBeGreaterThanOrEqual(1);
    await index();
    expect(await names(user, "rawcontentword")).toEqual(["raw.txt"]);
    expect(await names(user, "raw")).toEqual(["raw.txt"]);
  });
});

describe("public listing", () => {
  test("lists the topmost public nodes, newest first, for anonymous visitors when enabled", async () => {
    const owner = t.user({ name: "Publisher" });
    const space = personal(t, owner);
    const folder = await mkdir(owner, space, null, "Press Kit");
    const nested = (await upload(owner, space, "logo.txt", "logo", { parentId: folder.id })).node;
    const loose = (await upload(owner, space, "flyer.txt", "flyer")).node;
    await sendJson(owner, `/api/nodes/${folder.id}`, "PATCH", { visibility: "public" });
    await sendJson(owner, `/api/nodes/${nested.id}`, "PATCH", { visibility: "public" }); // below an already public folder
    await Bun.sleep(5); // distinct updated_at: equal timestamps order by id, which would make "newest first" random
    await sendJson(owner, `/api/nodes/${loose.id}`, "PATCH", { visibility: "public" });

    const anonymous = (await (await t.request("/api/public?limit=50")).json()) as Page<PublicItem>;
    const mine = anonymous.items.filter((i) => i.node.spaceId === space);
    expect(mine.map((i) => i.node.name)).toEqual(["flyer.txt", "Press Kit"]); // newest first, nested logo.txt is not topmost
    expect(mine[0]).toMatchObject({ ownerLabel: "Publisher", node: { access: "view", vpath: null, effectiveVisibility: "public" } });
    const signedIn = (await (await bob.request("/api/public")).json()) as Page<PublicItem>;
    expect(signedIn.items.filter((i) => i.node.spaceId === space)).toHaveLength(2);

    const paged: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Page<PublicItem> = (await (await t.request(`/api/public?limit=1${cursor ? `&cursor=${cursor}` : ""}`)).json()) as Page<PublicItem>;
      paged.push(...page.items.map((i) => i.node.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(paged).toContain(folder.id);
    expect(paged).toContain(loose.id);
    expect(paged).not.toContain(nested.id);

    await withSettings({ publicListing: false }, async () => {
      expect((await errorOf(await t.request("/api/public"))).status).toBe(401);
      expect((await bob.request("/api/public")).status).toBe(200);
    });
    await withSettings({ allowPublicSharing: false }, async () => {
      expect(((await (await t.request("/api/public")).json()) as Page<PublicItem>).items).toEqual([]);
    });
    // Trashed items are not listed.
    await owner.request(`/api/nodes/${loose.id}`, { method: "DELETE" });
    expect(((await (await t.request("/api/public?limit=50")).json()) as Page<PublicItem>).items.map((i) => i.node.id)).not.toContain(loose.id);
  });
});
