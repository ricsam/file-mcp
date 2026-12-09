/** Account commands: auth, whoami, tokens, users, groups and administration. */
import { hostname } from "node:os";
import type {
  ApiToken,
  AuditEntry,
  DeviceCodeResponse,
  DeviceTokenResponse,
  Group,
  GroupDetail,
  GroupMember,
  InstanceSettings,
  Me,
  OidcSettings,
  Page,
  TokenScope,
  User,
  UserSummary,
} from "../shared/types";
import { CLI_ENV_PREFIX, CLI_NAME } from "../shared/brand";
import { Api, CliError, clean, hostUrl } from "./core";
import { formatDate, table, type Command, type Context } from "./cli";
import { findUser } from "./files";

function scopes(ctx: Context, fallback: TokenScope[]): TokenScope[] {
  const raw = ctx.str("scopes");
  if (!raw) return fallback;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  for (const s of list) if (!["read", "write", "admin"].includes(s)) throw new CliError(`Unknown scope ${clean(s)}; use read, write and admin.`, 2);
  if (!list.length) throw new CliError("--scopes cannot be empty.", 2);
  return [...new Set(list)] as TokenScope[];
}

/** RFC 8628 device authorization: shows the code on stderr, opens the browser, polls respecting interval and slow_down. */
async function deviceFlow(ctx: Context, api: Api, name: string, requested: TokenScope[], openBrowser: boolean): Promise<DeviceTokenResponse> {
  const code = await api.post<DeviceCodeResponse>("/api/auth/device/code", { name, scopes: requested }, { anonymous: true });
  ctx.note(`To sign in, open ${clean(code.verificationUri)} and enter the code: ${clean(code.userCode)}`);
  ctx.note(`(or open ${clean(code.verificationUriComplete)})`);
  if (openBrowser) {
    try {
      const url = new URL(code.verificationUriComplete);
      if (url.origin === api.host) ctx.io.openBrowser(url.toString());
    } catch {}
  }
  ctx.note("Waiting for approval…");
  let interval = Math.max(1, code.interval) * 1000;
  const deadline = Date.now() + code.expiresIn * 1000;
  for (;;) {
    await ctx.io.sleep(interval);
    if (Date.now() > deadline) throw new CliError("The code expired before it was approved; run the command again.", 4);
    try {
      return await api.post<DeviceTokenResponse>("/api/auth/device/token", { deviceCode: code.deviceCode }, { anonymous: true });
    } catch (e) {
      if (!(e instanceof CliError)) throw e;
      switch (e.extra.apiCode) {
        case "authorization_pending":
          continue;
        case "slow_down":
          interval += 5000;
          continue;
        case "access_denied":
          throw new CliError("Sign-in was denied in the browser.", 4);
        case "expired_token":
          throw new CliError("The code expired before it was approved; run the command again.", 4);
        default:
          throw e;
      }
    }
  }
}

const defaultName = () => `${CLI_NAME} CLI on ${hostname().slice(0, 60) || "this computer"}`;

