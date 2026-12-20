import { Download, Eye, ExternalLink } from "lucide-react";
import { t } from "@/i18n";
import { formatFileSize, canPreview } from "@/utils/fileTypeHelpers";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import type { AttachmentWithContext } from "@/services/db/attachments";
import type { ClickModifiers } from "@/hooks/useMultiSelect";

interface AttachmentListItemProps {
  attachment: AttachmentWithContext;
  accountLabel?: string;
  accountColor?: string;
  /** 0-100 while downloading; undefined when idle */
  downloadProgress?: number;
  /** set when last download failed */
  downloadError?: string;
  selected?: boolean;
  onSelect?: (e: ClickModifiers) => void;
  onOpenWithApp?: () => void;
  onItemMouseDown?: (e: React.MouseEvent) => void;
  onItemDragStart?: (e: React.DragEvent) => void;
  onItemPointerEnter?: () => void;
  onPreview: () => void;
  onDownload: () => void;
  onJumpToEmail: () => void;
}

function formatShortDate(timestamp: number | null): string {
  if (!timestamp) return "";
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: "short", day: "numeric", year: "numeric",
  });
}

export function AttachmentListItem({
  attachment, accountLabel, accountColor,
  downloadProgress, downloadError,
  selected, onSelect, onOpenWithApp, onItemMouseDown, onItemDragStart, onItemPointerEnter,
  onPreview, onDownload, onJumpToEmail,
}: AttachmentListItemProps) {
  const previewable = canPreview(attachment.mime_type, attachment.filename);
  const senderName = attachment.from_name || attachment.from_address || t("attachments.library.unknownSender");
  const isDownloading = downloadProgress !== undefined;
  const hasError = !!downloadError;
  const pct = downloadProgress ?? 0;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === " ") { e.preventDefault(); onPreview(); }
    else if (e.key === "Enter") { e.preventDefault(); onOpenWithApp?.(); }
  };

  return (
    <div
      role="button"
      tabIndex={0}
      draggable
      aria-selected={selected}
      title={t("attachments.library.itemHint")}
      onPointerEnter={() => onItemPointerEnter?.()}
      onMouseDown={(e) => onItemMouseDown?.(e)}
      onDragStart={(e) => onItemDragStart?.(e)}
      onClick={(e) => onSelect?.(e)}
      onDoubleClick={() => onOpenWithApp?.()}
      onKeyDown={handleKeyDown}
      className={`group relative flex items-center gap-3 px-3 py-2 rounded-md transition-colors cursor-pointer select-none focus:outline-none focus:ring-1 focus:ring-accent ${
        selected ? "bg-accent/10" : "hover:bg-bg-hover"
      }`}
    >
        <FileTypeIcon mimeType={attachment.mime_type} filename={attachment.filename} size={26} />

        <span className="text-sm text-text-primary truncate min-w-0 flex-1" title={attachment.filename ?? undefined}>
          {attachment.filename ?? t("attachments.library.unnamed")}
        </span>

        <span className="text-xs text-text-secondary truncate w-36 shrink-0 hidden md:block" title={senderName}>
          {senderName}
        </span>

        {accountLabel && (
          <span className="text-xs text-text-tertiary truncate w-28 shrink-0 hidden lg:flex items-center gap-1.5" title={accountLabel}>
            <span className="inline-block size-1.5 rounded-full shrink-0" style={{ backgroundColor: accountColor ?? "var(--color-accent)" }} />
            <span className="truncate">{accountLabel}</span>
          </span>
        )}

        <span className="text-xs text-text-tertiary w-24 shrink-0 text-right hidden md:block">
          {formatShortDate(attachment.date)}
        </span>

        <span className="text-xs text-text-tertiary w-16 shrink-0 text-right">
          {attachment.size != null ? formatFileSize(attachment.size) : ""}
        </span>

        <div
          className="flex gap-1 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity"
          onDoubleClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          draggable={false}
        >
          {previewable && (
            <button onClick={(e) => { e.stopPropagation(); onPreview(); }} className="p-1.5 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-secondary transition-colors" title={t("attachments.library.actionPreview")}>
              <Eye size={14} />
            </button>
          )}
          <button
            onClick={(e) => { e.stopPropagation(); onDownload(); }}
            disabled={isDownloading}
            className="p-1.5 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-secondary transition-colors disabled:opacity-40"
            title={t("attachments.library.actionDownload")}
          >
            <Download size={14} />
          </button>
          <button onClick={(e) => { e.stopPropagation(); onJumpToEmail(); }} className="p-1.5 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-secondary transition-colors" title={t("attachments.library.actionJumpToEmail")}>
            <ExternalLink size={14} />
          </button>
        </div>

      {/* Progress bar — absolute overlay, never changes the row height.
          Single persistent fill with a width transition so a fast 0→100 jump still
          animates; indeterminate shimmer overlays only while at 0%. */}
      {(isDownloading || hasError) && (
        <div
          className="absolute bottom-0 left-1 right-1 h-1 bg-accent/15 rounded-full overflow-hidden"
          title={hasError ? downloadError : pct > 0 ? `${pct}%` : t("attachments.library.actionPreparing")}
        >
          <div
            className={`h-full transition-[width] duration-300 ease-out ${hasError ? "bg-danger" : "bg-accent"}`}
            style={{ width: hasError ? "100%" : `${pct}%` }}
          />
          {!hasError && pct === 0 && (
            <div className="absolute inset-0 bg-accent animate-progress-breathe" />
          )}
        </div>
      )}
    </div>
  );
}
