/**
 * The permission matrix: for each route, what every kind of caller gets. A fresh fixture is built for every cell so
 * that mutations do not influence each other.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { TEST_BASE_URL, type TestApp, type TestUser, testApp } from "../test-utils";
import { groupSpace, mkdir, personal, upload } from "./testing";

let t: TestApp;
let owner: TestUser, shareEditor: TestUser, shareViewer: TestUser, stranger: TestUser, instanceAdmin: TestUser;
let groupAdmin: TestUser, groupEditor: TestUser, groupViewer: TestUser, outsider: TestUser;

beforeAll(async () => {
  t = await testApp();
  owner = t.user({ name: "Owner" });
  shareEditor = t.user({ name: "Share Editor" });
  shareViewer = t.user({ name: "Share Viewer" });
  stranger = t.user({ name: "Stranger" });
  instanceAdmin = t.user({ name: "Instance Admin", role: "admin" });
  groupAdmin = t.user({ name: "Group Admin" });
  groupEditor = t.user({ name: "Group Editor" });
  groupViewer = t.user({ name: "Group Viewer" });
  outsider = t.user({ name: "Outsider" });
});
afterAll(() => t.cleanup());

interface Caller {
  request(path: string, init?: RequestInit): Promise<Response>;
}
const anonymous: Caller = {
  request: (path, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Origin", TEST_BASE_URL);
    if (typeof init.body === "string" && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    return t.request(path, { ...init, headers });
  },
};

const share = (nodeId: string, user: TestUser, role: "viewer" | "editor") =>
  t.ctx.db.query("INSERT INTO shares (id, node_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(crypto.randomUUID(), nodeId, user.user.id, role, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");

let counter = 0;
interface Fixture {
  space: string;
  /** The folder holding everything (shared in the personal fixture), and a second folder as a destination. */
  folder: string;
  other: string;
  file: string;
  /** Two versions: the first, and the current one. */
  v1: string;
  v2: string;
  trashed: string;
}

/** Alice-like owner with a shared folder in a personal space. */
async function personalFixture(): Promise<Fixture> {
  const space = personal(t, owner);
  const n = ++counter;
  const folder = await mkdir(owner, space, null, `Shared ${n}`);
  const other = await mkdir(owner, space, folder.id, `Dest ${n}`);
  const first = await upload(owner, space, "doc.txt", "first version", { parentId: folder.id });
  const second = await upload(owner, space, "doc.txt", "second version", { parentId: folder.id });
  share(folder.id, shareEditor, "editor");
  share(folder.id, shareViewer, "viewer");
  const trashed = (await upload(owner, space, "trashed.txt", "gone", { parentId: folder.id })).node;
  await owner.request(`/api/nodes/${trashed.id}`, { method: "DELETE" });
  return { space, folder: folder.id, other: other.id, file: first.node.id, v1: first.version.id, v2: second.version.id, trashed: trashed.id };
}

let group: ReturnType<TestApp["group"]> | null = null;
async function groupFixture(): Promise<Fixture> {
  group ??= t.group({ name: "Matrix Group", admin: groupAdmin, members: [[groupEditor, "editor"], [groupViewer, "viewer"]] });
  const space = groupSpace(t, group);
  const n = ++counter;
  const folder = await mkdir(groupAdmin, space, null, `Team ${n}`);
  const other = await mkdir(groupAdmin, space, folder.id, `Dest ${n}`);
  const first = await upload(groupAdmin, space, "doc.txt", "first version", { parentId: folder.id });
  const second = await upload(groupAdmin, space, "doc.txt", "second version", { parentId: folder.id });
  const trashed = (await upload(groupAdmin, space, "trashed.txt", "gone", { parentId: folder.id })).node;
  await groupAdmin.request(`/api/nodes/${trashed.id}`, { method: "DELETE" });
  return { space, folder: folder.id, other: other.id, file: first.node.id, v1: first.version.id, v2: second.version.id, trashed: trashed.id };
}

type Call = (fx: Fixture, who: Caller, user: TestUser) => Promise<Response>;
const json = (value: unknown) => JSON.stringify(value);
const put = (body: unknown) => ({ method: "POST", body: json(body) });

