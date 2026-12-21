import { getCommitmentAccounts } from "@/services/db/accounts";
import { getPendingScans, markScan, bumpAttempt, loadMessageForScan, promoteDuplicate, type QueueRow } from "@/services/db/commitmentQueue";
import { getAutoTasksForThread, insertTask, rescheduleAutoTask, setDoneHint, autoTaskExists } from "@/services/db/tasks";
import { getUserAddresses } from "@/services/ai/userIdentity";
import { extractCommitmentsFromMessage } from "@/services/ai/aiService";
import { toAiError } from "@/services/ai/errors";
import { t, getLocale } from "@/i18n";
import { getSetting } from "@/services/db/settings";
import { useTaskStore } from "@/stores/taskStore";
import { useUIStore } from "@/stores/uiStore";
import { extractNewText } from "./newText";
import { parseCommitments } from "./validate";
import { toMs, isoDayLocal, defaultCommitmentDue, messageDayTimestamp } from "./dates";

const MAX_ATTEMPTS = 3;

/** A pause (429) or no network: stop the batch, spend no attempt, retry later. */
class Transient extends Error {}

/** One queued message → AI → validated effects. Returns true when tasks changed. */
async function processRow(row: QueueRow): Promise<boolean> {
  const m = await loadMessageForScan(row.account_id, row.message_id);
  if (!m) {
    // Renamed or replaced copy: analyse a live duplicate of it instead.
    await promoteDuplicate(row.account_id, row.message_key);
    await markScan(row.account_id, row.message_id, "skipped");
    return false;
  }
  const newText = extractNewText(m) ?? "";
  if (!newText) {
    await markScan(row.account_id, row.message_id, "skipped");
    return false;
  }

  const userAddresses = await getUserAddresses(row.account_id);
  const isFromUser = userAddresses.has((m.from_address ?? "").trim().toLowerCase());
  const context = await getAutoTasksForThread(row.account_id, m.thread_id);
  const dateMs = toMs(m.date);
  const sender = m.from_name || m.from_address || "";
  const locale = getLocale();
  const dateLabel = new Date(dateMs).toLocaleDateString(locale);

  let raw: string;
  try {
    raw = await extractCommitmentsFromMessage({
      newText,
      from: m.from_name ? `${m.from_name} <${m.from_address}>` : (m.from_address ?? ""),
      to: m.to_addresses ?? "",
      messageDateIso: isoDayLocal(dateMs),
      messageWeekday: new Date(dateMs).toLocaleDateString("en-US", { weekday: "long" }),
      isFromUser,
      userAddresses: [...userAddresses],
      context,
    });
  } catch (err) {
    // toAiError files every unknown failure under NETWORK_ERROR, so a network
    // error is transient only when the app has gone offline (the connectivity
    // monitor flips it); otherwise a permanent error would retry forever.
    const code = toAiError(err).code;
    if (code === "RATE_LIMITED" || (code === "NETWORK_ERROR" && !useUIStore.getState().isOnline)) {
      throw new Transient();
    }
    const message = err instanceof Error ? err.message : String(err);
    const attempts = await bumpAttempt(row.account_id, row.message_id, message);
    if (attempts >= MAX_ATTEMPTS) {
      console.warn(`[commitments] giving up on ${row.message_id} after ${attempts} attempts: ${message}`);
      await markScan(row.account_id, row.message_id, "failed", message);
    }
    return false;
  }

  const byRef = new Map(context.map((c) => [c.ref, c]));
  let changed = false;
  const messageDayStartS = messageDayTimestamp(dateMs);
  // Every commitment carries a deadline: when the mail gives none, 2 working days from receipt.
  const fallbackDue = defaultCommitmentDue(dateMs);
  for (const parsed of parseCommitments(raw, newText, context, messageDayStartS)) {
    const item = parsed.action === "maybe_done" || parsed.due != null ? parsed : { ...parsed, due: fallbackDue };
    if (item.action === "new") {
      // A retry after a failed write must not insert the same task twice.
      if (await autoTaskExists(row.message_key, item.evidence)) continue;
      await insertTask({
        accountId: row.account_id,
        title: item.title,
        description: `«${item.evidence}» — ${sender}, ${dateLabel}`,
        priority: "none",
        direction: item.direction,
        dueDate: item.due,
        threadId: m.thread_id,
        threadAccountId: row.account_id,
        source: "auto",
        sourceMessageKey: row.message_key,
        evidence: item.evidence,
      });
      changed = true;
      continue;
    }
    const target = item.ref != null ? byRef.get(item.ref) : undefined;
    if (!target?.taskId) continue;
    if (item.action === "reschedule") {
      const note = t("tasks.auto.rescheduledNote", {
        from: target.due != null ? new Date(target.due * 1000).toLocaleDateString(locale, { timeZone: "UTC" }) : "—",
        to: item.due != null ? new Date(item.due * 1000).toLocaleDateString(locale, { timeZone: "UTC" }) : "—",
        evidence: item.evidence,
        sender,
        date: dateLabel,
      });
      await rescheduleAutoTask(target.taskId, item.due, note);
    } else {
      await setDoneHint(target.taskId, { text: item.evidence, from: sender, at: Math.floor(dateMs / 1000), messageKey: row.message_key });
    }
    changed = true;
  }
  await markScan(row.account_id, row.message_id, "done");
  return changed;
}

/**
 * Analyses up to `maxCalls` queued messages of the ticked accounts, one AI call
 * each. A rate-limit pause stops the batch and leaves the row pending without
 * spending an attempt: a commitment must never be lost to a 429.
 */
export async function processPendingCommitments(maxCalls = 5): Promise<void> {
  const accounts = await getCommitmentAccounts();
  const rows = await getPendingScans(maxCalls, accounts.map((a) => a.id));
  let changed = false;
  for (const row of rows) {
    // The switch or the account tick may have changed while a call was running.
    if ((await getSetting("ai_commitment_extraction")) !== "true") break;
    if (!(await getCommitmentAccounts()).some((a) => a.id === row.account_id)) continue;
    try {
      if (await processRow(row)) changed = true;
    } catch (err) {
      if (err instanceof Transient) break;
      throw err;
    }
  }
  if (changed) {
    // Task views reload on this; melo-sync-done would also reload the mail list and reindex.
    if (typeof window !== "undefined") window.dispatchEvent(new Event("melo-tasks-changed"));
    await useTaskStore.getState().refreshTaskBadges();
  }
}
