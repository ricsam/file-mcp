import { fail } from "../http";

/** "?,?,?" for an IN list. */
export const marks = (n: number) => new Array(n).fill("?").join(",");

/**
 * Bounds for a subtree query: `path >= lo AND path < hi` selects a node and all its descendants and can use the
 * `nodes_path` index (a `substr(path, 1, n) = prefix` test cannot). Paths end with "/" and "0" is the next ASCII
 * character after "/".
 */
export function subtreeRange(path: string): [string, string] {
  return [path, `${path.slice(0, -1)}0`];
}

/** Splits an array into pieces of at most `size` items (SQLite variable limits). */
export function chunks<T>(items: readonly T[], size = 400): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** Decodes an opaque cursor; an unreadable cursor is a 400. Missing cursors decode to null. */
export function decodeCursor<T = any>(raw: string | undefined | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as T;
  } catch {
    throw fail.invalid("Invalid cursor");
  }
}

export const MiB = 1024 * 1024;

/** An ISO timestamp for a Date or "now". */
export const iso = (date: Date = new Date()) => date.toISOString();

/** Parses a query value as an ISO date (or date-time) and returns it normalized, or throws a 400. */
export function parseDateParam(name: string, raw: string): string {
  const time = Date.parse(raw);
  if (Number.isNaN(time)) throw fail.invalid(`${name} must be an ISO 8601 date or date-time`);
  return new Date(time).toISOString();
}

/** A promise that settles after `ms` and can be cancelled. */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Maps a SQLite unique-constraint error on the node names index to a 409; rethrows anything else. */
export function rethrowNameConflict(error: unknown): never {
  const code = (error as { code?: string } | null)?.code;
  const message = (error as { message?: string } | null)?.message ?? "";
  if (code === "SQLITE_CONSTRAINT_UNIQUE" || /UNIQUE constraint failed/.test(message)) throw fail.conflict("A file or folder with that name already exists here");
  throw error;
}
