import * as RMenu from "@radix-ui/react-dropdown-menu";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, GitCompare, History, Info, MoreHorizontal, Pencil, RotateCcw, Share2, Trash2, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import type { NodeDetail, Share, VersionDiff, VersionSummary, WriteResult } from "../../shared/types";
import { api, contentUrl, errorMessage } from "../lib/api";
import { cn, formatBytes, formatDateTime, formatRelative } from "../lib/format";
import { useInvalidateFiles } from "../lib/queries";
import { enqueueNewVersion, useUploads } from "../lib/uploads";
import { download, useNodeActions } from "../components/actions";
import { NodeBadges, renderMenuItems } from "../components/FileBrowser";
import { FileIcon } from "../components/FileIcon";
import { Preview } from "../components/Preview";
import { Avatar, Badge, Button, ConfirmDialog, Dialog, Field, Input, Spinner, Tabs, TabPanel } from "../components/ui";
import { Breadcrumbs, parentLink } from "./browse";

export function DiffView({ unified }: { unified: string }) {
  const lines = unified.split("\n");
  return (
    <div className="overflow-auto rounded-lg border border-line bg-panel">
      <pre className="min-w-max font-mono text-[12.5px] leading-[1.55]">
        {lines.map((l, i) => {
          const cls = l.startsWith("+++") || l.startsWith("---")
            ? "text-muted font-semibold"
            : l.startsWith("@@")
              ? "bg-selected text-accent"
              : l.startsWith("+")
                ? "bg-success-surface text-success"
                : l.startsWith("-")
                  ? "bg-danger-surface text-danger"
                  : "text-fg2";
          return (
            <div key={i} className={cn("px-3", cls)}>
              {l || " "}
            </div>
          );
        })}
      </pre>
    </div>
  );
}

function DiffDialog({ nodeId, from, to, onClose }: { nodeId: string; from: VersionSummary; to: VersionSummary; onClose: () => void }) {
  const diff = useQuery({
    queryKey: ["diff", nodeId, from.id, to.id],
    queryFn: () => api.get<VersionDiff>(`/api/nodes/${nodeId}/diff`, { query: { from: from.id, to: to.id } }),
    retry: false,
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={`Compare version ${from.number} → ${to.number}`} className="max-w-4xl">
      {diff.isLoading ? (
        <Spinner />
      ) : diff.isError ? (
        <p className="text-sm text-danger">{errorMessage(diff.error)}</p>
      ) : diff.data!.unified.trim() === "" ? (
        <p className="text-sm text-muted">These versions have identical content.</p>
      ) : (
        <>
          <DiffView unified={diff.data!.unified} />
          {diff.data!.truncated && <p className="mt-2 text-xs text-muted">The diff was truncated.</p>}
        </>
      )}
    </Dialog>
  );
}

function EditMessageDialog({ nodeId, version, onClose }: { nodeId: string; version: VersionSummary; onClose: () => void }) {
  const [message, setMessage] = useState(version.message);
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: () => api.patch(`/api/nodes/${nodeId}/versions/${version.id}`, { message }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["versions", nodeId] });
      onClose();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Message for version ${version.number}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <Field label="Message" htmlFor="vmsg" error={save.error ? errorMessage(save.error) : null}>
        <Input id="vmsg" value={message} onChange={(e) => setMessage(e.target.value)} autoFocus maxLength={500} />
      </Field>
    </Dialog>
  );
}

