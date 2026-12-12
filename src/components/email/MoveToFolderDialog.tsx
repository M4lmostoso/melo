import { Fragment, useState, useRef, useCallback, useMemo, useEffect } from "react";
import { CSSTransition } from "react-transition-group";
import { t } from "@/i18n";
import { useLabelStore } from "@/stores/labelStore";
import { useAccountStore } from "@/stores/accountStore";
import { useThreadStore } from "@/stores/threadStore";
import {
  archiveThread,
  trashThread,
  spamThread,
  addThreadLabel,
  removeThreadLabel,
  moveThread,
} from "@/services/emailActions";
import { createUndoBatch, commitUndoBatch, undoMessage } from "@/services/undo/undoActions";
import {
  getRecentMoveTargets,
  recordRecentMoveTarget,
  SHOWN_MAX,
} from "@/services/recentMoveTargets";
import {
  Inbox,
  Archive,
  Trash2,
  Ban,
  Search,
  Tag,
  Folder,
} from "lucide-react";

interface MoveToFolderDialogProps {
  isOpen: boolean;
  threadIds: string[];
  onClose: () => void;
}

interface Destination {
  id: string;
  label: string;
  icon: typeof Inbox;
  type: "system" | "label";
  /** For IMAP: the folder path to move to */
  folderPath?: string;
}

/** A row of the list: recents repeat a destination, so rows need their own key. */
interface ListItem extends Destination {
  key: string;
  /** 1-based position in the "Recent" section (the digit that picks it). */
  recentRank?: number;
}

const SYSTEM_DESTINATIONS: Destination[] = [
  { id: "INBOX", label: "Inbox", icon: Inbox, type: "system" },
  { id: "__archive__", label: "Archive", icon: Archive, type: "system" },
  { id: "TRASH", label: "Trash", icon: Trash2, type: "system" },
  { id: "SPAM", label: "Spam", icon: Ban, type: "system" },
];

