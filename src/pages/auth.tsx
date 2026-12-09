import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cloud, KeyRound, ShieldCheck, Terminal } from "lucide-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { PRODUCT_NAME } from "../../shared/brand";
import { EMAIL_PATTERN } from "../../shared/names";
import type { DeviceRequestInfo, Me, SetupStatus, TokenScope } from "../../shared/types";
import { api, ApiError, errorMessage } from "../lib/api";
import { useConfig, useMeOptional } from "../lib/queries";
import { Badge, Button, Field, Input, Spinner } from "../components/ui";
import { FullPageSpinner } from "../App";

export function AuthLayout({ title, subtitle, children, footer }: { title: ReactNode; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="flex min-h-full flex-col items-center justify-center bg-page px-4 py-10">
      <div className="mb-6 flex items-center gap-2">
        <span className="flex size-9 items-center justify-center rounded-xl bg-accent-solid text-white">
          <Cloud className="size-5" />
        </span>
        <span className="text-lg font-semibold tracking-tight">{PRODUCT_NAME}</span>
      </div>
      <div className="w-full max-w-sm rounded-2xl border border-line bg-panel p-6 shadow-sm sm:p-7">
        <h1 className="text-lg font-semibold">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-muted">{subtitle}</p>}
        <div className="mt-5">{children}</div>
      </div>
      {footer && <div className="mt-5 text-center text-sm text-muted">{footer}</div>}
    </div>
  );
}

function FormError({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <div role="alert" className="rounded-lg border border-transparent bg-danger-surface px-3 py-2 text-sm text-danger">
      {children}
    </div>
  );
}

const OIDC_ERRORS: Record<string, string> = {
  oidc_failed: "Single sign-on failed. Try again, or contact your administrator if it keeps happening.",
  signup_disabled: "Your account doesn't exist here yet, and new sign-ups are turned off. Ask an administrator to invite you.",
  domain_not_allowed: "Your email domain isn't allowed to sign in to this instance.",
  email_unverified: "Your identity provider didn't confirm your email address, so you can't sign in with it.",
  account_disabled: "This account has been disabled. Contact an administrator.",
  account_exists: "An account with this email already exists. Sign in with your password, or ask an administrator to link single sign-on.",
};

function safeReturnTo(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return "/files";
  return raw;
}

/** returnTo paths served by the server (OAuth authorize, API redirects) need a full navigation. */
const isServerRoute = (p: string) => p.startsWith("/oauth/authorize") || p.startsWith("/api/") || p === "/oauth/token";

export function LoginPage() {
  const [params] = useSearchParams();
  const returnTo = safeReturnTo(params.get("returnTo"));
  const errorCode = params.get("error");
  const config = useConfig();
  const me = useMeOptional();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const login = useMutation({
    mutationFn: () => api.post<Me>("/api/auth/login", { email, password }, { noAuthRedirect: true }),
    onSuccess: (data) => {
      qc.setQueryData(["me"], data);
      qc.invalidateQueries({ queryKey: ["spaces"] });
      if (data.user.mustChangePassword) navigate(`/change-password?returnTo=${encodeURIComponent(returnTo)}`, { replace: true });
      else if (isServerRoute(returnTo)) window.location.assign(returnTo);
      else navigate(returnTo, { replace: true });
    },
  });
  if (config.isLoading || me.isLoading) return <FullPageSpinner />;
  if (config.data?.needsSetup) return <Navigate to="/setup" replace />;
  if (me.data) {
    if (me.data.user.mustChangePassword) return <Navigate to={`/change-password?returnTo=${encodeURIComponent(returnTo)}`} replace />;
    if (isServerRoute(returnTo)) {
      window.location.assign(returnTo);
      return <FullPageSpinner />;
    }
    return <Navigate to={returnTo} replace />;
  }
  const oidc = config.data?.oidc?.enabled ? config.data.oidc : null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    login.mutate();
  };
  return (
    <AuthLayout
      title="Sign in"
      subtitle={`Welcome back to ${PRODUCT_NAME}.`}
      footer={
        <Link to="/public" className="hover:text-fg hover:underline">
          Browse public files
        </Link>
      }
    >
      <div className="space-y-4">
        {errorCode && <FormError>{OIDC_ERRORS[errorCode] ?? `Sign-in failed (${errorCode}).`}</FormError>}
        {oidc && (
          <>
            <Button variant="primary" className="w-full justify-center" onClick={() => (window.location.href = `/api/auth/oidc/login?returnTo=${encodeURIComponent(returnTo)}`)}>
              <KeyRound />
              Sign in with {oidc.name}
            </Button>
            <div className="flex items-center gap-3 text-xs text-muted">
              <div className="h-px flex-1 bg-line" /> or with email <div className="h-px flex-1 bg-line" />
            </div>
          </>
        )}
        <form className="space-y-3.5" onSubmit={submit}>
          <Field label="Email" htmlFor="email">
            <Input id="email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus={!oidc} />
          </Field>
          <Field label="Password" htmlFor="password">
            <Input id="password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <FormError>{login.error ? errorMessage(login.error) : null}</FormError>
          <Button type="submit" variant={oidc ? "secondary" : "primary"} className="w-full justify-center" loading={login.isPending}>
            Sign in
          </Button>
        </form>
      </div>
    </AuthLayout>
  );
}

