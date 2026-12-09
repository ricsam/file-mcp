/**
 * Tools that change things. They are registered only for tokens with the `write` scope; the REST API enforces the
 * rest (access levels, quotas, name rules), so a refused operation comes back as a tool error.
 */
import { z } from "zod";
import { guessMime } from "../../files/mime";
import type { FileNode, GroupDetail, GroupMember, Share, ShareRole, UserSummary, Visibility, WriteResult } from "../../../shared/types";
import { RestError } from "../rest";
import { MAX_WRITE_BYTES, decodeBase64 } from "../text";
import {
  type Container,
  type ToolContext,
  type ToolDef,
  ToolInputError,
  additive,
  compact,
  defineTool,
  destructive,
  ensureContainer,
  idField,
  isUuid,
  nodeInfo,
  pathField,
  person,
  resolveContainer,
  resolveFile,
  resolveNode,
  resolvePath,
  splitTarget,
  target,
  versionIdField,
  versionNumberField,
} from "./common";

const MIME_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}(?:\s*;\s*[A-Za-z0-9-]+=[A-Za-z0-9._-]+)*$/;
const messageField = z.string().max(500).optional().describe("Version message, like a commit message (up to 500 characters).");
const roleField = z.enum(["viewer", "editor"]).describe("viewer can read (and see history); editor can also change, add, rename, move and delete.");
const userField = z.string().min(1).max(320).describe("A user: email address, handle (with or without @) or user ID.");
const groupField = z.string().min(1).max(100).describe("A group: slug or ID.");

// ---------------------------------------------------------------------------------------------------------------
// People and groups

async function resolveUser(ctx: ToolContext, reference: string): Promise<UserSummary> {
  const ref = reference.trim().replace(/^@/, "");
  if (isUuid(ref)) return { id: ref.toLowerCase(), name: ref, handle: ref, email: null };
  const { users } = await ctx.rest.json<{ users: UserSummary[] }>("GET", "/api/users", { query: { q: ref, limit: 50 } });
  const lower = ref.toLowerCase();
  const exact = users.filter((user) => user.handle.toLowerCase() === lower || (user.email ?? "").toLowerCase() === lower);
  if (exact.length === 1) return exact[0]!;
  const named = users.filter((user) => user.name.toLowerCase() === lower);
  if (exact.length === 0 && named.length === 1) return named[0]!;
  const candidates = exact.length > 0 ? exact : users;
  if (candidates.length === 0) throw new ToolInputError(`No user matches "${reference}". Use their email address or handle.`);
  throw new ToolInputError(`"${reference}" matches several users (${candidates.slice(0, 5).map((user) => `${person(user)} ${user.email ?? ""}`.trim()).join("; ")}); use an email address or handle.`);
}

async function resolveGroup(ctx: ToolContext, reference: string): Promise<GroupDetail> {
  return ctx.rest.json<GroupDetail>("GET", `/api/groups/${encodeURIComponent(reference.trim())}`);
}

/** Who a share or unshare is about: exactly one of user and group. */
async function principal(ctx: ToolContext, input: { user?: string; group?: string }) {
  if ((input.user === undefined) === (input.group === undefined)) throw new ToolInputError("Provide exactly one of user or group");
  if (input.user !== undefined) return { principalType: "user" as const, principalId: (await resolveUser(ctx, input.user)).id };
  return { principalType: "group" as const, principalId: (await resolveGroup(ctx, input.group!)).group.id };
}

function shareInfo(share: Share) {
  return {
    shareId: share.id,
    with: share.principal.type === "user" ? { user: person(share.principal.user), id: share.principal.user.id } : { group: share.principal.group.slug, name: share.principal.group.name, id: share.principal.group.id },
    role: share.role,
  };
}

function memberInfo(member: GroupMember) {
  return { user: person(member.user), id: member.user.id, email: member.user.email, role: member.role, addedAt: member.addedAt };
}

// ---------------------------------------------------------------------------------------------------------------
// Writing content

/** The MIME type to declare: the caller's, else the file name's, else text/plain for text and octet-stream for bytes. */
function declaredMime(name: string, explicit: string | undefined, isText: boolean): string {
  if (explicit) return explicit;
  return guessMime(name) ?? (isText ? "text/plain" : "application/octet-stream");
}

