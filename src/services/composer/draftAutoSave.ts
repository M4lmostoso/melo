import { useComposerStore, type ComposerAttachment } from "@/stores/composerStore";
import { tombstoneImapDraft } from "@/services/emailActions";
import { buildRawEmail } from "@/utils/emailBuilder";
import { useAccountStore } from "@/stores/accountStore";
import { getSetting, setSetting, deleteSetting } from "@/services/db/settings";

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let localDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let serverDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let unsubscribe: (() => void) | null = null;
let currentAccountId: string | null = null;
let isDiscarding = false;
let isSaveLocalInFlight = false;
let isSaveServerInFlight = false;
let serverSavePromise: Promise<void> | null = null;
let openTime: number = 0;
let lastPersistenceKey: string | null = null;

// IMAP two-tier: tracks the currently-appended server UID.
// Null means no server draft exists yet (or this is a Gmail account).
let currentServerUid: number | null = null;
let currentServerFolder: string | null = null;

// Whether the current account uses IMAP (vs Gmail API).
// Set once in startAutoSave and reset in stopAutoSave.
let isImap = false;

// Draft that was APPENDed to the IMAP server and pre-tombstoned (local DB cleaned)
// but never EXPUNGEd, because isDiscarding was true when saveServer() completed.
// Composer reads this after waitForSave() and schedules the server EXPUNGE.
let preTombstonedDraftId: string | null = null;

// RFC Message-ID of the raw an in-flight saveServer() is currently APPENDing.
// Set right before the network call, cleared when it settles. Needed because a
// large APPEND (big attachments) outlives both the composer's 2s waitForSave cap
// and the undo window: the composer window closes with the promise still pending,
// but the Rust-side APPEND completes anyway — the copy lands in the server Drafts
// folder with no tombstone and no kill entry, and the next sync re-imports it as
// a phantom draft. killInFlightServerAppend() records it in the kill-list while
// this window is still alive so the sync sweep removes it when it resurfaces.
let inFlightAppendMsgId: string | null = null;

// The attachments array last written to local_drafts for this session's draft
// row. saveLocal only rewrites the cache when the store's array changes (the
// content can be MBs). Null = nothing written yet this session.
let lastSavedAttachments: ComposerAttachment[] | null = null;

const LOCAL_DEBOUNCE_MS = 3000;
const SERVER_DEBOUNCE_MS = 18000; // 18 seconds
const OPEN_COOLDOWN_MS = 2000;

// ---------------------------------------------------------------------------
// Public getters for Composer.tsx
// ---------------------------------------------------------------------------

/**
 * Returns a draft ID that was APPENDed to the IMAP server and pre-tombstoned
 * (local DB cleaned) while discarding, but never EXPUNGEd from the server.
 * Composer reads this after waitForSave() to issue the server EXPUNGE.
 * Resets to null on the next startAutoSave() call.
 */
export function getPreTombstonedDraftId(): string | null {
  return preTombstonedDraftId;
}

/**
 * Returns the IMAP UID-based draft ID of the current server-side draft,
 * or null if no server draft has been appended yet (IMAP) or not applicable (Gmail).
 * The composer window uses this to tombstone the server draft before closing.
 */
export function getServerDraftId(): string | null {
  if (!currentAccountId || currentServerUid === null || !currentServerFolder) return null;
  return `imap-${currentAccountId}-${currentServerFolder}-${currentServerUid}`;
}

/**
 * Returns the active draft ID to use for cleanup on send/discard:
 * - IMAP: the server UID-based ID (if a server draft exists)
 * - Gmail: composerStore.draftId (the Gmail draft API ID)
 */
export function getActiveDraftId(): string | null {
  const serverDraftId = getServerDraftId();
  if (serverDraftId) return serverDraftId;
  return useComposerStore.getState().draftId;
}

/** Returns true while a discard is in progress. */
export function getIsDiscarding(): boolean {
  return isDiscarding;
}

// ---------------------------------------------------------------------------
// IMAP Tier 1: local SQLite UPSERT (stable UUID)
// ---------------------------------------------------------------------------

