/**
 * MIME types: guessing from file names, normalizing client-declared types and deciding how content may be served
 * (internal-docs/architecture.md#serving-user-content).
 */

const BY_EXTENSION: Record<string, string> = {
  // text and markup
  txt: "text/plain",
  text: "text/plain",
  log: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  rst: "text/x-rst",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  html: "text/html",
  htm: "text/html",
  xhtml: "application/xhtml+xml",
  css: "text/css",
  xml: "application/xml",
  svg: "image/svg+xml",
  json: "application/json",
  jsonl: "application/x-ndjson",
  ndjson: "application/x-ndjson",
  yaml: "application/yaml",
  yml: "application/yaml",
  toml: "application/toml",
  ini: "text/plain",
  conf: "text/plain",
  cfg: "text/plain",
  env: "text/plain",
  sql: "application/sql",
  tex: "application/x-tex",
  rtf: "application/rtf",
  // source code
  js: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  jsx: "text/javascript",
  ts: "text/typescript",
  tsx: "text/typescript",
  py: "text/x-python",
  rb: "text/x-ruby",
  go: "text/x-go",
  rs: "text/x-rust",
  java: "text/x-java",
  kt: "text/x-kotlin",
  swift: "text/x-swift",
  c: "text/x-c",
  h: "text/x-c",
  cpp: "text/x-c++",
  cc: "text/x-c++",
  hpp: "text/x-c++",
  cs: "text/x-csharp",
  php: "text/x-php",
  sh: "text/x-shellscript",
  bash: "text/x-shellscript",
  zsh: "text/x-shellscript",
  ps1: "text/plain",
  bat: "text/plain",
  lua: "text/x-lua",
  pl: "text/x-perl",
  r: "text/x-r",
  scala: "text/x-scala",
  dart: "text/x-dart",
  vue: "text/plain",
  svelte: "text/plain",
  graphql: "text/plain",
  proto: "text/plain",
  // documents
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  epub: "application/epub+zip",
  // images
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  tif: "image/tiff",
  tiff: "image/tiff",
  heic: "image/heic",
  // audio and video
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  aac: "audio/aac",
  opus: "audio/opus",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  ogv: "video/ogg",
  // archives and binaries
  zip: "application/zip",
  gz: "application/gzip",
  tgz: "application/gzip",
  tar: "application/x-tar",
  bz2: "application/x-bzip2",
  xz: "application/x-xz",
  "7z": "application/x-7z-compressed",
  rar: "application/vnd.rar",
  wasm: "application/wasm",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
};

/** Names without an extension that are plain text. */
const TEXT_NAMES = new Set(["makefile", "dockerfile", "license", "licence", "readme", "changelog", "authors", "contributors", "notice", "copying", "gemfile", "rakefile", "procfile", "codeowners", ".gitignore", ".gitattributes", ".dockerignore", ".editorconfig", ".env", ".npmrc", ".prettierrc", ".eslintrc"]);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 || dot === name.length - 1 ? "" : name.slice(dot + 1).toLowerCase();
}

/** The MIME type for a file name, or null when the extension is unknown. */
export function guessMime(name: string): string | null {
  const ext = extensionOf(name);
  if (ext && BY_EXTENSION[ext]) return BY_EXTENSION[ext]!;
  if (TEXT_NAMES.has(name.toLowerCase())) return "text/plain";
  return null;
}

const MIME_SHAPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;

/** "Text/Plain; charset=UTF-8" -> "text/plain"; null for missing or malformed values. */
export function normalizeMime(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const essence = raw.split(";")[0]!.trim().toLowerCase();
  return MIME_SHAPE.test(essence) ? essence : null;
}

const GENERIC = new Set(["application/octet-stream", "binary/octet-stream", "application/x-unknown", "application/unknown"]);

/**
 * The MIME type to store: the declared type unless it is missing or generic, then the type implied by the file name,
 * then `fallback` (e.g. the previous version's type), then application/octet-stream.
 */
export function resolveMime(declared: string | null | undefined, name: string, fallback?: string | null): string {
  const normalized = normalizeMime(declared);
  if (normalized && !GENERIC.has(normalized)) return normalized;
  return guessMime(name) ?? fallback ?? normalized ?? "application/octet-stream";
}

/** Stored types whose content can execute or restyle the page when rendered by a browser. */
const ACTIVE = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/xml",
  "application/xml",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "text/ecmascript",
  "application/ecmascript",
  "text/css",
  "application/x-shockwave-flash",
  "application/wasm",
  "text/x-component",
  "application/hta",
  "text/vbscript",
]);

const TEXT_APPLICATION = new Set([
  "application/json",
  "application/x-ndjson",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/sql",
  "application/x-tex",
  "application/x-sh",
  "application/x-shellscript",
  "application/x-httpd-php",
  "application/graphql",
  "application/ld+json",
  "application/x-csh",
  "application/typescript",
]);

export type ContentClass = "image" | "audio" | "video" | "pdf" | "text" | "active" | "other";

/**
 * How a stored type may be rendered:
 *  - image (except SVG), audio, video, pdf: safe to display inline with their own type;
 *  - text: plain-text-like content, shown inline as text/plain;
 *  - active: HTML, SVG, XML, scripts, styles: attachment, or text/plain source preview on request;
 *  - other: attachment only.
 */
export function classify(mime: string): ContentClass {
  const type = mime.toLowerCase();
  if (ACTIVE.has(type) || type.endsWith("+xml")) return "active";
  if (type === "application/pdf") return "pdf";
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("audio/")) return "audio";
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("text/") || TEXT_APPLICATION.has(type) || type.endsWith("+json")) return "text";
  return "other";
}

/** Whether a stored type is expected to hold readable text (for extraction and the text endpoint). */
export function looksTextual(mime: string, name: string): boolean {
  const type = mime.toLowerCase();
  if (type.startsWith("text/") || TEXT_APPLICATION.has(type) || type.endsWith("+json") || type.endsWith("+xml") || type === "application/xml" || type === "application/javascript") return true;
  const guessed = guessMime(name);
  return guessed !== null && guessed !== type && (guessed.startsWith("text/") || TEXT_APPLICATION.has(guessed) || guessed === "application/xml");
}

export interface ServingPlan {
  /** Value of Content-Type. */
  contentType: string;
  disposition: "inline" | "attachment";
  /** PDF viewers cannot run inside a sandboxed document. */
  sandbox: boolean;
}

/**
 * Decides how to serve stored content. `requested` is the caller's disposition preference (the default is inline for
 * safe types and attachment for everything else). Active content is never rendered: it is a download, or a plain-text
 * source preview when inline is requested explicitly.
 */
export function servingPlan(mime: string, requested: "inline" | "attachment" | undefined): ServingPlan {
  const kind = classify(mime);
  const stored = normalizeMime(mime) ?? "application/octet-stream";
  if (requested === "attachment") {
    return { contentType: kind === "active" ? "application/octet-stream" : stored, disposition: "attachment", sandbox: true };
  }
  switch (kind) {
    case "image":
    case "audio":
    case "video":
      return { contentType: stored, disposition: "inline", sandbox: true };
    case "pdf":
      return { contentType: stored, disposition: "inline", sandbox: false };
    case "text":
      return { contentType: "text/plain; charset=utf-8", disposition: "inline", sandbox: true };
    case "active":
      return requested === "inline"
        ? { contentType: "text/plain; charset=utf-8", disposition: "inline", sandbox: true }
        : { contentType: "application/octet-stream", disposition: "attachment", sandbox: true };
    default:
      return { contentType: stored, disposition: "attachment", sandbox: true };
  }
}
