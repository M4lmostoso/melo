import { useState, useEffect, useCallback } from "react";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { useContextMenuStore } from "@/stores/contextMenuStore";
import { t } from "@/i18n";
import { useShortcutHints } from "@/hooks/useShortcutHint";
import { useThreadStore } from "@/stores/threadStore";
import { useAccountStore } from "@/stores/accountStore";
import { useToastStore } from "@/stores/toastStore";
import { getActiveLabel } from "@/router/navigate";
import { useComposerStore } from "@/stores/composerStore";
import { useLabelStore, type Label } from "@/stores/labelStore";
import { archiveThread, moveThreadToInbox, trashThread, permanentDeleteThread, markThreadRead, starThread, spamThread, addThreadLabel, removeThreadLabel, deleteDraftThread, deleteSingleMessage } from "@/services/emailActions";
import { createUndoBatch, commitUndoBatch, undoMessage } from "@/services/undo/undoActions";
import { recordRecentMoveTarget } from "@/services/recentMoveTargets";
import { updateScheduledEmailStatus, updateScheduledTime, type DbScheduledEmail } from "@/services/db/scheduledEmails";
import { DateTimePickerDialog } from "./DateTimePickerDialog";
import { getSchedulePresets } from "@/utils/schedulePresets";
import { deleteThread as deleteThreadFromDb, pinThread as pinThreadDb, unpinThread as unpinThreadDb, muteThread as muteThreadDb, unmuteThread as unmuteThreadDb } from "@/services/db/threads";
import { logInteraction } from "@/services/ai/reputationEngine";
import { getMessagesForThread } from "@/services/db/messages";
import { snoozeThread, unsnoozeThread, isSnoozedThread } from "@/services/snooze/snoozeManager";
import { getEnabledQuickStepsForAccount, type DbQuickStep } from "@/services/db/quickSteps";
import { executeQuickStep } from "@/services/quickSteps/executor";
import type { QuickStep, QuickStepAction } from "@/services/quickSteps/types";
import { SnoozeDialog } from "../email/SnoozeDialog";
import { BlockSenderDialog, type BlockSenderTarget } from "../email/BlockSenderDialog";
import { getLatestOtherSender, normalizeAddress } from "@/services/db/blockedSenders";
import {
  Reply,
  ReplyAll,
  Forward,
  Archive,
  Inbox,
  Trash2,
  Mail,
  MailOpen,
  Star,
  Clock,
  AlarmClockOff,
  UserX,
  Pin,
  Ban,
  Tag,
  FolderInput,
  ExternalLink,
  Pencil,
  Copy,
  Layers,
  VolumeX,
  Zap,
  Code,
  RefreshCw,
  Trash,
  Edit2,
  RotateCcw,
} from "lucide-react";
import { triggerSync } from "@/services/gmail/syncManager";
import { useUIStore } from "@/stores/uiStore";
import { setThreadCategory, ALL_CATEGORIES } from "@/services/db/threadCategories";
import { buildReplyAllRecipients, splitAddressList } from "@/utils/emailUtils";
import { buildReplyQuote, buildForwardQuote, type QuotableMessage } from "@/utils/quoteBuilder";

export function ContextMenuPortal() {
  const menuType = useContextMenuStore((s) => s.menuType);
  const position = useContextMenuStore((s) => s.position);
  const data = useContextMenuStore((s) => s.data);
  const closeMenu = useContextMenuStore((s) => s.closeMenu);
  const [snoozeTarget, setSnoozeTarget] = useState<{ threadIds: string[]; accountId: string } | null>(null);
  const [blockTarget, setBlockTarget] = useState<BlockSenderTarget | null>(null);
  // The snooze shortcut (h) opens the same dialog as the context menu.
  useEffect(() => {
    const onSnooze = (e: Event) => setSnoozeTarget((e as CustomEvent<{ threadIds: string[]; accountId: string }>).detail);
    window.addEventListener("melo-snooze", onSnooze);
    return () => window.removeEventListener("melo-snooze", onSnooze);
  }, []);
  const blockDialog = blockTarget && (
    <BlockSenderDialog target={blockTarget} onClose={() => setBlockTarget(null)} />
  );

  if (!menuType) {
    if (blockDialog) return blockDialog;
    if (snoozeTarget) {
      return (
        <SnoozeDialog
          onSnooze={async (until, options) => {
            for (const id of snoozeTarget.threadIds) {
              await snoozeThread(snoozeTarget.accountId, id, until, options);
              useThreadStore.getState().removeThread(id);
            }
            setSnoozeTarget(null);
          }}
          onClose={() => setSnoozeTarget(null)}
        />
      );
    }
    return null;
  }

  return (
    <>
      {menuType === "sidebarLabel" && (
        <SidebarLabelMenu position={position} data={data} onClose={closeMenu} />
      )}
      {menuType === "sidebarNav" && (
        <SidebarNavMenu position={position} data={data} onClose={closeMenu} />
      )}
      {menuType === "thread" && (
        <ThreadMenu
          position={position}
          data={data}
          onClose={closeMenu}
          onSnooze={setSnoozeTarget}
          onBlockSender={setBlockTarget}
        />
      )}
      {menuType === "message" && (
        <MessageMenu position={position} data={data} onClose={closeMenu} onBlockSender={setBlockTarget} />
      )}
      {menuType === "scheduledEmail" && (
        <ScheduledEmailMenu position={position} data={data} onClose={closeMenu} />
      )}
      {snoozeTarget && (
        <SnoozeDialog
          onSnooze={async (until, options) => {
            for (const id of snoozeTarget.threadIds) {
              await snoozeThread(snoozeTarget.accountId, id, until, options);
              useThreadStore.getState().removeThread(id);
            }
            setSnoozeTarget(null);
          }}
          onClose={() => setSnoozeTarget(null)}
        />
      )}
      {blockDialog}
    </>
  );
}

