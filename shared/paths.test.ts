import { expect, test } from "bun:test";
import { formatVirtualPath, parseVirtualPath, splitParent } from "./paths";

test("parses the virtual path forms", () => {
  expect(parseVirtualPath("/")).toEqual({ kind: "root" });
  expect(parseVirtualPath("/me")).toEqual({ kind: "me", segments: [] });
  expect(parseVirtualPath("~/Docs//a.txt")).toEqual({ kind: "me", segments: ["Docs", "a.txt"] });
  expect(parseVirtualPath("/groups")).toEqual({ kind: "groups" });
  expect(parseVirtualPath("/groups/Design/specs/")).toEqual({ kind: "group", slug: "design", segments: ["specs"] });
  expect(parseVirtualPath("/shared")).toEqual({ kind: "shared", label: null, segments: [] });
  expect(parseVirtualPath("/shared/Plan/x")).toEqual({ kind: "shared", label: "Plan", segments: ["x"] });
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  expect(parseVirtualPath(`id:${id}/a/./b`)).toEqual({ kind: "id", id, segments: ["a", "b"] });
});

test("rejects unknown roots, .. and bad ids", () => {
  expect(() => parseVirtualPath("Docs/a")).toThrow();
  expect(() => parseVirtualPath("/elsewhere")).toThrow();
  expect(() => parseVirtualPath("/me/../x")).toThrow();
  expect(() => parseVirtualPath("id:nope")).toThrow();
});

test("formats and splits", () => {
  expect(formatVirtualPath(parseVirtualPath("/groups/design/a b/c"))).toBe("/groups/design/a b/c");
  expect(splitParent("/me/a/b.txt")).toEqual(["/me/a", "b.txt"]);
  expect(splitParent("/me/b.txt")).toEqual(["/me", "b.txt"]);
  expect(() => splitParent("/me")).toThrow();
});
