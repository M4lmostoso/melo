import { useEffect, useState, useCallback, useRef } from "react";
import { Outlet } from "@tanstack/react-router";
import { Sidebar } from "./components/layout/Sidebar";
import { AddAccount } from "./components/accounts/AddAccount";
import { UndoSendToast } from "./components/composer/UndoSendToast";
import { CommandPalette } from "./components/search/CommandPalette";
import { ShortcutsHelp } from "./components/search/ShortcutsHelp";
import { AskInbox } from "./components/search/AskInbox";
import { useUIStore, isUiStyle, restoreSpellcheckSetting } from "./stores/uiStore";
import { useUiStyleClass } from "./hooks/useUiStyleClass";
import { useAccountStore } from "./stores/accountStore";
import { useKeyboardShortcuts } from "./hooks/useKeyboardShortcuts";
import {
  runMigrations,
  repairMojibakeData,
  repairHasAttachmentsFlags,
  repairSyntheticMessageIds,
  convertRawAuthResults,
} from "./services/db/migrations";
import { getAllAccounts } from "./services/db/accounts";
import { getSetting, deleteSetting } from "./services/db/settings";
import {
  enqueuePendingOperation,
  updateOperationStatus,
  claimUndoOperation,
  deleteOperation,
  incrementRetry,
  patchOperationParams,
} from "./services/db/pendingOperations";
import { classifyError } from "@/utils/networkErrors";
import { FONT_FAMILY_STACKS } from "@/constants/fonts";
import { setLocale, t } from "./i18n";
import {
  startBackgroundSync,
  stopBackgroundSync,
  syncAccount,
  triggerSync,
  onSyncStatus,
} from "./services/gmail/syncManager";
import { initializeClients } from "./services/gmail/tokenManager";
import {
  startIdleForAccounts,
  stopAllIdle,
} from "./services/imap/imapIdleManager";
import { repairSentAttachments, repairSentAttachmentsV3 } from "./services/imap/imapSync";
import {
  startSnoozeChecker,
  stopSnoozeChecker,
} from "./services/snooze/snoozeManager";
import {
  startScheduledSendChecker,
  stopScheduledSendChecker,
} from "./services/snooze/scheduledSendManager";
import {
  startFollowUpChecker,
  stopFollowUpChecker,
} from "./services/followup/followupManager";
import {
  startCommitmentChecker,
  stopCommitmentChecker,
} from "./services/commitments/commitmentChecker";
import {
  startBundleChecker,
  stopBundleChecker,
} from "./services/bundles/bundleManager";
import {
  startCalendarReminderChecker,
  stopCalendarReminderChecker,
} from "./services/calendar/calendarReminderManager";
import {
  startDbMaintenanceChecker,
  stopDbMaintenanceChecker,
} from "./services/db/maintenance";
import { initNotifications } from "./services/notifications/notificationManager";
import {
  initGlobalShortcut,
  unregisterComposeShortcut,
} from "./services/globalShortcut";
import { initDeepLinkHandler } from "./services/deepLinkHandler";
import { updateBadgeCount } from "./services/badgeManager";
import {
  startQueueProcessor,
  stopQueueProcessor,
  triggerQueueFlush,
} from "./services/queue/queueProcessor";
import {
  startPreCacheManager,
  stopPreCacheManager,
} from "./services/attachments/preCacheManager";
import {
  startUpdateChecker,
  stopUpdateChecker,
} from "./services/updateManager";
import { fetchSendAsAliases } from "./services/gmail/sendAs";
import { getGmailClient } from "./services/gmail/tokenManager";
import { invoke } from "@tauri-apps/api/core";
import { DndProvider } from "./components/dnd/DndProvider";
import { TitleBar } from "./components/layout/TitleBar";
import { useShortcutStore } from "./stores/shortcutStore";
import { useContactsStore } from "./stores/contactsStore";
import { useTaskStore } from "./stores/taskStore";
import { purgeOldDeletedTasks, purgeOldCompletedTasks } from "./services/tasks/taskManager";
import { pruneCalendarInvites } from "./services/calendarInviteManager";
import { ContextMenuPortal } from "./components/ui/ContextMenuPortal";
import { LocalFilePreview } from "./components/ui/LocalFilePreview";
import { MoveToFolderDialog } from "./components/email/MoveToFolderDialog";
import { OfflineBanner } from "./components/ui/OfflineBanner";
import { AiFailureBanner } from "./components/ui/AiFailureBanner";
import { AccountReauthBanner } from "./components/accounts/AccountReauthBanner";
import { MigrationErrorScreen } from "./components/MigrationErrorScreen";
import { ToastHost } from "./components/ui/ToastHost";
import { useToastStore } from "./stores/toastStore";
import { UpdateToast } from "./components/ui/UpdateToast";
import { CalendarReminderToast } from "./components/calendar/CalendarReminderToast";
import { ErrorBoundary } from "./components/ui/ErrorBoundary";
import { formatSyncError } from "./utils/networkErrors";
import {
  sendEmail,
  deleteDraft as deleteDraftAction,
  deleteDraftThread,
  archiveThread,
  purgeDraftFromDb,
} from "./services/emailActions";
import { upsertContact } from "./services/db/contacts";
import { useOutgoingStore } from "./stores/outgoingStore";
import { getThemeById, COLOR_THEMES } from "./constants/themes";
import type { ColorThemeId } from "./constants/themes";
import { router } from "./router";
import { getSelectedThreadId } from "./router/navigate";
import { loadSoul, startSoulWatcher } from "./services/ai/soulService";
import {
  runEmbeddingBackfill,
  stopEmbeddingBackfill,
  isEmbeddingBackfillRunning,
} from "./services/ai/embeddingBackfill";
import { runUrgencyBackfill, runExtinguishBackfill } from "./services/ai/urgencyPipeline";

// macOS draws no TitleBar (Overlay title bar): in the cards style the cards
// start below the traffic-light band (32px, fixed: the native
// title bar does not follow the font scale), so the native buttons sit in the
// draggable gap above them instead of on a card's rounded corner.
const isMacPlatform = navigator.userAgent.includes("Macintosh");

/**
 * How long startup may hold the splash screen before the main window takes
 * over. Well past a cold start on a large mailbox (~5s here), short enough that
 * a genuine hang doesn't read as a dead app.
 */
const SPLASH_WATCHDOG_MS = 20_000;

/**
 * Sync bridge: subscribes to router state changes and writes the selected
 * thread ID to the threadStore so that range-select and other multi-select
 * logic can use it as an anchor.
 */
function useRouterSyncBridge() {
  useEffect(() => {
    return router.subscribe("onResolved", () => {
      const threadId = getSelectedThreadId();
      if (useThreadStore.getState().selectedThreadId !== threadId) {
        useThreadStore.getState().selectThread(threadId);
      }
    });
  }, []);
}

import { useThreadStore } from "./stores/threadStore";
import { runParticipantsIndexer } from "./services/contacts/participantsIndex";
import { playSound } from "./services/soundService";

/**
 * Prompt phantom-draft cleanup after an IMAP send.
 *
 * The composer's 18s-debounce autosave APPEND to the server Drafts folder can
 * still be uploading when the user hits Send: the send-time EXPUNGE targets the
 * UID the app knew, but the in-flight copy lands afterwards with a FRESH UID that
 * escaped it (so `currentDraftId`/`preTombstonedDraftId` were captured as null).
 * `killInFlightServerAppend` (composer) already recorded that copy's Message-ID in
 * the draft_kill_list; this schedules a couple of prompt passes so the re-imported
 * phantom is removed within seconds instead of lingering until the next ~10-min
 * maintenance sweep:
 *   - syncAccount() imports the phantom from Drafts → imapSync's post-store
 *     sweepKilledDrafts deletes it (server + local) in the same cycle;
 *   - a direct sweepKilledDrafts() covers the case where an earlier cycle already
 *     imported it (is_draft row present, kill entry just written).
 * Both are idempotent no-ops when there is no phantom. Gmail is exempt (server-side
 * drafts, no APPEND race).
 */