async function saveLocal(): Promise<void> {
  if (isDiscarding || isSaveLocalInFlight) return;
  if (openTime && Date.now() - openTime < OPEN_COOLDOWN_MS) return;

  isSaveLocalInFlight = true;
  const state = useComposerStore.getState();
  const accountId = currentAccountId;
  const localId = state.localDraftId;

  try {
    if (!state.isOpen || !accountId || !localId || !state.bodyHtml) return;

    const accounts = useAccountStore.getState().accounts;
    const account = accounts.find((a) => a.id === accountId);
    if (!account) return;

    state.setIsSaving(true);

    const now = Date.now();
    // For new drafts, use localId as the thread ID so the thread is stable too.
    const effectiveThreadId = state.threadId ?? localId;

    const [
      { upsertMessage },
      { upsertThread, getThreadLabelIds, setThreadLabels },
    ] = await Promise.all([
      import("@/services/db/messages"),
      import("@/services/db/threads"),
    ]);

    // For reply drafts the original thread already exists — don't modify it
    // (keeps is_read, snippet, messageCount and sort position intact).
    // For brand-new drafts create the thread row, always read (you authored it).
    if (!state.threadId) {
      await upsertThread({
        id: effectiveThreadId,
        accountId,
        subject: state.subject || null,
        snippet: "",
        lastMessageAt: now,
        messageCount: 1,
        isRead: true,
        isStarred: false,
        isImportant: false,
        hasAttachments: state.attachments.length > 0,
      });
    }

    const existingLabels = await getThreadLabelIds(accountId, effectiveThreadId);
    if (!existingLabels.includes("DRAFT")) {
      await setThreadLabels(accountId, effectiveThreadId, [...existingLabels, "DRAFT"]);
    }

    // UPSERT the stable UUID row — always the same row for this composer session
    await upsertMessage({
      id: localId,
      accountId,
      threadId: effectiveThreadId,
      fromAddress: account.email,
      fromName: account.displayName ?? null,
      toAddresses: state.to.join(", ") || "",
      ccAddresses: state.cc.length > 0 ? state.cc.join(", ") : null,
      bccAddresses: null,
      replyTo: null,
      subject: state.subject || null,
      snippet: "",
      date: now,
      isRead: true, // you authored it — an unread draft row inflates unread counts
      isStarred: false,
      bodyHtml: state.bodyHtml,
      bodyText: null,
      rawSize: state.bodyHtml.length,
      internalDate: now,
      isDraft: true,
      // Mirror any existing server coords so resolveGrouped can find the draft by UID
      imapUid: currentServerUid ?? undefined,
      imapFolder: currentServerFolder ?? undefined,
    });

    // The row above holds the body only; keep the attachments next to it so a
    // draft reopened from Drafts gets them back (the server copy may not exist
    // yet, or may predate them). Skipped while the array is unchanged.
    if (state.attachments !== lastSavedAttachments) {
      const attachments = state.attachments;
      const { saveDraftAttachments } = await import("@/services/db/draftAttachments");
      await saveDraftAttachments(accountId, localId, attachments);
      lastSavedAttachments = attachments;
    }

    // If a server-side draft existed before this session (opening existing draft),
    // the old UID-based row must be removed so the user sees no duplicates.
    if (currentServerUid !== null && currentServerFolder !== null) {
      const oldDraftId = `imap-${accountId}-${currentServerFolder}-${currentServerUid}`;
      if (oldDraftId !== localId) {
        const { getDb } = await import("@/services/db/connection");
        const db = await getDb();
        await db.execute(
          "DELETE FROM message_embeddings WHERE account_id=$1 AND message_id=$2",
          [accountId, oldDraftId],
        );
        await db.execute(
          "DELETE FROM messages WHERE account_id=$1 AND id=$2",
          [accountId, oldDraftId],
        );
      }
    }

    // Pin the thread ID in store for new-draft sessions
    if (!state.threadId && !isDiscarding) {
      useComposerStore.setState({ threadId: localId });
    }

    if (!isDiscarding) {
      state.setLastSavedAt(Date.now());
      const key = `v_draft_${accountId}_${state.threadId ?? localId}`;
      lastPersistenceKey = key;
      await setSetting(key, localId);
    }
  } catch (err) {
    console.error("[draftAutoSave] Local save failed:", err);
  } finally {
    isSaveLocalInFlight = false;
    state.setIsSaving(false);
  }
}

