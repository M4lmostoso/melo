import { memo, useMemo } from "react";
import { useDraggable } from "@dnd-kit/core";
import type { Thread } from "@/stores/threadStore";
import { useThreadStore } from "@/stores/threadStore";
import { useUIStore } from "@/stores/uiStore";
import { useAccountStore } from "@/stores/accountStore";
import { useLabelStore, type Label } from "@/stores/labelStore";
import { useActiveLabel } from "@/hooks/useRouteNavigation";
import { formatRelativeDate } from "@/utils/date";
import { decodeHtml } from "@/utils/sanitize";
import { parseAddressList } from "@/utils/emailUtils";
import { Paperclip, Star, Check, Pin, BellRing } from "lucide-react";
import { UrgencyIndicator } from "./UrgencyIndicator";
import type { DragData } from "@/components/dnd/DndProvider";
import { t } from "@/i18n";
import { useContactsStore } from "@/stores/contactsStore";
import { AvatarFace } from "@/components/ui/AvatarFace";
import { useContextMenuStore } from "@/stores/contextMenuStore";
import { HighlightedText } from "@/components/search/HighlightedText";
import { highlightTermsFor } from "@/services/search/ftsQuery";

const MAX_LABEL_CHIPS = 2;
const EMPTY_LABELS: Label[] = [];

/** Leaf of a nested label ("Progetti / PJ2610" → "PJ2610"); the full path stays in the tooltip. */
function labelLeaf(name: string): string {
  return name.split("/").pop()?.trim() || name;
}

const CATEGORY_COLORS: Record<string, string> = {
  Updates: "bg-yellow-500/15 text-yellow-600 dark:text-yellow-400",
  Promotions: "bg-green-500/15 text-green-600 dark:text-green-400",
  Social: "bg-purple-500/15 text-purple-600 dark:text-purple-400",
  Newsletters: "bg-orange-500/15 text-orange-600 dark:text-orange-400",
};

interface ThreadCardProps {
  thread: Thread;
  isSelected: boolean;
  onClick: (thread: Thread) => void;
  onContextMenu?: (e: React.MouseEvent, threadId: string) => void;
  category?: string;
  showCategoryBadge?: boolean;
  hasFollowUp?: boolean;
}

