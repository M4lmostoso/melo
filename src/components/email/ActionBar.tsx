import { useState, useEffect, useMemo } from "react";
import type { Thread } from "@/stores/threadStore";
import { useThreadStore } from "@/stores/threadStore";
import { useAccountStore } from "@/stores/accountStore";
import { useActiveLabel } from "@/hooks/useRouteNavigation";
import { archiveThread, moveThreadToInbox, trashThread, permanentDeleteThread, markThreadRead, starThread, spamThread, deleteDraftThread, deleteSingleMessage } from "@/services/emailActions";
import { deleteThread as deleteThreadFromDb, pinThread as pinThreadDb, unpinThread as unpinThreadDb, muteThread as muteThreadDb, unmuteThread as unmuteThreadDb } from "@/services/db/threads";
import { logInteraction } from "@/services/ai/reputationEngine";
import { createUndoBatch, commitUndoBatch, undoMessage } from "@/services/undo/undoActions";
import { snoozeThread, unsnoozeThread, isSnoozedThread, type SnoozeOptions } from "@/services/snooze/snoozeManager";
import { SnoozeDialog } from "./SnoozeDialog";
import { FollowUpDialog } from "./FollowUpDialog";
import { Archive, Inbox, Trash2, Trash, MailOpen, Mail, Star, Clock, AlarmClockOff, Ban, Pin, MailMinus, BellRing, VolumeX, Reply, ReplyAll, Forward, FolderInput, Printer, Download, ExternalLink, PanelRightClose, PanelRightOpen, ListTodo } from "lucide-react";
import type { DbMessage } from "@/services/db/messages";
import { insertFollowUpReminder, getFollowUpForThread, cancelFollowUpForThread } from "@/services/db/followUpReminders";
import { Button } from "@/components/ui/Button";
import { t } from "@/i18n";
import { useShortcutHints } from "@/hooks/useShortcutHint";
import { withShortcut } from "@/services/shortcuts/shortcutAvailability";
import { useToastStore } from "@/stores/toastStore";
import {
  describeUnsubscribeResult,
  findThreadUnsubscribeTarget,
} from "@/services/unsubscribe/unsubscribeLinks";

interface ActionBarProps {
  thread: Thread;
  messages?: DbMessage[];
  noReply?: boolean;
  defaultReplyMode?: "reply" | "replyAll";
  contactSidebarVisible?: boolean;
  taskSidebarVisible?: boolean;
  onReply?: () => void;
  onReplyAll?: () => void;
  onForward?: () => void;
  onPrint?: () => void;
  onExport?: () => void;
  onPopOut?: () => void;
  onToggleContactSidebar?: () => void;
  onToggleTaskSidebar?: () => void;
}

/** A mouse wheel only scrolls vertically: turn it sideways on an overflowing row. */
function handleScrollerWheel(e: React.WheelEvent<HTMLDivElement>) {
  const el = e.currentTarget;
  if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
  el.scrollLeft += e.deltaY;
}

function Separator() {
  return <div className="w-px h-5 bg-border-secondary mx-1 shrink-0" />;
}

/*
 * Cards style: the main actions show a short text label when the bar is wide
 * enough (container query on the bar), and fall back to icon-only otherwise.
 * Two tiers so the most used actions get their label first. Thresholds are
 * sized for the Italian labels (the longest) plus the unsubscribe button,
 * down to the 82% font scale (icons and borders do not scale with rem):
 * labels appearing widen the bar, and a threshold that is too low pushes the
 * right-hand utility group out of view (the actions after Forward then scroll
 * sideways, with no scrollbar). Classic never
 * shows the labels (`hidden` without the `cards:` reveal).
 */
const LABEL_TIER_1 = "hidden cards:@[70rem]:inline ml-1.5 mr-1 text-xs";
const LABEL_TIER_2 = "hidden cards:@[86rem]:inline ml-1.5 mr-1 text-xs";

function ActionLabel({ tier, children }: { tier: 1 | 2; children: string }) {
  // aria-hidden: the button keeps its full tooltip ("Delete thread (#)") as
  // accessible name instead of the short visible label.
  return <span aria-hidden="true" className={tier === 1 ? LABEL_TIER_1 : LABEL_TIER_2}>{children}</span>;
}

