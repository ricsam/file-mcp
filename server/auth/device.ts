import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { DeviceCodeResponse, DeviceRequestInfo, DeviceTokenResponse, ErrorCode, TokenScope } from "../../shared/types";
import { type DB } from "../db";
import { ApiError, type App, fail } from "../http";
import { getUser, toUser } from "../users-core";
import { audit, recordAudit } from "./audit";
import { createApiToken, randomToken, sha256Hex } from "./core";
import type { AuthRuntime } from "./runtime";
import { toApiToken } from "./tokens";
import { ipKey, nameField, normalizeScopes, readJson, requireSession, scopeField } from "./util";

const DEVICE_CODE_TTL_MS = 10 * 60 * 1000;
/** Seconds a client should wait between polls (RFC 8628 `interval`). */
const POLL_INTERVAL_SECONDS = 5;
/** Polls closer together than this (a second of slack for timer jitter) get `slow_down`. */
const MIN_POLL_GAP_MS = (POLL_INTERVAL_SECONDS - 1) * 1000;
const CLI_TOKEN_DAYS = 90;
const DAY = 24 * 60 * 60 * 1000;
/** Pending requests the server holds at once; this endpoint is anonymous. */
const MAX_PENDING = 10_000;
/** Eight characters shown as XXXX-XXXX, without the look-alikes 0, O, 1 and I. */
const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

interface DeviceRow {
  id: string;
  device_code_hash: string;
  user_code: string;
  name: string;
  scopes: string;
  status: "pending" | "approved" | "denied" | "consumed";
  user_id: string | null;
  created_at: string;
  expires_at: string;
  last_polled_at: string | null;
}

