/** Validation shared by the server, web UI, CLI and MCP tools. */

export const MAX_NAME_LENGTH = 255;

/** Why a file or folder name is invalid, or null when it is valid. Names are compared case-insensitively after NFC. */
export function nameProblem(raw: string): string | null {
  if (typeof raw !== "string") return "Name must be a string";
  const name = raw.normalize("NFC");
  if (name.length === 0) return "Name cannot be empty";
  if (name.length > MAX_NAME_LENGTH) return `Name cannot be longer than ${MAX_NAME_LENGTH} characters`;
  if (name !== name.trim()) return "Name cannot start or end with whitespace";
  if (name === "." || name === "..") return "Name cannot be . or ..";
  if (name.includes("/") || name.includes("\\")) return "Name cannot contain / or \\";
  // C0/C1 controls and the Unicode line/paragraph separators.
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) return "Name cannot contain control characters";
  return null;
}

export function isValidName(raw: string): boolean {
  return nameProblem(raw) === null;
}

/** The key names are unique by within a folder: NFC, lowercased. */
export function nameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/** Group slugs: lowercase letters, digits and single dashes, 2–50 characters. "me", "groups", "shared" and "id" are reserved. */
export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){1,49}$/;
export const RESERVED_SLUGS = new Set(["me", "groups", "shared", "id", "public", "admin", "api", "new", "settings"]);

export function slugProblem(slug: string): string | null {
  if (!SLUG_PATTERN.test(slug)) return "Use 2–50 lowercase letters, digits and single dashes, starting and ending with a letter or digit";
  if (RESERVED_SLUGS.has(slug)) return `"${slug}" is reserved`;
  return null;
}

/** A slug derived from a display name, e.g. "Design Team!" -> "design-team". May still need a numeric suffix for uniqueness. */
export function slugify(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/g, "");
  if (base.length >= 2 && !RESERVED_SLUGS.has(base)) return base;
  return base.length >= 2 ? `${base}-group` : "group";
}

/** User handles: lowercase letters, digits, dots, dashes and underscores, 2–39 characters, starting with a letter or digit. */
export const HANDLE_PATTERN = /^[a-z0-9][a-z0-9._-]{1,38}$/;

export function handleProblem(handle: string): string | null {
  return HANDLE_PATTERN.test(handle) ? null : "Use 2–39 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit";
}

/** A handle derived from an email address or name. May still need a numeric suffix for uniqueness. */
export function handleFrom(value: string): string {
  const local = value.includes("@") ? value.split("@")[0]! : value;
  const base = local
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 39);
  return base.length >= 2 ? base : `user-${base || "x"}`.slice(0, 39);
}

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Split "report.final.pdf" into ["report.final", ".pdf"]; names without an extension return [name, ""]. */
export function splitExtension(name: string): [string, string] {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return [name, ""];
  return [name.slice(0, dot), name.slice(dot)];
}

/** The n-th alternative name for a conflict: "a.txt" -> "a (2).txt". */
export function numberedName(name: string, n: number): string {
  const [stem, ext] = splitExtension(name);
  return `${stem} (${n})${ext}`;
}
