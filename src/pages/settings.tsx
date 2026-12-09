import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, AppWindow, KeyRound, Plus, Trash2 } from "lucide-react";
import { useState, type ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { toast } from "sonner";
import { API_TOKEN_PREFIX } from "../../shared/brand";
import type { ApiToken, AuthorizedApp, CreatedApiToken, Me, TokenScope } from "../../shared/types";
import { api, errorMessage } from "../lib/api";
import { cn, formatDate, formatRelative } from "../lib/format";
import { useMe } from "../lib/queries";
import { Badge, Button, Card, Checkbox, ConfirmDialog, CopyButton, Dialog, EmptyState, Field, Input, PageHeader, Select, Spinner } from "../components/ui";

export function SubNav({ items }: { items: { to: string; label: string; end?: boolean }[] }) {
  return (
    <nav className="mt-3 -mb-4 flex gap-1 overflow-x-auto" aria-label="Section">
      {items.map((i) => (
        <NavLink
          key={i.to}
          to={i.to}
          end={i.end ?? true}
          className={({ isActive }) => cn("-mb-px border-b-2 border-transparent px-3 py-2 text-sm font-medium whitespace-nowrap text-muted hover:text-fg", isActive && "border-accent text-fg")}
        >
          {i.label}
        </NavLink>
      ))}
    </nav>
  );
}

function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <PageHeader title="Settings">
        <SubNav
          items={[
            { to: "/settings", label: "Profile" },
            { to: "/settings/tokens", label: "Access tokens" },
            { to: "/settings/apps", label: "Authorized apps" },
          ]}
        />
      </PageHeader>
      <div className="max-w-3xl space-y-6 p-4 sm:p-6">{children}</div>
    </>
  );
}

