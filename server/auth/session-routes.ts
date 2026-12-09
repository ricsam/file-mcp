import { z } from "zod";
import { PRODUCT_NAME } from "../../shared/brand";
import { normalizeEmail } from "../../shared/names";
import type { AuthProviders, PublicConfig, SetupStatus } from "../../shared/types";
import { ApiError, type App, clientIp, fail } from "../http";
import { getInstanceSettings } from "../settings-core";
import { countUsers, createUser, getUser, getUserByEmail } from "../users-core";
import { recordAudit } from "./audit";
import { ALL_SCOPES, signIn, signOut } from "./core";
import { buildMe } from "./me";
import { oidcProvider } from "./oidc-settings";
import type { AuthRuntime } from "./runtime";
import { emailField, hashPassword, ipKey, nameField, passwordField, readJson, secretsEqual, verifyAgainstDummy, verifyPassword } from "./util";

const setupSchema = z
  .object({
    name: nameField,
    email: emailField,
    password: passwordField,
    claimToken: z.string().max(512).optional(),
  })
  .strict();

// Sign-in input is only checked for shape: anything that is not a matching account answers with the one generic 401.
const loginSchema = z
  .object({
    email: z.string().trim().min(1).max(254).transform(normalizeEmail),
    password: z.string().min(1).max(1024),
  })
  .strict();

const INVALID_LOGIN = "Invalid email or password";

export function registerSessionRoutes(app: App, rt: AuthRuntime) {
  const { ctx } = rt;
  const { db, config } = ctx;

  app.get("/api/config", (c) => {
    const settings = getInstanceSettings(db);
    return c.json({
      productName: PRODUCT_NAME,
      version: config.version,
      allowPublicSharing: settings.allowPublicSharing,
      publicListing: settings.publicListing,
      groupCreation: settings.groupCreation,
      maxUploadBytes: settings.maxUploadBytes,
      uploadChunkBytes: config.uploadChunkBytes,
      maxSimpleUploadBytes: config.maxSimpleUploadBytes,
      oidc: oidcProvider(db),
      needsSetup: countUsers(db) === 0,
    } satisfies PublicConfig);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // First-run setup

  app.get("/api/setup", (c) => {
    const needsSetup = countUsers(db) === 0;
    return c.json({ needsSetup, claimTokenRequired: needsSetup && config.setupToken !== null } satisfies SetupStatus);
  });

  app.post("/api/setup", async (c) => {
    if (countUsers(db) > 0) throw fail.conflict("Setup is already complete");
    const input = await readJson(c, setupSchema);
    if (config.setupToken !== null) {
      const ip = ipKey(c);
      rt.limits.setupClaim.assertAllowed(ip, c);
      if (!input.claimToken || !secretsEqual(input.claimToken, config.setupToken)) {
        rt.limits.setupClaim.record(ip);
        throw fail.forbidden("A valid claim token is required to set up this server");
      }
    }
    const passwordHash = await hashPassword(input.password);
    // Hashing is asynchronous, so another request may have finished setup meanwhile: decide inside the transaction.
    const user = db
      .transaction(() => {
        if (countUsers(db) > 0) throw fail.conflict("Setup is already complete");
        return createUser(db, { email: input.email, name: input.name, role: "admin", status: "active", passwordHash });
      })
      .immediate();
    signIn(c, user.id);
    recordAudit(db, { actorId: user.id, action: "setup.complete", targetType: "user", targetId: user.id, ip: clientIp(c) });
    return c.json(buildMe(db, getUser(db, user.id)!, { method: "session", scopes: [...ALL_SCOPES], tokenId: null }), 201);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Password sign-in

  app.get("/api/auth/providers", (c) => c.json({ local: true, oidc: oidcProvider(db) } satisfies AuthProviders));

  app.post("/api/auth/login", async (c) => {
    const input = await readJson(c, loginSchema);
    if (countUsers(db) === 0) throw new ApiError("setup_required", "No administrator exists yet; open /setup to create the first account");
    const ip = ipKey(c);
    rt.limits.loginIp.assertAllowed(ip, c);
    rt.limits.loginEmail.assertAllowed(input.email, c);

    const user = getUserByEmail(db, input.email);
    // Always verify something, so unknown accounts take as long to answer as known ones.
    const passwordOk = user?.password_hash ? await verifyPassword(input.password, user.password_hash) : await verifyAgainstDummy(input.password);
    if (!user || !passwordOk || user.status !== "active") {
      rt.limits.loginIp.record(ip);
      rt.limits.loginEmail.record(input.email);
      // The attempted address is not logged (people mistype passwords into this field); known accounts are referenced by ID.
      recordAudit(db, {
        actorId: null,
        action: "auth.login_failed",
        targetType: user ? "user" : null,
        targetId: user?.id ?? null,
        details: { method: "password", reason: !user ? "unknown_account" : !passwordOk ? "wrong_password" : "account_" + user.status },
        ip: clientIp(c),
      });
      throw fail.unauthorized(INVALID_LOGIN);
    }
    rt.limits.loginEmail.clear(input.email);
    signIn(c, user.id);
    recordAudit(db, { actorId: user.id, action: "auth.login", targetType: "user", targetId: user.id, details: { method: "password" }, ip: clientIp(c) });
    return c.json(buildMe(db, getUser(db, user.id)!, { method: "session", scopes: [...ALL_SCOPES], tokenId: null }));
  });

  app.post("/api/auth/logout", (c) => {
    signOut(c);
    return c.body(null, 204);
  });
}
