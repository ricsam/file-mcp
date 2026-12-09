import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Plus, UserPlus } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { EMAIL_PATTERN } from "../../shared/names";
import type { AuditEntry, Group, InstanceSettings, OidcSettings, OidcSettingsInput, Page, SystemRole, User } from "../../shared/types";
import { api, errorMessage } from "../lib/api";
import { formatBytes, formatDate, formatDateTime, formatRelative } from "../lib/format";
import { useMe } from "../lib/queries";
import { Avatar, Badge, Button, Card, Checkbox, ConfirmDialog, CopyButton, Dialog, EmptyState, ErrorState, Field, Input, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, PageHeader, Select, Spinner, Textarea } from "../components/ui";
import { CreateGroupDialog, GroupCard } from "./groups";
import { SubNav } from "./settings";

function AdminLayout({ title, description, actions, children }: { title: string; description?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <>
      <PageHeader title={title} description={description} actions={actions}>
        <SubNav
          items={[
            { to: "/admin", label: "Users" },
            { to: "/admin/groups", label: "Groups" },
            { to: "/admin/auth", label: "Authentication" },
            { to: "/admin/settings", label: "Settings" },
            { to: "/admin/spaces", label: "Storage" },
            { to: "/admin/audit", label: "Audit log" },
          ]}
        />
      </PageHeader>
      <div className="p-4 sm:p-6">{children}</div>
    </>
  );
}

function CreateUserDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [mode, setMode] = useState<"local" | "oidc">("local");
  const [f, setF] = useState({ name: "", email: "", role: "user" as SystemRole, password: "", mustChangePassword: true });
  const problem = f.email && !EMAIL_PATTERN.test(f.email) ? "Enter a valid email" : mode === "local" && f.password && f.password.length < 10 ? "Password must be at least 10 characters" : null;
  const create = useMutation({
    mutationFn: () =>
      api.post<User>("/api/admin/users", {
        name: f.name.trim(),
        email: f.email.trim(),
        role: f.role,
        ...(mode === "local" ? { password: f.password, mustChangePassword: f.mustChangePassword, status: "active" } : { status: "invited" }),
      }),
    onSuccess: (u) => {
      qc.invalidateQueries({ queryKey: ["admin-users"] });
      toast.success(mode === "local" ? `Created ${u.name}` : `Invited ${u.email}`);
      onClose();
    },
  });
  const valid = f.name.trim() && EMAIL_PATTERN.test(f.email) && (mode === "oidc" || f.password.length >= 10);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Add user"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="create-user" disabled={!valid} loading={create.isPending}>
            {mode === "local" ? "Create user" : "Invite user"}
          </Button>
        </>
      }
    >
      <form id="create-user" className="space-y-3.5" onSubmit={(e) => (e.preventDefault(), valid && create.mutate())}>
        <div className="flex rounded-lg border border-line p-0.5 text-sm" role="radiogroup" aria-label="Account type">
          {(["local", "oidc"] as const).map((m) => (
            <button type="button" role="radio" aria-checked={mode === m} key={m} className={`flex-1 rounded-md px-3 py-1.5 ${mode === m ? "bg-hover font-medium" : "text-muted"}`} onClick={() => setMode(m)}>
              {m === "local" ? "Password account" : "Invite for single sign-on"}
            </button>
          ))}
        </div>
        {mode === "oidc" && <p className="text-xs text-muted">The first single sign-on with this verified email claims the account.</p>}
        <Field label="Name" htmlFor="u-name">
          <Input id="u-name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} autoFocus />
        </Field>
        <Field label="Email" htmlFor="u-email">
          <Input id="u-email" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
        </Field>
        <Field label="Role" htmlFor="u-role">
          <Select id="u-role" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value as SystemRole })}>
            <option value="user">User</option>
            <option value="admin">Administrator</option>
          </Select>
        </Field>
        {mode === "local" && (
          <>
            <Field label="Initial password" htmlFor="u-pw" hint="At least 10 characters.">
              <Input id="u-pw" type="text" autoComplete="off" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} className="font-mono" />
            </Field>
            <Checkbox checked={f.mustChangePassword} onChange={(v) => setF({ ...f, mustChangePassword: v })} label="Require a new password at first sign-in" />
          </>
        )}
        {(problem || create.error) && <p className="text-sm text-danger">{problem ?? errorMessage(create.error)}</p>}
      </form>
    </Dialog>
  );
}

