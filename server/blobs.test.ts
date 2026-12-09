import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { recordBlob } from "./blobs";
import { testApp, type TestApp } from "./test-utils";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(() => t.cleanup());

const stream = (text: string) => new Blob([text]).stream();

test("put stores content by hash, deduplicates and cleans temp files", async () => {
  const a = await t.ctx.blobs.put(stream("hello world"), { maxBytes: 100 });
  t.ctx.blobs.release(a.sha256);
  expect(a).toEqual({ sha256: createHash("sha256").update("hello world").digest("hex"), size: 11 });
  expect(await t.ctx.blobs.file(a.sha256).text()).toBe("hello world");
  const b = await t.ctx.blobs.put(stream("hello world"), { maxBytes: 100 });
  t.ctx.blobs.release(b.sha256);
  expect(b.sha256).toBe(a.sha256);
  expect(await readdir(t.ctx.blobs.tmp)).toEqual([]);
});

test("put enforces maxBytes and expectedSize without leaving files behind", async () => {
  await expect(t.ctx.blobs.put(stream("x".repeat(101)), { maxBytes: 100 })).rejects.toMatchObject({ code: "payload_too_large" });
  await expect(t.ctx.blobs.put(stream("abc"), { maxBytes: 100, expectedSize: 4 })).rejects.toMatchObject({ code: "invalid_request" });
  expect(await readdir(t.ctx.blobs.tmp)).toEqual([]);
});

test("collect removes only unreferenced, unpinned blobs", async () => {
  const blob = await t.ctx.blobs.put(stream("collect me"), { maxBytes: 100 });
  recordBlob(t.ctx.db, blob);
  expect(await t.ctx.blobs.collect(t.ctx.db, blob.sha256)).toBe(false); // still pinned
  t.ctx.blobs.release(blob.sha256);
  expect(await t.ctx.blobs.collect(t.ctx.db, blob.sha256)).toBe(true);
  expect(await t.ctx.blobs.exists(blob.sha256)).toBe(false);
  expect(t.ctx.db.query("SELECT 1 FROM blobs WHERE sha256 = ?").get(blob.sha256)).toBeNull();
});
