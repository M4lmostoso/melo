import { getDb, selectFirstBy } from "./connection";
import {
  formatAddress,
  normalizeEmail,
  parseAddressList,
  type ParsedAddress,
} from "@/utils/emailUtils";
import { isParticipantsIndexReady } from "@/services/contacts/participantsIndex";
import type { ContactPhone } from "@/services/contacts/signatureParse";

export interface DbContact {
  id: string;
  email: string;
  display_name: string | null;
  avatar_url: string | null;
  frequency: number;
  last_contacted_at: number | null;
  notes: string | null;
  company: string | null;
  job_title: string | null;
  /** JSON array of ContactPhone */
  phones: string | null;
  /** JSON array of ProfileField */
  manual_fields: string | null;
  /** JSON array of ProfileField last written by Google Contacts ("company" / "job_title") */
  google_fields: string | null;
  extracted_sig_hash: string | null;
  extracted_at: number | null;
}

export type ProfileField = "display_name" | "company" | "job_title" | "phones";

export interface ContactProfile {
  displayName: string | null;
  company: string | null;
  jobTitle: string | null;
  phones: ContactPhone[];
  manualFields: ProfileField[];
}

function parseJsonArray(raw: string | null | undefined): unknown[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

const PROFILE_FIELDS: readonly ProfileField[] = ["display_name", "company", "job_title", "phones"];

/** Parse a JSON array of profile field names, dropping anything unknown. */
export function parseProfileFields(raw: string | null | undefined): ProfileField[] {
  return parseJsonArray(raw).filter(
    (f): f is ProfileField => typeof f === "string" && PROFILE_FIELDS.includes(f as ProfileField),
  );
}

/** Parse the stored phones JSON, keeping only entries with a string value. */
function parsePhones(raw: string | null | undefined): ContactPhone[] {
  return parseJsonArray(raw).filter(
    (p): p is ContactPhone =>
      typeof p === "object" && p !== null && typeof (p as { value?: unknown }).value === "string",
  );
}

export function toContactProfile(c: DbContact): ContactProfile {
  return {
    displayName: c.display_name ?? null,
    company: c.company ?? null,
    jobTitle: c.job_title ?? null,
    phones: parsePhones(c.phones),
    manualFields: parseProfileFields(c.manual_fields),
  };
}

export interface ContactAttachment {
  id: string;
  message_id: string;
  account_id: string;
  filename: string;
  mime_type: string | null;
  size: number | null;
  date: number;
}

export interface SameDomainContact {
  email: string;
  display_name: string | null;
  avatar_url: string | null;
}

/**
 * Search contacts by email or name prefix for autocomplete.
 * Falls back to from_name from messages when display_name is null,
 * so contacts whose name appears in email headers are still found by name.
 */
export async function searchContacts(
  query: string,
  limit = 10,
): Promise<DbContact[]> {
  const db = await getDb();
  const pattern = `%${query}%`;
  // `= +c.email`, never `= c.email`: the column's TEXT affinity would be
  // applied to LOWER(from_address), which then no longer matches the
  // affinity-less expression index idx_messages_from_lower — SQLite falls
  // back to scanning messages once per contact (2.4 s per keystroke on a
  // 1.3 GB DB, 205 contacts). The unary + strips the affinity: ~10 ms.
  return db.select<DbContact[]>(
    `SELECT c.id, c.email,
       COALESCE(c.display_name, (
         SELECT from_name FROM messages
         WHERE LOWER(from_address) = +c.email AND from_name IS NOT NULL AND from_name != ''
         ORDER BY date DESC LIMIT 1
       )) as display_name,
       c.avatar_url, c.frequency, c.last_contacted_at, c.notes
     FROM contacts c
     WHERE c.email LIKE $1
        OR c.display_name LIKE $1
        OR EXISTS (
          SELECT 1 FROM messages
          WHERE LOWER(from_address) = +c.email AND from_name LIKE $1
        )
     ORDER BY
       CASE
         -- Tier 0: matches a stored contact name (display_name in the DB)
         WHEN c.display_name LIKE $1 THEN 0
         -- Tier 1: matches a name associated with the email in past messages
         WHEN EXISTS (SELECT 1 FROM messages WHERE LOWER(from_address) = +c.email AND from_name LIKE $1) THEN 1
         -- Tier 2: matches only on the email address itself
         ELSE 2
       END,
       c.frequency DESC,
       display_name ASC
     LIMIT $2`,
    [pattern, limit],
  );
}

/**
 * Stored contact names (contacts.display_name) for the given addresses,
 * keyed by normalized email. Addresses with no stored name are absent.
 */
export async function getContactNames(
  emails: string[],
): Promise<Record<string, string>> {
  const unique = [...new Set(emails.map(normalizeEmail).filter(Boolean))];
  if (unique.length === 0) return {};
  const db = await getDb();
  const placeholders = unique.map((_, i) => `$${i + 1}`).join(", ");
  const rows = await db.select<{ email: string; display_name: string }[]>(
    `SELECT email, display_name FROM contacts
     WHERE email IN (${placeholders})
       AND display_name IS NOT NULL AND TRIM(display_name) != ''`,
    unique,
  );
  const map: Record<string, string> = {};
  for (const r of rows) map[r.email.toLowerCase()] = r.display_name.trim();
  return map;
}

/**
 * Rewrite recipient entries so the display name is the one stored in the
 * contacts DB, not the one the address carried in a message header. A reply
 * prefills `"Rossi Mario (EXT)" <m@x>` from the original mail even after the
 * user renamed the contact — the user's edit must win in chips and on the wire.
 * Entries without a stored name keep their own; on DB error the input is
 * returned unchanged (a name lookup must never block a send).
 */
export async function applyContactNames(addresses: string[]): Promise<string[]> {
  if (addresses.length === 0) return addresses;
  try {
    const parsed = addresses.map((a) => parseAddressList(a)[0] ?? null);
    const names = await getContactNames(
      parsed.filter((p): p is ParsedAddress => p !== null).map((p) => p.email),
    );
    return addresses.map((orig, i) => {
      const p = parsed[i];
      const stored = p ? names[p.email.toLowerCase()] : undefined;
      if (!p || !stored || stored === p.name) return orig;
      return formatAddress({ name: stored, email: p.email });
    });
  } catch (err) {
    console.warn("[contacts] applyContactNames failed, keeping header names:", err);
    return addresses;
  }
}

/**
 * Build an email → display-name map learned from message headers.
 * For each sender address, picks the most recent non-empty `from_name` seen.
 *
 * This lets the UI resolve a friendly name for an address even when a *specific*
 * message has an empty `from_name` (common for self-sent / IMAP messages) and the
 * address isn't a stored contact — the name is borrowed from any other message
 * where that same address did carry a name.
 */
export async function getLearnedNamesFromMessages(): Promise<Record<string, string>> {
  const db = await getDb();
  // Join each address to its most recent message that carries a non-empty name.
  // Avoids window functions for maximum SQLite-build compatibility; the JS map
  // dedupes the rare case of two messages sharing the same max date.
  const rows = await db.select<{ email: string; name: string }[]>(
    `SELECT m.from_address as email, m.from_name as name
       FROM messages m
       JOIN (
         SELECT LOWER(from_address) AS addr, MAX(date) AS maxdate
         FROM messages
         WHERE from_address IS NOT NULL AND from_address != ''
           AND from_name IS NOT NULL AND from_name != ''
         GROUP BY LOWER(from_address)
       ) latest
         ON LOWER(m.from_address) = latest.addr AND m.date = latest.maxdate
      WHERE m.from_name IS NOT NULL AND m.from_name != ''`,
  );
  const map: Record<string, string> = {};
  for (const r of rows) {
    if (r.email && r.name) map[r.email.toLowerCase()] = r.name;
  }
  return map;
}

/**
 * Get all contacts, ordered by frequency descending.
 */
export async function getAllContacts(
  limit = 10_000,
  offset = 0,
): Promise<DbContact[]> {
  const db = await getDb();
  return db.select<DbContact[]>(
    `SELECT * FROM contacts
     ORDER BY frequency DESC, display_name ASC
     LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
}

/**
 * Update a contact's display name.
 */
export async function updateContact(
  id: string,
  displayName: string | null,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE contacts SET display_name = $1, updated_at = unixepoch() WHERE id = $2`,
    [displayName, id],
  );
}

/**
 * Delete a contact by ID.
 */
export async function deleteContact(id: string): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM contacts WHERE id = $1", [id]);
}

