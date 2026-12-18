import { useState, useRef, useCallback, useEffect, useLayoutEffect, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { useAccountStore, type Account } from "@/stores/accountStore";
import { ChevronDown, Check, Plus, UserPlus, Calendar } from "lucide-react";
import { t } from "@/i18n";
import { navigateToLabel, getActiveLabel } from "@/router/navigate";

const isMac = navigator.userAgent.includes("Macintosh");

interface AccountSwitcherProps {
  collapsed: boolean;
  onAddAccount: () => void;
}

export function AccountSwitcher({
  collapsed,
  onAddAccount,
}: AccountSwitcherProps) {
  const { accounts, activeAccountId, viewingAccountId, setActiveAccount } = useAccountStore();
  const [open, setOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);

  // Collapsed sidebar: the menu opens to the RIGHT of the sidebar, outside it.
  // Inside the <aside> it was clipped (cards: overflow-hidden) or painted under
  // the thread list (glass-panel's backdrop-filter is a stacking context), so it
  // is portaled to <body> and positioned from the trigger.
  useLayoutEffect(() => {
    if (!open || !collapsed || !triggerRef.current) {
      setMenuPos(null);
      return;
    }
    const r = triggerRef.current.getBoundingClientRect();
    setMenuPos({ top: r.top, left: r.right + 8 });
  }, [open, collapsed]);

  // Click outside — the portaled menu is not inside dropdownRef, check it too.
  useEffect(() => {
    if (!open) return;
    const listener = (e: MouseEvent) => {
      const target = e.target as Node;
      if (dropdownRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", listener);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", listener);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const activeAccount = accounts.find((a) => a.id === activeAccountId)
    ?? accounts.find((a) => a.id === viewingAccountId);

  const handleSwitch = useCallback(
    (id: string) => {
      setActiveAccount(id);
      setOpen(false);
      // Deselect any open thread — it belongs to a different account.
      const label = getActiveLabel();
      navigateToLabel(label === "unified-inbox" ? "inbox" : label);
    },
    [setActiveAccount],
  );

  const handleAdd = useCallback(() => {
    onAddAccount();
    setOpen(false);
  }, [onAddAccount]);

  // No accounts — prompt to add
  if (accounts.length === 0) {
    return (
      <div className="p-3">
        <button
          onClick={onAddAccount}
          className={`flex items-center w-full rounded-lg p-2 text-sm text-sidebar-text/70 hover:bg-sidebar-hover hover:text-sidebar-text transition-colors ${
            collapsed ? "justify-center" : "gap-3"
          }`}
        >
          <div className="w-8 h-8 rounded-full bg-accent/10 flex items-center justify-center shrink-0">
            <UserPlus size={16} className="text-accent" />
          </div>
          {!collapsed && <span className="font-medium">{t("accounts.accountSwitcher.addAccount")}</span>}
        </button>
      </div>
    );
  }

  return (
    <div className="relative p-2" ref={dropdownRef}>
      {/* Trigger button */}
      <button
        ref={triggerRef}
        onClick={() => setOpen((v) => !v)}
        className={`flex items-center w-full rounded-lg p-1.5 hover:bg-sidebar-hover transition-colors ${
          collapsed ? "justify-center" : "gap-2.5"
        } ${open ? "bg-sidebar-hover" : ""}`}
      >
        <ActiveAvatar account={activeAccount} />
        {!collapsed && activeAccount && (
          <>
            <div className="flex-1 min-w-0 text-left">
              <div className="text-sm font-medium text-sidebar-text truncate leading-tight">
                {activeAccount.displayName || activeAccount.email.split("@")[0]}
              </div>
              <div className="text-xs text-sidebar-text/50 truncate leading-tight">
                {activeAccount.email}
              </div>
            </div>
            <ChevronDown
              size={14}
              className={`shrink-0 text-sidebar-text/40 transition-transform duration-200 ${
                open ? "rotate-180" : ""
              }`}
            />
          </>
        )}
      </button>

      {/* Dropdown */}
      {open && (!collapsed || menuPos) && renderMenu(
        <div
          ref={menuRef}
          className={`z-50 py-1 rounded-lg border border-border-primary bg-bg-primary shadow-lg glass-panel ${
            collapsed ? "fixed w-64" : "absolute mt-1 left-2 right-2"
          }`}
          style={collapsed && menuPos ? { top: menuPos.top, left: menuPos.left } : undefined}
        >
          {accounts.length > 1 && (
            <div className="px-3 py-1.5 text-[0.625rem] font-medium text-text-tertiary uppercase tracking-wider">
              {t("accounts.accountSwitcher.accounts")}
            </div>
          )}
          {accounts.map((account, index) => {
            const isActive = account.id === activeAccountId;
            // Cmd/Ctrl+1…9 (useKeyboardShortcuts) follows this same order.
            const shortcut = index < 9 ? `${isMac ? "⌘" : "Ctrl+"}${index + 1}` : null;
            return (
              <button
                key={account.id}
                onClick={() => handleSwitch(account.id)}
                className={`flex items-center gap-2.5 w-full px-3 py-2 text-left transition-colors ${
                  isActive
                    ? "bg-accent/8 text-accent"
                    : "text-text-primary hover:bg-bg-hover"
                }`}
              >
                <AccountAvatarSmall account={account} isActive={isActive} />
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium truncate leading-tight flex items-center gap-1.5">
                    {account.displayName || account.email.split("@")[0]}
                    {account.provider === "caldav" && (
                      <Calendar size={12} className="shrink-0 text-text-tertiary" />
                    )}
                  </div>
                  <div className="text-xs text-text-secondary truncate leading-tight">
                    {account.email}
                  </div>
                </div>
                {isActive ? (
                  <Check size={14} className="shrink-0 text-accent" />
                ) : (
                  shortcut && accounts.length > 1 && (
                    <kbd className="shrink-0 text-[0.625rem] text-text-tertiary font-mono">
                      {shortcut}
                    </kbd>
                  )
                )}
              </button>
            );
          })}
          <div className="border-t border-border-primary my-1" />
          <button
            onClick={handleAdd}
            className="flex items-center gap-2.5 w-full px-3 py-2 text-sm text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors"
          >
            <div className="w-7 h-7 rounded-full bg-bg-tertiary flex items-center justify-center shrink-0">
              <Plus size={14} />
            </div>
            <span>{t("accounts.accountSwitcher.addAccount")}</span>
          </button>
        </div>,
      )}
    </div>
  );

  function renderMenu(menu: ReactElement) {
    return collapsed ? createPortal(menu, document.body) : menu;
  }
}

/** The main avatar shown in the trigger — slightly larger */
function ActiveAvatar({ account }: { account: Account | undefined }) {
  const [imgError, setImgError] = useState(false);

  if (!account) return null;

  const initial = (
    account.displayName?.[0] ?? account.email[0] ?? "?"
  ).toUpperCase();
  const showImg = account.avatarUrl && !imgError;

  return (
    <div className="w-8 h-8 rounded-full bg-accent/15 text-accent flex items-center justify-center shrink-0 text-sm font-semibold overflow-hidden">
      {showImg ? (
        <img
          key={account.avatarUrl}
          src={account.avatarUrl!}
          alt={account.email}
          className="w-full h-full object-cover"
          onError={() => setImgError(true)}
        />
      ) : (
        initial
      )}
    </div>
  );
}

/** Smaller avatar used inside the dropdown list */
function AccountAvatarSmall({
  account,
  isActive,
}: {
  account: Account;
  isActive: boolean;
}) {
  const [imgError, setImgError] = useState(false);

  const initial = (
    account.displayName?.[0] ?? account.email[0] ?? "?"
  ).toUpperCase();
  const showImg = account.avatarUrl && !imgError;

  return (
    <div
      className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 text-xs font-semibold overflow-hidden ${
        isActive
          ? "bg-accent text-white"
          : "bg-accent/12 text-accent"
      }`}
    >
      {showImg ? (
        <img
          key={account.avatarUrl}
          src={account.avatarUrl!}
          alt=""
          className="w-full h-full object-cover"
          onError={() => setImgError(true)}
        />
      ) : (
        initial
      )}
    </div>
  );
}