// ---------------------------------------------------------------------------
// IMAP Tier 2: server APPEND (heavy debounce)
// ---------------------------------------------------------------------------

async function saveServer(): Promise<void> {
  if (isDiscarding || isSaveServerInFlight) return;

  const accountId = currentAccountId;
  const state = useComposerStore.getState();
  const localId = state.localDraftId;

  if (!state.isOpen || !accountId || !localId || !state.bodyHtml) return;

  isSaveServerInFlight = true;

  try {
    let htmlBody = state.bodyHtml;
    if (state.quotedHtml) htmlBody = `${htmlBody}${state.quotedHtml}`;

    const accounts = useAccountStore.getState().accounts;
    const account = accounts.find((a) => a.id === accountId);
    if (!account) return;

    const raw = buildRawEmail({
      from: account.email,
      to: state.to.length > 0 ? state.to : [""],
      subject: state.subject,
      htmlBody,
      threadId: state.threadId ?? undefined,
      attachments:
        state.attachments.length > 0
          ? state.attachments.map((a) => ({
              filename: a.filename,
              mimeType: a.mimeType,
              content: a.content,
            }))
          : undefined,
    });

    const { getEmailProvider } = await import("@/services/email/providerFactory");
    const provider = await getEmailProvider(accountId);

    // Use localId as thread so the provider attaches the server draft to the same thread
    const effectiveThreadId = state.threadId ?? localId;
    const currentSrvId = getServerDraftId();

    // Remember the Message-ID embedded in the raw we're about to APPEND, keyed by
    // the resulting draftId. When this copy is later deleted (send, discard, or
    // replacement by the next autosave), tombstoneImapDraft/deleteDraft write it to
    // the draft kill-list — so if the server renumbered the copy's UID (DavMail)
    // and the UID-targeted EXPUNGE missed it, the sync sweep still removes the
    // re-imported phantom by Message-ID.
    const { registerAppendedDraftMsgId, extractRfcMessageId } = await import(
      "@/services/db/draftKillList"
    );
    const appendedMsgId = extractRfcMessageId(raw);
    inFlightAppendMsgId = appendedMsgId;

    let newDraftId: string;
    if (currentSrvId === null) {
      const result = await provider.createDraft(raw, effectiveThreadId);
      newDraftId = result.draftId;
    } else {
      const result = await provider.updateDraft(currentSrvId, raw, effectiveThreadId);
      newDraftId = result.draftId;
    }
    registerAppendedDraftMsgId(newDraftId, appendedMsgId);

    // If a discard arrived while the IMAP APPEND was in-flight, pre-tombstone the new UID.
    // Record the draft ID so Composer can EXPUNGE it from the server after waitForSave().
    if (isDiscarding) {
      await tombstoneImapDraft(accountId, newDraftId).catch(() => {});
      preTombstonedDraftId = newDraftId;
      return;
    }

    // Parse new UID from the returned draftId ("imap-{accountId}-{folder}-{uid}")
    const prefix = `imap-${accountId}-`;
    if (newDraftId.startsWith(prefix)) {
      const remainder = newDraftId.slice(prefix.length);
      const lastDash = remainder.lastIndexOf("-");
      if (lastDash !== -1) {
        const folder = remainder.slice(0, lastDash);
        const uid = parseInt(remainder.slice(lastDash + 1), 10);
        if (folder && !isNaN(uid)) {
          const { getDb } = await import("@/services/db/connection");
          const db = await getDb();

          // Delete the UID-based row created by provider.saveDraftLocally
          // (we keep only the stable UUID row)
          await db.execute(
            "DELETE FROM message_embeddings WHERE account_id=$1 AND message_id=$2",
            [accountId, newDraftId],
          );
          await db.execute(
            "DELETE FROM messages WHERE account_id=$1 AND id=$2",
            [accountId, newDraftId],
          );

          // Stamp the stable UUID row with the fresh server coordinates
          await db.execute(
            "UPDATE messages SET imap_uid=$1, imap_folder=$2 WHERE account_id=$3 AND id=$4",
            [uid, folder, accountId, localId],
          );

          currentServerUid = uid;
          currentServerFolder = folder;
        }
      }
    }
  } catch (err) {
    console.error("[draftAutoSave] Server save failed:", err);
  } finally {
    isSaveServerInFlight = false;
    inFlightAppendMsgId = null;
  }
}

