import { getDb } from "./connection";
import { ownAddressesSql } from "./threadReplies";

export interface BlockedSender {
  account_id: string;
  address: string;
  created_at: number;
}

/** Lower-case, trimmed, without angle brackets: the form stored and compared. */
export function normalizeAddress(address: string | null | undefined): string {
  return (address ?? "").trim().replace(/^<|>$/g, "").trim().toLowerCase();
}

export async function listBlockedSenders(): Promise<BlockedSender[]> {
  const db = await getDb();
  return db.select<BlockedSender[]>(
    "SELECT account_id, address, created_at FROM blocked_senders ORDER BY account_id, address",
  );
}

export async function getBlockedSenderSet(accountId: string): Promise<Set<string>> {
  const db = await getDb();
  const rows = await db.select<{ address: string }[]>(
    "SELECT address FROM blocked_senders WHERE account_id = $1",
    [accountId],
  );
  return new Set(rows.map((r) => r.address));
}

export async function insertBlockedSender(accountId: string, address: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    "INSERT OR IGNORE INTO blocked_senders (account_id, address) VALUES ($1, $2)",
    [accountId, normalizeAddress(address)],
  );
}

export async function removeBlockedSender(accountId: string, address: string): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM blocked_senders WHERE account_id = $1 AND address = $2", [
    accountId,
    normalizeAddress(address),
  ]);
}

/**
 * Threads that belong to the blocked sender: they hold mail from `address` and
 * nobody else wrote in them except the user (any alias). A group conversation
 * where the blocked person also wrote is never filed away — the other people in
 * it are still wanted; the caller only silences its notification.
 *
 * `inboxOnly` restricts to threads currently in INBOX (blocking applied to the
 * existing mail); `threadIds` restricts to a candidate set (new mail in a sync).
 */
export async function findBlockableThreadIds(
  accountId: string,
  address: string,
  opts: { inboxOnly?: boolean; threadIds?: string[] } = {},
): Promise<string[]> {
  if (opts.threadIds && opts.threadIds.length === 0) return [];
  const db = await getDb();
  const params: unknown[] = [accountId, normalizeAddress(address)];
  let restrict = "";
  if (opts.threadIds) {
    const placeholders = opts.threadIds.map((_, i) => `$${i + 3}`).join(",");
    restrict = `AND t.id IN (${placeholders})`;
    params.push(...opts.threadIds);
  }
  const inbox = opts.inboxOnly
    ? `AND EXISTS (SELECT 1 FROM thread_labels tl
         WHERE tl.account_id = t.account_id AND tl.thread_id = t.id AND tl.label_id = 'INBOX')`
    : "";
  const rows = await db.select<{ id: string }[]>(
    `SELECT t.id FROM threads t
     WHERE t.account_id = $1 ${restrict} ${inbox}
       AND EXISTS (
         SELECT 1 FROM messages m
         WHERE m.account_id = t.account_id AND m.thread_id = t.id
           AND COALESCE(m.is_draft, 0) = 0 AND LOWER(m.from_address) = $2
       )
       AND NOT EXISTS (
         SELECT 1 FROM messages m
         WHERE m.account_id = t.account_id AND m.thread_id = t.id
           AND COALESCE(m.is_draft, 0) = 0
           AND m.from_address IS NOT NULL
           AND LOWER(m.from_address) != $2
           AND LOWER(m.from_address) NOT IN (${ownAddressesSql("$1")})
       )`,
    params,
  );
  return rows.map((r) => r.id);
}

/** The most recent sender of the thread who is not the user (null if none). */
export async function getLatestOtherSender(
  accountId: string,
  threadId: string,
): Promise<string | null> {
  const db = await getDb();
  const rows = await db.select<{ from_address: string }[]>(
    `SELECT m.from_address FROM messages m
     WHERE m.account_id = $1 AND m.thread_id = $2
       AND COALESCE(m.is_draft, 0) = 0 AND m.from_address IS NOT NULL
       AND LOWER(m.from_address) NOT IN (${ownAddressesSql("$1")})
     ORDER BY (CASE WHEN m.date < 10000000000 THEN m.date * 1000 ELSE m.date END) DESC
     LIMIT 1`,
    [accountId, threadId],
  );
  return rows[0] ? normalizeAddress(rows[0].from_address) : null;
}
