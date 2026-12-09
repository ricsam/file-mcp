import type { MiddlewareHandler } from "hono";
import { ApiError, type AppEnv } from "../http";

/** Requests a user who must change their password may still make (to see the state, change it, or leave). */
const ALLOWED_WHILE_PASSWORD_CHANGE_PENDING = new Set([
  "GET /api/me",
  "POST /api/me/password",
  "POST /api/auth/logout",
  "GET /api/config",
  "GET /api/setup",
  "GET /api/auth/providers",
]);

/**
 * An administrator who set a password for someone knows it, so the account is flagged `mustChangePassword`. The
 * web app sends such users to a "choose a new password" screen; this guard makes the server enforce the same thing
 * for browser sessions, so the flag cannot be sidestepped by calling the API directly. API tokens are not affected
 * (they are separate credentials the user created themselves).
 */
export function passwordChangeGuard(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const current = c.get("actor");
    if (current?.kind === "user" && current.via === "session" && current.user.must_change_password && !ALLOWED_WHILE_PASSWORD_CHANGE_PENDING.has(`${c.req.method} ${c.req.path}`))
      throw new ApiError("forbidden", "You must change your password before continuing", { reason: "password_change_required" });
    return next();
  };
}
