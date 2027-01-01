import { getDb } from "@/services/db/connection";
import { getAllAccounts } from "@/services/db/accounts";
import { getAllAliasEmails } from "@/services/db/sendAsAliases";
import { getSetting } from "@/services/db/settings";
import { isPhishingAllowlisted } from "@/services/db/phishingAllowlist";
import { useContactsStore } from "@/stores/contactsStore";
import { buildSenderFacts, checkSender, type SenderFacts, type SenderWarning } from "@/utils/senderWarnings";

/** Who the user writes to changes slowly; opening a thread must not re-read it per message. */
const FACTS_TTL_MS = 10 * 60_000;

let cached: { at: number; facts: Promise<SenderFacts> } | null = null;

export function clearSenderFactsCache(): void {
  cached = null;
}

async function loadFacts(): Promise<SenderFacts> {
  const [accounts, aliases, db] = await Promise.all([getAllAccounts(), getAllAliasEmails(), getDb()]);
  const own = new Set<string>();
  for (const a of accounts) {
    own.add(a.email.toLowerCase());
    if (a.imap_username?.includes("@")) own.add(a.imap_username.toLowerCase());
  }
  for (const a of aliases) own.add(a.email.toLowerCase());

  const addresses = [...own];
  const slots = addresses.map((_, i) => `$${i + 1}`).join(", ");
  // Everybody the user has sent mail to, from any program: the participants
  // index covers the synced Sent folders, `contacts` what Melo itself sent.
  const rows = await db.select<{ email: string }[]>(
    `SELECT DISTINCT r.email AS email
       FROM message_participants s
       JOIN message_participants r ON r.account_id = s.account_id AND r.message_id = s.message_id
      WHERE s.role = 'from' AND r.role IN ('to', 'cc') AND s.email IN (${slots || "NULL"})
     UNION
     SELECT email FROM contacts WHERE last_contacted_at IS NOT NULL`,
    addresses,
  );
  const names = useContactsStore.getState().contactsMap;
  return buildSenderFacts({
    ownAddresses: own,
    ownNames: accounts.map((a) => a.display_name),
    known: rows.map((r) => r.email),
    nameOf: (address) => names[address],
  });
}

function getFacts(): Promise<SenderFacts> {
  if (!cached || Date.now() - cached.at > FACTS_TTL_MS) {
    const entry = { at: Date.now(), facts: loadFacts() };
    cached = entry;
    entry.facts.catch(() => {
      if (cached === entry) cached = null;
    });
  }
  return cached.facts;
}

/**
 * The warnings to show over a message. Follows the phishing detection toggle
 * and the "trust this sender" list, like the link scanner.
 */
export async function getSenderWarnings(
  accountId: string,
  fromName: string | null,
  fromAddress: string | null,
): Promise<SenderWarning[]> {
  if (!fromAddress) return [];
  if ((await getSetting("phishing_detection_enabled")) === "false") return [];
  const warnings = checkSender(fromName, fromAddress, await getFacts());
  if (warnings.length === 0 || (await isPhishingAllowlisted(accountId, fromAddress))) return [];
  return warnings;
}
