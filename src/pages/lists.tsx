import * as RMenu from "@radix-ui/react-dropdown-menu";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Clock, MoreHorizontal, RotateCcw, Trash2, Users } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import type { FileNode, SharedItem, TrashItem } from "../../shared/types";
import { api, errorMessage } from "../lib/api";
import { formatBytes, formatDate, formatRelative } from "../lib/format";
import { useInvalidateFiles, useSpaces } from "../lib/queries";
import { useNodeActions } from "../components/actions";
import { NodeBadges, renderMenuItems } from "../components/FileBrowser";
import { FileIcon } from "../components/FileIcon";
import { Badge, Button, ConfirmDialog, EmptyState, ErrorState, PageHeader, Select, Skeleton } from "../components/ui";

export interface Column<T> {
  header: string;
  cell: (row: T) => ReactNode;
  className?: string;
}

export function NodeTable<T>({ rows, node, columns, menu, link = true }: { rows: T[]; node: (r: T) => FileNode; columns: Column<T>[]; menu?: (r: T) => ReactNode; link?: boolean | ((r: T) => string) }) {
  return (
    <div className="px-2 pb-16 sm:px-4">
      <table className="w-full table-fixed border-separate border-spacing-0 text-sm">
        <thead className="text-xs text-muted">
          <tr>
            <th className="px-3 py-2 text-left font-medium">Name</th>
            {columns.map((c) => (
              <th key={c.header} className={`px-3 py-2 text-left font-medium ${c.className ?? ""}`}>
                {c.header}
              </th>
            ))}
            {menu && <th className="w-11" />}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const n = node(r);
            const href = typeof link === "function" ? link(r) : `/f/${n.id}`;
            return (
              <tr key={n.id} className="hover:[&>td]:bg-subtle [&>td]:border-b [&>td]:border-line">
                <td className="px-3 py-2 first:rounded-l-lg">
                  <div className="flex min-w-0 items-center gap-3">
                    <FileIcon kind={n.kind} name={n.name} mimeType={n.mimeType} />
                    {link ? (
                      <Link to={href} className="truncate font-medium hover:underline">
                        {n.name}
                      </Link>
                    ) : (
                      <span className="truncate font-medium">{n.name}</span>
                    )}
                    <span className="hidden shrink-0 gap-1 sm:flex">
                      <NodeBadges node={n} />
                    </span>
                  </div>
                </td>
                {columns.map((c) => (
                  <td key={c.header} className={`truncate px-3 py-2 text-muted ${c.className ?? ""}`}>
                    {c.cell(r)}
                  </td>
                ))}
                {menu && <td className="px-1 py-2 last:rounded-r-lg">{menu(r)}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function RowActionsMenu({ node, actions, parentLocked }: { node: FileNode; actions: ReturnType<typeof useNodeActions>; parentLocked?: boolean }) {
  return (
    <RMenu.Root>
      <RMenu.Trigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label={`Actions for ${node.name}`}>
          <MoreHorizontal />
        </Button>
      </RMenu.Trigger>
      <RMenu.Portal>
        <RMenu.Content align="end" sideOffset={4} className="z-50 min-w-52 rounded-xl border border-line bg-panel p-1 shadow-pop">
          {renderMenuItems(actions.itemsFor([node], { parentLocked }), "dropdown")}
        </RMenu.Content>
      </RMenu.Portal>
    </RMenu.Root>
  );
}

export function LoadingRows() {
  return (
    <div className="space-y-2 p-6">
      {Array.from({ length: 5 }).map((_, i) => (
        <Skeleton key={i} className="h-9 w-full" />
      ))}
    </div>
  );
}

export function RecentPage() {
  const recent = useQuery({ queryKey: ["recent"], queryFn: () => api.get<{ items: FileNode[] }>("/api/recent", { query: { limit: 100 } }).then((r) => r.items) });
  const actions = useNodeActions();
  return (
    <>
      <PageHeader title="Recent" description="Files recently changed in your spaces and items shared with you." />
      {recent.isLoading ? (
        <LoadingRows />
      ) : recent.isError ? (
        <ErrorState error={recent.error} retry={() => recent.refetch()} />
      ) : recent.data!.length === 0 ? (
        <EmptyState icon={<Clock />} title="No recent files">Files you and others change will show up here.</EmptyState>
      ) : (
        <NodeTable
          rows={recent.data!}
          node={(n) => n}
          columns={[
            { header: "Location", cell: (n) => <span className="font-mono text-xs">{n.vpath ? n.vpath.split("/").slice(0, -1).join("/") || "/" : "—"}</span>, className: "hidden md:table-cell w-64" },
            { header: "Modified", cell: (n) => `${formatRelative(n.updatedAt)}${n.updatedBy ? ` · ${n.updatedBy.name}` : ""}`, className: "hidden sm:table-cell w-52" },
            { header: "Size", cell: (n) => formatBytes(n.size), className: "hidden lg:table-cell w-24" },
          ]}
          menu={(n) => <RowActionsMenu node={n} actions={actions} />}
        />
      )}
      {actions.dialogs}
    </>
  );
}

export function SharedPage() {
  const shared = useQuery({ queryKey: ["shared"], queryFn: () => api.get<{ items: SharedItem[] }>("/api/shared").then((r) => r.items) });
  const actions = useNodeActions();
  return (
    <>
      <PageHeader title="Shared with me" description="Files and folders other people shared with you or your groups." />
      {shared.isLoading ? (
        <LoadingRows />
      ) : shared.isError ? (
        <ErrorState error={shared.error} retry={() => shared.refetch()} />
      ) : shared.data!.length === 0 ? (
        <EmptyState icon={<Users />} title="Nothing shared with you yet">When someone shares a file or folder with you or one of your groups, it appears here.</EmptyState>
      ) : (
        <NodeTable
          rows={shared.data!}
          node={(s) => s.node}
          columns={[
            { header: "Owner", cell: (s) => s.ownerLabel, className: "hidden md:table-cell w-40" },
            {
              header: "Access",
              cell: (s) => (
                <span className="flex items-center gap-1.5">
                  <Badge tone={s.role === "editor" ? "accent" : "neutral"}>{s.role === "editor" ? "Editor" : "Viewer"}</Badge>
                  {s.via.type === "group" && <span className="truncate text-xs">via {s.via.group.name}</span>}
                </span>
              ),
              className: "w-44",
            },
            { header: "Shared", cell: (s) => `${formatRelative(s.sharedAt)}${s.sharedBy ? ` by ${s.sharedBy.name}` : ""}`, className: "hidden lg:table-cell w-52" },
          ]}
          menu={(s) => <RowActionsMenu node={s.node} actions={actions} parentLocked />}
        />
      )}
      {actions.dialogs}
    </>
  );
}

export function TrashPage() {
  const spaces = useSpaces();
  const trashSpaces = (spaces.data ?? []).filter((s) => s.role !== "viewer");
  const [spaceId, setSpaceId] = useState<string>("");
  const trash = useQuery({ queryKey: ["trash", spaceId], queryFn: () => api.get<{ items: TrashItem[] }>("/api/trash", { query: { spaceId: spaceId || undefined } }).then((r) => r.items) });
  const invalidate = useInvalidateFiles();
  const [confirmDelete, setConfirmDelete] = useState<TrashItem | null>(null);
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const restore = useMutation({
    mutationFn: (t: TrashItem) => api.post<{ node: FileNode }>(`/api/trash/${t.node.id}/restore`),
    onSuccess: (r) => {
      invalidate();
      toast.success(`Restored “${r.node.name}”`, { action: { label: "Open", onClick: () => (window.location.href = `/f/${r.node.id}`) } });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const emptySpace = trashSpaces.find((s) => s.id === spaceId);
  const canEmpty = emptySpace?.access === "manage";
  return (
    <>
      <PageHeader
        title="Trash"
        description="Restore deleted items or delete them forever."
        actions={
          <>
            <Select aria-label="Space" value={spaceId} onChange={(e) => setSpaceId(e.target.value)}>
              <option value="">All spaces</option>
              {trashSpaces.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
            <Button variant="outline-danger" disabled={!canEmpty || !trash.data?.length} onClick={() => setConfirmEmpty(true)} title={!spaceId ? "Choose a space to empty its trash" : undefined}>
              <Trash2 /> Empty trash
            </Button>
          </>
        }
      />
      {!spaceId && (trash.data?.length ?? 0) > 0 && (
        <p className="px-4 pt-3 text-sm text-muted sm:px-6">To empty the trash, first choose a space above. You need to manage that space.</p>
      )}
      {spaceId && !canEmpty && (trash.data?.length ?? 0) > 0 && (
        <p className="px-4 pt-3 text-sm text-muted sm:px-6">Only people who manage this space can empty its trash.</p>
      )}
      {trash.isLoading ? (
        <LoadingRows />
      ) : trash.isError ? (
        <ErrorState error={trash.error} retry={() => trash.refetch()} />
      ) : trash.data!.length === 0 ? (
        <EmptyState icon={<Trash2 />} title="Trash is empty">Items you move to trash appear here.</EmptyState>
      ) : (
        <NodeTable
          rows={trash.data!}
          node={(t) => t.node}
          link={false}
          columns={[
            { header: "Original location", cell: (t) => <span className="font-mono text-xs" title={t.originalPath}>{t.originalPath}</span>, className: "hidden md:table-cell w-64" },
            { header: "Deleted", cell: (t) => `${formatRelative(t.deletedAt)}${t.deletedBy ? ` by ${t.deletedBy.name}` : ""}`, className: "hidden sm:table-cell w-48" },
            { header: "Purged", cell: (t) => (t.purgeAt ? formatDate(t.purgeAt) : "Never"), className: "hidden lg:table-cell w-28" },
          ]}
          menu={(t) => (
            <div className="flex justify-end gap-1">
              <Button size="icon-sm" variant="ghost" aria-label={`Restore ${t.node.name}`} title="Restore" onClick={() => restore.mutate(t)}>
                <RotateCcw />
              </Button>
              {t.node.access === "manage" && (
                <Button size="icon-sm" variant="ghost" aria-label={`Delete ${t.node.name} forever`} title="Delete forever" onClick={() => setConfirmDelete(t)}>
                  <Trash2 className="text-danger" />
                </Button>
              )}
            </div>
          )}
        />
      )}
      {confirmDelete && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setConfirmDelete(null)}
          title={`Delete “${confirmDelete.node.name}” forever?`}
          danger
          confirmLabel="Delete forever"
          onConfirm={async () => {
            await api.del(`/api/trash/${confirmDelete.node.id}`);
            invalidate();
            toast.success("Deleted forever");
          }}
        >
          {confirmDelete.node.kind === "folder" ? "The folder, everything in it and all versions" : "The file and all its versions"} will be permanently deleted. This can't be undone.
        </ConfirmDialog>
      )}
      {confirmEmpty && emptySpace && (
        <ConfirmDialog
          open
          onOpenChange={setConfirmEmpty}
          title={`Empty trash of “${emptySpace.name}”?`}
          danger
          confirmLabel="Empty trash"
          onConfirm={async () => {
            const r = await api.post<{ deleted: number }>("/api/trash/empty", { spaceId: emptySpace.id });
            invalidate();
            toast.success(`Permanently deleted ${r.deleted} items`);
          }}
        >
          All items in this space's trash will be permanently deleted. This can't be undone.
        </ConfirmDialog>
      )}
    </>
  );
}
