import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { strFromU8, unzipSync } from "fflate";
import type { FileNode } from "../../shared/types";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { contentDisposition, parseRange } from "./content";
import { ZIP_LIMITS } from "./zip";
import { errorOf, mkdir, personal, sendJson, upload } from "./testing";

let t: TestApp;
let alice: TestUser, bob: TestUser;

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice" });
  bob = t.user({ name: "Bob" });
});
afterAll(() => t.cleanup());

const space = () => personal(t, alice);

describe("serving content", () => {
  test("safe types are served inline with the hardening headers", async () => {
    const file = (await upload(alice, space(), "notes.txt", "plain notes", { contentType: "text/plain" })).node;
    const res = await alice.request(`/api/nodes/${file.id}/content`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("plain notes");
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toBe(`inline; filename="notes.txt"; filename*=UTF-8''notes.txt`);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
    expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Content-Length")).toBe("11");
    expect(res.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(res.headers.get("ETag")).toMatch(/^"[0-9a-f]{64}"$/);
  });

  test("images, audio, video and PDF are inline; PDFs are not sandboxed", async () => {
    const png = (await upload(alice, space(), "pic.png", new Uint8Array([137, 80, 78, 71]), { contentType: "image/png" })).node;
    const pdf = (await upload(alice, space(), "doc.pdf", "%PDF-1.4", { contentType: "application/pdf" })).node;
    const mp4 = (await upload(alice, space(), "clip.mp4", new Uint8Array(10), { contentType: "video/mp4" })).node;
    const mp3 = (await upload(alice, space(), "song.mp3", new Uint8Array(10), { contentType: "audio/mpeg" })).node;
    for (const [node, type] of [[png, "image/png"], [pdf, "application/pdf"], [mp4, "video/mp4"], [mp3, "audio/mpeg"]] as const) {
      const res = await alice.request(`/api/nodes/${node.id}/content`);
      expect(res.headers.get("Content-Type")).toBe(type);
      expect(res.headers.get("Content-Disposition")).toStartWith("inline;");
      await res.arrayBuffer();
    }
    const pdfRes = await alice.request(`/api/nodes/${pdf.id}/content`);
    expect(pdfRes.headers.get("Content-Security-Policy")).not.toContain("sandbox");
    expect(pdfRes.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(pdfRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    await pdfRes.arrayBuffer();
    // attachment on request
    const forced = await alice.request(`/api/nodes/${png.id}/content?disposition=attachment`);
    expect(forced.headers.get("Content-Disposition")).toStartWith("attachment;");
    expect(forced.headers.get("Content-Security-Policy")).toContain("sandbox");
    await forced.arrayBuffer();
  });

  test("HTML, SVG, XML and scripts never render: attachment by default, plain-text source on request", async () => {
    const cases: [string, string, string][] = [
      ["page.html", "text/html", "<script>alert(1)</script>"],
      ["image.svg", "image/svg+xml", `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`],
      ["feed.xml", "application/xml", "<a/>"],
      ["app.js", "text/javascript", "alert(1)"],
      ["style.css", "text/css", "body{}"],
      ["x.xhtml", "application/xhtml+xml", "<html/>"],
    ];
    for (const [name, type, body] of cases) {
      const node = (await upload(alice, space(), name, body, { contentType: type })).node;
      const byDefault = await alice.request(`/api/nodes/${node.id}/content`);
      expect([name, byDefault.headers.get("Content-Disposition")?.split(";")[0], byDefault.headers.get("Content-Type")]).toEqual([name, "attachment", "application/octet-stream"]);
      expect(byDefault.headers.get("Content-Security-Policy")).toContain("sandbox");
      expect(byDefault.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(await byDefault.text()).toBe(body);
      const preview = await alice.request(`/api/nodes/${node.id}/content?disposition=inline`);
      expect([name, preview.headers.get("Content-Type")]).toEqual([name, "text/plain; charset=utf-8"]);
      expect(preview.headers.get("Content-Security-Policy")).toContain("sandbox");
      await preview.arrayBuffer();
      const download = await alice.request(`/api/nodes/${node.id}/content?disposition=attachment`);
      expect([name, download.headers.get("Content-Type")]).toEqual([name, "application/octet-stream"]);
      await download.arrayBuffer();
    }
    // Unknown binary types are downloads, and inline cannot override that.
    const bin = (await upload(alice, space(), "data.bin", new Uint8Array([0, 1, 2]), { contentType: "application/x-weird" })).node;
    const res = await alice.request(`/api/nodes/${bin.id}/content?disposition=inline`);
    expect(res.headers.get("Content-Disposition")).toStartWith("attachment;");
    expect(res.headers.get("Content-Type")).toBe("application/x-weird");
    await res.arrayBuffer();
  });

  test("file names are encoded for Content-Disposition", () => {
    expect(contentDisposition("attachment", "Résumé 2024.pdf")).toBe(`attachment; filename="R_sum_ 2024.pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9%202024.pdf`);
    expect(contentDisposition("inline", `we"ird\\name;100%.txt`)).toBe(`inline; filename="we_ird_name_100_.txt"; filename*=UTF-8''we%22ird%5Cname%3B100%25.txt`);
    expect(contentDisposition("inline", "it's (a) *file*.txt")).toContain("filename*=UTF-8''it%27s%20%28a%29%20%2Afile%2A.txt");
    expect(contentDisposition("attachment", "日本語.txt")).toBe(`attachment; filename="___.txt"; filename*=UTF-8''%E6%97%A5%E6%9C%AC%E8%AA%9E.txt`);
  });

  test("ETag and If-None-Match", async () => {
    const file = (await upload(alice, space(), "etag.txt", "etag me")).node;
    const first = await alice.request(`/api/nodes/${file.id}/content`);
    const etag = first.headers.get("ETag")!;
    await first.arrayBuffer();
    for (const header of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const res = await alice.request(`/api/nodes/${file.id}/content`, { headers: { "If-None-Match": header } });
      expect([header, res.status]).toEqual([header, 304]);
      expect(await res.text()).toBe("");
      expect(res.headers.get("ETag")).toBe(etag);
    }
    expect((await alice.request(`/api/nodes/${file.id}/content`, { headers: { "If-None-Match": `"nope"` } })).status).toBe(200);
    // A conditional request still goes through access control.
    expect((await errorOf(await bob.request(`/api/nodes/${file.id}/content`, { headers: { "If-None-Match": etag } }))).status).toBe(404);
    // New content, new ETag.
    await upload(alice, space(), "etag.txt", "changed");
    expect((await alice.request(`/api/nodes/${file.id}/content`, { headers: { "If-None-Match": etag } })).status).toBe(200);
  });

  test("byte ranges", async () => {
    const file = (await upload(alice, space(), "range.txt", "0123456789")).node;
    const get = (range: string, extra: Record<string, string> = {}) => alice.request(`/api/nodes/${file.id}/content`, { headers: { Range: range, ...extra } });
    const part = await get("bytes=2-5");
    expect(part.status).toBe(206);
    expect(await part.text()).toBe("2345");
    expect(part.headers.get("Content-Range")).toBe("bytes 2-5/10");
    expect(part.headers.get("Content-Length")).toBe("4");
    expect(part.headers.get("ETag")).toMatch(/^"/);
    expect(await (await get("bytes=7-")).text()).toBe("789");
    expect(await (await get("bytes=-3")).text()).toBe("789");
    expect(await (await get("bytes=8-100")).text()).toBe("89");
    expect(await (await get("bytes=-100")).text()).toBe("0123456789");
    const unsatisfiable = await get("bytes=10-");
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get("Content-Range")).toBe("bytes */10");
    expect((await get("bytes=-0")).status).toBe(416);
    // Not understood or not supported: the whole file.
    for (const range of ["bytes=0-1,4-5", "items=0-1", "bytes=5-2", "garbage"]) {
      const res = await get(range);
      expect([range, res.status]).toEqual([range, 200]);
      expect(await res.text()).toBe("0123456789");
    }
    // If-Range with a stale validator ignores the range.
    const etag = (await alice.request(`/api/nodes/${file.id}/content`)).headers.get("ETag")!;
    expect(await (await get("bytes=0-1", { "If-Range": etag })).text()).toBe("01");
    const stale = await get("bytes=0-1", { "If-Range": `"stale"` });
    expect(stale.status).toBe(200);
    await stale.arrayBuffer();
    // HEAD returns headers only.
    const head = await alice.request(`/api/nodes/${file.id}/content`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Length")).toBe("10");
    expect(await head.text()).toBe("");
  });

  test("parseRange", () => {
    expect(parseRange("bytes=0-0", 5)).toEqual({ start: 0, end: 0 });
    expect(parseRange("bytes=1-", 5)).toEqual({ start: 1, end: 4 });
    expect(parseRange("bytes=-2", 5)).toEqual({ start: 3, end: 4 });
    expect(parseRange("bytes=5-", 5)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-1", 0)).toBeNull();
    expect(parseRange(undefined, 5)).toBeNull();
    expect(parseRange("bytes=-", 5)).toBeNull();
  });

  test("old versions need read access, the current version needs view", async () => {
    const owner = t.user({ name: "Version Owner" });
    const sp = personal(t, owner);
    const folder = await mkdir(owner, sp, null, "V");
    const v1 = await upload(owner, sp, "v.txt", "first", { parentId: folder.id });
    const v2 = await upload(owner, sp, "v.txt", "second", { parentId: folder.id });
    const content = (user: TestUser, versionId?: string) => user.request(`/api/nodes/${v1.node.id}/content${versionId ? `?versionId=${versionId}` : ""}`);
    expect(await (await content(owner, v1.version.id)).text()).toBe("first");
    expect(await (await content(owner)).text()).toBe("second");
    expect((await errorOf(await content(owner, crypto.randomUUID()))).status).toBe(404);
    expect((await errorOf(await content(owner, "not-an-id"))).status).toBe(404);

    // A viewer share can read history; internal visibility only grants the current version.
    await sendJson(owner, `/api/nodes/${folder.id}`, "PATCH", { visibility: "internal" });
    expect(await (await content(bob)).text()).toBe("second");
    expect(await errorOf(await content(bob, v1.version.id))).toMatchObject({ status: 403 });
    expect((await content(bob, v2.version.id)).status).toBe(200); // the current one, by ID
    t.ctx.db.query("INSERT INTO shares (id, node_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, 'viewer', ?, ?)").run(crypto.randomUUID(), folder.id, bob.user.id, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    expect(await (await content(bob, v1.version.id)).text()).toBe("first");
    // The version of another file is not found through this node.
    const other = await upload(owner, sp, "other.txt", "other");
    expect((await errorOf(await owner.request(`/api/nodes/${v1.node.id}/content?versionId=${other.version.id}`))).status).toBe(404);
  });

  test("anonymous visitors can read public content only", async () => {
    const folder = await mkdir(alice, space(), null, "PublicDocs");
    const file = (await upload(alice, space(), "pub.txt", "for everyone", { parentId: folder.id })).node;
    expect((await errorOf(await t.request(`/api/nodes/${file.id}/content`))).status).toBe(404);
    await sendJson(alice, `/api/nodes/${folder.id}`, "PATCH", { visibility: "public" });
    const res = await t.request(`/api/nodes/${file.id}/content`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("for everyone");
    // ...but not its history.
    const old = await t.request(`/api/nodes/${file.id}/versions`);
    expect((await errorOf(old)).status).toBe(403);
    // A tampered token is never treated as anonymous.
    expect((await t.request(`/api/nodes/${file.id}/content`, { headers: { Authorization: "Bearer fmp_invalid" } })).status).toBe(401);
  });

  test("folders have no content", async () => {
    const folder = await mkdir(alice, space(), null, "NoContent");
    expect((await errorOf(await alice.request(`/api/nodes/${folder.id}/content`))).code).toBe("invalid_request");
  });
});

describe("text endpoint", () => {
  const text = (user: TestUser, node: FileNode, query = "") => user.request(`/api/nodes/${node.id}/text${query}`);

  test("returns text with metadata and truncates on a character boundary", async () => {
    const file = (await upload(alice, space(), "t.md", "héllo wörld, ünïcode ✓", { contentType: "text/markdown" })).node;
    const body = (await (await text(alice, file)).json()) as { text: string; truncated: boolean; mimeType: string; size: number };
    expect(body).toEqual({ text: "héllo wörld, ünïcode ✓", truncated: false, mimeType: "text/markdown", size: new TextEncoder().encode("héllo wörld, ünïcode ✓").length });
    const cut = (await (await text(alice, file, "?maxBytes=2")).json()) as { text: string; truncated: boolean };
    expect(cut).toMatchObject({ text: "h", truncated: true });
    expect(((await (await text(alice, file, "?maxBytes=3")).json()) as { text: string }).text).toBe("hé");
    expect((await errorOf(await text(alice, file, "?maxBytes=0"))).status).toBe(400);
    expect((await errorOf(await text(alice, file, `?maxBytes=${1024 * 1024 + 1}`))).status).toBe(400);
  });

  test("binary content is refused; BOMs and UTF-16 are understood", async () => {
    const binary = (await upload(alice, space(), "b.bin", new Uint8Array([1, 2, 0, 3, 4]), { contentType: "application/octet-stream" })).node;
    expect(await errorOf(await text(alice, binary))).toMatchObject({ status: 400, code: "invalid_request" });
    const bom = (await upload(alice, space(), "bom.txt", new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]))).node;
    expect(((await (await text(alice, bom)).json()) as { text: string }).text).toBe("hi");
    const utf16 = (await upload(alice, space(), "u16.txt", new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]))).node;
    expect(((await (await text(alice, utf16)).json()) as { text: string }).text).toBe("hi");
    const latin1 = (await upload(alice, space(), "l1.txt", new Uint8Array(Array.from({ length: 50 }, () => 0xe9)))).node;
    expect((await text(alice, latin1)).status).toBe(400);
  });

  test("respects versions and access", async () => {
    const v1 = await upload(alice, space(), "tv.txt", "old text");
    await upload(alice, space(), "tv.txt", "new text");
    expect(((await (await text(alice, v1.node, `?versionId=${v1.version.id}`)).json()) as { text: string }).text).toBe("old text");
    expect(((await (await text(alice, v1.node)).json()) as { text: string }).text).toBe("new text");
    expect((await errorOf(await text(bob, v1.node))).status).toBe(404);
  });
});

describe("folder archives", () => {
  test("streams a zip of the current files with folders", async () => {
    const root = await mkdir(alice, space(), null, "Project");
    const docs = await mkdir(alice, space(), root.id, "Docs");
    await mkdir(alice, space(), root.id, "Empty");
    await upload(alice, space(), "readme.txt", "read me", { parentId: root.id });
    await upload(alice, space(), "a.txt", "old", { parentId: docs.id });
    await upload(alice, space(), "a.txt", "current", { parentId: docs.id });
    const trashed = (await upload(alice, space(), "gone.txt", "gone", { parentId: docs.id })).node;
    await alice.request(`/api/nodes/${trashed.id}`, { method: "DELETE" });
    const image = new Uint8Array(Array.from({ length: 5000 }, (_, i) => (i * 7) % 256));
    await upload(alice, space(), "pic.png", image, { parentId: root.id, contentType: "image/png" });

    const res = await alice.request(`/api/nodes/${root.id}/archive`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="Project.zip"; filename*=UTF-8''Project.zip`);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(files).sort()).toEqual(["Project/", "Project/Docs/", "Project/Docs/a.txt", "Project/Empty/", "Project/pic.png", "Project/readme.txt"]);
    expect(strFromU8(files["Project/Docs/a.txt"]!)).toBe("current");
    expect(strFromU8(files["Project/readme.txt"]!)).toBe("read me");
    expect(Array.from(files["Project/pic.png"]!)).toEqual(Array.from(image));
  });

  test("archives that would not fit a ZIP file are refused up front", async () => {
    const folder = await mkdir(alice, space(), null, "Too Many");
    for (const name of ["a", "b", "c"]) await upload(alice, space(), `${name}.txt`, name, { parentId: folder.id });
    const before = { ...ZIP_LIMITS };
    ZIP_LIMITS.entries = 3; // the folder itself plus three files
    try {
      expect(await errorOf(await alice.request(`/api/nodes/${folder.id}/archive`))).toMatchObject({ status: 413, code: "payload_too_large" });
      ZIP_LIMITS.entries = 4;
      expect((await alice.request(`/api/nodes/${folder.id}/archive`)).status).toBe(200);
      ZIP_LIMITS.bytes = 2;
      expect((await errorOf(await alice.request(`/api/nodes/${folder.id}/archive`))).status).toBe(413);
    } finally {
      Object.assign(ZIP_LIMITS, before);
    }
  });

  test("access: only folders, only those the caller can view", async () => {
    const folder = await mkdir(alice, space(), null, "Archive Access");
    const file = (await upload(alice, space(), "f.txt", "x", { parentId: folder.id })).node;
    expect((await errorOf(await alice.request(`/api/nodes/${file.id}/archive`))).code).toBe("invalid_request");
    expect((await errorOf(await bob.request(`/api/nodes/${folder.id}/archive`))).status).toBe(404);
    expect((await errorOf(await t.request(`/api/nodes/${folder.id}/archive`))).status).toBe(404);
    await sendJson(alice, `/api/nodes/${folder.id}`, "PATCH", { visibility: "public" });
    const anonymous = await t.request(`/api/nodes/${folder.id}/archive`);
    expect(anonymous.status).toBe(200);
    expect(Object.keys(unzipSync(new Uint8Array(await anonymous.arrayBuffer()))).sort()).toEqual(["Archive Access/", "Archive Access/f.txt"]);
  });
});