function contentBytes(input: { content?: string; contentBase64?: string }): { bytes: Uint8Array<ArrayBuffer>; isText: boolean } {
  if ((input.content === undefined) === (input.contentBase64 === undefined)) throw new ToolInputError("Provide exactly one of content (UTF-8 text) or contentBase64 (bytes)");
  let bytes: Uint8Array<ArrayBuffer>;
  if (input.content !== undefined) bytes = new TextEncoder().encode(input.content);
  else {
    const decoded = decodeBase64(input.contentBase64!);
    if (!decoded) throw new ToolInputError("contentBase64 is not valid base64");
    bytes = decoded;
  }
  if (bytes.length > MAX_WRITE_BYTES) throw new ToolInputError(`The content is ${bytes.length} bytes; write_file accepts at most ${MAX_WRITE_BYTES / 1024 / 1024} MiB. Upload larger files with the CLI or the web app.`);
  return { bytes, isText: input.content !== undefined };
}

/** The folder to write into; a missing one is reported with the way to create it. */
async function parentFolder(ctx: ToolContext, parentPath: string, create: boolean, flag: string): Promise<Container> {
  try {
    return await ensureContainer(ctx.rest, parentPath, create);
  } catch (error) {
    if (!create && error instanceof RestError && error.status === 404)
      throw new RestError(404, "not_found", `${error.message} (the folder ${parentPath} does not exist: create it with create_folder, or pass ${flag}: true)`, error.details);
    throw error;
  }
}

/** The node at a path, or null when nothing is there (including when a folder above it is missing). */
async function existingNode(ctx: ToolContext, path: string): Promise<FileNode | null> {
  try {
    const resolved = await resolvePath(ctx.rest, path);
    if (resolved.type === "node") return resolved.node;
    return null;
  } catch (error) {
    if (error instanceof RestError && error.status === 404) return null;
    throw error;
  }
}

const writeResult = (result: WriteResult, baseUrl: string) => ({ created: result.created, ...nodeInfo(result.node, baseUrl) });

// ---------------------------------------------------------------------------------------------------------------

