/** Text from Office Open XML (docx, xlsx, pptx) and OpenDocument (odt, ods, odp) files: ZIP archives of XML. */
import { strFromU8, unzipSync } from "fflate";
import { ODF_RULES, SHEET_RULES, SLIDE_RULES, WORD_RULES, decodeEntities, markupToText, tidy } from "./markup";

/** Upper bound for the XML parts read from one archive (guards against zip bombs). */
export const MAX_XML_BYTES = 64 * 1024 * 1024;

export type OfficeKind = "docx" | "xlsx" | "pptx" | "odf";

/** Reads the matching entries of a ZIP archive without inflating the others; throws when they would be too large. */
export function readEntries(data: Uint8Array, wanted: (name: string) => boolean): Map<string, string> {
  let total = 0;
  const files = unzipSync(data, {
    filter(file) {
      if (!wanted(file.name)) return false;
      total += file.originalSize;
      if (total > MAX_XML_BYTES) throw new Error("The document's XML is too large to index");
      return true;
    },
  });
  return new Map(Object.entries(files).map(([name, bytes]) => [name, strFromU8(bytes)]));
}

const numeric = (name: string) => Number(/(\d+)\.xml$/.exec(name)?.[1] ?? 0);
const byNumber = (a: string, b: string) => numeric(a) - numeric(b);

/** Contents of every <is>…</is> (inline string) in a worksheet. */
function inlineStrings(xml: string): string {
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const open = xml.indexOf("<is>", at);
    if (open < 0) break;
    const close = xml.indexOf("</is>", open);
    if (close < 0) break;
    out.push(markupToText(xml.slice(open + 4, close), {}));
    at = close + 5;
  }
  return out.join("\n");
}

export function extractOffice(kind: OfficeKind, data: Uint8Array): string {
  const parts: string[] = [];
  if (kind === "docx") {
    const entries = readEntries(data, (n) => /^word\/(document|footnotes|endnotes|comments|header\d*|footer\d*)\.xml$/.test(n));
    const names = [...entries.keys()].sort((a, b) => (a === "word/document.xml" ? -1 : b === "word/document.xml" ? 1 : a < b ? -1 : 1));
    for (const name of names) parts.push(markupToText(entries.get(name)!, WORD_RULES));
  } else if (kind === "xlsx") {
    const entries = readEntries(data, (n) => n === "xl/workbook.xml" || n === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
    const workbook = entries.get("xl/workbook.xml");
    if (workbook) for (const m of workbook.matchAll(/<sheet\b[^>]*?\bname="([^"]*)"/g)) parts.push(decodeEntities(m[1]!));
    const shared = entries.get("xl/sharedStrings.xml");
    if (shared) parts.push(markupToText(shared, SHEET_RULES));
    for (const name of [...entries.keys()].filter((n) => n.startsWith("xl/worksheets/")).sort(byNumber)) parts.push(inlineStrings(entries.get(name)!));
  } else if (kind === "pptx") {
    const entries = readEntries(data, (n) => /^ppt\/(slides\/slide|notesSlides\/notesSlide)\d+\.xml$/.test(n));
    const slides = [...entries.keys()].filter((n) => n.startsWith("ppt/slides/")).sort(byNumber);
    const notes = [...entries.keys()].filter((n) => n.startsWith("ppt/notesSlides/")).sort(byNumber);
    for (const name of [...slides, ...notes]) parts.push(markupToText(entries.get(name)!, SLIDE_RULES));
  } else {
    const entries = readEntries(data, (n) => n === "content.xml" || n === "meta.xml");
    const content = entries.get("content.xml");
    if (content) parts.push(markupToText(content, ODF_RULES));
    const meta = entries.get("meta.xml");
    if (meta) for (const tag of ["dc:title", "dc:subject", "meta:keyword"]) for (const m of meta.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, "g"))) parts.push(decodeEntities(m[1]!));
  }
  return tidy(parts.join("\n"));
}
