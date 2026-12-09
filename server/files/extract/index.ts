/**
 * Content extraction for search: decides how to read a stored file and returns plain text, or says why it is skipped.
 * `extractFile` is pure (it only reads the blob path it is given); the indexer runs it in a Worker (./runner.ts).
 */
import { looksTextual } from "../mime";
import { decodeText, stripControls } from "../textdetect";
import { htmlToText, tidy, xmlToText } from "./markup";
import { type OfficeKind, extractOffice } from "./office";
import { PasswordProtected, extractPdf } from "./pdf";

export const LIMITS = {
  /** Characters of text kept per file. */
  maxChars: 2_000_000,
  /** Bytes read from plain text files (the rest is not indexed). */
  maxTextBytes: 4 * 1024 * 1024,
  /** PDF and Office files larger than this are skipped (parsing them needs several times their size in memory). */
  maxDocumentBytes: 50 * 1024 * 1024,
  /** Per-file time limit enforced by the runner. */
  timeoutMs: 30_000,
};

export interface ExtractJob {
  path: string;
  mime: string;
  name: string;
  size: number;
}

export type ExtractResult = { status: "indexed"; text: string } | { status: "skipped"; reason: string };

type Kind = "pdf" | OfficeKind | "html" | "xml" | "text" | "legacy" | "unknown" | "unsupported";

const OFFICE_BY_EXT: Record<string, OfficeKind> = { docx: "docx", docm: "docx", dotx: "docx", xlsx: "xlsx", xlsm: "xlsx", pptx: "pptx", ppsx: "pptx", odt: "odf", ods: "odf", odp: "odf", ott: "odf", odg: "odf" };
const LEGACY = new Set(["doc", "xls", "ppt", "rtf", "wpd", "pages", "numbers", "key"]);
const XML_EXT = new Set(["xml", "svg", "rss", "atom", "kml", "gpx", "plist", "xsd", "xsl", "xslt", "wsdl", "opml", "xliff"]);
const BINARY_PREFIXES = ["image/", "audio/", "video/", "font/"];
const BINARY_TYPES = new Set(["application/zip", "application/gzip", "application/x-tar", "application/x-bzip2", "application/x-xz", "application/x-7z-compressed", "application/vnd.rar", "application/wasm", "application/epub+zip"]);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function kindOf(mime: string, name: string): Kind {
  const type = mime.toLowerCase();
  const ext = extensionOf(name);
  if (type === "application/pdf" || ext === "pdf") return "pdf";
  if (OFFICE_BY_EXT[ext]) return OFFICE_BY_EXT[ext]!;
  if (type.includes("wordprocessingml.document")) return "docx";
  if (type.includes("spreadsheetml.sheet")) return "xlsx";
  if (type.includes("presentationml.presentation")) return "pptx";
  if (type.startsWith("application/vnd.oasis.opendocument.")) return "odf";
  if (type === "text/html" || type === "application/xhtml+xml" || ext === "html" || ext === "htm" || ext === "xhtml") return "html";
  if (LEGACY.has(ext) || type === "application/msword" || type === "application/vnd.ms-excel" || type === "application/vnd.ms-powerpoint") return "legacy";
  if (type === "application/xml" || type === "text/xml" || type.endsWith("+xml") || XML_EXT.has(ext)) return "xml";
  if (BINARY_PREFIXES.some((p) => type.startsWith(p)) || BINARY_TYPES.has(type)) return "unsupported";
  if (looksTextual(type, name)) return "text";
  return "unknown";
}

/** Text of a stored file, or why there is none. Throws on corrupt documents (the indexer records that as `failed`). */
export async function extractFile(job: ExtractJob): Promise<ExtractResult> {
  const kind = kindOf(job.mime, job.name);
  if (kind === "unsupported") return { status: "skipped", reason: "not a text-based format" };
  if (kind === "legacy") return { status: "skipped", reason: "legacy binary format is not supported" };

  const file = Bun.file(job.path);
  let text: string;
  if (kind === "pdf" || kind === "docx" || kind === "xlsx" || kind === "pptx" || kind === "odf") {
    if (job.size > LIMITS.maxDocumentBytes) return { status: "skipped", reason: `larger than ${LIMITS.maxDocumentBytes} bytes` };
    const data = new Uint8Array(await file.arrayBuffer());
    try {
      text = kind === "pdf" ? await extractPdf(data, LIMITS.maxChars) : extractOffice(kind, data);
    } catch (error) {
      if (error instanceof PasswordProtected) return { status: "skipped", reason: "password-protected" };
      throw error;
    }
  } else {
    const limit = LIMITS.maxTextBytes;
    const bytes = new Uint8Array(await file.slice(0, Math.min(job.size, limit)).arrayBuffer());
    const decoded = decodeText(bytes, { truncated: job.size > bytes.length });
    if (decoded === null) return { status: "skipped", reason: kind === "unknown" ? "unknown binary format" : "binary content" };
    text = kind === "html" ? tidy(htmlToText(decoded)) : kind === "xml" ? tidy(xmlToText(decoded)) : decoded;
  }
  text = stripControls(text);
  if (text.length > LIMITS.maxChars) text = text.slice(0, LIMITS.maxChars);
  if (text.trim().length === 0) return { status: "skipped", reason: "no text found" };
  return { status: "indexed", text };
}