function ResetPasswordDialog({ user, onClose }: { user: User; onClose: () => void }) {
  const [password, setPassword] = useState("");
  const [must, setMust] = useState(true);
  const reset = useMutation({
    mutationFn: () => api.post(`/api/admin/users/${user.id}/password`, { password, mustChangePassword: must }),
    onSuccess: () => {
      toast.success(`Password reset for ${user.name}; they were signed out everywhere`);
      onClose();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Reset password for ${user.name}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={password.length < 10} loading={reset.isPending} onClick={() => reset.mutate()}>
            Reset password
          </Button>
        </>
      }
    >
      <div className="space-y-3.5">
        <Field label="New password" htmlFor="rp" hint="At least 10 characters." error={reset.error ? errorMessage(reset.error) : null}>
          <Input id="rp" className="font-mono" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus autoComplete="off" />
        </Field>
        <Checkbox checked={must} onChange={setMust} label="Require a new password at next sign-in" />
      </div>
    </Dialog>
  );
}

function statusTone(s: User["status"]) {
  return s === "active" ? "success" : s === "invited" ? "accent" : "danger";
}

export function AdminUsersPage() {
  const me = useMe();
  const qc = useQueryClient();
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [status, setStatus] = useState("");
  const [creating, setCreating] = useState(false);
  const [resetting, setResetting] = useState<User | null>(null);
  const [confirm, setConfirm] = useState<{ user: User; action: "disable" | "sessions" } | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q), 250);
    return () => clearTimeout(t);
  }, [q]);
  const users = useInfiniteQuery({
    queryKey: ["admin-users", debounced, status],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<Page<User>>("/api/admin/users", { query: { q: debounced, status, cursor: pageParam, limit: 50 } }),
    getNextPageParam: (p) => p.nextCursor,
  });
  const update = useMutation({
    mutationFn: ({ id, ...body }: { id: string; role?: SystemRole; status?: "active" | "disabled" }) => api.patch<User>(`/api/admin/users/${id}`, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-users"] });
      toast.success("User updated");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const list = users.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <AdminLayout
      title="Administration"
      description="Manage users, groups, sign-in and instance settings."
      actions={
        <Button variant="primary" onClick={() => setCreating(true)}>
          <UserPlus /> Add user
        </Button>
      }
    >
      <div className="mb-4 flex flex-wrap gap-2">
        <Input className="max-w-xs" placeholder="Search name or email" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search users" />
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          <option value="active">Active</option>
          <option value="invited">Invited</option>
          <option value="disabled">Disabled</option>
        </Select>
      </div>
      {users.isLoading ? (
        <Spinner />
      ) : users.isError ? (
        <ErrorState error={users.error} />
      ) : list.length === 0 ? (
        <EmptyState title="No users found" />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-panel">
          <ul className="divide-y divide-line">
            {list.map((u) => (
              <li key={u.id} className="flex items-center gap-3 px-4 py-3">
                <Avatar name={u.name} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium">{u.name}</span>
                    {u.id === me.user.id && <span className="text-xs text-muted">(you)</span>}
                    {u.role === "admin" && <Badge tone="warn">Admin</Badge>}
                    <Badge tone={statusTone(u.status)}>{u.status}</Badge>
                    {u.oidcLinked && <Badge>SSO</Badge>}
                    {!u.hasPassword && !u.oidcLinked && u.status !== "invited" && <Badge>No sign-in method</Badge>}
                  </div>
                  <div className="truncate text-xs text-muted">
                    {u.email ?? `@${u.handle}`} · joined {formatDate(u.createdAt)} · {u.lastLoginAt ? `last sign-in ${formatRelative(u.lastLoginAt)}` : "never signed in"}
                  </div>
                </div>
                <Menu>
                  <MenuTrigger asChild>
                    <Button size="icon-sm" variant="ghost" aria-label={`Actions for ${u.name}`}>
                      <MoreHorizontal />
                    </Button>
                  </MenuTrigger>
                  <MenuContent>
                    <MenuItem onSelect={() => update.mutate({ id: u.id, role: u.role === "admin" ? "user" : "admin" })}>{u.role === "admin" ? "Remove administrator role" : "Make administrator"}</MenuItem>
                    <MenuItem onSelect={() => setResetting(u)}>Reset password…</MenuItem>
                    <MenuItem onSelect={() => setConfirm({ user: u, action: "sessions" })}>Sign out everywhere</MenuItem>
                    <MenuSeparator />
                    {u.status === "disabled" ? (
                      <MenuItem onSelect={() => update.mutate({ id: u.id, status: "active" })}>Enable account</MenuItem>
                    ) : (
                      <MenuItem danger disabled={u.id === me.user.id} onSelect={() => setConfirm({ user: u, action: "disable" })}>
                        Disable account
                      </MenuItem>
                    )}
                  </MenuContent>
                </Menu>
              </li>
            ))}
          </ul>
        </div>
      )}
      {users.hasNextPage && (
        <div className="mt-4 text-center">
          <Button onClick={() => users.fetchNextPage()} loading={users.isFetchingNextPage}>
            Load more
          </Button>
        </div>
      )}
      {creating && <CreateUserDialog onClose={() => setCreating(false)} />}
      {resetting && <ResetPasswordDialog user={resetting} onClose={() => setResetting(null)} />}
      {confirm && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setConfirm(null)}
          title={confirm.action === "disable" ? `Disable ${confirm.user.name}?` : `Sign ${confirm.user.name} out everywhere?`}
          danger={confirm.action === "disable"}
          confirmLabel={confirm.action === "disable" ? "Disable" : "Sign out"}
          onConfirm={async () => {
            if (confirm.action === "disable") await api.patch(`/api/admin/users/${confirm.user.id}`, { status: "disabled" });
            else await api.del(`/api/admin/users/${confirm.user.id}/sessions`);
            qc.invalidateQueries({ queryKey: ["admin-users"] });
            toast.success(confirm.action === "disable" ? "Account disabled" : "Signed out everywhere");
          }}
        >
          {confirm.action === "disable" ? "They are signed out, their tokens stop working and they can't sign in. Their files are kept." : "All of their browser sessions end. Tokens keep working."}
        </ConfirmDialog>
      )}
    </AdminLayout>
  );
}