export const ThreadCard = memo(function ThreadCard({ thread, isSelected, onClick, onContextMenu, category, showCategoryBadge, hasFollowUp }: ThreadCardProps) {
  const isMultiSelected = useThreadStore((s) => s.selectedThreadIds.has(thread.id));
  // Only while a search is actually showing results — the raw query string
  // alone would light up terms in the normal folder listing as the user types.
  const searchTermSource = useThreadStore((s) =>
    s.searchResults !== null ? s.searchQuery : "",
  );
  const highlightTerms = useMemo(
    () => (searchTermSource ? highlightTermsFor(searchTermSource) : []),
    [searchTermSource],
  );
  const hasMultiSelect = useThreadStore((s) => s.selectedThreadIds.size > 0);
  // Highlight the thread whose context menu is currently open, so it's clear which
  // thread the right-click action targets. Narrow selector → only the active card re-renders.
  const isContextActive = useContextMenuStore(
    (s) => s.menuType === "thread" && s.data.threadId === thread.id,
  );
  const toggleThreadSelection = useThreadStore((s) => s.toggleThreadSelection);
  const selectThreadRange = useThreadStore((s) => s.selectThreadRange);
  const clearMultiSelect = useThreadStore((s) => s.clearMultiSelect);
  const activeLabel = useActiveLabel();
  const emailDensity = useUIStore((s) => s.emailDensity);
  const contactsMap = useContactsStore((s) => s.contactsMap);
  const showThreadLabels = useUIStore((s) => s.showThreadLabels);
  // Stable per-account array reference, so a card re-renders only when that
  // account's labels change.
  const accountLabels = useLabelStore((s) =>
    showThreadLabels ? s.allAccountLabels[thread.accountId] ?? EMPTY_LABELS : EMPTY_LABELS,
  );
  const isSpam = thread.labelIds.includes("SPAM");
  const account = useAccountStore((s) => s.accounts.find((a) => a.id === thread.accountId) ?? null);
  const accountColor = account?.color ?? null;

  const isSent = thread.labelIds.includes("SENT") && !thread.labelIds.includes("INBOX");

  // User labels only (accountLabels never holds system ids), minus the label the
  // user is already browsing — on every row of that view it would be noise.
  const threadLabels = useMemo(() => {
    if (accountLabels.length === 0) return EMPTY_LABELS;
    const ids = new Set(thread.labelIds);
    return accountLabels.filter((l) => ids.has(l.id) && l.id !== activeLabel);
  }, [accountLabels, thread.labelIds, activeLabel]);
  const visibleLabels = threadLabels.slice(0, MAX_LABEL_CHIPS);
  const hiddenLabels = threadLabels.slice(MAX_LABEL_CHIPS);

  const senderDisplay = useMemo(() => {
    const accountEmail = account?.email.toLowerCase() ?? "";

    // parseAddressList keeps display names that contain unquoted commas (e.g.
    // "Rossi, Mario <m@x.com>") attached to their address, so such senders are never
    // shown as an email-less fragment.
    if (isSent) {
      const raw = thread.allRecipients ?? thread.fromAddress ?? "";
      if (!raw) return t("threadCard.unknown");
      const names = parseAddressList(raw).flatMap((addr) => {
        const email = addr.email.toLowerCase();
        if (email === accountEmail) return [];
        return [contactsMap[email] || addr.name || addr.email];
      });
      return names.join(", ") || t("threadCard.unknown");
    }

    // allSenders is pre-filtered in SQL to exclude the account's own from_address.
    // Format: "Name <email>" or plain "email" — parse to do contactsMap lookup.
    // Do NOT use thread.fromAddress for contact lookup here: fromAddress comes from
    // the latest message, which may be the account's own reply, not the external sender.
    if (thread.allSenders) {
      const names = parseAddressList(thread.allSenders).map((addr) => {
        const email = addr.email.toLowerCase();
        return contactsMap[email] || addr.name || addr.email;
      });
      return names.join(", ") || t("threadCard.unknown");
    }

    // Fallback: allSenders is null means every sender in the thread is the account itself
    // (e.g. self-sent email, or trashed before being categorised). Show recipients instead,
    // mirroring the isSent path so trash/draft threads don't show "sconosciuto".
    if (!thread.fromAddress || thread.fromAddress.toLowerCase() === accountEmail) {
      const raw = thread.allRecipients ?? "";
      if (raw) {
        const names = parseAddressList(raw).flatMap((addr) => {
          const email = addr.email.toLowerCase();
          if (email === accountEmail) return [];
          return [contactsMap[email] || addr.name || addr.email];
        });
        const nameStr = names.join(", ");
        if (nameStr) return nameStr;
      }
      return t("threadCard.unknown");
    }
    return contactsMap[thread.fromAddress.toLowerCase()] ||
      thread.fromName ||
      thread.fromAddress ||
      t("threadCard.unknown");
  }, [account, isSent, thread.allRecipients, thread.allSenders, thread.fromName, thread.fromAddress, contactsMap]);

  // The address whose picture the avatar shows: the same person senderDisplay
  // names first (the recipient on a sent thread, the first external sender otherwise).
  const avatarEmail = useMemo(() => {
    const accountEmail = account?.email.toLowerCase() ?? "";
    const firstOther = (raw: string | null | undefined) =>
      parseAddressList(raw ?? "").find((a) => a.email.toLowerCase() !== accountEmail)?.email ?? null;
    if (isSent) return firstOther(thread.allRecipients ?? thread.fromAddress);
    if (thread.allSenders) return parseAddressList(thread.allSenders)[0]?.email ?? null;
    if (!thread.fromAddress || thread.fromAddress.toLowerCase() === accountEmail) {
      return firstOther(thread.allRecipients);
    }
    return thread.fromAddress;
  }, [account, isSent, thread.allRecipients, thread.allSenders, thread.fromAddress]);

  // Read selectedThreadIds lazily for drag — avoids subscribing all cards to the Set reference
  const dragData: DragData = useMemo(() => ({
    threadIds: hasMultiSelect && isMultiSelected
      ? [...useThreadStore.getState().selectedThreadIds]
      : [thread.id],
    sourceLabel: activeLabel,
    sourceAccountId: thread.accountId,
  }), [hasMultiSelect, isMultiSelected, thread.id, thread.accountId, activeLabel]);

  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `thread-${thread.id}`,
    data: dragData,
  });

  // macOS list semantics: Shift = contiguous range from the anchor, ⌘/Ctrl = toggle
  // one row, plain click = collapse the selection and open the thread.
  const handleClick = (e: React.MouseEvent) => {
    if (e.shiftKey) {
      e.preventDefault();
      selectThreadRange(thread.id);
    } else if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      toggleThreadSelection(thread.id);
    } else {
      if (hasMultiSelect) clearMultiSelect();
      onClick(thread);
    }
  };

  // Mouse-only path into multi-select (no keyboard): the avatar acts as a checkbox.
  const handleAvatarClick = (e: React.MouseEvent) => {
    if (e.shiftKey || e.metaKey || e.ctrlKey) return; // let the row handler decide
    e.preventDefault();
    e.stopPropagation();
    toggleThreadSelection(thread.id);
  };

  const handleContextMenu = onContextMenu
    ? (e: React.MouseEvent) => onContextMenu(e, thread.id)
    : undefined;
  const initial = (senderDisplay[0] ?? "?").toUpperCase();

  return (
    <button
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      aria-label={`${thread.isRead ? "" : t("threadCard.unreadPrefix")}email from ${senderDisplay}: ${thread.subject ?? t("threadCard.noSubject")}`}
      aria-selected={isSelected}
      className={`relative w-full text-left border-b border-border-secondary group hover-lift press-scale cards:border-b-0 cards:border-l-[3px] ${
        isSelected ? "cards:border-l-accent" : "cards:border-l-transparent"
      } ${
        emailDensity === "compact" ? "pl-4 pr-3 py-1.5" : emailDensity === "spacious" ? "pl-5 pr-4 py-4" : "pl-5 pr-4 py-3"
      } ${
        isDragging
          ? "opacity-50"
          : isMultiSelected
            ? "bg-accent/10"
            : isSelected || isContextActive
              ? "bg-bg-selected"
              : "hover:bg-bg-hover"
      } ${isSpam ? "bg-red-500/8 dark:bg-red-500/10" : ""}`}
    >
      <div className="flex items-start gap-3">
        {/* Avatar */}
        <div
          role="checkbox"
          aria-checked={isMultiSelected}
          aria-label={t("threadCard.toggleSelection")}
          title={t("threadCard.toggleSelection")}
          onClick={handleAvatarClick}
          className={`rounded-full flex items-center justify-center shrink-0 overflow-hidden font-medium text-white cursor-pointer ${
            emailDensity === "compact" ? "w-7 h-7 text-xs" : emailDensity === "spacious" ? "w-10 h-10 text-sm" : "w-9 h-9 text-sm"
          } ${
            isMultiSelected ? "bg-accent" : thread.isRead ? "bg-text-tertiary" : "bg-accent"
          }`}
        >
          {isMultiSelected ? (
            <Check size={emailDensity === "compact" ? 14 : 16} />
          ) : (
            <>
              {/* Hovering the row turns the avatar into a checkmark: the affordance
                  that tells a mouse-only user where to click to start a selection. */}
              <AvatarFace email={avatarEmail} initial={initial} className="group-hover:hidden" />
              <Check
                size={emailDensity === "compact" ? 14 : 16}
                className="hidden group-hover:block"
              />
            </>
          )}
        </div>

        {/* Content */}
        <div className="flex-1 min-w-0">
          {/* First row: sender + date */}
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 min-w-0">
              {accountColor && (
                <span
                  className="w-1.5 h-1.5 rounded-full shrink-0"
                  style={{ backgroundColor: accountColor }}
                />
              )}
              <span
                className={`text-sm truncate ${
                  thread.isRead
                    ? "text-text-secondary"
                    : "font-semibold text-text-primary"
                }`}
              >
                {senderDisplay}
              </span>
              {emailDensity === "compact" && threadLabels.length > 0 && (
                <span
                  className="flex items-center gap-0.5 shrink-0"
                  title={threadLabels.map((l) => l.name).join(", ")}
                >
                  {threadLabels.slice(0, 3).map((l) => (
                    <span
                      key={l.id}
                      className={`w-1.5 h-1.5 rounded-full ${l.colorBg ? "" : "bg-text-tertiary"}`}
                      style={l.colorBg ? { backgroundColor: l.colorBg } : undefined}
                    />
                  ))}
                </span>
              )}
            </span>
            <span className="text-xs text-text-tertiary whitespace-nowrap shrink-0">
              {formatRelativeDate(thread.lastMessageAt)}
            </span>
          </div>

          {/* Subject */}
          <div
            className={`text-sm truncate mt-0.5 ${
              thread.isRead ? "text-text-secondary" : "text-text-primary"
            }`}
          >
            <HighlightedText
              text={thread.subject ?? t("threadCard.noSubject")}
              terms={highlightTerms}
            />
          </div>

          {/* Snippet + indicators */}
          <div className={`flex items-center gap-1.5 mt-0.5 ${emailDensity === "compact" ? "hidden" : ""}`}>
            <span className="text-xs text-text-tertiary truncate flex-1">
              <HighlightedText
                text={decodeHtml(thread.snippet ?? "")}
                terms={highlightTerms}
              />
            </span>
            {showCategoryBadge && category && category !== "Primary" && CATEGORY_COLORS[category] && (
              <span className={`shrink-0 text-[0.625rem] px-1.5 rounded-full leading-normal ${CATEGORY_COLORS[category]}`}>
                {category}
              </span>
            )}
            {visibleLabels.map((l) => (
              <span
                key={l.id}
                title={l.name}
                className={`shrink-0 max-w-[6rem] truncate text-[0.625rem] px-1.5 rounded-full leading-normal ${
                  l.colorBg ? "" : "bg-bg-tertiary text-text-secondary"
                }`}
                style={l.colorBg ? { backgroundColor: l.colorBg, color: l.colorFg ?? undefined } : undefined}
              >
                {labelLeaf(l.name)}
              </span>
            ))}
            {hiddenLabels.length > 0 && (
              <span
                className="shrink-0 text-[0.625rem] text-text-tertiary"
                title={hiddenLabels.map((l) => l.name).join(", ")}
              >
                +{hiddenLabels.length}
              </span>
            )}
            {hasFollowUp && (
              <span className="shrink-0 text-accent" title={t("threadCard.followUpReminder")}>
                <BellRing size={12} />
              </span>
            )}
            <UrgencyIndicator
              urgencyScore={thread.urgencyScore}
              isMuted={thread.isMuted}
              isHeatExtinguished={thread.isHeatExtinguished}
              urgencyReason={thread.urgencyReason}
              urgencyReplyDecayed={thread.urgencyReplyDecayed}
            />
            {thread.isPinned && (
              <span className="shrink-0 text-accent" title={t("threadCard.pinned")}>
                <Pin size={12} className="fill-current" />
              </span>
            )}
            {thread.hasAttachments && (
              <span className="shrink-0 text-text-tertiary" title={t("threadCard.hasAttachments")}>
                <Paperclip size={12} />
              </span>
            )}
            {thread.isStarred && (
              <span className="shrink-0 text-warning star-animate" title={t("threadCard.starred")}>
                <Star size={12} className="fill-current" />
              </span>
            )}
            {(thread.unreadCount > 0 || thread.messageCount > 1) && (
              <span className={`text-xs shrink-0 rounded-full px-1.5 ${thread.unreadCount > 0 ? "bg-accent text-white font-medium" : "bg-bg-tertiary text-text-tertiary"}`}>
                {thread.unreadCount > 0 ? `${thread.unreadCount}/${thread.messageCount}` : thread.messageCount}
              </span>
            )}
          </div>
        </div>
      </div>

    </button>
  );
});
