/**
 * Runs extraction jobs one at a time in a Worker with a time limit. A job that exceeds it (or crashes the worker)
 * terminates the worker; the next job starts a fresh one. The worker is also recycled periodically to bound memory.
 */
import { type ExtractJob, type ExtractResult, LIMITS } from "./index";
import type { WorkerResponse } from "./worker";

export class ExtractionTimeout extends Error {}

const RECYCLE_AFTER_JOBS = 200;

export class ExtractionRunner {
  private worker: Worker | null = null;
  private jobs = 0;
  private nextId = 1;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly options: { workerUrl?: string; timeoutMs?: number } = {},
  ) {}

  private spawn(): Worker {
    const worker = new Worker(this.options.workerUrl ?? new URL("./worker.ts", import.meta.url).href);
    // An idle worker must not keep the process alive.
    (worker as unknown as { unref?: () => void }).unref?.();
    this.worker = worker;
    this.jobs = 0;
    return worker;
  }

  private discard() {
    this.worker?.terminate();
    this.worker = null;
  }

  /** Extracts one file; concurrent calls are serialized. */
  run(job: ExtractJob): Promise<ExtractResult> {
    const result = this.queue.then(() => this.execute(job));
    this.queue = result.catch(() => {});
    return result;
  }

  private execute(job: ExtractJob): Promise<ExtractResult> {
    const worker = this.worker ?? this.spawn();
    const id = this.nextId++;
    const timeoutMs = this.options.timeoutMs ?? LIMITS.timeoutMs;
    return new Promise<ExtractResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        this.discard();
        reject(new ExtractionTimeout(`Extraction timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      const onMessage = (event: MessageEvent<WorkerResponse>) => {
        if (event.data.id !== id) return;
        cleanup();
        if (++this.jobs >= RECYCLE_AFTER_JOBS) this.discard();
        if (event.data.ok) resolve(event.data.result);
        else reject(new Error(event.data.error));
      };
      const onError = (event: ErrorEvent | Event) => {
        cleanup();
        this.discard();
        reject(new Error((event as ErrorEvent).message || "The extraction worker crashed"));
      };
      const cleanup = () => {
        clearTimeout(timer);
        worker.removeEventListener("message", onMessage as EventListener);
        worker.removeEventListener("error", onError);
        worker.removeEventListener("messageerror", onError);
      };
      worker.addEventListener("message", onMessage as EventListener);
      worker.addEventListener("error", onError);
      worker.addEventListener("messageerror", onError);
      worker.postMessage({ id, ...job });
    });
  }

  /** Stops the worker (any running job is abandoned). */
  close() {
    this.discard();
  }
}
