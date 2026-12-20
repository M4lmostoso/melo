/**
 * Free local gate before any AI call. Deliberately permissive: precision comes
 * from the model plus the verbatim-evidence check. It only has to keep away
 * mail that cannot carry a commitment (bulk mail, CC copies, no time/commitment
 * wording at all).
 */

const L = "(?<!\\p{L})"; // no letter before (\b is ASCII-only)
const R = "(?!\\p{L})"; // no letter after

const HINTS = [
  // Italian — time
  "entro", "domani", "dopodomani", "oggi", "stasera", "stamattina",
  "luned[iì]", "marted[iì]", "mercoled[iì]", "gioved[iì]", "venerd[iì]", "sabato", "domenica",
  "settimana prossima", "prossima settimana", "fine mese", "fine settimana", "in giornata", "al pi[uù] presto", "asap",
  // Italian — commitments and requests
  "ti (?:mando|invio|giro|faccio sapere|aggiorno|richiamo)", "vi (?:mando|invio|giro|faccio sapere|aggiorno)",
  "aspetto", "attendo", "resto in attesa", "mi (?:mandi|invii|giri|fai sapere|confermi)", "mandami", "inviami", "girami",
  "puoi", "potresti", "riesci a", "riusciresti", "me lo mandi",
  // Italian — formal (Lei) and plural forms, normal in business mail
  "le (?:mando|invio|giro|far[oò] sapere|faccio sapere|far[oò] avere)", "vi (?:chiedo|prego)", "la prego",
  "potete", "potreste", "pu[oò]", "potrebbe", "appena possibile", "quanto prima",
  "mander[oò]", "invier[oò]", "far[oò] avere", "mander[aà]", "invier[aà]", "manderete", "invierete",
  // English
  "by (?:monday|tuesday|wednesday|thursday|friday|tomorrow|eod|end of|next)", "tomorrow", "tonight", "next week",
  "i'?ll (?:send|get back|let you know|follow up)", "i will (?:send|get back|let you know|follow up)",
  "could you", "can you", "please send", "waiting for", "looking forward to receiving",
];

export const COMMITMENT_HINT_RE = new RegExp(
  `${L}(?:${HINTS.join("|")})${R}|\\d{1,2}[/.-]\\d{1,2}`,
  "iu",
);

const BULK_CATEGORIES = new Set(["Promotions", "Newsletters", "Social", "Updates"]);

const ADDRESS_RE = /[^\s<>,;"'()]+@[^\s<>,;"'()]+/g;

function addressesIn(field: string | null): string[] {
  return (field ?? "").toLowerCase().match(ADDRESS_RE) ?? [];
}

export interface PrefilterEnvelope {
  fromAddress: string | null;
  toAddresses: string | null;
  isFromUser: boolean;
  userAddresses: Set<string>;
  hasListUnsubscribe: boolean;
  category: string | null;
  inSpamOrTrash: boolean;
}

/**
 * The checks that need no body: run them first, so newsletters and CC copies
 * are rejected without parsing their HTML on the UI thread.
 */
export function passesEnvelopeChecks(input: PrefilterEnvelope): boolean {
  if (input.inSpamOrTrash || input.hasListUnsubscribe) return false;
  if (input.category && BULK_CATEGORIES.has(input.category)) return false;
  if (!input.isFromUser) {
    // Only mail addressed to the user directly: a CC copy is rarely a request to them.
    const to = addressesIn(input.toAddresses);
    if (!to.some((a) => input.userAddresses.has(a))) return false;
  }
  return true;
}

export function passesPrefilter(input: PrefilterEnvelope & { newText: string }): boolean {
  if (!passesEnvelopeChecks(input)) return false;
  if (!input.newText.trim()) return false;
  return COMMITMENT_HINT_RE.test(input.newText);
}
