/**
 * When a keyboard shortcut would actually do something, and how its key is shown.
 *
 * Pure (no store, router or Tauri imports): `executeAction` in
 * `useKeyboardShortcuts` checks the same function before running an action, so
 * a hint can never promise a key that does nothing, and vice versa.
 */

export interface ShortcutContext {
  /** Current folder/label route id ("inbox", "scheduled", "smart-folder:…"). */
  activeLabel: string;
  /** A thread the action would act on: selected, routed, or the list's first. */
  hasThread: boolean;
  /** Rows ticked in the list (bulk actions act on them instead). */
  hasMultiSelect: boolean;
  /** An account to act with: the target thread's, else the active one. */
  hasAccount: boolean;
  inboxViewMode: string;
  /** An action is waiting in the undo window. */
  canUndo: boolean;
}

/** Single-thread actions that also need the thread's account. */
const THREAD_WITH_ACCOUNT = new Set([
  "action.reply",
  "action.replyAll",
  "action.forward",
  "action.star",
  "action.pin",
  "action.unsubscribe",
]);

/** Actions that act on the ticked rows, else on the thread; need an account. */
const TARGETS_WITH_ACCOUNT = new Set([
  "action.archive",
  "action.markRead",
  "action.markUnread",
  "action.spam",
  "action.mute",
  "action.snooze",
]);

/** Inbox category jumps: only meaningful in the split inbox. */
const CATEGORY_NAV = new Set([
  "nav.goPrimary",
  "nav.goUpdates",
  "nav.goPromotions",
  "nav.goSocial",
  "nav.goNewsletters",
]);

const SCHEDULED_ONLY = new Set([
  "action.scheduled.edit",
  "action.scheduled.reschedule",
  "action.scheduled.cancel",
]);

export function isShortcutAvailable(actionId: string, ctx: ShortcutContext): boolean {
  if (THREAD_WITH_ACCOUNT.has(actionId)) return ctx.hasThread && ctx.hasAccount;
  if (TARGETS_WITH_ACCOUNT.has(actionId)) return ctx.hasAccount && (ctx.hasMultiSelect || ctx.hasThread);
  if (CATEGORY_NAV.has(actionId)) return ctx.inboxViewMode === "split";
  if (SCHEDULED_ONLY.has(actionId)) return ctx.activeLabel === "scheduled";
  switch (actionId) {
    case "action.delete":
    case "action.moveToFolder":
      return ctx.hasMultiSelect || ctx.hasThread;
    case "action.deleteMessage":
      // In Scheduled it cancels the selected scheduled email instead.
      return ctx.activeLabel === "scheduled" || (ctx.hasThread && ctx.hasAccount);
    case "action.createTaskFromEmail":
      return ctx.hasThread;
    case "action.undo":
      return ctx.canUndo;
    case "app.syncFolder":
      return ctx.hasAccount;
    default:
      return true;
  }
}

/**
 * Of the actions bound to the same key, the one the key runs now: the first
 * available, else the first (so the key is still consumed, as before).
 */
export function pickActionForKey(actionIds: readonly string[], ctx: ShortcutContext): string | undefined {
  return actionIds.find((id) => isShortcutAvailable(id, ctx)) ?? actionIds[0];
}

const MAC_MODIFIERS: Record<string, string> = { Ctrl: "⌘", Cmd: "⌘", Shift: "⇧", Alt: "⌥" };
const KEY_NAMES: Record<string, string> = {
  Enter: "↵",
  Escape: "Esc",
  ArrowDown: "↓",
  ArrowUp: "↑",
  ArrowLeft: "←",
  ArrowRight: "→",
};

/**
 * A key binding as the user should read it: "Ctrl+Shift+E" → "⌘⇧E" on macOS,
 * "Ctrl+Shift+E" elsewhere; "g then i" → "g i"; a bare letter stays lowercase.
 */
export function formatShortcut(binding: string, isMac: boolean): string {
  if (binding.includes(" then ")) {
    return binding.split(" then ").map((k) => formatShortcut(k.trim(), isMac)).join(" ");
  }
  // "+" alone (or as the last part, e.g. "Shift++") is the key itself.
  const parts = binding.length > 1 && binding.endsWith("++")
    ? [...binding.slice(0, -2).split("+"), "+"]
    : binding === "+" ? ["+"] : binding.split("+");
  const key = parts[parts.length - 1]!;
  const modifiers = parts.slice(0, -1);
  const keyName = KEY_NAMES[key] ?? (modifiers.length > 0 && key.length === 1 ? key.toUpperCase() : key);
  if (isMac) return modifiers.map((m) => MAC_MODIFIERS[m] ?? m).join("") + keyName;
  return [...modifiers.map((m) => (m === "Cmd" ? "Ctrl" : m)), keyName].join("+");
}

/** "Archive" + "e" → "Archive · e" (tooltips). */
export function withShortcut(label: string, hint: string | null): string {
  return hint ? `${label} · ${hint}` : label;
}
