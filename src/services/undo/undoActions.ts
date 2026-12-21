import { restoreAutoTasksForUntrashedThread } from "@/services/db/tasks";
import { getDb, executeAtomicBatch, type AtomicStatement } from "@/services/db/connection";
import { getSetting } from "@/services/db/settings";
import { cancelUndoOperation } from "@/services/db/pendingOperations";
import { useToastStore } from "@/stores/toastStore";
import { updateBadgeCount } from "@/services/badgeManager";
import { t } from "@/i18n";

/**
 * Undo for mailbox actions (archive, trash, spam, move, label, read state).
 *
 * The action is applied locally at once (optimistic UI + local DB), but the
 * server operation waits in pending_operations with status 'undo' for the undo
 * window. Undo deletes that row before it leaves and puts back the thread's
 * local state from a snapshot taken just before the action — the server never
 * sees an inverse operation, so no IMAP UID changes, no tombstones, no DavMail
 * renumbering. When the window closes the row is claimed (CAS) and executed; if
 * this window dies first, the queue processor promotes it after deadline+grace.
 */

export const UNDO_WINDOW_SETTING = "undo_action_seconds";
const DEFAULT_UNDO_SECONDS = 5;

export interface ThreadSnapshot {
  accountId: string;
  threadId: string;
  thread: {
    is_read: number;
    is_starred: number;
    is_snoozed: number;
    snooze_until: number | null;
    snooze_since: number | null;
    snooze_until_reply: number;
  } | null;
  labels: string[];
  messages: {
    id: string;
    is_read: number;
    is_starred: number;
    is_trashed: number;
    gmail_label_ids: string | null;
  }[];
}

export interface UndoEntry {
  opId: string;
  snapshot: ThreadSnapshot;
}

/** Collects the deferred operations of one user gesture (one toast, one Undo). */
export interface UndoBatch {
  entries: UndoEntry[];
  /** Window length read once per gesture; 0 = undo disabled. */
  delaySeconds: number | null;
}

export function createUndoBatch(): UndoBatch {
  return { entries: [], delaySeconds: null };
}

/** Seconds actions wait before reaching the server. 0 disables undo. */
export async function getUndoWindowSeconds(): Promise<number> {
  const raw = await getSetting(UNDO_WINDOW_SETTING).catch(() => null);
  if (raw === null || raw === undefined || raw === "") return DEFAULT_UNDO_SECONDS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 60) : DEFAULT_UNDO_SECONDS;
}

export async function resolveBatchDelay(batch: UndoBatch): Promise<number> {
  if (batch.delaySeconds === null) batch.delaySeconds = await getUndoWindowSeconds();
  return batch.delaySeconds;
}

// ---------------------------------------------------------------------------
// Snapshot / restore of a thread's local state
// ---------------------------------------------------------------------------

/** Everything applyLocalDbUpdate can change for the undoable action types. */
export async function snapshotThread(accountId: string, threadId: string): Promise<ThreadSnapshot> {
  const db = await getDb();
  const threads = await db.select<NonNullable<ThreadSnapshot["thread"]>[]>(
    `SELECT is_read, is_starred, is_snoozed, snooze_until, snooze_since, snooze_until_reply
     FROM threads WHERE account_id = $1 AND id = $2`,
    [accountId, threadId],
  );
  const labels = await db.select<{ label_id: string }[]>(
    "SELECT label_id FROM thread_labels WHERE account_id = $1 AND thread_id = $2",
    [accountId, threadId],
  );
  const messages = await db.select<ThreadSnapshot["messages"]>(
    `SELECT id, is_read, is_starred, is_trashed, gmail_label_ids
     FROM messages WHERE account_id = $1 AND thread_id = $2`,
    [accountId, threadId],
  );
  return {
    accountId,
    threadId,
    thread: threads[0] ?? null,
    labels: labels.map((l) => l.label_id),
    messages,
  };
}

/**
 * Put a thread back as it was in the snapshot, in ONE transaction. The thread
 * row goes first: the snooze-hold trigger turns an INBOX insert into SNOOZED
 * while is_snoozed = 1, so the snooze state must already be the restored one
 * when the labels are written back.
 */
export function buildRestoreStatements(s: ThreadSnapshot): AtomicStatement[] {
  const out: AtomicStatement[] = [];
  if (s.thread) {
    out.push({
      sql: `UPDATE threads SET is_read = ?3, is_starred = ?4, is_snoozed = ?5, snooze_until = ?6,
              snooze_since = ?7, snooze_until_reply = ?8
            WHERE account_id = ?1 AND id = ?2`,
      params: [
        s.accountId, s.threadId, s.thread.is_read, s.thread.is_starred, s.thread.is_snoozed,
        s.thread.snooze_until, s.thread.snooze_since, s.thread.snooze_until_reply,
      ],
    });
  }
  out.push({
    sql: "DELETE FROM thread_labels WHERE account_id = ?1 AND thread_id = ?2",
    params: [s.accountId, s.threadId],
  });
  for (const label of s.labels) {
    out.push({
      sql: "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES (?1, ?2, ?3)",
      params: [s.accountId, s.threadId, label],
    });
  }
  for (const m of s.messages) {
    out.push({
      sql: `UPDATE messages SET is_read = ?3, is_starred = ?4, is_trashed = ?5, gmail_label_ids = ?6
            WHERE account_id = ?1 AND id = ?2`,
      params: [s.accountId, m.id, m.is_read, m.is_starred, m.is_trashed, m.gmail_label_ids],
    });
  }
  return out;
}

