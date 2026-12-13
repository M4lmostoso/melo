import { getDb } from "@/services/db/connection";
import {
  ensureContactRow,
  mergePhones,
  saveExtractedProfile,
  toContactProfile,
  type ContactProfile,
} from "@/services/db/contacts";
import { extractCompanyAndRole, isAiAvailable } from "@/services/ai/aiService";
import { normalizeEmail } from "@/utils/emailUtils";
import { extractPhones, extractSignatureBlock, hashSignatureBlock } from "./signatureParse";

/** Newest non-empty signature block among the sender's latest 3 messages. */
async function latestSignatureBlock(email: string): Promise<string> {
  const db = await getDb();
  // Same trash/spam rule as the attachment library (db/attachments.ts).
  const rows = await db.select<{ body_text: string | null }[]>(
    `SELECT m.body_text FROM messages m
      WHERE m.from_address = $1 AND m.is_draft = 0 AND m.body_text IS NOT NULL
        AND m.is_trashed = 0
        AND NOT EXISTS (SELECT 1 FROM labels l WHERE l.account_id = m.account_id
          AND l.id IN ('TRASH', 'SPAM') AND l.imap_folder_path = m.imap_folder)
        AND COALESCE(m.gmail_label_ids, '') NOT LIKE '%"SPAM"%'
        AND COALESCE(m.gmail_label_ids, '') NOT LIKE '%"TRASH"%'
      ORDER BY m.date DESC LIMIT 3`,
    [email],
  );
  for (const r of rows) {
    const block = extractSignatureBlock(r.body_text ?? "");
    if (block.trim()) return block;
  }
  return "";
}

/**
 * Fill phones (regex) and company/role (AI, `auto` lane) from the contact's
 * latest signature. The hash is stored only after a successful AI pass, so a
 * paused/failed provider retries later. display_name is never touched here.
 */
export async function refreshContactProfile(
  email: string,
  name: string | null,
): Promise<ContactProfile> {
  const normalized = normalizeEmail(email);
  const contact = await ensureContactRow(normalized, name);
  const profile = toContactProfile(contact);

  const block = await latestSignatureBlock(normalized);
  if (!block) return profile;

  const hash = hashSignatureBlock(block);
  if (contact.extracted_sig_hash === hash) return profile;

  const phones = mergePhones(profile.phones, extractPhones(block), "signature");
  await saveExtractedProfile(normalized, { phones }, null);

  const aiNeeded =
    !(profile.manualFields.includes("company") && profile.manualFields.includes("job_title"));
  if (!aiNeeded) {
    await saveExtractedProfile(normalized, {}, hash);
  } else if (await isAiAvailable()) {
    try {
      const { company, jobTitle } = await extractCompanyAndRole(block);
      await saveExtractedProfile(normalized, { company, jobTitle }, hash);
    } catch (err) {
      console.warn("[contact-profile] AI extraction skipped:", err);
    }
  }

  const fresh = await ensureContactRow(normalized, name);
  return toContactProfile(fresh);
}
