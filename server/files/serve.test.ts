/**
 * Content serving through a real Bun.serve (port 0). `app.request()` bypasses the HTTP server, and Bun's server has
 * range handling of its own for file-backed responses (it ignores If-Range and adds a second Accept-Ranges), so these
 * tests exercise the behaviour clients actually see.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { unzipSync } from "fflate";
import { secureResponse } from "../index";
import { type TestApp, type TestUser, testApp } from "../test-utils";
import { personal, upload } from "./testing";

let t: TestApp;
let alice: TestUser;
let server: ReturnType<typeof Bun.serve>;
let port = 0;

beforeAll(async () => {
  t = await testApp();
  alice = t.user({ name: "Alice" });
  // The same shape as server/index.ts: API responses go through app.fetch and secureResponse.
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, srv) {
      return secureResponse(await t.app.fetch(request, { remoteAddress: srv.requestIP(request)?.address }));
    },
  });
  port = server.port!;
});
afterAll(async () => {
  server.stop(true);
  await t.cleanup();
});

interface Raw {
  status: number;
  /** Every header line as sent, so duplicates stay visible. */
  headers: [string, string][];
  body: Buffer;
  header(name: string): string | null;
  count(name: string): number;
}

/** A bare HTTP/1.1 request over a socket (fetch merges duplicate headers and may adjust requests). */
async function raw(path: string, headers: Record<string, string> = {}, method = "GET"): Promise<Raw> {
  const chunks: Buffer[] = [];
  let finish!: () => void;
  const closed = new Promise<void>((resolve) => (finish = resolve));
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      data(_socket, data) {
        chunks.push(Buffer.from(data));
      },
      close() {
        finish();
      },
      error() {
        finish();
      },
      open() {},
    },
  });
  const all = { Authorization: `Bearer ${alice.token}`, ...headers };
  socket.write(`${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n${Object.entries(all).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);
  await closed;
  const bytes = Buffer.concat(chunks);
  const split = bytes.indexOf("\r\n\r\n");
  const lines = bytes.subarray(0, split).toString("utf8").split("\r\n");
  const parsed = lines.slice(1).map((line) => [line.slice(0, line.indexOf(":")).toLowerCase(), line.slice(line.indexOf(":") + 1).trim()] as [string, string]);
  const chunked = parsed.some(([key, value]) => key === "transfer-encoding" && value.toLowerCase().includes("chunked"));
  return {
    status: Number(lines[0]!.split(" ")[1]),
    headers: parsed,
    body: chunked ? dechunk(bytes.subarray(split + 4)) : bytes.subarray(split + 4),
    header: (name) => parsed.find(([key]) => key === name.toLowerCase())?.[1] ?? null,
    count: (name) => parsed.filter(([key]) => key === name.toLowerCase()).length,
  };
}

/** Decodes a chunked transfer-encoded body. */
function dechunk(data: Buffer): Buffer {
  const parts: Buffer[] = [];
  let at = 0;
  for (;;) {
    const eol = data.indexOf("\r\n", at);
    const size = Number.parseInt(data.subarray(at, eol).toString("ascii"), 16);
    if (!Number.isFinite(size) || size === 0) break;
    parts.push(data.subarray(eol + 2, eol + 2 + size));
    at = eol + 2 + size + 2;
  }
  return Buffer.concat(parts);
}

const TEN = "0123456789";
let tenId: string;
let ten: Awaited<ReturnType<typeof upload>>;
async function setup() {
  if (!ten) {
    ten = await upload(alice, personal(t, alice), "ten.txt", TEN);
    tenId = ten.node.id;
  }
  return `/api/nodes/${tenId}/content`;
}

describe("byte ranges over a real HTTP server", () => {
  test("a plain download carries Accept-Ranges once", async () => {
    const res = await raw(await setup());
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe(TEN);
    expect(res.count("accept-ranges")).toBe(1);
    expect(res.header("accept-ranges")).toBe("bytes");
    expect(res.header("content-length")).toBe("10");
    expect(res.header("content-range")).toBeNull();
  });

  test("a satisfiable range is a 206 with exactly that slice", async () => {
    const path = await setup();
    const res = await raw(path, { Range: "bytes=0-2" });
    expect(res.status).toBe(206);
    expect(res.body.toString()).toBe("012");
    expect(res.header("content-range")).toBe("bytes 0-2/10");
    expect(res.header("content-length")).toBe("3");
    expect(res.count("accept-ranges")).toBe(1);
    expect(res.count("content-range")).toBe(1);
    expect(res.count("content-length")).toBe(1);
    expect((await raw(path, { Range: "bytes=7-" })).body.toString()).toBe("789");
    const suffix = await raw(path, { Range: "bytes=-3" });
    expect([suffix.status, suffix.body.toString(), suffix.header("content-range")]).toEqual([206, "789", "bytes 7-9/10"]);
  });

  test("If-Range with a stale validator sends the whole file, not the range", async () => {
    const path = await setup();
    const res = await raw(path, { Range: "bytes=0-2", "If-Range": '"wrong"' });
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe(TEN);
    expect(res.header("content-range")).toBeNull();
    expect(res.count("accept-ranges")).toBe(1);
    expect(res.count("content-length") + res.count("transfer-encoding")).toBe(1); // sized or chunked, never both
    // With the current validator the range applies.
    const etag = (await raw(path)).header("etag")!;
    const matching = await raw(path, { Range: "bytes=0-2", "If-Range": etag });
    expect([matching.status, matching.body.toString()]).toEqual([206, "012"]);
    expect(matching.count("accept-ranges")).toBe(1);
  });

  test("ranges the server does not honour get the whole file, with one Accept-Ranges", async () => {
    const path = await setup();
    for (const range of ["bytes=0-1,4-5", "bytes=5-2", "items=0-1", "garbage", "bytes=-"]) {
      const res = await raw(path, { Range: range });
      expect([range, res.status, res.body.toString(), res.count("accept-ranges"), res.header("content-range")]).toEqual([range, 200, TEN, 1, null]);
    }
  });

  test("an unsatisfiable range is a 416 that says how long the file is", async () => {
    const res = await raw(await setup(), { Range: "bytes=10-" });
    expect(res.status).toBe(416);
    expect(res.header("content-range")).toBe("bytes */10");
    expect(res.count("accept-ranges")).toBe(1);
    expect(res.body.length).toBe(0);
  });

  test("conditional requests come first, and HEAD has no body", async () => {
    const path = await setup();
    const etag = (await raw(path)).header("etag")!;
    const notModified = await raw(path, { Range: "bytes=0-2", "If-None-Match": etag });
    expect([notModified.status, notModified.body.length]).toEqual([304, 0]);
    const head = await raw(path, { Range: "bytes=0-2", "If-Range": '"wrong"' }, "HEAD");
    expect(head.status).toBe(200);
    expect(head.header("content-length")).toBe("10");
    expect(head.body.length).toBe(0);
  });

  test("an empty file is served whole whatever the range", async () => {
    const empty = await upload(alice, personal(t, alice), "empty.txt", "");
    const res = await raw(`/api/nodes/${empty.node.id}/content`, { Range: "bytes=0-" });
    expect([res.status, res.body.length, res.count("accept-ranges")]).toEqual([200, 0, 1]);
  });

  test("large files are sliced exactly, also through the version route", async () => {
    const big = Uint8Array.from({ length: 3 * 1024 * 1024 + 17 }, (_, i) => (i * 7 + (i >> 8)) % 251);
    const sp = personal(t, alice);
    const first = await upload(alice, sp, "big.bin", big, { contentType: "application/x-big" });
    await upload(alice, sp, "big.bin", new Uint8Array([1, 2, 3]), { contentType: "application/x-big" });
    const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
    for (const path of [`/api/nodes/${first.node.id}/content?versionId=${first.version.id}`, `/api/nodes/${first.node.id}/versions/${first.version.id}/content`]) {
      const middle = await raw(path, { Range: "bytes=1048576-2097151" });
      expect(middle.status).toBe(206);
      expect(middle.header("content-range")).toBe(`bytes 1048576-2097151/${big.length}`);
      expect(middle.body.length).toBe(1048576);
      expect(sha(middle.body)).toBe(sha(big.subarray(1048576, 2097152)));
      const tail = await raw(path, { Range: "bytes=-17" });
      expect(sha(tail.body)).toBe(sha(big.subarray(big.length - 17)));
      const whole = await raw(path, { Range: "bytes=0-5", "If-Range": '"stale"' });
      expect(whole.status).toBe(200);
      expect(whole.body.length).toBe(big.length);
      expect(sha(whole.body)).toBe(sha(big));
      expect(whole.count("accept-ranges")).toBe(1);
      expect(whole.header("content-range")).toBeNull();
      expect(whole.count("content-length") + whole.count("transfer-encoding")).toBe(1); // sized or chunked, never both
    }
  });

  test("a folder archive ignores Range and stays a plain 200", async () => {
    const sp = personal(t, alice);
    const folder = (await alice.json<{ node: { id: string } }>("/api/folders", { method: "POST", body: JSON.stringify({ spaceId: sp, parentId: null, name: "Zipped for ranges" }) })).node;
    await upload(alice, sp, "inside.txt", "inside the zip", { parentId: folder.id });
    const res = await raw(`/api/nodes/${folder.id}/archive`, { Range: "bytes=0-9" });
    expect(res.status).toBe(200);
    expect(res.header("content-type")).toBe("application/zip");
    expect(res.header("content-range")).toBeNull();
    expect(Object.keys(unzipSync(new Uint8Array(res.body))).sort()).toEqual(["Zipped for ranges/", "Zipped for ranges/inside.txt"]);
  });
});