export const writeTools: ToolDef[] = [
  defineTool({
    name: "write_file",
    title: "Write a file",
    description:
      "Create a file, or add a new version to an existing one (the previous content stays in the version history). Give the text as content, or any bytes as contentBase64 (up to 10 MiB). Address the file by path (/me/Notes/todo.md; the folder must exist unless createParents is true) or, to update a file you found earlier, by id. If the file exists, onConflict decides: version (default) adds a version, rename saves as \"name (2).ext\", fail errors. When you change a file you read before, pass expectedVersionId (its current version id from read_file or stat) so a concurrent edit is not overwritten; on precondition_failed re-read, merge and retry.",
    write: true,
    annotations: additive(false),
    input: {
      ...target,
      content: z.string().max(MAX_WRITE_BYTES).optional().describe("The file's text (UTF-8). Alternative to contentBase64."),
      contentBase64: z.string().max(Math.ceil((MAX_WRITE_BYTES * 4) / 3) + 16).optional().describe("The file's bytes, base64 encoded. Alternative to content."),
      mimeType: z.string().regex(MIME_TYPE).optional().describe("MIME type; by default derived from the file name."),
      message: messageField,
      expectedVersionId: versionIdField.optional().describe("The version you based your change on; the write fails with precondition_failed when the file has a newer one."),
      onConflict: z.enum(["version", "rename", "fail"]).optional().describe("When a file with this name exists (default version)."),
      createParents: z.boolean().optional().describe("Create missing parent folders (default false)."),
    },
    async run(input, ctx) {
      const { bytes, isText } = contentBytes(input);
      if (input.id !== undefined && input.path !== undefined) throw new ToolInputError("Provide either path or id, not both");
      if (input.id === undefined && input.path === undefined) throw new ToolInputError("Provide path (for example /me/Notes/todo.md) or id of an existing file");
      const update = (node: FileNode) =>
        ctx.rest.json<WriteResult>("PUT", `/api/nodes/${node.id}/content`, {
          query: { message: input.message, expectedVersionId: input.expectedVersionId },
          body: bytes,
          // A generic type lets the server keep the file's type (or derive it from the name).
          headers: { "Content-Type": input.mimeType ?? "application/octet-stream" },
        });
      if (input.id !== undefined) return writeResult(await update(await resolveFile(ctx.rest, { id: input.id })), ctx.baseUrl);

      const path = input.path!;
      const existing = await existingNode(ctx, path);
      if (existing) {
        if (existing.kind === "folder") throw new ToolInputError(`${path} is a folder, not a file`);
        if (input.onConflict === "fail") throw new RestError(409, "conflict", `A file named "${existing.name}" already exists at ${path}`);
        if (input.onConflict !== "rename") return writeResult(await update(existing), ctx.baseUrl);
      }
      const { parentPath, name } = splitTarget(path);
      const parent = await parentFolder(ctx, parentPath, input.createParents === true, "createParents");
      const result = await ctx.rest.json<WriteResult>("POST", "/api/files", {
        query: { spaceId: parent.spaceId, parentId: parent.parentId ?? undefined, name, onConflict: input.onConflict, message: input.message, expectedVersionId: input.expectedVersionId },
        body: bytes,
        headers: { "Content-Type": declaredMime(name, input.mimeType, isText) },
      });
      return writeResult(result, ctx.baseUrl);
    },
  }),

  defineTool({
    name: "create_folder",
    title: "Create a folder",
    description: "Create a folder at a path such as /me/Projects/2026. With parents true, missing folders above it are created too and an existing folder is not an error (like mkdir -p).",
    write: true,
    annotations: additive(true),
    input: {
      path: pathField.describe("Path of the new folder, e.g. /me/Projects/2026."),
      parents: z.boolean().optional().describe("Create missing parent folders; succeed when the folder already exists."),
    },
    async run(input, ctx) {
      const { parentPath, name } = splitTarget(input.path);
      const parent = await parentFolder(ctx, parentPath, input.parents === true, "parents");
      const { node } = await ctx.rest.json<{ node: FileNode }>("POST", "/api/folders", {
        json: { spaceId: parent.spaceId, parentId: parent.parentId, name, ifExists: input.parents ? "return" : "fail" },
      });
      return nodeInfo(node, ctx.baseUrl);
    },
  }),

  defineTool({
    name: "rename",
    title: "Rename a file or folder",
    description: "Rename a file or folder in place (it stays in the same folder). Needs write access. Fails when the new name is taken.",
    write: true,
    annotations: additive(false),
    input: { ...target, newName: z.string().min(1).max(255).describe("The new name (no slashes).") },
    async run(input, ctx) {
      const node = await resolveNode(ctx.rest, input);
      const { node: renamed } = await ctx.rest.json<{ node: FileNode }>("PATCH", `/api/nodes/${node.id}`, { json: { name: input.newName } });
      return { renamedFrom: node.vpath, ...nodeInfo(renamed, ctx.baseUrl) };
    },
  }),

  defineTool({
    name: "move",
    title: "Move a file or folder",
    description:
      "Move a file or folder into another folder or space root (destination, e.g. /me/Archive or /groups/design), optionally renaming it. Needs write access to the item, its folder and the destination; moving to another space needs manage access. onConflict: fail (default) or rename (\"name (2).ext\").",
    write: true,
    annotations: additive(false),
    input: {
      ...target,
      destination: z.string().min(1).max(4096).describe("The folder (or space root such as /me) to move into."),
      newName: z.string().min(1).max(255).optional().describe("Rename while moving."),
      onConflict: z.enum(["fail", "rename"]).optional().describe("When the destination has an item with that name (default fail)."),
    },
    async run(input, ctx) {
      const node = await resolveNode(ctx.rest, input);
      const destination = await resolveContainer(ctx.rest, input.destination);
      const { node: moved } = await ctx.rest.json<{ node: FileNode }>("POST", `/api/nodes/${node.id}/move`, {
        json: { targetSpaceId: destination.spaceId, targetParentId: destination.parentId, name: input.newName, onConflict: input.onConflict },
      });
      return { movedFrom: node.vpath, ...nodeInfo(moved, ctx.baseUrl) };
    },
  }),

  defineTool({
    name: "copy",
    title: "Copy a file or folder",
    description:
      "Copy a file or folder (recursively; only current versions are copied, as version 1) into another folder or space root, optionally under a new name. Needs view access to the source and write access to the destination. onConflict: fail (default) or rename.",
    write: true,
    annotations: additive(false),
    input: {
      ...target,
      destination: z.string().min(1).max(4096).describe("The folder (or space root such as /me) to copy into."),
      newName: z.string().min(1).max(255).optional().describe("Name of the copy (default: the same name)."),
      onConflict: z.enum(["fail", "rename"]).optional().describe("When the destination has an item with that name (default fail)."),
    },
    async run(input, ctx) {
      const node = await resolveNode(ctx.rest, input);
      const destination = await resolveContainer(ctx.rest, input.destination);
      const { node: copy } = await ctx.rest.json<{ node: FileNode }>("POST", `/api/nodes/${node.id}/copy`, {
        json: { targetSpaceId: destination.spaceId, targetParentId: destination.parentId, name: input.newName, onConflict: input.onConflict },
      });
      return { copiedFrom: node.vpath, ...nodeInfo(copy, ctx.baseUrl) };
    },
  }),

  defineTool({
    name: "delete",
    title: "Move to trash",
    description:
      "Move a file or folder (with everything in it) to the trash. This does not delete permanently: restore it with restore_from_trash (use list_trash to find it) until the trash is purged. Needs write access to the item and its folder.",
    write: true,
    annotations: destructive(true),
    input: target,
    async run(input, ctx) {
      const node = await resolveNode(ctx.rest, input);
      await ctx.rest.request("DELETE", `/api/nodes/${node.id}`);
      return compact({
        trashed: true,
        id: node.id,
        name: node.name,
        kind: node.kind,
        vpath: node.vpath,
        note: "Moved to the trash. restore_from_trash with this id brings it back.",
      });
    },
  }),

  defineTool({
    name: "restore_from_trash",
    title: "Restore from the trash",
    description: "Restore a trashed file or folder (by the id shown in list_trash) to its original folder, or to the space root when that folder is gone; a name clash is resolved by renaming.",
    write: true,
    annotations: additive(false),
    input: { id: idField.describe("ID of the trashed item, from list_trash.") },
    async run(input, ctx) {
      const { node } = await ctx.rest.json<{ node: FileNode }>("POST", `/api/trash/${input.id}/restore`);
      return { restored: true, ...nodeInfo(node, ctx.baseUrl) };
    },
  }),

  defineTool({
    name: "restore_version",
    title: "Restore an older version",
    description:
      "Make an older version of a file current again. This adds a new version with the old content (nothing is lost); address the version by versionId or by number (see list_versions). Needs write access.",
    write: true,
    annotations: additive(false),
    input: { ...target, versionId: versionIdField.optional(), version: versionNumberField.optional() },
    async run(input, ctx) {
      if ((input.versionId === undefined) === (input.version === undefined)) throw new ToolInputError("Provide exactly one of versionId or version (a version number)");
      const node = await resolveFile(ctx.rest, input);
      let versionId = input.versionId;
      if (versionId === undefined) {
        const { versions } = await ctx.rest.json<{ versions: { id: string; number: number }[] }>("GET", `/api/nodes/${node.id}/versions`);
        versionId = versions.find((v) => v.number === input.version)?.id;
        if (!versionId) throw new ToolInputError(`This file has no version ${input.version}; list_versions shows them`);
      }
      const result = await ctx.rest.json<WriteResult>("POST", `/api/nodes/${node.id}/versions/${versionId}/restore`);
      return writeResult(result, ctx.baseUrl);
    },
  }),

  defineTool({
    name: "share",
    title: "Share a file or folder",
    description:
      "Share a file or folder with a user (email, handle or ID) or a group (slug or ID) as viewer or editor; sharing again changes the role. Shares cover everything inside a folder. Needs manage access to the item. This gives other people access to the data: only do it when the user asked for it.",
    write: true,
    annotations: additive(true),
    input: { ...target, user: userField.optional(), group: groupField.optional(), role: roleField },
    async run(input, ctx) {
      const node = await resolveNode(ctx.rest, input);
      const who = await principal(ctx, input);
      const share = await ctx.rest.json<Share>("POST", `/api/nodes/${node.id}/shares`, { json: { ...who, role: input.role as ShareRole } });
      return { shared: true, id: node.id, vpath: node.vpath, ...shareInfo(share) };
    },
  }),

  defineTool({
    name: "unshare",
    title: "Remove a share",
    description: "Stop sharing a file or folder with a user or group: give the item (path or id) and user or group, or a shareId from list_shares. Needs manage access to the item.",
    write: true,
    annotations: destructive(true),
    input: { ...target, user: userField.optional(), group: groupField.optional(), shareId: z.string().min(1).max(100).optional().describe("A share ID from list_shares (instead of item and user/group).") },
    async run(input, ctx) {
      let shareId = input.shareId;
      if (shareId === undefined) {
        const node = await resolveNode(ctx.rest, input);
        const who = await principal(ctx, input);
        const { shares } = await ctx.rest.json<{ shares: Share[] }>("GET", `/api/nodes/${node.id}/shares`);
        const found = shares.find((share) => (share.principal.type === "user" ? who.principalType === "user" && share.principal.user.id === who.principalId : who.principalType === "group" && share.principal.group.id === who.principalId));
        if (!found) throw new ToolInputError("This item is not shared with them directly (shares inherited from a folder above are removed there; list_shares shows both)");
        shareId = found.id;
      } else if (input.path !== undefined || input.id !== undefined || input.user !== undefined || input.group !== undefined) {
        throw new ToolInputError("Provide either shareId, or the item with user or group");
      }
      await ctx.rest.request("DELETE", `/api/shares/${encodeURIComponent(shareId)}`);
      return { unshared: true, shareId };
    },
  }),

  defineTool({
    name: "set_visibility",
    title: "Set who can see an item",
    description:
      "Set an item's visibility: private (members of its space and explicit shares), internal (every signed-in user can view it) or public (anyone with the link, no sign-in). Visibility is inherited by everything inside a folder and only ever widens access. Needs manage access. Making things public exposes them to the internet: only do it when the user asked for it.",
    write: true,
    annotations: destructive(true),
    input: { ...target, visibility: z.enum(["private", "internal", "public"]) },
    async run(input, ctx) {
      const node = await resolveNode(ctx.rest, input);
      const { node: updated } = await ctx.rest.json<{ node: FileNode }>("PATCH", `/api/nodes/${node.id}`, { json: { visibility: input.visibility as Visibility } });
      return { previousVisibility: node.visibility, ...nodeInfo(updated, ctx.baseUrl) };
    },
  }),

  defineTool({
    name: "create_group",
    title: "Create a group",
    description: "Create a group with its own shared space (/groups/<slug>); the caller becomes its admin. Allowed for administrators, or for everyone when the server allows group creation.",
    write: true,
    annotations: additive(false),
    input: {
      name: z.string().min(1).max(100).describe("Display name."),
      slug: z.string().min(2).max(50).optional().describe("URL-safe name for /groups/<slug> (lowercase letters, digits, dashes); derived from the name when omitted."),
      description: z.string().max(500).optional(),
    },
    async run(input, ctx) {
      const detail = await ctx.rest.json<GroupDetail>("POST", "/api/groups", { json: input });
      return { created: true, group: compact({ slug: detail.group.slug, name: detail.group.name, description: detail.group.description || null, id: detail.group.id, space: `/groups/${detail.group.slug}` }), members: detail.members.map(memberInfo) };
    },
  }),

  defineTool({
    name: "add_group_member",
    title: "Add or change a group member",
    description:
      "Add a user to a group, or change their role (admin manages the group, its members and its files; editor reads and writes; viewer reads). Needs group admin or instance administrator. This gives the user access to the group's files.",
    write: true,
    annotations: additive(true),
    input: { group: groupField, user: userField, role: z.enum(["admin", "editor", "viewer"]).optional().describe("Default viewer.") },
    async run(input, ctx) {
      const detail = await resolveGroup(ctx, input.group);
      const user = await resolveUser(ctx, input.user);
      const member = await ctx.rest.json<GroupMember>("PUT", `/api/groups/${detail.group.id}/members/${user.id}`, { json: { role: input.role ?? "viewer" } });
      return { group: detail.group.slug, ...memberInfo(member) };
    },
  }),

  defineTool({
    name: "remove_group_member",
    title: "Remove a group member",
    description: "Remove a user from a group (or leave a group yourself). Needs group admin, instance administrator, or being that user. The last group admin cannot be removed by a non-administrator.",
    write: true,
    annotations: destructive(true),
    input: { group: groupField, user: userField },
    async run(input, ctx) {
      const detail = await resolveGroup(ctx, input.group);
      const user = await resolveUser(ctx, input.user);
      await ctx.rest.request("DELETE", `/api/groups/${detail.group.id}/members/${user.id}`);
      return { removed: true, group: detail.group.slug, userId: user.id };
    },
  }),
];

