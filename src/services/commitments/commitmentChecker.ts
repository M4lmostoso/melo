import { createBackgroundChecker } from "@/services/backgroundCheckers";
import { getSetting, setSetting } from "@/services/db/settings";
import { isAiAvailable } from "@/services/ai/providerManager";
import { purgeOldScans } from "@/services/db/commitmentQueue";
import { scanNewMessages } from "./scanner";
import { processPendingCommitments } from "./processor";
import { useUIStore } from "@/stores/uiStore";

const DAY_MS = 86_400_000;

/**
 * One minute of commitment extraction: record the new messages of the ticked
 * accounts, then analyse a few queued ones. Main window only (App.tsx), like
 * the other checkers — the queue rows make a second runner harmless, but the
 * AI calls would be doubled.
 */
export async function runCommitmentCycle(nowMs: number = Date.now()): Promise<void> {
  if ((await getSetting("ai_commitment_extraction")) !== "true") return;
  if (!(await isAiAvailable())) return;
  // Offline every call would fail and spend an attempt: an hour on a train
  // would mark the whole queue failed.
  if (!useUIStore.getState().isOnline) return;

  await scanNewMessages(nowMs);
  await processPendingCommitments();

  const lastPurge = Number((await getSetting("commitment_scan_last_purge")) ?? 0);
  if (nowMs - lastPurge >= DAY_MS) {
    await purgeOldScans();
    await setSetting("commitment_scan_last_purge", String(nowMs));
  }
}

const checker = createBackgroundChecker("Commitments", () => runCommitmentCycle(), 60_000);
export const startCommitmentChecker = checker.start;
export const stopCommitmentChecker = checker.stop;
