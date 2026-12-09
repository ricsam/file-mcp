import * as RContext from "@radix-ui/react-context-menu";
import * as RMenu from "@radix-ui/react-dropdown-menu";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, FolderPlus, FolderUp, Globe, LayoutGrid, List, MoreHorizontal, Upload, Users, UsersRound, X, UploadCloud, FolderOpen } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { nameProblem } from "../../shared/names";
import type { FileNode, Listing } from "../../shared/types";
import { api, contentUrl, errorMessage } from "../lib/api";
import { categorize, cn, formatBytes, formatRelative, pluralize } from "../lib/format";
import { useInvalidateFiles } from "../lib/queries";
import { enqueueUploads, filesFromDataTransfer, filesFromInput } from "../lib/uploads";
import { useNodeActions, type ActionItem } from "./actions";
import { FileIcon } from "./FileIcon";
import { Badge, Button, Dialog, EmptyState, ErrorState, Field, Input, menuItemClass, Skeleton, Tooltip } from "./ui";

type SortKey = "name" | "updated" | "size";
const DRAG_TYPE = "application/x-file-mcp-nodes";

export function renderMenuItems(items: ActionItem[], kind: "dropdown" | "context") {
  const Item = kind === "dropdown" ? RMenu.Item : RContext.Item;
  const Sep = kind === "dropdown" ? RMenu.Separator : RContext.Separator;
  return items.map((a, i) => (
    <Fragment key={a.key}>
      {a.separatorBefore && i > 0 && <Sep className="my-1 h-px bg-line" />}
      <Item className={cn(menuItemClass, a.danger && "text-danger [&_svg]:text-danger")} onSelect={a.run} disabled={!!a.disabledReason} title={a.disabledReason}>
        {a.icon}
        {a.disabledReason ? (
          <span className="flex flex-col">
            {a.label}
            <span className="max-w-56 text-[11px] leading-tight text-muted">{a.disabledReason}</span>
          </span>
        ) : (
          a.label
        )}
      </Item>
    </Fragment>
  ));
}

export function NodeBadges({ node }: { node: FileNode }) {
  return (
    <>
      {node.effectiveVisibility === "public" && (
        <Badge tone="success" title={node.visibility === "public" ? "Public" : "Public through a parent folder"}>
          <Globe /> Public
        </Badge>
      )}
      {node.effectiveVisibility === "internal" && (
        <Badge tone="accent" title="All signed-in users can view">
          <UsersRound /> Internal
        </Badge>
      )}
      {node.shared && (
        <Badge title="Shared with people or groups">
          <Users /> Shared
        </Badge>
      )}
    </>
  );
}

function useStoredState<T extends string>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => (localStorage.getItem(key) as T) ?? initial);
  return [v, (nv: T) => (localStorage.setItem(key, nv), setV(nv))];
}

