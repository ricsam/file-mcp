# Files module

Spaces, folders and files, uploads, downloads, versions, trash, shares, search and storage maintenance. The HTTP
contract is in `internal-docs/api.md`, the access model in `internal-docs/architecture.md`; this file explains how the module is built and
which invariants its code relies on.

## Layout

| File | What |
| --- | --- |
| `index.ts` | `filesModule`: migrations, route registration, `start()` for the background jobs. Also exports `Presenter`, the guards and `indexerOf` for other modules and tests. |
| `guard.ts` | Who is calling (`readCaller` allows anonymous visitors, `userCaller`/`writeCaller` need a user and the token scope) and node/space loading with the required access level. Not visible: 404; visible but too little access: 403. |
| `serialize.ts` | `Presenter`: builds `FileNode`, `NodeDetail`, `SpaceSummary`, `VersionSummary`, `Share`, `TrashItem` for one request, batching the queries behind a list of nodes. |
| `paths.ts` | The caller's virtual path of a node (`/me`, `/groups/<slug>`, `/shared/<label>`), share roots and their labels, breadcrumbs, `findChild`/`freeName`. |
| `tree.ts` | Tree operations that run inside one transaction: create folder, rename, move, copy, trash, restore, delete. They check structure (names, depth, quota), not permissions. |
| `writes.ts` | Committing content: new files and versions, conflict policies, `expectedVersionId`, quota, version pruning, restore, version deletion. |
| `quota.ts` | Effective quota, `assertQuota`, `addUsage`, `repairUsage`. |
| `nodes.ts`, `spaces.ts`, `uploads.ts`, `content.ts`, `versions.ts`, `trash.ts`, `shares.ts`, `search.ts` | The routes. |
| `search-index.ts`, `indexer.ts`, `extract/` | Search index maintenance (`search_index`, `search_folders`, `search_state`), the background indexer and text extraction (see below). |
| `gc.ts` | Blob collection, trash retention, upload cleanup, repairs and the job scheduler. |
| `mime.ts`, `textdetect.ts`, `zip.ts`, `listing.ts`, `params.ts`, `util.ts` | Helpers. |
| `testing.ts`, `fixtures.ts` | Test helpers (HTTP wrappers, generated PDF/Office documents). |

## Invariants

- **Subtrees are path ranges.** `nodes.path` is `/<ancestor ids>/<id>/`. Select a subtree with
  `path >= lo AND path < hi` (`subtreeRange`), never with `substr()`/`LIKE`: only the range form uses the index.
  `accessFilter` (server/access.ts) works the same way: it turns the caller's shares and internal/public subtrees
  into path ranges once per request.
- **Names** are unique per folder among live nodes (`nodes_unique_name` is a partial index on `deleted_at IS NULL`).
  When restoring, rename *before* clearing `deleted_at`.
- **Storage usage.** `spaces.used_bytes` = the sum of all version sizes of the space's files, trash included. Every
  path that adds, removes or moves versions adjusts it in the same transaction; `repairUsage` recomputes it and a
  daily job logs drift. Tests assert `used_bytes` equals the measured sum.
- **Trash.** Trashing sets `deleted_at`/`trash_root_id` on the node and every live descendant (earlier trash roots
  below keep their own entry). Everything outside `/api/trash` treats trashed nodes as missing. Restoring goes to the
  original folder or, when that is trashed or gone, to the space root (paths and depths of the subtree are rewritten).
- **Blobs.** A blob is pinned (`BlobStore.put/putFile`) until the version row referencing it is committed; call
  `release()` in a `finally`. `blobs.unreferenced_at` (maintained by triggers, migration `files:002`) says since when no
  version uses a blob; the collector removes blobs unreferenced for over an hour through `BlobStore.collect`, and files
  in the store without a row after the same grace period.
- **Uploads.** Simple uploads stream into the blob store and commit in one transaction (`commitWrite` repeats every
  check atomically, including conflicts and quota). Resumable uploads accumulate in `DATA_DIR/uploads/<id>`; chunks are
  written at the committed offset, so a failed chunk is simply sent again; completion hard-links the file into the
  store's temp directory so a failed commit leaves the session retryable.

## Search

