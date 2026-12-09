import { useQuery } from "@tanstack/react-query";
import { Download, FileQuestion } from "lucide-react";
import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { FileNode } from "../../shared/types";
import { api, ApiError, contentUrl } from "../lib/api";
import { categorize, cn, formatBytes } from "../lib/format";
import { download } from "./actions";
import { Button, EmptyState, Spinner } from "./ui";

interface TextResult {
  text: string;
  truncated: boolean;
  mimeType: string;
  size: number;
}

function NoPreview({ node, reason }: { node: FileNode; reason?: string }) {
  return (
    <EmptyState
      icon={<FileQuestion />}
      title="No preview available"
      action={
        <Button variant="primary" onClick={() => download(node)}>
          <Download /> Download ({formatBytes(node.size)})
        </Button>
      }
    >
      {reason ?? "This file type can't be previewed in the browser."}
    </EmptyState>
  );
}

function TextPreview({ node, versionId, markdown }: { node: FileNode; versionId?: string; markdown: boolean }) {
  const [source, setSource] = useState(false);
  const text = useQuery({
    queryKey: ["text", node.id, versionId],
    queryFn: () => api.get<TextResult>(`/api/nodes/${node.id}/text`, { query: { versionId, maxBytes: 1048576 }, noAuthRedirect: true }),
    retry: false,
  });
  if (text.isLoading) return <div className="p-8"><Spinner /></div>;
  if (text.isError) return <NoPreview node={node} reason={text.error instanceof ApiError && text.error.status === 400 ? "This file isn't text." : text.error.message} />;
  const t = text.data!;
  const lines = t.text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return (
    <div className="min-w-0">
      {markdown && (
        <div className="mb-2 flex justify-end">
          <div className="flex rounded-lg border border-line p-0.5 text-xs" role="group" aria-label="Markdown view">
            <button className={cn("rounded-md px-2 py-1", !source && "bg-hover font-medium")} aria-pressed={!source} onClick={() => setSource(false)}>
              Preview
            </button>
            <button className={cn("rounded-md px-2 py-1", source && "bg-hover font-medium")} aria-pressed={source} onClick={() => setSource(true)}>
              Source
            </button>
          </div>
        </div>
      )}
      {markdown && !source ? (
        <article className="markdown rounded-xl border border-line bg-panel px-6 py-5 text-[15px] leading-relaxed break-words">
          <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml>
            {t.text}
          </ReactMarkdown>
        </article>
      ) : (
        <div className="overflow-auto rounded-xl border border-line bg-panel">
          <table className="font-mono text-[12.5px] leading-[1.6]">
            <tbody>
              {lines.map((line, i) => (
                <tr key={i}>
                  <td className="sticky left-0 bg-subtle px-3 text-right text-muted select-none">{i + 1}</td>
                  <td className="px-4 whitespace-pre">{line || " "}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {t.truncated && <p className="mt-2 text-xs text-muted">Preview truncated. Download the file to see all of it.</p>}
    </div>
  );
}

export function Preview({ node, versionId: explicitVersion }: { node: FileNode; versionId?: string }) {
  const versionId = explicitVersion ?? node.currentVersion?.id;
  const cat = categorize(node.kind, node.name, node.mimeType);
  const src = contentUrl(node.id, { versionId, disposition: "inline" });
  switch (cat) {
    case "image":
      return (
        <div className="flex justify-center rounded-xl border border-line bg-[repeating-conic-gradient(var(--surface-subtle)_0_25%,transparent_0_50%)] bg-[length:20px_20px] p-4">
          <img key={src} src={src} alt={node.name} className="max-h-[75vh] max-w-full object-contain" />
        </div>
      );
    case "pdf":
      return <iframe key={src} title={node.name} src={src} className="h-[78vh] w-full rounded-xl border border-line bg-white" />;
    case "video":
      return <video key={src} src={src} controls className="max-h-[75vh] w-full rounded-xl bg-black" />;
    case "audio":
      return (
        <div className="rounded-xl border border-line bg-panel p-6">
          <audio key={src} src={src} controls className="w-full" />
        </div>
      );
    case "markdown":
      return <TextPreview node={node} versionId={versionId} markdown />;
    case "code":
    case "text":
      return <TextPreview node={node} versionId={versionId} markdown={false} />;
    case "other":
      if (node.size < 512 * 1024 && !node.mimeType?.startsWith("application/octet")) return <TextPreview node={node} versionId={versionId} markdown={false} />;
      return <NoPreview node={node} />;
    default:
      return <NoPreview node={node} />;
  }
}
