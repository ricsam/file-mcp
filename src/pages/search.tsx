import { useInfiniteQuery } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import type { SearchResults } from "../../shared/types";
import { api } from "../lib/api";
import { formatBytes, formatRelative } from "../lib/format";
import { useSpaces } from "../lib/queries";
import { NodeBadges } from "../components/FileBrowser";
import { FileIcon } from "../components/FileIcon";
import { Button, EmptyState, ErrorState, PageHeader, Select } from "../components/ui";
import { LoadingRows } from "./lists";

const MIME: { value: string; label: string }[] = [
  { value: "", label: "Any type" },
  { value: "image/", label: "Images" },
  { value: "video/", label: "Videos" },
  { value: "audio/", label: "Audio" },
  { value: "text/", label: "Text & code" },
  { value: "application/pdf", label: "PDF" },
  { value: "application/vnd.openxmlformats-officedocument", label: "Office documents" },
];

const DATES: { value: string; label: string; days: number }[] = [
  { value: "", label: "Any time", days: 0 },
  { value: "1", label: "Last 24 hours", days: 1 },
  { value: "7", label: "Last 7 days", days: 7 },
  { value: "30", label: "Last 30 days", days: 30 },
  { value: "365", label: "Last year", days: 365 },
];

export function SearchPage() {
  const [params, setParams] = useSearchParams();
  const q = params.get("q")?.trim() ?? "";
  const spaceId = params.get("spaceId") ?? "";
  const kind = params.get("kind") ?? "";
  const mimePrefix = params.get("mime") ?? "";
  const days = params.get("days") ?? "";
  const spaces = useSpaces();
  const modifiedAfter = days ? new Date(Date.now() - Number(days) * 86400_000).toISOString().slice(0, 10) + "T00:00:00.000Z" : undefined;
  const results = useInfiniteQuery({
    queryKey: ["search", q, spaceId, kind, mimePrefix, days],
    enabled: q.length > 0,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.get<SearchResults>("/api/search", { query: { q, spaceId, kind, mimePrefix: kind === "folder" ? undefined : mimePrefix, modifiedAfter, limit: 30, cursor: pageParam } }),
    getNextPageParam: (last) => last.nextCursor,
  });
  const set = (k: string, v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
  };
  const hits = results.data?.pages.flatMap((p) => p.hits) ?? [];
  return (
    <>
      <PageHeader title={q ? <>Results for “{q}”</> : "Search"}>
        <div className="mt-3 flex flex-wrap gap-2">
          <Select aria-label="Space" value={spaceId} onChange={(e) => set("spaceId", e.target.value)}>
            <option value="">All spaces</option>
            {spaces.data?.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
          <Select aria-label="Kind" value={kind} onChange={(e) => set("kind", e.target.value)}>
            <option value="">Files and folders</option>
            <option value="file">Files</option>
            <option value="folder">Folders</option>
          </Select>
          <Select aria-label="File type" value={mimePrefix} disabled={kind === "folder"} onChange={(e) => set("mime", e.target.value)}>
            {MIME.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </Select>
          <Select aria-label="Modified" value={days} onChange={(e) => set("days", e.target.value)}>
            {DATES.map((d) => (
              <option key={d.value} value={d.value}>
                {d.label}
              </option>
            ))}
          </Select>
        </div>
      </PageHeader>
      {!q ? (
        <EmptyState icon={<Search />} title="Search your files">Type in the search box to find files by name, folder or content. Use "quotes" for exact phrases.</EmptyState>
      ) : results.isLoading ? (
        <LoadingRows />
      ) : results.isError ? (
        <ErrorState error={results.error} retry={() => results.refetch()} />
      ) : hits.length === 0 ? (
        <EmptyState icon={<Search />} title="No results">Try other words or remove filters.</EmptyState>
      ) : (
        <ul className="mx-auto max-w-4xl space-y-1 px-3 py-4 sm:px-6">
          {hits.map((h) => (
            <li key={h.node.id}>
              <Link to={`/f/${h.node.id}`} className="flex gap-3 rounded-xl px-3 py-3 hover:bg-hover focus-visible:bg-hover">
                <FileIcon kind={h.node.kind} name={h.node.name} mimeType={h.node.mimeType} className="mt-0.5" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-medium">{h.node.name}</span>
                    <NodeBadges node={h.node} />
                  </div>
                  <div className="truncate font-mono text-xs text-muted">{h.node.vpath ?? "Shared by link"}</div>
                  {h.snippet && (
                    <p className="mt-1 line-clamp-2 text-sm text-fg2">
                      {h.snippet.map((p, i) =>
                        p.highlight ? (
                          <mark key={i} className="rounded bg-warn-surface px-0.5 font-medium text-fg">
                            {p.text}
                          </mark>
                        ) : (
                          <span key={i}>{p.text}</span>
                        ),
                      )}
                    </p>
                  )}
                  <div className="mt-1 text-xs text-muted">
                    {formatRelative(h.node.updatedAt)}
                    {h.node.kind === "file" && ` · ${formatBytes(h.node.size)}`}
                    {h.node.updatedBy && ` · ${h.node.updatedBy.name}`}
                  </div>
                </div>
              </Link>
            </li>
          ))}
          {results.hasNextPage && (
            <li className="pt-3 text-center">
              <Button onClick={() => results.fetchNextPage()} loading={results.isFetchingNextPage}>
                Load more
              </Button>
            </li>
          )}
        </ul>
      )}
    </>
  );
}