export async function restoreThreadSnapshot(s: ThreadSnapshot): Promise<void> {
  await executeAtomicBatch(buildRestoreStatements(s));
  // Undoing a trash brings back the auto tasks the trash soft-deleted. Outside
  // the batch on purpose: a task failure must never block putting the mail back.
  if (!s.labels.includes("TRASH")) {
    await restoreAutoTasksForUntrashedThread(s.accountId, s.threadId).catch((err) =>
      console.warn("[undo] auto tasks not restored:", err),
    );
  }
}

// ---------------------------------------------------------------------------
// Live batches: toast, timer, Undo, Z
// ---------------------------------------------------------------------------

interface LiveBatch {
  batch: UndoBatch;
  toastId: string;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
}

const live: LiveBatch[] = [];

function takeLive(rec: LiveBatch): boolean {
  if (rec.settled) return false;
  rec.settled = true;
  clearTimeout(rec.timer);
  const i = live.indexOf(rec);
  if (i !== -1) live.splice(i, 1);
  useToastStore.getState().dismissToast(rec.toastId);
  return true;
}

async function expire(rec: LiveBatch): Promise<void> {
  if (!takeLive(rec)) return;
  // Dynamic import: queueProcessor → emailActions → this module.
  const { runExpiredUndoOperation } = await import("@/services/queue/queueProcessor");
  for (const entry of rec.batch.entries) {
    await runExpiredUndoOperation(entry.opId).catch((err) =>
      console.error("[undo] deferred action failed to start:", err),
    );
  }
}

async function undo(rec: LiveBatch): Promise<void> {
  if (!takeLive(rec)) return;
  let tooLate = 0;
  // Newest first: a gesture can hold several actions on the same thread (label +
  // remove INBOX), and each snapshot is the state just before ITS action — so
  // the oldest snapshot, the real "before", must be written last.
  for (const entry of [...rec.batch.entries].reverse()) {
    const cancelled = await cancelUndoOperation(entry.opId).catch(() => false);
    if (!cancelled) {
      tooLate++;
      continue;
    }
    try {
      await restoreThreadSnapshot(entry.snapshot);
    } catch (err) {
      console.error("[undo] restoring local state failed:", err);
    }
  }
  window.dispatchEvent(new Event("melo-sync-done"));
  window.dispatchEvent(new Event("melo-badges-refresh"));
  window.dispatchEvent(new Event("melo-tasks-changed"));
  updateBadgeCount().catch(() => {});
  const toast = useToastStore.getState().showToast;
  if (tooLate > 0) toast("warning", t("undo.tooLate"));
  else toast("info", t("undo.done"));
}

/**
 * Show the "… · Undo" toast for a gesture and start its window. A batch with no
 * deferred entry (undo disabled, offline-queued, or nothing undoable) shows
 * nothing.
 */
export function commitUndoBatch(batch: UndoBatch, message: string): void {
  if (batch.entries.length === 0) return;
  const delayMs = (batch.delaySeconds ?? DEFAULT_UNDO_SECONDS) * 1000;
  const rec = {} as LiveBatch;
  rec.batch = batch;
  rec.settled = false;
  rec.toastId = useToastStore.getState().showToast("info", message, {
    durationMs: delayMs,
    action: { label: t("undo.action"), run: () => void undo(rec) },
  });
  rec.timer = setTimeout(() => void expire(rec), delayMs);
  live.push(rec);
}

/** Z: undo the most recent gesture still inside its window. */
export async function undoLast(): Promise<boolean> {
  const rec = live[live.length - 1];
  if (!rec) return false;
  await undo(rec);
  return true;
}

/** Test hook: whether any gesture is still undoable. */
export function hasUndoableAction(): boolean {
  return live.length > 0;
}

// ---------------------------------------------------------------------------
// Toast text
// ---------------------------------------------------------------------------

export type UndoKind =
  | "archive"
  | "trash"
  | "spam"
  | "notSpam"
  | "move"
  | "label"
  | "unlabel"
  | "read"
  | "unread";

/** "Archived" / "12 conversations archived"; `target` names a folder or label. */
export function undoMessage(kind: UndoKind, count: number, target?: string): string {
  const key = count === 1 ? `undo.messages.${kind}` : `undo.messages.${kind}Many`;
  return t(key, { count, target: target ?? "" });
}
