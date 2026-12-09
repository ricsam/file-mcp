import { useSyncExternalStore } from "react";
import type { ConflictPolicy, FileNode, UploadSession, WriteResult } from "../../shared/types";
import { api, ApiError, parseError, qs } from "./api";

export type UploadStatus = "queued" | "uploading" | "done" | "error" | "cancelled" | "conflict" | "skipped";

export interface UploadItem {
  id: string;
  name: string;
  /** Display path including folders, e.g. "photos/2024/a.jpg". */
  displayPath: string;
  size: number;
  loaded: number;
  status: UploadStatus;
  error: string | null;
  file: File;
  spaceId: string;
  parentId: string | null;
  /** Upload a new version of this node instead of creating a file. */
  nodeId?: string;
  message?: string;
  policy: ConflictPolicy;
  abort?: () => void;
  result?: WriteResult;
}

export interface UploadLimits {
  maxSimpleUploadBytes: number;
  maxUploadBytes: number;
}

type Listener = () => void;
let items: UploadItem[] = [];
const listeners = new Set<Listener>();
let limits: UploadLimits = { maxSimpleUploadBytes: 32 * 1024 * 1024, maxUploadBytes: Number.MAX_SAFE_INTEGER };
let onChange: (() => void) | null = null;
const CONCURRENCY = 3;

function emit() {
  items = [...items];
  for (const l of listeners) l();
}
function patch(id: string, p: Partial<UploadItem>) {
  items = items.map((i) => (i.id === id ? { ...i, ...p } : i));
  for (const l of listeners) l();
}
const get = (id: string) => items.find((i) => i.id === id);

export function configureUploads(l: UploadLimits, changed: () => void) {
  limits = l;
  onChange = changed;
}

export function useUploads(): UploadItem[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => items,
  );
}

let seq = 0;
const newId = () => `u${Date.now().toString(36)}${(seq++).toString(36)}`;

export interface PendingFile {
  file: File;
  /** Path relative to the drop target, using "/", including the file name. */
  relativePath: string;
}

/** Queue files for upload into a folder, creating any sub-folders from their relative paths. */
export async function enqueueUploads(files: PendingFile[], target: { spaceId: string; parentId: string | null }, policy: ConflictPolicy = "fail") {
  const folderIds = new Map<string, string | null>([["", target.parentId]]);
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.relativePath.split("/").filter(Boolean);
    parts.pop();
    if (parts.length) dirs.add(parts.join("/"));
  }
  // Create deepest paths only; POST /api/folders {path} creates missing ancestors and returns the deepest.
  const sorted = [...dirs].sort((a, b) => a.split("/").length - b.split("/").length);
  for (const dir of sorted) {
    try {
      const parts = dir.split("/");
      const parentDir = parts.slice(0, -1).join("/");
      const parentId = folderIds.get(parentDir);
      if (parentId === undefined) continue;
      const res = await api.post<{ node: FileNode }>("/api/folders", {
        spaceId: target.spaceId,
        parentId,
        path: parts[parts.length - 1],
      });
      folderIds.set(dir, res.node.id);
    } catch (e) {
      folderIds.set(dir, undefined as unknown as null);
      // Files in this folder will be marked as errors below.
      folderErrors.set(dir, e instanceof Error ? e.message : String(e));
    }
  }
  for (const f of files) {
    const parts = f.relativePath.split("/").filter(Boolean);
    const name = parts.pop() ?? f.file.name;
    const dir = parts.join("/");
    const parentId = folderIds.get(dir);
    const err = folderErrors.get(dir);
    items.push({
      id: newId(),
      name,
      displayPath: f.relativePath || name,
      size: f.file.size,
      loaded: 0,
      status: parentId === undefined || err ? "error" : "queued",
      error: err ? `Could not create folder: ${err}` : null,
      file: f.file,
      spaceId: target.spaceId,
      parentId: parentId ?? null,
      policy,
    });
  }
  folderErrors.clear();
  emit();
  pump();
  onChange?.();
}
const folderErrors = new Map<string, string>();

/** Upload a new version of an existing file. */
export function enqueueNewVersion(node: FileNode, file: File, message?: string) {
  items.push({
    id: newId(),
    name: node.name,
    displayPath: node.name,
    size: file.size,
    loaded: 0,
    status: "queued",
    error: null,
    file,
    spaceId: node.spaceId,
    parentId: node.parentId,
    nodeId: node.id,
    message,
    policy: "version",
  });
  emit();
  pump();
}

function pump() {
  const active = items.filter((i) => i.status === "uploading").length;
  let slots = CONCURRENCY - active;
  for (const item of items) {
    if (slots <= 0) break;
    if (item.status === "queued") {
      slots--;
      void run(item.id);
    }
  }
}

function xhrSend(method: string, url: string, body: Blob, contentType: string, onProgress: (loaded: number) => void, setAbort: (fn: () => void) => void): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Content-Type", contentType || "application/octet-stream");
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = async () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(xhr.responseText ? JSON.parse(xhr.responseText) : null);
        } catch {
          resolve(null);
        }
      } else {
        reject(await parseError(new Response(xhr.responseText, { status: xhr.status, headers: { "content-type": "application/json" } })));
      }
    };
    xhr.onerror = () => reject(new Error("Network error"));
    xhr.onabort = () => reject(new DOMException("Aborted", "AbortError"));
    setAbort(() => xhr.abort());
    xhr.send(body);
  });
}

