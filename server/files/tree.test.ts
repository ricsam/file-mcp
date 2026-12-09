import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FileNode, Listing, NodeDetail, TrashItem } from "../../shared/types";
import { getNode } from "../access";
import { getInstanceSettings, setInstanceSettings } from "../settings-core";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { purgeExpiredTrash } from "./gc";
import { MAX_COPY_NODES } from "./tree";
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
afterAll(() => t.cleanup());

const db = () => t.ctx.db;
const share = (nodeId: string, user: TestUser, role: "viewer" | "editor") =>
  db().query("INSERT INTO shares (id, node_id, user_id, role, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?)").run(crypto.randomUUID(), nodeId, user.user.id, role, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
const used = (spaceId: string) => (db().query("SELECT used_bytes FROM spaces WHERE id = ?").get(spaceId) as { used_bytes: number }).used_bytes;
const measured = (spaceId: string) => (db().query("SELECT COALESCE(SUM(v.size), 0) AS n FROM versions v JOIN nodes n ON n.id = v.node_id WHERE n.space_id = ?").get(spaceId) as { n: number }).n;
const kids = async (user: TestUser, id: string) => (await user.json<Listing>(`/api/nodes/${id}/children`)).items;
const detail = (user: TestUser, id: string) => user.json<NodeDetail>(`/api/nodes/${id}`);
const patch = (user: TestUser, id: string, body: unknown) => sendJson(user, `/api/nodes/${id}`, "PATCH", body);
const move = (user: TestUser, id: string, body: unknown) => sendJson(user, `/api/nodes/${id}/move`, "POST", body);
const copy = (user: TestUser, id: string, body: unknown) => sendJson(user, `/api/nodes/${id}/copy`, "POST", body);
const trash = (user: TestUser, id: string) => user.request(`/api/nodes/${id}`, { method: "DELETE" });
const nodeOf = async (res: Response) => ((await res.json()) as { node: FileNode }).node;
const audit = (action: string) => db().query("SELECT * FROM audit_log WHERE action = ? ORDER BY id DESC").all(action) as { actor_id: string; target_id: string; details: string }[];
const withSettings = async (patchSettings: Partial<ReturnType<typeof getInstanceSettings>>, fn: () => Promise<void>) => {
  const before = getInstanceSettings(db());
  setInstanceSettings(db(), { ...before, ...patchSettings });
  try {
    await fn();
  } finally {
    setInstanceSettings(db(), before);
  }
};

describe("rename and visibility", () => {
  test("renaming updates names and virtual paths of descendants", async () => {
    const user = t.user({ name: "Renamer" });
    const space = personal(t, user);
    const folder = await mkdir(user, space, null, "Old Name");
    const inner = await mkdir(user, space, folder.id, "inner");
    const file = (await upload(user, space, "f.txt", "x", { parentId: inner.id })).node;
    const res = await patch(user, folder.id, { name: "New Name" });
    expect(res.status).toBe(200);
    expect((await nodeOf(res)).name).toBe("New Name");
    expect((await detail(user, file.id)).node.vpath).toBe("/me/New Name/inner/f.txt");
    expect((await detail(user, file.id)).breadcrumbs.map((b) => b.name)).toEqual(["My files", "New Name", "inner"]);
    // Case-only changes are allowed; clashes (case-insensitive) are not.
    expect((await patch(user, folder.id, { name: "NEW NAME" })).status).toBe(200);
    await mkdir(user, space, null, "Taken");
    expect(await errorOf(await patch(user, folder.id, { name: "taken" }))).toMatchObject({ status: 409, code: "conflict" });
    expect((await patch(user, folder.id, { name: "NEW NAME" })).status).toBe(200); // unchanged
    for (const bad of ["", " x", "a/b", ".."]) expect([bad, (await errorOf(await patch(user, folder.id, { name: bad }))).status]).toEqual([bad, 400]);
    expect((await errorOf(await patch(user, folder.id, {}))).status).toBe(400);
  });

  test("rename needs write access; visibility needs manage", async () => {
    const owner = t.user({ name: "Vis Owner" });
    const space = personal(t, owner);
    const folder = await mkdir(owner, space, null, "Collab");
    const file = (await upload(owner, space, "doc.txt", "x", { parentId: folder.id })).node;
    share(folder.id, bob, "editor");
    share(folder.id, carol, "viewer");
    expect((await patch(bob, file.id, { name: "renamed.txt" })).status).toBe(200);
    expect((await errorOf(await patch(carol, file.id, { name: "again.txt" }))).status).toBe(403);
    expect((await errorOf(await patch(dave, file.id, { name: "again.txt" }))).status).toBe(404);
    expect((await errorOf(await patch(t.user({ name: "Nobody" }), file.id, { name: "x" }))).status).toBe(404);
    // Editors cannot change who sees the file.
    expect((await errorOf(await patch(bob, file.id, { visibility: "internal" }))).status).toBe(403);
    expect((await errorOf(await patch(bob, file.id, { name: "n2.txt", visibility: "internal" }))).status).toBe(403);
    expect((await detail(owner, file.id)).node.name).toBe("renamed.txt"); // the failed combined request changed nothing
    const res = await patch(owner, file.id, { visibility: "internal" });
    expect(res.status).toBe(200);
    expect(await nodeOf(res)).toMatchObject({ visibility: "internal", effectiveVisibility: "internal" });
    expect(audit("node.visibility")[0]).toMatchObject({ actor_id: owner.user.id, target_id: file.id });
    expect(JSON.parse(audit("node.visibility")[0]!.details)).toMatchObject({ from: "private", to: "internal" });
  });

  test("public visibility can be disabled by the administrator", async () => {
    const owner = t.user({ name: "Pub Owner" });
    const file = (await upload(owner, personal(t, owner), "p.txt", "x")).node;
    expect((await patch(owner, file.id, { visibility: "public" })).status).toBe(200);
    expect((await t.request(`/api/nodes/${file.id}`)).status).toBe(200);
    await withSettings({ allowPublicSharing: false }, async () => {
      // Already-public items act as internal while public sharing is off, and nothing new can become public.
      expect((await errorOf(await t.request(`/api/nodes/${file.id}`))).status).toBe(404);
      expect((await detail(bob, file.id)).node.effectiveVisibility).toBe("internal");
      expect((await patch(owner, file.id, { visibility: "public" })).status).toBe(200); // unchanged: allowed
      const other = (await upload(owner, personal(t, owner), "q.txt", "x")).node;
      expect(await errorOf(await patch(owner, other.id, { visibility: "public" }))).toMatchObject({ status: 403, code: "forbidden" });
      expect((await patch(owner, other.id, { visibility: "internal" })).status).toBe(200);
    });
    expect((await t.request(`/api/nodes/${file.id}`)).status).toBe(200);
  });
});

describe("move", () => {
  test("moves a subtree within a space and rewrites paths", async () => {
    const user = t.user({ name: "Mover" });
    const space = personal(t, user);
    const a = await mkdir(user, space, null, "A");
    const b = await mkdir(user, space, null, "B");
    const sub = await mkdir(user, space, a.id, "sub");
    const file = (await upload(user, space, "f.txt", "hello", { parentId: sub.id })).node;
    const res = await move(user, a.id, { targetParentId: b.id });
    expect(res.status).toBe(200);
    const moved = await nodeOf(res);
    expect(moved).toMatchObject({ id: a.id, parentId: b.id, vpath: "/me/B/A" });
    const fileDetail = await detail(user, file.id);
    expect(fileDetail.node.vpath).toBe("/me/B/A/sub/f.txt");
    expect(fileDetail.breadcrumbs.map((c) => c.name)).toEqual(["My files", "B", "A", "sub"]);
    const rows = db().query("SELECT id, path, depth FROM nodes WHERE id IN (?, ?, ?)").all(a.id, sub.id, file.id) as { id: string; path: string; depth: number }[];
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(by[a.id]).toMatchObject({ path: `/${b.id}/${a.id}/`, depth: 1 });
    expect(by[file.id]).toMatchObject({ path: `/${b.id}/${a.id}/${sub.id}/${file.id}/`, depth: 3 });
    expect(await kids(user, b.id)).toHaveLength(1);
    expect((await user.json<Listing>(`/api/spaces/${space}/children`)).items.map((n) => n.name)).toEqual(["B"]);
    // Back to the space root, renaming on the way.
    const back = await move(user, a.id, { targetParentId: null, name: "A2" });
    expect(await nodeOf(back)).toMatchObject({ name: "A2", parentId: null, vpath: "/me/A2" });
    expect((await detail(user, file.id)).node.vpath).toBe("/me/A2/sub/f.txt");
    expect(await errorOf(await user.request("/api/resolve?path=/me/B/A/sub"))).toMatchObject({ status: 404 });
  });

  test("a folder cannot move into itself or its descendants", async () => {
    const user = t.user({ name: "Looper" });
    const space = personal(t, user);
    const a = await mkdir(user, space, null, "A");
    const b = await mkdir(user, space, a.id, "B");
    const c = await mkdir(user, space, b.id, "C");
    for (const target of [a.id, b.id, c.id]) expect([target, (await errorOf(await move(user, a.id, { targetParentId: target }))).status]).toEqual([target, 400]);
    expect((await errorOf(await copy(user, a.id, { targetParentId: c.id }))).status).toBe(400);
    // Sibling prefixes are not descendants: "/id/" vs "/id2/".
    expect((await move(user, c.id, { targetParentId: a.id })).status).toBe(200);
  });

  test("name conflicts: fail or rename; moving onto itself is a no-op", async () => {
    const user = t.user({ name: "Conflicter" });
    const space = personal(t, user);
    const dest = await mkdir(user, space, null, "Dest");
    const one = (await upload(user, space, "same.txt", "1")).node;
    await upload(user, space, "SAME.txt", "2", { parentId: dest.id });
    expect(await errorOf(await move(user, one.id, { targetParentId: dest.id }))).toMatchObject({ status: 409, code: "conflict" });
    const renamed = await move(user, one.id, { targetParentId: dest.id, onConflict: "rename" });
    expect((await nodeOf(renamed)).name).toBe("same (2).txt");
    const noop = await move(user, one.id, { targetParentId: dest.id });
    expect(noop.status).toBe(200);
    expect((await nodeOf(noop)).name).toBe("same (2).txt");
    expect((await errorOf(await move(user, one.id, { targetParentId: dest.id, name: "bad/name" }))).status).toBe(400);
    expect((await errorOf(await move(user, one.id, { targetParentId: crypto.randomUUID() }))).status).toBe(404);
    const file = (await upload(user, space, "target.txt", "x")).node;
    expect((await errorOf(await move(user, one.id, { targetParentId: file.id }))).status).toBe(400); // a file is no destination
    // Omitting the target parent keeps the folder: a plain rename through move.
    expect((await nodeOf(await move(user, one.id, { name: "plain.txt" }))).name).toBe("plain.txt");
  });

  test("share recipients cannot move or trash the shared item itself, only what is inside it", async () => {
    const owner = t.user({ name: "Share Owner" });
    const space = personal(t, owner);
    const shared = await mkdir(owner, space, null, "Shared");
    const inner = await mkdir(owner, space, shared.id, "Inner");
    const file = (await upload(owner, space, "inside.txt", "x", { parentId: shared.id })).node;
    const outside = await mkdir(owner, space, null, "Outside");
    share(shared.id, bob, "editor");
    // The share root itself: it lives in the owner's root folder, where Bob has no rights.
    expect((await errorOf(await move(bob, shared.id, { targetParentId: inner.id }))).status).toBe(403);
    expect((await errorOf(await trash(bob, shared.id))).status).toBe(403);
    expect((await errorOf(await trash(bob, shared.id).then(() => bob.request(`/api/nodes/${shared.id}?permanent=true`, { method: "DELETE" })))).status).toBe(403);
    // Inside the shared folder Bob may reorganize.
    expect((await move(bob, file.id, { targetParentId: inner.id })).status).toBe(200);
    expect((await move(bob, file.id, { targetParentId: shared.id })).status).toBe(200);
    // ...but not take things out of it, nor into other places in the owner's space.
    expect((await errorOf(await move(bob, file.id, { targetParentId: outside.id }))).status).toBe(404);
    expect((await errorOf(await move(bob, file.id, { targetParentId: null, targetSpaceId: space }))).status).toBe(404);
    expect((await errorOf(await move(bob, file.id, { targetParentId: null, targetSpaceId: personal(t, bob) }))).status).toBe(403); // cross-space needs manage
    expect((await trash(bob, inner.id)).status).toBe(204);
    // A viewer can do none of it.
    share(shared.id, carol, "viewer");
    expect((await errorOf(await move(carol, file.id, { targetParentId: shared.id, name: "x.txt" }))).status).toBe(403);
    expect((await errorOf(await trash(carol, file.id))).status).toBe(403);
    expect((await errorOf(await move(dave, file.id, { targetParentId: shared.id }))).status).toBe(404);
  });

  test("moving between spaces needs manage on the node and write on the target, and moves storage usage", async () => {
    const admin = t.user({ name: "Group Admin" });
    const group = t.group({ name: "Move Group", admin, members: [[bob, "editor"], [carol, "viewer"]] });
    const gspace = groupSpace(t, group);
    const pspace = personal(t, admin);
    const folder = await mkdir(admin, pspace, null, "Transfer");
    const file = (await upload(admin, pspace, "big.txt", "x".repeat(100), { parentId: folder.id })).node;
    await upload(admin, pspace, "big.txt", "y".repeat(50), { parentId: folder.id }); // two versions: 150 bytes
    const trashedChild = (await upload(admin, pspace, "old.txt", "z".repeat(10), { parentId: folder.id })).node;
    await trash(admin, trashedChild.id);
    share(folder.id, bob, "viewer");
    // A share to the destination group itself would be redundant (and could raise group viewers to editors).
    db().query("INSERT INTO shares (id, node_id, group_id, role, created_at, updated_at) VALUES (?, ?, ?, 'editor', ?, ?)").run(crypto.randomUUID(), folder.id, group.id, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    expect(used(pspace)).toBe(160);

    // Bob only has an editor role in the group and a viewer share on the folder: not enough.
    const denied = await move(bob, file.id, { targetSpaceId: gspace, targetParentId: null });
    expect((await errorOf(denied)).status).toBe(403);
    // The admin lacks write access to a space they are not part of.
    const stranger = t.group({ name: "Other Group", admin: bob });
    expect((await errorOf(await move(admin, folder.id, { targetSpaceId: groupSpace(t, stranger), targetParentId: null }))).status).toBe(404);
    // Moving a folder to a group where the admin is a viewer only is refused.
    const readOnlyGroup = t.group({ name: "Read Only", admin: bob, members: [[admin, "viewer"]] });
    expect((await errorOf(await move(admin, folder.id, { targetSpaceId: groupSpace(t, readOnlyGroup), targetParentId: null }))).status).toBe(403);

    const res = await move(admin, folder.id, { targetSpaceId: gspace, targetParentId: null });
    expect(res.status).toBe(200);
    const moved = await nodeOf(res);
    expect(moved).toMatchObject({ spaceId: gspace, vpath: `/groups/${group.slug}/Transfer` });
    expect(used(pspace)).toBe(0);
    expect(used(gspace)).toBe(160);
    expect(used(gspace)).toBe(measured(gspace));
    // Everything below moved with it, trashed items included, and keeps its history.
    expect((await detail(admin, file.id)).node).toMatchObject({ spaceId: gspace, versionCount: 2, vpath: `/groups/${group.slug}/Transfer/big.txt` });
    expect(db().query("SELECT count(*) AS n FROM nodes WHERE space_id = ?").get(gspace)).toEqual({ n: 3 });
    // Group members see it according to their roles: the share to their own group was dropped, Bob's user share stays.
    expect((await detail(bob, file.id)).node.access).toBe("write");
    expect((await detail(carol, file.id)).node.access).toBe("read");
    expect(db().query("SELECT count(*) AS n FROM shares WHERE node_id = ?").get(folder.id)).toEqual({ n: 1 });
    const entry = audit("node.move.cross_space")[0]!;
    expect(entry.target_id).toBe(folder.id);
    expect(JSON.parse(entry.details)).toMatchObject({ from: pspace, to: gspace, bytes: 160, droppedShares: 1 });
    // The trashed child can still be restored in its new home.
    const trashList = await admin.json<{ items: TrashItem[] }>(`/api/trash?spaceId=${gspace}`);
    expect(trashList.items.map((i) => i.node.name)).toEqual(["old.txt"]);
    expect(trashList.items[0]!.originalPath).toBe(`/groups/${group.slug}/Transfer/old.txt`);
  });

  test("the destination quota is enforced for cross-space moves", async () => {
    const user = t.user({ name: "Quota Mover" });
    const group = t.group({ name: "Tiny Quota", admin: user });
    const gspace = groupSpace(t, group);
    const file = (await upload(user, personal(t, user), "heavy.bin", "x".repeat(500))).node;
    db().query("UPDATE spaces SET quota_bytes = 100 WHERE id = ?").run(gspace);
    expect(await errorOf(await move(user, file.id, { targetSpaceId: gspace, targetParentId: null }))).toMatchObject({ status: 507, code: "quota_exceeded" });
    expect(used(personal(t, user))).toBe(500);
    db().query("UPDATE spaces SET quota_bytes = 1000 WHERE id = ?").run(gspace);
    expect((await move(user, file.id, { targetSpaceId: gspace, targetParentId: null })).status).toBe(200);
    expect([used(personal(t, user)), used(gspace)]).toEqual([0, 500]);
  });

  test("trashed nodes cannot be moved", async () => {
    const user = t.user({ name: "Trashed Mover" });
    const space = personal(t, user);
    const file = (await upload(user, space, "t.txt", "x")).node;
    await trash(user, file.id);
    expect((await errorOf(await move(user, file.id, { targetParentId: null }))).status).toBe(404);
  });
});

describe("copy", () => {
  test("copies files and folders recursively, reusing blobs", async () => {
    const user = t.user({ name: "Copier" });
    const space = personal(t, user);
    const src = await mkdir(user, space, null, "Source");
    const inner = await mkdir(user, space, src.id, "inner");
    const f1 = await upload(user, space, "a.txt", "alpha", { parentId: src.id });
    await upload(user, space, "a.txt", "alpha two", { parentId: src.id }); // two versions: only the current one is copied
    await upload(user, space, "b.txt", "beta", { parentId: inner.id });
    const gone = (await upload(user, space, "gone.txt", "gone", { parentId: inner.id })).node;
    await trash(user, gone.id);
    await patch(user, src.id, { visibility: "public" });
    share(src.id, bob, "viewer");
    const blobsBefore = (db().query("SELECT count(*) AS n FROM blobs").get() as { n: number }).n;
    const usedBefore = used(space);

    const res = await copy(user, src.id, { targetParentId: null, name: "Source copy" });
    expect(res.status).toBe(201);
    const copied = await nodeOf(res);
    expect(copied).toMatchObject({ name: "Source copy", kind: "folder", visibility: "private", shared: false, vpath: "/me/Source copy", childCount: 2 });
    expect(copied.id).not.toBe(src.id);
    const top = await kids(user, copied.id);
    expect(top.map((n) => n.name)).toEqual(["inner", "a.txt"]);
    const a = top.find((n) => n.name === "a.txt")!;
    expect(a).toMatchObject({ size: 9, versionCount: 1, currentVersion: { number: 1, source: "copy", message: "", size: 9, createdBy: { id: user.user.id } } });
    expect(a.id).not.toBe(f1.node.id);
    expect(a.currentVersion?.sha256).toBe((await detail(user, f1.node.id)).node.currentVersion?.sha256);
    expect((await kids(user, top.find((n) => n.name === "inner")!.id)).map((n) => n.name)).toEqual(["b.txt"]); // the trashed file was not copied
    expect((db().query("SELECT count(*) AS n FROM blobs").get() as { n: number }).n).toBe(blobsBefore);
    expect(used(space)).toBe(usedBefore + 9 + 4);
    expect(used(space)).toBe(measured(space));
    // The copy is independent: editing it does not touch the source.
    await upload(user, space, "a.txt", "changed", { parentId: copied.id });
    expect((await detail(user, f1.node.id)).node.size).toBe(9);
    // Bob had a share on the source only.
    expect((await errorOf(await bob.request(`/api/nodes/${copied.id}`))).status).toBe(404);
    expect((await bob.request(`/api/nodes/${src.id}`)).status).toBe(200);
  });

  test("name conflicts: fail by default, rename on request; copying a file next to itself", async () => {
    const user = t.user({ name: "Dup" });
    const space = personal(t, user);
    const file = (await upload(user, space, "report.pdf", "pdf")).node;
    expect(await errorOf(await copy(user, file.id, { targetParentId: null }))).toMatchObject({ status: 409 });
    expect((await nodeOf(await copy(user, file.id, { onConflict: "rename" }))).name).toBe("report (2).pdf");
    expect((await nodeOf(await copy(user, file.id, { onConflict: "rename" }))).name).toBe("report (3).pdf");
    expect((await nodeOf(await copy(user, file.id, { name: "other.pdf" }))).name).toBe("other.pdf");
  });

  test("copying needs view on the source and write on the target", async () => {
    const owner = t.user({ name: "Copy Owner" });
    const space = personal(t, owner);
    const src = (await upload(owner, space, "src.txt", "source data")).node;
    const stranger = t.user({ name: "Copy Stranger" });
    const target = await mkdir(stranger, personal(t, stranger), null, "Mine");
    expect((await errorOf(await copy(stranger, src.id, { targetParentId: target.id }))).status).toBe(404);
    // With internal visibility anyone signed in can copy it to their own space (a copy needs only view).
    await patch(owner, src.id, { visibility: "internal" });
    const res = await copy(stranger, src.id, { targetParentId: target.id });
    expect(res.status).toBe(201);
    expect(await nodeOf(res)).toMatchObject({ spaceId: personal(t, stranger), access: "manage", size: 11 });
    // Without write on the target nothing is copied.
    expect((await errorOf(await copy(stranger, src.id, { targetParentId: (await mkdir(owner, space, null, "OwnerFolder")).id }))).status).toBe(404);
    expect(used(personal(t, stranger))).toBe(11);
    // Cross-space copy into a space where only reading is allowed.
    const group = t.group({ name: "Copy Group", admin: owner, members: [[stranger, "viewer"]] });
    expect((await errorOf(await copy(stranger, src.id, { targetSpaceId: groupSpace(t, group), targetParentId: null }))).status).toBe(403);
  });

  test("a copy is limited in size", async () => {
    const user = t.user({ name: "Big Copier" });
    const space = personal(t, user);
    const folder = await mkdir(user, space, null, "Many");
    for (const name of ["a", "b", "c"]) await upload(user, space, `${name}.txt`, name, { parentId: folder.id });
    const db = t.ctx.db;
    const insert = db.query(`INSERT INTO nodes (id, space_id, parent_id, kind, name, name_key, path, depth, created_at, updated_at) SELECT ?, space_id, id, 'folder', ?, ?, path || ? || '/', depth + 1, created_at, updated_at FROM nodes WHERE id = ?`);
    db.transaction(() => {
      for (let i = 0; i < MAX_COPY_NODES; i++) {
        const id = crypto.randomUUID();
        insert.run(id, `bulk ${i}`, `bulk ${i}`, id, folder.id);
      }
    })();
    expect(await errorOf(await copy(user, folder.id, { name: "Many copy" }))).toMatchObject({ status: 413, code: "payload_too_large" });
    expect(db.query("SELECT count(*) AS n FROM nodes WHERE name = 'Many copy'").get()).toEqual({ n: 0 });
  });

  test("the destination quota is enforced", async () => {
    const user = t.user({ name: "Quota Copier" });
    const space = personal(t, user);
    const file = (await upload(user, space, "q.txt", "x".repeat(60))).node;
    db().query("UPDATE spaces SET quota_bytes = 100 WHERE id = ?").run(space);
    expect((await errorOf(await copy(user, file.id, { onConflict: "rename" }))).status).toBe(507);
    expect(used(space)).toBe(60);
  });
});

describe("trash", () => {
  test("trashing hides the subtree and frees its names; restoring brings it back", async () => {
    const user = t.user({ name: "Trasher" });
    const space = personal(t, user);
    const folder = await mkdir(user, space, null, "Project");
    const inner = await mkdir(user, space, folder.id, "Inner");
    const file = (await upload(user, space, "doc.txt", "document", { parentId: inner.id })).node;
    const before = used(space);

    expect((await trash(user, folder.id)).status).toBe(204);
    expect(used(space)).toBe(before); // trash counts against the quota
    for (const id of [folder.id, inner.id, file.id]) expect([id, (await errorOf(await user.request(`/api/nodes/${id}`))).status]).toEqual([id, 404]);
    expect((await user.json<Listing>(`/api/spaces/${space}/children`)).items).toEqual([]);
    expect((await errorOf(await user.request("/api/resolve?path=/me/Project"))).status).toBe(404);
    expect((await errorOf(await user.request(`/api/nodes/${file.id}/content`))).status).toBe(404);
    expect((await errorOf(await trash(user, folder.id))).status).toBe(404); // already trashed
    // The name is free again.
    const replacement = await mkdir(user, space, null, "Project");

    const list = await user.json<{ items: TrashItem[] }>("/api/trash");
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ node: { id: folder.id, name: "Project" }, originalPath: "/me/Project", deletedBy: { id: user.user.id } });
    expect(Date.parse(list.items[0]!.purgeAt!)).toBeGreaterThan(Date.now() + 29 * 86_400_000);

    // Restoring renames on conflict; descendants return with it.
    const restored = await user.request(`/api/trash/${folder.id}/restore`, { method: "POST" });
    expect(restored.status).toBe(200);
    expect(await nodeOf(restored)).toMatchObject({ id: folder.id, name: "Project (2)", deletedAt: null, vpath: "/me/Project (2)" });
    expect((await detail(user, file.id)).node.vpath).toBe("/me/Project (2)/Inner/doc.txt");
    expect((await user.json<{ items: TrashItem[] }>("/api/trash")).items).toEqual([]);
    expect(replacement.name).toBe("Project");
    expect((await errorOf(await user.request(`/api/trash/${folder.id}/restore`, { method: "POST" }))).status).toBe(404);
  });

  test("an item inside a trashed folder restores to the space root; items trashed earlier stay in the trash", async () => {
    const user = t.user({ name: "Nested Trasher" });
    const space = personal(t, user);
    const a = await mkdir(user, space, null, "A");
    const b = await mkdir(user, space, a.id, "B");
    const early = (await upload(user, space, "early.txt", "early", { parentId: b.id })).node;
    const late = (await upload(user, space, "late.txt", "late", { parentId: b.id })).node;
    await trash(user, early.id);
    await trash(user, a.id); // trashes A, B and late.txt; early.txt keeps its own entry
    const items = (await user.json<{ items: TrashItem[] }>("/api/trash")).items;
    expect(items.map((i) => i.node.name).sort()).toEqual(["A", "early.txt"]);
    expect(items.find((i) => i.node.name === "early.txt")!.originalPath).toBe("/me/A/B/early.txt");

    // The parent is trashed: "early.txt" comes back at the top level.
    const early2 = await nodeOf(await user.request(`/api/trash/${early.id}/restore`, { method: "POST" }));
    expect(early2).toMatchObject({ parentId: null, vpath: "/me/early.txt" });
    expect((await detail(user, early.id)).breadcrumbs.map((c) => c.name)).toEqual(["My files"]);
    // Restoring A brings back B and late.txt but not early.txt (which lives elsewhere now).
    await user.request(`/api/trash/${a.id}/restore`, { method: "POST" });
    expect((await detail(user, late.id)).node.vpath).toBe("/me/A/B/late.txt");
    expect((await kids(user, b.id)).map((n) => n.name)).toEqual(["late.txt"]);
  });

  test("restoring a folder whose parent is gone rewrites paths and depths of the whole subtree", async () => {
    const user = t.user({ name: "Rewriter" });
    const space = personal(t, user);
    const top = await mkdir(user, space, null, "Top");
    const mid = await mkdir(user, space, top.id, "Mid");
    const leaf = await mkdir(user, space, mid.id, "Leaf");
    const file = (await upload(user, space, "deep.txt", "deep", { parentId: leaf.id })).node;
    await trash(user, mid.id);
    await trash(user, top.id);
    await user.request(`/api/trash/${mid.id}/restore`, { method: "POST" });
    const rows = db().query("SELECT id, path, depth, parent_id FROM nodes WHERE id IN (?, ?, ?)").all(mid.id, leaf.id, file.id) as { id: string; path: string; depth: number; parent_id: string | null }[];
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(by[mid.id]).toMatchObject({ path: `/${mid.id}/`, depth: 0, parent_id: null });
    expect(by[file.id]).toMatchObject({ path: `/${mid.id}/${leaf.id}/${file.id}/`, depth: 2 });
    expect((await detail(user, file.id)).node.vpath).toBe("/me/Mid/Leaf/deep.txt");
    expect((await user.json<{ target: { node: FileNode } }>("/api/resolve?path=/me/Mid/Leaf/deep.txt")).target.node.id).toBe(file.id);
  });

  test("only editors and above see and use the trash; permanent deletion needs manage", async () => {
    const admin = t.user({ name: "Trash Admin" });
    const group = t.group({ name: "Trash Group", admin, members: [[bob, "editor"], [carol, "viewer"]] });
    const gspace = groupSpace(t, group);
    const doc = (await upload(admin, gspace, "t.txt", "trash me")).node;
    expect((await trash(bob, doc.id)).status).toBe(204); // editors can trash
    const list = (user: TestUser, query = "") => user.request(`/api/trash${query}`);
    expect(((await (await list(admin)).json()) as { items: TrashItem[] }).items.map((i) => i.node.name)).toEqual(["t.txt"]);
    expect(((await (await list(bob, `?spaceId=${gspace}`)).json()) as { items: TrashItem[] }).items).toHaveLength(1);
    expect((await errorOf(await list(carol, `?spaceId=${gspace}`))).status).toBe(403);
    expect(((await (await list(carol)).json()) as { items: TrashItem[] }).items).toEqual([]);
    expect((await errorOf(await list(dave, `?spaceId=${gspace}`))).status).toBe(404);
    expect((await errorOf(await t.request("/api/trash"))).status).toBe(401);
    // Restore: editor yes, viewer no, outsider cannot even see it.
    expect((await errorOf(await carol.request(`/api/trash/${doc.id}/restore`, { method: "POST" }))).status).toBe(403);
    expect((await errorOf(await dave.request(`/api/trash/${doc.id}/restore`, { method: "POST" }))).status).toBe(404);
    // Permanent deletion: not for editors.
    expect((await errorOf(await bob.request(`/api/trash/${doc.id}`, { method: "DELETE" }))).status).toBe(403);
    expect((await errorOf(await bob.request("/api/trash/empty", { method: "POST", body: JSON.stringify({ spaceId: gspace }) }))).status).toBe(403);
    expect((await bob.request(`/api/trash/${doc.id}/restore`, { method: "POST" })).status).toBe(200);
    expect((await detail(admin, doc.id)).node.deletedAt).toBeNull();
    // Anything that is not a trash root is not found.
    const folder = await mkdir(admin, gspace, null, "Dir");
    const child = (await upload(admin, gspace, "c.txt", "c", { parentId: folder.id })).node;
    await trash(admin, folder.id);
    expect((await errorOf(await admin.request(`/api/trash/${child.id}/restore`, { method: "POST" }))).status).toBe(404);
    expect((await errorOf(await admin.request(`/api/trash/${child.id}`, { method: "DELETE" }))).status).toBe(404);
    expect((await errorOf(await admin.request(`/api/trash/${doc.id}`, { method: "DELETE" }))).status).toBe(404); // not trashed
  });

  test("permanent deletion removes versions, frees storage and is audited", async () => {
    const admin = t.user({ name: "Deleter" });
    const space = personal(t, admin);
    const folder = await mkdir(admin, space, null, "Doomed");
    const file = (await upload(admin, space, "d.txt", "x".repeat(30), { parentId: folder.id })).node;
    await upload(admin, space, "d.txt", "y".repeat(20), { parentId: folder.id });
    const keep = (await upload(admin, space, "keep.txt", "k".repeat(7))).node;
    share(folder.id, bob, "viewer");
    expect(used(space)).toBe(57);

    expect((await errorOf(await bob.request(`/api/nodes/${folder.id}?permanent=true`, { method: "DELETE" }))).status).toBe(403);
    const res = await admin.request(`/api/nodes/${folder.id}?permanent=true`, { method: "DELETE" });
    expect(res.status).toBe(204);
    expect(used(space)).toBe(7);
    expect(measured(space)).toBe(7);
    expect(db().query("SELECT count(*) AS n FROM nodes WHERE id IN (?, ?)").get(folder.id, file.id)).toEqual({ n: 0 });
    expect(db().query("SELECT count(*) AS n FROM versions WHERE node_id = ?").get(file.id)).toEqual({ n: 0 });
    expect(db().query("SELECT count(*) AS n FROM shares WHERE node_id = ?").get(folder.id)).toEqual({ n: 0 });
    expect(db().query("SELECT count(*) AS n FROM search_index WHERE rowid IN (SELECT seq FROM nodes WHERE id = ?)").get(file.id)).toEqual({ n: 0 });
    expect(JSON.parse(audit("node.delete")[0]!.details)).toMatchObject({ name: "Doomed", kind: "folder", nodes: 2, bytes: 50 });
    expect((await detail(admin, keep.id)).node.size).toBe(7);
    // Permanent deletion works for a single trashed item too.
    await trash(admin, keep.id);
    expect((await admin.request(`/api/trash/${keep.id}`, { method: "DELETE" })).status).toBe(204);
    expect(used(space)).toBe(0);
  });

  test("emptying the trash deletes every trash root in the space", async () => {
    const admin = t.user({ name: "Emptier" });
    const space = personal(t, admin);
    const names = ["one.txt", "two.txt", "three.txt"];
    for (const name of names) await trash(admin, (await upload(admin, space, name, name)).node.id);
    const folder = await mkdir(admin, space, null, "F");
    await upload(admin, space, "in.txt", "inside", { parentId: folder.id });
    await trash(admin, folder.id);
    await upload(admin, space, "live.txt", "live");
    const res = await admin.request("/api/trash/empty", { method: "POST", body: JSON.stringify({ spaceId: space }) });
    expect(await res.json()).toEqual({ deleted: 4 });
    expect((await admin.json<{ items: TrashItem[] }>("/api/trash")).items).toEqual([]);
    expect(used(space)).toBe(4);
    expect((await admin.json<Listing>(`/api/spaces/${space}/children`)).items.map((n) => n.name)).toEqual(["live.txt"]);
    expect((await errorOf(await admin.request("/api/trash/empty", { method: "POST", body: JSON.stringify({ spaceId: personal(t, bob) }) }))).status).toBe(404);
    expect(audit("trash.empty")[0]).toMatchObject({ actor_id: admin.user.id, target_id: space });
  });

  test("items are purged after the retention period", async () => {
    const user = t.user({ name: "Retention" });
    const space = personal(t, user);
    const old = (await upload(user, space, "old.txt", "old")).node;
    const recent = (await upload(user, space, "recent.txt", "recent")).node;
    await trash(user, old.id);
    await trash(user, recent.id);
    db().query("UPDATE nodes SET deleted_at = ? WHERE id = ?").run(new Date(Date.now() - 31 * 86_400_000).toISOString(), old.id);
    const result = await purgeExpiredTrash(t.ctx);
    expect(result).toMatchObject({ items: 1, nodes: 1, bytes: 3 });
    expect(getNode(db(), old.id)).toBeNull();
    expect(getNode(db(), recent.id)).not.toBeNull();
    expect(used(space)).toBe(6);
    // 0 keeps trash forever.
    await withSettings({ trashRetentionDays: 0 }, async () => {
      db().query("UPDATE nodes SET deleted_at = ? WHERE id = ?").run(new Date(Date.now() - 400 * 86_400_000).toISOString(), recent.id);
      expect((await purgeExpiredTrash(t.ctx)).items).toBe(0);
      expect((await user.json<{ items: TrashItem[] }>("/api/trash")).items[0]!.purgeAt).toBeNull();
    });
    expect(audit("trash.purge")[0]!.actor_id).toBeNull();
  });
});

describe("storage accounting", () => {
  test("used_bytes always equals the sum of all version sizes", async () => {
    const user = t.user({ name: "Accountant" });
    const group = t.group({ name: "Accounting", admin: user });
    const p = personal(t, user);
    const g = groupSpace(t, group);
    const folder = await mkdir(user, p, null, "Acc");
    const f1 = (await upload(user, p, "a.txt", "12345", { parentId: folder.id })).node;
    await upload(user, p, "a.txt", "1234567890", { parentId: folder.id });
    const f2 = (await upload(user, p, "b.txt", "abc", { parentId: folder.id })).node;
    await copy(user, folder.id, { targetSpaceId: g, targetParentId: null });
    await move(user, f1.id, { targetSpaceId: g, targetParentId: null });
    await trash(user, f2.id);
    const check = () => [used(p), used(g)].every((value, i) => value === measured(i === 0 ? p : g));
    expect(check()).toBe(true);
    await user.request(`/api/nodes/${folder.id}?permanent=true`, { method: "DELETE" });
    expect(check()).toBe(true);
    await user.request("/api/trash/empty", { method: "POST", body: JSON.stringify({ spaceId: g }) });
    expect(check()).toBe(true);
  });
});
