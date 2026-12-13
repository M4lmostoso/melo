import { useCallback } from "react";
import { useShortcutStore } from "@/stores/shortcutStore";
import { useThreadStore } from "@/stores/threadStore";
import { useAccountStore } from "@/stores/accountStore";
import { useUIStore } from "@/stores/uiStore";
import { useActiveLabel } from "@/hooks/useRouteNavigation";
import { formatShortcut, isShortcutAvailable } from "@/services/shortcuts/shortcutAvailability";
import { getShortcutContext } from "@/services/shortcuts/shortcutContext";

const isMac = typeof navigator !== "undefined" && navigator.userAgent.includes("Macintosh");

/**
 * The user's current key for an action, formatted for the platform (⌘ on
 * macOS), or null when the action has no key or this window doesn't listen for
 * shortcuts (ThreadWindow). Ignores whether the action can run right now: for
 * text like "press t on any thread".
 */
export function useShortcutKey(actionId: string): string | null {
  const binding = useShortcutStore((s) => s.keyMap[actionId]);
  const active = useShortcutStore((s) => s.globalShortcutsActive);
  return active && binding ? formatShortcut(binding, isMac) : null;
}

/**
 * Resolver for many hints at once (menus, lists): `hint(actionId)` gives the
 * formatted key only when pressing it now would run the action — the same
 * check `executeAction` makes. Subscribes to everything that check reads, so
 * the hints follow selection, folder and account changes.
 */
export function useShortcutHints(): (actionId: string) => string | null {
  const keyMap = useShortcutStore((s) => s.keyMap);
  const active = useShortcutStore((s) => s.globalShortcutsActive);
  // Subscriptions only: the values are re-read by getShortcutContext().
  const activeLabel = useActiveLabel();
  const selectedThreadId = useThreadStore((s) => s.selectedThreadId);
  const threadCount = useThreadStore((s) => s.threads.length);
  const multiCount = useThreadStore((s) => s.selectedThreadIds.size);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const inboxViewMode = useUIStore((s) => s.inboxViewMode);

  return useCallback(
    (actionId: string) => {
      const binding = keyMap[actionId];
      if (!active || !binding) return null;
      if (!isShortcutAvailable(actionId, getShortcutContext())) return null;
      return formatShortcut(binding, isMac);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the extra deps are the subscriptions above
    [keyMap, active, activeLabel, selectedThreadId, threadCount, multiCount, activeAccountId, inboxViewMode],
  );
}

export function useShortcutHint(actionId: string): string | null {
  return useShortcutHints()(actionId);
}