/** Expected statuses for the personal-space fixture. Callers: owner, editor share, viewer share, stranger, instance admin, anonymous. */
const PERSONAL: Record<string, [Call, [number, number, number, number, number, number]]> = {
  "GET node": [(f, w) => w.request(`/api/nodes/${f.file}`), [200, 200, 200, 404, 404, 404]],
  "GET children": [(f, w) => w.request(`/api/nodes/${f.folder}/children`), [200, 200, 200, 404, 404, 404]],
  "GET content": [(f, w) => w.request(`/api/nodes/${f.file}/content`), [200, 200, 200, 404, 404, 404]],
  "GET old version content": [(f, w) => w.request(`/api/nodes/${f.file}/content?versionId=${f.v1}`), [200, 200, 200, 404, 404, 404]],
  "GET text": [(f, w) => w.request(`/api/nodes/${f.file}/text`), [200, 200, 200, 404, 404, 404]],
  "GET archive": [(f, w) => w.request(`/api/nodes/${f.folder}/archive`), [200, 200, 200, 404, 404, 404]],
  "GET versions": [(f, w) => w.request(`/api/nodes/${f.file}/versions`), [200, 200, 200, 404, 404, 404]],
  "GET diff": [(f, w) => w.request(`/api/nodes/${f.file}/diff`), [200, 200, 200, 404, 404, 404]],
  "GET shares": [(f, w) => w.request(`/api/nodes/${f.folder}/shares`), [200, 403, 403, 404, 404, 401]],
  "POST share": [(f, w) => w.request(`/api/nodes/${f.folder}/shares`, put({ principalType: "user", principalId: stranger.user.id, role: "viewer" })), [201, 403, 403, 404, 404, 401]],
  "PATCH rename": [(f, w) => w.request(`/api/nodes/${f.file}`, { method: "PATCH", body: json({ name: "renamed.txt" }) }), [200, 200, 403, 404, 404, 401]],
  "PATCH visibility": [(f, w) => w.request(`/api/nodes/${f.file}`, { method: "PATCH", body: json({ visibility: "internal" }) }), [200, 403, 403, 404, 404, 401]],
  "POST folder": [(f, w) => w.request("/api/folders", put({ spaceId: f.space, parentId: f.folder, name: "new" })), [201, 201, 403, 404, 404, 401]],
  "POST upload": [(f, w) => w.request(`/api/files?parentId=${f.folder}&name=up.txt`, { method: "POST", body: "data" }), [201, 201, 403, 404, 404, 401]],
  "PUT content": [(f, w) => w.request(`/api/nodes/${f.file}/content`, { method: "PUT", body: "edited" }), [200, 200, 403, 404, 404, 401]],
  "POST resumable upload": [(f, w) => w.request("/api/uploads", put({ nodeId: f.file, size: 4 })), [201, 201, 403, 404, 404, 401]],
  "POST move (within folder)": [(f, w) => w.request(`/api/nodes/${f.file}/move`, put({ targetParentId: f.other })), [200, 200, 403, 404, 404, 401]],
  "POST move (out of the shared folder)": [(f, w) => w.request(`/api/nodes/${f.file}/move`, put({ targetParentId: null, targetSpaceId: f.space })), [200, 404, 403, 404, 404, 401]],
  "POST copy (within folder)": [(f, w) => w.request(`/api/nodes/${f.file}/copy`, put({ targetParentId: f.other })), [201, 201, 403, 404, 404, 401]],
  "DELETE file (trash)": [(f, w) => w.request(`/api/nodes/${f.file}`, { method: "DELETE" }), [204, 204, 403, 404, 404, 401]],
  "DELETE shared folder (trash)": [(f, w) => w.request(`/api/nodes/${f.folder}`, { method: "DELETE" }), [204, 403, 403, 404, 404, 401]],
  "DELETE file (permanent)": [(f, w) => w.request(`/api/nodes/${f.file}?permanent=true`, { method: "DELETE" }), [204, 403, 403, 404, 404, 401]],
  "POST restore version": [(f, w) => w.request(`/api/nodes/${f.file}/versions/${f.v1}/restore`, { method: "POST" }), [200, 200, 403, 404, 404, 401]],
  "PATCH version message": [(f, w) => w.request(`/api/nodes/${f.file}/versions/${f.v1}`, { method: "PATCH", body: json({ message: "note" }) }), [200, 200, 403, 404, 404, 401]],
  "DELETE old version": [(f, w) => w.request(`/api/nodes/${f.file}/versions/${f.v1}`, { method: "DELETE" }), [204, 403, 403, 404, 404, 401]],
  "GET trash": [(f, w) => w.request(`/api/trash?spaceId=${f.space}`), [200, 404, 404, 404, 404, 401]],
  "POST restore from trash": [(f, w) => w.request(`/api/trash/${f.trashed}/restore`, { method: "POST" }), [200, 404, 404, 404, 404, 401]],
  "DELETE from trash": [(f, w) => w.request(`/api/trash/${f.trashed}`, { method: "DELETE" }), [204, 404, 404, 404, 404, 401]],
  "POST empty trash": [(f, w) => w.request("/api/trash/empty", put({ spaceId: f.space })), [200, 404, 404, 404, 404, 401]],
  "GET space": [(f, w) => w.request(`/api/spaces/${f.space}`), [200, 404, 404, 404, 404, 401]],
  "GET space children": [(f, w) => w.request(`/api/spaces/${f.space}/children`), [200, 404, 404, 404, 404, 401]],
  "POST upload to the space root": [(f, w) => w.request(`/api/files?spaceId=${f.space}&name=root.txt`, { method: "POST", body: "x" }), [201, 404, 404, 404, 404, 401]],
  "GET search (own file)": [(f, w) => w.request("/api/search?q=doc"), [200, 200, 200, 200, 200, 200]],
  "resolve id:": [(f, w) => w.request(`/api/resolve?path=id:${f.file}`), [200, 200, 200, 404, 404, 404]],
};