function NewFolderDialog({ spaceId, parentId, onClose }: { spaceId: string; parentId: string | null; onClose: () => void }) {
  const [name, setName] = useState("New folder");
  const invalidate = useInvalidateFiles();
  const navigate = useNavigate();
  const problem = nameProblem(name);
  const create = useMutation({
    mutationFn: () => api.post<{ node: FileNode }>("/api/folders", { spaceId, parentId, name }),
    onSuccess: (r) => {
      invalidate();
      toast.success(`Created “${r.node.name}”`, { action: { label: "Open", onClick: () => navigate(`/f/${r.node.id}`) } });
      onClose();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="New folder"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="new-folder" disabled={!!problem} loading={create.isPending}>
            Create
          </Button>
        </>
      }
    >
      <form id="new-folder" onSubmit={(e) => (e.preventDefault(), !problem && create.mutate())}>
        <Field label="Folder name" htmlFor="folder-name" error={problem ?? (create.error ? errorMessage(create.error) : null)}>
          <Input id="folder-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus onFocus={(e) => e.target.select()} />
        </Field>
      </form>
    </Dialog>
  );
}

export interface FileBrowserProps {
  spaceId: string;
  folderId: string | null;
  canWrite: boolean;
  header?: ReactNode;
  emptyTitle?: string;
}

export function FileBrowser({ spaceId, folderId, canWrite, header, emptyTitle }: FileBrowserProps) {
  const navigate = useNavigate();
  const invalidate = useInvalidateFiles();
  const [sort, setSort] = useStoredState<SortKey>("fm.sort", "name");
  const [order, setOrder] = useStoredState<"asc" | "desc">("fm.order", "asc");
  const [view, setView] = useStoredState<"list" | "grid">("fm.view", "list");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [newFolder, setNewFolder] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const dragDepth = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const listing = useQuery({
    queryKey: ["children", spaceId, folderId, sort, order],
    queryFn: () => api.get<Listing>(folderId ? `/api/nodes/${folderId}/children` : `/api/spaces/${spaceId}/children`, { query: { sort, order, limit: 1000 } }),
  });
  const items = useMemo(() => {
    const list = [...(listing.data?.items ?? [])];
    // Folders first regardless of server ordering.
    return [...list.filter((n) => n.kind === "folder"), ...list.filter((n) => n.kind === "file")];
  }, [listing.data]);
  const actions = useNodeActions({ onTrashed: () => setSelected(new Set()) });
  useEffect(() => setSelected(new Set()), [spaceId, folderId]);
  const selectedNodes = items.filter((n) => selected.has(n.id));

  const onRowClick = (e: React.MouseEvent, node: FileNode) => {
    const next = new Set(e.metaKey || e.ctrlKey ? selected : []);
    if (e.shiftKey && anchor) {
      const a = items.findIndex((n) => n.id === anchor);
      const b = items.findIndex((n) => n.id === node.id);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) next.add(items[i]!.id);
    } else if ((e.metaKey || e.ctrlKey) && selected.has(node.id)) next.delete(node.id);
    else next.add(node.id);
    if (!e.shiftKey) setAnchor(node.id);
    setSelected(next);
  };
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
    setAnchor(id);
  };
  const open = (n: FileNode) => navigate(`/f/${n.id}`);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement) return;
    if ((e.key === "a" || e.key === "A") && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      setSelected(new Set(items.map((n) => n.id)));
    } else if (e.key === "Escape") setSelected(new Set());
    else if ((e.key === "Delete" || e.key === "Backspace") && selectedNodes.length && selectedNodes.every((n) => n.access === "write" || n.access === "manage")) {
      e.preventDefault();
      actions.open({ type: "trash", nodes: selectedNodes });
    } else if (e.key === "F2" && selectedNodes.length === 1 && (selectedNodes[0]!.access === "write" || selectedNodes[0]!.access === "manage")) {
      actions.open({ type: "rename", node: selectedNodes[0]! });
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const rows = Array.from((e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>("[data-row]"));
      const idx = rows.indexOf(document.activeElement as HTMLElement);
      const next = rows[Math.max(0, Math.min(rows.length - 1, idx + (e.key === "ArrowDown" ? 1 : -1)))];
      if (next) {
        e.preventDefault();
        next.focus();
      }
    }
  };

  const uploadTo = async (dt: DataTransfer, parentId: string | null) => {
    const files = await filesFromDataTransfer(dt);
    if (files.length) await enqueueUploads(files, { spaceId, parentId });
  };
  const moveTo = async (ids: string[], target: FileNode) => {
    const nodes = items.filter((n) => ids.includes(n.id) && n.id !== target.id);
    if (!nodes.length) return;
    let failed = "";
    for (const n of nodes) {
      try {
        await api.post(`/api/nodes/${n.id}/move`, { targetSpaceId: target.spaceId, targetParentId: target.id });
      } catch (e) {
        failed = errorMessage(e);
      }
    }
    invalidate();
    if (failed) toast.error(failed);
    else toast.success(`Moved ${pluralize(nodes.length, "item")} to “${target.name}”`);
  };

  const rowDnd = (node: FileNode) => ({
    draggable: node.access === "write" || node.access === "manage",
    onDragStart: (e: React.DragEvent) => {
      const ids = selected.has(node.id) ? [...selected] : [node.id];
      e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(ids));
      e.dataTransfer.effectAllowed = "move";
    },
    ...(node.kind === "folder" && canWrite
      ? {
          onDragOver: (e: React.DragEvent) => {
            e.preventDefault();
            e.stopPropagation();
            setDropTarget(node.id);
          },
          onDragLeave: () => setDropTarget((t) => (t === node.id ? null : t)),
          onDrop: (e: React.DragEvent) => {
            e.preventDefault();
            e.stopPropagation();
            setDropTarget(null);
            setDragOver(false);
            dragDepth.current = 0;
            const internal = e.dataTransfer.getData(DRAG_TYPE);
            if (internal) void moveTo(JSON.parse(internal), node);
            else void uploadTo(e.dataTransfer, node.id);
          },
        }
      : {}),
  });

  const sortHeader = (k: SortKey, children: ReactNode, className?: string) => (
    <th className={cn("px-3 py-2 text-left font-medium", className)} aria-sort={sort === k ? (order === "asc" ? "ascending" : "descending") : "none"}>
      <button
        className="inline-flex items-center gap-1 hover:text-fg"
        onClick={() => {
          if (sort === k) setOrder(order === "asc" ? "desc" : "asc");
          else {
            setSort(k);
            setOrder(k === "name" ? "asc" : "desc");
          }
        }}
      >
        {children}
        {sort === k && (order === "asc" ? <ArrowUp className="size-3.5" /> : <ArrowDown className="size-3.5" />)}
      </button>
    </th>
  );

  const rowMenu = (node: FileNode) => (
    <RMenu.Root>
      <RMenu.Trigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label={`Actions for ${node.name}`} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <MoreHorizontal />
        </Button>
      </RMenu.Trigger>
      <RMenu.Portal>
        <RMenu.Content align="end" sideOffset={4} className="z-50 min-w-52 rounded-xl border border-line bg-panel p-1 shadow-pop" onClick={(e) => e.stopPropagation()}>
          {renderMenuItems(actions.itemsFor(selected.has(node.id) && selected.size > 1 ? selectedNodes : [node]), "dropdown")}
        </RMenu.Content>
      </RMenu.Portal>
    </RMenu.Root>
  );

  const withContext = (node: FileNode, children: ReactNode) => (
    <RContext.Root
      key={node.id}
      onOpenChange={(o) => {
        if (o && !selected.has(node.id)) setSelected(new Set([node.id]));
      }}
    >
      <RContext.Trigger asChild>{children}</RContext.Trigger>
      <RContext.Portal>
        <RContext.Content className="z-50 min-w-52 rounded-xl border border-line bg-panel p-1 shadow-pop">
          {renderMenuItems(actions.itemsFor(selected.has(node.id) && selected.size > 1 ? selectedNodes : [node]), "context")}
        </RContext.Content>
      </RContext.Portal>
    </RContext.Root>
  );

  return (
    <div
      className="relative flex min-h-full flex-col"
      onDragEnter={(e) => {
        if (!canWrite || !e.dataTransfer.types.includes("Files")) return;
        dragDepth.current++;
        setDragOver(true);
      }}
      onDragLeave={() => {
        if (!canWrite) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragOver(false);
      }}
      onDragOver={(e) => {
        if (canWrite && e.dataTransfer.types.includes("Files")) e.preventDefault();
      }}
      onDrop={(e) => {
        if (!canWrite) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragOver(false);
        if (e.dataTransfer.types.includes("Files")) void uploadTo(e.dataTransfer, folderId);
      }}
    >
      <div className="sticky top-0 z-10 border-b border-line bg-panel/95 px-4 pt-3 pb-2 backdrop-blur sm:px-6">
        {header}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {selected.size > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 rounded-lg bg-selected px-2 py-1">
              <Button size="icon-sm" variant="ghost" aria-label="Clear selection" onClick={() => setSelected(new Set())}>
                <X />
              </Button>
              <span className="mr-1 text-sm font-medium">{selected.size} selected</span>
              {actions.itemsFor(selectedNodes).filter((a) => a.key !== "open").map((a) => (
                <Button key={a.key} size="sm" variant="ghost" onClick={a.run} className={cn(a.danger && "text-danger")}>
                  {a.icon}
                  <span className="hidden sm:inline">{a.label.replace("…", "")}</span>
                </Button>
              ))}
            </div>
          ) : canWrite ? (
            <>
              <Button size="sm" variant="primary" onClick={() => fileInput.current?.click()}>
                <Upload /> Upload files
              </Button>
              <Button size="sm" onClick={() => folderInput.current?.click()}>
                <FolderUp /> Upload folder
              </Button>
              <Button size="sm" onClick={() => setNewFolder(true)}>
                <FolderPlus /> New folder
              </Button>
            </>
          ) : (
            <span className="text-sm text-muted">Read-only</span>
          )}
          <div className="ml-auto flex items-center gap-1">
            <select
              aria-label="Sort by"
              className="h-8 rounded-lg border border-line bg-panel px-2 text-[13px] sm:hidden"
              value={`${sort}:${order}`}
              onChange={(e) => {
                const [s, o] = e.target.value.split(":");
                setSort(s as SortKey);
                setOrder(o as "asc" | "desc");
              }}
            >
              <option value="name:asc">Name A–Z</option>
              <option value="name:desc">Name Z–A</option>
              <option value="updated:desc">Newest</option>
              <option value="updated:asc">Oldest</option>
              <option value="size:desc">Largest</option>
              <option value="size:asc">Smallest</option>
            </select>
            <div className="flex rounded-lg border border-line p-0.5" role="group" aria-label="View">
              <Tooltip content="List view">
                <button aria-label="List view" aria-pressed={view === "list"} className={cn("rounded-md p-1.5 text-muted", view === "list" && "bg-hover text-fg")} onClick={() => setView("list")}>
                  <List className="size-4" />
                </button>
              </Tooltip>
              <Tooltip content="Grid view">
                <button aria-label="Grid view" aria-pressed={view === "grid"} className={cn("rounded-md p-1.5 text-muted", view === "grid" && "bg-hover text-fg")} onClick={() => setView("grid")}>
                  <LayoutGrid className="size-4" />
                </button>
              </Tooltip>
            </div>
          </div>
        </div>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            void enqueueUploads(filesFromInput(e.target.files), { spaceId, parentId: folderId });
            e.target.value = "";
          }}
        />
        <input
          ref={folderInput}
          type="file"
          hidden
          {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
          onChange={(e) => {
            void enqueueUploads(filesFromInput(e.target.files), { spaceId, parentId: folderId });
            e.target.value = "";
          }}
        />
      </div>

      <div className="flex-1 px-2 pb-24 sm:px-4" onKeyDown={onKeyDown} onClick={(e) => e.target === e.currentTarget && setSelected(new Set())}>
        {listing.isLoading ? (
          <div className="space-y-2 p-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </div>
        ) : listing.isError ? (
          <ErrorState error={listing.error} retry={() => listing.refetch()} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={canWrite ? <UploadCloud /> : <FolderOpen />}
            title={emptyTitle ?? "This folder is empty"}
            action={
              canWrite && (
                <div className="flex gap-2">
                  <Button variant="primary" onClick={() => fileInput.current?.click()}>
                    <Upload /> Upload files
                  </Button>
                  <Button onClick={() => setNewFolder(true)}>
                    <FolderPlus /> New folder
                  </Button>
                </div>
              )
            }
          >
            {canWrite ? "Drag files or folders here, or use the buttons below." : "Nothing here yet."}
          </EmptyState>
        ) : view === "list" ? (
          <table className="w-full table-fixed border-separate border-spacing-0 text-sm" aria-label="Files" aria-multiselectable>
            <thead className="text-xs text-muted">
              <tr>
                <th className="w-9 px-2 py-2">
                  <input
                    type="checkbox"
                    aria-label="Select all"
                    className="accent-[var(--accent-solid)]"
                    checked={selected.size > 0 && selected.size === items.length}
                    ref={(el) => {
                      if (el) el.indeterminate = selected.size > 0 && selected.size < items.length;
                    }}
                    onChange={(e) => setSelected(e.target.checked ? new Set(items.map((n) => n.id)) : new Set())}
                  />
                </th>
                {sortHeader("name", "Name")}
                {sortHeader("updated", "Modified", "hidden w-36 md:table-cell")}
                <th className="hidden w-40 px-3 py-2 text-left font-medium lg:table-cell">Modified by</th>
                {sortHeader("size", "Size", "hidden w-24 sm:table-cell")}
                <th className="w-11" />
              </tr>
            </thead>
            <tbody>
              {items.map((n) => {
                const isSel = selected.has(n.id);
                return (
                  withContext(n,
                    <tr
                      data-row
                      tabIndex={0}
                      aria-selected={isSel}
                      onClick={(e) => onRowClick(e, n)}
                      onDoubleClick={() => open(n)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") open(n);
                        else if (e.key === " ") {
                          e.preventDefault();
                          toggle(n.id);
                        }
                      }}
                      {...rowDnd(n)}
                      className={cn(
                        "group cursor-default outline-none [&>td]:border-b [&>td]:border-line focus-visible:[&>td]:bg-hover",
                        isSel ? "[&>td]:bg-selected" : "hover:[&>td]:bg-subtle",
                        dropTarget === n.id && "[&>td]:bg-selected [&>td]:ring-1 [&>td]:ring-accent",
                      )}
                    >
                      <td className="px-2 py-1.5 first:rounded-l-lg">
                        <input
                          type="checkbox"
                          aria-label={`Select ${n.name}`}
                          className={cn("accent-[var(--accent-solid)] opacity-0 group-hover:opacity-100 focus:opacity-100", (isSel || selected.size > 0) && "opacity-100")}
                          checked={isSel}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => toggle(n.id)}
                        />
                      </td>
                      <td className="px-3 py-1.5">
                        <div className="flex min-w-0 items-center gap-3">
                          <FileIcon kind={n.kind} name={n.name} mimeType={n.mimeType} />
                          <a
                            href={`/f/${n.id}`}
                            className="truncate font-medium hover:underline"
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              if (e.metaKey || e.ctrlKey || e.shiftKey) onRowClick(e, n);
                              else open(n);
                            }}
                            tabIndex={-1}
                          >
                            {n.name}
                          </a>
                          <span className="hidden shrink-0 items-center gap-1 sm:flex">
                            <NodeBadges node={n} />
                          </span>
                        </div>
                      </td>
                      <td className="hidden px-3 py-1.5 text-muted md:table-cell" title={new Date(n.updatedAt).toLocaleString()}>
                        {formatRelative(n.updatedAt)}
                      </td>
                      <td className="hidden truncate px-3 py-1.5 text-muted lg:table-cell">{n.updatedBy?.name ?? "—"}</td>
                      <td className="hidden px-3 py-1.5 text-muted sm:table-cell">{n.kind === "folder" ? (n.childCount !== null ? pluralize(n.childCount, "item") : "—") : formatBytes(n.size)}</td>
                      <td className="px-1 py-1.5 last:rounded-r-lg">
                        {rowMenu(n)}
                      </td>
                    </tr>
                  )
                );
              })}
            </tbody>
          </table>
        ) : (
          <div className="grid grid-cols-2 gap-3 pt-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6" role="listbox" aria-label="Files" aria-multiselectable>
            {items.map((n) => {
              const isSel = selected.has(n.id);
              const isImage = categorize(n.kind, n.name, n.mimeType) === "image";
              return (
                withContext(n,
                  <div
                    data-row
                    role="option"
                    tabIndex={0}
                    aria-selected={isSel}
                    onClick={(e) => onRowClick(e, n)}
                    onDoubleClick={() => open(n)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") open(n);
                      else if (e.key === " ") {
                        e.preventDefault();
                        toggle(n.id);
                      }
                    }}
                    {...rowDnd(n)}
                    className={cn(
                      "group relative flex flex-col overflow-hidden rounded-xl border border-line bg-panel outline-none hover:border-line-strong focus-visible:ring-2 focus-visible:ring-accent",
                      isSel && "border-accent ring-1 ring-accent",
                      dropTarget === n.id && "border-accent bg-selected",
                    )}
                  >
                    <div className="flex aspect-[4/3] items-center justify-center bg-subtle">
                      {isImage ? (
                        <img src={contentUrl(n.id, { versionId: n.currentVersion?.id, disposition: "inline" })} alt="" loading="lazy" className="h-full w-full object-cover" draggable={false} />
                      ) : (
                        <FileIcon kind={n.kind} name={n.name} mimeType={n.mimeType} className="size-12" />
                      )}
                    </div>
                    <div className="flex items-center gap-2 px-2.5 py-2">
                      <FileIcon kind={n.kind} name={n.name} mimeType={n.mimeType} className="size-4" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium" title={n.name}>
                          {n.name}
                        </div>
                        <div className="truncate text-[11px] text-muted">{n.kind === "folder" ? formatRelative(n.updatedAt) : `${formatBytes(n.size)} · ${formatRelative(n.updatedAt)}`}</div>
                      </div>
                      {rowMenu(n)}
                    </div>
                    <div className="absolute top-2 left-2 flex gap-1">
                      <NodeBadges node={n} />
                    </div>
                  </div>
                )
              );
            })}
          </div>
        )}
      </div>

      {dragOver && (
        <div className="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-2xl border-2 border-dashed border-accent bg-selected/70">
          <div className="flex flex-col items-center gap-2 text-accent">
            <UploadCloud className="size-10" />
            <span className="font-medium">Drop to upload here</span>
          </div>
        </div>
      )}
      {newFolder && <NewFolderDialog spaceId={spaceId} parentId={folderId} onClose={() => setNewFolder(false)} />}
      {actions.dialogs}
    </div>
  );
}