export function MoveToFolderDialog({
  isOpen,
  threadIds,
  onClose,
}: MoveToFolderDialogProps) {
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const labels = useLabelStore((s) => s.labels);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const accounts = useAccountStore((s) => s.accounts);

  const account = useMemo(
    () => accounts.find((a) => a.id === activeAccountId),
    [accounts, activeAccountId],
  );
  const isImap = account?.provider === "imap" || account?.provider === "icloud";

  const [recentIds, setRecentIds] = useState<string[]>([]);
  useEffect(() => {
    if (!isOpen || !activeAccountId) return;
    let cancelled = false;
    getRecentMoveTargets(activeAccountId).then((ids) => {
      if (!cancelled) setRecentIds(ids);
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, activeAccountId]);

  // Build the full destination list: system destinations + user labels
  const destinations = useMemo(() => {
    const userLabels: Destination[] = labels.map((l) => ({
      id: l.id,
      label: l.name,
      icon: Tag,
      type: "label" as const,
    }));
    return [...SYSTEM_DESTINATIONS, ...userLabels];
  }, [labels]);

  // Recent destinations: only labels that still exist (a deleted one is skipped).
  const recentDests = useMemo(() => {
    const byId = new Map(destinations.filter((d) => d.type === "label").map((d) => [d.id, d]));
    return recentIds
      .map((id) => byId.get(id))
      .filter((d): d is Destination => !!d)
      .slice(0, SHOWN_MAX);
  }, [destinations, recentIds]);

  const isSearching = query.trim() !== "";

  // Without a query: "Recent" section first (also kept in the full list below).
  const filtered = useMemo<ListItem[]>(() => {
    if (!isSearching) {
      return [
        ...recentDests.map((d, i) => ({ ...d, key: `recent:${d.id}`, recentRank: i + 1 })),
        ...destinations.map((d) => ({ ...d, key: d.id })),
      ];
    }
    const q = query.toLowerCase();
    return destinations
      .filter((d) => d.label.toLowerCase().includes(q))
      .map((d) => ({ ...d, key: d.id }));
  }, [destinations, recentDests, query, isSearching]);

  const handleSelect = useCallback(
    async (dest: Destination) => {
      if (!activeAccountId || threadIds.length === 0) return;
      onClose();
      if (dest.type === "label") void recordRecentMoveTarget(activeAccountId, dest.id);

      const undo = createUndoBatch();
      for (const threadId of threadIds) {
        if (dest.id === "__archive__") {
          await archiveThread(activeAccountId, threadId, [], { undo });
        } else if (dest.id === "TRASH") {
          await trashThread(activeAccountId, threadId, [], { undo });
        } else if (dest.id === "SPAM") {
          await spamThread(activeAccountId, threadId, [], true, { undo });
        } else if (dest.id === "INBOX") {
          if (isImap) {
            await moveThread(activeAccountId, threadId, [], "INBOX", { undo });
          } else {
            // Gmail: add INBOX label (un-archive)
            await addThreadLabel(activeAccountId, threadId, "INBOX", { undo });
          }
        } else if (dest.type === "label") {
          if (isImap) {
            // Labels have generated ids, NOT folder paths — passing dest.id to
            // moveThread asked the server to move into a folder named like a UUID,
            // which fails and leaves the mail where it was (i.e. still in Inbox).
            // addThreadLabel tags the thread locally and, when the label is mapped
            // to an IMAP folder, moves the messages into exactly that folder.
            await addThreadLabel(activeAccountId, threadId, dest.id, { undo });
          } else {
            // Gmail: add destination label + remove from current location (archive)
            await addThreadLabel(activeAccountId, threadId, dest.id, { undo });
            // Remove INBOX to complete the "move" semantics
            const thread = useThreadStore
              .getState()
              .threads.find((t) => t.id === threadId);
            if (thread?.labelIds.includes("INBOX")) {
              await removeThreadLabel(activeAccountId, threadId, "INBOX", { undo });
            }
          }
        }
      }

      const kind =
        dest.id === "__archive__" ? "archive" : dest.id === "TRASH" ? "trash" : dest.id === "SPAM" ? "spam" : "move";
      commitUndoBatch(undo, undoMessage(kind, threadIds.length, dest.label));

      // Refresh thread list
      window.dispatchEvent(new Event("melo-sync-done"));
    },
    [activeAccountId, threadIds, isImap, onClose],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // 1-2-3 pick a recent destination — only while the search box is empty,
      // otherwise the digit is part of what the user is typing.
      if (!isSearching && !e.metaKey && !e.ctrlKey && !e.altKey && /^[1-9]$/.test(e.key)) {
        const dest = recentDests[Number(e.key) - 1];
        if (dest) {
          e.preventDefault();
          handleSelect(dest);
          return;
        }
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIdx((prev) => {
          const next = Math.min(prev + 1, filtered.length - 1);
          scrollToIndex(next);
          return next;
        });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIdx((prev) => {
          const next = Math.max(prev - 1, 0);
          scrollToIndex(next);
          return next;
        });
      } else if (e.key === "Enter") {
        e.preventDefault();
        const dest = filtered[selectedIdx];
        if (dest) {
          handleSelect(dest);
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    },
    [filtered, selectedIdx, handleSelect, onClose, isSearching, recentDests],
  );

  const scrollToIndex = (index: number) => {
    const list = listRef.current;
    if (!list) return;
    // Section headers sit between rows, so look the row up by its index.
    const item = list.querySelector<HTMLElement>(`[data-idx="${index}"]`);
    item?.scrollIntoView?.({ block: "nearest" });
  };

  // Reset state when dialog opens/closes
  const handleEntered = () => {
    setQuery("");
    setSelectedIdx(0);
    inputRef.current?.focus();
  };

  return (
    <CSSTransition
      in={isOpen}
      timeout={150}
      classNames="modal"
      unmountOnExit
      nodeRef={overlayRef}
      onEntered={handleEntered}
    >
      <div
        ref={overlayRef}
        className="fixed inset-0 z-50 flex items-start justify-center pt-[20vh]"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div className="glass-backdrop absolute inset-0" />
        <div
          className="relative bg-bg-primary border border-border-primary rounded-lg glass-modal w-full max-w-md overflow-hidden"
          onKeyDown={handleKeyDown}
        >
          {/* Search input */}
          <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border-secondary">
            <Search size={16} className="text-text-tertiary shrink-0" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setSelectedIdx(0);
              }}
              placeholder={t("email.moveToFolder.placeholder")}
              className="flex-1 bg-transparent text-sm text-text-primary placeholder:text-text-tertiary outline-none"
              autoFocus
            />
          </div>

          {/* Destination list */}
          <div
            ref={listRef}
            className="max-h-64 overflow-y-auto py-1"
            role="listbox"
          >
            {filtered.length === 0 && (
              <div className="px-3 py-4 text-center text-xs text-text-tertiary">
                {t("email.moveToFolder.noMatch")}
              </div>
            )}
            {filtered.map((dest, idx) => {
              const Icon = dest.type === "system" ? dest.icon : Folder;
              const isSelected = idx === selectedIdx;
              const isFirstRecent = dest.recentRank === 1;
              const isFirstAfterRecents =
                recentDests.length > 0 && !isSearching && idx === recentDests.length;
              return (
                <Fragment key={dest.key}>
                {isFirstRecent && (
                  <div className="px-3 pt-1 pb-0.5 text-[10px] font-medium uppercase tracking-wider text-text-tertiary">
                    {t("email.moveToFolder.recent")}
                  </div>
                )}
                {isFirstAfterRecents && (
                  <div className="border-t border-border-secondary my-1" />
                )}
                <button
                  data-idx={idx}
                  role="option"
                  aria-selected={isSelected}
                  className={`flex items-center gap-2.5 w-full px-3 py-1.5 text-sm text-left cursor-pointer transition-colors ${
                    isSelected
                      ? "bg-bg-selected text-text-primary"
                      : "text-text-secondary hover:bg-bg-hover"
                  }`}
                  onClick={() => handleSelect(dest)}
                  onMouseEnter={() => setSelectedIdx(idx)}
                >
                  <Icon
                    size={15}
                    className={
                      dest.type === "system"
                        ? "text-text-tertiary"
                        : "text-accent"
                    }
                  />
                  <span className="truncate">{dest.label}</span>
                  {dest.recentRank !== undefined ? (
                    <kbd className="ml-auto px-1.5 py-0.5 rounded bg-bg-tertiary text-[10px] text-text-tertiary font-mono">
                      {dest.recentRank}
                    </kbd>
                  ) : (
                    dest.type === "system" && (
                      <span className="ml-auto text-[10px] text-text-tertiary uppercase tracking-wider">
                        {t("email.moveToFolder.systemBadge")}
                      </span>
                    )
                  )}
                </button>
                </Fragment>
              );
            })}
          </div>

          {/* Footer hint */}
          <div className="flex items-center gap-3 px-3 py-1.5 border-t border-border-secondary text-[10px] text-text-tertiary">
            <span>
              <kbd className="px-1 py-0.5 rounded bg-bg-tertiary text-text-tertiary">
                ↑↓
              </kbd>{" "}
              {t("email.moveToFolder.hintNavigate")}
            </span>
            <span>
              <kbd className="px-1 py-0.5 rounded bg-bg-tertiary text-text-tertiary">
                ↵
              </kbd>{" "}
              {t("email.moveToFolder.hintSelect")}
            </span>
            {recentDests.length > 0 && !isSearching && (
              <span>
                <kbd className="px-1 py-0.5 rounded bg-bg-tertiary text-text-tertiary">
                  1–{recentDests.length}
                </kbd>{" "}
                {t("email.moveToFolder.hintRecent")}
              </span>
            )}
            <span>
              <kbd className="px-1 py-0.5 rounded bg-bg-tertiary text-text-tertiary">
                esc
              </kbd>{" "}
              {t("email.moveToFolder.hintClose")}
            </span>
          </div>
        </div>
      </div>
    </CSSTransition>
  );
}