function SidebarLabelMenu({
  position,
  data,
  onClose,
}: {
  position: { x: number; y: number };
  data: Record<string, unknown>;
  onClose: () => void;
}) {
  const onEdit = data["onEdit"] as (() => void) | undefined;
  const onDelete = data["onDelete"] as (() => void) | undefined;
  const activeAccountId = useAccountStore((s) => s.activeAccountId);

  const handleSync = () => {
    if (!activeAccountId) return;
    const labelId = data["labelId"] as string | undefined;
    useUIStore.getState().setSyncingFolder(labelId ?? "label");
    triggerSync([activeAccountId]);
  };

  const items: ContextMenuItem[] = [
    {
      id: "sync-folder",
      label: "Sync this folder",
      icon: RefreshCw,
      action: handleSync,
    },
    { id: "sep-sync", label: "", separator: true },
    {
      id: "edit-label",
      label: "Edit label",
      icon: Pencil,
      action: () => onEdit?.(),
    },
    {
      id: "delete-label",
      label: t("contextMenu.deleteLabel"),
      icon: Trash2,
      danger: true,
      action: () => onDelete?.(),
    },
  ];

  return <ContextMenu items={items} position={position} onClose={onClose} />;
}

function SidebarNavMenu({
  position,
  data,
  onClose,
}: {
  position: { x: number; y: number };
  data: Record<string, unknown>;
  onClose: () => void;
}) {
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const navId = data["navId"] as string;

  const handleSync = () => {
    if (!activeAccountId) return;
    useUIStore.getState().setSyncingFolder(navId);
    triggerSync([activeAccountId]);
  };

  const items: ContextMenuItem[] = [
    {
      id: "sync-folder",
      label: "Sync this folder",
      icon: RefreshCw,
      action: handleSync,
    },
  ];

  return <ContextMenu items={items} position={position} onClose={onClose} />;
}

