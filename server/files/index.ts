import type { ServerModule } from "../module";
import { registerContentRoutes } from "./content";
import { startJobs } from "./gc";
import { migrations } from "./migrations";
import { registerNodeRoutes } from "./nodes";
import { filesRuntime } from "./runtime";
import { registerSearchRoutes } from "./search";
import { registerShareRoutes } from "./shares";
import { registerSpaceRoutes } from "./spaces";
import { registerTrashRoutes } from "./trash";
import { registerUploadRoutes } from "./uploads";
import { registerVersionRoutes } from "./versions";

/**
 * Files module (owner: backend-files): spaces, folders and files, uploads (single and resumable), downloads,
 * versions, trash, shares, visibility, public access, path resolution, search indexing and garbage collection.
 * See internal-docs/api.md for the routes.
 */
export const filesModule: ServerModule = {
  name: "files",
  migrations,
  register(app, ctx) {
    registerSpaceRoutes(app, ctx);
    registerNodeRoutes(app, ctx);
    registerUploadRoutes(app, ctx);
    registerContentRoutes(app, ctx);
    registerVersionRoutes(app, ctx);
    registerTrashRoutes(app, ctx);
    registerShareRoutes(app, ctx);
    registerSearchRoutes(app, ctx);
  },
  start(ctx) {
    const stopIndexer = filesRuntime(ctx).indexer.start();
    const stopJobs = startJobs(ctx);
    return () => {
      stopIndexer();
      stopJobs();
    };
  },
};

export { filesRuntime, indexerOf } from "./runtime";
export { Presenter } from "./serialize";
export { loadNode, readCaller, userCaller, writeCaller } from "./guard";