const auth: Command[] = [
  {
    name: "auth config",
    summary: "Set or clear the default server",
    usage: "auth config --host URL | --clear",
    help: `The host is an https origin (http only on localhost). ${CLI_ENV_PREFIX}_HOST and --host override it.`,
    flags: { clear: { type: "bool", desc: "Forget the configured host" } },
    args: [0, 0],
    async run(ctx) {
      if (ctx.bool("clear")) {
        await ctx.store.saveConfig(undefined);
        return ctx.out({ host: null }, "Cleared the configured host.");
      }
      const host = ctx.str("host");
      if (!host) {
        const config = await ctx.store.readConfig();
        return ctx.out({ host: config.host ?? null, configFile: ctx.store.configFile }, config.host ? config.host : `No host configured. Run ${CLI_NAME} auth config --host https://files.example.com`);
      }
      const origin = hostUrl(host);
      await ctx.store.saveConfig(origin);
      ctx.out({ host: origin }, `Default host set to ${origin}.`);
    },
  },
  {
    name: "auth login",
    summary: "Sign in with the browser (device flow) or a token from stdin",
    usage: "auth login [--no-browser] [--name NAME] [--scopes read,write[,admin]] | auth login --with-token < token.txt",
    help: `Prints a URL and code on stderr and opens the browser; approve the request there. The token (valid 90 days) is saved\nin hosts.json with 0600 permissions. With --with-token, a personal token (${CLI_NAME === "file-mcp" ? "fmp_…" : "…"}) is read from stdin and checked.`,
    flags: {
      "no-browser": { type: "bool", desc: "Do not try to open a browser" },
      name: { type: "string", value: "NAME", desc: "Token name shown in Settings → Tokens" },
      scopes: { type: "string", value: "LIST", desc: "Comma-separated scopes (default read,write)" },
      "with-token": { type: "bool", desc: "Read a token from stdin instead of the device flow" },
    },
    args: [0, 0],
    async run(ctx) {
      const host = await ctx.host();
      if (ctx.io.env[`${CLI_ENV_PREFIX}_TOKEN`]) ctx.note(`Note: ${CLI_ENV_PREFIX}_TOKEN is set and takes precedence over the saved token.`);
      if (ctx.bool("with-token")) {
        const token = new TextDecoder().decode(await ctx.io.readStdin()).trim();
        if (!token || /\s/.test(token)) throw new CliError("Pipe exactly one token on stdin.", 2);
        const me = await new Api(host, token).get<Me>("/api/me");
        await ctx.store.saveHost(host, { token, user: me.user.email ?? me.user.handle, tokenId: (me.auth as { tokenId?: string }).tokenId ?? undefined });
        return ctx.out({ host, user: me.user, scopes: me.auth.scopes }, `Signed in to ${host} as ${clean(me.user.name)} (${clean(me.user.email ?? me.user.handle)}).`);
      }
      const api = new Api(host, undefined);
      const result = await deviceFlow(ctx, api, ctx.str("name") ?? defaultName(), scopes(ctx, ["read", "write"]), !ctx.bool("no-browser"));
      await ctx.store.saveHost(host, { token: result.accessToken, tokenId: result.apiToken.id, user: result.user.email ?? result.user.handle });
      ctx.out({ host, user: result.user, token: { ...result.apiToken } }, `Signed in to ${host} as ${clean(result.user.name)} (${clean(result.user.email ?? result.user.handle)}); scopes ${result.apiToken.scopes.join(",")}.`);
    },
  },
  {
    name: "auth logout",
    summary: "Revoke and forget the saved token for the host",
    usage: "auth logout",
    args: [0, 0],
    async run(ctx) {
      const host = await ctx.host();
      const entry = (await ctx.store.readHosts())[host];
      if (!entry) return ctx.out({ host, loggedOut: false }, `Not signed in to ${host}.`);
      let revoked = false;
      try {
        const api = new Api(host, entry.token);
        let id = entry.tokenId;
        if (!id) id = ((await api.get<Me>("/api/me")).auth as { tokenId?: string | null }).tokenId ?? undefined;
        if (id) {
          await api.delete(`/api/me/tokens/${id}`);
          revoked = true;
        }
      } catch (e) {
        if (!(e instanceof CliError)) throw e;
        if (e.extra.status === 401) revoked = true;
        else ctx.note(`Could not revoke the token on the server: ${e.message}`);
      }
      await ctx.store.saveHost(host, undefined);
      ctx.out({ host, loggedOut: true, revoked }, `Signed out of ${host}${revoked ? "" : " (the token could not be revoked; revoke it in Settings → Tokens)"}.`);
    },
  },
  {
    name: "auth status",
    summary: "Show the host, where the token comes from and who you are",
    usage: "auth status",
    args: [0, 0],
    async run(ctx) {
      const host = await ctx.host();
      const tok = await ctx.token(host);
      if (!tok.token) {
        ctx.out({ host, authenticated: false, tokenSource: "none" }, `${host}: not signed in. Run ${CLI_NAME} auth login.`);
        throw new CliError("", 4);
      }
      const me = await new Api(host, tok.token).get<Me>("/api/me");
      ctx.out(
        { host, authenticated: true, tokenSource: tok.source, user: me.user, scopes: me.auth.scopes },
        `${host}: signed in as ${clean(me.user.name)} (${clean(me.user.email ?? me.user.handle)}), role ${me.user.role}\ntoken: ${tok.source === "env" ? `${CLI_ENV_PREFIX}_TOKEN` : ctx.store.hostsFile}, scopes ${me.auth.scopes.join(",")}`,
      );
    },
  },
];

