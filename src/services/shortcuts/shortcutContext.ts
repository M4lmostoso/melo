import { useThreadStore } from "@/stores/threadStore";
import { useAccountStore } from "@/stores/accountStore";
import { useUIStore } from "@/stores/uiStore";
import { getActiveLabel, getSelectedThreadId } from "@/router/navigate";
import { hasUndoableAction } from "@/services/undo/undoActions";
import type { ShortcutContext } from "./shortcutAvailability";

/**
 * What a shortcut would act on right now — the same resolution executeAction
 * uses: the selected thread (store, then route, then the list's first row) and
 * its account (else the active one, else the ThreadWindow URL's).
 */
export function resolveShortcutTarget(): { selectedId: string | null; accountId: string | null } {
  const { threads, threadMap, selectedThreadId } = useThreadStore.getState();
  const selectedId = selectedThreadId ?? getSelectedThreadId() ?? threads[0]?.id ?? null;
  const threadAccountId = selectedId ? (threadMap.get(selectedId)?.accountId ?? null) : null;
  const accountId =
    threadAccountId ??
    useAccountStore.getState().activeAccountId ??
    new URLSearchParams(window.location.search).get("account");
  return { selectedId, accountId };
}

export function getShortcutContext(): ShortcutContext {
  const { selectedId, accountId } = resolveShortcutTarget();
  return {
    activeLabel: getActiveLabel(),
    hasThread: selectedId !== null,
    hasMultiSelect: useThreadStore.getState().selectedThreadIds.size > 0,
    hasAccount: accountId !== null,
    inboxViewMode: useUIStore.getState().inboxViewMode,
    canUndo: hasUndoableAction(),
  };
}
