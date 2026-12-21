import { useEffect, useRef } from "react";
import { t } from "@/i18n";
import { useUIStore } from "@/stores/uiStore";
import { useThreadStore, type Thread } from "@/stores/threadStore";
import { useComposerStore } from "@/stores/composerStore";
import { useAccountStore } from "@/stores/accountStore";
import { useShortcutStore } from "@/stores/shortcutStore";
import { useContextMenuStore } from "@/stores/contextMenuStore";
import { navigateToLabel, navigateToThread, navigateBack, getActiveLabel, getSelectedThreadId } from "@/router/navigate";
import { archiveThread, moveThreadToInbox, trashThread, permanentDeleteThread, starThread, spamThread, markThreadRead, deleteDraftThread, deleteSingleMessage } from "@/services/emailActions";
import { deleteThread as deleteThreadFromDb, pinThread as pinThreadDb, unpinThread as unpinThreadDb, muteThread as muteThreadDb, unmuteThread as unmuteThreadDb } from "@/services/db/threads";
import { logInteraction } from "@/services/ai/reputationEngine";
import { createUndoBatch, commitUndoBatch, undoMessage, undoLast } from "@/services/undo/undoActions";
import { isShortcutAvailable, pickActionForKey } from "@/services/shortcuts/shortcutAvailability";
import { getShortcutContext, resolveShortcutTarget } from "@/services/shortcuts/shortcutContext";
import { getMessagesForThread } from "@/services/db/messages";
import { describeUnsubscribeResult, findThreadUnsubscribeTarget } from "@/services/unsubscribe/unsubscribeLinks";
import { useToastStore } from "@/stores/toastStore";
import { triggerSync } from "@/services/gmail/syncManager";
import { buildReplyAllRecipients } from "@/utils/emailUtils";
import { buildReplyQuote, buildForwardQuote } from "@/utils/quoteBuilder";

/**
 * Parse a key binding string and check if it matches a keyboard event.
 * Supports formats like: "j", "#", "Ctrl+K", "Ctrl+Shift+E", "Ctrl+Enter"
 */
function matchesKey(binding: string, e: KeyboardEvent): boolean {
  const parts = binding.split("+");
  const key = parts[parts.length - 1]!;
  const needsCtrl = parts.some((p) => p === "Ctrl" || p === "Cmd");
  const needsShift = parts.some((p) => p === "Shift");
  const needsAlt = parts.some((p) => p === "Alt");

  const ctrlMatch = needsCtrl ? (e.ctrlKey || e.metaKey) : !(e.ctrlKey || e.metaKey);
  const shiftMatch = needsShift ? e.shiftKey : !e.shiftKey;
  const altMatch = needsAlt ? e.altKey : !e.altKey;

  // For single character keys, compare case-insensitively
  const keyMatch = key.length === 1
    ? e.key === key || e.key === key.toLowerCase() || e.key === key.toUpperCase()
    : e.key === key;

  return ctrlMatch && shiftMatch && altMatch && keyMatch;
}

/**
 * Build a reverse map: key binding -> action ID.
 * For "g then X" sequences, stores as "g then X" literally.
 */
function buildReverseMap(keyMap: Record<string, string>): {
  /** key -> every action bound to it (two can share one: d = delete message / cancel scheduled). */
  singleKey: Map<string, string[]>;
  twoKeySequences: Map<string, string>; // second key -> action ID (first key is always "g")
  ctrlCombos: Map<string, string>;
} {
  const singleKey = new Map<string, string[]>();
  const twoKeySequences = new Map<string, string>();
  const ctrlCombos = new Map<string, string>();

  for (const [id, keys] of Object.entries(keyMap)) {
    if (keys.includes(" then ")) {
      // Two-key sequence like "g then i"
      const secondKey = keys.split(" then ")[1]!.trim();
      twoKeySequences.set(secondKey, id);
    } else if (keys.includes("+") && (keys.includes("Ctrl") || keys.includes("Cmd"))) {
      ctrlCombos.set(id, keys);
    } else {
      singleKey.set(keys, [...(singleKey.get(keys) ?? []), id]);
    }
  }

  return { singleKey, twoKeySequences, ctrlCombos };
}