/**
 * Upsert a contact — bumps frequency if already exists.
 * A non-null displayName takes priority over whatever is currently stored.
 */
export async function upsertContact(
  email: string,
  displayName: string | null,
): Promise<void> {
  const db = await getDb();
  const id = crypto.randomUUID();
  await db.execute(
    `INSERT INTO contacts (id, email, display_name, last_contacted_at)
     VALUES ($1, $2, $3, unixepoch())
     ON CONFLICT(email) DO UPDATE SET
       display_name = COALESCE($3, display_name),
       frequency = frequency + 1,
       last_contacted_at = unixepoch(),
       updated_at = unixepoch()`,
    [id, normalizeEmail(email), displayName],
  );
}

/**
 * Import a contact from an external source (e.g. Google Contacts sync).
 * Does not increment frequency or update last_contacted_at — those reflect
 * real email interactions only. New contacts start at frequency 0.
 */
export async function importContact(
  email: string,
  displayName: string | null,
  extras?: { phones?: ContactPhone[]; company?: string | null; jobTitle?: string | null },
): Promise<void> {
  const db = await getDb();
  const id = crypto.randomUUID();
  await db.execute(
    `INSERT INTO contacts (id, email, display_name, frequency, last_contacted_at)
     VALUES ($1, $2, $3, 0, NULL)
     ON CONFLICT(email) DO UPDATE SET
       display_name = CASE WHEN COALESCE(manual_fields, '') LIKE '%"display_name"%'
         THEN display_name ELSE COALESCE($3, display_name) END,
       updated_at = unixepoch()`,
    [id, normalizeEmail(email), displayName],
  );
  if (extras && (extras.phones?.length || extras.company || extras.jobTitle)) {
    const row = await ensureContactRow(email, displayName);
    const manual = parseProfileFields(row.manual_fields);
    const patch: { company?: string | null; jobTitle?: string | null; phones?: ContactPhone[] } = {};
    if (extras.company) patch.company = extras.company;
    if (extras.jobTitle) patch.jobTitle = extras.jobTitle;
    if (extras.phones?.length) {
      patch.phones = mergePhones(toContactProfile(row).phones, extras.phones, "google");
    }
    await saveExtractedProfile(email, patch, null);
    // Remember which fields Google owns, so the signature AI never overwrites them.
    const google = parseProfileFields(row.google_fields);
    const written: ProfileField[] = [];
    if (patch.company && !manual.includes("company")) written.push("company");
    if (patch.jobTitle && !manual.includes("job_title")) written.push("job_title");
    const next = [...new Set([...google, ...written])];
    if (next.length !== google.length) {
      await db.execute(
        "UPDATE contacts SET google_fields = $1 WHERE email = $2",
        [JSON.stringify(next), normalizeEmail(email)],
      );
    }
  }
}