// ---------------------------------------------------------------------------
// Gmail path (unchanged from previous architecture)
// ---------------------------------------------------------------------------

async function saveGmail(): Promise<void> {
  if (isDiscarding || isSaveLocalInFlight) return;
  if (openTime && Date.now() - openTime < OPEN_COOLDOWN_MS) return;

  isSaveLocalInFlight = true;
  const state = useComposerStore.getState();
  const accountId = currentAccountId;

  try {
    if (!state.isOpen || !accountId) return;

    const accounts = useAccountStore.getState().accounts;
    const account = accounts.find((a) => a.id === accountId);
    if (!account) return;

    if (!state.bodyHtml) return;
    if (isDiscarding) return;

    state.setIsSaving(true);

    let htmlBody = state.bodyHtml;
    if (state.quotedHtml) htmlBody = `${htmlBody}${state.quotedHtml}`;

    const raw = buildRawEmail({
      from: account.email,
      to: state.to.length > 0 ? state.to : [""],
      subject: state.subject,
      htmlBody,
      threadId: state.threadId ?? undefined,
      attachments:
        state.attachments.length > 0
          ? state.attachments.map((a) => ({
              filename: a.filename,
              mimeType: a.mimeType,
              content: a.content,
            }))
          : undefined,
    });

    const { createDraft: createDraftAction, updateDraft: updateDraftAction } =
      await import("@/services/emailActions");

    const key = getPersistenceKey(accountId);
    lastPersistenceKey = key;

    const adopt = async (draftId: string, threadId: string | undefined, knownId: string | null) => {
      if (isDiscarding) return;
      if (draftId !== state.draftId) state.setDraftId(draftId);
      if (draftId !== knownId || !state.draftId) await setSetting(key, draftId);
      if (threadId && !useComposerStore.getState().threadId) {
        useComposerStore.setState({ threadId });
      }
    };

    // The draft id to update: the one this session already holds, else the one a
    // previous session persisted for this thread. The persisted id can be dead —
    // the draft was sent, deleted in Gmail, or the key outlived its composer — and
    // Gmail answers 404. updateDraft reports that as success:false (it does not
    // throw), and the old code adopted the dead id anyway: every later autosave
    // went to the same missing draft, 145 failures in one afternoon, while the
    // composer kept showing "Draft saved". The text lived only in memory and was
    // gone at the next restart. A rejected update therefore falls through to a
    // fresh createDraft — a stray duplicate is recoverable, a lost draft is not.
    const knownId = state.draftId ?? (await getSetting(key));
    let saved = false;

    if (knownId) {
      if (isDiscarding) return;
      const result = await updateDraftAction(accountId, knownId, raw, state.threadId ?? undefined);
      if (result.success) {
        saved = true;
        const data = result.data as { draftId?: string; threadId?: string } | undefined;
        await adopt(data?.draftId ?? knownId, data?.threadId, knownId);
      } else {
        console.warn(
          `[draftAutoSave] Gmail draft ${knownId} rejected (${result.error ?? "unknown"}) — creating a new draft`,
        );
        if (state.draftId === knownId) state.setDraftId(null);
      }
    }

    if (!saved) {
      if (isDiscarding) return;
      const result = await createDraftAction(accountId, raw, state.threadId ?? undefined);
      if (!result.success) throw new Error(result.error ?? "createDraft failed");
      const data = result.data as { draftId?: string; threadId?: string } | undefined;
      if (data?.draftId) await adopt(data.draftId, data.threadId, knownId);
    }

    if (!isDiscarding) state.setLastSavedAt(Date.now());
  } catch (err) {
    console.error("[draftAutoSave] Gmail save failed:", err);
    // Never leave an earlier "Draft saved" on screen over a save that failed.
    if (!isDiscarding) state.setLastSavedAt(null);
  } finally {
    isSaveLocalInFlight = false;
    state.setIsSaving(false);
  }
}