/**
 * Folders the sidebar also shows in the unified (all-accounts) view — mirror of
 * GLOBAL_FOLDER_ITEMS in Sidebar.tsx. Inbox is "unified-inbox" there; anything
 * else (user labels, account-only folders) has no unified version.
 */
const UNIFIED_FOLDER_IDS = new Set([
  "starred", "snoozed", "sent", "scheduled", "drafts", "trash", "spam", "archive", "all",
  "tasks", "calendar", "attachments", "outgoing",
]);

function unifiedLabelFor(label: string): string {
  if (UNIFIED_FOLDER_IDS.has(label) || label.startsWith("smart-folder:")) return label;
  return "unified-inbox";
}

/**
 * Cmd/Ctrl+1…9 → switch to the Nth account in sidebar order (same list and order
 * as the AccountSwitcher); Cmd/Ctrl+0 → leave the account for the unified view,
 * staying in the current folder when it has a unified version. Keyed on
 * `e.code`, not `e.key`, so it also works on layouts where the digit row needs
 * Shift (AZERTY: Digit2 is "é"). Fixed, not rebindable: a user binding on
 * Ctrl+N wins because ctrlCombos run first. Returns true when consumed.
 */
function switchAccountByDigit(e: KeyboardEvent): boolean {
  if (e.altKey || e.shiftKey) return false;
  // Digit = top row, Numpad = numeric keypad (a different physical code).
  const match = /^(?:Digit|Numpad)([0-9])$/.exec(e.code);
  if (!match) return false;
  const { accounts, activeAccountId, setActiveAccount } = useAccountStore.getState();
  if (match[1] === "0") {
    if (accounts.length === 0) return false;
    const label = getActiveLabel();
    const target = unifiedLabelFor(label === "unified-inbox" ? "inbox" : label);
    if (activeAccountId === null && target === label) return true;
    setActiveAccount(null);
    navigateToLabel(target);
    return true;
  }
  const account = accounts[Number(match[1]) - 1];
  if (!account) return false;
  if (account.id === activeAccountId) return true;
  setActiveAccount(account.id);
  // Deselect any open thread — it belongs to the previous account.
  const label = getActiveLabel();
  navigateToLabel(label === "unified-inbox" ? "inbox" : label);
  return true;
}

// Cached reverse map to avoid rebuilding on every keypress
let cachedKeyMap: Record<string, string> | null = null;
let cachedReverseMap: ReturnType<typeof buildReverseMap> | null = null;

function getCachedReverseMap(keyMap: Record<string, string>): ReturnType<typeof buildReverseMap> {
  if (cachedKeyMap === keyMap && cachedReverseMap) return cachedReverseMap;
  cachedKeyMap = keyMap;
  cachedReverseMap = buildReverseMap(keyMap);
  return cachedReverseMap;
}

/**
 * Global keyboard shortcuts handler (Superhuman-inspired).
 * Uses customizable key bindings from the shortcut store.
 */