async function run(id: string) {
  const item = get(id);
  if (!item) return;
  patch(id, { status: "uploading", error: null, loaded: 0 });
  const mime = item.file.type || "application/octet-stream";
  let cancelled = false;
  const setAbort = (fn: () => void) =>
    patch(id, {
      abort: () => {
        cancelled = true;
        fn();
      },
    });
  try {
    if (item.size > limits.maxUploadBytes) throw new Error(`File is larger than the ${Math.round(limits.maxUploadBytes / 1048576)} MB limit`);
    let result: WriteResult;
    if (item.size <= limits.maxSimpleUploadBytes) {
      const url = item.nodeId
        ? `/api/nodes/${item.nodeId}/content${qs({ message: item.message })}`
        : `/api/files${qs({ spaceId: item.spaceId, parentId: item.parentId, name: item.name, onConflict: item.policy, message: item.message })}`;
      result = (await xhrSend(item.nodeId ? "PUT" : "POST", url, item.file, mime, (loaded) => patch(id, { loaded }), setAbort)) as WriteResult;
    } else {
      const session = await api.post<UploadSession>(
        "/api/uploads",
        item.nodeId
          ? { nodeId: item.nodeId, size: item.size, mimeType: mime, message: item.message }
          : { spaceId: item.spaceId, parentId: item.parentId, name: item.name, size: item.size, mimeType: mime, onConflict: item.policy, message: item.message },
      );
      setAbort(() => void api.del(`/api/uploads/${session.id}`).catch(() => {}));
      let index = session.nextChunk;
      const chunk = session.chunkSize;
      while (index * chunk < item.size || (item.size === 0 && index === 0)) {
        if (cancelled) throw new DOMException("Aborted", "AbortError");
        const start = index * chunk;
        const blob = item.file.slice(start, Math.min(item.size, start + chunk));
        await xhrSend("PUT", `/api/uploads/${session.id}/chunks/${index}`, blob, "application/octet-stream", (l) => patch(id, { loaded: start + l }), (fn) =>
          patch(id, {
            abort: () => {
              cancelled = true;
              fn();
              void api.del(`/api/uploads/${session.id}`).catch(() => {});
            },
          }),
        );
        index++;
        if (item.size === 0) break;
      }
      result = await api.post<WriteResult>(`/api/uploads/${session.id}/complete`, {});
    }
    patch(id, { status: "done", loaded: item.size, result, abort: undefined });
    onChange?.();
  } catch (e) {
    if (cancelled || (e instanceof DOMException && e.name === "AbortError")) {
      patch(id, { status: "cancelled", abort: undefined });
    } else if (e instanceof ApiError && e.status === 409 && item.policy === "fail" && !item.nodeId) {
      patch(id, { status: "conflict", error: `"${item.name}" already exists`, abort: undefined });
    } else {
      patch(id, { status: "error", error: e instanceof Error ? e.message : String(e), abort: undefined });
    }
  } finally {
    pump();
  }
}

export function cancelUpload(id: string) {
  const item = get(id);
  if (!item) return;
  if (item.status === "uploading") item.abort?.();
  else if (item.status === "queued" || item.status === "conflict") patch(id, { status: "cancelled" });
}

export function retryUpload(id: string) {
  patch(id, { status: "queued", error: null });
  pump();
}

/** Resolve a name conflict: "version" adds a version, "rename" keeps both, "skip". */
export function resolveConflict(id: string, choice: "version" | "rename" | "skip") {
  if (choice === "skip") return patch(id, { status: "skipped", error: null });
  patch(id, { status: "queued", policy: choice, error: null });
  pump();
}

export function resolveAllConflicts(choice: "version" | "rename" | "skip") {
  for (const i of items) if (i.status === "conflict") resolveConflict(i.id, choice);
}

export function clearFinished() {
  items = items.filter((i) => i.status === "uploading" || i.status === "queued" || i.status === "conflict");
  emit();
}

export function cancelAll() {
  for (const i of items) cancelUpload(i.id);
}

/** Read dropped items, recursing into folders (webkitGetAsEntry). */
export async function filesFromDataTransfer(dt: DataTransfer): Promise<PendingFile[]> {
  const entries: FileSystemEntry[] = [];
  const plain: File[] = [];
  for (const item of Array.from(dt.items)) {
    if (item.kind !== "file") continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry) entries.push(entry);
    else {
      const f = item.getAsFile();
      if (f) plain.push(f);
    }
  }
  const out: PendingFile[] = plain.map((file) => ({ file, relativePath: file.name }));
  async function walk(entry: FileSystemEntry, prefix: string) {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      out.push({ file, relativePath: prefix + entry.name });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      const children: FileSystemEntry[] = [];
      // readEntries returns batches until empty.
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        children.push(...batch);
      }
      if (children.length === 0) emptyDirs.push(prefix + entry.name);
      for (const c of children) await walk(c, `${prefix}${entry.name}/`);
    }
  }
  const emptyDirs: string[] = [];
  for (const e of entries) await walk(e, "");
  return out;
}

/** Files from an <input type=file webkitdirectory> keep webkitRelativePath. */
export function filesFromInput(list: FileList | null): PendingFile[] {
  return Array.from(list ?? []).map((file) => ({ file, relativePath: file.webkitRelativePath || file.name }));
}
