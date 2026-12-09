import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Globe, Link2, Lock, Trash2, Users, UsersRound } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import type { FileNode, Group, Share, ShareRole, UserSummary, Visibility } from "../../shared/types";
import { api, contentUrl, errorMessage, archiveUrl } from "../lib/api";
import { cn } from "../lib/format";
import { useConfig, useInvalidateFiles, useMe } from "../lib/queries";
import { Avatar, Button, copyText, Dialog, Input, Select, Spinner } from "./ui";

type InheritedShare = Share & { fromNodeId: string; fromNodeName: string };

const VIS: { value: Visibility; label: string; desc: string; Icon: typeof Lock }[] = [
  { value: "private", label: "Private", desc: "Only people with access to this space and people it's shared with", Icon: Lock },
  { value: "internal", label: "Signed-in users", desc: "Anyone signed in to this instance can view", Icon: UsersRound },
  { value: "public", label: "Public", desc: "Anyone with the link can view, no sign-in needed", Icon: Globe },
];

export function VisibilityBadgeIcon({ v }: { v: Visibility }) {
  const item = VIS.find((x) => x.value === v)!;
  return <item.Icon className="size-3.5" />;
}

function PrincipalRow({ share, onRole, onRemove, inheritedFrom }: { share: Share; onRole?: (r: ShareRole) => void; onRemove?: () => void; inheritedFrom?: string }) {
  const p = share.principal;
  const name = p.type === "user" ? p.user.name : p.group.name;
  const sub = p.type === "user" ? (p.user.email ?? `@${p.user.handle}`) : `Group · ${p.group.slug}`;
  return (
    <li className="flex items-center gap-3 py-2">
      {p.type === "user" ? <Avatar name={name} /> : <span className="flex size-7 items-center justify-center rounded-full bg-subtle"><Users className="size-4 text-muted" /></span>}
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{name}</div>
        <div className="truncate text-xs text-muted">{inheritedFrom ? `Inherited from “${inheritedFrom}”` : sub}</div>
      </div>
      {onRole ? (
        <Select aria-label={`Role for ${name}`} value={share.role} onChange={(e) => onRole(e.target.value as ShareRole)} className="h-8 text-[13px]">
          <option value="viewer">Viewer</option>
          <option value="editor">Editor</option>
        </Select>
      ) : (
        <span className="text-xs text-muted">{share.role === "editor" ? "Editor" : "Viewer"}</span>
      )}
      {onRemove && (
        <Button size="icon-sm" variant="ghost" aria-label={`Remove ${name}`} onClick={onRemove}>
          <Trash2 />
        </Button>
      )}
    </li>
  );
}

type Candidate = { type: "user"; user: UserSummary } | { type: "group"; group: Group };

