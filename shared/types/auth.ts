import type { Timestamp } from "./common";

/** Instance-wide role. Administrators manage users, groups, OIDC and settings, but get no implicit access to files. */
export type SystemRole = "admin" | "user";
/** invited: pre-provisioned by an administrator, claimed by the first OIDC sign-in with that verified email. */
export type UserStatus = "active" | "disabled" | "invited";
/** Role inside a group. admin: manage members and the group, manage its files; editor: read/write; viewer: read. */
export type GroupRole = "admin" | "editor" | "viewer";
/** Token scopes. read: GET endpoints and read MCP tools; write: mutations; admin: /api/admin (still requires an admin user). */
export type TokenScope = "read" | "write" | "admin";

/** What any signed-in user may see about another user (directory, pickers, authorship). */
export interface UserSummary {
  id: string;
  name: string;
  handle: string;
  email: string | null;
}

export interface User extends UserSummary {
  role: SystemRole;
  status: UserStatus;
  hasPassword: boolean;
  oidcLinked: boolean;
  mustChangePassword: boolean;
  personalSpaceId: string;
  createdAt: Timestamp;
  lastLoginAt: Timestamp | null;
}

export interface Group {
  id: string;
  slug: string;
  name: string;
  description: string;
  spaceId: string;
  memberCount: number;
  /** The caller's role, or null when the caller is not a member (administrators listing all groups). */
  myRole: GroupRole | null;
  createdAt: Timestamp;
}

export interface GroupMember {
  user: UserSummary;
  role: GroupRole;
  addedAt: Timestamp;
}

export interface GroupDetail {
  group: Group;
  members: GroupMember[];
}

/** GET /api/me */
export interface Me {
  user: User;
  groups: Group[];
  auth: {
    method: "session" | "token";
    scopes: TokenScope[];
    /** The ID of the token that authenticated this request (see DELETE /api/me/tokens/:id); null for browser sessions. */
    tokenId: string | null;
  };
}

/** GET /api/config: public client configuration, no authentication needed. */
export interface PublicConfig {
  productName: string;
  version: string;
  allowPublicSharing: boolean;
  publicListing: boolean;
  groupCreation: "admins" | "everyone";
  /** Largest single file in bytes (instance setting). */
  maxUploadBytes: number;
  /** Chunk size of resumable uploads; every chunk but the last has exactly this size. */
  uploadChunkBytes: number;
  /** Files up to this size are uploaded with one request (POST /api/files); larger ones use /api/uploads. */
  maxSimpleUploadBytes: number;
  oidc: { enabled: true; name: string } | null;
  needsSetup: boolean;
}

/** GET /api/setup */
export interface SetupStatus {
  needsSetup: boolean;
  claimTokenRequired: boolean;
}

/** GET /api/auth/providers */
export interface AuthProviders {
  local: boolean;
  oidc: { enabled: true; name: string } | null;
}

export interface ApiToken {
  id: string;
  name: string;
  /** First characters of the token, for recognition. The full token is shown only once, on creation. */
  prefix: string;
  scopes: TokenScope[];
  source: "manual" | "cli" | "oauth";
  /** OAuth client name for tokens issued to MCP clients. */
  clientName: string | null;
  createdAt: Timestamp;
  expiresAt: Timestamp | null;
  lastUsedAt: Timestamp | null;
}

/** POST /api/me/tokens response; token is shown once. */
export interface CreatedApiToken {
  token: string;
  apiToken: ApiToken;
}

