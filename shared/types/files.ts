import type { GroupRole, UserSummary } from "./auth";
import type { Timestamp } from "./common";

export type NodeKind = "file" | "folder";
/** private: space members and explicit shares; internal: also every signed-in user; public: also anonymous visitors. */
export type Visibility = "private" | "internal" | "public";
/**
 * Effective access of the caller to a node, the maximum over all sources:
 * - view: only through internal/public visibility (current content and metadata, no history, no shares)
 * - read: viewer role (group viewer or viewer share): view + version history
 * - write: editor role (group editor or editor share): create, upload, rename, move, trash, restore versions
 * - manage: personal space owner or group admin: write + share, visibility, permanent deletion, version deletion
 */
export type AccessLevel = "none" | "view" | "read" | "write" | "manage";
export type ShareRole = "viewer" | "editor";
export type ConflictPolicy = "version" | "rename" | "fail";

export interface SpaceSummary {
  id: string;
  kind: "personal" | "group";
  /** "My files" for the caller's own space, otherwise the group name. */
  name: string;
  groupId: string | null;
  groupSlug: string | null;
  ownerId: string | null;
  /** The caller's role: owner of a personal space, or the group role. */
  role: "owner" | GroupRole;
  access: AccessLevel;
  usedBytes: number;
  quotaBytes: number | null;
  /** /me or /groups/<slug> */
  vpath: string;
}

export interface VersionSummary {
  id: string;
  number: number;
  size: number;
  mimeType: string;
  sha256: string;
  message: string;
  source: "upload" | "edit" | "restore" | "copy";
  /** For source "restore": the version number whose content was restored. */
  restoredFrom: number | null;
  createdAt: Timestamp;
  createdBy: UserSummary | null;
}

export interface FileNode {
  id: string;
  kind: NodeKind;
  name: string;
  spaceId: string;
  /** null: directly in the space root. */
  parentId: string | null;
  /** Files: size of the current version; folders: 0. */
  size: number;
  mimeType: string | null;
  /** Visibility set on this node itself. */
  visibility: Visibility;
  /** The widest visibility of this node and its ancestors (after the instance's public-sharing setting). */
  effectiveVisibility: Visibility;
  access: AccessLevel;
  /** Files only. */
  currentVersion: VersionSummary | null;
  versionCount: number;
  /** Folders only: number of (non-deleted) children. */
  childCount: number | null;
  /** True when this node itself has shares (shown to callers with manage access; false otherwise). */
  shared: boolean;
  createdAt: Timestamp;
  createdBy: UserSummary | null;
  updatedAt: Timestamp;
  updatedBy: UserSummary | null;
  /** The caller's virtual path (see shared/paths.ts), or null when the node is reachable only by ID. */
  vpath: string | null;
  /** Set only for trashed nodes. */
  deletedAt: Timestamp | null;
}

export interface Breadcrumb {
  /** null for the space root. */
  id: string | null;
  name: string;
  kind: "space" | "folder";
  spaceId: string;
}

export interface NodeDetail {
  node: FileNode;
  /** From the outermost accessible ancestor (the space root, a share root or the public root) down to the parent. */
  breadcrumbs: Breadcrumb[];
  /** Present when the caller has a role in the node's space. */
  space: SpaceSummary | null;
  permissions: {
    canRead: boolean;
    canReadHistory: boolean;
    canWrite: boolean;
    canManage: boolean;
  };
}

export interface Listing {
  items: FileNode[];
  nextCursor: string | null;
}

export type SharePrincipal =
  | { type: "user"; user: UserSummary }
  | { type: "group"; group: { id: string; slug: string; name: string } };

export interface Share {
  id: string;
  nodeId: string;
  principal: SharePrincipal;
  role: ShareRole;
  createdAt: Timestamp;
  createdBy: UserSummary | null;
}

/** GET /api/shared: one entry per share root shared with the caller (directly or through a group). */
export interface SharedItem {
  node: FileNode;
  /** Unique label for /shared/<label> paths: the node name, suffixed with ~<id prefix> on collisions. */
  label: string;
  role: ShareRole;
  via: { type: "user" } | { type: "group"; group: { id: string; slug: string; name: string } };
  sharedBy: UserSummary | null;
  sharedAt: Timestamp;
  /** Space the item lives in, e.g. a group's name or the owner's name. */
  ownerLabel: string;
}

export interface TrashItem {
  node: FileNode;
  deletedAt: Timestamp;
  deletedBy: UserSummary | null;
  /** Human-readable original location, e.g. "/me/Projects/old". */
  originalPath: string;
  /** null when trash retention is unlimited. */
  purgeAt: Timestamp | null;
}

export interface SnippetPart {
  text: string;
  highlight: boolean;
}

export interface SearchHit {
  node: FileNode;
  /** Excerpt of the file's text around the terms found in it, split into highlighted and plain parts; null when no term occurs in the text. */
  snippet: SnippetPart[] | null;
  /**
   * Relevance, higher is better. 0 for a hit that matches only through the names of the folders it is in (these come
   * after all hits that contain every term themselves).
   */
  score: number;
}

export interface SearchResults {
  hits: SearchHit[];
  nextCursor: string | null;
}

/** POST /api/uploads response and GET /api/uploads/:id. */
export interface UploadSession {
  id: string;
  /** Upload chunks of exactly this size (the last one may be smaller), in order. */
  chunkSize: number;
  size: number;
  receivedBytes: number;
  nextChunk: number;
  expiresAt: Timestamp;
}

/** Result of creating or updating file content. */
export interface WriteResult {
  node: FileNode;
  version: VersionSummary;
  /** true when a new file was created, false when a version was added to an existing file. */
  created: boolean;
}

export interface VersionDiff {
  from: VersionSummary;
  to: VersionSummary;
  /** Unified diff of the text content. */
  unified: string;
  truncated: boolean;
}

/** GET /api/resolve?path= */
export type ResolvedTarget =
  | { type: "root" }
  | { type: "groups" }
  | { type: "shared" }
  | { type: "space"; space: SpaceSummary }
  | { type: "node"; node: FileNode };

/** GET /api/admin/spaces and PATCH /api/admin/spaces/:id items. */
export interface AdminSpace {
  id: string;
  kind: "personal" | "group";
  /** The owner's name (personal spaces) or the group's name. */
  name: string;
  ownerId: string | null;
  groupId: string | null;
  groupSlug: string | null;
  /** Sum of all version sizes of the space's files, trash included. */
  usedBytes: number;
  /** The space's own quota override in bytes; null: the instance default applies. */
  quotaBytes: number | null;
  /** The quota that applies (override or instance default); null: unlimited. */
  effectiveQuotaBytes: number | null;
  /** Files that are not in the trash. */
  fileCount: number;
}

/** GET /api/public: public items listing (topmost public nodes). */
export interface PublicItem {
  node: FileNode;
  ownerLabel: string;
}
