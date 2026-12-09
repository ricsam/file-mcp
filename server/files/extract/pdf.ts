/** Text from PDF files through unpdf (a serverless PDF.js build). Runs inside the extraction worker. */
import { getDocumentProxy } from "unpdf";

export const MAX_PDF_PAGES = 2000;

export class PasswordProtected extends Error {}

/** Extracts the text of up to `maxPages` pages, stopping early once `maxChars` characters are collected. */
export async function extractPdf(data: Uint8Array, maxChars: number, maxPages = MAX_PDF_PAGES): Promise<string> {
  let pdf;
  try {
    pdf = await getDocumentProxy(data);
  } catch (error) {
    if ((error as { name?: string })?.name === "PasswordException") throw new PasswordProtected("password-protected PDF");
    throw error;
  }
  try {
    const pages = Math.min(pdf.numPages, maxPages);
    const out: string[] = [];
    let chars = 0;
    for (let number = 1; number <= pages && chars < maxChars; number++) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      let text = "";
      for (const item of content.items as { str?: string; hasEOL?: boolean }[]) {
        if (typeof item.str !== "string") continue;
        text += item.str;
        if (item.hasEOL) text += "\n";
      }
      page.cleanup();
      out.push(text);
      chars += text.length;
    }
    return out.join("\n\n");
  } finally {
    await pdf.loadingTask.destroy().catch(() => {});
  }
}
