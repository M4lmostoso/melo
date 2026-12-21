import { useState } from "react";
import { t } from "@/i18n";
import { ChevronDown, ChevronRight, Inbox, Send, FileEdit, Trash2, Ban, Archive, Loader2, AlertCircle, AlertTriangle, Clock } from "lucide-react";
import type { Account } from "@/stores/accountStore";
import { useUIStore } from "@/stores/uiStore";
import { useActiveLabel } from "@/hooks/useRouteNavigation";
import { ACCOUNT_COLOR_PRESETS } from "@/constants/accountColors";
import { SidebarImapFolderTree } from "./SidebarImapFolderTree";
import { UnfetchableMessagesModal } from "./UnfetchableMessagesModal";
import { NavIconBadge } from "./sidebar/SidebarNavItems";

const ACCOUNT_FOLDERS: { id: string; label: string; labelId: string; icon: typeof Inbox }[] = [
  { id: "inbox", label: t("sidebar.nav.inbox"), labelId: "INBOX", icon: Inbox },
  { id: "sent", label: t("sidebar.nav.sent"), labelId: "SENT", icon: Send },
  { id: "drafts", label: t("sidebar.nav.drafts"), labelId: "DRAFT", icon: FileEdit },
  { id: "trash", label: t("sidebar.nav.trash"), labelId: "TRASH", icon: Trash2 },
  { id: "spam", label: t("sidebar.nav.spam"), labelId: "SPAM", icon: Ban },
  { id: "archive", label: t("sidebar.nav.archive"), labelId: "archive", icon: Archive },
];

const DEFAULT_COLOR = ACCOUNT_COLOR_PRESETS[4]; // blue

interface AccountSectionProps {
  account: Account;
  sidebarCollapsed: boolean;
  unreadCounts: Record<string, number>;
  onFolderClick: (accountId: string, folder: string) => void;
  activeAccountId: string | null;
}

