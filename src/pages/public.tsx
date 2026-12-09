import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ChevronRight, Cloud, Download, Globe, Search } from "lucide-react";
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { PRODUCT_NAME } from "../../shared/brand";
import type { Listing, NodeDetail, Page, PublicItem, SearchResults } from "../../shared/types";
import { api, ApiError } from "../lib/api";
import { formatBytes, formatRelative } from "../lib/format";
import { useMeOptional } from "../lib/queries";
import { download } from "../components/actions";
import { FileIcon } from "../components/FileIcon";
import { Preview } from "../components/Preview";
import { Button, EmptyState, ErrorState, Input, PageHeader } from "../components/ui";
import { LoadingRows, NodeTable } from "./lists";

function PublicChrome({ children }: { children: ReactNode }) {
  const me = useMeOptional();
  return (
    <div className="flex min-h-full flex-col">
      <header className="flex h-14 items-center gap-3 border-b border-line bg-panel px-4 sm:px-6">
        <Link to={me.data ? "/files" : "/public"} className="flex items-center gap-2">
          <span className="flex size-7 items-center justify-center rounded-lg bg-accent-solid text-white">
            <Cloud className="size-4" />
          </span>
          <span className="font-semibold tracking-tight">{PRODUCT_NAME}</span>
        </Link>
        <div className="ml-auto">
          {me.data ? (
            <Link to="/files">
              <Button size="sm">Open my files</Button>
            </Link>
          ) : (
            <Link to={`/login?returnTo=${encodeURIComponent(window.location.pathname)}`}>
              <Button size="sm" variant="primary">
                Sign in
              </Button>
            </Link>
          )}
        </div>
      </header>
      <main className="flex-1">{children}</main>
    </div>
  );
}

