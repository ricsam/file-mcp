import type { ServerModule } from "../module";
import { registerAdminRoutes } from "./admin";
import { registerDeviceRoutes } from "./device";
import { registerGroupRoutes } from "./groups";
import { passwordChangeGuard } from "./guards";
import { startPurgeJob } from "./jobs";
import { registerMeRoutes } from "./me";
import { registerOidcRoutes } from "./oidc-routes";
import { createRuntime } from "./runtime";
import { registerSessionRoutes } from "./session-routes";
import { registerTokenRoutes } from "./tokens";

/**
 * Auth module (owner: backend-auth): setup/claim of the first admin, local and OIDC sign-in, sessions, /api/me,
 * personal API tokens, the CLI device flow, user administration, groups and memberships, instance settings and
 * the audit log. See internal-docs/api.md for the routes. Shared primitives live in ./core.ts.
 *
 * Files: session-routes (config, setup, login), me (+ password, directory), tokens, device, oidc-* (settings,
 * client, accounts, routes), admin (users, settings, audit), groups, guards, jobs.
 */
export const authModule: ServerModule = {
  name: "auth",
  register(app, ctx) {
    const rt = createRuntime(ctx);
    app.use("*", passwordChangeGuard());
    registerSessionRoutes(app, rt);
    registerMeRoutes(app, rt);
    registerTokenRoutes(app, rt);
    registerDeviceRoutes(app, rt);
    registerOidcRoutes(app, rt);
    registerAdminRoutes(app, rt);
    registerGroupRoutes(app, rt);
  },
  start: (ctx) => startPurgeJob(ctx.db),
};