/** POST /api/auth/device/code response (RFC 8628 shaped, camelCase). */
export interface DeviceCodeResponse {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

/** POST /api/auth/device/token: pending → 428 {error:{code:"authorization_pending"}}-style errors are listed in internal-docs/api.md. */
export interface DeviceTokenResponse {
  accessToken: string;
  tokenType: "Bearer";
  apiToken: ApiToken;
  user: User;
}

/** GET /api/auth/device/:userCode (approval page). */
export interface DeviceRequestInfo {
  userCode: string;
  name: string;
  scopes: TokenScope[];
  expiresAt: Timestamp;
  status: "pending" | "approved" | "denied" | "consumed" | "expired";
}

export interface OidcSettings {
  enabled: boolean;
  /** Button label on the sign-in page, e.g. "Sign in with Google". */
  displayName: string;
  issuer: string;
  clientId: string;
  hasClientSecret: boolean;
  /** Space-separated scopes; must include openid. Default "openid email profile". */
  scopes: string;
  /** Create accounts for new identities on first sign-in. Off: only invited or linked users may sign in. */
  allowSignup: boolean;
  /** Restrict sign-ins to these email domains; empty allows any verified email. */
  allowedDomains: string[];
  /** Optional ID-token/userinfo claim holding group names, e.g. "groups". */
  groupsClaim: string;
  /** Users whose groupsClaim contains one of these become (and stay) instance administrators. Empty: never. */
  adminGroups: string[];
  /** Read-only: the redirect URI to register with the provider. */
  callbackUrl: string;
}

/** PUT /api/admin/oidc body. clientSecret: omit to keep, "" to clear. */
export type OidcSettingsInput = Omit<OidcSettings, "hasClientSecret" | "callbackUrl"> & { clientSecret?: string };

export interface InstanceSettings {
  /** Who may create groups. Creators become group admins. */
  groupCreation: "admins" | "everyone";
  /** Off: "public" items are treated as "internal" (signed-in users only) and new public visibility is refused. */
  allowPublicSharing: boolean;
  /** List public items on the anonymous /public page and allow anonymous search of public items. */
  publicListing: boolean;
  /** Days items stay in trash before permanent deletion. 0 keeps them until emptied. */
  trashRetentionDays: number;
  /** Per-space storage quota defaults in bytes (all versions count); null is unlimited. */
  defaultPersonalQuotaBytes: number | null;
  defaultGroupQuotaBytes: number | null;
  /** Largest single file in bytes. */
  maxUploadBytes: number;
  /** Keep at most this many versions per file (oldest non-current versions are pruned); null keeps all. */
  maxVersionsPerFile: number | null;
}

export interface AuditEntry {
  id: number;
  at: Timestamp;
  actor: UserSummary | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  details: Record<string, unknown> | null;
  ip: string | null;
}

/** An OAuth client (MCP client) the user has authorized; GET /api/me/apps. */
export interface AuthorizedApp {
  clientId: string;
  clientName: string;
  scopes: TokenScope[];
  authorizedAt: Timestamp;
  lastUsedAt: Timestamp | null;
}

/** POST /api/admin/oidc/test response (discovery only). */
export type OidcTestResult = { ok: true; issuer: string; authorizationEndpoint: string } | { ok: false; error: string };

// Request bodies of the auth routes (internal-docs/api.md). Optional fields may be omitted.

export interface SetupRequest {
  name: string;
  email: string;
  /** At least 10 characters. */
  password: string;
  /** Required when the server was started with SETUP_TOKEN. */
  claimToken?: string;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface UpdateMeRequest {
  name?: string;
}

export interface ChangePasswordRequest {
  /** Required when the user has a password and mustChangePassword is false. */
  currentPassword?: string;
  newPassword: string;
}

export interface CreateTokenRequest {
  name: string;
  /** `read` is always included; `admin` is only available to administrators. */
  scopes: TokenScope[];
  /** 1..365, or null for a token that never expires. */
  expiresInDays: number | null;
}

export interface DeviceCodeRequest {
  /** Shown on the approval page and used as the token's name, e.g. "file-mcp CLI on laptop". */
  name: string;
  /** Default ["read", "write"]. */
  scopes?: TokenScope[];
}

export interface DeviceDecisionRequest {
  approve: boolean;
}

export interface AdminCreateUserRequest {
  name: string;
  email: string;
  role: SystemRole;
  /** At least 10 characters. Without a password the user is `invited` and signs in through OIDC. */
  password?: string;
  /** Default true when a password is given: the administrator knows it, so the user must replace it. */
  mustChangePassword?: boolean;
  /** `invited` (the default without a password) users are claimed by the first OIDC sign-in with their verified email. */
  status?: "active" | "invited";
}

export interface AdminUpdateUserRequest {
  name?: string;
  role?: SystemRole;
  status?: "active" | "disabled";
}

export interface AdminResetPasswordRequest {
  password: string;
  /** Default true. */
  mustChangePassword?: boolean;
}

export interface CreateGroupRequest {
  name: string;
  /** Derived from the name when omitted. */
  slug?: string;
  description?: string;
}

export interface UpdateGroupRequest {
  name?: string;
  slug?: string;
  description?: string;
}

/** DELETE /api/groups/:id body: the group's slug, typed to confirm. */
export interface DeleteGroupRequest {
  confirm: string;
}

export interface SetGroupMemberRequest {
  role: GroupRole;
}
