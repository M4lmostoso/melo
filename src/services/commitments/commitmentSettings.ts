import { getSetting, setSetting } from "@/services/db/settings";
import { enableCommitmentsForAllAccounts, resetCommitmentWatermarks } from "@/services/db/accounts";

/**
 * The Settings → AI switch. "New mail" always means "from the moment it is
 * on": the first activation ticks every existing account from now; a later
 * re-activation moves the ticked accounts' watermark to now, or months of
 * mail received while it was off would go to the AI with stale deadlines.
 */
export async function setCommitmentExtractionEnabled(on: boolean): Promise<void> {
  await setSetting("ai_commitment_extraction", on ? "true" : "false");
  if (!on) return;
  if (await getSetting("commitment_extraction_initialized")) {
    await resetCommitmentWatermarks();
  } else {
    await enableCommitmentsForAllAccounts();
    await setSetting("commitment_extraction_initialized", "true");
  }
}