describe("personal space with a shared folder", () => {
  const callers: [string, () => Caller, () => TestUser][] = [
    ["owner", () => owner, () => owner],
    ["share editor", () => shareEditor, () => shareEditor],
    ["share viewer", () => shareViewer, () => shareViewer],
    ["stranger", () => stranger, () => stranger],
    ["instance admin", () => instanceAdmin, () => instanceAdmin],
    ["anonymous", () => anonymous, () => owner],
  ];
  for (const [name, [call, expected]] of Object.entries(PERSONAL)) {
    test(name, async () => {
      const mismatches: unknown[] = [];
      for (const [i, [label, who, user]] of callers.entries()) {
        const fx = await personalFixture();
        const res = await call(fx, who(), user());
        await res.arrayBuffer();
        if (res.status !== expected[i]) mismatches.push({ caller: label, got: res.status, expected: expected[i] });
      }
      expect(mismatches).toEqual([]);
    });
  }
});

/** Callers: group admin, editor, viewer, a user outside the group, an instance administrator, anonymous. */
const GROUP: Record<string, [Call, [number, number, number, number, number, number]]> = {
  "GET node": [(f, w) => w.request(`/api/nodes/${f.file}`), [200, 200, 200, 404, 404, 404]],
  "GET versions": [(f, w) => w.request(`/api/nodes/${f.file}/versions`), [200, 200, 200, 404, 404, 404]],
  "GET shares": [(f, w) => w.request(`/api/nodes/${f.folder}/shares`), [200, 403, 403, 404, 404, 401]],
  "POST share": [(f, w) => w.request(`/api/nodes/${f.folder}/shares`, put({ principalType: "user", principalId: outsider.user.id, role: "viewer" })), [201, 403, 403, 404, 404, 401]],
  "PATCH rename": [(f, w) => w.request(`/api/nodes/${f.file}`, { method: "PATCH", body: json({ name: "renamed.txt" }) }), [200, 200, 403, 404, 404, 401]],
  "PATCH visibility": [(f, w) => w.request(`/api/nodes/${f.file}`, { method: "PATCH", body: json({ visibility: "internal" }) }), [200, 403, 403, 404, 404, 401]],
  "POST upload": [(f, w) => w.request(`/api/files?parentId=${f.folder}&name=up.txt`, { method: "POST", body: "data" }), [201, 201, 403, 404, 404, 401]],
  "POST upload to the space root": [(f, w) => w.request(`/api/files?spaceId=${f.space}&name=root-${++counter}.txt`, { method: "POST", body: "x" }), [201, 201, 403, 404, 404, 401]],
  "POST folder in the space root": [(f, w) => w.request("/api/folders", put({ spaceId: f.space, parentId: null, name: `RootFolder ${++counter}` })), [201, 201, 403, 404, 404, 401]],
  "POST move (within the group)": [(f, w) => w.request(`/api/nodes/${f.file}/move`, put({ targetParentId: f.other })), [200, 200, 403, 404, 404, 401]],
  "POST move to my own space": [(f, w, u) => w.request(`/api/nodes/${f.file}/move`, put({ targetSpaceId: personal(t, u), targetParentId: null })), [200, 403, 403, 404, 404, 401]],
  "POST copy to my own space": [(f, w, u) => w.request(`/api/nodes/${f.file}/copy`, put({ targetSpaceId: personal(t, u), targetParentId: null, onConflict: "rename" })), [201, 201, 201, 404, 404, 401]],
  "DELETE file (trash)": [(f, w) => w.request(`/api/nodes/${f.file}`, { method: "DELETE" }), [204, 204, 403, 404, 404, 401]],
  "DELETE file (permanent)": [(f, w) => w.request(`/api/nodes/${f.file}?permanent=true`, { method: "DELETE" }), [204, 403, 403, 404, 404, 401]],
  "POST restore version": [(f, w) => w.request(`/api/nodes/${f.file}/versions/${f.v1}/restore`, { method: "POST" }), [200, 200, 403, 404, 404, 401]],
  "DELETE old version": [(f, w) => w.request(`/api/nodes/${f.file}/versions/${f.v1}`, { method: "DELETE" }), [204, 403, 403, 404, 404, 401]],
  "GET trash": [(f, w) => w.request(`/api/trash?spaceId=${f.space}`), [200, 200, 403, 404, 404, 401]],
  "POST restore from trash": [(f, w) => w.request(`/api/trash/${f.trashed}/restore`, { method: "POST" }), [200, 200, 403, 404, 404, 401]],
  "DELETE from trash": [(f, w) => w.request(`/api/trash/${f.trashed}`, { method: "DELETE" }), [204, 403, 403, 404, 404, 401]],
  "POST empty trash": [(f, w) => w.request("/api/trash/empty", put({ spaceId: f.space })), [200, 403, 403, 404, 404, 401]],
  "GET space": [(f, w) => w.request(`/api/spaces/${f.space}`), [200, 200, 200, 404, 404, 401]],
  "GET space children": [(f, w) => w.request(`/api/spaces/${f.space}/children`), [200, 200, 200, 404, 404, 401]],
  "GET archive": [(f, w) => w.request(`/api/nodes/${f.folder}/archive`), [200, 200, 200, 404, 404, 404]],
};

