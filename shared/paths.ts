/**
 * Virtual paths address files for the CLI, MCP tools and GET /api/resolve. They are a convenience over IDs:
 *
 *   /                          the caller's top level (lists /me, /groups and /shared)
 *   /me/Docs/report.pdf        the caller's personal space
 *   /groups                    the groups the caller belongs to
 *   /groups/<slug>/specs/a.md  a group's space
 *   /shared                    items shared with the caller
 *   /shared/<label>/sub/x.txt  inside an item shared with the caller; <label> comes from GET /api/shared
 *   id:<uuid>                  any node by ID, e.g. a search result or a public item
 *   id:<uuid>/sub/x.txt        a path relative to a folder with that ID
 *
 * Names are matched case-insensitively (after NFC), like the server's uniqueness rule. Segments are separated
 * by "/", so names containing "/" cannot exist. "." segments are ignored and ".." is rejected.
 */
export type VirtualPath =
  | { kind: "root" }
  | { kind: "groups" }
  | { kind: "shared"; label: null; segments: [] }
  | { kind: "shared"; label: string; segments: string[] }
  | { kind: "me"; segments: string[] }
  | { kind: "group"; slug: string; segments: string[] }
  | { kind: "id"; id: string; segments: string[] };

export class PathError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function split(rest: string): string[] {
  const segments: string[] = [];
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") throw new PathError("'..' is not supported in paths");
    segments.push(part.normalize("NFC"));
  }
  return segments;
}

export function parseVirtualPath(raw: string): VirtualPath {
  const input = raw.trim();
  if (input.startsWith("id:")) {
    const [id, ...rest] = input.slice(3).split("/");
    if (!id || !UUID.test(id)) throw new PathError("Expected id:<uuid>");
    return { kind: "id", id: id.toLowerCase(), segments: split(rest.join("/")) };
  }
  if (input === "~" || input.startsWith("~/")) return { kind: "me", segments: split(input.slice(1)) };
  if (!input.startsWith("/")) throw new PathError("Paths start with /, ~ or id: (for example /me/Docs, /groups/design/specs or id:<uuid>)");
  const [head, ...rest] = split(input);
  if (head === undefined) return { kind: "root" };
  if (head === "me") return { kind: "me", segments: rest };
  if (head === "groups") {
    const [slug, ...inner] = rest;
    return slug === undefined ? { kind: "groups" } : { kind: "group", slug: slug.toLowerCase(), segments: inner };
  }
  if (head === "shared") {
    const [label, ...inner] = rest;
    return label === undefined ? { kind: "shared", label: null, segments: [] } : { kind: "shared", label, segments: inner };
  }
  throw new PathError(`Unknown top-level path /${head}; use /me, /groups/<slug>, /shared/<label> or id:<uuid>`);
}

/** Joins a base virtual path and child names. */
export function joinVirtualPath(base: string, ...names: string[]): string {
  const trimmed = base.endsWith("/") ? base.slice(0, -1) : base;
  return [trimmed, ...names].join("/");
}

export function formatVirtualPath(path: VirtualPath): string {
  switch (path.kind) {
    case "root":
      return "/";
    case "groups":
      return "/groups";
    case "shared":
      return path.label === null ? "/shared" : ["/shared", path.label, ...path.segments].join("/");
    case "me":
      return ["/me", ...path.segments].join("/");
    case "group":
      return ["/groups", path.slug, ...path.segments].join("/");
    case "id":
      return [`id:${path.id}`, ...path.segments].join("/");
  }
}

/** The parent path and last segment of a path that names a node, e.g. "/me/a/b.txt" -> ["/me/a", "b.txt"]. */
export function splitParent(raw: string): [string, string] {
  const path = parseVirtualPath(raw);
  if (!("segments" in path) || path.segments.length === 0) throw new PathError("Path does not name a file or folder inside a space");
  const segments = path.segments as string[];
  const name = segments[segments.length - 1]!;
  return [formatVirtualPath({ ...path, segments: segments.slice(0, -1) } as VirtualPath), name];
}