export function ActionBar({ thread, messages, noReply, defaultReplyMode = "reply", contactSidebarVisible, taskSidebarVisible, onReply, onReplyAll, onForward, onPrint, onExport, onPopOut, onToggleContactSidebar, onToggleTaskSidebar }: ActionBarProps) {
  const hint = useShortcutHints();
  const updateThread = useThreadStore((s) => s.updateThread);
  const removeThread = useThreadStore((s) => s.removeThread);
  const selectedMessageId = useThreadStore((s) => s.selectedMessageId);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  // In unified/global view activeAccountId is null — fall back to the thread's own account.
  const accountId = activeAccountId ?? thread.accountId;
  const activeLabel = useActiveLabel();
  const [showSnooze, setShowSnooze] = useState(false);
  const [showFollowUp, setShowFollowUp] = useState(false);
  const [hasFollowUp, setHasFollowUp] = useState(false);
  const isSpamView = activeLabel === "spam";
  const hasLastMessage = !!messages?.length;

  // Check if thread has an active follow-up reminder
  useEffect(() => {
    if (!accountId) return;
    getFollowUpForThread(accountId, thread.id)
      .then((r) => setHasFollowUp(r !== null))
      .catch(() => setHasFollowUp(false));
  }, [accountId, thread.id]);

  const handleToggleRead = async () => {
    if (!accountId) return;
    const undo = createUndoBatch();
    const read = !thread.isRead;
    await markThreadRead(accountId, thread.id, messages?.map(m => m.id) || [], read, { undo });
    commitUndoBatch(undo, undoMessage(read ? "read" : "unread", 1));
  };

  const handleToggleStar = async () => {
    if (!accountId) return;
    await starThread(accountId, thread.id, messages?.map(m => m.id) || [], !thread.isStarred);
  };

  const handleArchive = async () => {
    if (!accountId) return;
    const undo = createUndoBatch();
    await archiveThread(accountId, thread.id, messages?.map(m => m.id) || [], { undo });
    commitUndoBatch(undo, undoMessage("archive", 1));
  };

  // In the Archive view "Archive" would be a no-op: the button puts the thread back in the Inbox.
  const isArchiveView = activeLabel === "archive";
  const handleMoveToInbox = async () => {
    if (!accountId) return;
    const undo = createUndoBatch();
    await moveThreadToInbox(accountId, thread.id, { undo });
    commitUndoBatch(undo, undoMessage("move", 1, t("sidebar.nav.inbox")));
  };

  const handleDelete = async () => {
    if (!accountId) return;
    const isTrashView = activeLabel === "trash";
    const isDraftsView = activeLabel === "drafts";
    const msgIds = messages?.map((m) => m.id) || [];
    if (isTrashView) {
      await permanentDeleteThread(accountId, thread.id, msgIds);
      await deleteThreadFromDb(accountId, thread.id);
    } else if (isDraftsView) {
      removeThread(thread.id);
      await deleteDraftThread(accountId, thread.id);
    } else {
      const undo = createUndoBatch();
      await trashThread(accountId, thread.id, msgIds, { undo });
      commitUndoBatch(undo, undoMessage("trash", 1));
    }
  };

  const handleDeleteMessage = async () => {
    if (!accountId || !messages || messages.length === 0) return;
    const isTrashView = activeLabel === "trash";
    const msgId = selectedMessageId ?? messages[messages.length - 1]!.id;
    await deleteSingleMessage(accountId, thread.id, msgId, isTrashView);
  };

  const handleSnooze = async (until: number, options: SnoozeOptions) => {
    if (!accountId) return;
    setShowSnooze(false);
    try {
      await snoozeThread(accountId, thread.id, until, options);
      removeThread(thread.id);
    } catch (err) {
      console.error("Failed to snooze:", err);
    }
  };

  const isSnoozed = isSnoozedThread(thread);
  const handleUnsnooze = async () => {
    if (!accountId) return;
    try {
      await unsnoozeThread(accountId, thread.id);
      // In the Snoozed folder the thread no longer belongs to the list.
      if (activeLabel === "snoozed") {
        removeThread(thread.id);
      } else {
        updateThread(thread.id, {
          labelIds: [...thread.labelIds.filter((l) => l !== "SNOOZED" && l !== "INBOX"), "INBOX"],
        });
      }
      window.dispatchEvent(new Event("melo-sync-done"));
    } catch (err) {
      console.error("Failed to unsnooze:", err);
    }
  };

  const handleSpam = async () => {
    if (!accountId) return;
    const undo = createUndoBatch();
    await spamThread(accountId, thread.id, messages?.map(m => m.id) || [], !isSpamView, { undo });
    commitUndoBatch(undo, undoMessage(isSpamView ? "notSpam" : "spam", 1));
  };

  // What the thread can be unsubscribed through: a List-Unsubscribe header,
  // else a clear opt-out link in a (non-own) message body.
  const ownEmail = useAccountStore((s) => s.accounts.find((a) => a.id === accountId)?.email);
  const unsubscribeTarget = useMemo(
    () =>
      messages
        ? findThreadUnsubscribeTarget(messages, {
            ownEmail,
            isSpam: isSpamView || thread.labelIds.includes("SPAM"),
          })
        : null,
    [messages, ownEmail, isSpamView, thread.labelIds],
  );
  const hasUnsubscribe = !!unsubscribeTarget;
  const [unsubscribeStatus, setUnsubscribeStatus] = useState<"idle" | "loading" | "done">("idle");

  const handleUnsubscribe = async () => {
    if (!unsubscribeTarget || !accountId) return;
    const { message, bodyLink } = unsubscribeTarget;
    setUnsubscribeStatus("loading");
    try {
      const { executeUnsubscribe } = await import("@/services/unsubscribe/unsubscribeManager");
      const result = await executeUnsubscribe(
        accountId,
        thread.id,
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
      if (result.success) {
        setUnsubscribeStatus("done");
        await archiveThread(accountId, thread.id, []);
      } else {
        setUnsubscribeStatus("idle");
      }
    } catch (err) {
      console.error("Failed to unsubscribe:", err);
      setUnsubscribeStatus("idle");
    }
  };

  const handleTogglePin = async () => {
    if (!accountId) return;
    const newPinned = !thread.isPinned;
    updateThread(thread.id, { isPinned: newPinned });
    try {
      if (newPinned) {
        await pinThreadDb(accountId, thread.id);
      } else {
        await unpinThreadDb(accountId, thread.id);
      }
    } catch (err) {
      console.error("Failed to toggle pin:", err);
      updateThread(thread.id, { isPinned: !newPinned });
    }
  };

  const handleToggleMute = async () => {
    if (!accountId) return;
    const newMuted = !thread.isMuted;
    if (newMuted) {
      updateThread(thread.id, { isMuted: true, urgencyScore: 0.05 });
      try {
        await muteThreadDb(accountId, thread.id);
        if (thread.fromAddress) {
          logInteraction(accountId, thread.fromAddress, "MUTE_URGENCY", thread.id).catch(() => {});
        }
      } catch (err) {
        console.error("Failed to mute:", err);
        await unmuteThreadDb(accountId, thread.id);
        updateThread(thread.id, { isMuted: false });
      }
    } else {
      updateThread(thread.id, { isMuted: false });
      try {
        await unmuteThreadDb(accountId, thread.id);
      } catch (err) {
        console.error("Failed to unmute:", err);
        updateThread(thread.id, { isMuted: true });
      }
    }
  };

  const handleFollowUp = async (remindAt: number) => {
    if (!accountId || !messages || messages.length === 0) return;
    setShowFollowUp(false);
    const lastMsg = messages[messages.length - 1]!;
    try {
      await insertFollowUpReminder(accountId, thread.id, lastMsg.id, remindAt);
      setHasFollowUp(true);
    } catch (err) {
      console.error("Failed to set follow-up reminder:", err);
    }
  };

  const handleCancelFollowUp = async () => {
    if (!accountId) return;
    try {
      await cancelFollowUpForThread(accountId, thread.id);
      setHasFollowUp(false);
    } catch (err) {
      console.error("Failed to cancel follow-up:", err);
    }
  };

  return (
    <>
      <div data-tauri-drag-region className="action-bar flex items-center gap-1 px-3 py-3 border-b border-border-secondary bg-bg-secondary cards:bg-bg-primary cards:gap-1.5 cards:@container cards:[&>button]:rounded-full cards:[&>button]:border cards:[&>button]:border-border-primary">
        {/* Reply / Forward group */}
        {hasLastMessage && (
          <>
            <Button
              variant="secondary"
              iconOnly
              icon={defaultReplyMode === "replyAll" ? <ReplyAll size={15} /> : <Reply size={15} />}
              onClick={() => (defaultReplyMode === "replyAll" ? onReplyAll : onReply)?.()}
              disabled={noReply}
              title={noReply ? t("actionBar.noReply") : withShortcut(defaultReplyMode === "replyAll" ? t("actionBar.replyAllSwitched") : t("actionBar.reply"), hint("action.reply"))}
              className="disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-text-secondary"
            >
              <ActionLabel tier={1}>{defaultReplyMode === "replyAll" ? t("actionBar.labels.replyAll") : t("actionBar.labels.reply")}</ActionLabel>
            </Button>
            <Button
              variant="secondary"
              iconOnly
              icon={defaultReplyMode === "replyAll" ? <Reply size={15} /> : <ReplyAll size={15} />}
              onClick={() => (defaultReplyMode === "replyAll" ? onReply : onReplyAll)?.()}
              disabled={noReply}
              title={noReply ? t("actionBar.noReply") : defaultReplyMode === "replyAll" ? t("actionBar.replySwitched") : withShortcut(t("actionBar.replyAll"), hint("action.replyAll"))}
              className="disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-text-secondary"
            >
              <ActionLabel tier={1}>{defaultReplyMode === "replyAll" ? t("actionBar.labels.reply") : t("actionBar.labels.replyAll")}</ActionLabel>
            </Button>
            <Button
              variant="secondary"
              iconOnly
              icon={<Forward size={15} />}
              onClick={() => onForward?.()}
              title={withShortcut(t("actionBar.forward"), hint("action.forward"))}
            >
              <ActionLabel tier={1}>{t("actionBar.labels.forward")}</ActionLabel>
            </Button>
            <Separator />
          </>
        )}

        {/* Everything after Forward scrolls sideways when the bar is too narrow
            (no scrollbar; a vertical wheel scrolls it too). It repeats the bar's
            cards-style button look, which targets direct children only. */}
        <div
          data-testid="action-bar-scroll"
          data-tauri-drag-region
          onWheel={handleScrollerWheel}
          className="flex flex-1 min-w-0 items-center gap-1 [&>*]:shrink-0 overflow-x-auto overflow-y-hidden scrollbar-hidden cards:gap-1.5 cards:[&>button]:rounded-full cards:[&>button]:border cards:[&>button]:border-border-primary"
        >
        {/* Core actions group */}
        {isArchiveView ? (
          <Button variant="secondary" iconOnly icon={<Inbox size={15} />} onClick={handleMoveToInbox} title={withShortcut(t("actionBar.moveToInbox"), hint("action.archive"))}>
            <ActionLabel tier={1}>{t("actionBar.labels.moveToInbox")}</ActionLabel>
          </Button>
        ) : (
          <Button variant="secondary" iconOnly icon={<Archive size={15} />} onClick={handleArchive} title={withShortcut(t("actionBar.archive"), hint("action.archive"))}>
            <ActionLabel tier={1}>{t("actionBar.labels.archive")}</ActionLabel>
          </Button>
        )}
        <Button variant="secondary" iconOnly icon={<Trash2 size={15} />} onClick={handleDelete} title={withShortcut(t("actionBar.deleteThread"), hint("action.delete"))}>
          <ActionLabel tier={2}>{t("actionBar.labels.delete")}</ActionLabel>
        </Button>
        {messages && messages.length > 0 && (
          <Button variant="secondary" iconOnly icon={<Trash size={15} />} onClick={handleDeleteMessage} title={withShortcut(t("actionBar.deleteMessage"), hint("action.deleteMessage"))} />
        )}
        <Button
          variant="secondary"
          iconOnly
          icon={thread.isRead ? <Mail size={15} /> : <MailOpen size={15} />}
          onClick={handleToggleRead}
          title={thread.isRead ? withShortcut(t("actionBar.markUnread"), hint("action.markUnread")) : withShortcut(t("actionBar.markRead"), hint("action.markRead"))}
        >
          <ActionLabel tier={2}>{thread.isRead ? t("actionBar.markUnread") : t("actionBar.markRead")}</ActionLabel>
        </Button>
        <Button
          variant="secondary"
          iconOnly
          icon={<Star size={15} className={thread.isStarred ? "fill-current" : ""} />}
          onClick={handleToggleStar}
          title={withShortcut(thread.isStarred ? t("actionBar.unstar") : t("actionBar.star"), hint("action.star"))}
          className={thread.isStarred ? "text-warning" : ""}
        />
        <Button variant="secondary" iconOnly icon={<Clock size={15} />} onClick={() => setShowSnooze(true)} title={withShortcut(t("actionBar.snooze"), hint("action.snooze"))}>
          <ActionLabel tier={2}>{t("actionBar.labels.snooze")}</ActionLabel>
        </Button>
        {isSnoozed && (
          <Button
            variant="secondary"
            iconOnly
            icon={<AlarmClockOff size={15} />}
            onClick={handleUnsnooze}
            title={t("actionBar.unsnooze")}
          />
        )}
        <Button
          variant="secondary"
          iconOnly
          icon={<Ban size={15} />}
          onClick={handleSpam}
          title={withShortcut(isSpamView ? t("actionBar.notSpam") : t("actionBar.reportSpam"), hint("action.spam"))}
        />
        <Button
          variant="secondary"
          iconOnly
          icon={<FolderInput size={15} />}
          onClick={() => {
            if (!activeAccountId) return;
            window.dispatchEvent(new CustomEvent("melo-move-to-folder", { detail: { threadIds: [thread.id] } }));
          }}
          title={withShortcut(t("actionBar.moveToFolder"), hint("action.moveToFolder"))}
        />
        <Button
          variant="secondary"
          iconOnly
          icon={<Pin size={15} className={thread.isPinned ? "fill-current" : ""} />}
          onClick={handleTogglePin}
          title={withShortcut(thread.isPinned ? t("actionBar.unpin") : t("actionBar.pin"), hint("action.pin"))}
          className={thread.isPinned ? "text-accent" : ""}
        />
        <Button
          variant="secondary"
          iconOnly
          icon={<VolumeX size={15} className={thread.isMuted ? "fill-current" : ""} />}
          onClick={handleToggleMute}
          title={withShortcut(thread.isMuted ? t("actionBar.unmute") : t("actionBar.mute"), hint("action.mute"))}
          className={thread.isMuted ? "text-warning" : ""}
        />
        {hasFollowUp ? (
          <Button
            variant="secondary"
            iconOnly
            icon={<BellRing size={15} className="fill-current" />}
            onClick={handleCancelFollowUp}
            title={t("actionBar.cancelFollowUp")}
            className="text-accent"
          />
        ) : (
          <Button
            variant="secondary"
            iconOnly
            icon={<BellRing size={15} />}
            onClick={() => setShowFollowUp(true)}
            title={t("actionBar.followUp")}
          />
        )}
        {hasUnsubscribe && (
          <Button
            variant="secondary"
            iconOnly
            icon={<MailMinus size={15} />}
            onClick={handleUnsubscribe}
            title={unsubscribeStatus === "loading" ? t("actionBar.unsubscribing") : unsubscribeStatus === "done" ? t("actionBar.unsubscribed") : withShortcut(unsubscribeTarget?.bodyLink ? t("actionBar.unsubscribeBodyLink") : t("actionBar.unsubscribe"), hint("action.unsubscribe"))}
            className={unsubscribeStatus === "done" ? "text-success" : ""}
          />
        )}

        {/* Spacer */}
        <div data-tauri-drag-region className="ml-auto" />

        {/* Utility group */}
        <Button variant="secondary" iconOnly icon={<Printer size={15} strokeWidth={1.5} />} onClick={onPrint} title={t("actionBar.print")} />
        <Button variant="secondary" iconOnly icon={<Download size={15} strokeWidth={1.5} />} onClick={onExport} title={t("actionBar.exportEml")} />
        <Button variant="secondary" iconOnly icon={<ExternalLink size={15} strokeWidth={1.5} />} onClick={onPopOut} title={t("actionBar.openInNewWindow")} />
        <Button
          variant="secondary"
          iconOnly
          icon={<ListTodo size={15} className={taskSidebarVisible ? "text-accent" : ""} />}
          onClick={onToggleTaskSidebar}
          title={taskSidebarVisible ? t("actionBar.hideTaskPanel") : t("actionBar.showTaskPanel")}
        />
        <Button
          variant="secondary"
          iconOnly
          icon={contactSidebarVisible ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
          onClick={onToggleContactSidebar}
          title={contactSidebarVisible ? t("actionBar.hideContactSidebar") : t("actionBar.showContactSidebar")}
        />
        </div>
      </div>

      <SnoozeDialog
        isOpen={showSnooze}
        onSnooze={handleSnooze}
        onClose={() => setShowSnooze(false)}
      />
      <FollowUpDialog
        isOpen={showFollowUp}
        onSetReminder={handleFollowUp}
        onClose={() => setShowFollowUp(false)}
      />
    </>
  );
}
