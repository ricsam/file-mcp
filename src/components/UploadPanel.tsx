import { AlertCircle, CheckCircle2, ChevronDown, ChevronUp, RotateCw, X } from "lucide-react";
import { useState } from "react";
import { cn, formatBytes } from "../lib/format";
import { cancelAll, cancelUpload, clearFinished, resolveAllConflicts, resolveConflict, retryUpload, useUploads, type UploadItem } from "../lib/uploads";
import { FileIcon } from "./FileIcon";
import { Button, Spinner } from "./ui";

function Row({ item }: { item: UploadItem }) {
  const pct = item.size ? Math.round((item.loaded / item.size) * 100) : item.status === "done" ? 100 : 0;
  return (
    <li className="px-3 py-2">
      <div className="flex items-center gap-2.5">
        <FileIcon kind="file" name={item.name} mimeType={item.file.type || null} className="size-4" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px]" title={item.displayPath}>
            {item.displayPath}
          </div>
          <div className={cn("text-[11px] text-muted", (item.status === "error" || item.status === "conflict") && "text-danger")}>
            {item.status === "uploading" && `${formatBytes(item.loaded)} of ${formatBytes(item.size)} · ${pct}%`}
            {item.status === "queued" && `Waiting · ${formatBytes(item.size)}`}
            {item.status === "done" && (item.result?.created === false ? `Uploaded as version ${item.result.version.number}` : `Uploaded · ${formatBytes(item.size)}`)}
            {item.status === "cancelled" && "Cancelled"}
            {item.status === "skipped" && "Skipped"}
            {(item.status === "error" || item.status === "conflict") && item.error}
          </div>
        </div>
        {item.status === "uploading" && <Spinner className="size-4" />}
        {item.status === "done" && <CheckCircle2 className="size-4 text-success" aria-label="Done" />}
        {item.status === "error" && <AlertCircle className="size-4 text-danger" aria-label="Failed" />}
        {(item.status === "error" || item.status === "cancelled") && (
          <Button size="icon-sm" variant="ghost" aria-label={`Retry ${item.name}`} onClick={() => retryUpload(item.id)}>
            <RotateCw />
          </Button>
        )}
        {(item.status === "uploading" || item.status === "queued" || item.status === "conflict") && (
          <Button size="icon-sm" variant="ghost" aria-label={`Cancel ${item.name}`} onClick={() => cancelUpload(item.id)}>
            <X />
          </Button>
        )}
      </div>
      {item.status === "uploading" && (
        <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-hover">
          <div className="h-full bg-accent-solid transition-[width]" style={{ width: `${pct}%` }} />
        </div>
      )}
      {item.status === "conflict" && (
        <div className="mt-1.5 flex flex-wrap gap-1.5 pl-6">
          <Button size="sm" onClick={() => resolveConflict(item.id, "version")}>New version</Button>
          <Button size="sm" onClick={() => resolveConflict(item.id, "rename")}>Keep both</Button>
          <Button size="sm" variant="ghost" onClick={() => resolveConflict(item.id, "skip")}>Skip</Button>
        </div>
      )}
    </li>
  );
}

export function UploadPanel() {
  const items = useUploads();
  const [collapsed, setCollapsed] = useState(false);
  if (items.length === 0) return null;
  const active = items.filter((i) => i.status === "uploading" || i.status === "queued").length;
  const conflicts = items.filter((i) => i.status === "conflict").length;
  const failed = items.filter((i) => i.status === "error").length;
  const done = items.filter((i) => i.status === "done").length;
  const totalBytes = items.filter((i) => i.status !== "skipped" && i.status !== "cancelled").reduce((a, i) => a + i.size, 0);
  const loadedBytes = items.filter((i) => i.status !== "skipped" && i.status !== "cancelled").reduce((a, i) => a + i.loaded, 0);
  const title = active
    ? `Uploading ${active} ${active === 1 ? "file" : "files"} · ${totalBytes ? Math.round((loadedBytes / totalBytes) * 100) : 0}%`
    : conflicts
      ? `${conflicts} ${conflicts === 1 ? "file needs" : "files need"} a decision`
      : `${done} uploaded${failed ? `, ${failed} failed` : ""}`;
  return (
    <section aria-label="Uploads" className="fixed right-4 bottom-4 z-30 w-[min(380px,calc(100vw-2rem))] overflow-hidden rounded-xl border border-line bg-panel shadow-pop">
      <div className="flex items-center gap-2 border-b border-line bg-subtle px-3 py-2">
        <span className="flex-1 text-sm font-medium" aria-live="polite">
          {title}
        </span>
        {active > 0 && (
          <Button size="sm" variant="ghost" onClick={cancelAll}>
            Cancel all
          </Button>
        )}
        <Button size="icon-sm" variant="ghost" aria-label={collapsed ? "Expand uploads" : "Collapse uploads"} onClick={() => setCollapsed(!collapsed)}>
          {collapsed ? <ChevronUp /> : <ChevronDown />}
        </Button>
        {active === 0 && conflicts === 0 && (
          <Button size="icon-sm" variant="ghost" aria-label="Close uploads" onClick={clearFinished}>
            <X />
          </Button>
        )}
      </div>
      {!collapsed && (
        <>
          {conflicts > 1 && (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-3 py-2 text-xs text-muted">
              For all conflicts:
              <Button size="sm" onClick={() => resolveAllConflicts("version")}>New versions</Button>
              <Button size="sm" onClick={() => resolveAllConflicts("rename")}>Keep both</Button>
              <Button size="sm" variant="ghost" onClick={() => resolveAllConflicts("skip")}>Skip</Button>
            </div>
          )}
          <ul className="max-h-80 divide-y divide-line overflow-y-auto">
            {items.map((i) => (
              <Row key={i.id} item={i} />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