function PublicSearch({ q }: { q: string }) {
  const res = useQuery({
    queryKey: ["search", "public", q],
    queryFn: () => api.get<SearchResults>("/api/search", { query: { q, limit: 50 }, noAuthRedirect: true }),
    retry: false,
  });
  if (res.isLoading) return <LoadingRows />;
  if (res.isError)
    return res.error instanceof ApiError && (res.error.status === 401 || res.error.status === 403) ? (
      <EmptyState icon={<Search />} title="Search needs sign-in">Searching public items without signing in is turned off on this instance.</EmptyState>
    ) : (
      <ErrorState error={res.error} />
    );
  const hits = res.data!.hits;
  if (!hits.length) return <EmptyState icon={<Search />} title="No public items match">Try other words.</EmptyState>;
  return (
    <ul className="mx-auto max-w-4xl space-y-1 px-3 py-4 sm:px-6">
      {hits.map((h) => (
        <li key={h.node.id}>
          <Link to={`/p/${h.node.id}`} className="flex gap-3 rounded-xl px-3 py-3 hover:bg-hover">
            <FileIcon kind={h.node.kind} name={h.node.name} mimeType={h.node.mimeType} className="mt-0.5" />
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{h.node.name}</div>
              {h.snippet && (
                <p className="mt-1 line-clamp-2 text-sm text-fg2">
                  {h.snippet.map((p, i) => (p.highlight ? <mark key={i} className="rounded bg-warn-surface px-0.5 font-medium text-fg">{p.text}</mark> : <span key={i}>{p.text}</span>))}
                </p>
              )}
              <div className="mt-1 text-xs text-muted">
                {formatRelative(h.node.updatedAt)}
                {h.node.kind === "file" && ` · ${formatBytes(h.node.size)}`}
              </div>
            </div>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function PublicListPage({ standalone }: { standalone?: boolean }) {
  const [input, setInput] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setQ(input.trim()), 300);
    return () => clearTimeout(t);
  }, [input]);
  const list = useInfiniteQuery({
    queryKey: ["public"],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<Page<PublicItem>>("/api/public", { query: { cursor: pageParam, limit: 50 }, noAuthRedirect: true }),
    getNextPageParam: (p) => p.nextCursor,
    retry: false,
  });
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const body = (
    <>
      <PageHeader title="Public files" description="Files and folders published for anyone with the link.">
        {standalone && (
          <form role="search" className="relative mt-3 max-w-xl" onSubmit={(e) => (e.preventDefault(), setQ(input.trim()))}>
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
            <Input type="search" aria-label="Search public files" placeholder="Search public files…" value={input} onChange={(e) => setInput(e.target.value)} className="pl-9" />
          </form>
        )}
      </PageHeader>
      {standalone && q ? (
        <PublicSearch q={q} />
      ) : list.isLoading ? (
        <LoadingRows />
      ) : list.isError ? (
        list.error instanceof ApiError && (list.error.status === 401 || list.error.status === 403) ? (
          <EmptyState icon={<Globe />} title="Public listing is turned off">
            Sign in to see public items, or open a public link directly.
          </EmptyState>
        ) : (
          <ErrorState error={list.error} />
        )
      ) : items.length === 0 ? (
        <EmptyState icon={<Globe />} title="No public items">Nothing has been published yet.</EmptyState>
      ) : (
        <>
          <NodeTable
            rows={items}
            node={(i) => i.node}
            link={(i) => `/p/${i.node.id}`}
            columns={[
              { header: "Owner", cell: (i) => i.ownerLabel, className: "hidden sm:table-cell w-44" },
              { header: "Updated", cell: (i) => formatRelative(i.node.updatedAt), className: "hidden md:table-cell w-36" },
              { header: "Size", cell: (i) => (i.node.kind === "file" ? formatBytes(i.node.size) : "—"), className: "hidden lg:table-cell w-24" },
            ]}
          />
          {list.hasNextPage && (
            <div className="pb-8 text-center">
              <Button onClick={() => list.fetchNextPage()} loading={list.isFetchingNextPage}>
                Load more
              </Button>
            </div>
          )}
        </>
      )}
    </>
  );
  return standalone ? <PublicChrome>{body}</PublicChrome> : body;
}

function PublicFolder({ detail }: { detail: NodeDetail }) {
  const children = useQuery({
    queryKey: ["children", "public", detail.node.id],
    queryFn: () => api.get<Listing>(`/api/nodes/${detail.node.id}/children`, { query: { sort: "name", limit: 1000 }, noAuthRedirect: true }),
  });
  if (children.isLoading) return <LoadingRows />;
  if (children.isError) return <ErrorState error={children.error} />;
  const items = children.data!.items;
  if (!items.length) return <EmptyState title="This folder is empty" />;
  return (
    <NodeTable
      rows={[...items.filter((n) => n.kind === "folder"), ...items.filter((n) => n.kind === "file")]}
      node={(n) => n}
      link={(n) => `/p/${n.id}`}
      columns={[
        { header: "Modified", cell: (n) => formatRelative(n.updatedAt), className: "hidden md:table-cell w-36" },
        { header: "Size", cell: (n) => (n.kind === "file" ? formatBytes(n.size) : "—"), className: "hidden sm:table-cell w-24" },
      ]}
    />
  );
}

export function PublicNodePage() {
  const { nodeId } = useParams();
  const detail = useQuery({
    queryKey: ["node", "public", nodeId],
    queryFn: () => api.get<NodeDetail>(`/api/nodes/${nodeId}`, { noAuthRedirect: true }),
    retry: false,
  });
  const d = detail.data;
  return (
    <PublicChrome>
      {detail.isLoading ? (
        <LoadingRows />
      ) : detail.isError ? (
        <EmptyState title="Not available">This link doesn't exist, is no longer public, or needs you to sign in.</EmptyState>
      ) : (
        d && (
          <div className="mx-auto max-w-6xl px-4 py-5 sm:px-6">
            <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1 text-sm text-muted">
              {d.breadcrumbs
                .filter((c) => c.id)
                .map((c) => (
                  <Fragment key={c.id}>
                    <Link to={`/p/${c.id}`} className="rounded px-1 hover:bg-hover hover:text-fg">
                      {c.name}
                    </Link>
                    <ChevronRight className="size-4" />
                  </Fragment>
                ))}
            </nav>
            <div className="mt-1 mb-4 flex flex-wrap items-center gap-3">
              <FileIcon kind={d.node.kind} name={d.node.name} mimeType={d.node.mimeType} className="size-6" />
              <h1 className="min-w-0 flex-1 basis-[calc(100%-3rem)] sm:basis-0 line-clamp-2 break-words text-xl font-semibold tracking-tight">{d.node.name}</h1>
              <Button size="sm" variant="primary" onClick={() => download(d.node)}>
                <Download /> {d.node.kind === "folder" ? "Download ZIP" : `Download (${formatBytes(d.node.size)})`}
              </Button>
            </div>
            {d.node.kind === "folder" ? <div className="-mx-4"><PublicFolder detail={d} /></div> : <Preview node={d.node} />}
            <p className="mt-4 text-xs text-muted">
              {d.node.updatedBy ? `Updated by ${d.node.updatedBy.name} ` : "Updated "}
              {formatRelative(d.node.updatedAt)}
            </p>
          </div>
        )
      )}
    </PublicChrome>
  );
}