export function useKeyboardShortcuts() {
  const pendingKeyRef = useRef<string | null>(null);
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // Hints show a key only in a window that listens for it (not ThreadWindow).
    useShortcutStore.setState({ globalShortcutsActive: true });
    const handleKeyDown = async (e: KeyboardEvent) => {
      // Close context menu on Escape before any other handling
      if (e.key === "Escape" && useContextMenuStore.getState().menuType) {
        e.preventDefault();
        useContextMenuStore.getState().closeMenu();
        return;
      }

      const target = e.target as HTMLElement;
      const isInputFocused =
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable;

      const keyMap = useShortcutStore.getState().keyMap;
      const { singleKey, twoKeySequences, ctrlCombos } = getCachedReverseMap(keyMap);

      // Ctrl/Cmd shortcuts work everywhere
      if (e.ctrlKey || e.metaKey) {
        for (const [actionId, binding] of ctrlCombos) {
          if (matchesKey(binding, e)) {
            e.preventDefault();
            executeAction(actionId);
            return;
          }
        }
        // Ctrl+K for command palette (also check binding)
        if (e.key === "k" && !e.shiftKey) {
          const paletteBinding = keyMap["app.commandPalette"];
          if (paletteBinding === "Ctrl+K" || paletteBinding === "/" || !paletteBinding) {
            e.preventDefault();
            window.dispatchEvent(new Event("melo-toggle-command-palette"));
            return;
          }
        }
        if (e.key === "Enter") {
          // Send email shortcut handled by composer
          return;
        }
        if (!isInputFocused && switchAccountByDigit(e)) {
          e.preventDefault();
        }
        return;
      }

      // F5 sync works even when input is focused
      if (e.key === "F5") {
        e.preventDefault();
        const syncActionId = pickActionForKey(singleKey.get("F5") ?? [], getShortcutContext());
        if (syncActionId) {
          await executeAction(syncActionId);
        }
        return;
      }

      // Don't process single-key shortcuts when typing in inputs
      if (isInputFocused) return;

      const key = e.key;

      // Handle two-key sequences (pending "g" key)
      if (pendingKeyRef.current === "g") {
        pendingKeyRef.current = null;
        if (pendingTimerRef.current) {
          clearTimeout(pendingTimerRef.current);
          pendingTimerRef.current = null;
        }
        const actionId = twoKeySequences.get(key);
        if (actionId) {
          e.preventDefault();
          executeAction(actionId);
          return;
        }
      }

      // Check if "g" starts a two-key sequence
      if (key === "g" && twoKeySequences.size > 0) {
        pendingKeyRef.current = "g";
        pendingTimerRef.current = setTimeout(() => {
          pendingKeyRef.current = null;
        }, 1000);
        return;
      }

      // Arrow keys navigate the thread list when no thread is open full-screen
      // (In split-pane mode or list-only view, arrows move between threads)
      if (key === "ArrowDown" || key === "ArrowUp") {
        const selectedId = getSelectedThreadId();
        const paneOff = useUIStore.getState().readingPanePosition === "hidden";
        // Only handle here if no thread is open in full-screen mode
        // (when pane is off and a thread is selected, ThreadView handles arrows for message nav)
        if (!(paneOff && selectedId)) {
          e.preventDefault();
          // Shift+↑/↓ grows/shrinks the selection from the anchor (macOS lists)
          // instead of moving the cursor and opening the next thread.
          if (e.shiftKey) {
            useThreadStore.getState().extendSelection(key === "ArrowDown" ? 1 : -1);
            return;
          }
          await executeAction(key === "ArrowDown" ? "nav.next" : "nav.prev");
          return;
        }
      }

      // Single key shortcuts
      let actionId = pickActionForKey(singleKey.get(key) ?? [], getShortcutContext());
      // Delete and Backspace always trigger delete action
      if (!actionId && (key === "Delete" || key === "Backspace")) {
        actionId = "action.delete";
      }
      if (actionId) {
        e.preventDefault();
        await executeAction(actionId);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      useShortcutStore.setState({ globalShortcutsActive: false });
    };
  }, []);
}

/**
 * Run a shortcut's action exactly as its key would (same target thread,
 * account, multi-selection and undo). For other entry points such as the
 * command palette, so they can't drift from the keyboard path.
 */
export function runShortcutAction(actionId: string): Promise<void> {
  return executeAction(actionId);
}

