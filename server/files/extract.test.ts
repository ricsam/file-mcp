import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync, strToU8 } from "fflate";
import { type ExtractJob, LIMITS, extractFile, kindOf } from "./extract";
import { htmlToText, markupToText, xmlToText } from "./extract/markup";
import { ExtractionRunner, ExtractionTimeout } from "./extract/runner";
import { MIME, makeDocx, makeOdt, makePdf, makePptx, makeXlsx } from "./fixtures";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "file-mcp-extract-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

let counter = 0;
async function job(name: string, content: string | Uint8Array, mime = "application/octet-stream"): Promise<ExtractJob> {
  const path = join(dir, `${++counter}-${name}`);
  const bytes = typeof content === "string" ? strToU8(content) : content;
  await writeFile(path, bytes);
  return { path, mime, name, size: bytes.length };
}
const run = async (name: string, content: string | Uint8Array, mime?: string) => extractFile(await job(name, content, mime));

describe("plain text and markup", () => {
  test("text, code, markdown, JSON and CSV are indexed as they are", async () => {
    expect(await run("notes.txt", "Hello wörld\nsecond line", "text/plain")).toEqual({ status: "indexed", text: "Hello wörld\nsecond line" });
    expect((await run("main.py", "def quarterly(): pass", "text/x-python")).status).toBe("indexed");
    expect(await run("data.json", `{"revenue": 42}`, "application/json")).toEqual({ status: "indexed", text: `{"revenue": 42}` });
    expect((await run("table.csv", "a,b\n1,2", "text/csv")).status).toBe("indexed");
    expect((await run("README.md", "# Title\n\nbody", "application/octet-stream")).status).toBe("indexed"); // by extension
    expect((await run("Makefile", "all:\n\techo hi", "application/octet-stream")).status).toBe("indexed");
  });

  test("unknown types are sniffed: readable text is indexed, binary is skipped", async () => {
    expect(await run("custom.xyz", "just some words", "application/octet-stream")).toEqual({ status: "indexed", text: "just some words" });
    expect(await run("blob.xyz", new Uint8Array([0, 1, 2, 3, 255, 254, 0, 0]), "application/octet-stream")).toEqual({ status: "skipped", reason: "unknown binary format" });
    expect(await run("fake.txt", new Uint8Array([0, 1, 2, 3, 255, 0]), "text/plain")).toEqual({ status: "skipped", reason: "binary content" });
  });

  test("images, audio, archives and legacy Office files are skipped with a reason", async () => {
    expect((await run("pic.png", new Uint8Array([137, 80]), "image/png")).status).toBe("skipped");
    expect((await run("song.mp3", new Uint8Array(4), "audio/mpeg")).status).toBe("skipped");
    expect((await run("a.zip", new Uint8Array(4), "application/zip")).status).toBe("skipped");
    expect(await run("old.doc", new Uint8Array(4), "application/msword")).toEqual({ status: "skipped", reason: "legacy binary format is not supported" });
    expect(await run("empty.txt", "   \n ", "text/plain")).toEqual({ status: "skipped", reason: "no text found" });
  });

  test("HTML is reduced to its visible text", async () => {
    const html = `<!doctype html><html><head><title>Q3 Report</title><style>body{color:red}</style><script>var secret = "ignored";</script></head>
      <body><h1>Heading</h1><p>First &amp; <b>bold</b> paragraph&nbsp;here.</p><!-- a comment --><ul><li>one</li><li>two</li></ul></body></html>`;
    const result = await run("page.html", html, "text/html");
    expect(result.status).toBe("indexed");
    const text = (result as { text: string }).text;
    expect(text).toContain("Q3 Report");
    expect(text).toContain("Heading");
    expect(text).toContain("First & bold paragraph here.");
    expect(text).toMatch(/one\s+two/);
    expect(text).not.toContain("secret");
    expect(text).not.toContain("color:red");
    expect(text).not.toContain("comment");
    expect(htmlToText("a<br>b<script>x</script>c")).toBe("a\nbc");
    expect(htmlToText("&#65;&#x42;&euro;&bogus;")).toBe("AB€&bogus;");
  });

  test("XML (including SVG) yields its text nodes", async () => {
    const result = await run("drawing.svg", `<svg xmlns="http://www.w3.org/2000/svg"><title>Logo</title><text>Company</text><desc>&lt;ok&gt;</desc></svg>`, "image/svg+xml");
    expect(result).toEqual({ status: "indexed", text: "Logo Company <ok>" });
    expect(xmlToText("<a><b>x</b><c>y</c></a>").replace(/\s+/g, " ").trim()).toBe("x y");
  });

  test("scanning is linear: hostile markup cannot stall extraction", () => {
    const start = performance.now();
    expect(markupToText("<".repeat(300_000)).length).toBe(300_000);
    expect(htmlToText("<script>".repeat(50_000)).length).toBe(0);
    expect(htmlToText(`${"<p ".repeat(100_000)}text`).length).toBeGreaterThan(0);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  test("large text is cut at the limits", async () => {
    const big = "word ".repeat(LIMITS.maxTextBytes / 5 + 1000); // a little over 4 MiB
    const result = (await run("big.txt", big, "text/plain")) as { status: string; text: string };
    expect(result.status).toBe("indexed");
    expect(result.text.length).toBeLessThanOrEqual(LIMITS.maxChars);
    expect(result.text.length).toBeGreaterThan(1_000_000);
  });

  test("kindOf classifies by type and extension", () => {
    expect(kindOf("application/pdf", "x")).toBe("pdf");
    expect(kindOf("application/octet-stream", "slides.PPTX")).toBe("pptx");
    expect(kindOf(MIME.docx, "x")).toBe("docx");
    expect(kindOf("application/vnd.oasis.opendocument.spreadsheet", "x")).toBe("odf");
    expect(kindOf("text/html", "x")).toBe("html");
    expect(kindOf("application/octet-stream", "thing.bin")).toBe("unknown");
    expect(kindOf("video/mp4", "x.mp4")).toBe("unsupported");
  });
});

describe("documents", () => {
  test("PDF text is extracted page by page", async () => {
    const result = (await run("report.pdf", makePdf("Quarterly revenue report", "Second page budget"), MIME.pdf)) as { status: string; text: string };
    expect(result.status).toBe("indexed");
    expect(result.text).toContain("Quarterly revenue report");
    expect(result.text).toContain("Second page budget");
  });

  test("corrupt PDFs fail instead of hanging or returning garbage", async () => {
    await expect(run("broken.pdf", "%PDF-1.4 this is not a pdf", MIME.pdf)).rejects.toThrow();
  });

  test("DOCX, XLSX, PPTX and ODT text is extracted", async () => {
    const docx = (await run("letter.docx", makeDocx("Dear customer", "your &lt;invoice&gt; &amp; receipt"), MIME.docx)) as { text: string };
    expect(docx.text).toBe("Dear customer\nyour <invoice> & receipt");
    const xlsx = (await run("budget.xlsx", makeXlsx("Forecast", "Marketing spend", "Travel &amp; lodging"), MIME.xlsx)) as { text: string };
    expect(xlsx.text).toContain("Forecast");
    expect(xlsx.text).toContain("Marketing spend");
    expect(xlsx.text).toContain("Travel & lodging");
    expect(xlsx.text).not.toContain("12345"); // numbers are not text
    const pptx = (await run("deck.pptx", makePptx("Roadmap 2026", "Hiring plan"), MIME.pptx)) as { text: string };
    expect(pptx.text).toMatch(/^Roadmap 2026\s+Hiring plan$/);
    const odt = (await run("memo.odt", makeOdt("Memo about budgets", "Second paragraph"), MIME.odt)) as { text: string };
    expect(odt.text).toContain("Memo about budgets\nSecond paragraph");
    expect(odt.text).toContain("Quarterly figures"); // the title from meta.xml
  });

  test("tracked deletions and field codes in DOCX are not indexed", async () => {
    const xml = `<w:document><w:body><w:p><w:r><w:t>kept</w:t></w:r><w:r><w:instrText> PAGEREF _Toc1 </w:instrText></w:r><w:del><w:r><w:delText>deleted words</w:delText></w:r></w:del></w:p></w:body></w:document>`;
    const docx = zipSync({ "word/document.xml": strToU8(xml) });
    expect(await run("tracked.docx", docx, MIME.docx)).toEqual({ status: "indexed", text: "kept" });
  });

  test("corrupt or hostile Office files fail cleanly", async () => {
    await expect(run("bad.docx", "not a zip", MIME.docx)).rejects.toThrow();
    const bomb = zipSync({ "word/document.xml": new Uint8Array(70 * 1024 * 1024) }, { level: 9 });
    await expect(run("bomb.docx", bomb, MIME.docx)).rejects.toThrow(/too large/);
    expect(await run("noxml.docx", zipSync({ "readme.txt": strToU8("x") }), MIME.docx)).toEqual({ status: "skipped", reason: "no text found" });
  });
});

describe("extraction worker", () => {
  test("extracts in a worker thread and is reusable", async () => {
    const runner = new ExtractionRunner();
    try {
      const first = await runner.run(await job("w.txt", "worker text", "text/plain"));
      expect(first).toEqual({ status: "indexed", text: "worker text" });
      const pdf = await runner.run(await job("w.pdf", makePdf("From the worker"), MIME.pdf));
      expect((pdf as { text: string }).text).toContain("From the worker");
      // Failures come back as rejections and do not poison the worker.
      await expect(runner.run(await job("bad.pdf", "%PDF-1.4 nope", MIME.pdf))).rejects.toThrow();
      expect((await runner.run(await job("again.txt", "still works", "text/plain"))).status).toBe("indexed");
    } finally {
      runner.close();
    }
  });

  test("a job that never finishes is killed and the next one runs on a fresh worker", async () => {
    const hang = new ExtractionRunner({ workerUrl: new URL("./extract/hang-worker.ts", import.meta.url).href, timeoutMs: 300 });
    const started = performance.now();
    await expect(hang.run(await job("x.txt", "x", "text/plain"))).rejects.toBeInstanceOf(ExtractionTimeout);
    expect(performance.now() - started).toBeLessThan(2000);
    // A second job gets a fresh (equally stuck) worker and also times out rather than hanging forever.
    await expect(hang.run(await job("y.txt", "y", "text/plain"))).rejects.toBeInstanceOf(ExtractionTimeout);
    hang.close();
  });

  test("a crashing worker rejects the job", async () => {
    const crash = new ExtractionRunner({ workerUrl: new URL("./extract/crash-worker.ts", import.meta.url).href, timeoutMs: 2000 });
    await expect(crash.run(await job("z.txt", "z", "text/plain"))).rejects.toThrow();
    crash.close();
  });
});