export async function getContactByEmail(
  email: string,
): Promise<DbContact | null> {
  return selectFirstBy<DbContact>(
    "SELECT * FROM contacts WHERE email = $1 LIMIT 1",
    [normalizeEmail(email)],
  );
}

export interface ContactStats {
  emailCount: number;
  firstEmail: number | null;
  lastEmail: number | null;
}

export async function getContactStats(
  email: string,
): Promise<ContactStats> {
  const db = await getDb();
  const rows = await db.select<{ cnt: number; first_date: number | null; last_date: number | null }[]>(
    `SELECT COUNT(*) as cnt, MIN(date) as first_date, MAX(date) as last_date
     FROM messages WHERE LOWER(from_address) = $1`,
    [normalizeEmail(email)],
  );
  const row = rows[0];
  return {
    emailCount: row?.cnt ?? 0,
    firstEmail: row?.first_date ?? null,
    lastEmail: row?.last_date ?? null,
  };
}

export async function getRecentThreadsWithContact(
  email: string,
  limit = 20,
): Promise<{ thread_id: string; subject: string | null; last_message_at: number | null }[]> {
  const db = await getDb();
  if (await isParticipantsIndexReady()) {
    return db.select(
      `SELECT DISTINCT t.id as thread_id, t.subject, t.last_message_at
       FROM message_participants p
       JOIN threads t ON t.account_id = p.account_id AND t.id = p.thread_id
       WHERE p.email = $1
       ORDER BY t.last_message_at DESC
       LIMIT $2`,
      [normalizeEmail(email), limit],
    );
  }
  return db.select(
    `SELECT DISTINCT t.id as thread_id, t.subject, t.last_message_at
     FROM threads t
     INNER JOIN messages m ON m.account_id = t.account_id AND m.thread_id = t.id
     WHERE LOWER(m.from_address) = $1
     ORDER BY t.last_message_at DESC
     LIMIT $2`,
    [normalizeEmail(email), limit],
  );
}