async function executeAction(actionId: string): Promise<void> {
  // Same check the hints use: a key whose action can't run here does nothing.
  if (!isShortcutAvailable(actionId, getShortcutContext())) return;
  const threads = useThreadStore.getState().threads;
  // Thread-bound actions (reply/forward/archive/…) must operate on the SELECTED
  // thread's own account, not the globally-active account — otherwise in a
  // multi-account or unified view a reply/forward would query the wrong account
  // (returning no messages) or send from the wrong identity.
  const { selectedId, accountId: activeAccountId } = resolveShortcutTarget();
  // Arrow navigation walks the rows the list is actually rendering (search/filter
  // applied), falling back to the full thread list when nothing is published.
  const { visibleThreadIds = [], threadMap: navThreadMap } = useThreadStore.getState();
  const navOrder: Thread[] = visibleThreadIds.length > 0 && navThreadMap
    ? visibleThreadIds.map((id) => navThreadMap.get(id)).filter((t): t is Thread => !!t)
    : threads;
  const currentIdx = navOrder.findIndex((t) => t.id === selectedId);

   switch (actionId) {
    case "nav.next": {
      const nextIdx = Math.min(currentIdx + 1, navOrder.length - 1);
      if (navOrder[nextIdx]) {
        navigateToThread(navOrder[nextIdx].id);
        useThreadStore.getState().selectThread(navOrder[nextIdx].id);
      }
      break;
    }
    case "nav.prev": {
      const prevIdx = Math.max(currentIdx - 1, 0);
      if (navOrder[prevIdx]) {
        navigateToThread(navOrder[prevIdx].id);
        useThreadStore.getState().selectThread(navOrder[prevIdx].id);
      }
      break;
    }
    case "nav.open": {
      if (!selectedId && threads[0]) {
        navigateToThread(threads[0].id);
      }
      break;
    }
    case "nav.goInbox":
      navigateToLabel("inbox");
      break;
    case "nav.goStarred":
      navigateToLabel("starred");
      break;
    case "nav.goSent":
      navigateToLabel("sent");
      break;
    case "nav.goDrafts":
      navigateToLabel("drafts");
      break;
    case "nav.goPrimary":
      if (useUIStore.getState().inboxViewMode === "split") {
        navigateToLabel("inbox", { category: "Primary" });
      }
      break;
    case "nav.goUpdates":
      if (useUIStore.getState().inboxViewMode === "split") {
        navigateToLabel("inbox", { category: "Updates" });
      }
      break;
    case "nav.goPromotions":
      if (useUIStore.getState().inboxViewMode === "split") {
        navigateToLabel("inbox", { category: "Promotions" });
      }
      break;
    case "nav.goSocial":
      if (useUIStore.getState().inboxViewMode === "split") {
        navigateToLabel("inbox", { category: "Social" });
      }
      break;
    case "nav.goNewsletters":
      if (useUIStore.getState().inboxViewMode === "split") {
        navigateToLabel("inbox", { category: "Newsletters" });
      }
      break;
    case "nav.goTasks":
      navigateToLabel("tasks");
      break;
    case "nav.goAttachments":
      navigateToLabel("attachments");
      break;
    case "nav.escape": {
      if (useComposerStore.getState().isOpen) {
        useComposerStore.getState().closeComposer();
      } else if (useThreadStore.getState().selectedThreadIds.size > 0) {
        useThreadStore.getState().clearMultiSelect();
      } else if (selectedId) {
        navigateBack();
      }
      break;
    }
    case "action.compose": {
      const threadAccountId = selectedId
        ? (useThreadStore.getState().threadMap.get(selectedId)?.accountId ?? null)
        : null;
      const composeAccountId = threadAccountId ?? activeAccountId ?? undefined;
      useComposerStore.getState().openComposer(composeAccountId ? { accountId: composeAccountId } : undefined);
      break;
    }
case "action.reply": {
       if (selectedId && activeAccountId) {
         const messages = await getMessagesForThread(activeAccountId, selectedId);
         const lastMessage = messages[messages.length - 1];
         if (lastMessage) {
          const replyMode = useUIStore.getState().defaultReplyMode;
          const replyTo = lastMessage.reply_to ?? lastMessage.from_address;
          if (replyMode === "replyAll") {
            const myEmails = useAccountStore.getState().accounts.map(a => a.email);
            const { to, cc } = buildReplyAllRecipients({ replyTo, toHeader: lastMessage.to_addresses, ccHeader: lastMessage.cc_addresses, selfEmails: myEmails });
            useComposerStore.getState().openComposer({ mode: "replyAll", to, cc, subject: `Re: ${lastMessage.subject ?? ""}`, quotedHtml: buildReplyQuote(lastMessage), threadId: lastMessage.thread_id, inReplyToMessageId: lastMessage.id, accountId: activeAccountId });
          } else {
            useComposerStore.getState().openComposer({ mode: "reply", to: replyTo ? [replyTo] : [], subject: `Re: ${lastMessage.subject ?? ""}`, quotedHtml: buildReplyQuote(lastMessage), threadId: lastMessage.thread_id, inReplyToMessageId: lastMessage.id, accountId: activeAccountId });
          }
        }
      }
      break;
    }
    case "action.replyAll":
      if (selectedId && activeAccountId) {
        const messages = await getMessagesForThread(activeAccountId, selectedId);
        const lastMessage = messages[messages.length - 1];
        if (lastMessage) {
          const replyTo = lastMessage.reply_to ?? lastMessage.from_address;
          const myEmails = useAccountStore.getState().accounts.map(a => a.email);
          const { to, cc } = buildReplyAllRecipients({ replyTo, toHeader: lastMessage.to_addresses, ccHeader: lastMessage.cc_addresses, selfEmails: myEmails });
          useComposerStore.getState().openComposer({ mode: "replyAll", to, cc, subject: `Re: ${lastMessage.subject ?? ""}`, quotedHtml: buildReplyQuote(lastMessage), threadId: lastMessage.thread_id, inReplyToMessageId: lastMessage.id, accountId: activeAccountId });
        }
      }
      break;
    case "action.forward":
      if (selectedId && activeAccountId) {
        const messages = await getMessagesForThread(activeAccountId, selectedId);
        const lastMessage = messages[messages.length - 1];
        if (lastMessage) {
          const threadSubject = useThreadStore.getState().threads.find(t => t.id === selectedId)?.subject ?? null;
          useComposerStore.getState().openComposer({ mode: "forward", to: [], subject: `Fwd: ${lastMessage.subject ?? threadSubject ?? ""}`, quotedHtml: buildForwardQuote(lastMessage), threadId: lastMessage.thread_id, inReplyToMessageId: lastMessage.id, forwardSourceMessageId: lastMessage.id, accountId: activeAccountId });
        }
      }
      break;
    case "action.archive": {
      const multiIds = useThreadStore.getState().selectedThreadIds;
      const undo = createUndoBatch();
      // In the Archive view the same key puts the thread(s) back in the Inbox.
      if (getActiveLabel() === "archive") {
        const ids = multiIds.size > 0 ? [...multiIds] : selectedId ? [selectedId] : [];
        for (const id of ids) {
          const accountId = useThreadStore.getState().threadMap.get(id)?.accountId ?? activeAccountId;
          if (accountId) await moveThreadToInbox(accountId, id, { undo });
        }
        commitUndoBatch(undo, undoMessage("move", undo.entries.length, t("sidebar.nav.inbox")));
        break;
      }
      if (multiIds.size > 0 && activeAccountId) {
        const ids = [...multiIds];
        for (const id of ids) {
          await archiveThread(activeAccountId, id, [], { undo });
        }
      } else if (selectedId && activeAccountId) {
        await archiveThread(activeAccountId, selectedId, [], { undo });
      }
      commitUndoBatch(undo, undoMessage("archive", undo.entries.length));
      break;
    }
    case "action.undo": {
      await undoLast();
      break;
    }
    case "action.delete": {
      const deleteLabelCtx = getActiveLabel();
      const isTrashView = deleteLabelCtx === "trash";
      const isDraftsView = deleteLabelCtx === "drafts";
      const multiDeleteIds = useThreadStore.getState().selectedThreadIds;
      const allThreads = useThreadStore.getState().threads;
      const undo = createUndoBatch();
      if (multiDeleteIds.size > 0) {
        const ids = [...multiDeleteIds];
        for (const id of ids) {
          const t = allThreads.find((th) => th.id === id);
          const resolvedId = activeAccountId ?? t?.accountId;
          if (!resolvedId) continue;
          if (isTrashView) {
            await permanentDeleteThread(resolvedId, id, []);
            await deleteThreadFromDb(resolvedId, id);
          } else if (isDraftsView) {
            useThreadStore.getState().removeThread(id);
            await deleteDraftThread(resolvedId, id);
          } else {
            await trashThread(resolvedId, id, [], { undo });
          }
        }
      } else if (selectedId) {
        const t = allThreads.find((th) => th.id === selectedId);
        const resolvedId = activeAccountId ?? t?.accountId;
        if (resolvedId) {
          if (isTrashView) {
            await permanentDeleteThread(resolvedId, selectedId, []);
            await deleteThreadFromDb(resolvedId, selectedId);
          } else if (isDraftsView) {
            useThreadStore.getState().removeThread(selectedId);
            await deleteDraftThread(resolvedId, selectedId);
          } else {
            await trashThread(resolvedId, selectedId, [], { undo });
          }
        }
      }
      commitUndoBatch(undo, undoMessage("trash", undo.entries.length));
      break;
    }
    case "action.deleteMessage": {
      // In scheduled view, d cancels the selected scheduled email
      if (getActiveLabel() === "scheduled") {
        window.dispatchEvent(new Event("melo-scheduled-cancel-selected"));
        break;
      }
      if (!selectedId || !activeAccountId) break;
      const deleteMsgLabelCtx = getActiveLabel();
      const isTrashViewMsg = deleteMsgLabelCtx === "trash";
      const isDraftsViewMsg = deleteMsgLabelCtx === "drafts";

      if (isDraftsViewMsg) {
        useThreadStore.getState().removeThread(selectedId);
        await deleteDraftThread(activeAccountId, selectedId);
        break;
      }

      // Determine which message to delete: selected one or fallback to last
      let messageId = useThreadStore.getState().selectedMessageId;
      if (!messageId) {
        const msgs = await getMessagesForThread(activeAccountId, selectedId);
        const last = msgs[msgs.length - 1];
        if (!last) break;
        messageId = last.id;
      }

      await deleteSingleMessage(activeAccountId, selectedId, messageId, isTrashViewMsg);
      break;
    }
    case "action.star": {
      if (selectedId && activeAccountId) {
        const thread = threads.find((t) => t.id === selectedId);
        if (thread) {
          await starThread(activeAccountId, selectedId, [], !thread.isStarred);
        }
      }
      break;
    }
    case "action.markRead":
    case "action.markUnread": {
      const read = actionId === "action.markRead";
      const multiMarkIds = useThreadStore.getState().selectedThreadIds;
      const undo = createUndoBatch();
      if (multiMarkIds.size > 0 && activeAccountId) {
        const ids = [...multiMarkIds];
        for (const id of ids) {
          await markThreadRead(activeAccountId, id, [], read, { undo });
        }
        useThreadStore.getState().clearMultiSelect();
      } else if (selectedId && activeAccountId) {
        await markThreadRead(activeAccountId, selectedId, [], read, { undo });
      }
      commitUndoBatch(undo, undoMessage(read ? "read" : "unread", undo.entries.length));
      break;
    }
    case "action.spam": {
      const isSpamView = getActiveLabel() === "spam";
      const multiSpamIds = useThreadStore.getState().selectedThreadIds;
      const undo = createUndoBatch();
      if (multiSpamIds.size > 0 && activeAccountId) {
        const ids = [...multiSpamIds];
        for (const id of ids) {
          await spamThread(activeAccountId, id, [], !isSpamView, { undo });
        }
      } else if (selectedId && activeAccountId) {
        await spamThread(activeAccountId, selectedId, [], !isSpamView, { undo });
      }
      commitUndoBatch(undo, undoMessage(isSpamView ? "notSpam" : "spam", undo.entries.length));
      break;
    }
    case "action.pin": {
      if (selectedId && activeAccountId) {
        const thread = threads.find((t) => t.id === selectedId);
        if (thread) {
          const newPinned = !thread.isPinned;
          useThreadStore.getState().updateThread(selectedId, { isPinned: newPinned });
          try {
            if (newPinned) {
              await pinThreadDb(activeAccountId, selectedId);
            } else {
              await unpinThreadDb(activeAccountId, selectedId);
            }
          } catch (err) {
            console.error("Pin failed:", err);
            useThreadStore.getState().updateThread(selectedId, { isPinned: !newPinned });
          }
        }
      }
      break;
    }
    case "action.selectAll": {
      useThreadStore.getState().selectAll();
      break;
    }
    case "action.selectFromHere": {
      useThreadStore.getState().selectAllFromHere();
      break;
    }
    case "action.unsubscribe": {
      if (selectedId && activeAccountId) {
        try {
          // Same path as the action-bar button: one-click POST / mailto /
          // browser, and the opt-out link in the body when there is no header.
          // It used to open the header URL raw (mailto: included), skipping
          // RFC 8058 and leaving no record in unsubscribe_actions.
          const msgs = await getMessagesForThread(activeAccountId, selectedId);
          const ownEmail = useAccountStore.getState().accounts.find((a) => a.id === activeAccountId)?.email;
          const isSpam = !!useThreadStore
            .getState()
            .threads.find((th) => th.id === selectedId)
            ?.labelIds.includes("SPAM");
          const target = findThreadUnsubscribeTarget(msgs, { ownEmail, isSpam });
          if (target) {
            const { message, bodyLink } = target;
            const { executeUnsubscribe } = await import("@/services/unsubscribe/unsubscribeManager");
            const result = await executeUnsubscribe(
              activeAccountId,
              selectedId,
              message.from_address ?? "unknown",
              message.from_name,
              message.list_unsubscribe,
              message.list_unsubscribe_post,
              { bodyLink },
            );
            const { kind, message: text } = describeUnsubscribeResult(
              result,
              message.from_name ?? message.from_address ?? "",
            );
            useToastStore.getState().showToast(kind, text);
            if (result.success) await archiveThread(activeAccountId, selectedId, []);
          }
        } catch (err) {
          console.error("Unsubscribe failed:", err);
        }
      }
      break;
    }
    case "action.mute": {
      const multiMuteIds = useThreadStore.getState().selectedThreadIds;
      if (multiMuteIds.size > 0 && activeAccountId) {
        const ids = [...multiMuteIds];
        for (const id of ids) {
          const t = threads.find((thread) => thread.id === id);
          if (t?.isMuted) {
            await unmuteThreadDb(activeAccountId, id);
            useThreadStore.getState().updateThread(id, { isMuted: false });
          } else {
            await muteThreadDb(activeAccountId, id);
            useThreadStore.getState().updateThread(id, { isMuted: true, urgencyScore: 0.05 });
            if (t?.fromAddress) {
              logInteraction(activeAccountId, t.fromAddress, "MUTE_URGENCY", id).catch(() => {});
            }
          }
        }
      } else if (selectedId && activeAccountId) {
        const thread = threads.find((t) => t.id === selectedId);
        if (thread) {
          if (thread.isMuted) {
            await unmuteThreadDb(activeAccountId, selectedId);
            useThreadStore.getState().updateThread(selectedId, { isMuted: false });
          } else {
            await muteThreadDb(activeAccountId, selectedId);
            useThreadStore.getState().updateThread(selectedId, { isMuted: true, urgencyScore: 0.05 });
            if (thread.fromAddress) {
              logInteraction(activeAccountId, thread.fromAddress, "MUTE_URGENCY", selectedId).catch(() => {});
            }
          }
        }
      }
      break;
    }
    case "action.snooze": {
      // The dialog lives in ContextMenuPortal (same one the context menu opens).
      const multiSnoozeIds = useThreadStore.getState().selectedThreadIds;
      const snoozeThreadIds = multiSnoozeIds.size > 0 ? [...multiSnoozeIds] : selectedId ? [selectedId] : [];
      if (snoozeThreadIds.length > 0 && activeAccountId) {
        window.dispatchEvent(
          new CustomEvent("melo-snooze", { detail: { threadIds: snoozeThreadIds, accountId: activeAccountId } }),
        );
      }
      break;
    }
    case "action.createTaskFromEmail": {
      if (selectedId) {
        window.dispatchEvent(new CustomEvent("melo-extract-task", { detail: { threadId: selectedId } }));
      }
      break;
    }
    case "action.moveToFolder": {
      const multiMoveIds = useThreadStore.getState().selectedThreadIds;
      const moveThreadIds = multiMoveIds.size > 0 ? [...multiMoveIds] : selectedId ? [selectedId] : [];
      if (moveThreadIds.length > 0) {
        window.dispatchEvent(new CustomEvent("melo-move-to-folder", { detail: { threadIds: moveThreadIds } }));
      }
      break;
    }
    case "action.scheduled.edit":
      window.dispatchEvent(new Event("melo-scheduled-edit-selected"));
      break;
    case "action.scheduled.reschedule":
      window.dispatchEvent(new Event("melo-scheduled-reschedule-selected"));
      break;
    case "action.scheduled.cancel":
      window.dispatchEvent(new Event("melo-scheduled-cancel-selected"));
      break;
    case "app.commandPalette":
      window.dispatchEvent(new Event("melo-toggle-command-palette"));
      break;
    case "app.toggleSidebar":
      useUIStore.getState().toggleSidebar();
      break;
    case "app.askInbox":
      window.dispatchEvent(new Event("melo-toggle-ask-inbox"));
      break;
    case "app.help":
      window.dispatchEvent(new Event("melo-toggle-shortcuts-help"));
      break;
    case "app.syncFolder": {
      if (activeAccountId) {
        const currentLabel = getActiveLabel();
        useUIStore.getState().setSyncingFolder(currentLabel);
        triggerSync([activeAccountId]);
      }
      break;
    }
  }
}