// Keyed by the composer session (localDraftId, a fresh UUID per openComposer), not by
// thread: a thread- or "new"-keyed id outlived its composer whenever the window died
// without stopAutoSave (restart, crash), and the next composer on that thread — or ANY
// next new message — adopted it. Dead, it 404'd every save; alive, the new composer
// silently overwrote someone else's parked draft. Reopening a parked draft never needed
// this key: EmailList resolves its real id via listDrafts and passes it as draftId.
function getPersistenceKey(accountId: string): string {
  const state = useComposerStore.getState();
  return `v_draft_${accountId}_${state.localDraftId ?? state.threadId ?? "new"}`;
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

function scheduleLocalSave(): void {
  if (localDebounceTimer) clearTimeout(localDebounceTimer);
  localDebounceTimer = setTimeout(() => {
    localDebounceTimer = null;
    if (!isSaveLocalInFlight) {
      void saveLocal();
    }
  }, LOCAL_DEBOUNCE_MS);
}

function scheduleServerSave(): void {
  if (serverDebounceTimer) clearTimeout(serverDebounceTimer);
  serverDebounceTimer = setTimeout(() => {
    serverDebounceTimer = null;
    if (!isSaveServerInFlight) {
      serverSavePromise = saveServer().finally(() => {
        serverSavePromise = null;
      });
    }
  }, SERVER_DEBOUNCE_MS);
}

function scheduleGmailSave(): void {
  if (localDebounceTimer) clearTimeout(localDebounceTimer);
  localDebounceTimer = setTimeout(() => {
    localDebounceTimer = null;
    if (!isSaveLocalInFlight) {
      serverSavePromise = saveGmail().finally(() => {
        serverSavePromise = null;
      });
    }
  }, LOCAL_DEBOUNCE_MS);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Save the draft immediately, cancelling any pending debounces.
 * Call this before stopAutoSave so currentAccountId is still set.
 */
export async function saveNow(): Promise<void> {
  if (localDebounceTimer) {
    clearTimeout(localDebounceTimer);
    localDebounceTimer = null;
  }
  if (serverDebounceTimer) {
    clearTimeout(serverDebounceTimer);
    serverDebounceTimer = null;
  }
  if (isImap) {
    await saveLocal();
    await saveServer();
  } else {
    await saveGmail();
  }
}

/**
 * Signal that the composer is being discarded. Stops all timers and the
 * Zustand subscription immediately so no new saves are triggered.
 * The in-flight server save (if any) will see isDiscarding=true and
 * pre-tombstone the new UID instead of committing it.
 */
export function startDiscard(): void {
  isDiscarding = true;
  if (localDebounceTimer) {
    clearTimeout(localDebounceTimer);
    localDebounceTimer = null;
  }
  if (serverDebounceTimer) {
    clearTimeout(serverDebounceTimer);
    serverDebounceTimer = null;
  }
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
}

/**
 * The user undid a send: the composer is about to close and the draft stays in
 * Drafts. Send called startDiscard(), so the last edits — attachments included —
 * may never have reached the local draft row. Lift the discard and write the
 * local tier once more (IMAP; a Gmail draft is saved whole by its own autosave).
 * The server tier is left alone: this window closes right after, and the draft
 * is APPENDed again the next time it is opened and edited.
 */
export async function saveLocalAfterUndo(): Promise<void> {
  if (!isImap || !currentAccountId) return;
  isDiscarding = false;
  openTime = 0; // the open cooldown must not swallow this save
  if (isSaveLocalInFlight) return;
  await saveLocal();
}

/**
 * Wait for any in-flight server save to finish.
 * Call after startDiscard() so the save sees isDiscarding=true and
 * pre-tombstones any newly appended IMAP UID before returning.
 */
export async function waitForSave(): Promise<void> {
  if (serverSavePromise) await serverSavePromise;
}

/**
 * If a server APPEND is still in-flight after the capped waitForSave race
 * (large draft — the upload outlived the 2s cap), record its Message-ID in the
 * draft kill-list NOW, while this window's JS context is still alive. The window
 * may close before the APPEND's continuation can pre-tombstone the new UID, but
 * the Rust-side APPEND completes regardless, leaving an untracked copy in the
 * server Drafts folder. With the kill entry persisted up-front, sweepKilledDrafts
 * removes the phantom (locally and from the server at its then-current UID) as
 * soon as a sync re-imports it.
 *
 * Only call after startDiscard(): the entry marks a copy this session has
 * deliberately doomed. Idempotent with the pre-tombstone path — if the APPEND
 * completes while this window is still alive, tombstoneImapDraft records the
 * same Message-ID again (INSERT OR REPLACE). No-op when nothing is in flight.
 */
export async function killInFlightServerAppend(accountId: string): Promise<void> {
  if (!isSaveServerInFlight || !inFlightAppendMsgId) return;
  try {
    const { recordDraftKill } = await import("@/services/db/draftKillList");
    await recordDraftKill(accountId, inFlightAppendMsgId);
  } catch (err) {
    console.warn("[draftAutoSave] in-flight append kill record failed:", err);
  }
}

/**
 * Delete a locally-stored IMAP draft row (stable UUID) when the user discards
 * before the 18-second server debounce fires (so no server draft exists yet).
 * Also cleans up the thread if no other messages remain.
 */
export async function deleteLocalImapDraft(
  accountId: string,
  localDraftId: string,
): Promise<void> {
  try {
    const { getDb } = await import("@/services/db/connection");
    const db = await getDb();
    const rows = await db.select<{ thread_id: string }[]>(
      "SELECT thread_id FROM messages WHERE account_id=$1 AND id=$2",
      [accountId, localDraftId],
    );
    if (rows.length === 0) return;
    const threadId = rows[0]!.thread_id;

    await db.execute(
      "DELETE FROM messages WHERE account_id=$1 AND id=$2",
      [accountId, localDraftId],
    );
    const { deleteDraftAttachments } = await import("@/services/db/draftAttachments");
    await deleteDraftAttachments([localDraftId]).catch(() => {});

    const remaining = await db.select<{ id: string }[]>(
      "SELECT id FROM messages WHERE account_id=$1 AND thread_id=$2 LIMIT 1",
      [accountId, threadId],
    );
    if (remaining.length === 0) {
      await db.execute(
        "DELETE FROM thread_labels WHERE account_id=$1 AND thread_id=$2",
        [accountId, threadId],
      );
      await db.execute(
        "DELETE FROM threads WHERE account_id=$1 AND id=$2",
        [accountId, threadId],
      );
    } else {
      // Reply draft: keep the original thread messages, just remove DRAFT label
      await db.execute(
        "DELETE FROM thread_labels WHERE account_id=$1 AND thread_id=$2 AND label_id='DRAFT'",
        [accountId, threadId],
      );
      // The draft row had bumped the thread's last_message_at/snippet while it
      // existed. Without this recompute the thread keeps the (now deleted)
      // draft's date and preview text: the list shows a message the thread view
      // cannot display, and the user reads it as a lost mail.
      const { recalculateThreadStats } = await import("@/services/db/threads");
      await recalculateThreadStats(accountId, threadId).catch(() => {});
    }
  } catch (err) {
    console.warn("[draftAutoSave] deleteLocalImapDraft failed:", err);
  }
}

/**
 * Discard the draft that has already been persisted to the CURRENT account.
 * Call this when the user switches the composer to a different account mid-draft.
 *
 * Without it, the draft saved to the old account (IMAP server APPEND + local rows,
 * or the Gmail draft) is orphaned: it lingers in the old account's Drafts folder
 * and the next background sync re-imports the server copy as a ghost that appears
 * to "reproduce". This flushes any in-flight server save first (so a freshly
 * appended UID is captured and removed too), then EXPUNGEs the server draft and
 * deletes the local rows for the account we're leaving.
 */
export async function discardCurrentAccountDraft(): Promise<void> {
  const accountId = currentAccountId;
  if (!accountId) return;
  const wasImap = isImap;

  // Stop timers + subscription and let any in-flight server APPEND finish so we
  // can capture (and clean up) a UID that may have just been created.
  startDiscard();
  await waitForSave();

  const state = useComposerStore.getState();
  const localId = state.localDraftId;
  const gmailDraftId = state.draftId;
  const serverDraftId = getServerDraftId();
  const pendingServerId =
    preTombstonedDraftId && preTombstonedDraftId.startsWith(`imap-${accountId}-`)
      ? preTombstonedDraftId
      : null;

  try {
    const { deleteDraft: deleteDraftAction } = await import("@/services/emailActions");
    if (wasImap) {
      // EXPUNGE the server draft (APPEND) + its UID-based local row from the old account.
      const srvId = serverDraftId ?? pendingServerId;
      if (srvId) {
        await deleteDraftAction(accountId, srvId, state.threadId ?? undefined).catch(() => {});
      }
      // Remove the stable UUID local row (+ thread DRAFT cleanup).
      if (localId) {
        await deleteLocalImapDraft(accountId, localId);
      }
    } else if (gmailDraftId) {
      await deleteDraftAction(accountId, gmailDraftId, state.threadId ?? undefined).catch(() => {});
    }
  } catch (err) {
    console.warn("[draftAutoSave] discardCurrentAccountDraft failed:", err);
  } finally {
    // Reset tracking so the next startAutoSave() begins a clean session.
    currentServerUid = null;
    currentServerFolder = null;
    preTombstonedDraftId = null;
  }
}

/**
 * Start watching composerStore changes and auto-saving drafts.
 * For IMAP: two-tier (local SQLite every 3s + server APPEND every 18s).
 * For Gmail: existing single-tier (provider-based, 3s debounce).
 */
export function startAutoSave(accountId: string): void {
  isDiscarding = false;
  lastSavedAttachments = null;
  isSaveLocalInFlight = false;
  isSaveServerInFlight = false;
  preTombstonedDraftId = null;
  stopAutoSave();
  currentAccountId = accountId;
  lastPersistenceKey = null;
  openTime = Date.now();

  // Detect account type
  const account = useAccountStore.getState().accounts.find((a) => a.id === accountId);
  isImap = !!account && account.provider !== "gmail_api";

  // If opening an existing IMAP draft (draftId is set), initialize server UID tracking
  // so the first saveServer() call does updateDraft instead of createDraft.
  if (isImap) {
    currentServerUid = null;
    currentServerFolder = null;
    const existingDraftId = useComposerStore.getState().draftId;
    if (existingDraftId && existingDraftId.startsWith(`imap-${accountId}-`)) {
      const prefix = `imap-${accountId}-`;
      const remainder = existingDraftId.slice(prefix.length);
      const lastDash = remainder.lastIndexOf("-");
      if (lastDash !== -1) {
        const folder = remainder.slice(0, lastDash);
        const uid = parseInt(remainder.slice(lastDash + 1), 10);
        if (folder && !isNaN(uid)) {
          currentServerUid = uid;
          currentServerFolder = folder;
        }
      }
    }
  }

  unsubscribe = useComposerStore.subscribe((state, prevState) => {
    if (!state.isOpen) return;
    if (
      state.bodyHtml !== prevState.bodyHtml ||
      state.subject !== prevState.subject ||
      state.to !== prevState.to ||
      state.cc !== prevState.cc ||
      state.bcc !== prevState.bcc ||
      state.attachments !== prevState.attachments
    ) {
      if (isImap) {
        scheduleLocalSave();
        scheduleServerSave();
      } else {
        scheduleGmailSave();
      }
    }
  });

  // If the composer opens with pre-filled body (e.g. expand from inline reply),
  // the subscription misses the "" → content transition that already happened.
  const initialState = useComposerStore.getState();
  if (initialState.isOpen && initialState.bodyHtml) {
    openTime = 0; // bypass cooldown: user already typed in the inline editor
    if (isImap) {
      scheduleLocalSave();
    } else {
      scheduleGmailSave();
    }
  }
}

/**
 * Stop auto-saving and clean up persistence key.
 */
export function stopAutoSave(): void {
  if (localDebounceTimer) {
    clearTimeout(localDebounceTimer);
    localDebounceTimer = null;
  }
  if (serverDebounceTimer) {
    clearTimeout(serverDebounceTimer);
    serverDebounceTimer = null;
  }
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  // Delete the persistence key only when the composer is fully closed —
  // not on HMR or temporary unmounts.
  if (lastPersistenceKey && !useComposerStore.getState().isOpen) {
    void deleteSetting(lastPersistenceKey);
  }
  currentAccountId = null;
  lastPersistenceKey = null;
  // Keep isDiscarding and serverSavePromise alive: a discard may have an
  // in-flight IMAP save that still needs to pre-tombstone before resolving.
  // They are reset by the next startAutoSave() call.
}
