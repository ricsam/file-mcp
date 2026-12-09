/**
 * Turning markup (HTML, XML, Office and OpenDocument XML) into plain text. All scanning is linear: a malicious
 * document must not be able to make extraction quadratic (regexes with nested quantifiers are avoided on purpose).
 */

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  sect: "§",
  deg: "°",
  middot: "·",
  bull: "•",
  times: "×",
  divide: "÷",
  eacute: "é",
  egrave: "è",
  agrave: "à",
  aacute: "á",
  uuml: "ü",
  ouml: "ö",
  auml: "ä",
  szlig: "ß",
  ccedil: "ç",
  ntilde: "ñ",
  aring: "å",
};

/** Decodes the common named entities and all numeric entities. Unknown entities are left alone. */
export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,8});/g, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return " ";
      return String.fromCodePoint(code);
    }
    return NAMED[body] ?? whole;
  });
}

export interface TagRules {
  /** Tag names that produce a line break; closing tags are written with a leading "/", e.g. "/p". */
  newline?: ReadonlySet<string>;
  tab?: ReadonlySet<string>;
  space?: ReadonlySet<string>;
  /** Elements whose content is dropped (opening tag names, e.g. "script"). */
  skip?: ReadonlySet<string>;
  /** Inserted for every other tag (generic XML, where element boundaries separate words). */
  separator?: string;
}

const TAG_NAME = /^(\/?)([A-Za-z][\w:.-]*)/;

/** Removes tags (and, per rules, element contents), inserting breaks where the rules say, then decodes entities. */
export function markupToText(source: string, rules: TagRules = {}): string {
  const out: string[] = [];
  const lower = rules.skip && rules.skip.size > 0 ? source.toLowerCase() : null;
  const length = source.length;
  let i = 0;
  while (i < length) {
    const open = source.indexOf("<", i);
    if (open < 0) {
      out.push(source.slice(i));
      break;
    }
    if (open > i) out.push(source.slice(i, open));
    if (source.startsWith("<!--", open)) {
      const end = source.indexOf("-->", open + 4);
      i = end < 0 ? length : end + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", open)) {
      const end = source.indexOf("]]>", open + 9);
      out.push(source.slice(open + 9, end < 0 ? length : end));
      i = end < 0 ? length : end + 3;
      continue;
    }
    const close = source.indexOf(">", open + 1);
    if (close < 0) {
      out.push(source.slice(open));
      break;
    }
    const tag = source.slice(open + 1, close);
    const match = TAG_NAME.exec(tag);
    i = close + 1;
    if (!match) continue;
    const name = match[1]! + match[2]!.toLowerCase();
    if (lower && !match[1] && rules.skip!.has(name) && !tag.endsWith("/")) {
      const end = lower.indexOf(`</${name}`, i);
      if (end < 0) break;
      const after = source.indexOf(">", end);
      i = after < 0 ? length : after + 1;
      continue;
    }
    if (rules.newline?.has(name)) out.push("\n");
    else if (rules.tab?.has(name)) out.push("\t");
    else if (rules.space?.has(name)) out.push(" ");
    else if (rules.separator) out.push(rules.separator);
  }
  return decodeEntities(out.join(""));
}

const HTML_BLOCKS = new Set(["br", "p", "/p", "div", "/div", "li", "/li", "tr", "/tr", "/td", "/th", "h1", "/h1", "h2", "/h2", "h3", "/h3", "h4", "/h4", "h5", "/h5", "h6", "/h6", "section", "/section", "article", "/article", "pre", "/pre", "blockquote", "/blockquote", "hr", "title", "/title", "table", "/table", "ul", "/ul", "ol", "/ol"]);
const HTML_RULES: TagRules = { newline: HTML_BLOCKS, skip: new Set(["script", "style", "noscript", "template", "svg"]) };

export const htmlToText = (html: string) => markupToText(html, HTML_RULES);

/** Generic XML: element boundaries separate words. */
export const xmlToText = (xml: string) => markupToText(xml, { separator: " " });

export const WORD_RULES: TagRules = {
  newline: new Set(["/w:p", "w:br", "w:cr"]),
  tab: new Set(["w:tab"]),
  skip: new Set(["w:instrtext", "w:deltext", "w:delinstrtext"]),
};
export const SHEET_RULES: TagRules = { newline: new Set(["/si", "/is", "/row"]), space: new Set(["/c"]) };
export const SLIDE_RULES: TagRules = { newline: new Set(["/a:p", "a:br"]), tab: new Set<string>() };
export const ODF_RULES: TagRules = { newline: new Set(["/text:p", "/text:h", "text:line-break", "/table:table-row"]), tab: new Set(["text:tab"]), space: new Set(["text:s", "/table:table-cell"]) };

/** Collapses runs of blank space: at most one blank line, trimmed lines. */
export function tidy(text: string): string {
  return text
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
