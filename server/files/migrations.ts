import type { Migration } from "../db";

/**
 * Files module migrations. Before the first release this migration may be edited in place; afterwards add new ones.
 * The core schema has FOREIGN KEYs with ON DELETE CASCADE on nodes.parent_id, versions.node_id and shares.node_id:
 * SQLite needs plain indexes on the child columns to cascade without scanning whole tables.
 */
export const migrations: Migration[] = [
  {
    name: "files:001-indexes",
    up(db) {
      db.exec(`
        CREATE INDEX nodes_parent_id ON nodes(parent_id);
        CREATE INDEX shares_node ON shares(node_id);
        CREATE INDEX uploads_user ON uploads(user_id);
        CREATE INDEX uploads_space ON uploads(space_id);
        CREATE INDEX uploads_expires ON uploads(expires_at);
        CREATE INDEX nodes_recent ON nodes(space_id, updated_at) WHERE kind = 'file' AND deleted_at IS NULL;
        CREATE INDEX nodes_trash_roots ON nodes(space_id, deleted_at) WHERE trash_root_id = id;
        ALTER TABLE search_state ADD COLUMN meta_dirty INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX search_state_dirty ON search_state(meta_dirty) WHERE meta_dirty = 1;
      `);
    },
  },
  {
    // Blob garbage collection needs to know since when a blob has had no version: triggers keep blobs.unreferenced_at
    // exact, including for versions removed by cascades (deleted nodes, spaces, groups).
    name: "files:002-blob-gc",
    up(db) {
      db.exec(`
        ALTER TABLE blobs ADD COLUMN unreferenced_at TEXT;
        CREATE INDEX blobs_unreferenced ON blobs(unreferenced_at) WHERE unreferenced_at IS NOT NULL;
        CREATE TRIGGER versions_blob_released AFTER DELETE ON versions BEGIN
          UPDATE blobs SET unreferenced_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          WHERE sha256 = OLD.blob_sha256 AND NOT EXISTS (SELECT 1 FROM versions WHERE blob_sha256 = OLD.blob_sha256);
        END;
        CREATE TRIGGER versions_blob_used AFTER INSERT ON versions BEGIN
          UPDATE blobs SET unreferenced_at = NULL WHERE sha256 = NEW.blob_sha256 AND unreferenced_at IS NOT NULL;
        END;
      `);
    },
  },
  {
    // Ancestor names are no longer copied into search_index.folder_path (which names a caller may search depends on the
    // caller, so it is decided when searching, from the folders the caller can see). Folder names get a table of their
    // own so that "which visible folders match this word" is cheap; rows written by earlier versions are cleaned up.
    name: "files:003-search-folders",
    up(db) {
      db.exec(`
        CREATE VIRTUAL TABLE search_folders USING fts5(name, tokenize = 'unicode61 remove_diacritics 2');
        INSERT INTO search_folders (rowid, name) SELECT seq, name FROM nodes WHERE kind = 'folder';
        UPDATE search_index SET folder_path = '' WHERE folder_path != '';
      `);
    },
  },
];
