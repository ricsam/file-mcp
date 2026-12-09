import { Database } from "bun:sqlite";

export type DB = Database;

/**
 * Migrations are identified by name and applied once, in order: the core schema first, then each module's
 * migrations in registration order (see registerMigrations). Before the first release a module may edit its own
 * migrations in place; after a release they are append-only.
 */
export interface Migration {
  name: string;
  up(db: Database): void;
}

const CORE: Migration[] = [
  {
    name: "core:001-initial",
    up(db) {
      db.exec(`
        CREATE TABLE settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          email TEXT,
          name TEXT NOT NULL,
          handle TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('admin','user')),
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled','invited')),
          password_hash TEXT,
          must_change_password INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_login_at TEXT
        );
        CREATE UNIQUE INDEX users_email ON users(email) WHERE email IS NOT NULL;
        CREATE UNIQUE INDEX users_handle ON users(handle);

        CREATE TABLE oidc_identities (
          issuer TEXT NOT NULL,
          subject TEXT NOT NULL,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          email TEXT,
          created_at TEXT NOT NULL,
          last_login_at TEXT,
          PRIMARY KEY (issuer, subject)
        );
        CREATE INDEX oidc_identities_user ON oidc_identities(user_id);

        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,                -- sha256(token) hex
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          user_agent TEXT,
          ip TEXT
        );
        CREATE INDEX sessions_user ON sessions(user_id);

        CREATE TABLE api_tokens (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,    -- sha256(token) hex
          prefix TEXT NOT NULL,
          scopes TEXT NOT NULL,               -- JSON array of TokenScope
          source TEXT NOT NULL CHECK (source IN ('manual','cli','oauth')),
          oauth_client_id TEXT,
          oauth_grant_id TEXT,
          created_at TEXT NOT NULL,
          expires_at TEXT,
          last_used_at TEXT,
          revoked_at TEXT
        );
        CREATE INDEX api_tokens_user ON api_tokens(user_id);

        CREATE TABLE device_codes (
          id TEXT PRIMARY KEY,
          device_code_hash TEXT NOT NULL UNIQUE,
          user_code TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          scopes TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending','approved','denied','consumed')),
          user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          last_polled_at TEXT
        );

        CREATE TABLE oauth_clients (
          id TEXT PRIMARY KEY,                -- client_id
          name TEXT NOT NULL,
          redirect_uris TEXT NOT NULL,        -- JSON array
          metadata TEXT NOT NULL,             -- JSON: sanitized registration metadata
          created_at TEXT NOT NULL,
          last_used_at TEXT
        );

        CREATE TABLE oauth_codes (
          code_hash TEXT PRIMARY KEY,
          client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          redirect_uri TEXT NOT NULL,
          code_challenge TEXT NOT NULL,
          scopes TEXT NOT NULL,
          resource TEXT,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          consumed_at TEXT
        );

        -- One row per refresh token; a refresh rotates to a new row in the same family.
        CREATE TABLE oauth_grants (
          id TEXT PRIMARY KEY,
          family_id TEXT NOT NULL,
          client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          refresh_token_hash TEXT NOT NULL UNIQUE,
          scopes TEXT NOT NULL,
          resource TEXT,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          rotated_at TEXT,
          revoked_at TEXT
        );
        CREATE INDEX oauth_grants_family ON oauth_grants(family_id);
        CREATE INDEX oauth_grants_user ON oauth_grants(user_id);

        CREATE TABLE groups (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE group_members (
          group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('admin','editor','viewer')),
          added_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          added_at TEXT NOT NULL,
          PRIMARY KEY (group_id, user_id)
        );
        CREATE INDEX group_members_user ON group_members(user_id);

        CREATE TABLE spaces (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('personal','group')),
          user_id TEXT UNIQUE REFERENCES users(id) ON DELETE CASCADE,
          group_id TEXT UNIQUE REFERENCES groups(id) ON DELETE CASCADE,
          quota_bytes INTEGER,                -- null: the instance default applies
          used_bytes INTEGER NOT NULL DEFAULT 0, -- sum of all version sizes of all files, trash included
          created_at TEXT NOT NULL,
          CHECK ((kind = 'personal' AND user_id IS NOT NULL AND group_id IS NULL)
              OR (kind = 'group' AND group_id IS NOT NULL AND user_id IS NULL))
        );

        CREATE TABLE nodes (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, -- stable integer key (search_index rowid)
          id TEXT NOT NULL UNIQUE,
          space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
          parent_id TEXT REFERENCES nodes(id) ON DELETE CASCADE, -- null: in the space root
          kind TEXT NOT NULL CHECK (kind IN ('file','folder')),
          name TEXT NOT NULL,
          name_key TEXT NOT NULL,             -- NFC + lowercase (shared/names.ts nameKey)
          path TEXT NOT NULL,                 -- '/<ancestor ids>/<id>/', ancestors outermost first
          depth INTEGER NOT NULL,             -- 0 for nodes in the space root
          visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','internal','public')),
          current_version_id TEXT,            -- files only
          size INTEGER NOT NULL DEFAULT 0,    -- files: current version size
          mime_type TEXT,
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          updated_at TEXT NOT NULL,
          deleted_at TEXT,                    -- set on a trashed node and all its descendants
          deleted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          trash_root_id TEXT                  -- the node the trash operation was applied to
        );
        CREATE UNIQUE INDEX nodes_unique_name ON nodes(space_id, ifnull(parent_id, ''), name_key) WHERE deleted_at IS NULL;
        CREATE INDEX nodes_parent ON nodes(space_id, parent_id);
        CREATE INDEX nodes_path ON nodes(path);
        CREATE INDEX nodes_trash ON nodes(trash_root_id) WHERE trash_root_id IS NOT NULL;
        CREATE INDEX nodes_visible ON nodes(visibility) WHERE visibility != 'private';
        CREATE INDEX nodes_updated ON nodes(updated_at);

        CREATE TABLE blobs (
          sha256 TEXT PRIMARY KEY,
          size INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE versions (
          id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
          number INTEGER NOT NULL,
          blob_sha256 TEXT NOT NULL REFERENCES blobs(sha256),
          size INTEGER NOT NULL,
          mime_type TEXT NOT NULL,
          message TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL CHECK (source IN ('upload','edit','restore','copy')),
          restored_from INTEGER,
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          UNIQUE (node_id, number)
        );
        CREATE INDEX versions_blob ON versions(blob_sha256);

        CREATE TABLE shares (
          id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
          user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
          group_id TEXT REFERENCES groups(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('viewer','editor')),
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK ((user_id IS NULL) != (group_id IS NULL))
        );
        CREATE UNIQUE INDEX shares_node_user ON shares(node_id, user_id) WHERE user_id IS NOT NULL;
        CREATE UNIQUE INDEX shares_node_group ON shares(node_id, group_id) WHERE group_id IS NOT NULL;
        CREATE INDEX shares_user ON shares(user_id) WHERE user_id IS NOT NULL;
        CREATE INDEX shares_group ON shares(group_id) WHERE group_id IS NOT NULL;

        -- Resumable chunked uploads (data lives in DATA_DIR/uploads/<id>).
        CREATE TABLE uploads (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
          parent_id TEXT,
          node_id TEXT,                       -- set when adding a version to an existing file
          name TEXT NOT NULL,
          size INTEGER NOT NULL,
          mime_type TEXT,
          chunk_size INTEGER NOT NULL,
          received_bytes INTEGER NOT NULL DEFAULT 0,
          next_chunk INTEGER NOT NULL DEFAULT 0,
          on_conflict TEXT NOT NULL CHECK (on_conflict IN ('version','rename','fail')),
          expected_version_id TEXT,
          message TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        );

        -- Full-text search over names and extracted text. rowid = nodes.seq. folder_path is legacy and always empty:
        -- folder names are matched at query time (files:003-search-folders) so private ancestors never leak.
        CREATE VIRTUAL TABLE search_index USING fts5(
          name, folder_path, content,
          tokenize = 'unicode61 remove_diacritics 2'
        );
        CREATE TABLE search_state (
          node_seq INTEGER PRIMARY KEY,
          version_id TEXT,                    -- version whose content is indexed (null for folders)
          status TEXT NOT NULL CHECK (status IN ('pending','indexed','skipped','failed')),
          error TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX search_state_pending ON search_state(status) WHERE status = 'pending';

        CREATE TABLE audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at TEXT NOT NULL,
          actor_id TEXT,
          action TEXT NOT NULL,
          target_type TEXT,
          target_id TEXT,
          details TEXT,
          ip TEXT
        );
        CREATE INDEX audit_log_at ON audit_log(at);
      `);
    },
  },
];

const moduleMigrations: Migration[] = [];

/** Modules add their own migrations (names must be unique, e.g. "files:001-…"). Call before migrate(). */
export function registerMigrations(migrations: Migration[]) {
  for (const migration of migrations) {
    if ([...CORE, ...moduleMigrations].some((m) => m.name === migration.name)) continue;
    moduleMigrations.push(migration);
  }
}

export function openDatabase(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

export function migrate(db: Database) {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  const applied = new Set((db.query("SELECT name FROM schema_migrations").all() as { name: string }[]).map((r) => r.name));
  for (const migration of [...CORE, ...moduleMigrations]) {
    if (applied.has(migration.name)) continue;
    db.transaction(() => {
      migration.up(db);
      db.query("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)").run(migration.name, new Date().toISOString());
    }).immediate();
  }
}

export const now = () => new Date().toISOString();
