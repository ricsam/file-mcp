import { useMutation } from "@tanstack/react-query";
import { Copy, Download, ExternalLink, FolderInput, History, Pencil, Share2, Trash2, Eye } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { nameProblem } from "../../shared/names";
import type { FileNode } from "../../shared/types";
import { api, archiveUrl, contentUrl, errorMessage } from "../lib/api";
import { useInvalidateFiles } from "../lib/queries";
import { FolderPicker, type PickedFolder } from "./FolderPicker";
import { ShareDialog } from "./ShareDialog";
import { Button, ConfirmDialog, Dialog, Field, Input } from "./ui";

export interface ActionItem {
  key: string;
  label: string;
  icon: ReactNode;
  run: () => void;
  danger?: boolean;
  separatorBefore?: boolean;
  /** Shown disabled with this explanation. */
  disabledReason?: string;
}

const atLeast = (a: FileNode["access"], min: "view" | "read" | "write" | "manage") => ["none", "view", "read", "write", "manage"].indexOf(a) >= ["none", "view", "read", "write", "manage"].indexOf(min);

export function download(node: FileNode) {
  const a = document.createElement("a");
  a.href = node.kind === "file" ? contentUrl(node.id, { versionId: node.currentVersion?.id, disposition: "attachment" }) : archiveUrl(node.id);
  a.download = node.kind === "file" ? node.name : `${node.name}.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

type DialogState =
  | { type: "rename"; node: FileNode }
  | { type: "move" | "copy"; nodes: FileNode[] }
  | { type: "share"; node: FileNode }
  | { type: "trash"; nodes: FileNode[] }
  | null;

export function RenameDialog({ node, onClose }: { node: FileNode; onClose: () => void }) {
  const [name, setName] = useState(node.name);
  const invalidate = useInvalidateFiles();
  const problem = name === node.name ? null : nameProblem(name);
  const rename = useMutation({
    mutationFn: () => api.patch<{ node: FileNode }>(`/api/nodes/${node.id}`, { name }),
    onSuccess: () => {
      invalidate();
      toast.success("Renamed");
      onClose();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Rename ${node.kind}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" form="rename-form" type="submit" disabled={!!problem || name === node.name} loading={rename.isPending}>
            Rename
          </Button>
        </>
      }
    >
      <form
        id="rename-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem && name !== node.name) rename.mutate();
        }}
      >
        <Field label="Name" htmlFor="rename-input" error={problem ?? (rename.error ? errorMessage(rename.error) : null)}>
          <Input
            id="rename-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
            onFocus={(e) => {
              const dot = node.kind === "file" ? node.name.lastIndexOf(".") : -1;
              e.target.setSelectionRange(0, dot > 0 ? dot : node.name.length);
            }}
          />
        </Field>
      </form>
    </Dialog>
  );
}

function MoveCopyDialog({ mode, nodes, onClose }: { mode: "move" | "copy"; nodes: FileNode[]; onClose: () => void }) {
  const [dest, setDest] = useState<PickedFolder | null>(null);
  const invalidate = useInvalidateFiles();
  const run = useMutation({
    mutationFn: async () => {
      let failed = 0;
      let lastError = "";
      for (const n of nodes) {
        try {
          await api.post(`/api/nodes/${n.id}/${mode}`, { targetSpaceId: dest!.spaceId, targetParentId: dest!.folderId, onConflict: "rename" });
        } catch (e) {
          failed++;
          lastError = errorMessage(e);
        }
      }
      if (failed) throw new Error(failed === nodes.length ? lastError : `${failed} of ${nodes.length} failed: ${lastError}`);
    },
    onSuccess: () => {
      invalidate();
      toast.success(`${mode === "move" ? "Moved" : "Copied"} to ${dest!.label}`);
      onClose();
    },
    onError: (e) => {
      invalidate();
      toast.error(errorMessage(e));
    },
  });
  const sameLocation = mode === "move" && dest && nodes.every((n) => n.spaceId === dest.spaceId && n.parentId === dest.folderId);
  const title = `${mode === "move" ? "Move" : "Copy"} ${nodes.length === 1 ? `“${nodes[0]!.name}”` : `${nodes.length} items`}`;
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={title}
      description="Choose a destination folder."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!dest || !!sameLocation} loading={run.isPending} onClick={() => run.mutate()}>
            {mode === "move" ? "Move here" : "Copy here"}
          </Button>
        </>
      }
    >
      <FolderPicker value={dest} onChange={setDest} excludeIds={mode === "move" ? nodes.map((n) => n.id) : []} />
      <p className="mt-2 truncate text-xs text-muted">{dest ? `Destination: ${dest.label}` : "No destination selected"}</p>
    </Dialog>
  );
}

/** Node actions shared by the browser rows, context menu and file view. */
export const PARENT_LOCKED = "Shared with you on its own: only its owner can move it or move it to trash";

export function useNodeActions(opts: { onTrashed?: (nodes: FileNode[]) => void } = {}) {
  const [dialog, setDialog] = useState<DialogState>(null);
  const navigate = useNavigate();
  const invalidate = useInvalidateFiles();
  const close = () => setDialog(null);

  const itemsFor = (nodes: FileNode[], o: { parentLocked?: boolean } = {}): ActionItem[] => {
    const list = itemsForRaw(nodes);
    if (!o.parentLocked) return list;
    return list.map((a) => (a.key === "move" || a.key === "trash" ? { ...a, disabledReason: PARENT_LOCKED } : a));
  };
  const itemsForRaw = (nodes: FileNode[]): ActionItem[] => {
    if (nodes.length === 0) return [];
    if (nodes.length > 1) {
      const all = (min: "write" | "manage" | "view") => nodes.every((n) => atLeast(n.access, min));
      const list: ActionItem[] = [{ key: "download", label: "Download", icon: <Download />, run: () => nodes.forEach(download) }];
      if (all("write")) list.push({ key: "move", label: "Move…", icon: <FolderInput />, run: () => setDialog({ type: "move", nodes }) });
      list.push({ key: "copy", label: "Copy…", icon: <Copy />, run: () => setDialog({ type: "copy", nodes }) });
      if (all("write")) list.push({ key: "trash", label: "Move to trash", icon: <Trash2 />, danger: true, separatorBefore: true, run: () => setDialog({ type: "trash", nodes }) });
      return list;
    }
    const n = nodes[0]!;
    const list: ActionItem[] = [{ key: "open", label: "Open", icon: <ExternalLink />, run: () => navigate(`/f/${n.id}`) }];
    list.push({ key: "download", label: n.kind === "folder" ? "Download as ZIP" : "Download", icon: <Download />, run: () => download(n) });
    if (atLeast(n.access, "write")) {
      list.push({ key: "rename", label: "Rename", icon: <Pencil />, separatorBefore: true, run: () => setDialog({ type: "rename", node: n }) });
      list.push({ key: "move", label: "Move…", icon: <FolderInput />, run: () => setDialog({ type: "move", nodes: [n] }) });
    }
    list.push({ key: "copy", label: "Copy…", icon: <Copy />, separatorBefore: !atLeast(n.access, "write"), run: () => setDialog({ type: "copy", nodes: [n] }) });
    list.push({ key: "share", label: atLeast(n.access, "manage") ? "Share…" : "Copy links…", icon: <Share2 />, separatorBefore: true, run: () => setDialog({ type: "share", node: n }) });
    if (atLeast(n.access, "manage")) list.push({ key: "visibility", label: "Visibility…", icon: <Eye />, run: () => setDialog({ type: "share", node: n }) });
    if (n.kind === "file" && atLeast(n.access, "read")) list.push({ key: "history", label: "Version history", icon: <History />, run: () => navigate(`/f/${n.id}?panel=versions`) });
    if (atLeast(n.access, "write")) list.push({ key: "trash", label: "Move to trash", icon: <Trash2 />, danger: true, separatorBefore: true, run: () => setDialog({ type: "trash", nodes: [n] }) });
    return list;
  };

  const trashNodes = async (nodes: FileNode[]) => {
    let failed = 0;
    let lastError = "";
    for (const n of nodes) {
      try {
        await api.del(`/api/nodes/${n.id}`);
      } catch (e) {
        failed++;
        lastError = errorMessage(e);
      }
    }
    invalidate();
    if (failed) throw new Error(lastError);
    toast.success(nodes.length === 1 ? `Moved “${nodes[0]!.name}” to trash` : `Moved ${nodes.length} items to trash`, {
      action: { label: "Open trash", onClick: () => navigate("/trash") },
    });
    opts.onTrashed?.(nodes);
  };

  const dialogs = (
    <>
      {dialog?.type === "rename" && <RenameDialog node={dialog.node} onClose={close} />}
      {(dialog?.type === "move" || dialog?.type === "copy") && <MoveCopyDialog mode={dialog.type} nodes={dialog.nodes} onClose={close} />}
      {dialog?.type === "share" && <ShareDialog node={dialog.node} open onOpenChange={(o) => !o && close()} />}
      {dialog?.type === "trash" && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && close()}
          title={dialog.nodes.length === 1 ? `Move “${dialog.nodes[0]!.name}” to trash?` : `Move ${dialog.nodes.length} items to trash?`}
          confirmLabel="Move to trash"
          danger
          onConfirm={() => trashNodes(dialog.nodes)}
        >
          Items in trash can be restored until they are purged.
        </ConfirmDialog>
      )}
    </>
  );
  return { itemsFor, dialogs, open: setDialog, trashNodes };
}
