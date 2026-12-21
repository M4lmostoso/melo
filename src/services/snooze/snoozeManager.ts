import { getDb } from "../db/connection";
import { withTransaction } from "../db/connection";
import { getCurrentUnixTimestamp } from "@/utils/timestamp";
import { createBackgroundChecker } from "../backgroundCheckers";
import { notifySnoozeReturn } from "../notifications/notificationManager";
import { hasReplyFromOthersSince } from "../db/threadReplies";

/**
 * Snooze is local-only. While `threads.is_snoozed = 1` the DB trigger
 * `trg_thread_labels_snooze_hold` (migration 75) turns any INBOX insert into
 * SNOOZED, so neither the sync nor any other writer can bring the thread back
 * early. Every path that ends a snooze therefore clears is_snoozed FIRST and
 * only then adds INBOX.
 *
 * Two modes:
 * - plain: hidden until `snooze_until`, replies included (their notifications
 *   are suppressed by the syncs, see getSnoozeHeldThreadIds);
 * - `snooze_until_reply = 1`: also ends as soon as someone other than the user
 *   writes in the thread after `snooze_since`.
 */

export interface SnoozeOptions {
  /** Come back early, as soon as someone else replies in the thread. */
  untilReply?: boolean;
}

interface SnoozedThread {
  id: string;
  account_id: string;
  subject: string | null;
  snooze_until: number | null;
  snooze_since: number | null;
  snooze_until_reply: number;
}

const END_SNOOZE_SQL = `UPDATE threads
  SET is_snoozed = 0, snooze_until = NULL, snooze_since = NULL, snooze_until_reply = 0
  WHERE account_id = $1 AND id = $2`;

/**
 * Runs every 60 s and right after each sync (so a reply that ends an
 * until-reply snooze shows up together with its new-mail notification).
 * Calls that overlap share one run: two concurrent runs would both see the
 * same due thread and notify twice.
 */
let inFlight: Promise<void> | null = null;
export function checkSnoozedThreads(): Promise<void> {
  inFlight ??= runSnoozeCheck().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function runSnoozeCheck(): Promise<void> {
  const db = await getDb();
  const now = getCurrentUnixTimestamp();

  const threads = await db.select<SnoozedThread[]>(
    `SELECT id, account_id, subject, snooze_until, snooze_since, snooze_until_reply
     FROM threads WHERE is_snoozed = 1`,
  );
  if (threads.length === 0) return;

  // Self-heal the Snoozed folder: a sync rebuilding the labels of a thread whose
  // server copy left INBOX drops SNOOZED too (the trigger only acts on INBOX).
  await db.execute(
    `INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id)
     SELECT account_id, id, 'SNOOZED' FROM threads WHERE is_snoozed = 1`,
  );

  const answered: SnoozedThread[] = [];
  const due: SnoozedThread[] = [];
  for (const thread of threads) {
    const replied =
      thread.snooze_until_reply === 1 &&
      thread.snooze_since !== null &&
      (await hasReplyFromOthersSince(thread.account_id, thread.id, thread.snooze_since * 1000));
    if (replied) answered.push(thread);
    else if (thread.snooze_until !== null && thread.snooze_until <= now) due.push(thread);
  }
  if (answered.length === 0 && due.length === 0) return;

  await withTransaction(async (txDb) => {
    for (const thread of [...answered, ...due]) {
      // is_snoozed must be 0 before INBOX goes in, or the trigger swallows it.
      await txDb.execute(END_SNOOZE_SQL, [thread.account_id, thread.id]);
      await txDb.execute(
        "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'SNOOZED'",
        [thread.account_id, thread.id],
      );
      await txDb.execute(
        "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'INBOX')",
        [thread.account_id, thread.id],
      );
    }
  });

  // A snooze that comes back read is easy to miss in the inbox, which defeats
  // its purpose: the latest message goes back to unread, on the server too
  // (markThreadRead is offline-aware and queues the flag).
  for (const thread of [...answered, ...due]) {
    await markReturnedUnread(db, thread).catch((err) =>
      console.warn("[snooze] could not mark returned thread unread:", err),
    );
  }

  // A reply already raised its own new-mail notification — only the timed
  // return gets the snooze one.
  for (const thread of due) {
    notifySnoozeReturn(thread.subject ?? "");
  }

  window.dispatchEvent(new Event("melo-sync-done"));
}

async function markReturnedUnread(
  db: Awaited<ReturnType<typeof getDb>>,
  thread: SnoozedThread,
): Promise<void> {
  const latest = await db.select<{ id: string }[]>(
    `SELECT id FROM messages
     WHERE account_id = $1 AND thread_id = $2 AND is_draft = 0 AND is_trashed = 0
     ORDER BY date DESC LIMIT 1`,
    [thread.account_id, thread.id],
  );
  const messageIds = latest[0] ? [latest[0].id] : [];
  // Dynamic import: emailActions pulls in the providers, and the Gmail sync
  // imports this module.
  const { markThreadRead } = await import("../emailActions");
  await markThreadRead(thread.account_id, thread.id, messageIds, false);
}

/**
 * Snooze a thread: remove from INBOX, set snooze time. `snooze_since` marks
 * when, so a later reply can be told from older mail.
 */
export async function snoozeThread(
  accountId: string,
  threadId: string,
  snoozeUntil: number,
  options: SnoozeOptions = {},
): Promise<void> {
  await withTransaction(async (db) => {
    await db.execute(
      `UPDATE threads SET is_snoozed = 1, snooze_until = $1, snooze_since = $2,
         snooze_until_reply = $3
       WHERE account_id = $4 AND id = $5`,
      [snoozeUntil, getCurrentUnixTimestamp(), options.untilReply ? 1 : 0, accountId, threadId],
    );

    // Remove INBOX label, add SNOOZED
    await db.execute(
      "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'INBOX'",
      [accountId, threadId],
    );
    await db.execute(
      "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'SNOOZED')",
      [accountId, threadId],
    );
  });
  // Sidebar Snoozed/Inbox badges follow at once.
  window.dispatchEvent(new Event("melo-badges-refresh"));
}

/**
 * End a snooze early, on the user's request: back to INBOX, out of SNOOZED.
 * No notification — the user is looking at it.
 */
export async function unsnoozeThread(accountId: string, threadId: string): Promise<void> {
  await withTransaction(async (db) => {
    await db.execute(END_SNOOZE_SQL, [accountId, threadId]);
    await db.execute(
      "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'SNOOZED'",
      [accountId, threadId],
    );
    await db.execute(
      "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'INBOX')",
      [accountId, threadId],
    );
  });
  window.dispatchEvent(new Event("melo-badges-refresh"));
}

/**
 * Threads whose snooze holds against new mail (plain mode): the syncs suppress
 * their new-mail notifications. Until-reply snoozes are not in the set — their
 * reply is exactly what the user asked to hear about.
 */
export async function getSnoozeHeldThreadIds(accountId: string): Promise<Set<string>> {
  const db = await getDb();
  const rows = await db.select<{ id: string }[]>(
    "SELECT id FROM threads WHERE account_id = $1 AND is_snoozed = 1 AND snooze_until_reply = 0",
    [accountId],
  );
  return new Set(rows.map((r) => r.id));
}

/** A thread shows as snoozed while it carries the SNOOZED label. */
export function isSnoozedThread(thread: { labelIds: string[] }): boolean {
  return thread.labelIds.includes("SNOOZED");
}

const snoozeChecker = createBackgroundChecker("Snooze", checkSnoozedThreads);
export const startSnoozeChecker = snoozeChecker.start;
export const stopSnoozeChecker = snoozeChecker.stop;
