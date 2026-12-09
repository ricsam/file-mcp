import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderClosed, Plus, Trash2, UsersRound } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { slugify, slugProblem } from "../../shared/names";
import type { Group, GroupDetail, GroupRole, SpaceSummary, UserSummary } from "../../shared/types";
import { api, ApiError, errorMessage } from "../lib/api";
import { formatDate } from "../lib/format";
import { useConfig, useMe } from "../lib/queries";
import { Avatar, Badge, Button, Card, ConfirmDialog, Dialog, EmptyState, ErrorState, Field, Input, PageHeader, Select, Skeleton, Tabs, Textarea } from "../components/ui";
import { SpaceBrowser } from "./browse";

export function CreateGroupDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState("");
  const qc = useQueryClient();
  const navigate = useNavigate();
  const effectiveSlug = slugTouched ? slug : slugify(name);
  const problem = name.trim() ? slugProblem(effectiveSlug) : null;
  const create = useMutation({
    mutationFn: () => api.post<GroupDetail>("/api/groups", { name: name.trim(), slug: effectiveSlug, description }),
    onSuccess: (g) => {
      qc.invalidateQueries({ queryKey: ["me"] });
      qc.invalidateQueries({ queryKey: ["groups"] });
      qc.invalidateQueries({ queryKey: ["spaces"] });
      toast.success(`Created ${g.group.name}`);
      onClose();
      navigate(`/groups/${g.group.slug}`);
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Create group"
      description="A group has members and its own shared space. You become its admin."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="create-group" disabled={!name.trim() || !!problem} loading={create.isPending}>
            Create group
          </Button>
        </>
      }
    >
      <form id="create-group" className="space-y-3.5" onSubmit={(e) => (e.preventDefault(), name.trim() && !problem && create.mutate())}>
        <Field label="Name" htmlFor="g-name">
          <Input id="g-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder="Design team" />
        </Field>
        <Field label="Slug" htmlFor="g-slug" hint={`Used in paths like /groups/${effectiveSlug || "slug"}`} error={problem}>
          <Input id="g-slug" value={effectiveSlug} className="font-mono" onChange={(e) => (setSlugTouched(true), setSlug(e.target.value.toLowerCase()))} />
        </Field>
        <Field label="Description (optional)" htmlFor="g-desc">
          <Textarea id="g-desc" value={description} onChange={(e) => setDescription(e.target.value)} rows={2} />
        </Field>
        {create.error && <p className="text-sm text-danger">{errorMessage(create.error)}</p>}
      </form>
    </Dialog>
  );
}

export function GroupCard({ g }: { g: Group }) {
  return (
    <Link to={`/groups/${g.slug}`} className="flex gap-3 rounded-xl border border-line bg-panel p-4 hover:border-line-strong hover:bg-subtle">
      <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-selected text-accent">
        <UsersRound className="size-5" />
      </span>
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span className="truncate font-medium">{g.name}</span>
          {g.myRole && <Badge>{g.myRole}</Badge>}
        </div>
        <div className="truncate text-xs text-muted">
          {g.memberCount} {g.memberCount === 1 ? "member" : "members"} · /groups/{g.slug}
        </div>
        {g.description && <p className="mt-1 line-clamp-2 text-sm text-fg2">{g.description}</p>}
      </div>
    </Link>
  );
}

export function GroupsPage() {
  const me = useMe();
  const config = useConfig().data;
  const [creating, setCreating] = useState(false);
  const groups = useQuery({ queryKey: ["groups", "mine"], queryFn: () => api.get<{ groups: Group[] }>("/api/groups").then((r) => r.groups) });
  const canCreate = me.user.role === "admin" || config?.groupCreation === "everyone";
  return (
    <>
      <PageHeader
        title="Groups"
        description="Groups you belong to. Each group has its own space."
        actions={
          canCreate && (
            <Button variant="primary" onClick={() => setCreating(true)}>
              <Plus /> Create group
            </Button>
          )
        }
      />
      <div className="p-4 sm:p-6">
        {groups.isLoading ? (
          <Skeleton className="h-20 w-full" />
        ) : groups.isError ? (
          <ErrorState error={groups.error} />
        ) : groups.data!.length === 0 ? (
          <EmptyState icon={<UsersRound />} title="You're not in any groups">
            {canCreate ? "Create a group to share a space with others." : "Ask a group admin to add you."}
          </EmptyState>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {groups.data!.map((g) => (
              <GroupCard key={g.id} g={g} />
            ))}
          </div>
        )}
      </div>
      {creating && <CreateGroupDialog onClose={() => setCreating(false)} />}
    </>
  );
}

const ROLE_LABEL: Record<GroupRole, string> = { admin: "Admin", editor: "Editor", viewer: "Viewer" };

