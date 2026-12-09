import { useQuery } from "@tanstack/react-query";
import { ChevronRight, MoreHorizontal } from "lucide-react";
import * as RMenu from "@radix-ui/react-dropdown-menu";
import { Fragment, lazy } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import type { Breadcrumb, NodeDetail, SpaceSummary } from "../../shared/types";
import { api, ApiError } from "../lib/api";
import { useSpaces } from "../lib/queries";
import { FileBrowser, NodeBadges, renderMenuItems } from "../components/FileBrowser";
import { useNodeActions } from "../components/actions";
import { Button, EmptyState, ErrorState, Skeleton, Badge } from "../components/ui";
const FileView = lazy(() => import("./fileview").then((m) => ({ default: m.FileView })));
import { formatBytes } from "../lib/format";

export function spaceLink(space: { id: string; kind: string; groupSlug?: string | null }) {
  if (space.kind === "personal") return "/files";
  return `/spaces/${space.id}`;
}

export function crumbLink(c: Breadcrumb, space: SpaceSummary | null) {
  if (c.id) return `/f/${c.id}`;
  if (space?.kind === "personal" && space.id === c.spaceId) return "/files";
  return `/spaces/${c.spaceId}`;
}

/** Where to go after the open node disappears (trash): its parent folder or space root. */
export function parentLink(detail: NodeDetail) {
  const last = detail.breadcrumbs[detail.breadcrumbs.length - 1];
  return last ? crumbLink(last, detail.space) : "/shared";
}

export function Breadcrumbs({ detail, current }: { detail: NodeDetail; current?: string }) {
  const crumbs = detail.breadcrumbs;
  const showShared = !detail.space && (crumbs.length === 0 || crumbs[0]!.kind !== "space");
  // Collapse long trails on small screens.
  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
      {showShared && (
        <>
          <Link to="/shared" className="rounded px-1 text-muted hover:bg-hover hover:text-fg">
            Shared with me
          </Link>
          <ChevronRight className="size-4 shrink-0 text-muted" />
        </>
      )}
      {crumbs.map((c, i) => (
        <Fragment key={c.id ?? `root-${i}`}>
          <Link to={crumbLink(c, detail.space)} className="max-w-48 truncate rounded px-1 text-muted hover:bg-hover hover:text-fg">
            {c.name}
          </Link>
          <ChevronRight className="size-4 shrink-0 text-muted" />
        </Fragment>
      ))}
      {current && <span className="truncate px-1 font-medium" aria-current="page">{current}</span>}
    </nav>
  );
}

function SpaceTitle({ space }: { space: SpaceSummary }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <h1 className="text-xl font-semibold tracking-tight">{space.name}</h1>
      {space.kind === "group" && <Badge>{space.role === "owner" ? "Owner" : space.role[0]!.toUpperCase() + space.role.slice(1)}</Badge>}
      <span className="text-xs text-muted">
        {formatBytes(space.usedBytes)}
        {space.quotaBytes !== null && ` of ${formatBytes(space.quotaBytes)}`} used
      </span>
    </div>
  );
}

export function SpaceBrowser({ space, header }: { space: SpaceSummary; header?: React.ReactNode }) {
  return (
    <FileBrowser
      spaceId={space.id}
      folderId={null}
      canWrite={space.access === "write" || space.access === "manage"}
      header={header ?? <SpaceTitle space={space} />}
      emptyTitle={space.kind === "personal" ? "Your space is empty" : "This group space is empty"}
    />
  );
}

export function MyFilesPage() {
  const spaces = useSpaces();
  if (spaces.isLoading) return <Skeleton className="m-6 h-10 w-64" />;
  if (spaces.isError) return <ErrorState error={spaces.error} retry={() => spaces.refetch()} />;
  const personal = spaces.data?.find((s) => s.kind === "personal");
  if (!personal) return <EmptyState title="No personal space">Your account has no personal space.</EmptyState>;
  return <SpaceBrowser space={personal} />;
}

export function SpacePage() {
  const { spaceId } = useParams();
  const space = useQuery({ queryKey: ["spaces", spaceId], queryFn: () => api.get<SpaceSummary>(`/api/spaces/${spaceId}`) });
  if (space.isLoading) return <Skeleton className="m-6 h-10 w-64" />;
  if (space.isError) return <NotFoundOr error={space.error} />;
  if (space.data!.kind === "personal" && space.data!.role === "owner") return <Navigate to="/files" replace />;
  return <SpaceBrowser space={space.data!} />;
}

function NotFoundOr({ error }: { error: unknown }) {
  if (error instanceof ApiError && error.status === 404)
    return (
      <EmptyState title="Not found">
        This item doesn't exist, was moved to trash, or you don't have access to it.{" "}
        <Link to="/files" className="text-accent underline">
          Go to My files
        </Link>
      </EmptyState>
    );
  return <ErrorState error={error} />;
}

function FolderHeader({ detail }: { detail: NodeDetail }) {
  const navigate = useNavigate();
  const actions = useNodeActions({ onTrashed: () => navigate(parentLink(detail), { replace: true }) });
  const node = detail.node;
  return (
    <div>
      <Breadcrumbs detail={detail} />
      <div className="mt-1 flex items-center gap-2">
        <h1 className="line-clamp-2 min-w-0 break-words text-xl font-semibold tracking-tight">{node.name}</h1>
        <NodeBadges node={node} />
        <RMenu.Root>
          <RMenu.Trigger asChild>
            <Button size="icon-sm" variant="ghost" aria-label="Folder actions">
              <MoreHorizontal />
            </Button>
          </RMenu.Trigger>
          <RMenu.Portal>
            <RMenu.Content align="start" sideOffset={4} className="z-50 min-w-52 rounded-xl border border-line bg-panel p-1 shadow-pop">
              {renderMenuItems(actions.itemsFor([node], { parentLocked: detail.breadcrumbs.length === 0 }).filter((a) => a.key !== "open"), "dropdown")}
            </RMenu.Content>
          </RMenu.Portal>
        </RMenu.Root>
      </div>
      {actions.dialogs}
    </div>
  );
}

export function NodePage() {
  const { nodeId } = useParams();
  const detail = useQuery({ queryKey: ["node", nodeId], queryFn: () => api.get<NodeDetail>(`/api/nodes/${nodeId}`) });
  if (detail.isLoading) return <Skeleton className="m-6 h-10 w-64" />;
  if (detail.isError) return <NotFoundOr error={detail.error} />;
  const d = detail.data!;
  if (d.node.deletedAt) return <EmptyState title="This item is in the trash"><Link to="/trash" className="text-accent underline">Open trash</Link></EmptyState>;
  if (d.node.kind === "file") return <FileView detail={d} />;
  return <FileBrowser key={d.node.id} spaceId={d.node.spaceId} folderId={d.node.id} canWrite={d.permissions.canWrite} header={<FolderHeader detail={d} />} />;
}
