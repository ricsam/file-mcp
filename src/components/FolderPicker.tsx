import { useQuery } from "@tanstack/react-query";
import { ChevronRight, HardDrive, Users } from "lucide-react";
import { useState } from "react";
import type { Listing, SpaceSummary } from "../../shared/types";
import { api } from "../lib/api";
import { cn } from "../lib/format";
import { useSpaces } from "../lib/queries";
import { FileIcon } from "./FileIcon";
import { Spinner } from "./ui";

export interface PickedFolder {
  spaceId: string;
  folderId: string | null;
  label: string;
}

/** Browse your spaces and pick a destination folder. Folders in `excludeIds` (and their subtrees) can't be entered. */
export function FolderPicker({ value, onChange, excludeIds = [], minAccess = "write" }: { value: PickedFolder | null; onChange: (v: PickedFolder) => void; excludeIds?: string[]; minAccess?: "write" }) {
  const spaces = useSpaces();
  const [trail, setTrail] = useState<{ space: SpaceSummary; folders: { id: string; name: string }[] } | null>(null);
  const currentFolder = trail?.folders[trail.folders.length - 1] ?? null;
  const listing = useQuery({
    queryKey: ["children", "picker", trail?.space.id, currentFolder?.id ?? null],
    enabled: !!trail,
    queryFn: () =>
      api.get<Listing>(currentFolder ? `/api/nodes/${currentFolder.id}/children` : `/api/spaces/${trail!.space.id}/children`, { query: { sort: "name", limit: 1000 } }),
  });
  void minAccess;
  const writable = (spaces.data ?? []).filter((s) => s.access === "write" || s.access === "manage");
  const select = (space: SpaceSummary, folders: { id: string; name: string }[]) => {
    setTrail({ space, folders });
    const last = folders[folders.length - 1];
    onChange({ spaceId: space.id, folderId: last?.id ?? null, label: [space.name, ...folders.map((f) => f.name)].join(" / ") });
  };
  return (
    <div className="overflow-hidden rounded-xl border border-line">
      <div className="flex flex-wrap items-center gap-1 border-b border-line bg-subtle px-3 py-2 text-sm">
        <button className="text-accent hover:underline" onClick={() => setTrail(null)}>
          Spaces
        </button>
        {trail && (
          <>
            <ChevronRight className="size-3.5 text-muted" />
            <button className="hover:underline" onClick={() => select(trail.space, [])}>
              {trail.space.name}
            </button>
            {trail.folders.map((f, i) => (
              <span key={f.id} className="flex items-center gap-1">
                <ChevronRight className="size-3.5 text-muted" />
                <button className="hover:underline" onClick={() => select(trail.space, trail.folders.slice(0, i + 1))}>
                  {f.name}
                </button>
              </span>
            ))}
          </>
        )}
      </div>
      <ul className="h-64 overflow-y-auto p-1" role="listbox" aria-label="Folders">
        {!trail &&
          (spaces.isLoading ? (
            <li className="p-4"><Spinner /></li>
          ) : (
            writable.map((s) => (
              <li key={s.id}>
                <button
                  className={cn("flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-hover", value?.spaceId === s.id && value.folderId === null && "bg-selected")}
                  onClick={() => select(s, [])}
                >
                  {s.kind === "personal" ? <HardDrive className="size-4 text-muted" /> : <Users className="size-4 text-muted" />}
                  <span className="flex-1">{s.name}</span>
                  <ChevronRight className="size-4 text-muted" />
                </button>
              </li>
            ))
          ))}
        {trail && listing.isLoading && <li className="p-4"><Spinner /></li>}
        {trail &&
          listing.data?.items
            .filter((n) => n.kind === "folder")
            .map((n) => {
              const excluded = excludeIds.includes(n.id);
              return (
                <li key={n.id}>
                  <button
                    disabled={excluded}
                    className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-hover disabled:opacity-40"
                    onClick={() => select(trail.space, [...trail.folders, { id: n.id, name: n.name }])}
                  >
                    <FileIcon kind="folder" name={n.name} mimeType={null} className="size-4" />
                    <span className="flex-1 truncate">{n.name}</span>
                    <ChevronRight className="size-4 text-muted" />
                  </button>
                </li>
              );
            })}
        {trail && listing.data && !listing.data.items.some((n) => n.kind === "folder") && <li className="p-4 text-center text-sm text-muted">No sub-folders</li>}
      </ul>
    </div>
  );
}
