import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { FileNode, Share, SharedItem, ResolvedTarget } from "../../shared/types";
import { type TestApp, type TestUser, testApp } from "../test-utils";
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

const audit = (action: string) => t.ctx.db.query("SELECT * FROM audit_log WHERE action = ? ORDER BY id DESC").all(action) as { actor_id: string; target_id: string; details: string }[];
const addShare = (user: TestUser, nodeId: string, principal: { type: "user" | "group"; id: string }, role: "viewer" | "editor" = "viewer") =>
  sendJson(user, `/api/nodes/${nodeId}/shares`, "POST", { principalType: principal.type, principalId: principal.id, role });
const shared = async (user: TestUser) => (await user.json<{ items: SharedItem[] }>("/api/shared")).items;
const resolve = async (user: TestUser, path: string) => (await user.json<{ target: ResolvedTarget }>(`/api/resolve?path=${encodeURIComponent(path)}`)).target;

describe("managing shares", () => {
  test("creating, updating and removing a share with a user", async () => {
    const space = personal(t, alice);
    const folder = await mkdir(alice, space, null, "Project");
    const created = await addShare(alice, folder.id, { type: "user", id: bob.user.id }, "viewer");
    expect(created.status).toBe(201);
    const share = (await created.json()) as Share;
    expect(share).toMatchObject({ nodeId: folder.id, role: "viewer", principal: { type: "user", user: { id: bob.user.id, name: "Bob" } }, createdBy: { id: alice.user.id } });
    expect((await bob.request(`/api/nodes/${folder.id}`)).status).toBe(200);

    // Sharing again with another role updates the share.
    const upgraded = await addShare(alice, folder.id, { type: "user", id: bob.user.id }, "editor");
    expect(upgraded.status).toBe(201);
    expect(((await upgraded.json()) as Share).id).toBe(share.id);
    expect((await bob.json<{ node: FileNode }>(`/api/nodes/${folder.id}`)).node.access).toBe("write");
    const list = await alice.json<{ shares: Share[]; inherited: unknown[] }>(`/api/nodes/${folder.id}/shares`);
    expect(list.shares).toHaveLength(1);
    expect(list.shares[0]).toMatchObject({ role: "editor" });
    expect(list.inherited).toEqual([]);

    const patched = await sendJson(alice, `/api/shares/${share.id}`, "PATCH", { role: "viewer" });
    expect(await patched.json()).toMatchObject({ id: share.id, role: "viewer" });
    expect((await bob.json<{ node: FileNode }>(`/api/nodes/${folder.id}`)).node.access).toBe("read");
    expect((await errorOf(await sendJson(alice, `/api/shares/${share.id}`, "PATCH", { role: "owner" }))).status).toBe(400);

    expect((await alice.request(`/api/shares/${share.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await errorOf(await bob.request(`/api/nodes/${folder.id}`))).status).toBe(404);
    expect((await errorOf(await alice.request(`/api/shares/${share.id}`, { method: "DELETE" }))).status).toBe(404);
    expect((await alice.json<{ shares: Share[] }>(`/api/nodes/${folder.id}/shares`)).shares).toEqual([]);
    expect(audit("share.create")[0]).toMatchObject({ actor_id: alice.user.id, target_id: folder.id });
    expect(audit("share.update").length).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(audit("share.delete")[0]!.details)).toMatchObject({ role: "viewer", userId: bob.user.id });
  });

  test("group shares reach every member", async () => {
    const space = personal(t, alice);
    const folder = await mkdir(alice, space, null, "ForGroup");
    const group = t.group({ name: "Readers Group", admin: carol, members: [[bob, "viewer"]] });
    const res = await addShare(alice, folder.id, { type: "group", id: group.id }, "editor");
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ principal: { type: "group", group: { id: group.id, slug: group.slug, name: "Readers Group" } }, role: "editor" });
    for (const member of [bob, carol]) expect((await member.json<{ node: FileNode }>(`/api/nodes/${folder.id}`)).node.access).toBe("write");
    expect((await errorOf(await dave.request(`/api/nodes/${folder.id}`))).status).toBe(404);
    const items = await shared(bob);
    expect(items.find((i) => i.node.id === folder.id)).toMatchObject({ role: "editor", via: { type: "group", group: { id: group.id } }, ownerLabel: "Alice" });
  });

  test("invalid targets are refused", async () => {
    const space = personal(t, alice);
    const folder = await mkdir(alice, space, null, "Invalid Targets");
    expect((await errorOf(await addShare(alice, folder.id, { type: "user", id: alice.user.id }))).status).toBe(400);
    expect((await errorOf(await addShare(alice, folder.id, { type: "user", id: crypto.randomUUID() }))).status).toBe(404);
    expect((await errorOf(await addShare(alice, folder.id, { type: "group", id: crypto.randomUUID() }))).status).toBe(404);
    const disabled = t.user({ name: "Disabled" });
    t.ctx.db.query("UPDATE users SET status = 'disabled' WHERE id = ?").run(disabled.user.id);
    expect((await errorOf(await addShare(alice, folder.id, { type: "user", id: disabled.user.id }))).status).toBe(404);
    expect((await errorOf(await sendJson(alice, `/api/nodes/${folder.id}/shares`, "POST", { principalType: "team", principalId: "x", role: "viewer" }))).status).toBe(400);
    expect((await errorOf(await sendJson(alice, `/api/nodes/${folder.id}/shares`, "POST", { principalType: "user", principalId: bob.user.id, role: "admin" }))).status).toBe(400);
    // A group space already belongs to its group; the personal space already belongs to its owner.
    const group = t.group({ name: "Own Group", admin: alice, members: [[bob, "editor"]] });
    const inGroup = await mkdir(alice, groupSpace(t, group), null, "Inside");
    expect((await errorOf(await addShare(alice, inGroup.id, { type: "group", id: group.id }, "editor"))).status).toBe(400);
    expect((await addShare(alice, inGroup.id, { type: "user", id: carol.user.id })).status).toBe(201); // an outsider may be added
    expect((await addShare(alice, inGroup.id, { type: "user", id: bob.user.id }, "viewer")).status).toBe(201); // a member too: a share never lowers access
    expect((await bob.json<{ node: FileNode }>(`/api/nodes/${inGroup.id}`)).node.access).toBe("write");
  });

  test("only users with manage access can see or change shares", async () => {
    const owner = t.user({ name: "Share Boss" });
    const space = personal(t, owner);
    const folder = await mkdir(owner, space, null, "Guarded");
    const sub = await mkdir(owner, space, folder.id, "Sub");
    await addShare(owner, folder.id, { type: "user", id: bob.user.id }, "editor");
    await addShare(owner, folder.id, { type: "user", id: carol.user.id }, "viewer");
    const group = t.group({ name: "Share Admins", admin: owner, members: [[dave, "editor"]] });
    const gnode = await mkdir(owner, groupSpace(t, group), null, "Group Node");
    // Editors and viewers, however, cannot manage shares; outsiders do not even see the node.
    for (const user of [bob, carol]) {
      expect((await errorOf(await user.request(`/api/nodes/${sub.id}/shares`))).status).toBe(403);
      expect((await errorOf(await addShare(user, sub.id, { type: "user", id: dave.user.id }))).status).toBe(403);
    }
    expect((await errorOf(await dave.request(`/api/nodes/${folder.id}/shares`))).status).toBe(404);
    expect((await errorOf(await dave.request(`/api/nodes/${gnode.id}/shares`))).status).toBe(403); // a group editor
    expect((await errorOf(await t.request(`/api/nodes/${folder.id}/shares`))).status).toBe(401);
    const bobsShare = (await owner.json<{ shares: Share[] }>(`/api/nodes/${folder.id}/shares`)).shares.find((s) => s.principal.type === "user" && s.principal.user.id === bob.user.id)!;
    expect((await errorOf(await sendJson(bob, `/api/shares/${bobsShare.id}`, "PATCH", { role: "viewer" }))).status).toBe(403);
    expect((await errorOf(await bob.request(`/api/shares/${bobsShare.id}`, { method: "DELETE" }))).status).toBe(403);
    expect((await errorOf(await dave.request(`/api/shares/${bobsShare.id}`, { method: "DELETE" }))).status).toBe(404);
    expect((await errorOf(await dave.request(`/api/shares/not-a-share`, { method: "DELETE" }))).status).toBe(404);
    // A group admin manages the group space's shares.
    const groupAdminShare = await addShare(owner, gnode.id, { type: "user", id: carol.user.id });
    expect(groupAdminShare.status).toBe(201);
  });

  test("shares inherited from ancestors are listed separately", async () => {
    const space = personal(t, alice);
    const top = await mkdir(alice, space, null, "Top");
    const mid = await mkdir(alice, space, top.id, "Mid");
    const leaf = await mkdir(alice, space, mid.id, "Leaf");
    await addShare(alice, top.id, { type: "user", id: bob.user.id }, "viewer");
    await addShare(alice, mid.id, { type: "user", id: carol.user.id }, "editor");
    await addShare(alice, leaf.id, { type: "user", id: dave.user.id }, "viewer");
    const body = await alice.json<{ shares: Share[]; inherited: (Share & { fromNodeId: string; fromNodeName: string })[] }>(`/api/nodes/${leaf.id}/shares`);
    expect(body.shares.map((s) => s.principal.type === "user" && s.principal.user.name)).toEqual(["Dave"]);
    expect(body.inherited.map((s) => [s.fromNodeName, s.fromNodeId === top.id || s.fromNodeId === mid.id])).toEqual([["Top", true], ["Mid", true]]);
    expect((await alice.json<{ shares: Share[] }>(`/api/nodes/${top.id}/shares`)).shares).toHaveLength(1);
    // Bob inherits through two levels; carol's editor share does not leak upwards.
    expect((await bob.request(`/api/nodes/${leaf.id}`)).status).toBe(200);
    expect((await errorOf(await carol.request(`/api/nodes/${top.id}`))).status).toBe(404);
  });

  test("deleting a node removes its shares; trashed shares disappear from the shared list", async () => {
    const space = personal(t, alice);
    const folder = await mkdir(alice, space, null, "Ephemeral");
    await addShare(alice, folder.id, { type: "user", id: bob.user.id });
    expect((await shared(bob)).some((i) => i.node.id === folder.id)).toBe(true);
    await alice.request(`/api/nodes/${folder.id}`, { method: "DELETE" });
    expect((await shared(bob)).some((i) => i.node.id === folder.id)).toBe(false);
    expect((await errorOf(await bob.request(`/api/nodes/${folder.id}`))).status).toBe(404);
    await alice.request(`/api/nodes/${folder.id}?permanent=true`, { method: "DELETE" }); // already trashed: no longer addressable
    await alice.request(`/api/trash/${folder.id}`, { method: "DELETE" });
    expect(t.ctx.db.query("SELECT count(*) AS n FROM shares WHERE node_id = ?").get(folder.id)).toEqual({ n: 0 });
  });
});

describe("shared with me", () => {
  test("lists share roots outside spaces where the caller has a role, with unique labels", async () => {
    const owner = t.user({ name: "Sharer One" });
    const other = t.user({ name: "Sharer Two" });
    const recipient = t.user({ name: "Recipient" });
    const a = await mkdir(owner, personal(t, owner), null, "Docs");
    const b = await mkdir(other, personal(t, other), null, "docs");
    const solo = (await upload(owner, personal(t, owner), "notes.txt", "notes")).node;
    await addShare(owner, a.id, { type: "user", id: recipient.user.id }, "viewer");
    await addShare(other, b.id, { type: "user", id: recipient.user.id }, "editor");
    await addShare(owner, solo.id, { type: "user", id: recipient.user.id }, "viewer");
    // A share inside a space the recipient is a member of is not listed.
    const group = t.group({ name: "Recipient Group", admin: recipient });
    const inside = await mkdir(recipient, groupSpace(t, group), null, "Internal Share");
    await addShare(recipient, inside.id, { type: "user", id: carol.user.id });

    const items = await shared(recipient);
    expect(items.map((i) => i.label).sort()).toEqual([`Docs~${a.id.slice(0, 8)}`, `docs~${b.id.slice(0, 8)}`, "notes.txt"].sort());
    const docsA = items.find((i) => i.node.id === a.id)!;
    expect(docsA).toMatchObject({ role: "viewer", via: { type: "user" }, sharedBy: { id: owner.user.id }, ownerLabel: "Sharer One", node: { name: "Docs", vpath: `/shared/Docs~${a.id.slice(0, 8)}`, access: "read" } });
    expect(items.find((i) => i.node.id === b.id)).toMatchObject({ role: "editor", ownerLabel: "Sharer Two", node: { access: "write" } });
    expect(Date.parse(docsA.sharedAt)).not.toBeNaN();
    expect((await shared(carol)).find((i) => i.node.id === inside.id)).toMatchObject({ label: "Internal Share", ownerLabel: "Recipient Group" });
    expect((await shared(owner)).filter((i) => i.node.spaceId === personal(t, owner))).toEqual([]);
    expect((await errorOf(await t.request("/api/shared"))).status).toBe(401);
  });

  test("/shared paths resolve through labels, case-insensitively", async () => {
    const owner = t.user({ name: "Path Owner" });
    const recipient = t.user({ name: "Path Recipient" });
    const space = personal(t, owner);
    const folder = await mkdir(owner, space, null, "Reports");
    const inner = await mkdir(owner, space, folder.id, "2024");
    const file = (await upload(owner, space, "q1.pdf", "pdf", { parentId: inner.id })).node;
    await addShare(owner, folder.id, { type: "user", id: recipient.user.id });
    expect(await resolve(recipient, "/shared")).toEqual({ type: "shared" });
    const target = await resolve(recipient, "/shared/reports/2024/Q1.PDF");
    expect(target).toMatchObject({ type: "node", node: { id: file.id, vpath: "/shared/Reports/2024/q1.pdf", access: "read" } });
    expect(await resolve(recipient, "/shared/Reports")).toMatchObject({ type: "node", node: { id: folder.id } });
    expect((await errorOf(await recipient.request(`/api/resolve?path=${encodeURIComponent("/shared/Reports/missing")}`))).status).toBe(404);
    expect((await errorOf(await recipient.request(`/api/resolve?path=${encodeURIComponent("/shared/Nothing")}`))).status).toBe(404);
    // The breadcrumbs of a shared file start at the share root.
    const detail = await recipient.json<{ breadcrumbs: { name: string }[] }>(`/api/nodes/${file.id}`);
    expect(detail.breadcrumbs.map((b) => b.name)).toEqual(["Reports", "2024"]);
    expect((await recipient.json<{ items: FileNode[] }>(`/api/nodes/${folder.id}/children`)).items[0]).toMatchObject({ name: "2024", vpath: "/shared/Reports/2024" });
  });

  test("two roots with the same name need their suffix, and the plain name says so", async () => {
    const one = t.user({ name: "Twin One" });
    const two = t.user({ name: "Twin Two" });
    const recipient = t.user({ name: "Twin Recipient" });
    const a = await mkdir(one, personal(t, one), null, "Same");
    const b = await mkdir(two, personal(t, two), null, "Same");
    await addShare(one, a.id, { type: "user", id: recipient.user.id });
    await addShare(two, b.id, { type: "user", id: recipient.user.id });
    const ambiguous = await errorOf(await recipient.request(`/api/resolve?path=${encodeURIComponent("/shared/Same")}`));
    expect(ambiguous.status).toBe(404);
    expect(ambiguous.message).toContain(`Same~${a.id.slice(0, 8)}`);
    expect(await resolve(recipient, `/shared/Same~${b.id.slice(0, 8)}`)).toMatchObject({ node: { id: b.id } });
  });

  test("the strongest share wins when a node is shared several ways", async () => {
    const owner = t.user({ name: "Multi Owner" });
    const recipient = t.user({ name: "Multi Recipient" });
    const folder = await mkdir(owner, personal(t, owner), null, "Both Ways");
    const group = t.group({ name: "Multi Group", admin: owner, members: [[recipient, "viewer"]] });
    await addShare(owner, folder.id, { type: "user", id: recipient.user.id }, "viewer");
    await addShare(owner, folder.id, { type: "group", id: group.id }, "editor");
    const items = await shared(recipient);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ role: "editor", via: { type: "group" } });
    expect(items[0]!.node.access).toBe("write");
  });
});
