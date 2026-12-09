/**
 * Streaming ZIP archives (fflate). Entries are produced one at a time with backpressure, so memory use does not
 * depend on the archive size. fflate does not write ZIP64: callers must keep archives under 4 GiB and 65,535 entries
 * (see ZIP_LIMITS).
 */
import { Zip, ZipDeflate, ZipPassThrough } from "fflate";

export const ZIP_LIMITS = { entries: 65_000, bytes: 3_900_000_000 };

export interface ZipSource {
  /** Path inside the archive; folders end with "/". */
  name: string;
  mtime: Date;
  /** Content of a file entry (omit for folders). */
  open?: () => AsyncIterable<Uint8Array>;
  /** Deflate the content (text); otherwise it is stored as is. */
  compress?: boolean;
}

/** A ReadableStream of the ZIP file for the given entries. */
export function zipStream(sources: ZipSource[]): ReadableStream<Uint8Array> {
  const queue: Uint8Array[] = [];
  let failure: Error | null = null;
  const zip = new Zip((err, data) => {
    if (err) failure = err;
    else queue.push(data);
  });
  let next = 0;
  let iterator: AsyncIterator<Uint8Array> | null = null;
  let file: ZipDeflate | ZipPassThrough | null = null;
  let ended = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (queue.length === 0 && !ended) {
        if (failure) throw failure;
        if (iterator && file) {
          const step = await iterator.next();
          if (step.done) {
            file.push(new Uint8Array(0), true);
            iterator = null;
            file = null;
          } else file.push(step.value, false);
        } else if (next < sources.length) {
          const source = sources[next++]!;
          const entry = source.open && source.compress ? new ZipDeflate(source.name, { level: 4 }) : new ZipPassThrough(source.name);
          entry.mtime = source.mtime;
          zip.add(entry);
          if (source.open) {
            iterator = source.open()[Symbol.asyncIterator]();
            file = entry;
          } else entry.push(new Uint8Array(0), true);
        } else {
          zip.end();
          ended = true;
        }
      }
      if (failure) throw failure;
      const chunk = queue.shift();
      if (chunk) controller.enqueue(chunk);
      if (ended && queue.length === 0) controller.close();
    },
    async cancel() {
      await iterator?.return?.();
      zip.terminate();
    },
  });
}