const whoami: Command = {
  name: "whoami",
  summary: "Show the signed-in user and their groups",
  usage: "whoami",
  args: [0, 0],
  async run(ctx) {
    const me = await (await ctx.api()).get<Me>("/api/me");
    ctx.out(me, [`${clean(me.user.name)} <${clean(me.user.email ?? "-")}> @${clean(me.user.handle)}  (${me.user.role})`, `scopes: ${me.auth.scopes.join(",")}`, ...(me.groups.length ? [`groups: ${me.groups.map((g) => `${g.slug} (${g.myRole})`).join(", ")}`] : [])].join("\n"));
  },
};

const tokens: Command[] = [
  {
    name: "tokens ls",
    summary: "List your active API tokens",
    usage: "tokens ls",
    args: [0, 0],
    async run(ctx) {
      const { tokens } = await (await ctx.api()).get<{ tokens: ApiToken[] }>("/api/me/tokens");
      ctx.out({ tokens }, table(["ID", "NAME", "PREFIX", "SCOPES", "SOURCE", "CREATED", "EXPIRES", "LAST USED"], tokens.map((t) => [t.id, t.clientName ?? t.name, t.prefix, t.scopes.join(","), t.source, formatDate(t.createdAt), formatDate(t.expiresAt), formatDate(t.lastUsedAt)])));
    },
  },
  {
    name: "tokens create",
    summary: "Create a new API token (approved in the browser) and print it",
    usage: "tokens create NAME [--scopes read,write[,admin]] [--no-browser]",
    help: "Tokens can only be minted from a browser session, so this runs the device flow: approve the request in the browser.\nThe token is printed on stdout once and not saved; the CLI's own sign-in is unchanged. Device-flow tokens expire after 90 days.",
    flags: {
      scopes: { type: "string", value: "LIST", desc: "Comma-separated scopes (default read,write)" },
      "expires-in-days": { type: "string", value: "N", desc: "Not supported through the device flow (tokens last 90 days); create longer-lived tokens in Settings → Tokens" },
      "no-browser": { type: "bool", desc: "Do not try to open a browser" },
    },
    args: [1, 1],
    async run(ctx) {
      if (ctx.str("expires-in-days") !== undefined) {
        const days = ctx.int("expires-in-days", 1, 365);
        if (days !== 90) ctx.note("Note: tokens created from the CLI expire after 90 days; for other lifetimes use Settings → Tokens in the web app.");
      }
      const host = await ctx.host();
      const result = await deviceFlow(ctx, new Api(host, undefined), ctx.args[0]!, scopes(ctx, ["read", "write"]), !ctx.bool("no-browser"));
      ctx.out({ token: result.accessToken, apiToken: result.apiToken }, result.accessToken);
      if (!ctx.json) ctx.note(`Created token ${clean(result.apiToken.name)} (${result.apiToken.id}), scopes ${result.apiToken.scopes.join(",")}, expires ${formatDate(result.apiToken.expiresAt)}. It is shown only once.`);
    },
  },
  {
    name: "tokens revoke",
    summary: "Revoke a token",
    usage: "tokens revoke ID",
    args: [1, 1],
    async run(ctx) {
      await (await ctx.api()).delete(`/api/me/tokens/${encodeURIComponent(ctx.args[0]!)}`);
      ctx.out({ revoked: ctx.args[0] }, `revoked ${clean(ctx.args[0])}`);
    },
  },
];

