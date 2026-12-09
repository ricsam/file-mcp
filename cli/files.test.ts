import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { harness, type Harness } from "./test-harness";
import { indexerOf } from "../server/files/runtime";

const MiB = 1024 * 1024;
let h: Harness;
let alice: ReturnType<Harness["t"]["user"]>;
let bob: ReturnType<Harness["t"]["user"]>;

beforeAll(async () => {
  h = await harness({ MAX_SIMPLE_UPLOAD_BYTES: String(1 * MiB), UPLOAD_CHUNK_BYTES: String(1 * MiB) });
  alice = h.t.user({ name: "Alice", email: "alice@example.com" });
  bob = h.t.user({ name: "Bob", email: "bob@example.com" });
});
afterAll(async () => h.close());

const as = (user: { token: string }) => (argv: string[], stdin?: string) => h.run(argv, { token: user.token, stdin });

describe("files", () => {
  test("root listing and mkdir", async () => {
    const run = as(alice);
    const root = await run(["ls", "--json"]);
    expect(root.code).toBe(0);
    expect(root.json().items.map((i: any) => i.path)).toEqual(["/me", "/groups", "/shared"]);
    expect((await run(["mkdir", "/me/Docs"])).code).toBe(0);
    const again = await run(["mkdir", "/me/Docs"]);
    expect(again.code).toBe(1);
    expect((await run(["mkdir", "-p", "/me/Docs/a/b/c"])).code).toBe(0);
    expect((await run(["mkdir", "-p", "/me/Docs/a/b/c"])).code).toBe(0);
    const tree = await run(["tree", "/me"]);
    expect(tree.stdout).toContain("└── c/");
  });

  test("put/get round trip, small and chunked", async () => {
    const run = as(alice);
    const small = join(h.workDir, "hello.txt");
    await writeFile(small, "hello world\n");
    const big = join(h.workDir, "big.bin");
    const bytes = randomBytes(Math.floor(2.5 * MiB));
    await writeFile(big, bytes);
    const put = await run(["put", small, big, "/me/Docs", "--json"]);
    expect(put.code).toBe(0);
    const uploaded = put.json().uploaded;
    expect(uploaded.map((u: any) => u.path)).toEqual(["/me/Docs/hello.txt", "/me/Docs/big.bin"]);
    expect(uploaded.every((u: any) => u.created)).toBe(true);

    expect((await run(["cat", "/me/Docs/hello.txt"])).stdout).toBe("hello world\n");
    await mkdir(join(h.workDir, "out"));
    const get = await run(["get", "/me/Docs/big.bin", "out", "--json"]);
    expect(get.code).toBe(0);
    const downloaded = await readFile(join(h.workDir, "out", "big.bin"));
    expect(createHash("sha256").update(downloaded).digest("hex")).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect((await run(["get", "/me/Docs/big.bin", "out"])).code).toBe(1); // exists without --force
    expect((await readdir(join(h.workDir, "out"))).filter((n) => n.endsWith(".part"))).toEqual([]);

    const stat = await run(["stat", "/me/Docs/big.bin", "--json"]);
    expect(stat.json().node.size).toBe(bytes.length);
  });

  test("conflicts and versions", async () => {
    const run = as(alice);
    const file = join(h.workDir, "notes.md");
    await writeFile(file, "one\n");
    expect((await run(["put", file, "/me/Docs"])).code).toBe(0);
    await writeFile(file, "two\n");
    const v2 = await run(["put", file, "/me/Docs", "--message", "second", "--json"]);
    expect(v2.json().uploaded[0]).toMatchObject({ created: false, version: 2 });
    expect((await run(["put", file, "/me/Docs", "--on-conflict", "fail"])).code).toBe(1);
    const renamed = await run(["put", file, "/me/Docs", "--on-conflict", "rename", "--json"]);
    expect(renamed.json().uploaded[0].path).toBe("/me/Docs/notes (2).md");
    const skipped = await run(["put", file, "/me/Docs", "--on-conflict", "skip", "--json"]);
    expect(skipped.json()).toMatchObject({ uploaded: [], skipped: [{ path: "/me/Docs/notes.md" }] });

    const versions = await run(["versions", "ls", "/me/Docs/notes.md", "--json"]);
    expect(versions.json().versions.map((v: any) => v.number)).toEqual([2, 1]);
    expect((await run(["cat", "/me/Docs/notes.md", "--version", "1"])).stdout).toBe("one\n");
    const diff = await run(["versions", "diff", "/me/Docs/notes.md"]);
    expect(diff.stdout).toContain("-one");
    expect(diff.stdout).toContain("+two");
    expect((await run(["versions", "restore", "/me/Docs/notes.md", "1"])).code).toBe(0);
    expect((await run(["cat", "/me/Docs/notes.md"])).stdout).toBe("one\n");
    expect((await run(["versions", "get", "/me/Docs/notes.md", "2", "-"])).stdout).toBe("two\n");
    expect((await run(["versions", "get", "/me/Docs/notes.md", "9"])).code).toBe(1);
  });

  test("write from stdin with expected version", async () => {
    const run = as(alice);
    const created = await run(["write", "/me/Docs/w.txt", "--json"], "first");
    expect(created.json().created).toBe(true);
    const versionId = created.json().version.id;
    expect((await run(["write", "/me/Docs/w.txt", "--expected-version", versionId], "second")).code).toBe(0);
    const stale = await run(["write", "/me/Docs/w.txt", "--expected-version", versionId], "third");
    expect(stale.code).toBe(1);
    expect((await run(["cat", "/me/Docs/w.txt"])).stdout).toBe("second");
  });

  test("recursive directories, zip, mv, cp, rm and trash", async () => {
    const run = as(alice);
    const dir = join(h.workDir, "site");
    await mkdir(join(dir, "css"), { recursive: true });
    await writeFile(join(dir, "index.html"), "<h1>hi</h1>");
    await writeFile(join(dir, "css", "a.css"), "body{}");
    expect((await run(["put", dir, "/me/Docs"])).code).toBe(2); // needs -r
    const put = await run(["put", "-r", dir, "/me/Docs", "--json"]);
    expect(put.json().uploaded.map((u: any) => u.path).sort()).toEqual(["/me/Docs/site/css/a.css", "/me/Docs/site/index.html"]);
    const putNew = await run(["put", "-r", dir, "/me/Fresh/site2", "--json"]);
    expect(putNew.code).toBe(0);
    expect(putNew.json().uploaded.map((u: any) => u.path).sort()).toEqual(["/me/Fresh/site2/css/a.css", "/me/Fresh/site2/index.html"]);

    expect((await run(["get", "/me/Docs/site", "dl"])).code).toBe(2);
    expect((await run(["get", "-r", "/me/Docs/site", "dl"])).code).toBe(0);
    expect(await readFile(join(h.workDir, "dl", "css", "a.css"), "utf8")).toBe("body{}");
    expect((await run(["get", "--zip", "/me/Docs/site"])).code).toBe(0);
    const zip = await readFile(join(h.workDir, "site.zip"));
    expect(zip.subarray(0, 2).toString()).toBe("PK");

    expect((await run(["cp", "/me/Docs/site", "/me/site-copy"])).code).toBe(0);
    expect((await run(["mv", "/me/site-copy/index.html", "/me/site-copy/home.html"])).code).toBe(0);
    expect((await run(["ls", "/me/site-copy"])).stdout.split("\n")).toContain("home.html");
    expect((await run(["mv", "/me/site-copy/home.html", "/me/Docs"])).code).toBe(0);
    expect((await run(["stat", "/me/Docs/home.html"])).code).toBe(0);

    const rm = await run(["rm", "/me/site-copy", "--json"]);
    expect(rm.code).toBe(0);
    const trash = await run(["trash", "ls", "--space", "/me", "--json"]);
    const item = trash.json().items.find((i: any) => i.node.name === "site-copy");
    expect(item).toBeTruthy();
    expect((await run(["trash", "restore", item.node.id])).code).toBe(0);
    expect((await run(["stat", "/me/site-copy"])).code).toBe(0);
    expect((await run(["rm", "/me/site-copy"])).code).toBe(0);
    expect((await run(["trash", "rm", item.node.id])).code).toBe(0);
    await run(["rm", "/me/Fresh"]);
    expect((await run(["trash", "empty", "--space", "/me", "--json"])).json().deleted).toBeGreaterThanOrEqual(1);
    expect((await run(["stat", "/me/nope"])).code).toBe(1);
  });

  test("search", async () => {
    const run = as(alice);
    await run(["write", "/me/Docs/roadmap.md"], "The zeppelin project launches in spring.");
    await indexerOf(h.t.ctx).drain();
    const hits: any[] = (await run(["search", "zeppelin", "--json"])).json().hits;
    expect(hits[0].node.vpath).toBe("/me/Docs/roadmap.md");
    const human = await run(["search", "zeppelin", "--in", "/me/Docs", "--type", "file"]);
    expect(human.stdout).toContain("/me/Docs/roadmap.md");
    expect(human.stdout).toContain("[zeppelin]");
    expect((await run(["search", "zeppelin", "--type", "x"])).code).toBe(2);
  });

  test("sharing, visibility and links", async () => {
    const run = as(alice);
    await run(["mkdir", "-p", "/me/Shared Stuff"]);
    await run(["write", "/me/Shared Stuff/plan.txt"], "plan");
    const added = await run(["share", "add", "/me/Shared Stuff", "--user", "bob@example.com", "--role", "viewer", "--json"]);
    expect(added.code).toBe(0);
    expect(added.json().role).toBe("viewer");
    const ls = await run(["share", "ls", "/me/Shared Stuff", "--json"]);
    expect(ls.json().shares).toHaveLength(1);

    const asBob = as(bob);
    const shared = await asBob(["shared", "--json"]);
    const label = shared.json().items[0].label;
    expect((await asBob(["cat", `/shared/${label}/plan.txt`])).stdout).toBe("plan");
    expect((await asBob(["write", `/shared/${label}/plan.txt`], "edit")).code).toBe(1);

    expect((await run(["share", "rm", "/me/Shared Stuff", "--user", "bob@example.com"])).code).toBe(0);
    expect((await asBob(["shared", "--json"])).json().items).toHaveLength(0);

    const vis = await run(["visibility", "/me/Shared Stuff/plan.txt", "public", "--json"]);
    expect(vis.json().node.visibility).toBe("public");
    const link = await run(["link", "/me/Shared Stuff/plan.txt", "--json"]);
    expect(link.json().public).toContain("/p/");
    expect((await run(["visibility", "/me/x", "secret"])).code).toBe(2);
  });

  test("errors: unauthenticated and bad tokens", async () => {
    expect((await h.run(["ls", "/me"])).code).toBe(4);
    expect((await h.run(["ls", "/me"], { token: "fmp_invalid" })).code).toBe(4);
    expect((await as(alice)(["ls", "relative"])).code).toBe(2);
  });
});