export function ShareDialog({ node, open, onOpenChange }: { node: FileNode; open: boolean; onOpenChange: (o: boolean) => void }) {
  const me = useMe();
  const config = useConfig().data;
  const qc = useQueryClient();
  const invalidate = useInvalidateFiles();
  const canManage = node.access === "manage";
  const shares = useQuery({
    queryKey: ["shares", node.id],
    enabled: open && canManage,
    queryFn: () => api.get<{ shares: Share[]; inherited: InheritedShare[] }>(`/api/nodes/${node.id}/shares`),
  });
  const [q, setQ] = useState("");
  const [role, setRole] = useState<ShareRole>("viewer");
  const users = useQuery({
    queryKey: ["users", q],
    enabled: open && q.trim().length >= 1,
    queryFn: () => api.get<{ users: UserSummary[] }>("/api/users", { query: { q: q.trim(), limit: 8 } }).then((r) => r.users),
  });
  const allGroups = useQuery({
    queryKey: ["groups", "all"],
    enabled: open && me.user.role === "admin",
    queryFn: () => api.get<{ groups: Group[] }>("/api/groups", { query: { all: 1 } }).then((r) => r.groups),
  });
  const groups = me.user.role === "admin" && allGroups.data ? allGroups.data : me.groups;
  const ql = q.trim().toLowerCase();
  const candidates: Candidate[] = ql
    ? [
        ...(users.data ?? []).filter((u) => u.id !== me.user.id).map((user) => ({ type: "user" as const, user })),
        ...groups.filter((g) => g.name.toLowerCase().includes(ql) || g.slug.includes(ql)).slice(0, 5).map((group) => ({ type: "group" as const, group })),
      ]
    : [];
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["shares", node.id] });
    invalidate();
  };
  const add = useMutation({
    mutationFn: (c: Candidate) =>
      api.post<Share>(`/api/nodes/${node.id}/shares`, { principalType: c.type, principalId: c.type === "user" ? c.user.id : c.group.id, role }),
    onSuccess: () => {
      setQ("");
      refresh();
      toast.success("Shared");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const update = useMutation({
    mutationFn: ({ id, role }: { id: string; role: ShareRole }) => api.patch(`/api/shares/${id}`, { role }),
    onSuccess: refresh,
    onError: (e) => toast.error(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/api/shares/${id}`),
    onSuccess: refresh,
    onError: (e) => toast.error(errorMessage(e)),
  });
  const [visibility, setVisibility] = useState<Visibility>(node.visibility);
  const setVis = useMutation({
    mutationFn: (v: Visibility) => api.patch<{ node: FileNode }>(`/api/nodes/${node.id}`, { visibility: v }),
    onMutate: (v) => setVisibility(v),
    onSuccess: (r) => {
      setVisibility(r.node.visibility);
      invalidate();
      toast.success("Visibility updated");
    },
    onError: (e) => {
      setVisibility(node.visibility);
      toast.error(errorMessage(e));
    },
  });
  const origin = window.location.origin;
  const inheritedVis = node.effectiveVisibility !== node.visibility && node.effectiveVisibility !== "private";
  const effective = visibility === "private" && inheritedVis ? node.effectiveVisibility : visibility;
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={`Share “${node.name}”`} className="max-w-xl">
      <div className="space-y-6">
        {canManage ? (
          <section>
            <div className="relative">
              <div className="flex gap-2">
                <Input placeholder="Add people or groups by name or email" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Add people or groups" autoFocus />
                <Select aria-label="Role for new share" value={role} onChange={(e) => setRole(e.target.value as ShareRole)}>
                  <option value="viewer">Viewer</option>
                  <option value="editor">Editor</option>
                </Select>
              </div>
              {ql && (
                <ul className="absolute inset-x-0 top-11 z-10 max-h-64 overflow-y-auto rounded-xl border border-line bg-panel p-1 shadow-pop" role="listbox">
                  {users.isLoading && <li className="p-3"><Spinner className="size-4" /></li>}
                  {candidates.map((c) => (
                    <li key={c.type + (c.type === "user" ? c.user.id : c.group.id)}>
                      <button className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left hover:bg-hover" onClick={() => add.mutate(c)}>
                        {c.type === "user" ? <Avatar name={c.user.name} /> : <span className="flex size-7 items-center justify-center rounded-full bg-subtle"><Users className="size-4 text-muted" /></span>}
                        <span className="min-w-0">
                          <span className="block truncate text-sm">{c.type === "user" ? c.user.name : c.group.name}</span>
                          <span className="block truncate text-xs text-muted">{c.type === "user" ? (c.user.email ?? `@${c.user.handle}`) : `Group · ${c.group.memberCount} members`}</span>
                        </span>
                      </button>
                    </li>
                  ))}
                  {!users.isLoading && candidates.length === 0 && <li className="p-3 text-sm text-muted">No matching people or groups</li>}
                </ul>
              )}
            </div>
            <h3 className="mt-5 text-xs font-semibold tracking-wide text-muted uppercase">People and groups with access</h3>
            {shares.isLoading ? (
              <Spinner className="mt-3 size-4" />
            ) : (
              <ul className="divide-y divide-line">
                {shares.data?.shares.map((s) => (
                  <PrincipalRow key={s.id} share={s} onRole={(r) => update.mutate({ id: s.id, role: r })} onRemove={() => remove.mutate(s.id)} />
                ))}
                {shares.data?.inherited.map((s) => <PrincipalRow key={`i${s.id}`} share={s} inheritedFrom={s.fromNodeName} />)}
                {shares.data && shares.data.shares.length === 0 && shares.data.inherited.length === 0 && (
                  <li className="py-3 text-sm text-muted">Not shared with anyone yet. Members of the space always have access.</li>
                )}
              </ul>
            )}
          </section>
        ) : (
          <p className="rounded-lg bg-subtle p-3 text-sm text-muted">You can copy links to this item, but only people who manage it can change sharing.</p>
        )}
        <section>
          <h3 className="mb-2 text-xs font-semibold tracking-wide text-muted uppercase">General access</h3>
          <div className="space-y-1.5" role="radiogroup" aria-label="Visibility">
            {VIS.map((v) => {
              const disabled = !canManage || (v.value === "public" && config?.allowPublicSharing === false);
              return (
                <label
                  key={v.value}
                  className={cn(
                    "flex cursor-pointer items-start gap-3 rounded-xl border border-line p-3 hover:bg-hover",
                    visibility === v.value && "border-accent bg-selected/50",
                    disabled && "cursor-not-allowed opacity-60 hover:bg-transparent",
                  )}
                >
                  <input type="radio" name="visibility" className="mt-1 accent-[var(--accent-solid)]" checked={visibility === v.value} disabled={disabled || setVis.isPending} onChange={() => setVis.mutate(v.value)} />
                  <v.Icon className="mt-0.5 size-4 text-muted" />
                  <span>
                    <span className="block text-sm font-medium">{v.label}</span>
                    <span className="block text-xs text-muted">
                      {v.value === "public" && config?.allowPublicSharing === false ? "Public sharing is turned off by the administrator" : v.desc}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
          {inheritedVis && (
            <p className="mt-2 text-xs text-muted">
              A parent folder makes this item {node.effectiveVisibility === "public" ? "public" : "visible to all signed-in users"}; it can't be narrower than its parent.
            </p>
          )}
        </section>
        <section className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => copyText(`${origin}/f/${node.id}`, "App link copied")}>
            <Link2 /> Copy link
          </Button>
          {effective === "public" && (
            <Button size="sm" onClick={() => copyText(`${origin}/p/${node.id}`, "Public link copied")}>
              <Globe /> Copy public link
            </Button>
          )}
          <Button size="sm" onClick={() => copyText(origin + (node.kind === "file" ? contentUrl(node.id, { disposition: "attachment" }) : archiveUrl(node.id)), "Download link copied")}>
            <Download /> Copy download link
          </Button>
        </section>
      </div>
    </Dialog>
  );
}
