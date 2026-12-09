# Architecture

file-mcp is a self-hosted file storage service with role-based access control: groups with their own spaces, private files, sharing, internal/public visibility, version history, full-text search, an MCP server for AI agents, a CLI and a web app. It is one Bun process with one SQLite database and a content-addressed blob store on one volume, delivered as a container image and Helm chart.

## Components

| Path | What |
| --- | --- |
| `server/` | Bun + Hono HTTP server. `index.ts` (Bun.serve, static web app), `app.ts` (context, middleware, modules), `config.ts`, `db.ts` (SQLite + migrations), `http.ts` (AppEnv, errors, helpers), `access.ts` (access engine), `blobs.ts` (blob store), `users-core.ts`, `groups-core.ts`, `settings-core.ts`, `auth/core.ts` (sessions, tokens, authentication and CSRF middleware), `test-utils.ts`. |
| `server/auth/` | Auth module: setup, local and OIDC sign-in, `/api/me`, tokens, device flow, users admin, groups, settings, audit. |
| `server/files/` | Files module: spaces, nodes, uploads, downloads, versions, trash, shares, visibility, search, public items, GC. |
| `server/mcp/` | MCP module: `/mcp` tools and OAuth 2.1 for MCP clients. |
| `shared/` | Code shared by server, web, CLI: `types/` (API DTOs), `names.ts` (name/slug/handle rules), `paths.ts` (virtual paths), `brand.ts`. |
| `src/` | React 19 + Vite + Tailwind 4 web app. |
| `cli/` | The `file-mcp` CLI (TypeScript, bundled to one Node script for npm and `/downloads/file-mcp.mjs`). |
| `charts/file-mcp/` | Helm chart. |
| `docs/` | User manual (Mintlify): installing and operating the Helm chart, administration, CLI and MCP guides. |
| `internal-docs/` | Developer documentation: this file, `api.md` (HTTP contract), releasing and Helm publishing. |

## Naming

The product, CLI executable, npm package (`@ricsam/file-mcp`), image (`ghcr.io/ricsam/file-mcp`) and chart (`file-mcp`) share the repository name. UI strings come from `shared/brand.ts`.

## Data model (server/db.ts)

- **users**: `role` admin|user, `status` active|disabled|invited, optional local `password_hash` (Argon2id via `Bun.password`), linked **oidc_identities** (issuer + subject).
- **sessions**, **api_tokens** (personal `manual`, CLI `cli`, OAuth `oauth`; only SHA-256 hashes stored), **device_codes**, **oauth_clients/oauth_codes/oauth_grants**.
- **groups** and **group_members** (`role` admin|editor|viewer).
- **spaces**: one `personal` space per user, one `group` space per group. `used_bytes` is the sum of all version sizes of the space's files, trash included; `quota_bytes` overrides the instance default.
- **nodes**: files and folders. `parent_id` null means the space root. `path` materializes the ancestor chain as `/<id>/<id>/…/<own id>/`, so subtree queries are prefix matches (`substr(path, 1, length(p)) = p`). `name_key` (NFC lowercase) is unique per folder among non-deleted nodes. `visibility` is set per node and inherited. Trash sets `deleted_at` on the trashed node and all its descendants, with `trash_root_id` pointing at the trashed node.
- **versions**: every content write adds a version (`number` 1, 2, …) referencing a **blob** by SHA-256; `nodes.current_version_id` points at the latest (restoring adds a new version). Copies reuse blobs.
- **shares**: a node shared with a user or a group as viewer or editor.
- **uploads**: resumable upload sessions; their bytes accumulate in `DATA_DIR/uploads/<id>`.
- **search_index** (FTS5: name, content; rowid = `nodes.seq`; the legacy `folder_path` column is always empty), **search_folders** (FTS5 over folder names) and **search_state** (indexing status per node).
- **settings** (`instance` → `InstanceSettings`, `oidc` → OIDC settings with the client secret encrypted by `SETTINGS_ENCRYPTION_KEY`), **audit_log**.

Migrations: `core:*` in `server/db.ts`, then each module's `migrations` (unique names such as `files:001-…`). Before the first release, modules may edit their own migrations in place; afterwards they are append-only. Module additions so far: `files:001-indexes` (indexes for foreign-key cascades, listings and trash; `search_state.meta_dirty`), `files:002-blob-gc` (`blobs.unreferenced_at`, maintained by triggers on `versions`, so the collector knows how long a blob has been unreferenced), `files:003-search-folders` (the folder-name index; clears legacy `folder_path` text), `mcp:001-oauth-requests` (pending OAuth authorization requests; `oauth_codes.family_id`). Internals and invariants of the files module: `server/files/README.md`.

## Access model

Implemented once in `server/access.ts`; every route and MCP tool uses it.

**Roles.** Instance: `admin` manages users, groups, OIDC, settings and audit log, but has **no implicit access to files** (they can add themselves to a group, which is audited). Group: `admin` manages members and the group and has manage access to its space; `editor` reads and writes; `viewer` reads. The first account created through `/setup` is an instance administrator.

**Levels.** `none < view < read < write < manage`. A caller's level on a node is the maximum of:

