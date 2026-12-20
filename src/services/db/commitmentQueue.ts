import { getDb } from "./connection";

/**
 * Every message the commitment scanner has looked at gets one row, whatever
 * the outcome: the row IS the "already analysed" record. `duplicate` = another
 * copy of the same RFC message (Sent + another folder, DavMail UID renumber)
 * was already claimed; `skipped` = the local prefilter rejected it.
 */
export type ScanStatus = "pending" | "done" | "skipped" | "duplicate" | "failed" | "waiting";

export interface QueueRow {
  account_id: string;
  message_id: string;
  message_key: string;
  thread_id: string;
  status: ScanStatus;
  attempts: number;
}

export async function recordScan(row: {
  accountId: string;
  messageId: string;
  messageKey: string;
  threadId: string;
  status: ScanStatus;
}): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT OR IGNORE INTO commitment_scan_queue (account_id, message_id, message_key, thread_id, status)
     VALUES ($1, $2, $3, $4, $5)`,
    [row.accountId, row.messageId, row.messageKey, row.threadId, row.status],
  );
}

/**
 * True when another copy of this RFC message was already queued or analysed.
 * A PENDING claim whose local row has vanished does not count: the Sent
 * placeholder is renamed by appendToSent and DavMail renumbers UIDs, so the
 * "other copy" is often the same mail under a new id — recording it as a
 * duplicate would lose the commitment when the stale row is skipped.
 */
export async function isKeyClaimed(accountId: string, messageKey: string): Promise<boolean> {
  const db = await getDb();
  const rows = await db.select<{ x: number }[]>(
    `SELECT 1 AS x FROM commitment_scan_queue
     WHERE account_id = $1 AND message_key = $2 AND status NOT IN ('skipped', 'waiting')
       AND (status <> 'pending' OR EXISTS (
         SELECT 1 FROM messages m
         WHERE m.account_id = commitment_scan_queue.account_id AND m.id = commitment_scan_queue.message_id
       ))
     LIMIT 1`,
    [accountId, messageKey],
  );
  return rows.length > 0;
}

/**
 * Non-draft messages dated at or after `sinceMs` with no queue row yet.
 * `messages.date` is seconds on IMAP and milliseconds on Gmail, so two range
 * scans of `idx_messages_date` joined by UNION ALL: an OR of the two ranges
 * (or a CASE) made SQLite walk EVERY message of the account each minute, and
 * a plain `date >= seconds` would match every Gmail message ever stored.
 */
export async function getUnseenMessageIds(accountId: string, sinceMs: number, limit: number): Promise<string[]> {
  const db = await getDb();
  const rows = await db.select<{ id: string }[]>(
    `SELECT m.id FROM (
       SELECT id, date FROM messages WHERE account_id = $1 AND date >= $2
       UNION ALL
       SELECT id, date FROM messages WHERE account_id = $1 AND date >= $3 AND date < 1000000000000
     ) c
     JOIN messages m ON m.account_id = $1 AND m.id = c.id
     WHERE m.is_draft = 0
       AND NOT EXISTS (
         SELECT 1 FROM commitment_scan_queue q
         WHERE q.account_id = $1 AND q.message_id = c.id
       )
     ORDER BY c.date ASC
     LIMIT $4`,
    [accountId, sinceMs, Math.floor(sinceMs / 1000), limit],
  );
  return rows.map((r) => r.id);
}

/** Oldest pending rows of the given (ticked) accounts: an un-ticked account's rows wait. */
export async function getPendingScans(limit: number, accountIds: string[]): Promise<QueueRow[]> {
  if (accountIds.length === 0) return [];
  const db = await getDb();
  const placeholders = accountIds.map((_, i) => `$${i + 2}`).join(", ");
  return db.select<QueueRow[]>(
    `SELECT account_id, message_id, message_key, thread_id, status, attempts
     FROM commitment_scan_queue WHERE status = 'pending' AND account_id IN (${placeholders})
     ORDER BY created_at ASC LIMIT $1`,
    [limit, ...accountIds],
  );
}

export async function markScan(accountId: string, messageId: string, status: ScanStatus, error?: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE commitment_scan_queue SET status = $1, last_error = $2, processed_at = unixepoch()
     WHERE account_id = $3 AND message_id = $4`,
    [status, error ?? null, accountId, messageId],
  );
}

