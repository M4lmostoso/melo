import { getSetting } from "@/services/db/settings";
import { getCommitmentAccounts } from "@/services/db/accounts";
import {
  getUnseenMessageIds,
  getWaitingScans,
  loadMessageForScan,
  recordScan,
  markScan,
  isKeyClaimed,
  type MessageForScan,
  type ScanStatus,
} from "@/services/db/commitmentQueue";
import { getUserAddresses } from "@/services/ai/userIdentity";
import { extractNewText } from "./newText";
import { passesEnvelopeChecks, COMMITMENT_HINT_RE } from "./prefilter";

const BATCH_PER_ACCOUNT = 50;
const BODY_WAIT_MS = 24 * 3_600_000;

/** RFC Message-ID as the dedup key: no brackets (DavMail leaves a stray '>'), lowercased. */
export function normalizeMessageKey(header: string | null, localId: string): string {
  const key = (header ?? "").replace(/[<>]/g, "").trim().toLowerCase();
  return key || localId;
}

/**
 * What a message deserves: `skipped` (prefilter said no), `duplicate` (another
 * copy already claimed), `pending` (goes to the AI), or null when its body is
 * not downloaded yet. The body-free checks run first.
 */
async function evaluate(accountId: string, m: MessageForScan, messageKey: string, userAddresses: Set<string>): Promise<ScanStatus | null> {
  const isFromUser = userAddresses.has((m.from_address ?? "").trim().toLowerCase());
  const envelopeOk = passesEnvelopeChecks({
    fromAddress: m.from_address,
    toAddresses: m.to_addresses,
    isFromUser,
    userAddresses,
    hasListUnsubscribe: !!m.list_unsubscribe,
    category: m.category,
    inSpamOrTrash: m.is_trashed === 1 || m.in_spam === 1,
  });
  if (!envelopeOk) return "skipped";
  const newText = extractNewText(m);
  if (newText === null) return null;
  if (!newText.trim() || !COMMITMENT_HINT_RE.test(newText)) return "skipped";
  return (await isKeyClaimed(accountId, messageKey)) ? "duplicate" : "pending";
}

/**
 * Looks at every message of the ticked accounts dated after that account's
 * watermark and not seen before, and records what it deserves. A message
 * whose body is not downloaded yet is recorded as `waiting` and re-checked on
 * later cycles, for 24 h from its first sighting, then skipped.
 */
export async function scanNewMessages(nowMs: number = Date.now()): Promise<{ queued: number; skipped: number }> {
  const result = { queued: 0, skipped: 0 };
  if ((await getSetting("ai_commitment_extraction")) !== "true") return result;
  const count = (status: ScanStatus | null) => {
    if (status === "pending") result.queued++;
    else if (status === "skipped") result.skipped++;
  };

  for (const account of await getCommitmentAccounts()) {
    const waiting = await getWaitingScans(account.id, BATCH_PER_ACCOUNT);
    const ids = await getUnseenMessageIds(account.id, account.enabledAt, BATCH_PER_ACCOUNT);
    if (ids.length === 0 && waiting.length === 0) continue;
    const userAddresses = await getUserAddresses(account.id);

    for (const w of waiting) {
      const m = await loadMessageForScan(account.id, w.message_id);
      if (!m) {
        await markScan(account.id, w.message_id, "skipped");
        continue;
      }
      const status = await evaluate(account.id, m, normalizeMessageKey(m.message_id_header, m.id), userAddresses);
      if (status === null) {
        if (nowMs - w.created_at * 1000 > BODY_WAIT_MS) {
          await markScan(account.id, w.message_id, "skipped");
          result.skipped++;
        }
        continue;
      }
      await markScan(account.id, w.message_id, status);
      count(status);
    }

    for (const id of ids) {
      const m = await loadMessageForScan(account.id, id);
      if (!m) continue;
      const messageKey = normalizeMessageKey(m.message_id_header, m.id);
      const status = (await evaluate(account.id, m, messageKey, userAddresses)) ?? "waiting";
      await recordScan({ accountId: account.id, messageId: m.id, messageKey, threadId: m.thread_id, status });
      count(status);
    }
  }
  return result;
}
