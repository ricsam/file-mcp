import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FileNode, Listing, NodeDetail, ResolvedTarget, SpaceSummary } from "../../shared/types";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { errorOf, groupSpace, mkdir, personal, sendJson, spaces, upload } from "./testing";

let t: TestApp;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser;

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice" });
  bob = t.user({ name: "Bob" });
  carol = t.user({ name: "Carol" });
  dave = t.user({ name: "Dave", role: "admin" });
});
afterAll(() => t.cleanup());

describe("spaces", () => {
  test("a user's personal space comes first, then group spaces by name", async () => {
    const zeta = t.group({ name: "Zeta", admin: alice });
    const beta = t.group({ name: "beta", admin: alice });
    const list = await spaces(alice);
    expect(list.map((s) => s.name)).toEqual(["My files", "beta", "Zeta"]);
    expect(list[0]).toMatchObject({ kind: "personal", role: "owner", access: "manage", vpath: "/me", groupId: null });
    expect(list[1]).toMatchObject({ kind: "group", role: "admin", access: "manage", vpath: `/groups/${beta.slug}`, groupSlug: beta.slug });
    expect(list[2]!.vpath).toBe(`/groups/${zeta.slug}`);
    expect((await spaces(bob)).map((s) => s.name)).toEqual(["My files"]);
  });

  test("a space is visible to its members only", async () => {
    const group = t.group({ name: "Visible", admin: alice, members: [[bob, "viewer"]] });
    const space = groupSpace(t, group);
    expect((await bob.json<SpaceSummary>(`/api/spaces/${space}`)).role).toBe("viewer");
    expect((await bob.json<SpaceSummary>(`/api/spaces/${space}`)).access).toBe("read");
    expect((await errorOf(await carol.request(`/api/spaces/${space}`))).status).toBe(404);
    expect((await errorOf(await dave.request(`/api/spaces/${space}`))).status).toBe(404); // instance admins get no implicit access
    expect((await errorOf(await t.request(`/api/spaces/${space}`))).status).toBe(401);
    expect((await errorOf(await carol.request(`/api/spaces/${space}/children`))).status).toBe(404);
    expect((await errorOf(await carol.request(`/api/spaces/${crypto.randomUUID()}`))).status).toBe(404);
  });

  test("space children are listed folders first with sorting and keyset pagination", async () => {
    const user = t.user({ name: "Lister" });
    const space = personal(t, user);
    for (const [name, content] of [["b.txt", "bbbbb"], ["a.txt", "a".repeat(15)], ["C.txt", "c".repeat(10)]] as const) await upload(user, space, name, content);
    await mkdir(user, space, null, "zdir");
    await mkdir(user, space, null, "Adir");

    const byName = await user.json<Listing>(`/api/spaces/${space}/children`);
    expect(byName.items.map((n) => n.name)).toEqual(["Adir", "zdir", "a.txt", "b.txt", "C.txt"]);
    expect(byName.nextCursor).toBeNull();
    expect(byName.items[2]).toMatchObject({ kind: "file", vpath: "/me/a.txt", access: "manage", size: 15, mimeType: "text/plain", versionCount: 1 });
    expect(byName.items[0]).toMatchObject({ kind: "folder", childCount: 0, size: 0, mimeType: null, currentVersion: null });

    const desc = await user.json<Listing>(`/api/spaces/${space}/children?order=desc`);
    expect(desc.items.map((n) => n.name)).toEqual(["zdir", "Adir", "C.txt", "b.txt", "a.txt"]);

    const bySize = await user.json<Listing>(`/api/spaces/${space}/children?sort=size&order=desc`);
    expect(bySize.items.slice(2).map((n) => n.name)).toEqual(["a.txt", "C.txt", "b.txt"]);

    // Pages of two follow each other without gaps or repeats.
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Listing = await user.json<Listing>(`/api/spaces/${space}/children?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...page.items.map((n) => n.name));
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    expect(seen).toEqual(["Adir", "zdir", "a.txt", "b.txt", "C.txt"]);
    expect(pages).toBe(3);
    // A cursor from another sort order is rejected.
    const first = await user.json<Listing>(`/api/spaces/${space}/children?limit=2`);
    expect((await errorOf(await user.request(`/api/spaces/${space}/children?limit=2&sort=size&cursor=${first.nextCursor}`))).code).toBe("invalid_request");
    expect((await errorOf(await user.request(`/api/spaces/${space}/children?cursor=garbage`))).code).toBe("invalid_request");
  });
});

describe("listing pagination", () => {
  test("every sort order pages without gaps or repeats, even with many ties", async () => {
    const user = t.user({ name: "Pager" });
    const space = personal(t, user);
    // Many equal sizes and (within a millisecond) equal timestamps: ties must be broken by id.
    const db = t.ctx.db;
    const at = "2026-03-01T00:00:00.000Z";
    const insert = db.query(
      `INSERT INTO nodes (id, space_id, parent_id, kind, name, name_key, path, depth, size, mime_type, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    );
    db.transaction(() => {
      for (let i = 0; i < 90; i++) {
        const id = crypto.randomUUID();
        const folder = i % 4 === 0;
        insert.run(id, space, folder ? "folder" : "file", `Item ${i % 30}${folder ? "" : "."}${i}`, `item ${i % 30}${folder ? "" : "."}${i}`, `/${id}/`, folder ? 0 : (i % 3) + 1, folder ? null : "text/plain", at, i % 5 === 0 ? at : `2026-03-01T00:00:0${i % 5}.000Z`);
      }
    })();
    for (const sort of ["name", "updated", "size"]) {
      for (const order of ["asc", "desc"]) {
        const whole = (await user.json<Listing>(`/api/spaces/${space}/children?sort=${sort}&order=${order}&limit=1000`)).items.map((n) => n.id);
        expect(whole).toHaveLength(90);
        for (const limit of [1, 7, 30]) {
          const ids: string[] = [];
          let cursor: string | null = null;
          do {
            const page: Listing = await user.json<Listing>(`/api/spaces/${space}/children?sort=${sort}&order=${order}&limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`);
            ids.push(...page.items.map((n) => n.id));
            cursor = page.nextCursor;
          } while (cursor);
          expect([sort, order, limit, ids.length, new Set(ids).size]).toEqual([sort, order, limit, 90, 90]);
          expect(ids).toEqual(whole);
        }
      }
    }
    // Folders come first in every order.
    const sorted = (await user.json<Listing>(`/api/spaces/${space}/children?sort=size&order=desc&limit=1000`)).items;
    expect(sorted.findIndex((n) => n.kind === "file")).toBe(sorted.filter((n) => n.kind === "folder").length);
  });
});

describe("folders", () => {
  test("create, conflict policies and mkdir -p", async () => {
    const user = t.user({ name: "Folders" });
    const space = personal(t, user);
    const docs = await mkdir(user, space, null, "Docs");
    expect(docs).toMatchObject({ kind: "folder", name: "Docs", parentId: null, spaceId: space, visibility: "private", access: "manage", vpath: "/me/Docs" });

    // Names are unique case-insensitively.
    expect((await errorOf(await sendJson(user, "/api/folders", "POST", { spaceId: space, parentId: null, name: "docs" }))).status).toBe(409);
    const again = await sendJson(user, "/api/folders", "POST", { spaceId: space, parentId: null, name: "DOCS", ifExists: "return" });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { node: FileNode }).node.id).toBe(docs.id);
    const renamed = await sendJson(user, "/api/folders", "POST", { spaceId: space, parentId: null, name: "Docs", ifExists: "rename" });
    expect(renamed.status).toBe(201);
    expect(((await renamed.json()) as { node: FileNode }).node.name).toBe("Docs (2)");

    // mkdir -p
    const deep = await sendJson(user, "/api/folders", "POST", { spaceId: space, parentId: docs.id, path: "a/b/c" });
    expect(deep.status).toBe(201);
    const deepNode = ((await deep.json()) as { node: FileNode }).node;
    expect(deepNode).toMatchObject({ name: "c", vpath: "/me/Docs/a/b/c" });
    const repeat = await sendJson(user, "/api/folders", "POST", { spaceId: space, parentId: docs.id, path: "a/b/c" });
    expect(repeat.status).toBe(200);
    expect(((await repeat.json()) as { node: FileNode }).node.id).toBe(deepNode.id);

    // A file in the way, invalid names, both forms at once.
    await upload(user, space, "file.txt", "x");
    expect((await errorOf(await sendJson(user, "/api/folders", "POST", { spaceId: space, parentId: null, path: "file.txt/sub" }))).status).toBe(409);
    expect((await errorOf(await sendJson(user, "/api/folders", "POST", { spaceId: space, parentId: null, name: "a/b" }))).code).toBe("invalid_request");
    expect((await errorOf(await sendJson(user, "/api/folders", "POST", { spaceId: space, parentId: null, name: " lead" }))).code).toBe("invalid_request");
    expect((await errorOf(await sendJson(user, "/api/folders", "POST", { spaceId: space, parentId: null, path: "a/../b" }))).code).toBe("invalid_request");
    expect((await errorOf(await sendJson(user, "/api/folders", "POST", { spaceId: space, parentId: null, name: "x", path: "y" }))).code).toBe("invalid_request");
    expect((await errorOf(await sendJson(user, "/api/folders", "POST", { spaceId: space, parentId: null }))).code).toBe("invalid_request");
  });

  test("permissions: write needed on the parent; outsiders see 404", async () => {
    const owner = t.user({ name: "Owner" });
    const space = personal(t, owner);
    const shared = await mkdir(owner, space, null, "Shared");
    const group = t.group({ name: "Perm Group", admin: owner, members: [[bob, "editor"], [carol, "viewer"]] });
    const gspace = groupSpace(t, group);

    // Group roles: editor may create, viewer may not, non-member does not know the space.
    expect((await bob.request("/api/folders", { method: "POST", body: JSON.stringify({ spaceId: gspace, parentId: null, name: "ByBob" }) })).status).toBe(201);
    expect((await errorOf(await carol.request("/api/folders", { method: "POST", body: JSON.stringify({ spaceId: gspace, parentId: null, name: "ByCarol" }) }))).status).toBe(403);
    expect((await errorOf(await dave.request("/api/folders", { method: "POST", body: JSON.stringify({ spaceId: gspace, parentId: null, name: "ByDave" }) }))).status).toBe(404);
    expect((await errorOf(await t.request("/api/folders", { method: "POST", headers: { Origin: "http://127.0.0.1:3999" }, body: JSON.stringify({ spaceId: gspace, parentId: null, name: "Anon" }) }))).status).toBe(401);

    // Shares: editor share allows creating below the shared folder, viewer share does not.
    t.ctx.db.query("INSERT INTO shares (id, node_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, 'editor', ?, ?)").run(crypto.randomUUID(), shared.id, bob.user.id, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    t.ctx.db.query("INSERT INTO shares (id, node_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, 'viewer', ?, ?)").run(crypto.randomUUID(), shared.id, carol.user.id, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    const make = (u: TestUser) => u.request("/api/folders", { method: "POST", body: JSON.stringify({ spaceId: space, parentId: shared.id, name: `By ${u.user.name}` }) });
    expect((await make(bob)).status).toBe(201);
    expect((await errorOf(await make(carol))).status).toBe(403);
    expect((await errorOf(await make(dave))).status).toBe(404);
    // But the root of the owner's space stays closed to share recipients.
    expect((await errorOf(await bob.request("/api/folders", { method: "POST", body: JSON.stringify({ spaceId: space, parentId: null, name: "Root" }) }))).status).toBe(404);
  });

  test("folders cannot be nested without limit", async () => {
    const user = t.user({ name: "Deep" });
    const space = personal(t, user);
    const path = Array.from({ length: 101 }, (_, i) => `d${i}`).join("/");
    const res = await sendJson(user, "/api/folders", "POST", { spaceId: space, parentId: null, path });
    expect((await errorOf(res)).code).toBe("invalid_request");
  });
});

describe("nodes", () => {
  test("node detail has breadcrumbs, permissions and the space", async () => {
    const user = t.user({ name: "Detail" });
    const space = personal(t, user);
    const a = await mkdir(user, space, null, "A");
    const b = await mkdir(user, space, a.id, "B");
    const file = (await upload(user, space, "f.txt", "hello", { parentId: b.id })).node;
    const detail = await user.json<NodeDetail>(`/api/nodes/${file.id}`);
    expect(detail.breadcrumbs).toEqual([
      { id: null, name: "My files", kind: "space", spaceId: space },
      { id: a.id, name: "A", kind: "folder", spaceId: space },
      { id: b.id, name: "B", kind: "folder", spaceId: space },
    ]);
    expect(detail.node.vpath).toBe("/me/A/B/f.txt");
    expect(detail.space?.id).toBe(space);
    expect(detail.permissions).toEqual({ canRead: true, canReadHistory: true, canWrite: true, canManage: true });
    const children = await user.json<Listing>(`/api/nodes/${b.id}/children`);
    expect(children.items.map((n) => n.name)).toEqual(["f.txt"]);
    expect(children.items[0]!.vpath).toBe("/me/A/B/f.txt");
    expect((await errorOf(await user.request(`/api/nodes/${file.id}/children`))).code).toBe("invalid_request");
    expect((await errorOf(await user.request(`/api/nodes/not-a-uuid`))).status).toBe(404);
    expect((await errorOf(await bob.request(`/api/nodes/${file.id}`))).status).toBe(404);
    expect((await errorOf(await t.request(`/api/nodes/${file.id}`))).status).toBe(404);
  });

  test("public and internal nodes are readable by outsiders and anonymous visitors", async () => {
    const user = t.user({ name: "Publisher" });
    const space = personal(t, user);
    const pub = await mkdir(user, space, null, "PublicFolder");
    const file = (await upload(user, space, "readme.txt", "public text", { parentId: pub.id })).node;
    const hidden = (await upload(user, space, "hidden.txt", "private")).node;
    expect((await errorOf(await t.request(`/api/nodes/${file.id}`))).status).toBe(404);
    expect((await sendJson(user, `/api/nodes/${pub.id}`, "PATCH", { visibility: "internal" })).status).toBe(200);
    expect((await errorOf(await t.request(`/api/nodes/${file.id}`))).status).toBe(404);
    const asBob = await bob.json<NodeDetail>(`/api/nodes/${file.id}`);
    expect(asBob).toMatchObject({ permissions: { canRead: true, canReadHistory: false, canWrite: false, canManage: false }, space: null });
    expect(asBob.node).toMatchObject({ access: "view", effectiveVisibility: "internal", visibility: "private", vpath: null });
    // Breadcrumbs start at the outermost accessible ancestor: the internal folder.
    expect(asBob.breadcrumbs).toEqual([{ id: pub.id, name: "PublicFolder", kind: "folder", spaceId: space }]);
    expect((await sendJson(user, `/api/nodes/${pub.id}`, "PATCH", { visibility: "public" })).status).toBe(200);
    const res = await t.request(`/api/nodes/${file.id}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as NodeDetail).node).toMatchObject({ access: "view", effectiveVisibility: "public" });
    expect((await t.request(`/api/nodes/${file.id}/children`)).status).toBe(400); // a file
    expect((await t.request(`/api/nodes/${pub.id}/children`)).status).toBe(200);
    expect((await errorOf(await t.request(`/api/nodes/${hidden.id}`))).status).toBe(404);
  });
});

describe("resolve", () => {
  test("resolves every virtual path form", async () => {
    const user = t.user({ name: "Resolver" });
    const space = personal(t, user);
    const docs = await mkdir(user, space, null, "Docs");
    const file = (await upload(user, space, "Report.PDF", "pdf", { parentId: docs.id })).node;
    const group = t.group({ name: "Resolve Team", slug: "resolve-team", admin: user });
    const gfile = (await upload(user, groupSpace(t, group), "spec.md", "# spec")).node;

    const resolve = async (path: string) => (await user.json<{ target: ResolvedTarget }>(`/api/resolve?path=${encodeURIComponent(path)}`)).target;
    expect(await resolve("/")).toEqual({ type: "root" });
    expect(await resolve("/groups")).toEqual({ type: "groups" });
    expect(await resolve("/shared")).toEqual({ type: "shared" });
    expect(await resolve("/me")).toMatchObject({ type: "space", space: { id: space, vpath: "/me" } });
    expect(await resolve("~")).toMatchObject({ type: "space", space: { id: space } });
    expect(await resolve("/me/docs/report.pdf")).toMatchObject({ type: "node", node: { id: file.id, vpath: "/me/Docs/Report.PDF" } });
    expect(await resolve("/me/Docs/")).toMatchObject({ type: "node", node: { id: docs.id } });
    expect(await resolve(`id:${file.id}`)).toMatchObject({ type: "node", node: { id: file.id } });
    expect(await resolve(`id:${docs.id}/report.pdf`)).toMatchObject({ type: "node", node: { id: file.id } });
    expect(await resolve("/groups/resolve-team")).toMatchObject({ type: "space", space: { groupSlug: "resolve-team" } });
    expect(await resolve("/groups/Resolve-Team/spec.md")).toMatchObject({ type: "node", node: { id: gfile.id, vpath: "/groups/resolve-team/spec.md" } });

    const bad = async (path: string) => (await errorOf(await user.request(`/api/resolve?path=${encodeURIComponent(path)}`))).status;
    expect(await bad("/me/nothing")).toBe(404);
    expect(await bad("/me/Docs/Report.PDF/inside")).toBe(404);
    expect(await bad("/groups/unknown")).toBe(404);
    expect(await bad("/shared/nothing")).toBe(404);
    expect(await bad("relative/path")).toBe(400);
    expect(await bad("/me/../x")).toBe(400);
    expect(await bad("/other")).toBe(400);
    expect(await bad(`id:${crypto.randomUUID()}`)).toBe(404);
    // Not a member of the group; anonymous needs a public node.
    expect((await errorOf(await bob.request(`/api/resolve?path=${encodeURIComponent("/groups/resolve-team")}`))).status).toBe(404);
    expect((await errorOf(await t.request(`/api/resolve?path=${encodeURIComponent("/me")}`))).status).toBe(401);
    expect((await errorOf(await t.request(`/api/resolve?path=id:${file.id}`))).status).toBe(404);
    await sendJson(user, `/api/nodes/${docs.id}`, "PATCH", { visibility: "public" });
    expect(((await (await t.request(`/api/resolve?path=id:${docs.id}/report.pdf`)).json()) as { target: ResolvedTarget }).target).toMatchObject({ type: "node", node: { id: file.id, vpath: null } });
  });
});