export function SettingsPage() {
  const me = useMe();
  const qc = useQueryClient();
  const [name, setName] = useState(me.user.name);
  const saveName = useMutation({
    mutationFn: () => api.patch<Me>("/api/me", { name: name.trim() }),
    onSuccess: (m) => {
      qc.setQueryData(["me"], m);
      toast.success("Profile saved");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const [pw, setPw] = useState({ current: "", next: "", confirm: "" });
  const needsCurrent = me.user.hasPassword && !me.user.mustChangePassword;
  const pwProblem = pw.next && pw.next.length < 10 ? "Use at least 10 characters" : pw.confirm && pw.next !== pw.confirm ? "The passwords don't match" : null;
  const changePw = useMutation({
    mutationFn: () => api.post("/api/me/password", { ...(needsCurrent ? { currentPassword: pw.current } : {}), newPassword: pw.next }),
    onSuccess: () => {
      setPw({ current: "", next: "", confirm: "" });
      qc.invalidateQueries({ queryKey: ["me"] });
      toast.success("Password changed. Other sessions were signed out.");
    },
  });
  return (
    <SettingsLayout>
      {me.user.mustChangePassword && (
        <div className="flex items-center gap-2 rounded-xl border border-transparent bg-warn-surface p-3 text-sm text-warn">
          <AlertTriangle className="size-4" /> An administrator asked you to set a new password.
        </div>
      )}
      <Card title="Profile">
        <form className="space-y-3.5" onSubmit={(e) => (e.preventDefault(), name.trim() && saveName.mutate())}>
          <Field label="Name" htmlFor="p-name">
            <Input id="p-name" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <dl className="grid grid-cols-[8rem_1fr] gap-y-1.5 text-sm">
            <dt className="text-muted">Email</dt>
            <dd>{me.user.email ?? "—"}</dd>
            <dt className="text-muted">Handle</dt>
            <dd className="font-mono">@{me.user.handle}</dd>
            <dt className="text-muted">Role</dt>
            <dd>{me.user.role === "admin" ? "Administrator" : "User"}</dd>
            <dt className="text-muted">Sign-in</dt>
            <dd>{[me.user.hasPassword && "Password", me.user.oidcLinked && "Single sign-on"].filter(Boolean).join(", ") || "—"}</dd>
          </dl>
          <Button type="submit" variant="primary" loading={saveName.isPending} disabled={!name.trim() || name.trim() === me.user.name}>
            Save
          </Button>
        </form>
      </Card>
      <Card title={me.user.hasPassword ? "Change password" : "Set a password"} description={me.user.hasPassword ? "Changing your password signs out your other sessions." : "Add a password to sign in without single sign-on."}>
        <form className="space-y-3.5" onSubmit={(e) => (e.preventDefault(), !pwProblem && pw.next && changePw.mutate())}>
          {needsCurrent && (
            <Field label="Current password" htmlFor="pw-cur">
              <Input id="pw-cur" type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
            </Field>
          )}
          <Field label="New password" htmlFor="pw-new" hint="At least 10 characters.">
            <Input id="pw-new" type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
          </Field>
          <Field label="Confirm new password" htmlFor="pw-conf" error={pwProblem ?? (changePw.error ? errorMessage(changePw.error) : null)}>
            <Input id="pw-conf" type="password" autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} />
          </Field>
          <Button type="submit" variant="primary" loading={changePw.isPending} disabled={!pw.next || pw.next !== pw.confirm || !!pwProblem || (needsCurrent && !pw.current)}>
            {me.user.hasPassword ? "Change password" : "Set password"}
          </Button>
        </form>
      </Card>
    </SettingsLayout>
  );
}

export function CreateTokenDialog({ onClose, defaultName = "" }: { onClose: () => void; defaultName?: string }) {
  const me = useMe();
  const qc = useQueryClient();
  const [name, setName] = useState(defaultName);
  const [scopes, setScopes] = useState<TokenScope[]>(["read", "write"]);
  const [expiry, setExpiry] = useState("90");
  const create = useMutation({
    mutationFn: () => api.post<CreatedApiToken>("/api/me/tokens", { name: name.trim(), scopes, expiresInDays: expiry === "never" ? null : Number(expiry) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["tokens"] }),
  });
  const toggle = (s: TokenScope, on: boolean) => setScopes(on ? [...scopes, s] : scopes.filter((x) => x !== s));
  if (create.data) {
    return (
      <Dialog open onOpenChange={(o) => !o && onClose()} title="Token created" footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
        <div className="space-y-3">
          <div className="flex items-center gap-2 rounded-lg bg-warn-surface p-3 text-sm text-warn">
            <AlertTriangle className="size-4 shrink-0" /> Copy this token now. You won't be able to see it again.
          </div>
          <div className="flex gap-2">
            <Input readOnly value={create.data.token} className="font-mono text-xs" onFocus={(e) => e.target.select()} aria-label="New token" />
            <CopyButton text={create.data.token} />
          </div>
        </div>
      </Dialog>
    );
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Create access token"
      description="Tokens let the CLI, scripts and MCP clients act as you."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="token-form" disabled={!name.trim() || scopes.length === 0} loading={create.isPending}>
            Create token
          </Button>
        </>
      }
    >
      <form id="token-form" className="space-y-4" onSubmit={(e) => (e.preventDefault(), name.trim() && scopes.length && create.mutate())}>
        <Field label="Name" htmlFor="t-name" hint="Something to recognize it by, like “Laptop CLI” or “Claude”.">
          <Input id="t-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </Field>
        <fieldset className="space-y-2">
          <legend className="mb-1 text-[13px] font-medium text-fg2">Scopes</legend>
          <Checkbox checked={scopes.includes("read")} onChange={(v) => toggle("read", v)} label={<span><b className="font-medium">read</b> <span className="text-muted">— list, download and search</span></span>} />
          <br />
          <Checkbox checked={scopes.includes("write")} onChange={(v) => toggle("write", v)} label={<span><b className="font-medium">write</b> <span className="text-muted">— upload, change and delete</span></span>} />
          {me.user.role === "admin" && (
            <>
              <br />
              <Checkbox checked={scopes.includes("admin")} onChange={(v) => toggle("admin", v)} label={<span><b className="font-medium">admin</b> <span className="text-muted">— administration API</span></span>} />
            </>
          )}
        </fieldset>
        <Field label="Expires" htmlFor="t-exp">
          <Select id="t-exp" value={expiry} onChange={(e) => setExpiry(e.target.value)}>
            <option value="7">In 7 days</option>
            <option value="30">In 30 days</option>
            <option value="90">In 90 days</option>
            <option value="365">In 1 year</option>
            <option value="never">Never</option>
          </Select>
        </Field>
        {create.error && <p className="text-sm text-danger">{errorMessage(create.error)}</p>}
      </form>
    </Dialog>
  );
}

export function TokensPage() {
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const qc = useQueryClient();
  const tokens = useQuery({ queryKey: ["tokens"], queryFn: () => api.get<{ tokens: ApiToken[] }>("/api/me/tokens").then((r) => r.tokens) });
  return (
    <SettingsLayout>
      <Card
        title="Access tokens"
        description={`Personal tokens start with ${API_TOKEN_PREFIX}. Send them as Authorization: Bearer <token>.`}
        actions={
          <Button variant="primary" size="sm" onClick={() => setCreating(true)}>
            <Plus /> New token
          </Button>
        }
      >
        {tokens.isLoading ? (
          <Spinner />
        ) : !tokens.data?.length ? (
          <EmptyState icon={<KeyRound />} title="No active tokens">Create a token for scripts or MCP clients, or sign in with the CLI.</EmptyState>
        ) : (
          <ul className="-my-2 divide-y divide-line">
            {tokens.data.map((t) => (
              <li key={t.id} className="flex flex-wrap items-center gap-3 py-3">
                <KeyRound className="size-4 text-muted" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium">{t.name}</span>
                    <span className="font-mono text-xs text-muted">{t.prefix}…</span>
                    <Badge>{t.source === "cli" ? "CLI" : t.source === "oauth" ? `App${t.clientName ? `: ${t.clientName}` : ""}` : "Personal"}</Badge>
                    {t.scopes.map((s) => (
                      <Badge key={s} tone="accent">
                        {s}
                      </Badge>
                    ))}
                  </div>
                  <div className="mt-0.5 text-xs text-muted">
                    Created {formatDate(t.createdAt)} · {t.expiresAt ? `expires ${formatDate(t.expiresAt)}` : "never expires"} · {t.lastUsedAt ? `last used ${formatRelative(t.lastUsedAt)}` : "never used"}
                  </div>
                </div>
                <Button size="sm" variant="outline-danger" onClick={() => setRevoking(t)}>
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {creating && <CreateTokenDialog onClose={() => setCreating(false)} />}
      {revoking && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setRevoking(null)}
          title={`Revoke “${revoking.name}”?`}
          danger
          confirmLabel="Revoke"
          onConfirm={async () => {
            await api.del(`/api/me/tokens/${revoking.id}`);
            qc.invalidateQueries({ queryKey: ["tokens"] });
            toast.success("Token revoked");
          }}
        >
          Anything using this token stops working immediately.
        </ConfirmDialog>
      )}
    </SettingsLayout>
  );
}

export function AppsPage() {
  const qc = useQueryClient();
  const apps = useQuery({ queryKey: ["apps"], queryFn: () => api.get<{ apps: AuthorizedApp[] }>("/api/me/apps").then((r) => r.apps) });
  const [revoking, setRevoking] = useState<AuthorizedApp | null>(null);
  return (
    <SettingsLayout>
      <Card title="Authorized apps" description="MCP clients you signed in to with OAuth.">
        {apps.isLoading ? (
          <Spinner />
        ) : apps.isError ? (
          <p className="text-sm text-danger">{errorMessage(apps.error)}</p>
        ) : !apps.data?.length ? (
          <EmptyState icon={<AppWindow />} title="No authorized apps">When you connect an MCP client such as Claude Code with OAuth, it appears here.</EmptyState>
        ) : (
          <ul className="-my-2 divide-y divide-line">
            {apps.data.map((a) => (
              <li key={a.clientId} className="flex items-center gap-3 py-3">
                <AppWindow className="size-4 text-muted" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium">{a.clientName}</span>
                    {a.scopes.map((s) => (
                      <Badge key={s} tone="accent">
                        {s}
                      </Badge>
                    ))}
                  </div>
                  <div className="mt-0.5 text-xs text-muted">
                    Authorized {formatDate(a.authorizedAt)} · {a.lastUsedAt ? `last used ${formatRelative(a.lastUsedAt)}` : "never used"}
                  </div>
                </div>
                <Button size="sm" variant="outline-danger" onClick={() => setRevoking(a)}>
                  <Trash2 /> Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {revoking && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setRevoking(null)}
          title={`Revoke access for “${revoking.clientName}”?`}
          danger
          confirmLabel="Revoke"
          onConfirm={async () => {
            await api.del(`/api/me/apps/${encodeURIComponent(revoking.clientId)}`);
            qc.invalidateQueries({ queryKey: ["apps"] });
            toast.success("Access revoked");
          }}
        >
          The app's tokens stop working. It will have to ask for permission again.
        </ConfirmDialog>
      )}
    </SettingsLayout>
  );
}