const users: Command = {
  name: "users search",
  summary: "Find users by name, handle or email",
  usage: "users search QUERY [--limit N]",
  flags: { limit: { type: "string", value: "N", desc: "Maximum results (≤ 50)" } },
  args: [1, 1],
  async run(ctx) {
    const { users } = await (await ctx.api()).get<{ users: UserSummary[] }>("/api/users", { q: ctx.args[0], limit: ctx.int("limit", 1, 50) });
    ctx.out({ users }, users.length ? table(["HANDLE", "NAME", "EMAIL"], users.map((u) => [u.handle, u.name, u.email ?? "-"])) : "No users found.");
  },
};

async function groupBySlug(api: Api, slug: string): Promise<GroupDetail> {
  return api.get<GroupDetail>(`/api/groups/${encodeURIComponent(slug.toLowerCase())}`);
}
function roleArg(value: string | undefined, flag = "--role"): "admin" | "editor" | "viewer" {
  if (value !== "admin" && value !== "editor" && value !== "viewer") throw new CliError(`${flag} must be admin, editor or viewer.`, 2);
  return value;
}
const memberRows = (members: GroupMember[]) => table(["HANDLE", "NAME", "EMAIL", "ROLE", "ADDED"], members.map((m) => [m.user.handle, m.user.name, m.user.email ?? "-", m.role, formatDate(m.addedAt)]));

const groups: Command[] = [
  {
    name: "groups ls",
    summary: "List your groups (--all: every group, administrators)",
    usage: "groups ls [--all]",
    flags: { all: { type: "bool", desc: "Every group (administrators only)" } },
    args: [0, 0],
    async run(ctx) {
      const { groups } = await (await ctx.api()).get<{ groups: Group[] }>("/api/groups", { all: ctx.bool("all") ? 1 : undefined });
      ctx.out({ groups }, groups.length ? table(["SLUG", "NAME", "ROLE", "MEMBERS", "PATH"], groups.map((g) => [g.slug, g.name, g.myRole ?? "-", g.memberCount, `/groups/${g.slug}`])) : "You are not in any group.");
    },
  },
  {
    name: "groups create",
    summary: "Create a group (you become its admin)",
    usage: "groups create NAME [--slug S] [--description D]",
    flags: { slug: { type: "string", value: "SLUG", desc: "URL/path slug (default derived from the name)" }, description: { type: "string", value: "TEXT", desc: "Description" } },
    args: [1, 1],
    async run(ctx) {
      const detail = await (await ctx.api()).post<GroupDetail>("/api/groups", { name: ctx.args[0], slug: ctx.str("slug"), description: ctx.str("description") });
      ctx.out(detail, `created group ${clean(detail.group.name)}: /groups/${detail.group.slug}`);
    },
  },
  {
    name: "groups show",
    summary: "Show a group and its members",
    usage: "groups show SLUG",
    args: [1, 1],
    async run(ctx) {
      const d = await groupBySlug(await ctx.api(), ctx.args[0]!);
      ctx.out(d, `${clean(d.group.name)} (/groups/${d.group.slug})${d.group.description ? `\n${clean(d.group.description)}` : ""}\nyour role: ${d.group.myRole ?? "-"}\n\n${memberRows(d.members)}`);
    },
  },
  {
    name: "groups add-member",
    summary: "Add a member (or change their role)",
    usage: "groups add-member SLUG USER --role admin|editor|viewer",
    flags: { role: { type: "string", value: "ROLE", desc: "admin, editor or viewer" } },
    args: [2, 2],
    async run(ctx) {
      const role = roleArg(ctx.str("role"));
      const api = await ctx.api();
      const { group } = await groupBySlug(api, ctx.args[0]!);
      const user = await findUser(api, ctx.args[1]!);
      const member = await api.put<GroupMember>(`/api/groups/${group.id}/members/${user.id}`, { role });
      ctx.out(member, `${clean(user.email ?? user.handle)} is now ${member.role} of ${group.slug}`);
    },
  },
  {
    name: "groups set-role",
    summary: "Change a member's role",
    usage: "groups set-role SLUG USER ROLE",
    args: [3, 3],
    async run(ctx) {
      const role = roleArg(ctx.args[2], "ROLE");
      const api = await ctx.api();
      const detail = await groupBySlug(api, ctx.args[0]!);
      const user = await findUser(api, ctx.args[1]!);
      if (!detail.members.some((m) => m.user.id === user.id)) throw new CliError(`${clean(ctx.args[1])} is not a member of ${detail.group.slug}; use groups add-member.`);
      const member = await api.put<GroupMember>(`/api/groups/${detail.group.id}/members/${user.id}`, { role });
      ctx.out(member, `${clean(user.email ?? user.handle)} is now ${member.role} of ${detail.group.slug}`);
    },
  },
  {
    name: "groups remove-member",
    summary: "Remove a member",
    usage: "groups remove-member SLUG USER",
    args: [2, 2],
    async run(ctx) {
      const api = await ctx.api();
      const { group } = await groupBySlug(api, ctx.args[0]!);
      const user = await findUser(api, ctx.args[1]!);
      await api.delete(`/api/groups/${group.id}/members/${user.id}`);
      ctx.out({ group: group.slug, removed: user }, `removed ${clean(user.email ?? user.handle)} from ${group.slug}`);
    },
  },
  {
    name: "groups leave",
    summary: "Leave a group",
    usage: "groups leave SLUG",
    args: [1, 1],
    async run(ctx) {
      const api = await ctx.api();
      const { group } = await groupBySlug(api, ctx.args[0]!);
      const me = await api.get<Me>("/api/me");
      await api.delete(`/api/groups/${group.id}/members/${me.user.id}`);
      ctx.out({ left: group.slug }, `left ${group.slug}`);
    },
  },
  {
    name: "groups delete",
    summary: "Permanently delete a group with its files (administrators)",
    usage: "groups delete SLUG --confirm SLUG",
    flags: { confirm: { type: "string", value: "SLUG", desc: "Repeat the slug to confirm" } },
    args: [1, 1],
    async run(ctx) {
      const slug = ctx.args[0]!.toLowerCase();
      if (ctx.str("confirm") !== slug) throw new CliError(`This permanently deletes the group, its space, files and versions. Confirm with --confirm ${clean(slug)}.`, 2);
      const api = await ctx.api();
      const { group } = await groupBySlug(api, slug);
      await api.delete(`/api/groups/${group.id}`, { body: { confirm: slug } });
      ctx.out({ deleted: slug }, `deleted group ${slug}`);
    },
  },
];