export async function updateContactAvatar(
  email: string,
  avatarUrl: string,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE contacts SET avatar_url = $1, updated_at = unixepoch() WHERE email = $2",
    [avatarUrl, normalizeEmail(email)],
  );
}

/**
 * Update a contact's notes by email.
 */
export async function updateContactNotes(
  email: string,
  notes: string | null,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE contacts SET notes = $1, updated_at = unixepoch() WHERE email = $2",
    [notes || null, normalizeEmail(email)],
  );
}

/**
 * Get recent non-inline attachments from a contact.
 */
export async function getAttachmentsFromContact(
  email: string,
  limit = 20,
): Promise<ContactAttachment[]> {
  const db = await getDb();
  return db.select<ContactAttachment[]>(
    `SELECT a.id, a.message_id, a.account_id, a.filename, a.mime_type, a.size, m.date
     FROM attachments a
     INNER JOIN messages m ON m.account_id = a.account_id AND m.id = a.message_id
     WHERE LOWER(m.from_address) = $1 AND a.is_inline = 0 AND a.filename IS NOT NULL
     ORDER BY m.date DESC
     LIMIT $2`,
    [normalizeEmail(email), limit],
  );
}

/** Search a sender's non-inline attachments by filename (covers all, not just recent). */
export async function searchContactAttachments(
  email: string,
  query: string,
  limit = 100,
): Promise<ContactAttachment[]> {
  const db = await getDb();
  const escaped = query.replace(/[\\%_]/g, (ch) => "\\" + ch);
  return db.select<ContactAttachment[]>(
    `SELECT a.id, a.message_id, a.account_id, a.filename, a.mime_type, a.size, m.date
     FROM attachments a
     INNER JOIN messages m ON m.account_id = a.account_id AND m.id = a.message_id
     WHERE LOWER(m.from_address) = $1 AND a.is_inline = 0 AND a.filename IS NOT NULL
       AND a.filename LIKE $2 ESCAPE '\\'
     ORDER BY m.date DESC
     LIMIT $3`,
    [normalizeEmail(email), `%${escaped}%`, limit],
  );
}

const PUBLIC_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com",
  "live.com", "yahoo.com", "yahoo.co.uk", "aol.com", "icloud.com",
  "me.com", "mac.com", "protonmail.com", "proton.me", "mail.com",
  "zoho.com", "yandex.com", "gmx.com", "gmx.net",
]);

/**
 * Get other contacts from the same email domain (e.g., colleagues).
 * Skips public email providers.
 */
export async function getContactsFromSameDomain(
  email: string,
  limit = 5,
): Promise<SameDomainContact[]> {
  const normalized = normalizeEmail(email);
  const atIdx = normalized.indexOf("@");
  if (atIdx === -1) return [];

  const domain = normalized.slice(atIdx + 1);
  if (PUBLIC_DOMAINS.has(domain)) return [];

  const db = await getDb();
  return db.select<SameDomainContact[]>(
    `SELECT email, display_name, avatar_url FROM contacts
     WHERE email LIKE $1 AND email != $2
     ORDER BY frequency DESC
     LIMIT $3`,
    [`%@${domain}`, normalized, limit],
  );
}

/** All other contacts at the same (non-public) domain, no limit. */
export async function getAllContactsFromSameDomain(
  email: string,
): Promise<SameDomainContact[]> {
  const normalized = normalizeEmail(email);
  const atIdx = normalized.indexOf("@");
  if (atIdx === -1) return [];
  const domain = normalized.slice(atIdx + 1);
  if (PUBLIC_DOMAINS.has(domain)) return [];

  const db = await getDb();
  return db.select<SameDomainContact[]>(
    `SELECT email, display_name, avatar_url FROM contacts
     WHERE email LIKE $1 AND email != $2
     ORDER BY frequency DESC, display_name ASC`,
    [`%@${domain}`, normalized],
  );
}

/**
 * Get the most recent auth_results JSON string for messages from this sender.
 */
