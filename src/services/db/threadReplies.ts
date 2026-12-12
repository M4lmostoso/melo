import { getDb } from "./connection";

/**
 * SQL subquery (lower-cased) of every address the user sends as on the account
 * bound to `accountParam`: the account email, the IMAP login when it differs,
 * and every send-as alias. NULLs are filtered so it is safe inside NOT IN.
 */
export function ownAddressesSql(accountParam: string): string {
  return `SELECT LOWER(email) FROM accounts WHERE id = ${accountParam} AND email IS NOT NULL
         UNION SELECT LOWER(imap_username) FROM accounts
           WHERE id = ${accountParam} AND imap_username IS NOT NULL
         UNION SELECT LOWER(email) FROM send_as_aliases
           WHERE account_id = ${accountParam} AND email IS NOT NULL`;
}

/**
 * Has anyone OTHER than the account owner written in this thread after `sinceMs`?
 *
 * "Owner" covers every address the user sends as: the account email, the IMAP
 * login when it differs, and every send-as alias. Comparing against the account
 * email alone counted the user's own reply from an alias as "someone replied"
 * — which silently cancelled follow-up reminders.
 *
 * `messages.date` is seconds on IMAP and milliseconds on Gmail; it is
 * normalised to ms in SQL (same rule as utils/date.ts toMs). Drafts and trashed
 * copies never count as a reply.
 */
export async function hasReplyFromOthersSince(
  accountId: string,
  threadId: string,
  sinceMs: number,
): Promise<boolean> {
  const db = await getDb();
  const rows = await db.select<{ found: number }[]>(
    `SELECT 1 AS found FROM messages m
     WHERE m.account_id = $1 AND m.thread_id = $2
       AND COALESCE(m.is_draft, 0) = 0
       AND COALESCE(m.is_trashed, 0) = 0
       AND m.from_address IS NOT NULL
       AND (CASE WHEN m.date < 10000000000 THEN m.date * 1000 ELSE m.date END) > $3
       AND LOWER(m.from_address) NOT IN (${ownAddressesSql("$1")})
     LIMIT 1`,
    [accountId, threadId, sinceMs],
  );
  return rows.length > 0;
}

/** `messages.date` of one message, in milliseconds (null when it is gone). */
export async function getMessageDateMs(
  accountId: string,
  messageId: string,
): Promise<number | null> {
  const db = await getDb();
  const rows = await db.select<{ ms: number | null }[]>(
    `SELECT CASE WHEN date < 10000000000 THEN date * 1000 ELSE date END AS ms
     FROM messages WHERE account_id = $1 AND id = $2`,
    [accountId, messageId],
  );
  return rows[0]?.ms ?? null;
}
