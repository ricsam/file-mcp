/** Worker entry: extracts text for the indexer so that a malformed document can only stall (and be killed with) this thread. */
import { type ExtractJob, type ExtractResult, extractFile } from "./index";

declare const self: Worker;

export interface WorkerRequest extends ExtractJob {
  id: number;
}

export type WorkerResponse = { id: number; ok: true; result: ExtractResult } | { id: number; ok: false; error: string };

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const { id, ...job } = event.data;
  try {
    const result = await extractFile(job);
    self.postMessage({ id, ok: true, result } satisfies WorkerResponse);
  } catch (error) {
    self.postMessage({ id, ok: false, error: error instanceof Error ? error.message : String(error) } satisfies WorkerResponse);
  }
};