export function AccountSection({
  account,
  sidebarCollapsed,
  unreadCounts,
  onFolderClick,
  activeAccountId,
}: AccountSectionProps) {
  const [expanded, setExpanded] = useState(false);
  const [foldersExpanded, setFoldersExpanded] = useState(false);
  const [showUnfetchable, setShowUnfetchable] = useState(false);
  const activeLabel = useActiveLabel();
  const color = account.color ?? DEFAULT_COLOR;
  const syncState = useUIStore((s) => s.accountSyncStatuses[account.id]);
  const isImapAccount = account.provider === "imap" || account.provider === "icloud";

  const unfetchableCount = syncState?.unfetchableCount ?? 0;
  const isStale = syncState?.isStale ?? false;

  if (sidebarCollapsed) {
    const inboxUnread = unreadCounts["INBOX"] ?? 0;
    const isSyncing = syncState?.phase === "syncing";
    const isError = syncState?.phase === "error";
    return (
      <button
        onClick={() => onFolderClick(account.id, "inbox")}
        title={
          isError
            ? `Sync error: ${syncState?.error ?? "Unknown error"}`
            : (account.label ?? account.displayName ?? account.email)
        }
        className="flex items-center justify-center w-full py-2"
      >
        <NavIconBadge show={!isError && !isSyncing} count={inboxUnread}>
          <span className="relative inline-flex shrink-0">
            <span
              className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-semibold text-white shrink-0 ${isSyncing ? "opacity-70" : ""}`}
              style={{ backgroundColor: color }}
            >
              {(account.label ?? account.displayName ?? account.email)[0]?.toUpperCase()}
            </span>
            {isSyncing && (
              <span className="absolute inset-0 flex items-center justify-center pointer-events-none">
                <Loader2 size={20} className="animate-spin text-white/80" />
              </span>
            )}
            {isError && !isSyncing && (
              <span className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-danger border border-sidebar-bg" />
            )}
            {!isError && !isSyncing && (unfetchableCount > 0 || isStale) && (
              <span className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-amber-500 border border-sidebar-bg" />
            )}
          </span>
        </NavIconBadge>
      </button>
    );
  }

  return (
    <div>
      <button
        onClick={() => setExpanded((v) => !v)}
        className="flex items-center gap-2 w-full px-3 py-2 text-sm hover:bg-sidebar-hover text-sidebar-text transition-colors"
      >
        <span
          className="w-3 h-3 rounded-full shrink-0"
          style={{ backgroundColor: color }}
        />
        <span className="flex-1 truncate text-left text-[0.8125rem]">
          {account.label ?? account.displayName ?? account.email}
        </span>
        {!expanded && (unreadCounts["INBOX"] ?? 0) > 0 && (
          <span className="text-[0.625rem] bg-accent/15 text-accent px-1.5 min-w-[1.25rem] h-[1.125rem] rounded-full inline-flex items-center justify-center tabular-nums">
            {unreadCounts["INBOX"]}
          </span>
        )}
        {syncState?.phase === "syncing" && (
          <Loader2 size={11} className="shrink-0 animate-spin text-sidebar-text/50" />
        )}
        {syncState?.phase === "error" && (
          <span title={syncState.error ?? "Sync error"} className="shrink-0 flex items-center">
            <AlertCircle size={12} className="text-danger" />
          </span>
        )}
        {syncState?.phase !== "error" && unfetchableCount > 0 && (
          <span
            role="button"
            tabIndex={0}
            title={t("sidebar.account.unfetchableWarning", { count: unfetchableCount })}
            onClick={(e) => {
              e.stopPropagation();
              setShowUnfetchable(true);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.stopPropagation();
                e.preventDefault();
                setShowUnfetchable(true);
              }
            }}
            className="shrink-0 flex items-center cursor-pointer rounded hover:bg-sidebar-hover p-0.5 -m-0.5"
          >
            <AlertTriangle size={12} className="text-amber-500" />
          </span>
        )}
        {syncState?.phase !== "error" && unfetchableCount === 0 && isStale && (
          <span
            title={t("sidebar.account.staleWarning")}
            className="shrink-0 flex items-center"
          >
            <Clock size={12} className="text-amber-500" />
          </span>
        )}
        {expanded ? (
          <ChevronDown size={13} className="shrink-0 text-sidebar-text/40" />
        ) : (
          <ChevronRight size={13} className="shrink-0 text-sidebar-text/40" />
        )}
      </button>

      <div
        className={`grid transition-[grid-template-rows] duration-200 ease-out ${expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}
      >
        <div className="overflow-hidden">
          {/* System folders */}
          {ACCOUNT_FOLDERS.map(({ id, label, labelId, icon: Icon }) => {
            const count = unreadCounts[labelId] ?? 0;
            const isActive =
              activeLabel === id &&
              (activeAccountId === null
                ? (account.includeInGlobal ?? false)
                : activeAccountId === account.id);
            return (
              <button
                key={id}
                onClick={() => onFolderClick(account.id, id)}
                className={`flex items-center gap-2 w-full py-1.5 pl-7 pr-3 text-left text-[0.8125rem] transition-colors ${
                  isActive
                    ? "text-accent font-medium bg-accent/10"
                    : "text-sidebar-text/80 hover:text-sidebar-text hover:bg-sidebar-hover"
                }`}
              >
                <Icon size={14} className="shrink-0" />
                <span className="flex-1 truncate">{label}</span>
                {count > 0 && id === "inbox" && (
                  <span className="text-[0.625rem] bg-accent/15 text-accent px-1.5 min-w-[1.25rem] h-[1.125rem] rounded-full inline-flex items-center justify-center tabular-nums">
                    {count}
                  </span>
                )}
              </button>
            );
          })}

          {/* Custom IMAP folders — lazy-loaded tree, collapsed by default */}
          {isImapAccount && (
            <>
              <button
                onClick={() => setFoldersExpanded((v) => !v)}
                className="flex items-center gap-2 w-full py-1.5 pl-7 pr-3 text-left text-[0.75rem] text-sidebar-text/50 hover:text-sidebar-text transition-colors"
              >
                <span className="flex-1 truncate uppercase tracking-wider font-medium">
                  {t("sidebar.folders")}
                </span>
                {foldersExpanded ? (
                  <ChevronDown size={11} className="shrink-0" />
                ) : (
                  <ChevronRight size={11} className="shrink-0" />
                )}
              </button>
              <div
                className={`grid transition-[grid-template-rows] duration-200 ease-out ${foldersExpanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}
              >
                <div className="overflow-hidden">
                  <SidebarImapFolderTree
                    accountId={account.id}
                    activeAccountId={activeAccountId}
                    onFolderClick={onFolderClick}
                    shouldLoad={foldersExpanded}
                  />
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      <UnfetchableMessagesModal
        accountId={account.id}
        isOpen={showUnfetchable}
        onClose={() => setShowUnfetchable(false)}
      />
    </div>
  );
}