describe("group space", () => {
  const callers: [string, () => Caller, () => TestUser][] = [
    ["group admin", () => groupAdmin, () => groupAdmin],
    ["group editor", () => groupEditor, () => groupEditor],
    ["group viewer", () => groupViewer, () => groupViewer],
    ["outsider", () => outsider, () => outsider],
    ["instance admin", () => instanceAdmin, () => instanceAdmin],
    ["anonymous", () => anonymous, () => groupAdmin],
  ];
  for (const [name, [call, expected]] of Object.entries(GROUP)) {
    test(name, async () => {
      const mismatches: unknown[] = [];
      for (const [i, [label, who, user]] of callers.entries()) {
        const fx = await groupFixture();
        const res = await call(fx, who(), user());
        await res.arrayBuffer();
        if (res.status !== expected[i]) mismatches.push({ caller: label, got: res.status, expected: expected[i] });
      }
      expect(mismatches).toEqual([]);
    });
  }
});

describe("internal and public visibility", () => {
  async function visibilityFixture(visibility: "internal" | "public") {
    const space = personal(t, owner);
    const folder = await mkdir(owner, space, null, `Open ${++counter}`);
    const first = await upload(owner, space, "open.txt", "first", { parentId: folder.id });
    const second = await upload(owner, space, "open.txt", "second", { parentId: folder.id });
    await owner.request(`/api/nodes/${folder.id}`, { method: "PATCH", body: json({ visibility }) });
    return { space, folder: folder.id, file: first.node.id, v1: first.version.id, v2: second.version.id };
  }
  /** Signed-in stranger and anonymous visitor: [internal fixture, public fixture]. */
  type VisibilityFixture = Awaited<ReturnType<typeof visibilityFixture>>;
  const CASES: Record<string, [(f: VisibilityFixture, w: Caller, u: TestUser) => Promise<Response>, [number, number], [number, number]]> = {
    "GET node": [(f, w) => w.request(`/api/nodes/${f.file}`), [200, 200], [404, 200]],
    "GET children": [(f, w) => w.request(`/api/nodes/${f.folder}/children`), [200, 200], [404, 200]],
    "GET content": [(f, w) => w.request(`/api/nodes/${f.file}/content`), [200, 200], [404, 200]],
    "GET text": [(f, w) => w.request(`/api/nodes/${f.file}/text`), [200, 200], [404, 200]],
    "GET archive": [(f, w) => w.request(`/api/nodes/${f.folder}/archive`), [200, 200], [404, 200]],
    "GET old version": [(f, w) => w.request(`/api/nodes/${f.file}/content?versionId=${f.v1}`), [403, 403], [404, 403]],
    "GET versions": [(f, w) => w.request(`/api/nodes/${f.file}/versions`), [403, 403], [404, 403]],
    "GET diff": [(f, w) => w.request(`/api/nodes/${f.file}/diff`), [403, 403], [404, 403]],
    "GET shares": [(f, w) => w.request(`/api/nodes/${f.folder}/shares`), [403, 403], [401, 401]],
    "PATCH rename": [(f, w) => w.request(`/api/nodes/${f.file}`, { method: "PATCH", body: json({ name: "x.txt" }) }), [403, 403], [401, 401]],
    "PUT content": [(f, w) => w.request(`/api/nodes/${f.file}/content`, { method: "PUT", body: "x" }), [403, 403], [401, 401]],
    "POST upload": [(f, w) => w.request(`/api/files?parentId=${f.folder}&name=x.txt`, { method: "POST", body: "x" }), [403, 403], [401, 401]],
    "DELETE": [(f, w) => w.request(`/api/nodes/${f.file}`, { method: "DELETE" }), [403, 403], [401, 401]],
    "POST move": [(f, w) => w.request(`/api/nodes/${f.file}/move`, put({ targetParentId: null, targetSpaceId: f.space })), [403, 403], [401, 401]],
    "POST copy into my space": [(f, w, u) => w.request(`/api/nodes/${f.file}/copy`, put({ targetSpaceId: personal(t, u), targetParentId: null, onConflict: "rename" })), [201, 201], [401, 401]],
    "GET resolve id:": [(f, w) => w.request(`/api/resolve?path=id:${f.file}`), [200, 200], [404, 200]],
  };
  for (const [name, [call, signedIn, anon]] of Object.entries(CASES)) {
    test(name, async () => {
      const mismatches: unknown[] = [];
      for (const [index, visibility] of (["internal", "public"] as const).entries()) {
        for (const [label, who, user, expected] of [
          ["signed-in stranger", stranger, stranger, signedIn[index]!],
          ["anonymous", anonymous, stranger, anon[index]!],
          // An instance administrator is just another signed-in user here.
          ["instance admin", instanceAdmin, instanceAdmin, signedIn[index]!],
        ] as const) {
          const res = await call(await visibilityFixture(visibility), who, user);
          await res.arrayBuffer();
          if (res.status !== expected) mismatches.push({ visibility, caller: label, got: res.status, expected });
        }
      }
      expect(mismatches).toEqual([]);
    });
  }
});