export function SetupPage() {
  const setup = useQuery({ queryKey: ["setup"], queryFn: () => api.get<SetupStatus>("/api/setup", { noAuthRedirect: true }) });
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [form, setForm] = useState({ name: "", email: "", password: "", confirm: "", claimToken: "" });
  const [problem, setProblem] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () =>
      api.post<Me>(
        "/api/setup",
        { name: form.name.trim(), email: form.email.trim(), password: form.password, ...(setup.data?.claimTokenRequired ? { claimToken: form.claimToken.trim() } : {}) },
        { noAuthRedirect: true },
      ),
    onSuccess: (me) => {
      qc.setQueryData(["me"], me);
      qc.setQueryData(["config"], (c: object | undefined) => (c ? { ...c, needsSetup: false } : c));
      qc.setQueryData(["setup"], { needsSetup: false, claimTokenRequired: false });
      qc.invalidateQueries({ queryKey: ["config"] });
      navigate("/files", { replace: true });
    },
  });
  if (setup.isLoading) return <FullPageSpinner />;
  if (setup.data && !setup.data.needsSetup) {
    return (
      <AuthLayout title="Already set up" subtitle={`${PRODUCT_NAME} already has an administrator.`}>
        <Link to="/login">
          <Button variant="primary" className="w-full justify-center">
            Go to sign in
          </Button>
        </Link>
      </AuthLayout>
    );
  }
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });
  return (
    <AuthLayout title={`Set up ${PRODUCT_NAME}`} subtitle="Create the first account. It becomes the instance administrator.">
      <form
        className="space-y-3.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (!form.name.trim()) return setProblem("Enter your name");
          if (!EMAIL_PATTERN.test(form.email.trim())) return setProblem("Enter a valid email address");
          if (form.password.length < 10) return setProblem("Use a password of at least 10 characters");
          if (form.password !== form.confirm) return setProblem("The passwords don't match");
          setProblem(null);
          create.mutate();
        }}
      >
        <Field label="Name" htmlFor="name">
          <Input id="name" autoComplete="name" value={form.name} onChange={set("name")} autoFocus />
        </Field>
        <Field label="Email" htmlFor="email">
          <Input id="email" type="email" autoComplete="email" value={form.email} onChange={set("email")} />
        </Field>
        <Field label="Password" htmlFor="password" hint="At least 10 characters.">
          <Input id="password" type="password" autoComplete="new-password" value={form.password} onChange={set("password")} />
        </Field>
        <Field label="Confirm password" htmlFor="confirm">
          <Input id="confirm" type="password" autoComplete="new-password" value={form.confirm} onChange={set("confirm")} />
        </Field>
        {setup.data?.claimTokenRequired && (
          <Field label="Setup claim token" htmlFor="claim" hint="Printed in the server logs or stored in the setup Secret of your deployment.">
            <Input id="claim" value={form.claimToken} onChange={set("claimToken")} className="font-mono" autoComplete="off" />
          </Field>
        )}
        <FormError>{problem ?? (create.error ? (create.error instanceof ApiError && create.error.status === 403 ? "The claim token is missing or wrong." : errorMessage(create.error)) : null)}</FormError>
        <Button type="submit" variant="primary" className="w-full justify-center" loading={create.isPending}>
          Create administrator account
        </Button>
      </form>
    </AuthLayout>
  );
}

function useRequireSession() {
  const me = useMeOptional();
  const loc = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (!me.isLoading && !me.data) navigate(`/login?returnTo=${encodeURIComponent(loc.pathname + loc.search)}`, { replace: true });
  }, [me.isLoading, me.data, loc, navigate]);
  return me;
}

