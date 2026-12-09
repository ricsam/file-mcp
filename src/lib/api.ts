import type { ApiErrorBody, ErrorCode } from "../../shared/types";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: ErrorCode | string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

type Query = Record<string, string | number | boolean | null | undefined>;

export function qs(query?: Query): string {
  if (!query) return "";
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

let onUnauthorized: (() => void) | null = null;
let onPasswordChange: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void, passwordChange?: () => void) {
  onUnauthorized = fn;
  onPasswordChange = passwordChange ?? null;
}

export function isPasswordChangeRequired(e: unknown): boolean {
  return e instanceof ApiError && e.status === 403 && (e.details as { reason?: string } | undefined)?.reason === "password_change_required";
}

export async function parseError(res: Response): Promise<ApiError> {
  let body: ApiErrorBody | null = null;
  try {
    body = (await res.json()) as ApiErrorBody;
  } catch {
    /* not JSON */
  }
  return new ApiError(res.status, body?.error?.code ?? "internal", body?.error?.message ?? `Request failed (${res.status})`, body?.error?.details);
}

export interface RequestOptions {
  query?: Query;
  body?: unknown;
  /** Don't redirect to /login on 401 (auth pages, public views). */
  noAuthRedirect?: boolean;
  headers?: Record<string, string>;
  raw?: BodyInit;
  signal?: AbortSignal;
}

export async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...opts.headers };
  let body: BodyInit | undefined = opts.raw;
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(path + qs(opts.query), { method, headers, body, credentials: "same-origin", signal: opts.signal });
  if (!res.ok) {
    const err = await parseError(res);
    if (res.status === 401 && !opts.noAuthRedirect) onUnauthorized?.();
    if (isPasswordChangeRequired(err)) onPasswordChange?.();
    throw err;
  }
  if (res.status === 204) return undefined as T;
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("application/json")) return (await res.json()) as T;
  return (await res.text()) as unknown as T;
}

export const api = {
  get: <T>(path: string, opts?: RequestOptions) => request<T>("GET", path, opts),
  post: <T>(path: string, body?: unknown, opts?: RequestOptions) => request<T>("POST", path, { ...opts, body }),
  put: <T>(path: string, body?: unknown, opts?: RequestOptions) => request<T>("PUT", path, { ...opts, body }),
  patch: <T>(path: string, body?: unknown, opts?: RequestOptions) => request<T>("PATCH", path, { ...opts, body }),
  del: <T = void>(path: string, body?: unknown, opts?: RequestOptions) => request<T>("DELETE", path, { ...opts, body }),
};

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}

export const contentUrl = (id: string, opts: { versionId?: string; disposition?: "inline" | "attachment" } = {}) =>
  `/api/nodes/${id}/content${qs(opts)}`;
export const archiveUrl = (id: string) => `/api/nodes/${id}/archive`;