function newUserCode(): string {
  let code = "";
  for (const byte of randomBytes(8)) code += USER_CODE_ALPHABET[byte & 31];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** "abcd efgh" / "ABCDEFGH" / "abcd-efgh" -> "ABCD-EFGH"; null when it cannot be a user code. */
export function normalizeUserCode(input: string): string | null {
  const compact = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!/^[A-HJ-NP-Z2-9]{8}$/.test(compact)) return null;
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

const codeSchema = z.object({ name: nameField, scopes: z.array(scopeField).min(1).max(3).optional() }).strict();
const tokenSchema = z.object({ deviceCode: z.string().regex(/^[A-Za-z0-9_-]{20,128}$/, "Invalid device code") }).strict();
const decisionSchema = z.object({ approve: z.boolean() }).strict();

const POLL_ERRORS: Record<"authorization_pending" | "slow_down" | "access_denied" | "expired_token", string> = {
  authorization_pending: "The user has not approved this request yet",
  slow_down: `Polling too fast: wait at least ${POLL_INTERVAL_SECONDS} seconds between requests and add ${POLL_INTERVAL_SECONDS} seconds to your interval`,
  access_denied: "The request was denied",
  expired_token: "The device code is invalid, expired or already used",
};

/** What approving gives: the requested scopes the approving user may hold (`admin` needs an administrator). */
function grantableScopes(requested: TokenScope[], role: "admin" | "user"): TokenScope[] {
  return normalizeScopes(requested.filter((scope) => scope !== "admin" || role === "admin"));
}

function toRequestInfo(row: DeviceRow, viewerRole: "admin" | "user"): DeviceRequestInfo {
  const requested = JSON.parse(row.scopes) as TokenScope[];
  const expired = row.status !== "consumed" && row.expires_at <= new Date().toISOString();
  return {
    userCode: row.user_code,
    name: row.name,
    // For a request still waiting, show what approving would grant this viewer.
    scopes: row.status === "pending" ? grantableScopes(requested, viewerRole) : requested,
    expiresAt: row.expires_at,
    status: expired ? "expired" : row.status,
  };
}

export function registerDeviceRoutes(app: App, rt: AuthRuntime) {
  const { ctx } = rt;
  const { db, config } = ctx;
  const verificationUri = new URL("/device", config.baseUrl).href;

  // The CLI starts here, without credentials.
  app.post("/api/auth/device/code", async (c) => {
    rt.limits.deviceCode.consume(ipKey(c), c);
    const input = await readJson(c, codeSchema);
    const scopes = normalizeScopes(input.scopes ?? ["read", "write"]);
    const deviceCode = randomToken("", 32);
    const created = db
      .transaction(() => {
        const at = new Date();
        db.query("DELETE FROM device_codes WHERE expires_at <= ?").run(new Date(at.getTime() - 60 * 60 * 1000).toISOString());
        const pending = db.query("SELECT count(*) AS n FROM device_codes WHERE status = 'pending' AND expires_at > ?").get(at.toISOString()) as { n: number };
        if (pending.n >= MAX_PENDING) throw fail.rateLimited("Too many sign-in requests are waiting; try again in a few minutes");
        for (let attempt = 0; attempt < 10; attempt++) {
          const userCode = newUserCode();
          const inserted = db
            .query("INSERT OR IGNORE INTO device_codes (id, device_code_hash, user_code, name, scopes, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)")
            .run(crypto.randomUUID(), sha256Hex(deviceCode), userCode, input.name, JSON.stringify(scopes), at.toISOString(), new Date(at.getTime() + DEVICE_CODE_TTL_MS).toISOString());
          if (inserted.changes === 1) return userCode;
        }
        throw new Error("Could not allocate a user code");
      })
      .immediate();
    return c.json({
      deviceCode,
      userCode: created,
      verificationUri,
      verificationUriComplete: `${verificationUri}?code=${encodeURIComponent(created)}`,
      expiresIn: DEVICE_CODE_TTL_MS / 1000,
      interval: POLL_INTERVAL_SECONDS,
    } satisfies DeviceCodeResponse);
  });

  // The CLI polls here until the user has decided in the browser.
  app.post("/api/auth/device/token", async (c) => {
    rt.limits.devicePoll.consume(ipKey(c), c);
    const { deviceCode } = await readJson(c, tokenSchema);
    const hash = sha256Hex(deviceCode);
    type Outcome = { error: keyof typeof POLL_ERRORS } | { response: DeviceTokenResponse };
    const outcome = db
      .transaction((): Outcome => {
        const row = db.query("SELECT * FROM device_codes WHERE device_code_hash = ?").get(hash) as DeviceRow | null;
        const at = Date.now();
        // Unknown, expired and already-used codes look the same, so a code cannot be probed.
        if (!row || row.status === "consumed" || row.expires_at <= new Date(at).toISOString()) return { error: "expired_token" };
        const tooFast = row.last_polled_at !== null && at - Date.parse(row.last_polled_at) < MIN_POLL_GAP_MS;
        db.query("UPDATE device_codes SET last_polled_at = ? WHERE id = ?").run(new Date(at).toISOString(), row.id);
        if (tooFast) return { error: "slow_down" };
        if (row.status === "denied") return { error: "access_denied" };
        if (row.status === "pending") return { error: "authorization_pending" };
        // Approved: single use. Consume and mint in one transaction, so a replay can never get a second token.
        const consumed = db.query("UPDATE device_codes SET status = 'consumed' WHERE id = ? AND status = 'approved'").run(row.id);
        const user = row.user_id ? getUser(db, row.user_id) : null;
        if (consumed.changes !== 1 || !user || user.status !== "active") return { error: "access_denied" };
        const { token, row: tokenRow } = createApiToken(db, {
          userId: user.id,
          name: row.name,
          scopes: JSON.parse(row.scopes) as TokenScope[],
          source: "cli",
          expiresAt: new Date(at + CLI_TOKEN_DAYS * DAY).toISOString(),
        });
        recordAudit(db, { actorId: user.id, action: "token.create", targetType: "token", targetId: tokenRow.id, details: { name: row.name, source: "cli", via: "device" }, ip: null });
        return { response: { accessToken: token, tokenType: "Bearer", apiToken: toApiToken(tokenRow), user: toUser(db, user) } };
      })
      .immediate();
    if ("error" in outcome) throw new ApiError(outcome.error as ErrorCode, POLL_ERRORS[outcome.error]);
    return c.json(outcome.response);
  });

  // The approval page (/device in the web app) works with the browser session of the person approving.
  app.get("/api/auth/device/:userCode", (c) => {
    const current = requireSession(c);
    const row = findRequest(db, c.req.param("userCode"));
    if (!row) {
      rt.limits.deviceLookup.consume(current.user.id, c);
      throw fail.notFound("Unknown or expired code");
    }
    return c.json(toRequestInfo(row, current.user.role));
  });

  app.post("/api/auth/device/:userCode", async (c) => {
    const current = requireSession(c);
    const { approve } = await readJson(c, decisionSchema);
    const row = findRequest(db, c.req.param("userCode"));
    if (!row) {
      rt.limits.deviceLookup.consume(current.user.id, c);
      throw fail.notFound("Unknown or expired code");
    }
    const granted = grantableScopes(JSON.parse(row.scopes) as TokenScope[], current.user.role);
    const decided = db
      .query("UPDATE device_codes SET status = ?, user_id = ?, scopes = ? WHERE id = ? AND status = 'pending' AND expires_at > ?")
      .run(approve ? "approved" : "denied", current.user.id, JSON.stringify(granted), row.id, new Date().toISOString());
    if (decided.changes !== 1) throw fail.conflict("This request has already been answered or has expired");
    audit(c, approve ? "device.approve" : "device.deny", { type: "device", id: row.id }, { name: row.name, scopes: granted });
    return c.json(toRequestInfo(findRequest(db, row.user_code)!, current.user.role));
  });
}

function findRequest(db: DB, rawCode: string): DeviceRow | null {
  const code = normalizeUserCode(rawCode);
  if (!code) return null;
  return (db.query("SELECT * FROM device_codes WHERE user_code = ?").get(code) as DeviceRow | null) ?? null;
}
