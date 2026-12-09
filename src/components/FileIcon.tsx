import { File, FileArchive, FileAudio, FileCode, FileImage, FileSpreadsheet, FileText, FileVideo, Folder, Presentation, FileType2 } from "lucide-react";
import { categorize, cn, type FileCategory } from "../lib/format";

const map: Record<FileCategory, { Icon: typeof File; color: string }> = {
  folder: { Icon: Folder, color: "text-[#e0a526] fill-[#e0a526]/25" },
  image: { Icon: FileImage, color: "text-[#d9488f]" },
  video: { Icon: FileVideo, color: "text-[#8b5cf6]" },
  audio: { Icon: FileAudio, color: "text-[#0ea5a4]" },
  pdf: { Icon: FileType2, color: "text-[#dc3b3b]" },
  markdown: { Icon: FileText, color: "text-[#3b82f6]" },
  code: { Icon: FileCode, color: "text-[#22a06b]" },
  text: { Icon: FileText, color: "text-fg2" },
  archive: { Icon: FileArchive, color: "text-[#a16207]" },
  sheet: { Icon: FileSpreadsheet, color: "text-[#16a34a]" },
  doc: { Icon: FileText, color: "text-[#2563eb]" },
  slides: { Icon: Presentation, color: "text-[#ea580c]" },
  other: { Icon: File, color: "text-muted" },
};

export function FileIcon({ kind, name, mimeType, className }: { kind: "file" | "folder"; name: string; mimeType: string | null; className?: string }) {
  const { Icon, color } = map[categorize(kind, name, mimeType)];
  return <Icon aria-hidden className={cn("size-5 shrink-0", color, className)} />;
}