export async function getLatestAuthResult(
  email: string,
): Promise<string | null> {
  const db = await getDb();
  const rows = await db.select<{ auth_results: string | null }[]>(
    `SELECT auth_results FROM messages
     WHERE LOWER(from_address) = $1 AND auth_results IS NOT NULL
     ORDER BY date DESC LIMIT 1`,
    [normalizeEmail(email)],
  );
  return rows[0]?.auth_results ?? null;
}

/** Contacts that have a stored picture: email → avatar_url. */
export async function getContactAvatars(): Promise<{ email: string; avatar_url: string }[]> {
  const db = await getDb();
  return db.select<{ email: string; avatar_url: string }[]>(
    "SELECT email, avatar_url FROM contacts WHERE avatar_url IS NOT NULL AND avatar_url != ''",
  );
}

/**
 * Return the contact row, creating it if missing. An existing row is never
 * modified (in particular `frequency` is untouched).
 */
export async function ensureContactRow(
  email: string,
  name: string | null,
): Promise<DbContact> {
  const db = await getDb();
  const normalized = normalizeEmail(email);
  const find = () =>
    db.select<DbContact[]>("SELECT * FROM contacts WHERE email = $1 LIMIT 1", [normalized]);
  const existing = (await find())[0];
  if (existing) return existing;
  await db.execute(
    "INSERT OR IGNORE INTO contacts (id, email, display_name) VALUES ($1, $2, $3)",
    [crypto.randomUUID(), normalized, name],
  );
  return (await find())[0] as DbContact;
}

const phoneDigits = (v: string) => v.replace(/\D/g, "");

/**
 * Merge phones of one automated source into the existing list: manual and
 * other-source entries survive, entries of `source` are replaced, duplicates
 * (same digits) are dropped keeping the first.
 */
export function mergePhones(
  existing: ContactPhone[],
  incoming: ContactPhone[],
  source: "google" | "signature",
): ContactPhone[] {
  const out: ContactPhone[] = [];
  const seen = new Set<string>();
  for (const p of [...existing.filter((e) => e.source !== source), ...incoming]) {
    const d = phoneDigits(p.value);
    if (!d || seen.has(d)) continue;
    seen.add(d);
    out.push(p);
  }
  return out;
}

/** Write a user-edited profile field and pin it so automation never overwrites it. */
export async function saveManualProfileField(
  email: string,
  field: ProfileField,
  value: string | ContactPhone[] | null,
): Promise<void> {
  const db = await getDb();
  const contact = await ensureContactRow(email, null);
  const manual = parseProfileFields(contact.manual_fields);
  if (!manual.includes(field)) manual.push(field);
  const stored =
    field === "phones"
      ? JSON.stringify(Array.isArray(value) ? value : [])
      : (value as string | null) || null;
  await db.execute(
    `UPDATE contacts SET ${field} = $1, manual_fields = $2, updated_at = unixepoch() WHERE email = $3`,
    [stored, JSON.stringify(manual), normalizeEmail(email)],
  );
}

/**
 * Persist automatically extracted profile data. undefined = untouched,
 * null = clear; fields pinned in `manual_fields` are skipped.
 */
export async function saveExtractedProfile(
  email: string,
  patch: {
    displayName?: string | null;
    company?: string | null;
    jobTitle?: string | null;
    phones?: ContactPhone[];
  },
  sigHash: string | null,
): Promise<void> {
  const db = await getDb();
  const contact = await ensureContactRow(email, null);
  const manual = parseProfileFields(contact.manual_fields);
  const sets: string[] = [];
  const params: unknown[] = [];
  const add = (col: ProfileField, v: unknown) => {
    if (v === undefined || manual.includes(col)) return;
    params.push(v);
    sets.push(`${col} = $${params.length}`);
  };
  add("display_name", patch.displayName);
  add("company", patch.company);
  add("job_title", patch.jobTitle);
  add("phones", patch.phones === undefined ? undefined : JSON.stringify(patch.phones));
  if (sigHash !== null) {
    params.push(sigHash);
    sets.push(`extracted_sig_hash = $${params.length}`);
    sets.push("extracted_at = unixepoch()");
  }
  if (sets.length === 0) return;
  params.push(normalizeEmail(email));
  await db.execute(
    `UPDATE contacts SET ${sets.join(", ")}, updated_at = unixepoch() WHERE email = $${params.length}`,
    params,
  );
}