function ScopeList({ scopes }: { scopes: string[] }) {
  const text: Record<string, string> = {
    read: "Read your files, folders, versions and search",
    write: "Create, change, move and delete files and folders",
    admin: "Administer this instance (users, groups, settings)",
  };
  return (
    <ul className="space-y-2">
      {scopes.map((s) => (
        <li key={s} className="flex items-start gap-2 text-sm">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-accent" />
          <span>
            <span className="font-medium">{s}</span> — <span className="text-fg2">{text[s] ?? s}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

export function DevicePage() {
  const me = useRequireSession();
  const [params] = useSearchParams();
  const [code, setCode] = useState(params.get("code") ?? "");
  const [submitted, setSubmitted] = useState(params.get("code") ?? "");
  const info = useQuery({
    queryKey: ["device", submitted],
    queryFn: () => api.get<DeviceRequestInfo>(`/api/auth/device/${encodeURIComponent(submitted)}`),
    enabled: !!me.data && !!submitted,
    retry: false,
  });
  const decide = useMutation({
    mutationFn: (approve: boolean) => api.post<DeviceRequestInfo>(`/api/auth/device/${encodeURIComponent(submitted)}`, { approve }),
    onSuccess: () => info.refetch(),
  });
  if (!me.data) return <FullPageSpinner />;
  const status = decide.data?.status ?? info.data?.status;
  return (
    <AuthLayout title="Connect a device" subtitle="Approve a sign-in request from the CLI.">
      {!submitted || info.isError ? (
        <form
          className="space-y-3.5"
          onSubmit={(e) => {
            e.preventDefault();
            setSubmitted(code.trim().toUpperCase());
          }}
        >
          {info.isError && <FormError>{info.error instanceof ApiError && info.error.status === 404 ? "That code is unknown or has expired." : errorMessage(info.error)}</FormError>}
          <Field label="Code shown in your terminal" htmlFor="code">
            <Input id="code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="ABCD-EFGH" className="font-mono tracking-widest uppercase" autoFocus />
          </Field>
          <Button type="submit" variant="primary" className="w-full justify-center">
            Continue
          </Button>
        </form>
      ) : info.isLoading ? (
        <Spinner />
      ) : info.data ? (
        <div className="space-y-4">
          <div className="flex items-center gap-3 rounded-xl border border-line bg-subtle p-3">
            <Terminal className="size-5 text-muted" />
            <div className="min-w-0">
              <div className="truncate font-medium">{info.data.name}</div>
              <div className="font-mono text-xs text-muted">{info.data.userCode}</div>
            </div>
          </div>
          {status === "pending" ? (
            <>
              <p className="text-sm text-fg2">
                This device will be able to act as <span className="font-medium text-fg">{me.data.user.name}</span> with these permissions:
              </p>
              <ScopeList scopes={info.data.scopes as TokenScope[]} />
              <p className="text-xs text-muted">Only approve if you started this sign-in yourself and the code matches your terminal.</p>
              <FormError>{decide.error ? errorMessage(decide.error) : null}</FormError>
              <div className="flex gap-2">
                <Button className="flex-1 justify-center" onClick={() => decide.mutate(false)} disabled={decide.isPending}>
                  Deny
                </Button>
                <Button variant="primary" className="flex-1 justify-center" onClick={() => decide.mutate(true)} loading={decide.isPending}>
                  Approve
                </Button>
              </div>
            </>
          ) : (
            <div className="text-sm">
              {status === "approved" || status === "consumed" ? (
                <Badge tone="success">Approved — return to your terminal</Badge>
              ) : status === "denied" ? (
                <Badge tone="danger">Denied</Badge>
              ) : (
                <Badge tone="warn">This request has expired</Badge>
              )}
            </div>
          )}
        </div>
      ) : null}
    </AuthLayout>
  );
}

interface ConsentInfo {
  client: { name: string; redirectUri: string };
  scopes: TokenScope[];
  expiresAt: string;
}

export function ConsentPage() {
  const me = useRequireSession();
  const [params] = useSearchParams();
  const requestId = params.get("request") ?? "";
  const [access, setAccess] = useState<"write" | "read">("write");
  const info = useQuery({
    queryKey: ["consent", requestId],
    queryFn: () => api.get<ConsentInfo>(`/api/oauth/requests/${encodeURIComponent(requestId)}`),
    enabled: !!me.data && !!requestId,
    retry: false,
  });
  const decide = useMutation({
    mutationFn: (approve: boolean) =>
      api.post<{ redirectTo: string }>("/oauth/authorize/decision", { requestId, approve, ...(approve && info.data?.scopes.includes("write") ? { scopes: access === "read" ? ["read"] : ["read", "write"] } : {}) }),
    onSuccess: (r) => {
      window.location.href = r.redirectTo;
    },
  });
  if (!me.data) return <FullPageSpinner />;
  let host = "";
  try {
    host = info.data ? new URL(info.data.client.redirectUri).host : "";
  } catch {
    host = info.data?.client.redirectUri ?? "";
  }
  return (
    <AuthLayout title="Authorize application" subtitle={`An app wants to access your ${PRODUCT_NAME} files.`}>
      {!requestId ? (
        <FormError>Missing authorization request.</FormError>
      ) : info.isLoading ? (
        <Spinner />
      ) : info.isError ? (
        <FormError>{info.error instanceof ApiError && info.error.status === 404 ? "This authorization request is unknown or has expired. Start again from your app." : errorMessage(info.error)}</FormError>
      ) : info.data ? (
        <div className="space-y-4">
          <div className="rounded-xl border border-line bg-subtle p-3">
            <div className="font-medium">{info.data.client.name}</div>
            <div className="mt-0.5 truncate text-xs text-muted" title={info.data.client.redirectUri}>
              Will return to {host}
            </div>
          </div>
          <p className="text-sm text-fg2">
            Signed in as <span className="font-medium text-fg">{me.data.user.name}</span>. The app will be able to:
          </p>
          {info.data.scopes.includes("write") ? (
            <div className="space-y-2" role="radiogroup" aria-label="Access to grant">
              {([
                ["write", "Read and write", "See, download and search your files, and create, change, move and delete files and folders"],
                ["read", "Read only", "See, download and search your files and their history; it can't change anything"],
              ] as const).map(([v, label, desc]) => (
                <label key={v} className={`flex cursor-pointer gap-3 rounded-xl border p-3 ${access === v ? "border-accent bg-selected/50" : "border-line hover:bg-hover"}`}>
                  <input type="radio" name="access" className="mt-1 accent-[var(--accent-solid)]" checked={access === v} onChange={() => setAccess(v)} />
                  <span>
                    <span className="block text-sm font-medium">{label}</span>
                    <span className="block text-xs text-muted">{desc}</span>
                  </span>
                </label>
              ))}
            </div>
          ) : (
            <ScopeList scopes={info.data.scopes} />
          )}
          <FormError>{decide.error ? errorMessage(decide.error) : null}</FormError>
          <div className="flex gap-2">
            <Button className="flex-1 justify-center" onClick={() => decide.mutate(false)} disabled={decide.isPending}>
              Deny
            </Button>
            <Button variant="primary" className="flex-1 justify-center" onClick={() => decide.mutate(true)} loading={decide.isPending}>
              Approve
            </Button>
          </div>
        </div>
      ) : null}
    </AuthLayout>
  );
}

export function ChangePasswordPage() {
  const me = useMeOptional();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const returnTo = safeReturnTo(params.get("returnTo"));
  const [pw, setPw] = useState({ next: "", confirm: "" });
  const [problem, setProblem] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: () => api.post("/api/me/password", { newPassword: pw.next }),
    onSuccess: async () => {
      await qc.invalidateQueries();
      const fresh = await qc.fetchQuery({ queryKey: ["me"], queryFn: () => api.get<Me>("/api/me", { noAuthRedirect: true }) });
      qc.setQueryData(["me"], fresh);
      if (isServerRoute(returnTo)) window.location.assign(returnTo);
      else navigate(returnTo, { replace: true });
    },
  });
  if (me.isLoading) return <FullPageSpinner />;
  if (!me.data) return <Navigate to={`/login?returnTo=${encodeURIComponent(returnTo)}`} replace />;
  if (!me.data.user.mustChangePassword) return <Navigate to={returnTo} replace />;
  return (
    <AuthLayout
      title="Choose a new password"
      subtitle={`Hi ${me.data.user.name}. An administrator set your password; choose your own before you continue.`}
      footer={
        <button
          className="hover:text-fg hover:underline"
          onClick={async () => {
            await api.post("/api/auth/logout").catch(() => {});
            qc.clear();
            window.location.href = "/login";
          }}
        >
          Sign out
        </button>
      }
    >
      <form
        className="space-y-3.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (pw.next.length < 10) return setProblem("Use a password of at least 10 characters");
          if (pw.next !== pw.confirm) return setProblem("The passwords don't match");
          setProblem(null);
          change.mutate();
        }}
      >
        <Field label="New password" htmlFor="np" hint="At least 10 characters.">
          <Input id="np" type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} autoFocus />
        </Field>
        <Field label="Confirm new password" htmlFor="npc">
          <Input id="npc" type="password" autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} />
        </Field>
        <FormError>{problem ?? (change.error ? errorMessage(change.error) : null)}</FormError>
        <Button type="submit" variant="primary" className="w-full justify-center" loading={change.isPending}>
          Set password and continue
        </Button>
      </form>
    </AuthLayout>
  );
}
