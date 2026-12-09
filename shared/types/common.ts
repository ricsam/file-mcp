/** Error envelope of every non-2xx JSON response. */
export type ErrorCode =
  | "unauthorized" // 401: no valid session or token
  | "forbidden" // 403: authenticated, but not allowed (or missing token scope)
  | "not_found" // 404: missing, or not visible to the caller (existence is never leaked)
  | "conflict" // 409: name already taken, stale expectedVersionId, last group admin, …
  | "invalid_request" // 400: validation failure
  | "payload_too_large" // 413
  | "quota_exceeded" // 507
  | "rate_limited" // 429
  | "setup_required" // 503: no administrator yet; open /setup
  | "precondition_failed" // 412: If-Match / expectedVersionId mismatch on content writes
  // Device flow polling (POST /api/auth/device/token), all 400 as in RFC 8628:
  | "authorization_pending"
  | "slow_down"
  | "access_denied"
  | "expired_token"
  | "internal"; // 500

export interface ApiErrorBody {
  error: { code: ErrorCode; message: string; details?: unknown };
}

/** Cursor pagination: pass nextCursor back as ?cursor= to continue; null when there is nothing more. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** ISO 8601 timestamp in UTC, e.g. 2026-01-31T12:00:00.000Z */
export type Timestamp = string;