function AddMember({ detail }: { detail: GroupDetail }) {
  const [q, setQ] = useState("");
  const [role, setRole] = useState<GroupRole>("editor");
  const qc = useQueryClient();
  const users = useQuery({
    queryKey: ["users", q],
    enabled: q.trim().length > 0,
    queryFn: () => api.get<{ users: UserSummary[] }>("/api/users", { query: { q: q.trim(), limit: 8 } }).then((r) => r.users),
  });
  const memberIds = new Set(detail.members.map((m) => m.user.id));
  const add = useMutation({
    mutationFn: (u: UserSummary) => api.put(`/api/groups/${detail.group.id}/members/${u.id}`, { role }),
    onSuccess: (_, u) => {
      setQ("");
      qc.invalidateQueries({ queryKey: ["group"] });
      toast.success(`Added ${u.name}`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const candidates = (users.data ?? []).filter((u) => !memberIds.has(u.id));
  return (
    <div className="relative">
      <div className="flex gap-2">
        <Input placeholder="Add a member by name or email" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Add member" />
        <Select aria-label="Role for new member" value={role} onChange={(e) => setRole(e.target.value as GroupRole)}>
          <option value="viewer">Viewer</option>
          <option value="editor">Editor</option>
          <option value="admin">Admin</option>
        </Select>
      </div>
      {q.trim() && (
        <ul className="absolute inset-x-0 top-11 z-10 max-h-64 overflow-y-auto rounded-xl border border-line bg-panel p-1 shadow-pop">
          {candidates.map((u) => (
            <li key={u.id}>
              <button className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left hover:bg-hover" onClick={() => add.mutate(u)}>
                <Avatar name={u.name} />
                <span className="min-w-0">
                  <span className="block truncate text-sm">{u.name}</span>
                  <span className="block truncate text-xs text-muted">{u.email ?? `@${u.handle}`}</span>
                </span>
              </button>
            </li>
          ))}
          {users.data && candidates.length === 0 && <li className="p-3 text-sm text-muted">No matching users who aren't already members</li>}
        </ul>
      )}
    </div>
  );
}

function Members({ detail, canAdmin }: { detail: GroupDetail; canAdmin: boolean }) {
  const me = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [leaving, setLeaving] = useState<UserSummary | null>(null);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["group"] });
    qc.invalidateQueries({ queryKey: ["me"] });
  };
  const lastAdminMsg = (e: unknown) => (e instanceof ApiError && e.status === 409 ? "A group needs at least one admin. Make someone else an admin first." : errorMessage(e));
  const setRole = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: GroupRole }) => api.put(`/api/groups/${detail.group.id}/members/${userId}`, { role }),
    onSuccess: refresh,
    onError: (e) => toast.error(lastAdminMsg(e)),
  });
  return (
    <div className="space-y-4">
      {canAdmin && <AddMember detail={detail} />}
      <ul className="divide-y divide-line rounded-xl border border-line bg-panel">
        {detail.members.map((m) => {
          const self = m.user.id === me.user.id;
          return (
            <li key={m.user.id} className="flex items-center gap-3 px-4 py-2.5">
              <Avatar name={m.user.name} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium">
                  {m.user.name} {self && <span className="text-muted">(you)</span>}
                </div>
                <div className="truncate text-xs text-muted">
                  {m.user.email ?? `@${m.user.handle}`} · added {formatDate(m.addedAt)}
                </div>
              </div>
              {canAdmin ? (
                <Select aria-label={`Role of ${m.user.name}`} className="h-8 text-[13px]" value={m.role} onChange={(e) => setRole.mutate({ userId: m.user.id, role: e.target.value as GroupRole })}>
                  <option value="viewer">Viewer</option>
                  <option value="editor">Editor</option>
                  <option value="admin">Admin</option>
                </Select>
              ) : (
                <Badge>{ROLE_LABEL[m.role]}</Badge>
              )}
              {(canAdmin || self) && (
                <Button size="sm" variant="ghost" className="text-danger" onClick={() => setLeaving(m.user)} aria-label={self ? "Leave group" : `Remove ${m.user.name}`}>
                  {self ? "Leave" : "Remove"}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {leaving && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setLeaving(null)}
          title={leaving.id === me.user.id ? `Leave ${detail.group.name}?` : `Remove ${leaving.name}?`}
          danger
          confirmLabel={leaving.id === me.user.id ? "Leave group" : "Remove"}
          onConfirm={async () => {
            try {
              await api.del(`/api/groups/${detail.group.id}/members/${leaving.id}`);
            } catch (e) {
              throw new Error(lastAdminMsg(e));
            }
            refresh();
            if (leaving.id === me.user.id) navigate("/groups");
          }}
        >
          {leaving.id === me.user.id ? "You'll lose access to the group's space unless items are shared with you." : "They'll lose access to the group's space."}
        </ConfirmDialog>
      )}
    </div>
  );
}

function GroupSettings({ detail }: { detail: GroupDetail }) {
  const me = useMe();
  const g = detail.group;
  const [form, setForm] = useState({ name: g.name, slug: g.slug, description: g.description });
  useEffect(() => setForm({ name: g.name, slug: g.slug, description: g.description }), [g]);
  const [deleting, setDeleting] = useState(false);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const problem = slugProblem(form.slug);
  const save = useMutation({
    mutationFn: () => api.patch<Group>(`/api/groups/${g.id}`, form),
    onSuccess: (ng) => {
      qc.invalidateQueries({ queryKey: ["group"] });
      qc.invalidateQueries({ queryKey: ["me"] });
      qc.invalidateQueries({ queryKey: ["spaces"] });
      toast.success("Group saved");
      if (ng.slug !== g.slug) navigate(`/groups/${ng.slug}?tab=settings`, { replace: true });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <div className="max-w-xl space-y-6">
      <Card title="Group details">
        <form className="space-y-3.5" onSubmit={(e) => (e.preventDefault(), !problem && save.mutate())}>
          <Field label="Name" htmlFor="gs-name">
            <Input id="gs-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="Slug" htmlFor="gs-slug" error={problem} hint="Changing the slug changes the group's paths for the CLI and MCP tools.">
            <Input id="gs-slug" className="font-mono" value={form.slug} onChange={(e) => setForm({ ...form, slug: e.target.value.toLowerCase() })} />
          </Field>
          <Field label="Description" htmlFor="gs-desc">
            <Textarea id="gs-desc" rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </Field>
          <Button type="submit" variant="primary" loading={save.isPending} disabled={!form.name.trim() || !!problem}>
            Save
          </Button>
        </form>
      </Card>
      {me.user.role === "admin" && (
        <Card title="Delete group" description="Permanently deletes the group, its space, all files and versions.">
          <Button variant="danger" onClick={() => setDeleting(true)}>
            <Trash2 /> Delete group
          </Button>
        </Card>
      )}
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${g.name}?`}
        danger
        confirmLabel="Delete group forever"
        confirmText={g.slug}
        onConfirm={async () => {
          await api.del(`/api/groups/${g.id}`, { confirm: g.slug });
          qc.invalidateQueries({ queryKey: ["me"] });
          qc.invalidateQueries({ queryKey: ["spaces"] });
          qc.invalidateQueries({ queryKey: ["groups"] });
          toast.success(`Deleted ${g.name}`);
          navigate("/groups");
        }}
      >
        This permanently deletes the group, its members list, its space and every file and version in it.
      </ConfirmDialog>
    </div>
  );
}

export function GroupPage() {
  const { slug } = useParams();
  const me = useMe();
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") ?? "files";
  const detail = useQuery({ queryKey: ["group", slug], queryFn: () => api.get<GroupDetail>(`/api/groups/${slug}`) });
  const g = detail.data?.group;
  const space = useQuery({ queryKey: ["spaces", g?.spaceId], enabled: !!g && !!g.myRole, queryFn: () => api.get<SpaceSummary>(`/api/spaces/${g!.spaceId}`), retry: false });
  if (detail.isLoading) return <Skeleton className="m-6 h-10 w-64" />;
  if (detail.isError)
    return detail.error instanceof ApiError && detail.error.status === 404 ? <EmptyState title="Group not found">It doesn't exist or you're not a member.</EmptyState> : <ErrorState error={detail.error} />;
  const d = detail.data!;
  const canAdmin = d.group.myRole === "admin" || me.user.role === "admin";
  return (
    <div className="flex min-h-full flex-col">
      <div className="border-b border-line bg-panel px-4 pt-4 sm:px-6">
        <div className="flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-xl bg-selected text-accent">
            <UsersRound className="size-5" />
          </span>
          <div className="min-w-0">
            <h1 className="truncate text-xl font-semibold tracking-tight">{d.group.name}</h1>
            <p className="truncate text-sm text-muted">{d.group.description || `${d.members.length} members`}</p>
          </div>
          {d.group.myRole && <Badge className="ml-auto">{ROLE_LABEL[d.group.myRole]}</Badge>}
        </div>
        <div className="mt-3">
          <Tabs
            value={tab}
            onValueChange={(v) => setParams(v === "files" ? {} : { tab: v }, { replace: true })}
            tabs={[
              { value: "files", label: "Files" },
              { value: "members", label: `Members (${d.members.length})` },
              ...(canAdmin ? [{ value: "settings", label: "Settings" }] : []),
            ]}
          >
            <span />
          </Tabs>
        </div>
      </div>
      {tab === "files" &&
        (d.group.myRole ? (
          space.data ? (
            <SpaceBrowser space={space.data} header={<div className="flex items-center gap-2 text-sm text-muted"><FolderClosed className="size-4" />/groups/{d.group.slug}</div>} />
          ) : space.isError ? (
            <ErrorState error={space.error} />
          ) : (
            <Skeleton className="m-6 h-10 w-64" />
          )
        ) : (
          <EmptyState title="You're not a member">Administrators have no implicit access to group files. Add yourself as a member in the Members tab to open the space.</EmptyState>
        ))}
      {tab === "members" && (
        <div className="p-4 sm:p-6">
          <Members detail={d} canAdmin={canAdmin} />
        </div>
      )}
      {tab === "settings" && canAdmin && (
        <div className="p-4 sm:p-6">
          <GroupSettings detail={d} />
        </div>
      )}
    </div>
  );
}
