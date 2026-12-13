import { getDb, executeAtomicBatch } from "@/services/db/connection";
import { getSetting, setSetting, deleteSetting } from "@/services/db/settings";
import { normalizeEmail, parseAddressList } from "@/utils/emailUtils";

const CLAIM_KEY = "participants_index_claim";
const CURSOR_KEY = "participants_index_cursor";
const DONE_KEY = "participants_index_backfill_done";
const CLAIM_STALE_MS = 10 * 60 * 1000;
const DEFAULT_BATCH = 500;
const BATCH_PAUSE_MS = 75;

export type ParticipantRole = "from" | "to" | "cc";

export interface ParticipantSource {
  account_id: string;
  id: string;
  thread_id: string | null;
  from_address: string | null;
  to_addresses: string | null;
  cc_addresses: string | null;
  date: number | null;
}

/** Pure: distinct (email, role) pairs of one message. */
export function participantRows(
  msg: Pick<ParticipantSource, "from_address" | "to_addresses" | "cc_addresses">,
): { email: string; role: ParticipantRole }[] {
  const out: { email: string; role: ParticipantRole }[] = [];
  const seen = new Set<string>();
  const add = (raw: string | null | undefined, role: ParticipantRole) => {
    for (const a of parseAddressList(raw)) {
      const email = normalizeEmail(a.email);
      if (!email) continue;
      const k = `${role}\u0000${email}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ email, role });
    }
  };
  add(msg.from_address, "from");
  add(msg.to_addresses, "to");
  add(msg.cc_addresses, "cc");
  return out;
}

export async function isParticipantsIndexReady(): Promise<boolean> {
  return (await getSetting(DONE_KEY)) === "1";
}

/** Atomically take the claim (epoch ms); stale after 10 min. */
async function takeClaim(): Promise<string | null> {
  const db = await getDb();
  const now = Date.now();
  const mine = String(now);
  await db.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ($1, $2)", [CLAIM_KEY, mine]);
  if ((await getSetting(CLAIM_KEY)) === mine) return mine;
  await db.execute(
    "UPDATE settings SET value = $1 WHERE key = $2 AND CAST(value AS INTEGER) < $3",
    [mine, CLAIM_KEY, now - CLAIM_STALE_MS],
  );
  return (await getSetting(CLAIM_KEY)) === mine ? mine : null;
}

let inFlight: Promise<{ indexed: number; done: boolean }> | null = null;

export function runParticipantsIndexer(
  opts: { batchSize?: number } = {},
): Promise<{ indexed: number; done: boolean }> {
  if (inFlight) return inFlight;
  inFlight = runOnce(opts.batchSize ?? DEFAULT_BATCH).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function runOnce(batchSize: number): Promise<{ indexed: number; done: boolean }> {
  const mine = await takeClaim();
  if (!mine) return { indexed: 0, done: await isParticipantsIndexReady() };
  let indexed = 0;
  let done = false;
  try {
    const db = await getDb();
    let cursor = parseInt((await getSetting(CURSOR_KEY)) ?? "0", 10) || 0;
    if (cursor > 0) {
      // A VACUUM can renumber rowids: a cursor above max(rowid) would skip new mail forever.
      const m = await db.select<{ m: number | null }[]>("SELECT MAX(rowid) AS m FROM messages");
      const max = m[0]?.m ?? null;
      if (max === null || cursor > max) {
        cursor = 0;
        await setSetting(CURSOR_KEY, "0");
        await deleteSetting(DONE_KEY);
      }
    }
    for (;;) {
      // Only columns stored before the body columns: no overflow-chain walk.
      const rows = await db.select<(ParticipantSource & { rowid: number })[]>(
        `SELECT rowid, account_id, id, thread_id, from_address, to_addresses, cc_addresses, date
         FROM messages WHERE rowid > $1 ORDER BY rowid LIMIT $2`,
        [cursor, batchSize],
      );
      const stmts: { sql: string; params?: unknown[] }[] = [];
      for (const r of rows) {
        if (!r.thread_id) continue;
        for (const p of participantRows(r)) {
          stmts.push({
            sql: `INSERT OR REPLACE INTO message_participants
                  (account_id, message_id, thread_id, email, role, date)
                  VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
            params: [r.account_id, r.id, r.thread_id, p.email, p.role, r.date ?? 0],
          });
        }
        indexed++;
      }
      if (rows.length > 0) {
        cursor = rows[rows.length - 1]!.rowid;
        stmts.push({
          sql: "INSERT OR REPLACE INTO settings (key, value) VALUES ('participants_index_cursor', ?1)",
          params: [String(cursor)],
        });
        await executeAtomicBatch(stmts);
      }
      if (rows.length < batchSize) {
        done = true;
        break;
      }
      // Breathe between batches: the backfill shares the SQL pool with sync and UI.
      await new Promise((r) => setTimeout(r, BATCH_PAUSE_MS));
    }
    if (done) await setSetting(DONE_KEY, "1");
  } finally {
    await deleteSetting(CLAIM_KEY).catch(() => {});
  }
  return { indexed, done };
}