function ThreadMenu({
  position,
  data,
  onClose,
  onSnooze,
  onBlockSender,
}: {
  position: { x: number; y: number };
  data: Record<string, unknown>;
  onClose: () => void;
  onSnooze: (target: { threadIds: string[]; accountId: string }) => void;
  onBlockSender: (target: BlockSenderTarget) => void;
}) {
  const hint = useShortcutHints();
  const threadId = data["threadId"] as string;
  const storeThreads = useThreadStore((s) => s.threads);
  const searchResults = useThreadStore((s) => s.searchResults);
  // When a search is active the list renders `searchResults`, which can include
  // threads that aren't in the label feed (`storeThreads`). Right-clicks target
  // whatever is visible, so resolve the menu against the visible set — otherwise
  // the menu can't find the thread and closes/renders empty (does nothing).
  const threads = searchResults ?? storeThreads;
  const selectedThreadIds = useThreadStore((s) => s.selectedThreadIds);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const activeLabel = getActiveLabel();
  const storeLabels = useLabelStore((s) => s.labels);
  const allAccountLabels = useLabelStore((s) => s.allAccountLabels);
  const openComposer = useComposerStore((s) => s.openComposer);
  const [quickSteps, setQuickSteps] = useState<DbQuickStep[]>([]);

  useEffect(() => {
    if (!activeAccountId) return;
    getEnabledQuickStepsForAccount(activeAccountId).then(setQuickSteps).catch(() => {
      // quick_steps table may not exist yet before migration
    });
  }, [activeAccountId]);

  useEffect(() => {
    if (!threads.some((t) => t.id === threadId)) onClose();
  }, [threads, threadId, onClose]);

  // Determine target threads: if right-clicked thread is in multi-select, use all selected; otherwise just this one
  const isInMultiSelect = selectedThreadIds.has(threadId);
  const targetIds = isInMultiSelect && selectedThreadIds.size > 1
    ? [...selectedThreadIds]
    : [threadId];
  const isMulti = targetIds.length > 1;

  const thread = threads.find((t) => t.id === threadId);
  // In unified/all-accounts view activeAccountId is null — fall back to the thread's own account.
  const resolvedAccountId = activeAccountId ?? thread?.accountId ?? null;
  if (!thread || !resolvedAccountId) {
    return <ContextMenu items={[]} position={position} onClose={onClose} />;
  }

  // Labels from the thread's own account (never the active account's labels)
  const labels = (allAccountLabels[thread.accountId] ?? storeLabels)
    .filter((l) => !l.name.startsWith("CATEGORY_"));

  const isTrashView = activeLabel === "trash";
  const isDraftsView = activeLabel === "drafts";
  const isSpamView = activeLabel === "spam";

  // For single thread: show current state. For multi: be generic
  const isRead = isMulti ? true : thread.isRead;
  const isStarred = isMulti ? false : thread.isStarred;
  const isPinned = isMulti ? false : thread.isPinned;
  const isMuted = isMulti ? false : thread.isMuted;

  const handleReply = async () => {
    const messages = await getMessagesForThread(resolvedAccountId, thread.id);
    const lastMessage = messages[messages.length - 1];
    if (!lastMessage) return;
    const replyTo = lastMessage.reply_to ?? lastMessage.from_address;
    openComposer({
      mode: "reply",
      to: replyTo ? [replyTo] : [],
      subject: `Re: ${lastMessage.subject ?? ""}`,
      quotedHtml: buildReplyQuote(lastMessage),
      threadId: lastMessage.thread_id,
      inReplyToMessageId: lastMessage.message_id_header ?? null,
    });
  };

  const handleReplyAll = async () => {
    const messages = await getMessagesForThread(resolvedAccountId, thread.id);
    const lastMessage = messages[messages.length - 1];
    if (!lastMessage) return;
    const replyTo = lastMessage.reply_to ?? lastMessage.from_address;
    const myEmails = useAccountStore.getState().accounts.map(a => a.email);
    const { to, cc } = buildReplyAllRecipients({ replyTo, toHeader: lastMessage.to_addresses, ccHeader: lastMessage.cc_addresses, selfEmails: myEmails });

    openComposer({
      mode: "replyAll",
      to,
      cc,
      subject: `Re: ${lastMessage.subject ?? ""}`,
      quotedHtml: buildReplyQuote(lastMessage),
      threadId: lastMessage.thread_id,
      inReplyToMessageId: lastMessage.message_id_header ?? null,
    });
  };

  const handleForward = async () => {
    const messages = await getMessagesForThread(resolvedAccountId, thread.id);
    const lastMessage = messages[messages.length - 1];
    if (!lastMessage) return;
    openComposer({
      mode: "forward",
      to: [],
      subject: `Fwd: ${lastMessage.subject ?? thread.subject ?? ""}`,
      quotedHtml: buildForwardQuote(lastMessage),
      threadId: lastMessage.thread_id,
      inReplyToMessageId: lastMessage.message_id_header ?? null,
      forwardSourceMessageId: lastMessage.id,
    });
  };

  const handleArchive = async () => {
    const undo = createUndoBatch();
    for (const id of targetIds) {
      await archiveThread(resolvedAccountId, id, [], { undo });
    }
    commitUndoBatch(undo, undoMessage("archive", undo.entries.length));
  };

  const handleMoveToInbox = async () => {
    const undo = createUndoBatch();
    for (const id of targetIds) {
      await moveThreadToInbox(resolvedAccountId, id, { undo });
    }
    commitUndoBatch(undo, undoMessage("move", undo.entries.length, t("sidebar.nav.inbox")));
  };

  const handleDelete = async () => {
    const undo = createUndoBatch();
    for (const id of targetIds) {
      if (isTrashView) {
        await permanentDeleteThread(resolvedAccountId, id, []);
        await deleteThreadFromDb(resolvedAccountId, id);
      } else if (isDraftsView) {
        useThreadStore.getState().removeThread(id);
        await deleteDraftThread(resolvedAccountId, id);
      } else {
        await trashThread(resolvedAccountId, id, [], { undo });
      }
    }
    commitUndoBatch(undo, undoMessage("trash", undo.entries.length));
  };

  const handleToggleRead = async () => {
    const undo = createUndoBatch();
    let markedRead: boolean | null = null;
    for (const id of targetIds) {
      const t = threads.find((th) => th.id === id);
      if (!t) continue;
      markedRead ??= !t.isRead;
      await markThreadRead(resolvedAccountId, id, [], !t.isRead, { undo });
    }
    commitUndoBatch(undo, undoMessage(markedRead === false ? "unread" : "read", undo.entries.length));
  };

  const handleToggleStar = async () => {
    for (const id of targetIds) {
      const t = threads.find((th) => th.id === id);
      if (!t) continue;
      await starThread(resolvedAccountId, id, [], !t.isStarred);
    }
  };

  const handleTogglePin = async () => {
    for (const id of targetIds) {
      const t = threads.find((th) => th.id === id);
      if (!t) continue;
      const newPinned = !t.isPinned;
      useThreadStore.getState().updateThread(id, { isPinned: newPinned });
      if (newPinned) {
        await pinThreadDb(resolvedAccountId, id);
      } else {
        await unpinThreadDb(resolvedAccountId, id);
      }
    }
  };

  const handleSpam = async () => {
    const undo = createUndoBatch();
    for (const id of targetIds) {
      await spamThread(resolvedAccountId, id, [], !isSpamView, { undo });
    }
    commitUndoBatch(undo, undoMessage(isSpamView ? "notSpam" : "spam", undo.entries.length));
  };

  const handleSnooze = () => {
    onSnooze({ threadIds: [...targetIds], accountId: resolvedAccountId });
  };

  // Offered when every target is snoozed (e.g. a selection in the Snoozed folder).
  const targetThreads = targetIds
    .map((id) => threads.find((th) => th.id === id))
    .filter((th): th is NonNullable<typeof th> => !!th);
  const allSnoozed = targetThreads.length > 0 && targetThreads.every(isSnoozedThread);

  const handleUnsnooze = async () => {
    const st = useThreadStore.getState();
    for (const th of targetThreads) {
      await unsnoozeThread(th.accountId ?? resolvedAccountId, th.id);
      if (activeLabel === "snoozed") {
        st.removeThread(th.id);
      } else {
        st.updateThread(th.id, {
          labelIds: [...th.labelIds.filter((l) => l !== "SNOOZED" && l !== "INBOX"), "INBOX"],
        });
      }
    }
    window.dispatchEvent(new Event("melo-sync-done"));
  };

  // The sender to block is the latest one who is not the user (the thread row
  // shows the last message's sender, which may be the user's own reply).
  const handleBlockSender = async () => {
    const accountId = thread.accountId ?? resolvedAccountId;
    const address = await getLatestOtherSender(accountId, thread.id).catch(() => null);
    if (!address) {
      useToastStore.getState().showToast("info", t("blockedSenders.noSender"));
      return;
    }
    onBlockSender({ accountId, address });
  };

  const handleToggleMute = async () => {
    for (const id of targetIds) {
      const t = threads.find((th) => th.id === id);
      if (!t) continue;
      const newMuted = !t.isMuted;
      if (newMuted) {
        await muteThreadDb(resolvedAccountId, id);
        useThreadStore.getState().updateThread(id, { isMuted: true, urgencyScore: 0.05 });
        if (t.fromAddress) {
          logInteraction(resolvedAccountId, t.fromAddress, "MUTE_URGENCY", id).catch(() => {});
        }
      } else {
        await unmuteThreadDb(resolvedAccountId, id);
        useThreadStore.getState().updateThread(id, { isMuted: false });
      }
    }
  };

  const handlePopOut = async () => {
    try {
      const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      const windowLabel = `thread-${thread.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
      const url = `index.html?thread=${encodeURIComponent(thread.id)}&account=${encodeURIComponent(thread.accountId)}`;
      const existing = await WebviewWindow.getByLabel(windowLabel);
      if (existing) {
        await existing.setFocus();
        return;
      }
      const win = new WebviewWindow(windowLabel, {
        url,
        title: thread.subject ?? "Thread",
        width: 1040,
        height: 700,
        center: true,
        dragDropEnabled: false,
        // @ts-ignore - titleBarStyle is valid for macOS in Tauri 2
        titleBarStyle: "Overlay",
        // Melo draws its own title in the overlay bar — hide the native one or both show.
        hiddenTitle: true,
      });
      win.once("tauri://error", (e) => {
        console.error("Failed to create pop-out window:", e);
      });
    } catch (err) {
      console.error("Failed to open pop-out window:", err);
    }
  };

  const handleToggleLabel = async (labelId: string) => {
    const undo = createUndoBatch();
    let added: boolean | null = null;
    for (const id of targetIds) {
      const st = useThreadStore.getState();
      const t = (st.searchResults ?? st.threads).find((th) => th.id === id);
      if (!t) continue;
      const hasLabel = t.labelIds.includes(labelId);
      if (hasLabel) {
        added ??= false;
        await removeThreadLabel(resolvedAccountId, id, labelId, { undo });
        useThreadStore.getState().updateThread(id, {
          labelIds: t.labelIds.filter((l) => l !== labelId),
        });
      } else {
        added ??= true;
        await addThreadLabel(resolvedAccountId, id, labelId, { undo });
        void recordRecentMoveTarget(resolvedAccountId, labelId);
        useThreadStore.getState().updateThread(id, {
          labelIds: [...t.labelIds, labelId],
        });
      }
    }
    const labelName = labels.find((l: Label) => l.id === labelId)?.name ?? "";
    commitUndoBatch(undo, undoMessage(added === false ? "unlabel" : "label", undo.entries.length, labelName));
  };

  // Build label submenu items
  const labelItems: ContextMenuItem[] = labels.map((label: Label) => {
    // For single thread, show checkmark if label is applied
    const isApplied = !isMulti && thread.labelIds.includes(label.id);
    return {
      id: `label-${label.id}`,
      label: label.name,
      checked: isApplied,
      action: () => handleToggleLabel(label.id),
    };
  });

  const items: ContextMenuItem[] = [
    {
      id: "reply",
      label: t("contextMenu.reply"),
      icon: Reply,
      shortcut: hint("action.reply") ?? undefined,
      disabled: isMulti,
      action: handleReply,
    },
    {
      id: "reply-all",
      label: t("contextMenu.replyAll"),
      icon: ReplyAll,
      shortcut: hint("action.replyAll") ?? undefined,
      disabled: isMulti,
      action: handleReplyAll,
    },
    {
      id: "forward",
      label: t("contextMenu.forward"),
      icon: Forward,
      shortcut: hint("action.forward") ?? undefined,
      disabled: isMulti,
      action: handleForward,
    },
    { id: "sep-1", label: "", separator: true },
    activeLabel === "archive"
      ? {
          id: "moveToInbox",
          label: t("contextMenu.moveToInbox"),
          icon: Inbox,
          shortcut: hint("action.archive") ?? undefined,
          action: handleMoveToInbox,
        }
      : {
          id: "archive",
          label: t("contextMenu.archive"),
          icon: Archive,
          shortcut: hint("action.archive") ?? undefined,
          action: handleArchive,
        },
    {
      id: "delete",
      label: isTrashView ? t("contextMenu.deletePermanently") : t("contextMenu.deleteThread"),
      icon: Trash2,
      shortcut: hint("action.delete") ?? undefined,
      danger: isTrashView,
      action: handleDelete,
    },
    {
      id: "toggle-read",
      label: isRead ? t("contextMenu.markUnread") : t("contextMenu.markRead"),
      icon: isRead ? Mail : MailOpen,
      action: handleToggleRead,
    },
    {
      id: "toggle-star",
      label: isStarred ? t("contextMenu.unstar") : t("contextMenu.star"),
      icon: Star,
      shortcut: hint("action.star") ?? undefined,
      action: handleToggleStar,
    },
    { id: "sep-2", label: "", separator: true },
    {
      id: "snooze",
      label: t("contextMenu.snooze"),
      icon: Clock,
      shortcut: hint("action.snooze") ?? undefined,
      action: handleSnooze,
    },
    ...(allSnoozed
      ? [{ id: "unsnooze", label: t("contextMenu.unsnooze"), icon: AlarmClockOff, action: handleUnsnooze }]
      : []),
    {
      id: "toggle-pin",
      label: isPinned ? t("contextMenu.unpin") : t("contextMenu.pin"),
      icon: Pin,
      shortcut: hint("action.pin") ?? undefined,
      action: handleTogglePin,
    },
    {
      id: "toggle-mute",
      label: isMuted ? t("contextMenu.unmute") : t("contextMenu.mute"),
      icon: VolumeX,
      shortcut: hint("action.mute") ?? undefined,
      action: handleToggleMute,
    },
    ...(!isMulti
      ? [{ id: "block-sender", label: t("contextMenu.blockSender"), icon: UserX, action: handleBlockSender }]
      : []),
    ...(!isMulti && (thread.urgencyScore ?? 0) > 0 && !thread.isHeatExtinguished
      ? [{
          id: "mute-urgency",
          label: t("contextMenu.muteUrgency"),
          icon: Zap,
          action: async () => {
            if (!thread.fromAddress) return;
            const { muteUrgency } = await import("@/services/ai/heatExtinguisher");
            await muteUrgency(resolvedAccountId, threadId, thread.fromAddress);
          },
        }]
      : []),
    {
      id: "spam",
      label: isSpamView ? t("contextMenu.notSpam") : t("contextMenu.reportSpam"),
      icon: Ban,
      shortcut: hint("action.spam") ?? undefined,
      action: handleSpam,
    },
    { id: "sep-3", label: "", separator: true },
    ...(labelItems.length > 0
      ? [{
          id: "apply-label",
          label: t("contextMenu.applyLabel"),
          icon: Tag,
          searchable: true,
          children: labelItems,
        }]
      : []),
    {
      id: "move-to-folder",
      label: t("contextMenu.moveToFolder"),
      icon: FolderInput,
      shortcut: hint("action.moveToFolder") ?? undefined,
      action: () => {
        window.dispatchEvent(new CustomEvent("melo-move-to-folder", { detail: { threadIds: [...targetIds] } }));
      },
    },
    {
      id: "move-to-category",
      label: t("contextMenu.moveToCategory"),
      icon: Layers,
      children: ALL_CATEGORIES.map((cat) => ({
        id: `cat-${cat}`,
        label: cat,
        action: async () => {
          for (const id of targetIds) {
            await setThreadCategory(resolvedAccountId, id, cat, true);
          }
          window.dispatchEvent(new Event("melo-sync-done"));
        },
      })),
    },
    ...(quickSteps.length > 0
      ? [
          { id: "sep-4", label: "", separator: true },
          {
            id: "quick-steps",
            label: t("contextMenu.quickSteps"),
            icon: Zap,
            children: quickSteps.map((qs) => {
              let parsedActions: QuickStepAction[] = [];
              try {
                parsedActions = JSON.parse(qs.actions_json) as QuickStepAction[];
              } catch { /* ignore */ }
              return {
                id: `qs-${qs.id}`,
                label: qs.name,
                action: async () => {
                  const step: QuickStep = {
                    id: qs.id,
                    accountId: qs.account_id,
                    name: qs.name,
                    description: qs.description,
                    shortcut: qs.shortcut,
                    actions: parsedActions,
                    icon: qs.icon,
                    isEnabled: qs.is_enabled === 1,
                    continueOnError: qs.continue_on_error === 1,
                    sortOrder: qs.sort_order,
                    createdAt: qs.created_at,
                  };
                  await executeQuickStep(step, [...targetIds], resolvedAccountId);
                },
              };
            }),
          } as ContextMenuItem,
        ]
      : []),
    {
      id: "pop-out",
      label: t("contextMenu.openInNewWindow"),
      icon: ExternalLink,
      disabled: isMulti,
      action: handlePopOut,
    },
  ];

  return <ContextMenu items={items} position={position} onClose={onClose} />;
}

function MessageMenu({
  position,
  data,
  onClose,
  onBlockSender,
}: {
  position: { x: number; y: number };
  data: Record<string, unknown>;
  onClose: () => void;
  onBlockSender: (target: BlockSenderTarget) => void;
}) {
  const hint = useShortcutHints();
  const openComposer = useComposerStore((s) => s.openComposer);

  const messageId = data["messageId"] as string;
  const threadId = data["threadId"] as string;
  const accountId = data["accountId"] as string | null;
  const fromAddress = data["fromAddress"] as string | null;
  const fromName = data["fromName"] as string | null;
  const replyTo = data["replyTo"] as string | null;
  const toAddresses = data["toAddresses"] as string | null;
  const ccAddresses = data["ccAddresses"] as string | null;
  const subject = data["subject"] as string | null;
  const date = data["date"] as string | number;
  const bodyHtml = data["bodyHtml"] as string | null;
  const bodyText = data["bodyText"] as string | null;

  const msg = { from_name: fromName, from_address: fromAddress, date, body_html: bodyHtml, body_text: bodyText, subject, to_addresses: toAddresses };
  const ownEmail = normalizeAddress(
    useAccountStore.getState().accounts.find((a) => a.id === accountId)?.email,
  );

  const handleReply = async () => {
    const replyAddr = replyTo ?? fromAddress;
    let msgs: QuotableMessage[] = [msg];
    let rfcMsgId: string | null = null;
    if (accountId) {
      try {
        const fetched = await getMessagesForThread(accountId, threadId);
        const idx = fetched.findIndex(m => m.id === messageId);
        msgs = idx >= 0 ? fetched.slice(0, idx + 1) : fetched;
        rfcMsgId = idx >= 0 ? (fetched[idx]?.message_id_header ?? null) : null;
      } catch { /* fall back to single message */ }
    }
    openComposer({
      mode: "reply",
      to: replyAddr ? [replyAddr] : [],
      subject: `Re: ${subject ?? ""}`,
      quotedHtml: buildReplyQuote(msgs[msgs.length - 1]),
      threadId,
      inReplyToMessageId: rfcMsgId,
    });
  };

  const handleReplyAll = async () => {
    const replyAddr = replyTo ?? fromAddress;
    const myEmails = useAccountStore.getState().accounts.map(a => a.email);
    const { to, cc } = buildReplyAllRecipients({ replyTo: replyAddr, toHeader: toAddresses, ccHeader: ccAddresses, selfEmails: myEmails });
    let msgs: QuotableMessage[] = [msg];
    let rfcMsgId: string | null = null;
    if (accountId) {
      try {
        const fetched = await getMessagesForThread(accountId, threadId);
        const idx = fetched.findIndex(m => m.id === messageId);
        msgs = idx >= 0 ? fetched.slice(0, idx + 1) : fetched;
        rfcMsgId = idx >= 0 ? (fetched[idx]?.message_id_header ?? null) : null;
      } catch { /* fall back to single message */ }
    }
    openComposer({
      mode: "replyAll",
      to,
      cc,
      subject: `Re: ${subject ?? ""}`,
      quotedHtml: buildReplyQuote(msgs[msgs.length - 1]),
      threadId,
      inReplyToMessageId: rfcMsgId,
    });
  };

  const handleForward = async () => {
    let msgs: QuotableMessage[] = [msg];
    let rfcMsgId: string | null = null;
    if (accountId) {
      try {
        const fetched = await getMessagesForThread(accountId, threadId);
        const idx = fetched.findIndex(m => m.id === messageId);
        msgs = idx >= 0 ? fetched.slice(0, idx + 1) : fetched;
        rfcMsgId = idx >= 0 ? (fetched[idx]?.message_id_header ?? null) : null;
      } catch { /* fall back to single message */ }
    }
    openComposer({
      mode: "forward",
      to: [],
      subject: `Fwd: ${subject ?? ""}`,
      quotedHtml: buildForwardQuote(msgs[msgs.length - 1]),
      threadId,
      inReplyToMessageId: rfcMsgId,
      forwardSourceMessageId: messageId,
    });
  };

  const handleCopy = async () => {
    const text = bodyText ?? "";
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback: no-op in non-secure contexts
    }
  };

  const activeLabel = getActiveLabel();
  const isTrashView = activeLabel === "trash";

  const handleDeleteMessage = async () => {
    if (!accountId) return;
    onClose();
    await deleteSingleMessage(accountId, threadId, messageId, isTrashView);
  };

  const items: ContextMenuItem[] = [
    {
      id: "reply",
      label: t("contextMenu.reply"),
      icon: Reply,
      shortcut: hint("action.reply") ?? undefined,
      action: handleReply,
    },
    {
      id: "reply-all",
      label: t("contextMenu.replyAll"),
      icon: ReplyAll,
      shortcut: hint("action.replyAll") ?? undefined,
      action: handleReplyAll,
    },
    {
      id: "forward",
      label: t("contextMenu.forward"),
      icon: Forward,
      shortcut: hint("action.forward") ?? undefined,
      action: handleForward,
    },
    { id: "sep-1", label: "", separator: true },
    {
      id: "copy-text",
      label: t("contextMenu.copyMessageText"),
      icon: Copy,
      action: handleCopy,
    },
    ...(accountId
      ? [
          { id: "sep-2", label: "", separator: true },
          {
            id: "view-source",
            label: t("contextMenu.viewSource"),
            icon: Code,
            action: () => {
              window.dispatchEvent(
                new CustomEvent("melo-view-raw-message", {
                  detail: { messageId, accountId },
                }),
              );
            },
          },
        ]
      : []),
    // Not on the user's own messages (account email; aliases are rare here and
    // the block would only ever match the user's own sends).
    ...(accountId && fromAddress && normalizeAddress(fromAddress) !== ownEmail
      ? [{
          id: "block-sender",
          label: t("contextMenu.blockSender"),
          icon: UserX,
          action: () => onBlockSender({ accountId, address: normalizeAddress(fromAddress) }),
        }]
      : []),
    { id: "sep-delete", label: "", separator: true },
    {
      id: "delete-message",
      label: isTrashView ? t("contextMenu.deletePermanently") : t("contextMenu.deleteMessage"),
      icon: Trash,
      shortcut: hint("action.deleteMessage") ?? undefined,
      danger: isTrashView,
      action: handleDeleteMessage,
    },
  ];

  return <ContextMenu items={items} position={position} onClose={onClose} />;
}

function ScheduledEmailMenu({
  position,
  data,
  onClose,
}: {
  position: { x: number; y: number };
  data: Record<string, unknown>;
  onClose: () => void;
}) {
  const hint = useShortcutHints();
  const email = data["email"] as DbScheduledEmail;
  const accounts = useAccountStore((s) => s.accounts);
  const openComposer = useComposerStore((s) => s.openComposer);
  const refreshScheduledCounts = useLabelStore((s) => s.refreshScheduledCounts);
  const setSelectedScheduledEmail = useUIStore((s) => s.setSelectedScheduledEmail);
  const selectedScheduledEmail = useUIStore((s) => s.selectedScheduledEmail);
  const [showReschedule, setShowReschedule] = useState(false);

  const handleEdit = useCallback(() => {
    const to = splitAddressList(email.to_addresses);
    const cc = splitAddressList(email.cc_addresses);
    const bcc = splitAddressList(email.bcc_addresses);
    openComposer({ mode: "new", to, cc, bcc, subject: email.subject ?? "", bodyHtml: email.body_html, threadId: email.thread_id, accountId: email.account_id });
    updateScheduledEmailStatus(email.id, "cancelled")
      .then(() => refreshScheduledCounts(accounts.map((a) => a.id)))
      .catch(console.error);
    window.dispatchEvent(new CustomEvent("melo-scheduled-removed", { detail: { id: email.id } }));
    if (selectedScheduledEmail?.id === email.id) setSelectedScheduledEmail(null);
    onClose();
  }, [email, openComposer, accounts, refreshScheduledCounts, selectedScheduledEmail, setSelectedScheduledEmail, onClose]);

  const handleCancel = useCallback(async () => {
    await updateScheduledEmailStatus(email.id, "cancelled");
    window.dispatchEvent(new CustomEvent("melo-scheduled-removed", { detail: { id: email.id } }));
    if (selectedScheduledEmail?.id === email.id) setSelectedScheduledEmail(null);
    refreshScheduledCounts(accounts.map((a) => a.id)).catch(console.error);
    onClose();
  }, [email, accounts, refreshScheduledCounts, selectedScheduledEmail, setSelectedScheduledEmail, onClose]);

  const handleReschedule = useCallback(async (newTimestamp: number) => {
    await updateScheduledTime(email.id, newTimestamp);
    window.dispatchEvent(new Event("melo-sync-done"));
    setShowReschedule(false);
    onClose();
  }, [email, onClose]);

  const items: ContextMenuItem[] = [
    { id: "edit", label: t("layout.scheduledPanel.edit"), icon: Edit2, shortcut: hint("action.scheduled.edit") ?? undefined, action: handleEdit },
    { id: "reschedule", label: t("layout.scheduledPanel.editSchedule"), icon: RotateCcw, shortcut: hint("action.scheduled.reschedule") ?? undefined, action: () => setShowReschedule(true) },
    { id: "sep", label: "", separator: true },
    { id: "cancel", label: t("layout.scheduledPanel.cancelSchedule"), icon: Trash2, shortcut: hint("action.scheduled.cancel") ?? undefined, danger: true, action: () => void handleCancel() },
  ];

  return (
    <>
      <ContextMenu items={items} position={position} onClose={onClose} />
      {showReschedule && (
        <DateTimePickerDialog
          isOpen={true}
          onClose={() => { setShowReschedule(false); onClose(); }}
          title={t("layout.scheduledPanel.rescheduleTitle")}
          presets={getSchedulePresets({ tomorrowMorning: "layout.scheduledPanel.tomorrowMorning", tomorrowAfternoon: "layout.scheduledPanel.tomorrowAfternoon", mondayMorning: "layout.scheduledPanel.mondayMorning" })}
          onSelect={handleReschedule}
          submitLabel={t("layout.scheduledPanel.rescheduleSubmit")}
          zIndex="z-[60]"
        />
      )}
    </>
  );
}