1. the **space role**: personal space owner → manage; group admin → manage, editor → write, viewer → read;
2. **shares** on the node or any ancestor, to the caller or one of their groups: editor → write, viewer → read;
3. **visibility** of the node or any ancestor: `public` → view for everyone (including anonymous visitors), `internal` → view for signed-in users. With `allowPublicSharing` off, `public` acts as `internal`.

Inheritance only widens access: a child of a public folder is public, and a share on a folder covers its subtree.

| Level | Grants |
| --- | --- |
| view | metadata, folder listings, current content, search hits. No history, no shares list. |
| read | view + version history and old versions, diffs |
| write | create folders, upload, add versions, rename, move within the space, copy in, trash and restore, restore versions, edit version messages |
| manage | write + share, change visibility, permanently delete, delete versions, empty trash, move to another space |

Structural rules on top of levels: trashing or moving a node also needs write on its parent (so a share recipient cannot remove the shared item itself from its owner's folder); moving across spaces needs manage on the node; trash listings need a space role of editor or above. Unknown or inaccessible nodes are 404.

**Breadcrumbs** start at the outermost accessible ancestor (`AccessResult.accessRootId`): the space root for members, otherwise the share root or the topmost visible (internal/public) ancestor. Names of inaccessible ancestors are never returned.

## Virtual paths

The CLI and MCP tools address nodes by `/me/…`, `/groups/<slug>/…`, `/shared/<label>/…` or `id:<uuid>[/…]` (`shared/paths.ts`); `GET /api/resolve` resolves them. `FileNode.vpath` is the caller's path to a node when one exists (null when the node is only reachable by ID, e.g. a public item). Share labels are the share root's name, suffixed `~<first 8 id chars>` when two of the caller's share roots have the same name.

## Storage

`DATA_DIR` (a PersistentVolume in Kubernetes) holds `file-mcp.sqlite` (WAL), `blobs/ab/cd/<sha256>`, `tmp/` (in-flight writes) and `uploads/` (resumable sessions). All writes stream to `tmp/`, are fsynced and renamed into place. Blobs are deduplicated by content hash; the blob store pins hashes until the referencing version is committed, and the garbage collector removes blobs that no version references (after a grace period) through `BlobStore.collect`. Back up the whole volume (stopped writer or SQLite backup API + files) together with the encryption key.

Uploads: browsers and the CLI send files ≤ `maxSimpleUploadBytes` in one request (`POST /api/files`) and larger ones as resumable chunks (`/api/uploads`), staying under proxy limits such as Cloudflare's 100 MB.

## Search

SQLite FTS5 over the node name and the extracted text of its current version. A term also matches nodes inside a folder whose name contains it, but only folders the caller can view (matched at query time against `search_folders`), so names of private parent folders never influence results for share recipients or visitors. Extraction runs in the background after each write (status in `search_state`): text and code files directly; PDF through `unpdf`; DOCX/XLSX/PPTX/ODT by reading their XML with `fflate`. Extracted text is capped per file. Queries are converted to safe FTS5 syntax and filtered in SQL with `accessFilter()`, so results only include nodes the caller can view.

## Serving user content

User files are served from the application origin, so content responses must never execute as part of the app:

- `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox` on every content response (PDF responses omit `sandbox`, which would block the browser's viewer).
- `inline` disposition only for images other than SVG, audio, video, PDF and plain text (HTML, SVG, XML and other active types are served as `text/plain` for preview or as attachments). Everything else is `attachment`.
- `X-Frame-Options: SAMEORIGIN` so the web app may embed previews.

## Authentication

- **Setup:** while no user exists, `POST /api/setup` creates the first account as administrator inside an immediate transaction. When `SETUP_TOKEN` is set (the Helm chart generates one), the claim token is required.
- **Local accounts:** email + password (Argon2id). Rate-limited login.
- **OIDC:** configured at runtime by an administrator (issuer, client ID/secret, scopes, signup policy, allowed domains, optional admin groups claim). Authorization code flow with PKCE, state and nonce via `openid-client`. Identities bind to issuer + subject; a verified email is required. Matching an email never links an existing account, except an `invited` user created by an administrator, which the first sign-in with that verified email claims. Local administrator login stays available if the provider is down.
- **Sessions:** random 32-byte cookie (`fm_session`, HttpOnly, SameSite=Lax, Secure on https), 30-day sliding expiry, only its hash stored. CSRF: Origin check on cookie-authenticated mutations.
- **Tokens:** personal tokens (`fmp_`), CLI tokens from the device flow (RFC 8628 style, 90 days), OAuth access tokens for MCP clients (`fmo_`, 1 hour, rotating refresh tokens). Scopes `read`, `write`, `admin`.

## MCP

`/mcp` is a stateless Streamable HTTP endpoint (`@modelcontextprotocol/server`). Tools mirror the REST API (they call it internally with the caller's bearer token), address nodes by virtual path or ID, and treat file content as untrusted data. MCP clients authenticate with a personal token or through OAuth 2.1 (dynamic client registration, PKCE, consent page).

## Development

```sh
bun install
bun run dev            # API on :3000 (BASE_URL=http://127.0.0.1:5173 for the Vite proxy)
bun run dev:web        # web app on :5173
bun test               # all tests (bun:test); server tests use server/test-utils.ts
bun run typecheck
```

Each module keeps its tests next to its code (`*.test.ts`) and uses `testApp()` from `server/test-utils.ts`.
