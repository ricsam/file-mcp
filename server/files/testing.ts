/** Helpers for the files module's tests: thin wrappers around the HTTP API. Not imported by production code. */
import type { FileNode, SpaceSummary, WriteResult } from "../../shared/types";
import { groupSpaceId } from "../groups-core";
import type { GroupRow } from "../groups-core";
import type { TestApp, TestUser } from "../test-utils";
import { personalSpaceId } from "../users-core";

export const personal = (t: TestApp, user: TestUser) => personalSpaceId(t.ctx.db, user.user.id);
export const groupSpace = (t: TestApp, group: GroupRow) => groupSpaceId(t.ctx.db, group.id);

export interface UploadOptions {
  parentId?: string | null;
  contentType?: string;
  onConflict?: "version" | "rename" | "fail";
  message?: string;
  expectedVersionId?: string;
}

export function uploadUrl(spaceId: string, name: string, options: UploadOptions = {}): string {
  const params = new URLSearchParams({ spaceId, name });
  if (options.parentId) params.set("parentId", options.parentId);
  if (options.onConflict) params.set("onConflict", options.onConflict);
  if (options.message) params.set("message", options.message);
  if (options.expectedVersionId) params.set("expectedVersionId", options.expectedVersionId);
  return `/api/files?${params}`;
}

/** Uploads a file through POST /api/files and returns the raw response. */
export function uploadRaw(user: TestUser, spaceId: string, name: string, content: string | Uint8Array, options: UploadOptions = {}): Promise<Response> {
  return user.request(uploadUrl(spaceId, name, options), {
    method: "POST",
    headers: { "Content-Type": options.contentType ?? "text/plain" },
    body: content as BodyInit,
  });
}

export async function upload(user: TestUser, spaceId: string, name: string, content: string | Uint8Array, options: UploadOptions = {}): Promise<WriteResult> {
  const res = await uploadRaw(user, spaceId, name, content, options);
  const text = await res.text();
  if (!res.ok) throw new Error(`upload ${name} -> ${res.status}: ${text}`);
  return JSON.parse(text) as WriteResult;
}

export async function mkdir(user: TestUser, spaceId: string, parentId: string | null, name: string): Promise<FileNode> {
  const body = await user.json<{ node: FileNode }>("/api/folders", { method: "POST", body: JSON.stringify({ spaceId, parentId, name }) });
  return body.node;
}

export const sendJson = (user: TestUser, path: string, method: string, body?: unknown) => user.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

export async function spaces(user: TestUser): Promise<SpaceSummary[]> {
  return (await user.json<{ spaces: SpaceSummary[] }>("/api/spaces")).spaces;
}

export async function errorOf(res: Response): Promise<{ status: number; code: string; message: string; details?: any }> {
  const body = (await res.json()) as { error: { code: string; message: string; details?: unknown } };
  return { status: res.status, ...body.error };
}

/** Status of a request, draining the body. */
export async function statusOf(res: Response): Promise<number> {
  await res.arrayBuffer();
  return res.status;
}
