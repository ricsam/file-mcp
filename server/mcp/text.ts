/** Helpers for returning file content through MCP: text windows on byte offsets, binary detection, image types. */

export const DEFAULT_READ_BYTES = 256 * 1024;
export const MAX_READ_BYTES = 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_WRITE_BYTES = 10 * 1024 * 1024;

/** Image types MCP clients can show to a model. */
export const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const TEXT_APPLICATION = /^application\/(?:json|ld\+json|x-ndjson|xml|xhtml\+xml|javascript|x-javascript|ecmascript|typescript|x-typescript|yaml|x-yaml|toml|sql|graphql|x-sh|x-shellscript|x-csh|x-httpd-php|x-tex|x-latex|rtf|x-www-form-urlencoded|x-subrip|csv|manifest\+json|schema\+json)$/;

export function mimeEssence(mime: string | null | undefined): string {
  return (mime ?? "").split(";")[0]!.trim().toLowerCase();
}

/** MIME types that are text by definition (the content may still turn out not to be valid UTF-8). */
export function isTextMime(mime: string | null | undefined): boolean {
  const type = mimeEssence(mime);
  return type.startsWith("text/") || TEXT_APPLICATION.test(type) || type.endsWith("+json") || type.endsWith("+xml") || type.endsWith("+yaml") || type === "image/svg+xml";
}

/** MIME types that are binary by definition: no point fetching bytes to look for text. */
export function isBinaryMime(mime: string | null | undefined): boolean {
  const type = mimeEssence(mime);
  if (isTextMime(type)) return false;
  return /^(?:image|audio|video|font)\//.test(type) || /^application\/(?:pdf|zip|gzip|x-gzip|x-tar|x-bzip2|x-xz|x-7z-compressed|vnd\..+|msword|wasm|epub\+zip|java-archive|x-msdownload|x-sqlite3|x-shockwave-flash)$/.test(type);
}

const isContinuation = (byte: number) => (byte & 0xc0) === 0x80;

/**
 * The part of a byte window that is whole UTF-8 characters: leading continuation bytes are skipped unless the window starts
 * the file, and an incomplete character at the end is dropped unless the window ends the file.
 */
export function trimUtf8Window(bytes: Uint8Array, atStart: boolean, atEnd: boolean): { start: number; end: number } {
  let start = 0;
  if (!atStart) while (start < bytes.length && start < 3 && isContinuation(bytes[start]!)) start++;
  let end = bytes.length;
  if (!atEnd && end > start) {
    let i = end - 1;
    let back = 0;
    while (i > start && back < 3 && isContinuation(bytes[i]!)) {
      i--;
      back++;
    }
    const lead = bytes[i]!;
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (need > 1 && end - i < need) end = i;
  }
  return { start, end };
}

export interface DecodedWindow {
  text: string;
  /** Bytes skipped at the start of the window (a character cut in two by the offset). */
  start: number;
  /** Bytes of the window that were used: the next window continues at offset + end. */
  end: number;
  /** True when the bytes were not valid UTF-8 and invalid sequences were replaced. */
  lossy: boolean;
}

/**
 * Decodes a window of a file as UTF-8 text, or returns null when it is binary (NUL bytes, or invalid UTF-8 in a file that is
 * not declared as text). Declared text with invalid UTF-8 (a Latin-1 file) is decoded with replacement characters.
 */
export function decodeWindow(bytes: Uint8Array, options: { atStart: boolean; atEnd: boolean; declaredText: boolean }): DecodedWindow | null {
  const { start, end } = trimUtf8Window(bytes, options.atStart, options.atEnd);
  const slice = bytes.subarray(start, end);
  if (slice.includes(0)) return null;
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(slice), start, end, lossy: false };
  } catch {
    if (!options.declaredText) return null;
    return { text: new TextDecoder("utf-8").decode(slice), start, end, lossy: true };
  }
}

/** Reads at most `max` bytes of a response body and cancels the rest. */
export async function readBody(response: Response, max: number): Promise<{ bytes: Uint8Array; complete: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(0), complete: true };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let complete = true;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      chunks.push(value);
      if (size > max) {
        complete = false;
        await reader.cancel();
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: all.subarray(0, Math.min(size, max)), complete };
}

/** Decodes standard or URL-safe base64 (whitespace ignored); null when it is not valid base64. */
export function decodeBase64(input: string): Uint8Array<ArrayBuffer> | null {
  const compact = input.replace(/\s+/g, "");
  if (compact.length % 4 === 1 || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(compact)) return null;
  try {
    return new Uint8Array(Buffer.from(compact.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
  } catch {
    return null;
  }
}