export function AdminGroupsPage() {
  const [creating, setCreating] = useState(false);
  const groups = useQuery({ queryKey: ["groups", "all"], queryFn: () => api.get<{ groups: Group[] }>("/api/groups", { query: { all: 1 } }).then((r) => r.groups) });
  return (
    <AdminLayout
      title="Groups"
      description="Every group on this instance. Administrators manage members but only see files as members."
      actions={
        <Button variant="primary" onClick={() => setCreating(true)}>
          <Plus /> Create group
        </Button>
      }
    >
      {groups.isLoading ? (
        <Spinner />
      ) : groups.isError ? (
        <ErrorState error={groups.error} />
      ) : groups.data!.length === 0 ? (
        <EmptyState title="No groups yet" />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {groups.data!.map((g) => (
            <GroupCard key={g.id} g={g} />
          ))}
        </div>
      )}
      {creating && <CreateGroupDialog onClose={() => setCreating(false)} />}
    </AdminLayout>
  );
}

const listToText = (l: string[]) => l.join("\n");
const textToList = (t: string) =>
  t
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);

export function AdminAuthPage() {
  const qc = useQueryClient();
  const oidc = useQuery({ queryKey: ["admin-oidc"], queryFn: () => api.get<OidcSettings>("/api/admin/oidc") });
  const [f, setF] = useState<(Omit<OidcSettingsInput, "allowedDomains" | "adminGroups"> & { allowedDomains: string; adminGroups: string }) | null>(null);
  const [secret, setSecret] = useState<{ mode: "keep" | "set" | "clear"; value: string }>({ mode: "keep", value: "" });
  const [test, setTest] = useState<{ ok: boolean; issuer?: string; authorizationEndpoint?: string; error?: string } | null>(null);
  useEffect(() => {
    if (oidc.data) {
      const { hasClientSecret: _h, callbackUrl: _c, ...rest } = oidc.data;
      setF({ ...rest, allowedDomains: listToText(oidc.data.allowedDomains), adminGroups: listToText(oidc.data.adminGroups) });
    }
  }, [oidc.data]);
  const save = useMutation({
    mutationFn: () =>
      api.put<OidcSettings>("/api/admin/oidc", {
        ...f!,
        allowedDomains: textToList(f!.allowedDomains),
        adminGroups: textToList(f!.adminGroups),
        ...(secret.mode === "set" ? { clientSecret: secret.value } : secret.mode === "clear" ? { clientSecret: "" } : {}),
      }),
    onSuccess: (d) => {
      qc.setQueryData(["admin-oidc"], d);
      qc.invalidateQueries({ queryKey: ["config"] });
      setSecret({ mode: "keep", value: "" });
      toast.success("Single sign-on settings saved");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const runTest = useMutation({
    mutationFn: () => api.post<{ ok: boolean; issuer?: string; authorizationEndpoint?: string; error?: string }>("/api/admin/oidc/test", { issuer: f?.issuer || undefined }),
    onSuccess: setTest,
    onError: (e) => setTest({ ok: false, error: errorMessage(e) }),
  });
  if (oidc.isLoading || !f) return <AdminLayout title="Authentication">{oidc.isError ? <ErrorState error={oidc.error} /> : <Spinner />}</AdminLayout>;
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF({ ...f, [k]: v });
  return (
    <AdminLayout title="Authentication" description="Configure single sign-on with an OpenID Connect provider. Local password sign-in always stays available.">
      <form className="max-w-2xl space-y-6" onSubmit={(e) => (e.preventDefault(), save.mutate())}>
        <Card title="OpenID Connect">
          <div className="space-y-4">
            <Checkbox checked={f.enabled} onChange={(v) => set("enabled", v)} label="Enable single sign-on" />
            <Field label="Callback URL" hint="Register this redirect URI with your identity provider.">
              <div className="flex gap-2">
                <Input readOnly value={oidc.data!.callbackUrl} className="font-mono text-xs" onFocus={(e) => e.target.select()} aria-label="Callback URL" />
                <CopyButton text={oidc.data!.callbackUrl} />
              </div>
            </Field>
            <Field label="Button label" htmlFor="o-name" hint={`Shown as “Sign in with ${f.displayName || "…"}”.`}>
              <Input id="o-name" value={f.displayName} onChange={(e) => set("displayName", e.target.value)} placeholder="Google" />
            </Field>
            <Field label="Issuer URL" htmlFor="o-issuer">
              <div className="flex gap-2">
                <Input id="o-issuer" value={f.issuer} onChange={(e) => set("issuer", e.target.value)} placeholder="https://accounts.google.com" className="font-mono text-[13px]" />
                <Button onClick={() => runTest.mutate()} loading={runTest.isPending} disabled={!f.issuer}>
                  Test discovery
                </Button>
              </div>
            </Field>
            {test && (
              <div className={`rounded-lg p-3 text-sm ${test.ok ? "bg-success-surface text-success" : "bg-danger-surface text-danger"}`} role="status">
                {test.ok ? (
                  <>
                    Discovery succeeded for <span className="font-mono">{test.issuer}</span>. Authorization endpoint: <span className="font-mono break-all">{test.authorizationEndpoint}</span>
                  </>
                ) : (
                  <>Discovery failed: {test.error}</>
                )}
              </div>
            )}
            <Field label="Client ID" htmlFor="o-cid">
              <Input id="o-cid" value={f.clientId} onChange={(e) => set("clientId", e.target.value)} className="font-mono text-[13px]" autoComplete="off" />
            </Field>
            <Field label="Client secret" htmlFor="o-secret" hint={oidc.data!.hasClientSecret ? "A secret is set. It is never shown." : "No secret set (public client)."}>
              {secret.mode === "set" ? (
                <div className="flex gap-2">
                  <Input id="o-secret" type="password" value={secret.value} onChange={(e) => setSecret({ mode: "set", value: e.target.value })} autoFocus autoComplete="off" />
                  <Button onClick={() => setSecret({ mode: "keep", value: "" })}>Cancel</Button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <Badge tone={secret.mode === "clear" ? "danger" : oidc.data!.hasClientSecret ? "success" : "neutral"}>
                    {secret.mode === "clear" ? "Will be cleared" : oidc.data!.hasClientSecret ? "Set" : "Not set"}
                  </Badge>
                  <Button size="sm" onClick={() => setSecret({ mode: "set", value: "" })}>
                    {oidc.data!.hasClientSecret ? "Replace" : "Set"}
                  </Button>
                  {oidc.data!.hasClientSecret && secret.mode !== "clear" && (
                    <Button size="sm" variant="ghost" onClick={() => setSecret({ mode: "clear", value: "" })}>
                      Clear
                    </Button>
                  )}
                </div>
              )}
            </Field>
            <Field label="Scopes" htmlFor="o-scopes" hint="Space-separated; must include openid.">
              <Input id="o-scopes" value={f.scopes} onChange={(e) => set("scopes", e.target.value)} className="font-mono text-[13px]" />
            </Field>
          </div>
        </Card>
        <Card title="Who may sign in">
          <div className="space-y-4">
            <Checkbox checked={f.allowSignup} onChange={(v) => set("allowSignup", v)} label="Create accounts for new people on their first sign-in" />
            <Field label="Allowed email domains" htmlFor="o-domains" hint="One per line. Leave empty to allow any verified email.">
              <Textarea id="o-domains" rows={3} value={f.allowedDomains} onChange={(e) => set("allowedDomains", e.target.value)} className="font-mono text-[13px]" placeholder="example.com" />
            </Field>
            <Field label="Groups claim" htmlFor="o-gclaim" hint="Optional claim in the ID token or userinfo that lists the user's groups, e.g. groups.">
              <Input id="o-gclaim" value={f.groupsClaim} onChange={(e) => set("groupsClaim", e.target.value)} className="font-mono text-[13px]" />
            </Field>
            <Field label="Administrator groups" htmlFor="o-admins" hint="One per line. Members of these groups become instance administrators.">
              <Textarea id="o-admins" rows={2} value={f.adminGroups} onChange={(e) => set("adminGroups", e.target.value)} className="font-mono text-[13px]" disabled={!f.groupsClaim} />
            </Field>
          </div>
        </Card>
        <Button type="submit" variant="primary" loading={save.isPending}>
          Save
        </Button>
      </form>
    </AdminLayout>
  );
}

const UNITS = { MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 } as const;
type Unit = keyof typeof UNITS;

function toUnit(bytes: number | null): { value: string; unit: Unit } {
  if (bytes === null) return { value: "", unit: "GB" };
  for (const u of ["TB", "GB", "MB"] as Unit[]) if (bytes >= UNITS[u] && bytes % UNITS[u] === 0) return { value: String(bytes / UNITS[u]), unit: u };
  return { value: String(+(bytes / UNITS.MB).toFixed(2)), unit: "MB" };
}

function BytesInput({ id, value, onChange, nullable }: { id: string; value: number | null; onChange: (v: number | null) => void; nullable?: boolean }) {
  const [state, setState] = useState(() => toUnit(value));
  const emit = (s: { value: string; unit: Unit }) => {
    setState(s);
    if (s.value.trim() === "") onChange(nullable ? null : 0);
    else onChange(Math.round(Number(s.value) * UNITS[s.unit]));
  };
  return (
    <div className="flex max-w-xs gap-2">
      <Input id={id} type="number" min={0} step="any" value={state.value} placeholder={nullable ? "Unlimited" : undefined} onChange={(e) => emit({ ...state, value: e.target.value })} />
      <Select aria-label="Unit" value={state.unit} onChange={(e) => emit({ ...state, unit: e.target.value as Unit })}>
        {Object.keys(UNITS).map((u) => (
          <option key={u}>{u}</option>
        ))}
      </Select>
    </div>
  );
}

export function AdminSettingsPage() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ["admin-settings"], queryFn: () => api.get<InstanceSettings>("/api/admin/settings") });
  const [f, setF] = useState<InstanceSettings | null>(null);
  useEffect(() => {
    if (settings.data) setF(settings.data);
  }, [settings.data]);
  const save = useMutation({
    mutationFn: () => api.put<InstanceSettings>("/api/admin/settings", f),
    onSuccess: (d) => {
      qc.setQueryData(["admin-settings"], d);
      qc.invalidateQueries({ queryKey: ["config"] });
      toast.success("Settings saved");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  if (!f) return <AdminLayout title="Instance settings">{settings.isError ? <ErrorState error={settings.error} /> : <Spinner />}</AdminLayout>;
  const set = <K extends keyof InstanceSettings>(k: K, v: InstanceSettings[K]) => setF({ ...f, [k]: v });
  return (
    <AdminLayout title="Instance settings">
      <form className="max-w-2xl space-y-6" onSubmit={(e) => (e.preventDefault(), save.mutate())}>
        <Card title="Sharing and groups">
          <div className="space-y-4">
            <Field label="Who can create groups" htmlFor="s-gc">
              <Select id="s-gc" value={f.groupCreation} onChange={(e) => set("groupCreation", e.target.value as InstanceSettings["groupCreation"])}>
                <option value="admins">Administrators only</option>
                <option value="everyone">Everyone</option>
              </Select>
            </Field>
            <div className="space-y-2">
              <Checkbox checked={f.allowPublicSharing} onChange={(v) => set("allowPublicSharing", v)} label="Allow public links (anyone with the link, no sign-in)" />
              <p className="pl-6 text-xs text-muted">When off, existing public items are only visible to signed-in users.</p>
              <Checkbox checked={f.publicListing} onChange={(v) => set("publicListing", v)} label="List public items on the public page and allow anonymous search" />
            </div>
          </div>
        </Card>
        <Card title="Storage">
          <div className="space-y-4">
            <Field label="Default quota for personal spaces" htmlFor="s-pq" hint="Empty for unlimited. All versions count.">
              <BytesInput id="s-pq" nullable value={f.defaultPersonalQuotaBytes} onChange={(v) => set("defaultPersonalQuotaBytes", v)} />
            </Field>
            <Field label="Default quota for group spaces" htmlFor="s-gq" hint="Empty for unlimited.">
              <BytesInput id="s-gq" nullable value={f.defaultGroupQuotaBytes} onChange={(v) => set("defaultGroupQuotaBytes", v)} />
            </Field>
            <Field label="Largest file" htmlFor="s-max">
              <BytesInput id="s-max" value={f.maxUploadBytes} onChange={(v) => set("maxUploadBytes", v ?? 0)} />
            </Field>
            <Field label="Keep versions per file" htmlFor="s-ver" hint="Empty keeps every version; older ones are pruned beyond this number.">
              <Input
                id="s-ver"
                type="number"
                min={1}
                className="max-w-32"
                value={f.maxVersionsPerFile ?? ""}
                placeholder="All"
                onChange={(e) => set("maxVersionsPerFile", e.target.value === "" ? null : Number(e.target.value))}
              />
            </Field>
            <Field label="Days in trash before deletion" htmlFor="s-trash" hint="0 keeps items until the trash is emptied.">
              <div className="flex items-center gap-2">
                <Input id="s-trash" type="number" min={0} className="max-w-32" value={f.trashRetentionDays} onChange={(e) => set("trashRetentionDays", Number(e.target.value))} />
                <span className="text-sm text-muted">days</span>
              </div>
            </Field>
          </div>
        </Card>
        <Button type="submit" variant="primary" loading={save.isPending}>
          Save settings
        </Button>
      </form>
    </AdminLayout>
  );
}

interface AdminSpace {
  id: string;
  kind: "personal" | "group";
  name: string;
  ownerId: string | null;
  groupId: string | null;
  groupSlug: string | null;
  usedBytes: number;
  quotaBytes: number | null;
  fileCount: number;
}

function QuotaDialog({ space, onClose }: { space: AdminSpace; onClose: () => void }) {
  const [quota, setQuota] = useState<number | null>(space.quotaBytes);
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: () => api.patch(`/api/admin/spaces/${space.id}`, { quotaBytes: quota }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-spaces"] });
      toast.success("Quota updated");
      onClose();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Quota for ${space.name}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <Field label="Quota" htmlFor="q" hint={`Currently using ${formatBytes(space.usedBytes)}. Leave empty for unlimited.`} error={save.error ? errorMessage(save.error) : null}>
        <BytesInput id="q" nullable value={quota} onChange={setQuota} />
      </Field>
    </Dialog>
  );
}

export function AdminSpacesPage() {
  const spaces = useQuery({ queryKey: ["admin-spaces"], queryFn: () => api.get<{ spaces: AdminSpace[] }>("/api/admin/spaces").then((r) => r.spaces) });
  const [editing, setEditing] = useState<AdminSpace | null>(null);
  const total = spaces.data?.reduce((a, s) => a + s.usedBytes, 0) ?? 0;
  return (
    <AdminLayout title="Storage" description={spaces.data ? `${formatBytes(total)} used across ${spaces.data.length} spaces.` : undefined}>
      {spaces.isLoading ? (
        <Spinner />
      ) : spaces.isError ? (
        <ErrorState error={spaces.error} />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line bg-panel">
          <table className="w-full text-sm">
            <thead className="border-b border-line text-left text-xs text-muted">
              <tr>
                <th className="px-4 py-2 font-medium">Space</th>
                <th className="px-4 py-2 font-medium">Type</th>
                <th className="px-4 py-2 font-medium">Files</th>
                <th className="px-4 py-2 font-medium">Used</th>
                <th className="px-4 py-2 font-medium">Quota</th>
                <th />
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {[...spaces.data!].sort((a, b) => b.usedBytes - a.usedBytes).map((s) => {
                const pct = s.quotaBytes ? Math.min(100, (s.usedBytes / s.quotaBytes) * 100) : 0;
                return (
                  <tr key={s.id}>
                    <td className="px-4 py-2.5 font-medium">{s.kind === "group" && s.groupSlug ? <Link className="hover:underline" to={`/groups/${s.groupSlug}`}>{s.name}</Link> : s.name}</td>
                    <td className="px-4 py-2.5 text-muted">{s.kind === "group" ? "Group" : "Personal"}</td>
                    <td className="px-4 py-2.5 text-muted">{s.fileCount}</td>
                    <td className="px-4 py-2.5">
                      <div>{formatBytes(s.usedBytes)}</div>
                      {s.quotaBytes !== null && (
                        <div className="mt-1 h-1 w-24 overflow-hidden rounded-full bg-hover">
                          <div className={`h-full ${pct > 90 ? "bg-danger-solid" : "bg-accent-solid"}`} style={{ width: `${pct}%` }} />
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-muted">{s.quotaBytes === null ? "Default / unlimited" : formatBytes(s.quotaBytes)}</td>
                    <td className="px-4 py-2.5 text-right">
                      <Button size="sm" onClick={() => setEditing(s)}>
                        Edit quota
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {editing && <QuotaDialog space={editing} onClose={() => setEditing(null)} />}
    </AdminLayout>
  );
}

export function AdminAuditPage() {
  const [action, setAction] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebounced(action.trim()), 300);
    return () => clearTimeout(t);
  }, [action]);
  const log = useInfiniteQuery({
    queryKey: ["admin-audit", debounced],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<Page<AuditEntry>>("/api/admin/audit", { query: { action: debounced, cursor: pageParam, limit: 50 } }),
    getNextPageParam: (p) => p.nextCursor,
  });
  const entries = log.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <AdminLayout title="Audit log">
      <Input className="mb-4 max-w-xs" placeholder="Filter by action, e.g. user.login" value={action} onChange={(e) => setAction(e.target.value)} aria-label="Filter by action" />
      {log.isLoading ? (
        <Spinner />
      ) : log.isError ? (
        <ErrorState error={log.error} />
      ) : entries.length === 0 ? (
        <EmptyState title="No audit entries" />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line bg-panel">
          <table className="w-full text-sm">
            <thead className="border-b border-line text-left text-xs text-muted">
              <tr>
                <th className="px-4 py-2 font-medium">When</th>
                <th className="px-4 py-2 font-medium">Actor</th>
                <th className="px-4 py-2 font-medium">Action</th>
                <th className="px-4 py-2 font-medium">Target</th>
                <th className="px-4 py-2 font-medium">Details</th>
                <th className="px-4 py-2 font-medium">IP</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {entries.map((e) => (
                <tr key={e.id} className="align-top">
                  <td className="px-4 py-2 whitespace-nowrap text-muted" title={formatDateTime(e.at)}>
                    {formatRelative(e.at)}
                  </td>
                  <td className="px-4 py-2 whitespace-nowrap">{e.actor?.name ?? <span className="text-muted">system</span>}</td>
                  <td className="px-4 py-2 font-mono text-xs whitespace-nowrap">{e.action}</td>
                  <td className="px-4 py-2 font-mono text-xs text-muted">{e.targetType ? `${e.targetType}${e.targetId ? `:${e.targetId.slice(0, 8)}` : ""}` : "—"}</td>
                  <td className="max-w-sm truncate px-4 py-2 font-mono text-xs text-muted" title={e.details ? JSON.stringify(e.details) : undefined}>
                    {e.details ? JSON.stringify(e.details) : ""}
                  </td>
                  <td className="px-4 py-2 font-mono text-xs text-muted">{e.ip ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {log.hasNextPage && (
        <div className="mt-4 text-center">
          <Button onClick={() => log.fetchNextPage()} loading={log.isFetchingNextPage}>
            Load more
          </Button>
        </div>
      )}
    </AdminLayout>
  );
}
