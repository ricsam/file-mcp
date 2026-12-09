# HTTP API contract

This is the contract between the server modules, the web UI (`src/`), the CLI (`cli/`) and the MCP tools (`server/mcp/`).
Types are in `shared/types/` (import from `shared/types`). The **owner** column names the server module that implements a route:
`auth` (server/auth), `files` (server/files), `mcp` (server/mcp). Change a route only together with its consumers, and update this file.

## Conventions

- Same origin as the web app. JSON request and response bodies unless noted; IDs are UUIDs; timestamps are ISO 8601 UTC.
- **Authentication:** the `fm_session` cookie (browser) or `Authorization: Bearer <token>`: a personal/CLI token (`fmp_…`) or an OAuth access token issued to an MCP client (`fmo_…`). A present but invalid `Authorization` header is always 401, never anonymous.
- **Scopes:** session requests have every scope. Token requests need `read` for GET routes, `write` for mutations, and `admin` (plus an administrator user) for `/api/admin/*`. Missing scope: 403.
- **CSRF:** cookie-authenticated (and anonymous) non-GET requests must send `Origin` equal to `BASE_URL`, except the routes clients call without cookies (`/api/auth/device/code`, `/api/auth/device/token`, `/api/auth/oidc/*`, `/oauth/*` but not `/oauth/authorize/decision`, `/mcp`). Token requests with a foreign `Origin` are refused.
- **Errors:** every non-2xx JSON response is `{"error": {"code": ErrorCode, "message": string, "details"?: any}}` (`shared/types/common.ts`). Validation failures are 400 `invalid_request` with zod issues in `details`.
- **Not found vs forbidden:** a node, space or group the caller cannot see is 404 `not_found`; one they can see but not change is 403 `forbidden`.
- **Pagination:** `?limit=&cursor=` and `nextCursor` (null at the end). Cursors are opaque strings.
- **Access levels** (`shared/types/files.ts` `AccessLevel`): `view` < `read` < `write` < `manage`; see [architecture.md](architecture.md#access-model). Requirements below name the minimum level on the node unless stated otherwise.
- Responses for `/api/*` default to `Cache-Control: no-store`.

## Setup, sign-in and the current user (auth)

| Route | Auth | Body / query | Response |
| --- | --- | --- | --- |
| `GET /api/config` | none | | `{productName, version, allowPublicSharing, publicListing, groupCreation, maxUploadBytes, uploadChunkBytes, maxSimpleUploadBytes, oidc: {enabled, name} \| null, needsSetup}` |
| `GET /api/setup` | none | | `SetupStatus` |
| `POST /api/setup` | none | `{name, email, password, claimToken?}` | 201 `Me`; creates the first user as **admin** atomically and signs in. 409 `conflict` once any user exists; 403 `forbidden` for a missing/wrong claim token when `SETUP_TOKEN` is set. Password ≥ 10 characters. |
| `GET /api/auth/providers` | none | | `AuthProviders` |
| `POST /api/auth/login` | none | `{email, password}` | `Me` + session cookie. 401 for any wrong email/password/disabled/no-password account (one message). Failed attempts are rate limited per IP (30) and per email (10) per 15 minutes: 429 `rate_limited` with `Retry-After`. 503 `setup_required` while no user exists. |
| `POST /api/auth/logout` | any | | 204; deletes the session, clears the cookie |
| `GET /api/auth/oidc/login?returnTo=` | none | `returnTo`: same-origin path, default `/files` | 302 to the provider (state, nonce, PKCE verifier and `returnTo` in a short-lived HttpOnly `fm_oidc` cookie). If the sign-in cannot be started (not configured, provider unreachable), 302 to `/login?error=oidc_failed`. |
| `GET /api/auth/oidc/callback` | none | provider params | 302 to `returnTo`, or to `/login?returnTo=&error=<code>`: `oidc_failed` (anything that failed verification), `signup_disabled` (unknown person and `allowSignup` off), `domain_not_allowed`, `email_unverified` (no `email`, or `email_verified` is not true), `account_disabled`, `account_exists` (a non-invited account already has this email: accounts are never linked by email). |
| `GET /api/me` | user | | `Me` |
| `PATCH /api/me` | user | `{name?}` | `Me` |
| `POST /api/me/password` | session | `{currentPassword?, newPassword}` | 204. `currentPassword` required when the user has a password and `mustChangePassword` is false (403 when it is wrong; 5 wrong answers per 15 minutes, then 429). The new password must differ from the old one. Signs out other sessions. |
| `GET /api/me/tokens` | user (`read`) | | `{tokens: ApiToken[]}` (active ones: not revoked, not expired), newest first, of every source (tokens issued to OAuth clients carry `clientName`) |
| `POST /api/me/tokens` | **session only** | `{name, scopes: TokenScope[], expiresInDays: 1..365 \| null}` | 201 `CreatedApiToken`. `admin` scope only for administrators. Tokens cannot mint tokens (a leaked token must not be able to create a longer-lived one); the CLI's `tokens create` uses the device flow, approved in the browser, and prints the token instead of saving it. |
| `DELETE /api/me/tokens/:id` | session; a token of the same user with `write`; or the token itself (any scope) | | 204 (revokes). `Me.auth.tokenId` tells a token its own ID (CLI `auth logout`). |
| `GET /api/users?q=&limit=` | user | `q` matches name, handle, email (prefix/substring), `limit` ≤ 50 | `{users: UserSummary[]}` (active and invited users) |

### CLI device flow (auth)

| Route | Auth | Body | Response |
| --- | --- | --- | --- |
| `POST /api/auth/device/code` | none | `{name, scopes?: TokenScope[]}` (default `["read","write"]`) | `DeviceCodeResponse`; `verificationUri` is `BASE_URL/device`, `verificationUriComplete` adds `?code=USER-CODE`. Codes expire in 10 minutes; interval 5 s. The user code is shown as `XXXX-XXXX`. Rate limited per IP (30 codes per 10 minutes). |
| `POST /api/auth/device/token` | none | `{deviceCode}` | 200 `DeviceTokenResponse` once approved (single use; token `source: "cli"`, expires in 90 days). Otherwise 400 with code `authorization_pending`, `slow_down` (polled faster than `interval`; back off by 5 s), `access_denied` or `expired_token` (also for unknown and already used codes: a replay never returns a token). |
| `GET /api/auth/device/:userCode` | session | | `DeviceRequestInfo` (404 for unknown codes; `status` is `expired` after 10 minutes). The code may be typed loosely (`abcd efgh`). `scopes` are what approving would grant this user. |
| `POST /api/auth/device/:userCode` | session | `{approve: boolean}` | `DeviceRequestInfo`. Approving grants only scopes the user may hold (`admin` requires an administrator). 409 when the request was already answered or has expired. A request can only be answered by a browser session, never by a token. |

## Administration (auth, except spaces)

All require an administrator (`requireAdmin`).

| Route | Body / query | Response |
| --- | --- | --- |
| `GET /api/admin/users?q=&status=&cursor=&limit=` | | `Page<User>` |
| `POST /api/admin/users` | `{name, email, role, password?, mustChangePassword?, status?: "active" \| "invited"}` | 201 `User`. Without a password the user is `invited` and can only sign in through OIDC: the first OIDC sign-in whose **verified** email matches claims the account (even with `allowSignup` off). With a password the user is `active` and `mustChangePassword` defaults to **true** (the administrator knows the password). 400 for `invited` with a password and for `active` without one. 409 for a taken email. |
| `PATCH /api/admin/users/:id` | `{name?, role?, status?: "active" \| "disabled"}` | `User`. 409 when it would leave no active administrator; administrators cannot disable themselves (409). Disabling deletes sessions and makes tokens unusable. Enabling a user who has neither a password nor a linked OIDC identity makes them `invited` again. |
| `POST /api/admin/users/:id/password` | `{password, mustChangePassword?}` | 204; signs the user out everywhere (an administrator resetting their own password keeps the current session). `mustChangePassword` defaults to true (false for your own password). An `invited` user who gets a password becomes `active`. |
| `DELETE /api/admin/users/:id/sessions` | | 204; ends every browser session of the user (tokens stay valid) |
| `GET /api/admin/settings` / `PUT /api/admin/settings` | `InstanceSettings` (settings left out keep their value) | `InstanceSettings`; 400 for invalid values or unknown keys |
| `GET /api/admin/oidc` / `PUT /api/admin/oidc` | `OidcSettingsInput` (`enabled` is required; other fields left out take their defaults; `clientSecret` omitted keeps the stored secret, `""` clears it; `hasClientSecret` and `callbackUrl` from a GET are ignored) | `OidcSettings` (never returns the secret). 400 for an issuer that is not https (http only for localhost when `ALLOW_INSECURE_LOCALHOST_OIDC`), unknown fields, scopes without `openid`, bad domains. |
| `POST /api/admin/oidc/test` | `{issuer?}` (default: saved issuer) | `{ok: true, issuer, authorizationEndpoint} \| {ok: false, error}` (runs discovery only; always 200) |
| `GET /api/admin/audit?cursor=&limit=&action=` | `action`: an action (`user.role`) or a prefix (`user` matches `user.*`); `limit` ≤ 200 | `Page<AuditEntry>` newest first |
| `GET /api/admin/spaces` (files) | | `{spaces: AdminSpace[]}` (`shared/types/files.ts`): `{id, kind, name, ownerId, groupId, groupSlug, usedBytes, quotaBytes, effectiveQuotaBytes, fileCount}`. `name` is the owner's or the group's name; `quotaBytes` is the space's own override (null: the instance default applies) and `effectiveQuotaBytes` the limit in force (null: unlimited); `fileCount` counts files outside the trash. |
| `PATCH /api/admin/spaces/:id` (files) | `{quotaBytes: number \| null}` (an integer ≥ 0; 0 refuses all uploads; null removes the override) | same item shape. Audited as `space.quota`. |

## Groups (auth)

| Route | Who | Body | Response |
| --- | --- | --- | --- |
| `GET /api/groups?all=1` | user | `all=1` (administrators): every group | `{groups: Group[]}` (default: the caller's groups) |
| `POST /api/groups` | administrators, or everyone when `groupCreation` is `everyone` | `{name, slug?, description?}` | 201 `GroupDetail`; the creator becomes group admin. 409 for a taken slug. |
| `GET /api/groups/:idOrSlug` | members, administrators | | `GroupDetail` |
| `PATCH /api/groups/:id` | group admin, administrator | `{name?, slug?, description?}` | `Group` |
| `DELETE /api/groups/:id` | administrator | `{confirm: "<slug>"}` | 204; permanently deletes the group, its space, files and versions |
| `PUT /api/groups/:id/members/:userId` | group admin, administrator | `{role: GroupRole}` | `GroupMember` (adds or changes) |
| `DELETE /api/groups/:id/members/:userId` | group admin, administrator, or the member themself (leave) | | 204 |

Removing or demoting the last group admin is 409, unless the caller is an instance administrator. A group the caller may not see (not a member, not an administrator) is 404; a member without the needed role gets 403. Slugs follow `shared/names.ts` and cannot look like an ID. Only active or invited users can be added (409 for disabled ones). Deleting a group removes its members, space, files, versions, shares and unfinished uploads; unreferenced blobs are removed later by the garbage collector.

### Behaviors of the auth module worth knowing

- **Password change required.** A browser session of a user with `mustChangePassword` may only call `GET /api/me`, `POST /api/me/password`, `POST /api/auth/logout`, `GET /api/config`, `GET /api/setup` and `GET /api/auth/providers`; everything else is 403 `forbidden` with `details: {reason: "password_change_required"}`. API tokens are not affected.
- **Rate limits** (per process, in memory): failed logins (above), wrong claim tokens at `/api/setup` (10 per 15 minutes per IP), wrong current passwords (5 per 15 minutes per user), device codes (30 per 10 minutes per IP), polls of `/api/auth/device/token` (120 per minute per IP), unknown user codes on the approval page (10 per 10 minutes per user), OIDC sign-in starts (30 per minute per IP). A limited request is 429 `rate_limited` with `Retry-After` (seconds). Behind a proxy set `TRUST_PROXY` so that the client address is the real one.
- **Request bodies** of the auth routes are limited to 64 KiB (413 `payload_too_large`).

## Spaces, folders and files (files)

| Route | Requires | Body / query | Response |
| --- | --- | --- | --- |
| `GET /api/spaces` | user | | `{spaces: SpaceSummary[]}`: personal space first, then groups by name |
| `GET /api/spaces/:id` | space role | | `SpaceSummary` |
| `GET /api/spaces/:id/children` | space role | `sort=name\|updated\|size`, `order=asc\|desc`, `limit` (≤ 1000, default 200), `cursor` | `Listing` (folders first) |
| `GET /api/nodes/:id` | view | | `NodeDetail` |
| `GET /api/nodes/:id/children` | view (folders) | as for spaces | `Listing` |
| `GET /api/resolve?path=` | user (anonymous for `id:` paths of public nodes) | virtual path (`shared/paths.ts`) | `{target: ResolvedTarget}` |
| `GET /api/recent?limit=` | user | | `{items: FileNode[]}`: recently updated files in the caller's spaces and shares |
| `POST /api/folders` | write on the parent (space role write for the root) | `{spaceId, parentId: string \| null, name, ifExists?: "fail" \| "rename" \| "return"}` or `{spaceId, parentId, path: "a/b/c"}` (creates missing folders, returns the deepest) | 201 `{node: FileNode}` (200 when `return` found an existing folder) |
| `POST /api/files?spaceId=&parentId=&name=&onConflict=&message=&expectedVersionId=` | write on the parent | raw body (≤ `maxSimpleUploadBytes`); `Content-Type` is the file type | 201 `WriteResult` (new file) or 200 (new version). `onConflict`: `version` (default) adds a version to the existing file, `rename` picks "name (2).ext", `fail` → 409. |
| `PUT /api/nodes/:id/content?message=&expectedVersionId=` | write | raw body | `WriteResult`. 412 `precondition_failed` when `expectedVersionId` is not the current version. |
| `GET /api/nodes/:id/content?versionId=&disposition=inline\|attachment` | view (versions other than current: read) | | the bytes; supports `Range`/`If-None-Match`; `ETag` is the sha256. Inline only for safe types (see architecture: Serving user content). |
| `GET /api/nodes/:id/text?versionId=&maxBytes=` | view | `maxBytes` ≤ 1 MiB default 256 KiB | `{text, truncated, mimeType, size}`; 400 for binary content |
| `GET /api/nodes/:id/archive` | view (folders) | | `application/zip` stream of the folder's current files the caller can view |
| `PATCH /api/nodes/:id` | rename: write; visibility: manage | `{name?, visibility?}` | `{node: FileNode}`. 409 on a name conflict; 403 for `public` when sharing is disabled. |
| `POST /api/nodes/:id/move` | write on the node and its parent; write on the target; **manage** on the node to move across spaces | `{targetSpaceId?, targetParentId: string \| null, name?, onConflict?: "fail" \| "rename"}` | `{node}`; 400 moving into itself or a descendant |
| `POST /api/nodes/:id/copy` | view on the source; write on the target | same as move | 201 `{node}`; copies current versions only (version 1, `source: "copy"`), folders recursively |
| `DELETE /api/nodes/:id` | write on the node and on its parent | `?permanent=true` requires manage | 204; moves to trash (the node and all descendants) unless permanent |

Details:

- **Listings** are keyset-paginated: `nextCursor` is only valid with the same `sort` and `order` (400 otherwise). Names sort case-insensitively. Items carry `vpath`, `access` and counts; `SpaceSummary.quotaBytes` is the quota in force (the space's override or the instance default; null: unlimited).
- **`POST /api/folders`**: `spaceId` may be left out when `parentId` names the folder; `parentId` null/omitted is the space root. With `path` the call is `mkdir -p`: 201 when a folder was created, 200 when everything existed (a file in the way is 409). Folders nest at most 100 levels (400).
- **Uploads**: `spaceId` may be left out when `parentId` is given. A body over `maxSimpleUploadBytes` is 413 (use resumable uploads), over `maxUploadBytes` 413, over the space quota 507 `quota_exceeded`; the check uses `Content-Length` early and the streamed size at commit. `expectedVersionId` is 412 when the file's current version differs or the file does not exist (name conflicts are decided at commit time, so `rename` never overwrites). `PUT /api/nodes/:id/content` also honours `If-Match: "<sha256>"` (the content `ETag`; `*` for any existing content). The stored type is the declared `Content-Type` without parameters; a missing or generic (`application/octet-stream`) type is replaced by the type implied by the file name (for `PUT`: the previous version's type).
- **Content**: `ETag` is `"<sha256>"`, `If-None-Match` answers 304 after the access check, `Range` supports one range (`206`, unsatisfiable `416`), `If-Range` is honoured, `HEAD` works. Inline is the default for images (not SVG), audio, video, PDF and plain-text-like types (served as `text/plain; charset=utf-8`); HTML, SVG, XML, scripts and styles are attachments (`application/octet-stream`), or `text/plain` source when `disposition=inline` is requested; other types are attachments. Every response carries `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: no-referrer` and the CSP from the architecture notes.
- **`/text`** answers 400 for content that is not text (NUL bytes, invalid UTF-8; UTF-8/UTF-16 byte-order marks are understood) and cuts at `maxBytes` on a character boundary.
- **`/archive`** needs a folder (400 for files), uses the folder's name as the top-level directory, includes empty folders, the current version of every file and no trashed items; 413 beyond 65,000 entries or 3.9 GB (ZIP64 is not written).
- **`PATCH`** needs `name` or `visibility`; renaming a folder updates the virtual paths below it. Changing visibility is audited (`node.visibility`).
- **Move and copy**: `targetParentId` omitted keeps the current folder (`name` then renames); `null` is the root of `targetSpaceId` (default: the node's space). `onConflict` defaults to `fail` (409); `rename` picks "name (2).ext". A cross-space move transfers the storage usage, keeps versions and trashed descendants, drops shares to the destination's own group or personal owner and is audited (`node.move.cross_space`). A copy is private (visibility and shares are not copied), counts against the destination quota (507) and is refused into the node itself or its descendants (400).
- **Trash**: trashed nodes are 404 everywhere except `/api/trash`; `?permanent=true` therefore only applies to live nodes. Permanent deletion is audited (`node.delete`).

### Resumable uploads (files)

For files larger than `maxSimpleUploadBytes`, or whenever a proxy limits request size (Cloudflare: 100 MB).

| Route | Body | Response |
| --- | --- | --- |
| `POST /api/uploads` | `{spaceId, parentId, name, size, mimeType?, onConflict?, message?}` or `{nodeId, size, mimeType?, expectedVersionId?, message?}` for a new version | 201 `UploadSession`. Permission, name, size limit and quota are checked up front. Sessions expire after 24 h. |
| `GET /api/uploads/:id` | | `UploadSession` (only its creator) |
| `PUT /api/uploads/:id/chunks/:index` | raw bytes; `index` must equal `nextChunk`; every chunk but the last is exactly `chunkSize` | `UploadSession`; 409 with the `UploadSession` itself as `details` for an out-of-order index (or a chunk that is already stored), 400 for a wrong chunk size |
| `POST /api/uploads/:id/complete` | `{sha256?}` (64 hex digits, verified when given; the body may be empty) | `WriteResult` (201 for a new file). 400 while bytes are missing or the hash differs. Failures from the final commit (409 name taken with `onConflict: "fail"`, 412, 507, 404 parent gone) leave the session in place so the call can be repeated. |
| `DELETE /api/uploads/:id` | | 204 |

`chunkSize` is `uploadChunkBytes` from `GET /api/config`. A chunk that failed halfway is simply sent again (the server continues from the last complete chunk). Every accepted chunk extends the 24 h expiry; a user may have 100 unfinished sessions (429 beyond). Permissions and the quota are checked again at completion.

### Versions (files)

| Route | Requires | Response |
| --- | --- | --- |
| `GET /api/nodes/:id/versions` | read | `{versions: VersionSummary[]}` newest first |
| `GET /api/nodes/:id/versions/:versionId/content` | read | bytes, as `/content` |
| `POST /api/nodes/:id/versions/:versionId/restore` | write | optional body `{message}` (default "Restored version N"); `WriteResult`: a **new** version with that content (`source: "restore"`, `restoredFrom`); 200, `created: false`; counts against the quota like any version |
| `PATCH /api/nodes/:id/versions/:versionId` | write | body `{message}`; `VersionSummary` |
| `DELETE /api/nodes/:id/versions/:versionId` | manage | 204; 409 for the current version |
| `GET /api/nodes/:id/diff?from=&to=` | read | `VersionDiff` of two text versions (version IDs; defaults: previous → current). 400 for binary content or when there is no earlier version. Inputs are cut at 1 MiB and the comparison is limited to a few seconds: `truncated: true` then (with an empty `unified` when it timed out); 429 while two comparisons are already running. |

### Trash (files)

Trash is per space and visible to users with a **space role** of at least editor (owners, group admins and editors).

| Route | Requires | Response |
| --- | --- | --- |
| `GET /api/trash?spaceId=` | space role ≥ editor | `{items: TrashItem[]}` (trash roots only; all such spaces without `spaceId`) |
| `POST /api/trash/:nodeId/restore` | space role ≥ editor | `{node}`; restores to the original folder (or the space root if that is gone), renaming on conflict |
| `DELETE /api/trash/:nodeId` | manage | 204, permanent |
| `POST /api/trash/empty` | manage on the space | body `{spaceId}`; `{deleted: number}` |

Trashed items are purged after `trashRetentionDays` (0: never); `purgeAt` in `TrashItem` says when. An item whose original folder is trashed or gone is restored to the space root; items trashed on their own before their folder stay separate trash entries. The list shows at most 2,000 entries (newest first). Emptying and permanent deletion are audited (`trash.empty`, `node.delete`; retention purges as `trash.purge` without an actor).

### Sharing and visibility (files)

| Route | Requires | Body | Response |
| --- | --- | --- | --- |
| `GET /api/nodes/:id/shares` | manage | | `{shares: Share[], inherited: Array<Share & {fromNodeId, fromNodeName}>}` |
| `POST /api/nodes/:id/shares` | manage | `{principalType: "user" \| "group", principalId, role: ShareRole}` | 201 `Share` (updates the role when it exists). Sharing with yourself or the space's own group is 400. |
| `PATCH /api/shares/:id` | manage on its node | `{role}` | `Share` |
| `DELETE /api/shares/:id` | manage on its node | | 204 |
| `GET /api/shared` | user | | `{items: SharedItem[]}`: share roots shared with the caller or their groups, outside spaces where they already have a role |

Visibility is set with `PATCH /api/nodes/:id {visibility}` and inherited by descendants (the widest wins).

- `principalId` is a user ID or a group ID (404 for unknown or disabled users and unknown groups). Sharing with yourself, with the owner of a personal space, or with the group that owns the space is 400. Share changes are audited (`share.create`, `share.update`, `share.delete`).
- `inherited` lists the shares of ancestors, outermost first.
- `GET /api/shared`: one item per node shared with the caller, whether directly or through a group (the strongest share wins; direct wins ties). `label` is the node's name, suffixed `~<first 8 characters of its id>` on every share root whose name collides (case-insensitively) with another of the caller's roots; `/shared/<label>/…` paths resolve through it. Trashed roots are not listed.

### Search and public items (files)

| Route | Auth | Query | Response |
| --- | --- | --- | --- |
| `GET /api/search` | user; anonymous when `publicListing` (public items only) | `q` (required, 1–500 chars; words AND-ed, last word prefix-matched, `"quoted phrases"`), `spaceId`, `folderId` (subtree), `kind=file\|folder`, `mimePrefix` (e.g. `image/`), `modifiedAfter`, `modifiedBefore`, `limit` (≤ 100, default 20), `cursor` | `SearchResults` ranked by relevance; only nodes the caller can view, never trashed ones |
| `GET /api/public?cursor=&limit=` | anonymous when `publicListing` (always for users) | `limit` ≤ 100, default 50 | `Page<PublicItem>`: topmost public nodes, newest first (empty while `allowPublicSharing` is off) |

Search details: names are searchable as soon as a node exists; file content a moment later (text extraction runs in the background: plain text, code, HTML, PDF, Office and OpenDocument files). Every term of `q` has to match, either in the node's own name or text or in the name of a folder above it **that the caller can view**: all folders of the caller's own and group spaces, and for something shared with them or made internal/public the shared folder and the folders below it. Names of folders above that point never match and never influence a result. Hits that contain every term themselves come first, ranked by relevance (`score` above 0; names weigh more than content); hits that match only through the names of their folders follow, newest first, with `score` 0. Operators and punctuation in `q` are ignored (`report_final` is the phrase "report final"); `folderId` searches the folder's descendants; `snippet` is null when no term occurs in the file's text; `nextCursor` is opaque. `GET /api/recent` returns up to `limit` (≤ 100, default 20) files.

Anonymous visitors use the normal read routes (`GET /api/nodes/:id`, `/children`, `/content`, `/text`, `/archive`) for public nodes.

## MCP and OAuth for MCP clients (mcp)

`/mcp` is the MCP endpoint; the OAuth routes let MCP clients (Claude Code, Claude Desktop, claude.ai, …) sign in as a user instead of using a personal token. Types: `shared/types/mcp.ts`. Guide, including the list of tools (15 read tools, 14 write tools): `docs/guides/mcp.md`.

**Wire formats.** `/oauth/register`, `/oauth/token` and `/oauth/revoke` speak the RFC wire format that OAuth clients expect: snake_case fields and errors as `{"error": "invalid_grant", "error_description": "…"}` (not the `{error: {code, message}}` envelope), no cookies, no Origin check, `Cache-Control: no-store`, CORS open (`Access-Control-Allow-Origin: *`, no credentials) so browser-based clients can register and exchange codes. The consent and authorized-app routes are ordinary app APIs with the standard envelope and need a **browser session**: an access token (even an OAuth one) can never approve a request or manage apps.

| Route | Auth | Description |
| --- | --- | --- |
| `POST /mcp` (`GET`/`DELETE` → 405) | Bearer | Streamable HTTP MCP endpoint, stateless, JSON responses, body ≤ 16 MiB. Cookies never authenticate it. Anonymous or invalid token: 401 with `WWW-Authenticate: Bearer realm="file-mcp", resource_metadata="BASE_URL/.well-known/oauth-protected-resource", scope="read write"`. A token without `read`: 403 (`insufficient_scope`). Tools call the REST API internally with the caller's own `Authorization` header, so permissions, validation and errors are the REST API's; write tools are listed and callable only for tokens with `write`. |
| `GET /.well-known/oauth-protected-resource` (also with the `/mcp` suffix) | none | RFC 9728: `{resource: BASE_URL/mcp, authorization_servers: [BASE_URL], scopes_supported: ["read", "write"], bearer_methods_supported: ["header"], resource_name}` (both URLs return the same document) |
| `GET /.well-known/oauth-authorization-server` (also with the `/mcp` suffix) | none | RFC 8414: issuer `BASE_URL`, `authorization_endpoint`, `token_endpoint`, `registration_endpoint`, `revocation_endpoint`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, `grant_types_supported: ["authorization_code", "refresh_token"]`, `scopes_supported: ["read", "write"]`, `authorization_response_iss_parameter_supported: true` |
| `POST /oauth/register` | none | RFC 7591 dynamic client registration, public clients only. JSON `{client_name?, redirect_uris (1–10), grant_types?, response_types?, token_endpoint_auth_method?, scope?, client_uri?}` → 201 `OAuthClientRegistration` (`client_id`, no secret: whatever authentication method is requested, the answer says `none`; `grant_types` must be `authorization_code` and optionally `refresh_token`, `response_types` `code`). Redirect URIs must be `https:`, `http:` on a loopback host (`localhost`, `127.0.0.1`, `[::1]`; any port) or a private-use custom scheme (`cursor://…`, `com.example.app:/cb`); no fragments, credentials or dangerous schemes (`javascript:`, `data:`, `file:` …). Rate limited per IP (429). |
| `GET /oauth/authorize` | cookie | `response_type=code`, `client_id`, `redirect_uri` (exact match against the registered URIs; loopback URIs ignore the port, RFC 8252), `code_challenge` + `code_challenge_method=S256` (required), `scope` (`read`, `write`; default both; `admin` is `invalid_scope`), `state`, `resource` (RFC 8707, must be `BASE_URL/mcp`). Unknown client or unregistered `redirect_uri`: a plain HTML error page (400), never a redirect. Other errors redirect to the client with `error`, `error_description`, `state` and `iss`. Valid and signed in: stores a pending request bound to the user (10 minutes) and redirects to `/oauth/consent?request=<id>`; not signed in: redirects to `/login?returnTo=<this authorize URL>`. |
| `GET /api/oauth/requests/:id` | session | `OAuthRequestInfo`: `{requestId, client: {id, name, redirectUri}, scopes, resource, expiresAt}`. 404 for unknown, expired, already decided or other users' requests. |
| `POST /oauth/authorize/decision` | session + Origin | `{requestId, approve, scopes?}` → `{redirectTo}`. The request is consumed (single use). Approve: `redirectTo` is the client's `redirect_uri` with `code` (valid 60 seconds, single use), `state` and `iss`; `scopes` may narrow the requested scopes (`write` brings `read`). Deny: the same with `error=access_denied`. Audited (`oauth.authorize`, `oauth.deny`). |
| `POST /oauth/token` | none (public client) | Form-encoded. `grant_type=authorization_code`: `client_id`, `code`, `redirect_uri`, `code_verifier` (PKCE S256). `grant_type=refresh_token`: `client_id`, `refresh_token`, optional narrower `scope`. → `OAuthTokenResponse` `{access_token (fmo_…, 1 hour), token_type: "Bearer", expires_in, refresh_token (fmr_…), scope}`. Codes are single use (a second use revokes the tokens issued from it); refresh tokens rotate on every use and a reused one revokes the whole family (`invalid_grant`). Refresh tokens last 30 days after their last rotation, at most 180 days after the authorization. |
| `POST /oauth/revoke` | none | RFC 7009, form-encoded `token`, `client_id`, `token_type_hint?`. A refresh token revokes its whole family and the access tokens issued from it; an access token revokes only itself. Always 200 for unknown or foreign tokens. |
| `GET /api/me/apps` | session | `{apps: AuthorizedApp[]}`: clients with an active authorization (newest first); `scopes` are the union over their active grants, `lastUsedAt` the most recent use of any of their access tokens. |
| `DELETE /api/me/apps/:clientId` | session | 204; revokes every grant and access token of that client for the caller (audited `oauth.app_revoke`). 404 when the caller has no active authorization for it. |

OAuth scopes are the token scopes `read` and `write`; `admin` is never granted to OAuth clients, whoever the user is. Their access tokens have `source: "oauth"`; users revoke them through *Authorized apps* (`DELETE /api/me/apps/:clientId`).

## Other

| Route | Description |
| --- | --- |
| `GET /healthz` | liveness |
| `GET /readyz` | readiness (database reachable), `{ok, version}` |
| `GET /downloads/file-mcp.mjs` | the CLI as one Node ≥ 22 script, matching this server's version |

## Web app routes

The server serves `dist/index.html` for every non-API path without an extension. Server redirects target these routes:
`/setup`, `/login?returnTo=&error=`, `/device?code=`, `/oauth/consent?request=`, `/files` (my files), `/spaces/:spaceId`, `/f/:nodeId` (folder or file),
`/shared`, `/groups`, `/groups/:slug`, `/recent`, `/search?q=`, `/trash`, `/public`, `/p/:nodeId` (public view, no sign-in),
`/settings`, `/settings/tokens`, `/settings/apps`, `/connect` (CLI and MCP setup), `/admin`, `/admin/groups`, `/admin/auth`, `/admin/settings`, `/admin/spaces`, `/admin/audit`.
