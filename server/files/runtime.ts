/** Per-process state of the files module, keyed by the app context (so tests can run several apps). */
import type { AppContext } from "../http";
import { Indexer } from "./indexer";

export interface FilesRuntime {
  indexer: Indexer;
  /** Upload sessions with a chunk being written (one writer per session). */
  busyUploads: Set<string>;
}

const runtimes = new WeakMap<AppContext, FilesRuntime>();

export function filesRuntime(ctx: AppContext): FilesRuntime {
  let runtime = runtimes.get(ctx);
  if (!runtime) {
    runtime = { indexer: new Indexer(ctx), busyUploads: new Set() };
    runtimes.set(ctx, runtime);
  }
  return runtime;
}

/** The indexer of a context; tests call `await indexerOf(ctx).drain()` to wait for search content. */
export const indexerOf = (ctx: AppContext) => filesRuntime(ctx).indexer;