`search_index` (FTS5, rowid = `nodes.seq`) holds each node's own name and a file's extracted content. Its `folder_path`
column is a leftover of the first implementation and stays empty (migration `files:003` clears old rows;
`syncNodeMeta` clears any that remain). `search_folders` (FTS5, rowid = the folder's `nodes.seq`) holds the names of all
folders. `search_state` says what the indexer still has to do:

- A new node gets its index row inside the creating transaction (searchable by name immediately); a file starts
  `pending` (content not extracted).
- `status = 'pending'`: the current version has to be extracted. `meta_dirty = 1`: the node's rows may be missing or
  stale (the indexer repairs them). `status` otherwise records the outcome for `version_id`: `indexed`, `skipped`
  (with a reason) or `failed` (with the error).
- The indexer (`indexer.ts`) works through those rows in small batches, extracting text in a Worker
  (`extract/runner.ts`) with a 30 s limit per file; a stuck job terminates the worker. `kick()` is called after writes;
  tests call `await indexerOf(ctx).drain()`.
- Renaming or moving a folder touches that folder's rows only: nothing is stored about the folders *above* a node.
- Trashing needs no index change: queries join `nodes` and filter `deleted_at IS NULL`. Permanent deletion removes the
  rows; `reconcileIndex` (hourly) also removes rows of nodes deleted by cascade (a deleted group or user), restores
  missing `search_folders` rows and registers nodes without any state.

### What a query matches (search.ts)

`GET /api/search` splits the text into terms (`parseTerms`: operators and punctuation are dropped, words are quoted
and AND-ed, the last word is a prefix, `"quoted phrases"` stay together; `buildMatch` is the same expression as one
FTS5 string). **A term matches a node when it occurs in the node's own name or text, or in the name of a folder above the
node that the caller can view.** Every folder of a space the caller belongs to is viewable; for a share recipient or a
visitor of an internal/public item only the shared or visible folder and the folders below it are. The names of folders
the caller cannot see take no part in matching, ranking, snippets or any returned field. That is why ancestor names are
not stored: which ones count depends on the caller.

How it is evaluated (`rankQuery`):

1. Tier 0, the nodes that contain *every* term themselves: `search_index MATCH '{name content} : (...)'`, ranked by
   `bm25(search_index, 10, 0, 1)` (a name weighs ten times as much as the text; the column filter keeps the legacy
   `folder_path` out), then by `seq`.
2. For each term, `search_folders` gives the topmost folders the caller can view (`accessFilter` on the folder) whose
   name matches it. `coverage()` cuts their subtree ranges into pieces of the path order with a bit mask of the terms
   each piece satisfies. If no folder matches there is no tier 1 and no extra cost.
3. Tier 1, the nodes that satisfy every term but only with the help of folders, newest first, score 0: the query walks
   the pieces through `nodes_path` (`CROSS JOIN nodes n INDEXED BY nodes_path`, pieces as `json_each` rows) and requires
   for each term `mask & bit` or the term in the node itself, minus the tier-0 nodes. The hint is needed: without it
   SQLite prefers `nodes_parent (space_id=?)` and reads the whole space once per piece (seconds instead of
   milliseconds); `search-folders.test.ts` asserts the plan.
4. Snippets highlight the terms that occur in a file's text, for both tiers.

`SEARCH_LIMITS.ancestorFolders` (5000, summed over the terms of one query) bounds how many folders a query expands; a
term that names more folders only matches nodes by their own name and text. Offsets page through both tiers.

Known limit: bm25 uses the collection statistics of the whole index (document counts and frequencies), which include
nodes the caller cannot see. That is inherent in one shared FTS index: it can only shift scores a little and never
reveals a name, but a caller who deliberately plants words in their own files could measure how rare a word is
overall. Tokens of ancestors do not enter the row length or any match.

## Background jobs (`gc.ts`, started by `filesModule.start`)

Search indexing (on demand and every 30 s), trash retention (15 min), blob collection (15 min), upload and temp file
cleanup (30 min), index reconciliation (hourly), storage usage repair and orphan blob file removal (daily). All are
safe to run twice and are exported for tests.

## Limits worth knowing

- Folder nesting is limited to 100 levels; a folder archive to 65,000 entries and 3.9 GB (fflate writes no ZIP64).
- Text extraction caps: 2,000,000 characters per file, 4 MiB read from plain text, 50 MiB for PDF/Office files.
- Listings sort in SQLite with a temporary B-tree per page; fine for tens of thousands of children per folder.
- Diffs: 1 MiB per side, 4 s, two at a time (`DIFF_LIMITS`).
