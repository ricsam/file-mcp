/** Deciding whether bytes are text and decoding them. Shared by the text endpoint, diffs and content extraction. */

const SNIFF_BYTES = 8192;

/** Strips C0 controls (other than tab, newline, carriage return, form feed) and DEL, which would break FTS markers and displays. */
export function stripControls(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/g, " ");
}

/**
 * Decodes bytes as text: UTF-8 (with or without BOM) or UTF-16 with a BOM. Returns null for binary content (NUL
 * bytes, many control characters or invalid UTF-8). Set `truncated` when `bytes` is a prefix of a larger file so a
 * multi-byte character cut at the end is not counted as damage.
 */
export function decodeText(bytes: Uint8Array, options: { truncated?: boolean } = {}): string | null {
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
    const label = bytes[0] === 0xff ? "utf-16le" : "utf-16be";
    return new TextDecoder(label).decode(bytes.subarray(2));
  }
  const start = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const sample = bytes.subarray(start, Math.min(bytes.length, start + SNIFF_BYTES));
  let controls = 0;
  for (const byte of sample) {
    if (byte === 0) return null;
    if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13 && byte !== 12 && byte !== 27) controls++;
  }
  if (sample.length > 0 && controls / sample.length > 0.02) return null;

  let end = bytes.length;
  if (options.truncated) {
    // Drop an incomplete trailing UTF-8 sequence.
    let back = 0;
    while (back < 3 && end - back - 1 >= start && (bytes[end - back - 1]! & 0xc0) === 0x80) back++;
    const lead = end - back - 1;
    if (lead >= start) {
      const byte = bytes[lead]!;
      const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
      if (need > back + 1) end = lead;
    }
  }
  const text = new TextDecoder("utf-8").decode(bytes.subarray(start, end));
  let bad = 0;
  for (let i = 0; i < text.length && bad <= 8; i++) if (text.charCodeAt(i) === 0xfffd) bad++;
  if (bad > 0 && bad / Math.max(1, text.length) > 0.02) return null;
  return text;
}
