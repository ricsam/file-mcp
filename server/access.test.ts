import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { nameKey } from "../shared/names";
import type { Visibility } from "../shared/types";
import { ANONYMOUS, accessFilter, childrenAccess, getNode, levelName, nodeAccess, principalOf, spaceRootAccess, getSpace, type NodeRow } from "./access";
import { now } from "./db";
import { groupSpaceId } from "./groups-core";
import { setInstanceSettings, getInstanceSettings } from "./settings-core";
import { testApp, type TestApp, type TestUser } from "./test-utils";
import { personalSpaceId } from "./users-core";

let t: TestApp;
let alice: TestUser, bob: TestUser, carol: TestUser, dave: TestUser;

function insertNode(spaceId: string, parent: NodeRow | null, name: string, kind: "file" | "folder" = "folder", visibility: Visibility = "private"): NodeRow {
  const id = crypto.randomUUID();
  const at = now();
  t.ctx.db
    .query(
      `INSERT INTO nodes (id, space_id, parent_id, kind, name, name_key, path, depth, visibility, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, spaceId, parent?.id ?? null, kind, name, nameKey(name), `${parent?.path ?? "/"}${id}/`, parent ? parent.depth + 1 : 0, visibility, at, at);
  return getNode(t.ctx.db, id)!;
}

function share(node: NodeRow, target: { userId?: string; groupId?: string }, role: "viewer" | "editor") {
  t.ctx.db
    .query("INSERT INTO shares (id, node_id, user_id, group_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(crypto.randomUUID(), node.id, target.userId ?? null, target.groupId ?? null, role, now(), now());
}

const actorOf = (u: TestUser) => principalOf(t.ctx.db, { kind: "user", user: u.user, via: "token", scopes: ["read"], sessionId: null, tokenId: null, oauthClientId: null });
const level = (u: TestUser | null, node: NodeRow) => levelName(nodeAccess(t.ctx.db, u ? actorOf(u) : ANONYMOUS, getNode(t.ctx.db, node.id)!).level);

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice" });
  bob = t.user({ name: "Bob" });
  carol = t.user({ name: "Carol" });
  dave = t.user({ name: "Dave", role: "admin" });
});
afterAll(() => t.cleanup());

describe("access engine", () => {
  test("personal space: owner manages, others (including admins) get nothing", () => {
    const space = personalSpaceId(t.ctx.db, alice.user.id);
    const docs = insertNode(space, null, "Docs");
    const file = insertNode(space, docs, "a.txt", "file");
    expect(level(alice, file)).toBe("manage");
    expect(level(bob, file)).toBe("none");
    expect(level(dave, file)).toBe("none");
    expect(level(null, file)).toBe("none");
  });

  test("group roles map to manage/write/read; non-members get nothing", () => {
    const group = t.group({ name: "Design", admin: alice, members: [[bob, "editor"], [carol, "viewer"]] });
    const space = groupSpaceId(t.ctx.db, group.id);
    const folder = insertNode(space, null, "Specs");
    expect(level(alice, folder)).toBe("manage");
    expect(level(bob, folder)).toBe("write");
    expect(level(carol, folder)).toBe("read");
    expect(level(dave, folder)).toBe("none");
  });

  test("shares are inherited by descendants and combine by maximum", () => {
    const space = personalSpaceId(t.ctx.db, alice.user.id);
    const projects = insertNode(space, null, "Projects");
    const inner = insertNode(space, projects, "Inner");
    const file = insertNode(space, inner, "plan.md", "file");
    share(projects, { userId: bob.user.id }, "viewer");
    share(inner, { userId: bob.user.id }, "editor");
    expect(level(bob, projects)).toBe("read");
    expect(level(bob, inner)).toBe("write");
    expect(level(bob, file)).toBe("write");
    expect(level(carol, file)).toBe("none");
    const result = nodeAccess(t.ctx.db, actorOf(bob), getNode(t.ctx.db, file.id)!);
    expect(result.accessRootId).toBe(projects.id);
  });

  test("group shares reach the group's members", () => {
    const group = t.group({ name: "Readers", admin: carol });
    const space = personalSpaceId(t.ctx.db, alice.user.id);
    const report = insertNode(space, null, "Report");
    share(report, { groupId: group.id }, "viewer");
    // Fresh principal: memberships are cached per actor object.
    expect(level(carol, report)).toBe("read");
    expect(level(bob, report)).toBe("none");
  });

  test("visibility: internal for signed-in users, public for everyone, inherited", () => {
    const space = personalSpaceId(t.ctx.db, alice.user.id);
    const pub = insertNode(space, null, "Public", "folder", "public");
    const pubChild = insertNode(space, pub, "child.txt", "file");
    const internal = insertNode(space, null, "Internal", "folder", "internal");
    const internalChild = insertNode(space, internal, "x.txt", "file");
    expect(level(null, pubChild)).toBe("view");
    expect(level(bob, pubChild)).toBe("view");
    expect(level(null, internalChild)).toBe("none");
    expect(level(bob, internalChild)).toBe("view");
    expect(level(alice, internalChild)).toBe("manage");
  });

  test("allowPublicSharing off downgrades public to internal", () => {
    const space = personalSpaceId(t.ctx.db, alice.user.id);
    const pub = insertNode(space, null, "Public2", "file", "public");
    setInstanceSettings(t.ctx.db, { ...getInstanceSettings(t.ctx.db), allowPublicSharing: false });
    try {
      expect(level(null, pub)).toBe("none");
      expect(level(bob, pub)).toBe("view");
      expect(nodeAccess(t.ctx.db, actorOf(bob), getNode(t.ctx.db, pub.id)!).effectiveVisibility).toBe("internal");
    } finally {
      setInstanceSettings(t.ctx.db, { ...getInstanceSettings(t.ctx.db), allowPublicSharing: true });
    }
  });

  test("childrenAccess matches nodeAccess", () => {
    const space = personalSpaceId(t.ctx.db, alice.user.id);
    const root = insertNode(space, null, "Mixed");
    const a = insertNode(space, root, "a", "folder", "internal");
    const b = insertNode(space, root, "b");
    share(b, { userId: carol.user.id }, "editor");
    const c = insertNode(space, root, "c");
    for (const who of [alice, bob, carol]) {
      const p = actorOf(who);
      const parent = nodeAccess(t.ctx.db, p, getNode(t.ctx.db, root.id)!);
      const children = childrenAccess(t.ctx.db, p, parent, [a, b, c].map((n) => getNode(t.ctx.db, n.id)!));
      for (const child of [a, b, c]) {
        const direct = nodeAccess(t.ctx.db, p, getNode(t.ctx.db, child.id)!);
        const viaList = children.get(child.id)!;
        expect(viaList.level).toBe(direct.level);
        expect(viaList.effectiveVisibility).toBe(direct.effectiveVisibility);
        expect(viaList.accessRootId).toBe(direct.accessRootId);
      }
    }
    const rootAccess = spaceRootAccess(getSpace(t.ctx.db, space)!, actorOf(bob));
    expect(rootAccess.level).toBe(0);
  });

  test("accessFilter agrees with nodeAccess for every node and principal", () => {
    const all = t.ctx.db.query("SELECT * FROM nodes").all() as NodeRow[];
    for (const who of [alice, bob, carol, dave, null]) {
      const p = who ? actorOf(who) : ANONYMOUS;
      const filter = accessFilter(t.ctx.db, p);
      const visible = new Set((t.ctx.db.query(`SELECT n.id FROM nodes n WHERE ${filter.sql}`).all(...filter.params) as { id: string }[]).map((r) => r.id));
      for (const node of all) expect([node.name, visible.has(node.id)]).toEqual([node.name, nodeAccess(t.ctx.db, p, node).level > 0]);
    }
  });
});