export async function bumpAttempt(accountId: string, messageId: string, error: string): Promise<number> {
  const db = await getDb();
  await db.execute(
    `UPDATE commitment_scan_queue SET attempts = attempts + 1, last_error = $1
     WHERE account_id = $2 AND message_id = $3`,
    [error, accountId, messageId],
  );
  const rows = await db.select<{ attempts: number }[]>(
    "SELECT attempts FROM commitment_scan_queue WHERE account_id = $1 AND message_id = $2",
    [accountId, messageId],
  );
  return rows[0]?.attempts ?? 0;
}

/**
 * Finished rows older than `days` whose message is gone, and tombstones older
 * than 180 days. A row whose message still exists is never dropped: the
 * scanner would see the message as unseen again and analyse it twice.
 */
export async function purgeOldScans(days = 90): Promise<void> {
  const db = await getDb();
  await db.execute(
    `DELETE FROM commitment_scan_queue
     WHERE status <> 'pending' AND created_at < (unixepoch() - $1 * 86400)
       AND NOT EXISTS (
         SELECT 1 FROM messages m
         WHERE m.account_id = commitment_scan_queue.account_id AND m.id = commitment_scan_queue.message_id
       )`,
    [days],
  );
  await db.execute(
    "DELETE FROM auto_task_tombstones WHERE deleted_at < (unixepoch() - 180 * 86400)",
  );
}

export interface MessageForScan {
  id: string;
  thread_id: string;
  from_address: string | null;
  from_name: string | null;
  to_addresses: string | null;
  body_html: string | null;
  body_text: string | null;
  list_unsubscribe: string | null;
  message_id_header: string | null;
  is_trashed: number;
  in_spam: number;
  category: string | null;
  date: number;
}

/** One message with what the prefilter and the prompt need; null when it is gone. */
export async function loadMessageForScan(accountId: string, messageId: string): Promise<MessageForScan | null> {
  const db = await getDb();
  const rows = await db.select<MessageForScan[]>(
    `SELECT m.id, m.thread_id, m.from_address, m.from_name, m.to_addresses, m.body_html, m.body_text,
       m.list_unsubscribe, m.message_id_header, COALESCE(m.is_trashed, 0) AS is_trashed, m.date,
       EXISTS (SELECT 1 FROM thread_labels tl
               WHERE tl.account_id = m.account_id AND tl.thread_id = m.thread_id AND tl.label_id = 'SPAM') AS in_spam,
       (SELECT tc.category FROM thread_categories tc
        WHERE tc.account_id = m.account_id AND tc.thread_id = m.thread_id) AS category
     FROM messages m WHERE m.account_id = $1 AND m.id = $2`,
    [accountId, messageId],
  );
  return rows[0] ?? null;
}

/**
 * The queued copy of a message is gone (renamed or replaced): put one live
 * `duplicate` copy of the same RFC message back to pending so it is analysed.
 */
export async function promoteDuplicate(accountId: string, messageKey: string): Promise<boolean> {
  const db = await getDb();
  const res = await db.execute(
    `UPDATE commitment_scan_queue SET status = 'pending'
     WHERE rowid = (
       SELECT q.rowid FROM commitment_scan_queue q
       WHERE q.account_id = $1 AND q.message_key = $2 AND q.status = 'duplicate'
         AND EXISTS (SELECT 1 FROM messages m WHERE m.account_id = q.account_id AND m.id = q.message_id)
       LIMIT 1
     )`,
    [accountId, messageKey],
  );
  return (res.rowsAffected ?? 0) > 0;
}

/**
 * Messages seen without a body yet (IMAP bodies arrive later). `created_at`
 * is the first sighting: the 24 h wait counts from there, not from the Date
 * header, and recording them keeps them out of the unseen batch.
 */
export async function getWaitingScans(accountId: string, limit: number): Promise<{ message_id: string; created_at: number }[]> {
  const db = await getDb();
  return db.select<{ message_id: string; created_at: number }[]>(
    `SELECT message_id, created_at FROM commitment_scan_queue
     WHERE account_id = $1 AND status = 'waiting' ORDER BY created_at ASC LIMIT $2`,
    [accountId, limit],
  );
}
