import { getDb } from "@/services/db/connection";
import {
  ensureContactRow,
  getContactByEmail,
  mergePhones,
  parseProfileFields,
  saveExtractedProfile,
  toContactProfile,
  type ContactProfile,
} from "@/services/db/contacts";
import { extractCompanyAndRole, isAiAvailable } from "@/services/ai/aiService";
import { normalizeEmail } from "@/utils/emailUtils";
import { extractPhones, extractSignatureBlock, hashSignatureBlock } from "./signatureParse";

const EMPTY_PROFILE: ContactProfile = {
  displayName: null,
  company: null,
  jobTitle: null,
  phones: [],
  manualFields: [],
};

/**
 * Hashes already processed for senders that have no contact row (nothing worth
 * storing was found): keeps a no-reply sender from costing an AI call on every
 * open without creating a row for it.
 */
const seenWithoutRow = new Map<string, string>();

/** Words (>= 3 letters) of the sender's name and address local part. */
function identityTokens(email: string, names: (string | null | undefined)[]): string[] {
  const local = email.split("@")[0] ?? "";
  const words = [local, ...names.filter((n): n is string => !!n)]
    .flatMap((s) => s.toLowerCase().split(/[^\p{L}]+/u))
    .filter((w) => w.length >= 3);
  return [...new Set(words)];
}

/**
 * A bare reply ("Ok grazie\nInviato da iPhone") is not a signature: accept a
 * block only when it has a "--" delimiter line, a phone number, or the
 * sender's own name / address words.
 */
function looksLikeSignature(block: string, tokens: string[]): boolean {
  if (block.split("\n").some((l) => /^--\s*$/.test(l.trim()))) return true;
  if (extractPhones(block).length > 0) return true;
  const lower = block.toLowerCase();
  return tokens.some((tok) => lower.includes(tok));
}

/**
 * Newest signature-like block among the sender's latest 3 messages.
 * Two phases: filter columns sit after the body columns, so scanning them for
 * every row of a prolific sender walks each body's overflow chain. Phase A
 * reads only leading columns via idx_messages_from_lower; phase B filters <=20 rows
 * by primary key.
 */
async function latestSignatureBlock(email: string, tokens: string[]): Promise<string> {
  const db = await getDb();
  const candidates = await db.select<{ account_id: string; id: string; date: number }[]>(
    "SELECT account_id, id, date FROM messages WHERE LOWER(from_address) = $1 ORDER BY date DESC LIMIT 20",
    [email.trim().toLowerCase()],
  );
  if (candidates.length === 0) return "";
  const params: unknown[] = [];
  const keys = candidates.map((c) => {
    params.push(c.account_id, c.id);
    return `($${params.length - 1}, $${params.length})`;
  });
  // Same trash/spam rule as the attachment library (db/attachments.ts).
  const rows = await db.select<{ body_text: string | null }[]>(
    `SELECT m.body_text FROM messages m
      WHERE (m.account_id, m.id) IN (VALUES ${keys.join(", ")})
        AND m.is_draft = 0 AND m.body_text IS NOT NULL
        AND m.is_trashed = 0
        AND NOT EXISTS (SELECT 1 FROM labels l WHERE l.account_id = m.account_id
          AND l.id IN ('TRASH', 'SPAM') AND l.imap_folder_path = m.imap_folder)
        AND COALESCE(m.gmail_label_ids, '') NOT LIKE '%"SPAM"%'
        AND COALESCE(m.gmail_label_ids, '') NOT LIKE '%"TRASH"%'
      ORDER BY m.date DESC LIMIT 3`,
    params,
  );
  for (const r of rows) {
    const block = extractSignatureBlock(r.body_text ?? "");
    if (block.trim() && looksLikeSignature(block, tokens)) return block;
  }
  return "";
}

async function refreshInner(
  email: string,
  name: string | null,
  setCurrent: (p: ContactProfile) => void,
): Promise<ContactProfile> {
  const normalized = normalizeEmail(email);
  // Read only: a row is created further down, and only when there is data to store.
  const contact = await getContactByEmail(normalized);
  const profile = contact ? toContactProfile(contact) : { ...EMPTY_PROFILE };
  setCurrent(profile);

  const block = await latestSignatureBlock(
    normalized,
    identityTokens(normalized, [name, contact?.display_name]),
  );
  if (!block) return profile;

  const hash = hashSignatureBlock(block);
  const knownHash = contact ? contact.extracted_sig_hash : seenWithoutRow.get(normalized);
  if (knownHash === hash) return profile;

  let hasRow = contact !== null;
  let wrote = false;
  const ensureRow = async () => {
    if (!hasRow) await ensureContactRow(normalized, name);
    hasRow = true;
  };

  // No phone in the new block = keep the stored ones (never clear).
  const found = extractPhones(block);
  if (found.length > 0) {
    await ensureRow();
    await saveExtractedProfile(normalized, { phones: mergePhones(profile.phones, found, "signature") }, null);
    wrote = true;
  }

  // Manual and Google values win over the AI; AI-derived values follow the signature.
  const google = contact ? parseProfileFields(contact.google_fields) : [];
  const locked = (f: "company" | "job_title") =>
    profile.manualFields.includes(f) || google.includes(f);
  const recordHash = async () => {
    if (hasRow) await saveExtractedProfile(normalized, {}, hash);
    else seenWithoutRow.set(normalized, hash);
  };

  if (locked("company") && locked("job_title")) {
    await recordHash();
  } else if (await isAiAvailable()) {
    try {
      const { company, jobTitle } = await extractCompanyAndRole(block);
      // null = the AI found nothing: no change, never a clear.
      const patch: { company?: string; jobTitle?: string } = {};
      if (company && !locked("company")) patch.company = company;
      if (jobTitle && !locked("job_title")) patch.jobTitle = jobTitle;
      if (patch.company !== undefined || patch.jobTitle !== undefined) {
        await ensureRow();
        await saveExtractedProfile(normalized, patch, hash);
        wrote = true;
      } else {
        await recordHash();
      }
    } catch (err) {
      console.warn("[contact-profile] AI extraction skipped:", err);
    }
  }

  if (!wrote) return profile;
  const fresh = await getContactByEmail(normalized);
  return fresh ? toContactProfile(fresh) : profile;
}

/**
 * Fill phones (regex) and company/role (AI, `auto` lane) from the contact's
 * latest signature. The hash is stored only after a successful AI pass, so a
 * paused/failed provider retries later. display_name is never touched here,
 * nothing is ever cleared, and the contact row is created only when there is
 * something to store.
 * Never rejects: called fire-and-forget from the UI.
 */
export async function refreshContactProfile(
  email: string,
  name: string | null,
): Promise<ContactProfile> {
  let current: ContactProfile | null = null;
  try {
    return await refreshInner(email, name, (p) => {
      current = p;
    });
  } catch (err) {
    console.warn("[contact-profile] refresh failed:", err);
    return current ?? EMPTY_PROFILE;
  }
}