function VersionsPanel({ detail }: { detail: NodeDetail }) {
  const node = detail.node;
  const qc = useQueryClient();
  const invalidate = useInvalidateFiles();
  const versions = useQuery({
    queryKey: ["versions", node.id, node.currentVersion?.id],
    queryFn: () => api.get<{ versions: VersionSummary[] }>(`/api/nodes/${node.id}/versions`).then((r) => r.versions),
    enabled: detail.permissions.canReadHistory,
  });
  const [compare, setCompare] = useState<string[]>([]);
  const [diff, setDiff] = useState<{ from: VersionSummary; to: VersionSummary } | null>(null);
  const [editing, setEditing] = useState<VersionSummary | null>(null);
  const [deleting, setDeleting] = useState<VersionSummary | null>(null);
  const restore = useMutation({
    mutationFn: (v: VersionSummary) => api.post<WriteResult>(`/api/nodes/${node.id}/versions/${v.id}/restore`),
    onSuccess: (r, v) => {
      invalidate();
      qc.invalidateQueries({ queryKey: ["text", node.id] });
      toast.success(`Restored version ${v.number} as version ${r.version.number}`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  if (!detail.permissions.canReadHistory) return <p className="text-sm text-muted">You can view this file but not its version history.</p>;
  if (versions.isLoading) return <Spinner />;
  if (versions.isError) return <p className="text-sm text-danger">{errorMessage(versions.error)}</p>;
  const list = versions.data!;
  const currentId = node.currentVersion?.id;
  const toggleCompare = (id: string) => setCompare((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c.slice(-1), id]));
  return (
    <div className="space-y-3">
      {list.length > 1 && (
        <div className="flex items-center justify-between gap-2 text-xs text-muted">
          <span>{compare.length < 2 ? "Select two versions to compare" : "Ready to compare"}</span>
          <Button
            size="sm"
            disabled={compare.length !== 2}
            onClick={() => {
              const [a, b] = compare.map((id) => list.find((v) => v.id === id)!).sort((x, y) => x.number - y.number);
              setDiff({ from: a!, to: b! });
            }}
          >
            <GitCompare /> Compare
          </Button>
        </div>
      )}
      <ol className="space-y-2">
        {list.map((v) => (
          <li key={v.id} className={cn("rounded-xl border border-line p-3", v.id === currentId && "border-accent/50 bg-selected/40")}>
            <div className="flex items-start gap-2">
              {list.length > 1 && (
                <input type="checkbox" className="mt-1 accent-[var(--accent-solid)]" aria-label={`Compare version ${v.number}`} checked={compare.includes(v.id)} onChange={() => toggleCompare(v.id)} />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-sm font-semibold">v{v.number}</span>
                  {v.id === currentId && <Badge tone="accent">Current</Badge>}
                  {v.source === "restore" && v.restoredFrom !== null && <Badge>Restored from v{v.restoredFrom}</Badge>}
                  {v.source === "copy" && <Badge>Copy</Badge>}
                </div>
                {v.message && <p className="mt-1 text-sm break-words">{v.message}</p>}
                <p className="mt-1 text-xs text-muted" title={formatDateTime(v.createdAt)}>
                  {v.createdBy?.name ?? "Unknown"} · {formatRelative(v.createdAt)} · {formatBytes(v.size)}
                </p>
              </div>
              <RMenu.Root>
                <RMenu.Trigger asChild>
                  <Button size="icon-sm" variant="ghost" aria-label={`Actions for version ${v.number}`}>
                    <MoreHorizontal />
                  </Button>
                </RMenu.Trigger>
                <RMenu.Portal>
                  <RMenu.Content align="end" sideOffset={4} className="z-50 min-w-48 rounded-xl border border-line bg-panel p-1 shadow-pop">
                    {renderMenuItems(
                      [
                        {
                          key: "dl",
                          label: "Download",
                          icon: <Download />,
                          run: () => {
                            const a = document.createElement("a");
                            a.href = contentUrl(node.id, { versionId: v.id, disposition: "attachment" });
                            a.download = node.name;
                            a.click();
                          },
                        },
                        ...(detail.permissions.canWrite && v.id !== currentId ? [{ key: "restore", label: "Restore this version", icon: <RotateCcw />, run: () => restore.mutate(v) }] : []),
                        ...(detail.permissions.canWrite ? [{ key: "msg", label: "Edit message", icon: <Pencil />, run: () => setEditing(v) }] : []),
                        ...(detail.permissions.canManage && v.id !== currentId ? [{ key: "del", label: "Delete version", icon: <Trash2 />, danger: true, separatorBefore: true, run: () => setDeleting(v) }] : []),
                      ],
                      "dropdown",
                    )}
                  </RMenu.Content>
                </RMenu.Portal>
              </RMenu.Root>
            </div>
          </li>
        ))}
      </ol>
      {diff && <DiffDialog nodeId={node.id} from={diff.from} to={diff.to} onClose={() => setDiff(null)} />}
      {editing && <EditMessageDialog nodeId={node.id} version={editing} onClose={() => setEditing(null)} />}
      {deleting && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setDeleting(null)}
          title={`Delete version ${deleting.number}?`}
          danger
          confirmLabel="Delete version"
          onConfirm={async () => {
            await api.del(`/api/nodes/${node.id}/versions/${deleting.id}`);
            invalidate();
            toast.success(`Deleted version ${deleting.number}`);
          }}
        >
          This permanently removes this version's content. It can't be undone.
        </ConfirmDialog>
      )}
    </div>
  );
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[7rem_1fr] gap-2 py-1.5 text-sm">
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

function SharingSummary({ detail, onShare }: { detail: NodeDetail; onShare: () => void }) {
  const node = detail.node;
  const shares = useQuery({
    queryKey: ["shares", node.id],
    enabled: detail.permissions.canManage,
    queryFn: () => api.get<{ shares: Share[]; inherited: (Share & { fromNodeName: string })[] }>(`/api/nodes/${node.id}/shares`),
  });
  const all = [...(shares.data?.shares ?? []), ...(shares.data?.inherited ?? [])];
  const vis = { private: "Private", internal: "All signed-in users can view", public: "Public — anyone with the link" }[node.effectiveVisibility];
  return (
    <div className="space-y-3 text-sm">
      <p>{vis}</p>
      {detail.permissions.canManage && (
        <ul className="space-y-1.5">
          {all.length === 0 && <li className="text-muted">Not shared with specific people or groups.</li>}
          {all.map((s) => {
            const name = s.principal.type === "user" ? s.principal.user.name : s.principal.group.name;
            return (
              <li key={s.id} className="flex items-center gap-2">
                <Avatar name={name} className="size-6 text-[10px]" />
                <span className="flex-1 truncate">{name}</span>
                <span className="text-xs text-muted">{s.role === "editor" ? "Editor" : "Viewer"}</span>
              </li>
            );
          })}
        </ul>
      )}
      <Button size="sm" onClick={onShare}>
        <Share2 /> {detail.permissions.canManage ? "Manage sharing" : "Copy links"}
      </Button>
    </div>
  );
}

export function FileView({ detail }: { detail: NodeDetail }) {
  const node = detail.node;
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const panel = params.get("panel") ?? "details";
  const actions = useNodeActions({ onTrashed: () => navigate(parentLink(detail), { replace: true }) });
  const parentLocked = detail.breadcrumbs.length === 0;
  const versionInput = useRef<HTMLInputElement>(null);
  const [pendingVersion, setPendingVersion] = useState<File | null>(null);
  const [versionMessage, setVersionMessage] = useState("");
  const uploads = useUploads();
  const uploadingVersion = uploads.some((u) => u.nodeId === node.id && (u.status === "uploading" || u.status === "queued"));
  return (
    <div className="flex min-h-full flex-col lg:flex-row">
      <div className="min-w-0 flex-1 px-4 py-4 sm:px-6">
        <Breadcrumbs detail={detail} />
        <div className="mt-2 mb-4 flex flex-wrap items-center gap-3">
          <FileIcon kind="file" name={node.name} mimeType={node.mimeType} className="size-6" />
          <h1 className="min-w-0 flex-1 basis-[calc(100%-3rem)] sm:basis-0 line-clamp-2 break-words text-xl font-semibold tracking-tight">{node.name}</h1>
          <NodeBadges node={node} />
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="primary" onClick={() => download(node)}>
              <Download /> Download
            </Button>
            {detail.permissions.canWrite && (
              <Button size="sm" onClick={() => versionInput.current?.click()} loading={uploadingVersion}>
                <Upload /> <span className="hidden sm:inline">New version</span>
              </Button>
            )}
            <Button size="sm" onClick={() => actions.open({ type: "share", node })}>
              <Share2 /> <span className="hidden sm:inline">Share</span>
            </Button>
            <RMenu.Root>
              <RMenu.Trigger asChild>
                <Button size="icon-sm" variant="ghost" aria-label="More actions">
                  <MoreHorizontal />
                </Button>
              </RMenu.Trigger>
              <RMenu.Portal>
                <RMenu.Content align="end" sideOffset={4} className="z-50 min-w-52 rounded-xl border border-line bg-panel p-1 shadow-pop">
                  {renderMenuItems(actions.itemsFor([node], { parentLocked }).filter((a) => a.key !== "open" && a.key !== "download"), "dropdown")}
                </RMenu.Content>
              </RMenu.Portal>
            </RMenu.Root>
          </div>
        </div>
        <Preview node={node} />
        <input
          ref={versionInput}
          type="file"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) setPendingVersion(f);
            e.target.value = "";
          }}
        />
      </div>
      <aside className="w-full shrink-0 border-t border-line bg-panel lg:w-96 lg:border-t-0 lg:border-l">
        <div className="px-4 pt-3">
          <Tabs
            value={panel}
            onValueChange={(v) => {
              const next = new URLSearchParams(params);
              next.set("panel", v);
              setParams(next, { replace: true });
            }}
            tabs={[
              { value: "details", label: <span className="flex items-center gap-1.5"><Info className="size-4" />Details</span> },
              { value: "versions", label: <span className="flex items-center gap-1.5"><History className="size-4" />Versions ({node.versionCount})</span> },
              { value: "sharing", label: <span className="flex items-center gap-1.5"><Share2 className="size-4" />Sharing</span> },
            ]}
          >
            <TabPanel value="details" className="py-4">
              <dl className="divide-y divide-line">
                <DetailRow label="Type">{node.mimeType ?? "Unknown"}</DetailRow>
                <DetailRow label="Size">{formatBytes(node.size)}</DetailRow>
                <DetailRow label="Location">{node.vpath ? <span className="font-mono text-xs">{node.vpath}</span> : "—"}</DetailRow>
                <DetailRow label="Modified">{formatDateTime(node.updatedAt)}{node.updatedBy && ` by ${node.updatedBy.name}`}</DetailRow>
                <DetailRow label="Created">{formatDateTime(node.createdAt)}{node.createdBy && ` by ${node.createdBy.name}`}</DetailRow>
                <DetailRow label="Versions">{node.versionCount}</DetailRow>
                <DetailRow label="Your access">{{ none: "None", view: "Can view", read: "Can view and see history", write: "Can edit", manage: "Can manage" }[node.access]}</DetailRow>
                {node.currentVersion && <DetailRow label="SHA-256"><span className="font-mono text-[11px] break-all">{node.currentVersion.sha256}</span></DetailRow>}
              </dl>
            </TabPanel>
            <TabPanel value="versions" className="py-4">
              <VersionsPanel detail={detail} />
            </TabPanel>
            <TabPanel value="sharing" className="py-4">
              <SharingSummary detail={detail} onShare={() => actions.open({ type: "share", node })} />
            </TabPanel>
          </Tabs>
        </div>
      </aside>
      {pendingVersion && (
        <Dialog
          open
          onOpenChange={(o) => !o && setPendingVersion(null)}
          title="Upload new version"
          description={`Replace the content of “${node.name}” with “${pendingVersion.name}” (${formatBytes(pendingVersion.size)}). Earlier versions stay in the history.`}
          footer={
            <>
              <Button onClick={() => setPendingVersion(null)}>Cancel</Button>
              <Button
                variant="primary"
                onClick={() => {
                  enqueueNewVersion(node, pendingVersion, versionMessage.trim() || undefined);
                  setPendingVersion(null);
                  setVersionMessage("");
                }}
              >
                Upload
              </Button>
            </>
          }
        >
          <Field label="Version message (optional)" htmlFor="vmessage">
            <Input id="vmessage" value={versionMessage} onChange={(e) => setVersionMessage(e.target.value)} placeholder="What changed?" autoFocus />
          </Field>
        </Dialog>
      )}
      {actions.dialogs}
    </div>
  );
}