function schedulePostSendPhantomSweep(accountId: string): void {
  const provider = useAccountStore
    .getState()
    .accounts.find((a) => a.id === accountId)?.provider;
  if (provider === "gmail_api") return;
  const passDelaysMs = [8000, 25000];
  for (const delayMs of passDelaysMs) {
    setTimeout(() => {
      void (async () => {
        try {
          await syncAccount(accountId);
          const { sweepKilledDrafts } = await import("./services/draftActions");
          await sweepKilledDrafts(accountId);
        } catch (err) {
          console.warn("[postSendPhantomSweep] pass failed:", err);
        }
      })();
    }, delayMs);
  }
}

export default function App() {
  const theme = useUIStore((s) => s.theme);
  const fontScale = useUIStore((s) => s.fontScale);
  const appFontFamily = useUIStore((s) => s.appFontFamily);
  const colorTheme = useUIStore((s) => s.colorTheme);
  const backgroundMode = useUIStore((s) => s.backgroundMode);
  useUiStyleClass();
  const sidebarCollapsed = useUIStore((s) => s.sidebarCollapsed);
  const [showAddAccount, setShowAddAccount] = useState(false);
  const [initialized, setInitialized] = useState(false);
  const [migrationError, setMigrationError] = useState<string | null>(null);
  const [startupStage, setStartupStage] = useState<string | null>(null);
  const [startupSlow, setStartupSlow] = useState(false);
  const [syncStatus, setSyncStatus] = useState<string | null>(null);
  // Kept apart from the (translated) text: the pill used to detect errors with
  // startsWith("Sync failed"), which a localized message would never match.
  const [syncFailed, setSyncFailed] = useState(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [showShortcutsHelp, setShowShortcutsHelp] = useState(false);
  const [showAskInbox, setShowAskInbox] = useState(false);
  const [localFilePreview, setLocalFilePreview] = useState<File | null>(null);
  const [moveToFolderState, setMoveToFolderState] = useState<{
    open: boolean;
    threadIds: string[];
  }>({ open: false, threadIds: [] });
  const deepLinkCleanupRef = useRef<(() => void) | undefined>(undefined);

  // Sync bridge: router state → Zustand stores (temporary)
  useRouterSyncBridge();

  // Register global keyboard shortcuts
  useKeyboardShortcuts();

  // Network status detection
  useEffect(() => {
    const { setOnline } = useUIStore.getState();
    setOnline(navigator.onLine);

    // Attachment download bytes flowing = proof of connectivity: prevents the
    // probe from flipping to offline mode while a large download saturates the
    // link, and recovers early if it already flipped.
    import("./services/connectivityMonitor")
      .then(({ initConnectivityActivitySignal }) => initConnectivityActivitySignal())
      .catch(() => {});

    const handleOnline = () => {
      setOnline(true);
      import("./services/connectivityMonitor").then(({ notifyBackOnline }) => notifyBackOnline()).catch(() => {});
      triggerQueueFlush();
      const accounts = useAccountStore.getState().accounts;
      const activeIds = accounts.filter((a) => a.isActive).map((a) => a.id);
      if (activeIds.length > 0) {
        triggerSync(activeIds);
        startIdleForAccounts(activeIds).catch((e) =>
          console.warn("[imapIdle] restart on online failed:", e),
        );
      }
    };
    const handleOffline = () => {
      setOnline(false);
      stopAllIdle().catch((e) =>
        console.warn("[imapIdle] stop on offline failed:", e),
      );
    };

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  // Notification permission can be revoked at OS level after being granted
  // (System Settings, Focus modes). Re-check on window focus so the app doesn't
  // silently drop every notification forever after a revoke.
  useEffect(() => {
    const recheck = () => {
      import("./services/notifications/notificationManager")
        .then(({ recheckNotificationPermission }) => recheckNotificationPermission())
        .catch(() => {});
    };
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, []);

  // Sync watchdog: flag any account that hasn't completed a successful sync for
  // far longer than the normal cadence, so a silently-stuck account becomes
  // visible instead of quietly falling behind (the failure mode we hardened
  // against). Cheap: pure in-memory check every couple of minutes.
  useEffect(() => {
    const STALE_MS = 15 * 60 * 1000; // sync cadence is 60s; 15 min = clearly stuck
    const check = () => {
      const { accountSyncStatuses, setAccountSyncHealth } = useUIStore.getState();
      const now = Date.now();
      for (const acct of useAccountStore.getState().accounts) {
        if (!acct.isActive) continue;
        const st = accountSyncStatuses[acct.id];
        if (!st || st.phase === "syncing" || st.lastSyncedAt === undefined) continue;
        const stale = now - st.lastSyncedAt > STALE_MS;
        if (stale !== !!st.isStale) {
          if (stale) {
            console.warn(
              `[watchdog] account ${acct.id} has not synced for ${Math.round((now - st.lastSyncedAt) / 60000)} min — flagging stale`,
            );
          }
          setAccountSyncHealth(acct.id, { isStale: stale });
        }
      }
    };
    const id = setInterval(check, 2 * 60 * 1000);
    return () => clearInterval(id);
  }, []);

  // Suppress default browser context menu globally (Tauri app should feel native)
  // Elements with data-native-context-menu opt out so the browser menu is available
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest?.("[data-native-context-menu]"))
        return;
      e.preventDefault();
    };
    document.addEventListener("contextmenu", handler);
    return () => document.removeEventListener("contextmenu", handler);
  }, []);

  // Prevent WKWebView from navigating to dropped files (replacing the entire app UI).
  // Files dropped outside the composer are shown in a local preview modal instead.
  useEffect(() => {
    const onDragOver = (e: DragEvent) => e.preventDefault();
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      // The composer stops propagation when it handles files; anything reaching
      // document is a drop outside the composer.
      const file = e.dataTransfer?.files?.[0];
      if (file) setLocalFilePreview(file);
    };
    document.addEventListener("dragover", onDragOver);
    document.addEventListener("drop", onDrop);
    return () => {
      document.removeEventListener("dragover", onDragOver);
      document.removeEventListener("drop", onDrop);
    };
  }, []);


  // Listen for command palette / shortcuts help toggle events
  useEffect(() => {
    const togglePalette = () => setShowCommandPalette((p) => !p);
    const toggleHelp = () => setShowShortcutsHelp((p) => !p);
    const toggleAskInbox = () => setShowAskInbox((p) => !p);
    const handleMoveToFolder = (e: Event) => {
      const detail = (e as CustomEvent<{ threadIds: string[] }>).detail;
      setMoveToFolderState({ open: true, threadIds: detail.threadIds });
    };
    window.addEventListener("melo-toggle-command-palette", togglePalette);
    window.addEventListener("melo-toggle-shortcuts-help", toggleHelp);
    window.addEventListener("melo-toggle-ask-inbox", toggleAskInbox);
    window.addEventListener("melo-move-to-folder", handleMoveToFolder);
    return () => {
      window.removeEventListener("melo-toggle-command-palette", togglePalette);
      window.removeEventListener("melo-toggle-shortcuts-help", toggleHelp);
      window.removeEventListener("melo-toggle-ask-inbox", toggleAskInbox);
      window.removeEventListener("melo-move-to-folder", handleMoveToFolder);
    };
  }, []);

  // Composer window (separate WebviewWindow) signals that a scheduled email was saved.
  // Re-broadcast as a DOM event so Sidebar and EmailList refresh counts/list.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    import("@tauri-apps/api/event").then(({ listen }) => {
      listen("melo-scheduled-saved", () => {
        window.dispatchEvent(new Event("melo-sync-done"));
      }).then((fn) => {
        unlisten = fn;
      });
    });
    return () => { unlisten?.(); };
  }, []);

  // Composer window signals that a draft was saved or deleted. Re-broadcast as a DOM
  // event so the Drafts badge and folder list in the main window refresh immediately.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    import("@tauri-apps/api/event").then(({ listen }) => {
      listen("melo-draft-changed", () => {
        window.dispatchEvent(new Event("melo-sync-done"));
      }).then((fn) => {
        unlisten = fn;
      });
    });
    return () => { unlisten?.(); };
  }, []);

  // Keep the contact participants index current after every sync (single-flight in the module).
  useEffect(() => {
    const onSyncDone = () => { runParticipantsIndexer().catch(console.warn); };
    window.addEventListener("melo-sync-done", onSyncDone);
    return () => window.removeEventListener("melo-sync-done", onSyncDone);
  }, []);

  // Composer window hands off the server-side draft delete (IMAP EXPUNGE / Gmail draft
  // delete) here because its own JS context dies when it closes. The local DB was already
  // purged by the composer, so this only touches the server, then refreshes the UI.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    import("@tauri-apps/api/event").then(({ listen }) => {
      listen("melo-delete-draft", async (event) => {
        const p = event.payload as {
          accountId: string;
          draftId: string | null;
          threadId: string | null;
        };
        try {
          if (p.draftId) {
            await deleteDraftAction(p.accountId, p.draftId, p.threadId ?? undefined);
          } else if (p.threadId) {
            await deleteDraftThread(p.accountId, p.threadId);
          }
        } catch (err) {
          console.error("[App] melo-delete-draft failed:", err);
        } finally {
          window.dispatchEvent(new Event("melo-sync-done"));
        }
      }).then((fn) => {
        if (cancelled) { fn(); return; }
        unlisten = fn;
      });
    });
    return () => { cancelled = true; unlisten?.(); };
  }, []);

  // Composer window hands off SMTP to main window via this event so the composer
  // can close immediately after the UNDO period without waiting for SMTP to complete.
  //
  // The `cancelled` flag is essential: `listen()` is async, so under React StrictMode
  // (or any remount) the effect cleanup can run BEFORE the listen Promise resolves —
  // leaving `unlisten` undefined and the first listener still registered. A second mount
  // then registers a SECOND listener, so a single `melo-execute-send` is handled twice →
  // the email is sent twice. Tearing down via the flag guarantees exactly one listener.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    import("@tauri-apps/api/event").then(({ listen }) => {
      listen("melo-execute-send", async (event) => {
        const p = event.payload as {
          outgoingId: string;
          /** pending_operations row (status 'undo') persisting this email — null in fallback contexts. */
          opId?: string | null;
          accountId: string;
          raw: string;
          threadId: string | null;
          currentDraftId: string | null;
          localDraftId: string | null;
          sendAndArchive: boolean;
          contacts: string[];
          to: string[];
          cc: string[];
          bcc: string[];
          subject: string;
          bodyHtml: string;
          inReplyToMessageId: string | null;
          preTombstonedDraftId: string | null;
        };

        // Claim ownership of the persisted undo-send row (compare-and-swap on
        // status='undo'). If the claim fails, the queue processor already promoted
        // and owns this send — sending here too would deliver the email twice.
        // A claim ERROR (DB hiccup) is treated as owned: the +15s promotion grace
        // makes a concurrent processor send effectively impossible at this point,
        // and dropping the send would lose the email.
        if (p.opId) {
          try {
            const owned = await claimUndoOperation(p.opId);
            if (!owned) {
              console.warn(`[App] Undo-send row ${p.opId} already claimed — skipping duplicate send`);
              return;
            }
          } catch (err) {
            console.error("[App] claimUndoOperation failed, proceeding as owner:", err);
          }
        }

        // Track the in-flight send in *this* (persistent) window's Outgoing store so the
        // message shows in Outgoing for the whole real SMTP+APPEND round trip — not just
        // during the composer's 5s undo window. The composer lives in a separate WebviewWindow
        // whose store never reaches this sidebar, so without this Outgoing would never appear
        // for a normal send. Removed in the finally block once the send truly completes
        // (→ message moves to Sent) or fails permanently. Queued/offline sends are covered
        // separately by the pending_operations DB count.
        useOutgoingStore.getState().addEmail({
          id: p.outgoingId,
          accountId: p.accountId,
          to: p.to,
          cc: p.cc,
          bcc: p.bcc,
          subject: p.subject,
          bodyHtml: p.bodyHtml,
          threadId: p.threadId,
          inReplyToMessageId: p.inReplyToMessageId,
          raw: p.raw,
          status: "sending",
          createdAt: Date.now(),
          timerId: null,
        });

        // The message is now in Outgoing — it must not ALSO still show in Drafts.
        // The local draft rows used to survive the whole SMTP round trip (they were
        // only removed in the post-send cleanup below), so the same mail appeared
        // twice in the sidebar for as long as the send took. Purge them here: fast
        // local SQLite only (the server EXPUNGE still happens post-send), and safe —
        // the raw already lives in the claimed undo-send row, and a failed send lands
        // in Outgoing with Retry/Edit rather than being discarded.
        await purgeDraftFromDb(
          p.accountId,
          p.currentDraftId,
          p.threadId ?? null,
          p.localDraftId,
        ).catch((e) => console.error("[App] Failed to purge draft at send hand-off:", e));
        window.dispatchEvent(new Event("melo-sync-done"));
        window.dispatchEvent(new Event("melo-badges-refresh"));

        // Drop the server draft as soon as the SMTP server accepts the mail, not
        // after the Sent-folder probe/APPEND that follows (≈95 s for a 10 MB
        // DavMail send — the draft sat in Drafts all that time). The raw is safe
        // in the Outgoing row until the send settles, so the draft is no longer
        // the last copy. A refused send never fires the hook: the draft stays.
        const draftIdsToDrop = [...new Set([p.currentDraftId, p.preTombstonedDraftId])].filter(
          (id): id is string => !!id,
        );
        let earlyDraftCleanup: Promise<void> | null = null;
        const { onSmtpAccepted, messageIdFromRaw } = await import("./services/email/sendHooks");
        const sentMessageId = draftIdsToDrop.length > 0 ? messageIdFromRaw(p.raw) : null;
        const unregisterAcceptedHook = sentMessageId
          ? onSmtpAccepted(sentMessageId, () => {
              earlyDraftCleanup = (async () => {
                for (const id of draftIdsToDrop) {
                  await deleteDraftAction(p.accountId, id, p.threadId ?? undefined).catch(() => {});
                }
                window.dispatchEvent(new Event("melo-sync-done"));
                window.dispatchEvent(new Event("melo-badges-refresh"));
              })();
              return earlyDraftCleanup;
            })
          : null;

        try {
          let sendResult: Awaited<ReturnType<typeof sendEmail>>;
          try {
            sendResult = await sendEmail(p.accountId, p.raw, p.threadId ?? undefined);
          } finally {
            unregisterAcceptedHook?.();
          }

          if (!sendResult.success) {
            // Permanent send failure. The draft was already tombstoned in the Composer, so
            // instead of discarding the message (data loss) we persist it in Outgoing as a
            // FAILED sendMessage operation. The OutgoingQueueView then offers Retry / Edit /
            // Cancel, so the mail stays recoverable until the user resolves it.
            void playSound("send_error");
            try {
              if (p.opId) {
                // The persisted undo-send row already carries raw + cleanup hints.
                await updateOperationStatus(p.opId, "failed", sendResult.error ?? undefined);
              } else {
                const opId = await enqueuePendingOperation(
                  p.accountId,
                  "sendMessage",
                  p.threadId ?? crypto.randomUUID(),
                  {
                    rawBase64Url: p.raw,
                    threadId: p.threadId ?? undefined,
                    // Carry the draft references so a successful retry cleans up the draft
                    // (and its phantom "unread in inbox") instead of leaving it stranded.
                    cleanupDraftId: p.currentDraftId ?? p.preTombstonedDraftId ?? undefined,
                    cleanupLocalDraftId: p.localDraftId ?? undefined,
                  },
                );
                await updateOperationStatus(opId, "failed", sendResult.error ?? undefined);
              }
            } catch (e) {
              console.error("[App] Failed to persist failed send to Outgoing:", e);
            }
            window.dispatchEvent(new Event("melo-sync-done"));
            useToastStore.getState().showToast(
              "error",
              sendResult.error
                ? t("outgoing.sendFailedBodyWithError", { error: sendResult.error })
                : t("outgoing.sendFailedBody"),
            );
            import("@tauri-apps/plugin-notification").then(({ sendNotification }) => {
              sendNotification({
                title: t("outgoing.sendFailedTitle"),
                body: sendResult.error
                  ? t("outgoing.sendFailedBodyWithError", { error: sendResult.error })
                  : t("outgoing.sendFailedBody"),
              });
            }).catch(() => {});
            // Skip the post-send draft cleanup below: the message lives in Outgoing now and
            // there is no successful send to reconcile.
            return;
          }

          // Send succeeded or was re-queued by executeEmailAction (which enqueued its
          // own pending op) — either way this row's job is done; remove it so the
          // startup recovery never flags it as an interrupted send.
          //
          // UNLESS the provider reports the Sent copy is not durable anywhere: the
          // email is delivered, but neither a local row nor a recovery op holds it,
          // so this row is the last copy of the message. Deleting it here is exactly
          // how a delivered mail vanishes without trace. Keep it, flag it so a retry
          // reconciles the copy instead of re-sending, and tell the user.
          if (p.opId) {
            if (sendResult.sendUnconfirmed) {
              // The SMTP step reported success, but the message is nowhere in the
              // server's Sent folder — nothing confirms it was ever delivered.
              // Park the row as a failed send so it shows up in Outgoing with the
              // raw intact and the user can decide whether to send it again; the
              // local Sent copy stays, flagged, so the content is never lost.
              // Deliberately NOT flagged deliveredNoCopy: that would route a retry
              // to appendToSent and permanently rule out the actual re-send.
              await updateOperationStatus(
                p.opId,
                "failed",
                t("outgoing.sendUnconfirmedBody"),
              ).catch((e) => console.error("[App] Failed to park unconfirmed send:", e));
              window.dispatchEvent(new Event("melo-sync-done"));
              useToastStore.getState().showToast("error", t("outgoing.sendUnconfirmedBody"));
              void playSound("send_error");
              import("@tauri-apps/plugin-notification").then(({ sendNotification }) => {
                sendNotification({
                  title: t("outgoing.sendUnconfirmedTitle"),
                  body: t("outgoing.sendUnconfirmedBody"),
                });
              }).catch(() => {});
            } else if (sendResult.sentCopyDurable === false) {
              await patchOperationParams(p.opId, { deliveredNoCopy: true }).catch((e) =>
                console.error("[App] Failed to flag delivered-no-copy send:", e),
              );
              await updateOperationStatus(
                p.opId,
                "failed",
                t("outgoing.sentCopyMissingBody"),
              ).catch((e) => console.error("[App] Failed to park delivered-no-copy send:", e));
              window.dispatchEvent(new Event("melo-sync-done"));
              useToastStore.getState().showToast("error", t("outgoing.sentCopyMissingBody"));
              import("@tauri-apps/plugin-notification").then(({ sendNotification }) => {
                sendNotification({
                  title: t("outgoing.sentCopyMissingTitle"),
                  body: t("outgoing.sentCopyMissingBody"),
                });
              }).catch(() => {});
            } else {
              await deleteOperation(p.opId).catch((e) =>
                console.error("[App] Failed to delete claimed undo-send row:", e),
              );
            }
          }

          if (!sendResult.queued && p.threadId) {
            // Reload the thread either way so the new message shows up — but the
            // success chime only for a send the server actually confirmed; an
            // unconfirmed one already played send_error above.
            if (!sendResult.sendUnconfirmed) void playSound("send");
            window.dispatchEvent(new CustomEvent("melo-message-sent", { detail: { threadId: p.threadId } }));
          }

          if (sendResult.queued) {
            // Retryable failure — message is now in the Outgoing queue view (pending_operations).
            // Dispatch melo-sync-done so the Outgoing badge and queue view refresh immediately.
            void playSound("send_error");
            window.dispatchEvent(new Event("melo-sync-done"));
            import("@tauri-apps/plugin-notification").then(({ sendNotification }) => {
              sendNotification({
                title: t("outgoing.queuedTitle"),
                body: t("outgoing.queuedBody"),
              });
            }).catch(() => {});
          }

          // Server draft(s) already dropped at the SMTP 250 (onSmtpAccepted above).
          if (earlyDraftCleanup) await earlyDraftCleanup;
          if (p.currentDraftId && !earlyDraftCleanup) {
            // currentDraftId = server UID-based IMAP ID (or Gmail API ID).
            // deleteDraftAction tombstones + EXPUNGEs the server draft and cleans
            // up the local stable-UUID row via is_draft=1 query on the thread.
            await deleteDraftAction(
              p.accountId,
              p.currentDraftId,
              p.threadId ?? undefined,
            ).catch(() => {});
          } else if (!p.currentDraftId && p.localDraftId) {
            // No server draft (sent within the 18s server debounce window):
            // only a local SQLite row exists — delete it directly.
            const { getDb } = await import("./services/db/connection");
            const db = await getDb();
            const rows = await db.select<{ thread_id: string }[]>(
              "SELECT thread_id FROM messages WHERE account_id=$1 AND id=$2",
              [p.accountId, p.localDraftId],
            );
            if (rows[0]) {
              const tid = rows[0].thread_id;
              await db.execute("DELETE FROM messages WHERE account_id=$1 AND id=$2", [p.accountId, p.localDraftId]);
              const remaining = await db.select<{ id: string }[]>(
                "SELECT id FROM messages WHERE account_id=$1 AND thread_id=$2 LIMIT 1",
                [p.accountId, tid],
              );
              if (remaining.length === 0) {
                await db.execute("DELETE FROM thread_labels WHERE account_id=$1 AND thread_id=$2", [p.accountId, tid]);
                await db.execute("DELETE FROM threads WHERE account_id=$1 AND id=$2", [p.accountId, tid]);
              } else {
                await db.execute(
                  "DELETE FROM thread_labels WHERE account_id=$1 AND thread_id=$2 AND label_id='DRAFT'",
                  [p.accountId, tid],
                );
                const { recalculateThreadStats } = await import("./services/db/threads");
                await recalculateThreadStats(p.accountId, tid).catch(() => {});
              }
            }
          }
          // If the 18s server-draft APPEND landed during the send hand-off, saveServer()
          // saw isDiscarding=true and pre-tombstoned the new UID (local row + re-import
          // suppressed) but never EXPUNGEd it from the server Drafts folder — so it would
          // linger there ("stuck in Drafts"). The composer window can't be trusted to finish
          // that network round trip, so the EXPUNGE is handed to this persistent window.
          if (p.preTombstonedDraftId && !earlyDraftCleanup) {
            await deleteDraftAction(
              p.accountId,
              p.preTombstonedDraftId,
              p.threadId ?? undefined,
            ).catch(() => {});
          }
          // A large/slow autosave APPEND may still be uploading and land on the
          // server AFTER this handler ran, with a fresh UID the send-time EXPUNGE
          // never saw — the next sync would re-import it as a phantom draft that
          // sits next to the sent mail until the ~10-min maintenance sweep. Its
          // Message-ID is already in the kill-list (killInFlightServerAppend), so
          // schedule prompt sync+sweep passes to clear it within seconds.
          schedulePostSendPhantomSweep(p.accountId);
          // Remove the SQLite persistence key so the composer doesn't restore a stale
          // draft on the next open. Gmail keys are per composer session (localDraftId);
          // the legacy threadId/"new" form is cleared too.
          if (p.localDraftId) {
            await deleteSetting(`v_draft_${p.accountId}_${p.localDraftId}`).catch(() => {});
          }
          const persistKey = `v_draft_${p.accountId}_${p.threadId ?? "new"}`;
          await deleteSetting(persistKey).catch(() => {});
          if (p.sendAndArchive && p.threadId) {
            await archiveThread(p.accountId, p.threadId, []).catch(() => {});
          }
          for (const addr of p.contacts) {
            await upsertContact(addr, null);
          }
        } catch (err) {
          // Unexpected throw (sendEmail is designed to return {success:false} on
          // permanent errors, so this is a bug or infra failure). The draft is already
          // tombstoned — losing the row here would silently lose the email.
          console.error("[App] melo-execute-send failed:", err);
          const classified = classifyError(err);
          try {
            if (p.opId) {
              if (classified.isRetryable) {
                // Hand the row to the queue processor with backoff.
                await updateOperationStatus(p.opId, "pending", classified.message);
                await incrementRetry(p.opId);
              } else {
                await updateOperationStatus(p.opId, "failed", classified.message);
              }
            } else {
              // Fallback path without a persisted row: create one so the email
              // stays recoverable in Outgoing instead of vanishing.
              const opId = await enqueuePendingOperation(
                p.accountId,
                "sendMessage",
                p.threadId ?? crypto.randomUUID(),
                {
                  rawBase64Url: p.raw,
                  threadId: p.threadId ?? undefined,
                  cleanupDraftId: p.currentDraftId ?? p.preTombstonedDraftId ?? undefined,
                  cleanupLocalDraftId: p.localDraftId ?? undefined,
                },
              );
              if (!classified.isRetryable) {
                await updateOperationStatus(opId, "failed", classified.message);
              }
            }
          } catch (persistErr) {
            console.error("[App] Failed to persist interrupted send:", persistErr);
          }
          if (!classified.isRetryable) {
            void playSound("send_error");
            useToastStore.getState().showToast("error", t("outgoing.sendFailedBody"));
            import("@tauri-apps/plugin-notification").then(({ sendNotification }) => {
              sendNotification({
                title: t("outgoing.sendFailedTitle"),
                body: t("outgoing.sendFailedBody"),
              });
            }).catch(() => {});
          }
          window.dispatchEvent(new Event("melo-sync-done"));
        } finally {
          useOutgoingStore.getState().removeEmail(p.outgoingId);
        }
      }).then((fn) => {
        if (cancelled) { fn(); return; } // effect already torn down — unlisten immediately
        unlisten = fn;
      });
    });
    return () => { cancelled = true; unlisten?.(); };
  }, []);

  // Listen for tray "Check for Mail" button
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    import("@tauri-apps/api/event").then(({ listen }) => {
      listen("tray-check-mail", () => {
        const accounts = useAccountStore.getState().accounts;
        const activeIds = accounts.filter((a) => a.isActive).map((a) => a.id);
        if (activeIds.length > 0) {
          triggerSync(activeIds);
        }
      }).then((fn) => {
        unlisten = fn;
      });
    });
    return () => {
      unlisten?.();
    };
  }, []);

  // Initialize database, load accounts, start sync
  useEffect(() => {
    async function init() {
      // Startup breadcrumbs. The webview console never reaches Melo.log, so a
      // stall between two awaits below used to be completely invisible: the log
      // just stopped and the splash screen stayed up forever.
      let stage = "boot";
      const mark = (next: string) => {
        stage = next;
        setStartupStage(next);
        invoke("log_startup_stage", { stage: next }).catch(() => {});
      };

      // Watchdog. Every await here is a potential hang (a network call with no
      // timeout, a DB lock held by another window), and a hung splash screen
      // locks the user out of an app whose data is entirely local. When init
      // overruns, hand over to the main window: its loading state names the
      // stage that is stuck and the rest of init keeps running behind it.
      const watchdog = setTimeout(() => {
        invoke("log_startup_stage", {
          stage: `WATCHDOG: still in "${stage}" after ${SPLASH_WATCHDOG_MS}ms — showing main window`,
        }).catch(() => {});
        setStartupSlow(true);
        invoke("close_splashscreen").catch(() => {});
      }, SPLASH_WATCHDOG_MS);

      try {
        mark("migrations");
        try {
          await runMigrations();
        } catch (migErr) {
          // Booting on a partially migrated schema surfaces as random SQL errors
          // and possible data corruption — block with a repair screen instead.
          console.error("Migration failed — blocking startup:", migErr);
          setMigrationError(migErr instanceof Error ? (migErr.stack ?? migErr.message) : String(migErr));
          clearTimeout(watchdog);
          invoke("close_splashscreen").catch(() => {});
          return;
        }
        // Awaited on purpose: until legacy rows carry their content-derived id, a
        // sync that re-imports one of them can't recognise it and would store a
        // duplicate. One-shot and a no-op on every later start.
        mark("repair-synthetic-message-ids");
        await repairSyntheticMessageIds().catch((err) =>
          console.error("[repair] synthetic Message-IDs:", err),
        );
        // Not awaited: display doesn't depend on it (readers accept the raw form).
        void convertRawAuthResults().catch((err) =>
          console.error("[repair] auth_results JSON:", err),
        );
        mark("settings");
        const ui = useUIStore.getState();

        // Restore persisted theme
        const savedTheme = await getSetting("theme");
        if (
          savedTheme === "light" ||
          savedTheme === "dark" ||
          savedTheme === "system"
        ) {
          ui.setTheme(savedTheme);
        }

        // Restore persisted sidebar state
        const savedSidebar = await getSetting("sidebar_collapsed");
        if (savedSidebar === "true") {
          ui.setSidebarCollapsed(true);
        }

        // Restore contact sidebar visibility
        const savedContactSidebar = await getSetting("contact_sidebar_visible");
        if (savedContactSidebar === "false") {
          ui.setContactSidebarVisible(false);
        }

        // Restore reading pane position
        const savedPanePos = await getSetting("reading_pane_position");
        if (
          savedPanePos === "right" ||
          savedPanePos === "bottom" ||
          savedPanePos === "hidden"
        ) {
          ui.setReadingPanePosition(savedPanePos);
        }

        // Restore read filter
        const savedReadFilter = await getSetting("read_filter");
        if (
          savedReadFilter === "all" ||
          savedReadFilter === "read" ||
          savedReadFilter === "unread"
        ) {
          ui.setReadFilter(savedReadFilter);
        }

        // Restore email list width
        const savedListWidth = await getSetting("email_list_width");
        if (savedListWidth) {
          const w = parseInt(savedListWidth, 10);
          if (w >= 240 && w <= 800) ui.setEmailListWidth(w);
        }

        // Restore email density
        const savedDensity = await getSetting("email_density");
        if (
          savedDensity === "compact" ||
          savedDensity === "default" ||
          savedDensity === "spacious"
        ) {
          ui.setEmailDensity(savedDensity);
        }

        // Restore search result ordering
        const savedSearchSort = await getSetting("search_sort");
        if (savedSearchSort === "relevance" || savedSearchSort === "date") {
          ui.setSearchSort(savedSearchSort);
        }

        // Restore default reply mode
        const savedReplyMode = await getSetting("default_reply_mode");
        if (savedReplyMode === "reply" || savedReplyMode === "replyAll") {
          ui.setDefaultReplyMode(savedReplyMode);
        }

        // Restore mark-as-read behavior
        const savedMarkRead = await getSetting("mark_as_read_behavior");
        if (
          savedMarkRead === "instant" ||
          savedMarkRead === "2s" ||
          savedMarkRead === "manual"
        ) {
          ui.setMarkAsReadBehavior(savedMarkRead);
        }

        // Restore send and archive
        const savedSendArchive = await getSetting("send_and_archive");
        if (savedSendArchive === "true") {
          ui.setSendAndArchive(true);
        }

        // Restore signature white → transparent (dark theme, default off)
        const savedSigW2a = await getSetting("signature_white_transparent");
        if (savedSigW2a === "true") {
          ui.setSignatureWhiteTransparent(true);
        }

        // Restore spell check (default on: absent = on)
        await restoreSpellcheckSetting();

        // Restore thread-list label chips (default on)
        const savedShowLabels = await getSetting("show_thread_labels");
        if (savedShowLabels === "false") {
          useUIStore.setState({ showThreadLabels: false });
        }

        // Restore font scale
        const savedFontScale = await getSetting("font_size");
        if (
          savedFontScale === "small" ||
          savedFontScale === "default" ||
          savedFontScale === "large" ||
          savedFontScale === "xlarge"
        ) {
          ui.setFontScale(savedFontScale);
        }

        // Restore app font family
        const savedAppFont = await getSetting("app_font_family");
        if (savedAppFont && savedAppFont in FONT_FAMILY_STACKS) {
          ui.setAppFontFamily(savedAppFont as keyof typeof FONT_FAMILY_STACKS);
        }

        // Restore composer font family
        const savedComposerFont = await getSetting("composer_font_family");
        if (
          savedComposerFont === "system" ||
          savedComposerFont === "arial" ||
          savedComposerFont === "calibri" ||
          savedComposerFont === "times" ||
          savedComposerFont === "courier" ||
          savedComposerFont === "georgia" ||
          savedComposerFont === "verdana" ||
          savedComposerFont === "avenir" ||
          savedComposerFont === "inter"
        ) {
          ui.setComposerFontFamily(savedComposerFont);
        }

        // Restore composer font size
        const savedComposerSize = await getSetting("composer_font_size");
        if (
          savedComposerSize === "10px" ||
          savedComposerSize === "12px" ||
          savedComposerSize === "14px" ||
          savedComposerSize === "16px" ||
          savedComposerSize === "18px" ||
          savedComposerSize === "20px" ||
          savedComposerSize === "24px"
        ) {
          ui.setComposerFontSize(savedComposerSize);
        }

        // Restore color theme
        const savedColorTheme = await getSetting("color_theme");
        if (
          savedColorTheme &&
          COLOR_THEMES.some((t) => t.id === savedColorTheme)
        ) {
          ui.setColorTheme(savedColorTheme as ColorThemeId);
        }

        // Restore inbox view mode
        const savedViewMode = await getSetting("inbox_view_mode");
        if (savedViewMode === "unified" || savedViewMode === "split") {
          ui.setInboxViewMode(savedViewMode);
        }

        // Restore background mode preference
        const savedBgMode = await getSetting("background_mode");
        if (savedBgMode === "aurora" || savedBgMode === "spotlight" || savedBgMode === "flat") {
          ui.setBackgroundMode(savedBgMode);
        }

        // Restore UI style (classic / cards)
        const savedUiStyle = await getSetting("ui_style");
        if (isUiStyle(savedUiStyle)) {
          ui.setUiStyle(savedUiStyle);
        }

        // Restore UI language preference
        const savedLanguage = await getSetting("ui_language");
        if (savedLanguage) {
          setLocale(savedLanguage);
        }

        // Restore task sidebar visibility
        const savedTaskSidebar = await getSetting("task_sidebar_visible");
        if (savedTaskSidebar === "true") {
          ui.setTaskSidebarVisible(true);
        }

        // Restore sidebar nav config
        const savedNavConfig = await getSetting("sidebar_nav_config");
        if (savedNavConfig) {
          try {
            const parsed = JSON.parse(savedNavConfig);
            if (Array.isArray(parsed)) ui.restoreSidebarNavConfig(parsed);
          } catch {
            /* ignore malformed JSON */
          }
        }

        // Apply app icon style (tray only now)
        const savedAppIconStyle = (await getSetting("app_icon_style")) || "auto";
        try {
          await invoke("set_tray_icon_style", { style: savedAppIconStyle });
        } catch {
          // commands may not be available yet
        }

        // Load custom keyboard shortcuts
        mark("shortcuts");
        await useShortcutStore.getState().loadKeyMap();

        // Load contacts display-name cache
        useContactsStore.getState().loadContacts().catch(console.error);

        mark("accounts");
        const dbAccounts = await getAllAccounts();
        const mapped = dbAccounts.map((a) => ({
          id: a.id,
          email: a.email,
          displayName: a.display_name,
          avatarUrl: a.avatar_url,
          isActive: a.is_active === 1,
          provider: a.provider,
          color: a.color ?? null,
          includeInGlobal: a.include_in_global !== 0,
          sortOrder: a.sort_order ?? 0,
          label: a.label ?? null,
          pecEnabled: a.pec_enabled === 1,
        }));
        const [savedAccountId, savedDefaultId] = await Promise.all([
          getSetting("active_account_id"),
          getSetting("default_account_id"),
        ]);
        useAccountStore.getState().hydrateDefaultAccount(savedDefaultId || null);
        useAccountStore.getState().setAccounts(mapped, savedAccountId);

// Initialize Gmail clients for existing accounts
         mark("gmail-clients");
         await initializeClients();

         // Load SOUL.md for AI personality
         mark("soul");
         await loadSoul();
         startSoulWatcher().catch(console.error);

        // Fetch send-as aliases for Gmail API accounts only (IMAP and CalDAV have no OAuth tokens)
        const activeIds = mapped.filter((a) => a.isActive).map((a) => a.id);
        const gmailAccountIds = mapped
          .filter((a) => a.isActive && a.provider === "gmail_api")
          .map((a) => a.id);
        // Deliberately NOT awaited: this is a network round-trip per account
        // with no timeout, and it sat between the user and a usable window.
        // Aliases only matter once a composer opens, long after startup.
        void (async () => {
          for (const accountId of gmailAccountIds) {
            try {
              const client = await getGmailClient(accountId);
              await fetchSendAsAliases(client, accountId);
            } catch (err) {
              console.warn(
                `Failed to fetch send-as aliases for ${accountId}:`,
                err,
              );
            }
          }
        })();

        // Start background sync for active accounts
        mark("sync-start");
        if (activeIds.length > 0) {
          startBackgroundSync(activeIds);
          // Contact participants index (main window only; single-flight + claim row)
          runParticipantsIndexer().catch(console.warn);
          // Push-mode IDLE for IMAP accounts (no-op for Gmail-API accounts)
          startIdleForAccounts(activeIds).catch((e) =>
            console.warn("[imapIdle] startup failed:", e),
          );
        }

        // One-time repair: re-fetch Sent messages stored without attachment metadata.
        const imapAccountIds = mapped
          .filter((a) => a.isActive && a.provider === "imap")
          .map((a) => a.id);
        repairSentAttachments(imapAccountIds).catch((e) =>
          console.warn("[repair] sentAttachments failed:", e),
        );
        repairSentAttachmentsV3(imapAccountIds).catch((e) =>
          console.warn("[repair-v3] sentAttachments failed:", e),
        );

        // If the date-repair ran this startup, force an immediate re-sync of the
        // affected accounts so re-fetched messages appear without waiting 60s.
        const pendingSyncRaw = await getSetting("imap_date_repair_v1_pending_sync");
        if (pendingSyncRaw) {
          try {
            const pendingIds: string[] = JSON.parse(pendingSyncRaw);
            const toSync = pendingIds.filter((id) => activeIds.includes(id));
            if (toSync.length > 0) {
              console.log("[repair] Forcing re-sync for date-repaired accounts:", toSync);
              for (const id of toSync) syncAccount(id).catch(console.warn);
            }
          } catch { /* malformed JSON — ignore */ }
          // Clear the flag so it doesn't fire again on next startup
          const { deleteSetting } = await import("./services/db/settings");
          deleteSetting("imap_date_repair_v1_pending_sync").catch(() => {});
        }

        // Recover operations interrupted by a crash/quit BEFORE the checkers start,
        // so stuck 'executing'/'sending'/'undo' rows are resolved exactly once.
        mark("queue-recovery");
        try {
          const { recoverInterruptedOperations } = await import("./services/queue/queueRecovery");
          await recoverInterruptedOperations();
        } catch (err) {
          console.error("[App] Interrupted-operation recovery failed:", err);
        }

        mark("checkers");
        startSnoozeChecker();
        startScheduledSendChecker();
        startFollowUpChecker();
        startCommitmentChecker();
        startBundleChecker();
        startCalendarReminderChecker();
        startDbMaintenanceChecker();
        startQueueProcessor();
        startPreCacheManager();

        // Initialize notifications
        mark("notifications");
        await initNotifications();

        // Initialize global compose shortcut
        await initGlobalShortcut();

        // Initialize deep link handler
        deepLinkCleanupRef.current = await initDeepLinkHandler();

        // Initial badge count
        mark("badges");
        await updateBadgeCount();

        // Load initial task badge counts (active + overdue per account)
        await useTaskStore.getState().refreshTaskBadges();
        // Purge soft-deleted and completed tasks per user-configured retention settings — fire-and-forget
        purgeOldDeletedTasks();
        purgeOldCompletedTasks();
        pruneCalendarInvites();

        // Start auto-update checker
        startUpdateChecker();

        // Keep the AI model list current and move off models a provider retired
        import("./services/ai/modelCatalog")
          .then(({ startModelCatalogChecker }) => startModelCatalogChecker())
          .catch(() => {});

        // Kick off embedding backfill (fire-and-forget; no-ops if rag_enabled != 'true')
        runEmbeddingBackfill().catch(() => {});

        // Kick off AI urgency backfill (fire-and-forget; no-ops if behavioral intelligence is off)
        runUrgencyBackfill().catch(() => {});
        // Retroactively extinguish threads already replied to before auto-extinguish was active
        runExtinguishBackfill().catch(() => {});
      } catch (err) {
        console.error("Failed to initialize:", err);
        invoke("log_startup_stage", {
          stage: `FAILED in "${stage}": ${err instanceof Error ? err.message : String(err)}`,
        }).catch(() => {});
      }
      clearTimeout(watchdog);
      mark("ready");
      setStartupSlow(false);
      setInitialized(true);
      invoke("close_splashscreen").catch(() => {});

      // Background housekeeping, deliberately started only once the window is
      // up. These are full scans of a mailbox that can run to gigabytes, and
      // the SQL plugin hands out one pooled connection at a time — launched
      // before the UI they starve the pool, and startup would sit for tens of
      // seconds on a single-row `getSetting` queued behind them.
      repairHasAttachmentsFlags().catch((err) =>
        console.error("[repair] has_attachments flags:", err),
      );
      repairMojibakeData().catch((err) =>
        console.error("[App] mojibake repair failed:", err),
      );
      import("./services/db/messages").then(({ purgeGhostDrafts }) =>
        purgeGhostDrafts()
          .catch((err) => console.error("[App] purgeGhostDrafts failed:", err))
          // After the ghost purge, so the attachments of the drafts it removed go too.
          .then(() => import("./services/db/draftAttachments"))
          .then(({ purgeOrphanDraftAttachments }) => purgeOrphanDraftAttachments())
          .catch((err) => console.error("[App] purgeOrphanDraftAttachments failed:", err)),
      );
      // Recover List-Unsubscribe headers on IMAP mail synced before the Rust
      // parser persisted them (header-only fetch, once per account).
      import("./services/unsubscribe/unsubscribeBackfill").then(
        ({ backfillUnsubscribeHeaders }) =>
          backfillUnsubscribeHeaders().catch((err) =>
            console.error("[unsubscribe] header backfill failed:", err),
          ),
      );
      // Clear leftover files materialized for attachment drag-out/open in a prior session.
      import("./services/attachments/attachmentActions").then(({ cleanupDragTemp }) =>
        cleanupDragTemp().catch(() => {}),
      );
    }

    init();

    return () => {
      stopBackgroundSync();
      stopSnoozeChecker();
      stopScheduledSendChecker();
      stopFollowUpChecker();
      stopCommitmentChecker();
      stopBundleChecker();
      stopCalendarReminderChecker();
      stopDbMaintenanceChecker();
      stopQueueProcessor();
      stopPreCacheManager();
      stopUpdateChecker();
      import("./services/ai/modelCatalog").then(({ stopModelCatalogChecker }) => stopModelCatalogChecker()).catch(() => {});
      stopEmbeddingBackfill();
      unregisterComposeShortcut();
      deepLinkCleanupRef.current?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- store setters are stable references
  }, []);

  // Listen for sync status updates
  useEffect(() => {
    const unsub = onSyncStatus((accountId, status, progress, error, storedCount, _flagChangedCount, unfetchableCount) => {
      const { setAccountSyncPhase, setAccountSyncHealth } = useUIStore.getState();
      if (status === "syncing") {
        setAccountSyncPhase(accountId, "syncing");
        if (progress) {
          if (progress.phase === "messages") {
            setSyncFailed(false);
            setSyncStatus(
              t("app.sync.messages", { current: progress.current, total: progress.total }),
            );
          } else if (progress.phase === "labels") {
            setSyncFailed(false);
            setSyncStatus(t("app.sync.labels"));
          } else if (progress.phase === "threads") {
            setSyncFailed(false);
            setSyncStatus(
              t("app.sync.threads", { current: progress.current, total: progress.total }),
            );
          }
        } else {
          setSyncFailed(false);
          setSyncStatus(t("app.sync.syncing"));
        }
      } else if (status === "done") {
        setAccountSyncPhase(accountId, "idle");
        // Record sync health so the UI can show freshness and warn if the server
        // withheld any message bodies (never silently incomplete).
        setAccountSyncHealth(accountId, {
          lastSyncedAt: Date.now(),
          unfetchableCount: unfetchableCount ?? 0,
          isStale: false,
        });
        // The sync pill is a single shared status shared by ALL accounts. With
        // several accounts on the 60s scheduler, a fast delta 'done' here must NOT
        // wipe the in-progress "Syncing: N/total" of a SLOW initial/full sync still
        // running on another account (e.g. a DavMail resync that fetches 25 msgs
        // every 10-20s) — that clobber left the progress counter invisible in the
        // gaps between its batches. Only touch the pill when no other account is
        // still syncing. (setAccountSyncPhase above already marked THIS one idle.)
        const anotherAccountSyncing = Object.entries(
          useUIStore.getState().accountSyncStatuses,
        ).some(([id, s]) => id !== accountId && s.phase === "syncing");
        if (!anotherAccountSyncing) {
          // Only show the "Sync complete" toast when something actually changed.
          // storedCount === undefined means Gmail or initial sync — always show it.
          // storedCount === 0 means idle delta sync — skip the toast to avoid noise every 60s.
          if (storedCount === undefined || storedCount > 0) {
            setSyncFailed(false);
            setSyncStatus(t("app.sync.complete"));
            setTimeout(() => setSyncStatus(null), 2_000);
          } else {
            setSyncStatus(null);
          }
        }
        // Always dispatch, regardless of storedCount/flagChangedCount: those counters
        // are sync-provider heuristics and can undercount (e.g. a message stored via a
        // repair/retry path outside the normal counted insert). Skipping this refresh
        // on a miscount left the sidebar badge and unread smart folders stale until the
        // next app restart even though the message was already in the DB.
        window.dispatchEvent(new Event("melo-sync-done"));
        updateBadgeCount();

        // Resume embedding backfill only when new messages arrived
        if ((storedCount === undefined || storedCount > 0) && !isEmbeddingBackfillRunning()) {
          runEmbeddingBackfill().catch(() => {});
        }

        // Categorize any uncategorized inbox threads (new arrivals or first run).
        // Runs whenever new messages were stored so delta-sync emails are immediately
        // classified instead of staying "Primary" until the next session restart.
        if (storedCount === undefined || storedCount > 0) {
          import("./services/categorization/backfillService")
            .then(({ backfillUncategorizedThreads }) =>
              backfillUncategorizedThreads(accountId),
            )
            .catch((err) => console.error("Backfill error:", err));
        }
      } else if (status === "error") {
        setAccountSyncPhase(accountId, "error", error);
        const acct = useAccountStore
          .getState()
          .accounts.find((a) => a.id === accountId);
        const acctLabel = acct ? acct.email : accountId;
        setSyncFailed(true);
        setSyncStatus(
          error
            ? t("app.sync.failedWithError", { account: acctLabel, error: formatSyncError(error) })
            : t("app.sync.failed", { account: acctLabel }),
        );
        // Still dispatch sync-done so the UI refreshes with any partially stored data
        window.dispatchEvent(new Event("melo-sync-done"));
        // Auto-clear the error after 8 seconds
        setTimeout(() => setSyncStatus(null), 8_000);
      }
    });
    return unsub;
  }, []);

  // Sync theme class to <html> element
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "dark") {
      root.classList.add("dark");
    } else if (theme === "light") {
      root.classList.remove("dark");
    } else {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const apply = async () => {
        if (mq.matches) {
          root.classList.add("dark");
        } else {
          root.classList.remove("dark");
        }
      };
      apply();
      mq.addEventListener("change", apply);
      return () => mq.removeEventListener("change", apply);
    }
  }, [theme]);

  // Sync font-scale class to <html> element
  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove(
      "font-scale-small",
      "font-scale-default",
      "font-scale-large",
      "font-scale-xlarge",
    );
    root.classList.add(`font-scale-${fontScale}`);
  }, [fontScale]);

  // Sync app font family to <html> element
  useEffect(() => {
    document.documentElement.style.setProperty("--app-font", FONT_FAMILY_STACKS[appFontFamily]);
  }, [appFontFamily]);

  // Sync background mode classes to <html> element
  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove("bg-aurora", "bg-spotlight");
    if (backgroundMode === "aurora") root.classList.add("bg-aurora");
    else if (backgroundMode === "spotlight") root.classList.add("bg-spotlight");
  }, [backgroundMode]);

  // Spotlight: track cursor position in CSS vars
  useEffect(() => {
    if (backgroundMode !== "spotlight") return;
    const handler = (e: MouseEvent) => {
      document.documentElement.style.setProperty("--mx", `${e.clientX}px`);
      document.documentElement.style.setProperty("--my", `${e.clientY}px`);
    };
    window.addEventListener("mousemove", handler);
    return () => window.removeEventListener("mousemove", handler);
  }, [backgroundMode]);

  // Apply color theme CSS custom properties to <html>
  useEffect(() => {
    const root = document.documentElement;

    const apply = () => {
      const themeData = getThemeById(colorTheme);
      const isDark =
        theme === "dark" ||
        (theme === "system" &&
          window.matchMedia("(prefers-color-scheme: dark)").matches);
      const colors = isDark ? themeData.dark : themeData.light;
      root.style.setProperty("--color-accent", colors.accent);
      root.style.setProperty("--color-accent-hover", colors.accentHover);
      root.style.setProperty("--color-accent-light", colors.accentLight);
      root.style.setProperty("--color-accent-lower-bar", colors.accentLowerBar);
      root.style.setProperty("--color-bg-selected", colors.bgSelected);
      root.style.setProperty("--color-sidebar-active", colors.sidebarActive);
    };

    apply();

    if (theme === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      mq.addEventListener("change", apply);
      return () => mq.removeEventListener("change", apply);
    }
  }, [colorTheme, theme]);

  const handleAddAccountSuccess = useCallback(async () => {
    setShowAddAccount(false);
    const dbAccounts = await getAllAccounts();
    const mapped = dbAccounts.map((a) => ({
      id: a.id,
      email: a.email,
      displayName: a.display_name,
      avatarUrl: a.avatar_url,
      isActive: a.is_active === 1,
      provider: a.provider,
      color: a.color ?? null,
      includeInGlobal: a.include_in_global !== 0,
      sortOrder: a.sort_order ?? 0,
      label: a.label ?? null,
      pecEnabled: a.pec_enabled === 1,
    }));
    useAccountStore.getState().setAccounts(mapped);

    // Re-initialize clients for the new account
    await initializeClients();

    const newest = mapped[mapped.length - 1];
    if (newest) {
      // Sync the new account immediately — before restarting the background
      // timer so it doesn't queue behind delta syncs for existing accounts.
      syncAccount(newest.id);

      // Fetch send-as aliases in the background (non-blocking, skip CalDAV-only accounts)
      if (newest.provider !== "caldav") {
        getGmailClient(newest.id)
          .then((client) => fetchSendAsAliases(client, newest.id))
          .catch((err) =>
            console.warn(
              `Failed to fetch send-as aliases for new account:`,
              err,
            ),
          );
      }
    }

    // Restart background sync for all accounts, but skip the immediate run
    // since we already triggered the new account's sync above.
    const activeIds = mapped.filter((a) => a.isActive).map((a) => a.id);
    startBackgroundSync(activeIds, true);
    startIdleForAccounts(activeIds).catch((e) =>
      console.warn("[imapIdle] start after account add failed:", e),
    );
  }, []);

  if (migrationError) {
    return <MigrationErrorScreen error={migrationError} />;
  }

  if (!initialized) {
    return (
      <div className="flex h-screen items-center justify-center bg-bg-primary">
        <div className="flex flex-col items-center gap-4">
          <div className="relative w-10 h-10">
            <div className="absolute inset-0 rounded-full border-2 border-accent/20" />
            <div className="absolute inset-0 rounded-full border-2 border-transparent border-t-accent animate-spin" />
          </div>
          <span className="text-xs text-text-tertiary animate-pulse">
            {t("app.loadingInbox")}
          </span>
          {startupSlow && (
            <span className="text-[11px] text-text-tertiary/70">
              {t("app.startupSlow", { stage: startupStage ?? "?" })}
            </span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-screen overflow-hidden text-text-primary">
      <OfflineBanner />
      <AiFailureBanner />
      <AccountReauthBanner />
      <ToastHost />
      <div className="animated-bg" aria-hidden="true" />
      <TitleBar />
      <div data-tauri-drag-region className={`flex flex-1 min-w-0 overflow-hidden cards:gap-2 cards:px-2 cards:pb-2 ${isMacPlatform ? "cards:pt-[32px]" : ""}`}>
        <DndProvider>
          <ErrorBoundary name="Sidebar">
            <Sidebar
              collapsed={sidebarCollapsed}
              onAddAccount={() => setShowAddAccount(true)}
            />
          </ErrorBoundary>
          <Outlet />
        </DndProvider>
      </div>

      {/* Sync status pill */}
      {syncStatus && (
        <div
          className={`fixed bottom-4 right-4 glass-panel text-white text-xs px-3.5 py-1.5 rounded-lg z-40 shadow-lg w-fit animate-[slideUp_200ms_ease-out,fadeIn_200ms_ease-out] ${
            syncFailed
              ? "bg-danger/90"
              : ""
          }`}
          style={syncFailed ? undefined : { backgroundColor: "color-mix(in srgb, var(--color-accent-lower-bar) 90%, transparent)" }}
        >
          {syncStatus}
        </div>
      )}

      {showAddAccount && (
        <AddAccount
          onClose={() => setShowAddAccount(false)}
          onSuccess={handleAddAccountSuccess}
        />
      )}

      <UndoSendToast />
      <UpdateToast />
      <CalendarReminderToast />
      <ErrorBoundary name="CommandPalette">
        <CommandPalette
          isOpen={showCommandPalette}
          onClose={() => setShowCommandPalette(false)}
        />
      </ErrorBoundary>
      <ShortcutsHelp
        isOpen={showShortcutsHelp}
        onClose={() => setShowShortcutsHelp(false)}
      />
      <ErrorBoundary name="AskInbox">
        <AskInbox
          isOpen={showAskInbox}
          onClose={() => setShowAskInbox(false)}
        />
      </ErrorBoundary>
      <ContextMenuPortal />
      <MoveToFolderDialog
        isOpen={moveToFolderState.open}
        threadIds={moveToFolderState.threadIds}
        onClose={() => setMoveToFolderState({ open: false, threadIds: [] })}
      />
      {localFilePreview && (
        <LocalFilePreview
          file={localFilePreview}
          onClose={() => setLocalFilePreview(null)}
        />
      )}
    </div>
  );
}