async function adminUser(api: Api, ref: string): Promise<User> {
  const needle = ref.replace(/^@/, "").toLowerCase();
  const page = await api.get<Page<User>>("/api/admin/users", { q: needle, limit: 100 });
  const match = page.items.find((u) => u.id === needle || u.handle.toLowerCase() === needle || u.email?.toLowerCase() === needle);
  if (!match) throw new CliError(`No user with email, handle or ID ${clean(ref)}.`);
  return match;
}
const userRows = (users: User[]) => table(["HANDLE", "NAME", "EMAIL", "ROLE", "STATUS", "LAST LOGIN"], users.map((u) => [u.handle, u.name, u.email ?? "-", u.role, u.status, formatDate(u.lastLoginAt)]));
async function readSecret(ctx: Context, what: string): Promise<string> {
  if (ctx.io.stdinIsTTY) throw new CliError(`Pipe the ${what} on stdin (it is never taken from arguments).`, 2);
  const value = new TextDecoder().decode(await ctx.io.readStdin()).replace(/\r?\n$/, "");
  return value;
}

const admin: Command[] = [
  {
    name: "admin users ls",
    summary: "List users",
    usage: "admin users ls [--query Q] [--status active|disabled|invited] [--limit N] [--cursor C]",
    flags: { query: { type: "string", short: "q", value: "Q", desc: "Filter by name, handle or email" }, status: { type: "string", value: "STATUS", desc: "active, disabled or invited" }, limit: { type: "string", value: "N", desc: "Page size" }, cursor: { type: "string", value: "C", desc: "Continue from nextCursor" } },
    args: [0, 0],
    async run(ctx) {
      const page = await (await ctx.api()).get<Page<User>>("/api/admin/users", { q: ctx.str("query"), status: ctx.str("status"), limit: ctx.int("limit", 1, 1000), cursor: ctx.str("cursor") });
      ctx.out(page, userRows(page.items) + (page.nextCursor ? `\n… more: --cursor ${page.nextCursor}` : ""));
    },
  },
  {
    name: "admin users create",
    summary: "Create a user (password from stdin with --password-stdin)",
    usage: "admin users create --name NAME --email EMAIL [--role admin|user] [--password-stdin] [--must-change-password] [--invited]",
    help: "Without a password the user signs in through OIDC; --invited pre-provisions an account claimed by the first OIDC sign-in with that verified email.",
    flags: {
      name: { type: "string", value: "NAME", desc: "Display name" },
      email: { type: "string", value: "EMAIL", desc: "Email" },
      role: { type: "string", value: "ROLE", desc: "admin or user (default user)" },
      "password-stdin": { type: "bool", desc: "Read an initial password from stdin" },
      "must-change-password": { type: "bool", desc: "Require a password change on first sign-in" },
      invited: { type: "bool", desc: "Create as invited" },
    },
    args: [0, 0],
    async run(ctx) {
      const name = ctx.str("name"), email = ctx.str("email");
      if (!name || !email) throw new CliError("--name and --email are required.", 2);
      const role = ctx.str("role") ?? "user";
      if (role !== "admin" && role !== "user") throw new CliError("--role must be admin or user.", 2);
      const password = ctx.bool("password-stdin") ? await readSecret(ctx, "password") : undefined;
      const user = await (await ctx.api()).post<User>("/api/admin/users", { name, email, role, password, mustChangePassword: ctx.bool("must-change-password") || undefined, status: ctx.bool("invited") ? "invited" : "active" });
      ctx.out(user, `created ${clean(user.email ?? user.handle)} (@${clean(user.handle)}, ${user.role}, ${user.status})`);
    },
  },
  {
    name: "admin users set-role",
    summary: "Make a user an administrator or a regular user",
    usage: "admin users set-role USER admin|user",
    args: [2, 2],
    async run(ctx) {
      const role = ctx.args[1];
      if (role !== "admin" && role !== "user") throw new CliError("Role must be admin or user.", 2);
      const api = await ctx.api();
      const user = await api.patch<User>(`/api/admin/users/${(await adminUser(api, ctx.args[0]!)).id}`, { role });
      ctx.out(user, `${clean(user.email ?? user.handle)} is now ${user.role}`);
    },
  },
  ...(["disable", "enable"] as const).map(
    (action): Command => ({
      name: `admin users ${action}`,
      summary: action === "disable" ? "Disable a user (signs them out, tokens stop working)" : "Re-enable a disabled user",
      usage: `admin users ${action} USER`,
      args: [1, 1],
      async run(ctx) {
        const api = await ctx.api();
        const user = await api.patch<User>(`/api/admin/users/${(await adminUser(api, ctx.args[0]!)).id}`, { status: action === "disable" ? "disabled" : "active" });
        ctx.out(user, `${clean(user.email ?? user.handle)}: ${user.status}`);
      },
    }),
  ),
  {
    name: "admin users reset-password",
    summary: "Set a user's password from stdin (signs them out everywhere)",
    usage: "admin users reset-password USER [--must-change-password] < password.txt",
    flags: { "must-change-password": { type: "bool", desc: "Require a change at next sign-in" } },
    args: [1, 1],
    async run(ctx) {
      const api = await ctx.api();
      const user = await adminUser(api, ctx.args[0]!);
      const password = await readSecret(ctx, "new password");
      await api.post(`/api/admin/users/${user.id}/password`, { password, mustChangePassword: ctx.bool("must-change-password") || undefined });
      ctx.out({ user: user.id, reset: true }, `password reset for ${clean(user.email ?? user.handle)}`);
    },
  },
  {
    name: "admin oidc show",
    summary: "Show the OIDC sign-in configuration",
    usage: "admin oidc show",
    args: [0, 0],
    async run(ctx) {
      const s = await (await ctx.api()).get<OidcSettings>("/api/admin/oidc");
      ctx.out(s, table(["FIELD", "VALUE"], Object.entries(s).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") || "-" : String(v)])));
    },
  },
  {
    name: "admin oidc set",
    summary: "Change OIDC settings (client secret only from stdin)",
    usage: "admin oidc set [--enabled true|false] [--issuer URL] [--client-id ID] [--client-secret-stdin | --clear-client-secret] [--display-name TEXT] [--scopes S] [--allow-signup true|false] [--allowed-domains a,b] [--groups-claim C] [--admin-groups a,b]",
    help: `Register the callback URL shown by ${CLI_NAME} admin oidc show with your provider.\n\nExample:\n  printf %s "$SECRET" | ${CLI_NAME} admin oidc set --enabled true --issuer https://accounts.google.com --client-id abc --client-secret-stdin`,
    flags: {
      enabled: { type: "string", value: "BOOL", desc: "Enable OIDC sign-in" },
      issuer: { type: "string", value: "URL", desc: "Issuer URL" },
      "client-id": { type: "string", value: "ID", desc: "Client ID" },
      "client-secret-stdin": { type: "bool", desc: "Read the client secret from stdin" },
      "clear-client-secret": { type: "bool", desc: "Remove the client secret" },
      "display-name": { type: "string", value: "TEXT", desc: "Sign-in button label" },
      scopes: { type: "string", value: "SCOPES", desc: 'Space-separated scopes, e.g. "openid email profile"' },
      "allow-signup": { type: "string", value: "BOOL", desc: "Create accounts on first sign-in" },
      "allowed-domains": { type: "string", value: "LIST", desc: "Comma-separated email domains (empty: any)" },
      "groups-claim": { type: "string", value: "CLAIM", desc: "Claim holding group names" },
      "admin-groups": { type: "string", value: "LIST", desc: "Comma-separated groups that make users administrators" },
    },
    args: [0, 0],
    async run(ctx) {
      const api = await ctx.api();
      const current = await api.get<OidcSettings>("/api/admin/oidc");
      const { hasClientSecret: _h, callbackUrl: _c, ...input } = current;
      const next: Record<string, unknown> = { ...input };
      const bool = (flag: string) => {
        const v = ctx.str(flag);
        if (v === undefined) return undefined;
        if (!/^(true|false)$/.test(v)) throw new CliError(`--${flag} must be true or false.`, 2);
        return v === "true";
      };
      const list = (flag: string) => (ctx.str(flag) === undefined ? undefined : ctx.str(flag)!.split(",").map((s) => s.trim()).filter(Boolean));
      const set: Record<string, unknown> = {
        enabled: bool("enabled"),
        issuer: ctx.str("issuer"),
        clientId: ctx.str("client-id"),
        displayName: ctx.str("display-name"),
        scopes: ctx.str("scopes"),
        allowSignup: bool("allow-signup"),
        allowedDomains: list("allowed-domains"),
        groupsClaim: ctx.str("groups-claim"),
        adminGroups: list("admin-groups"),
      };
      for (const [k, v] of Object.entries(set)) if (v !== undefined) next[k] = v;
      if (ctx.bool("client-secret-stdin") && ctx.bool("clear-client-secret")) throw new CliError("Use one of --client-secret-stdin and --clear-client-secret.", 2);
      if (ctx.bool("client-secret-stdin")) {
        const secret = (await readSecret(ctx, "client secret")).trim();
        if (!secret) throw new CliError("The client secret on stdin is empty; use --clear-client-secret to remove it.", 2);
        next.clientSecret = secret;
      }
      if (ctx.bool("clear-client-secret")) next.clientSecret = "";
      const saved = await api.put<OidcSettings>("/api/admin/oidc", next);
      ctx.out(saved, `OIDC ${saved.enabled ? "enabled" : "disabled"} (issuer ${clean(saved.issuer || "-")}, client secret ${saved.hasClientSecret ? "set" : "not set"}).`);
    },
  },
  {
    name: "admin oidc test",
    summary: "Run OIDC discovery against the saved (or given) issuer",
    usage: "admin oidc test [--issuer URL]",
    flags: { issuer: { type: "string", value: "URL", desc: "Issuer to test" } },
    args: [0, 0],
    async run(ctx) {
      const r = await (await ctx.api()).post<{ ok: boolean; issuer?: string; authorizationEndpoint?: string; error?: string }>("/api/admin/oidc/test", { issuer: ctx.str("issuer") });
      ctx.out(r, r.ok ? `ok: ${clean(r.issuer)} (authorization endpoint ${clean(r.authorizationEndpoint)})` : `failed: ${clean(r.error)}`);
      if (!r.ok) throw new CliError("", 1);
    },
  },
  {
    name: "admin settings show",
    summary: "Show instance settings",
    usage: "admin settings show",
    args: [0, 0],
    async run(ctx) {
      const s = await (await ctx.api()).get<InstanceSettings>("/api/admin/settings");
      ctx.out(s, table(["KEY", "VALUE"], Object.entries(s).map(([k, v]) => [k, v === null ? "null" : String(v)])));
    },
  },
  {
    name: "admin settings set",
    summary: "Change instance settings",
    usage: "admin settings set KEY=VALUE...",
    help: `Keys: groupCreation (admins|everyone), allowPublicSharing, publicListing (true|false), trashRetentionDays,\ndefaultPersonalQuotaBytes, defaultGroupQuotaBytes, maxUploadBytes, maxVersionsPerFile (numbers; null for unlimited).\n\nExample:\n  ${CLI_NAME} admin settings set groupCreation=everyone trashRetentionDays=30`,
    args: [1, 50],
    async run(ctx) {
      const api = await ctx.api();
      const current = await api.get<InstanceSettings>("/api/admin/settings");
      const next: Record<string, unknown> = { ...current };
      for (const pair of ctx.args) {
        const eq = pair.indexOf("=");
        if (eq < 1) throw new CliError(`Expected KEY=VALUE, got ${clean(pair)}.`, 2);
        const key = pair.slice(0, eq), raw = pair.slice(eq + 1);
        if (!(key in current)) throw new CliError(`Unknown setting ${clean(key)}; known: ${Object.keys(current).join(", ")}.`, 2);
        const old = (current as unknown as Record<string, unknown>)[key];
        let value: unknown = raw;
        if (raw === "null") value = null;
        else if (typeof old === "boolean" || raw === "true" || raw === "false") {
          if (raw !== "true" && raw !== "false") throw new CliError(`${key} must be true or false.`, 2);
          value = raw === "true";
        } else if (typeof old === "number" || (old === null && key !== "groupCreation")) {
          if (!/^\d+$/.test(raw)) throw new CliError(`${key} must be a non-negative integer or null.`, 2);
          value = Number(raw);
        }
        next[key] = value;
      }
      const saved = await api.put<InstanceSettings>("/api/admin/settings", next);
      ctx.out(saved, table(["KEY", "VALUE"], Object.entries(saved).map(([k, v]) => [k, v === null ? "null" : String(v)])));
    },
  },
  {
    name: "admin audit",
    summary: "Show the audit log, newest first",
    usage: "admin audit [--action ACTION] [--limit N] [--cursor C]",
    flags: { action: { type: "string", value: "ACTION", desc: "Filter by action, e.g. user.login" }, limit: { type: "string", value: "N", desc: "Page size" }, cursor: { type: "string", value: "C", desc: "Continue from nextCursor" } },
    args: [0, 0],
    async run(ctx) {
      const page = await (await ctx.api()).get<Page<AuditEntry>>("/api/admin/audit", { action: ctx.str("action"), limit: ctx.int("limit", 1, 1000), cursor: ctx.str("cursor") });
      ctx.out(page, table(["AT", "ACTOR", "ACTION", "TARGET", "IP"], page.items.map((e) => [formatDate(e.at), e.actor?.email ?? e.actor?.handle ?? "-", e.action, e.targetType ? `${e.targetType}:${e.targetId}` : "-", e.ip ?? "-"])) + (page.nextCursor ? `\n… more: --cursor ${page.nextCursor}` : ""));
    },
  },
];

export const accountCommands: Command[] = [...auth, whoami, ...tokens, users, ...groups, ...admin];
