/**
 * Is the sender who they seem to be? Pure rules over the From line, measured
 * against the people the user actually writes to. The link scanner
 * (`phishingDetector.ts`) looks at the body; a message asking to change an IBAN
 * "from" a known supplier has no link at all.
 *
 * Nothing here says "this is a fraud": each rule states a fact the user can
 * check, and a sender the user has already written to is never questioned.
 */

export type SenderWarning =
  /** The name carries an address of another organisation: `"bank@x.it" <a@evil.example>`. */
  | { kind: "address-in-name"; shown: string }
  /** The sender's domain imitates one the user deals with. */
  | { kind: "lookalike-domain"; domain: string; like: string }
  /** The user's own name, on an address that is not theirs. */
  | { kind: "own-name"; name: string }
  /** The name of somebody the user writes to, on an address never written to. */
  | { kind: "known-name"; name: string; usual: string };

export interface SenderFacts {
  /** The user's addresses, lower case. */
  ownAddresses: ReadonlySet<string>;
  /** The user's own names, as `nameKey` gives them. */
  ownNames: ReadonlySet<string>;
  /** Addresses the user has written to, lower case. */
  known: ReadonlySet<string>;
  /** `nameKey` → the known addresses that go by that name. */
  knownNames: ReadonlyMap<string, readonly string[]>;
  /** Organisation domains of `known` and `ownAddresses`. */
  knownDomains: ReadonlySet<string>;
}

/** Providers anybody can get an address from: sharing one means nothing. */
const PUBLIC_PROVIDERS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "outlook.it", "hotmail.com", "hotmail.it", "live.com", "live.it",
  "msn.com", "yahoo.com", "yahoo.it", "ymail.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me",
  "protonmail.com", "gmx.com", "gmx.net", "libero.it", "virgilio.it", "alice.it", "tim.it", "tin.it", "tiscali.it",
  "fastweb.it", "fastwebnet.it", "aruba.it", "pec.it", "legalmail.it", "orange.fr", "free.fr", "wanadoo.fr",
]);

/** Services that write in a member's name from their own address, by design. */
const MEMBER_SERVICES = new Set(["linkedin.com", "meetup.com", "facebookmail.com", "github.com"]);

const COUNTRY_SECOND_LEVEL = new Set(["co", "com", "org", "net", "gov", "edu", "ac", "gob", "or", "ne"]);

/** `mail.x.co.uk` → `x.co.uk`; the part somebody had to register. */
export function organisationDomain(addressOrHost: string): string {
  const host = addressOrHost.slice(addressOrHost.lastIndexOf("@") + 1).trim().toLowerCase().replace(/\.$/, "");
  const labels = host.split(".");
  const keep = labels.length > 2 && labels[labels.length - 1]!.length === 2 && COUNTRY_SECOND_LEVEL.has(labels[labels.length - 2]!) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

/**
 * A name as it is compared: no accents, case, punctuation or word order
 * ("ROSSI, Mario" = "Mario Rossi"), no bracketed company. Empty for a single
 * word — "Marco" or "Support" belongs to too many people.
 */
export function nameKey(name: string | null | undefined): string {
  if (!name) return "";
  const words = name
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1);
  return words.length < 2 ? "" : words.sort().join(" ");
}

export function buildSenderFacts(input: {
  ownAddresses: Iterable<string>;
  ownNames: Iterable<string | null>;
  known: Iterable<string>;
  nameOf: (address: string) => string | null | undefined;
}): SenderFacts {
  const ownAddresses = new Set([...input.ownAddresses].map((a) => a.toLowerCase()));
  const ownNames = new Set([...input.ownNames].map(nameKey).filter(Boolean));
  const known = new Set([...input.known].map((a) => a.toLowerCase()).filter((a) => a.includes("@")));
  const knownNames = new Map<string, string[]>();
  for (const address of known) {
    if (ownAddresses.has(address)) continue;
    const key = nameKey(input.nameOf(address));
    if (key && !ownNames.has(key)) knownNames.set(key, [...(knownNames.get(key) ?? []), address]);
  }
  const knownDomains = new Set([...known, ...ownAddresses].map(organisationDomain));
  return { ownAddresses, ownNames, known, knownNames, knownDomains };
}

/** Letters that pass for others at a glance, folded together. */
function skeleton(label: string): string {
  return label
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/rn/g, "m")
    .replace(/vv/g, "w")
    .replace(/[1i|]/g, "l")
    .replace(/0/g, "o")
    .replace(/5/g, "s");
}

/** One letter added, dropped, changed or swapped with its neighbour. */
function oneSlipApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let start = 0;
  while (start < a.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const restA = a.slice(start, endA);
  const restB = b.slice(start, endB);
  // studio1 / studio2 are two customers, not one and its impostor.
  if (/^\d*$/.test(restA) && /^\d*$/.test(restB)) return false;
  if (restA.length <= 1 && restB.length <= 1) return true;
  return restA.length === 2 && restB.length === 2 && restA[0] === restB[1] && restA[1] === restB[0];
}

/** The known domain `domain` imitates, if any. */
function imitated(domain: string, knownDomains: ReadonlySet<string>): string | null {
  const label = domain.split(".")[0]!;
  if (label.length < 5) return null;
  for (const known of knownDomains) {
    const knownLabel = known.split(".")[0]!;
    // Same name under another suffix (x.it / x.com) is usually the same firm.
    if (knownLabel === label || knownLabel.length < 5) continue;
    if (skeleton(label) === skeleton(knownLabel)) return known;
    if (Math.min(label.length, knownLabel.length) >= 7 && oneSlipApart(label, knownLabel)) return known;
  }
  return null;
}

export function checkSender(
  fromName: string | null | undefined,
  fromAddress: string | null | undefined,
  facts: SenderFacts,
): SenderWarning[] {
  const address = fromAddress?.trim().toLowerCase();
  if (!address?.includes("@")) return [];
  if (facts.ownAddresses.has(address) || facts.known.has(address)) return [];

  const name = fromName?.trim() ?? "";
  const domain = organisationDomain(address);
  const warnings: SenderWarning[] = [];

  // PEC envelopes ("Per conto di: x@y") and mailing lists ("x@y via List")
  // carry the author's address in the name by design, and say so.
  const relayed = /^per conto di\b|^on behalf of\b|\bvia\b|\btramite\b/i.test(name);
  const shown = relayed ? undefined : name.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/)?.[0].toLowerCase();
  if (shown && organisationDomain(shown) !== domain) warnings.push({ kind: "address-in-name", shown });

  if (!facts.knownDomains.has(domain)) {
    const like = imitated(domain, facts.knownDomains);
    if (like) warnings.push({ kind: "lookalike-domain", domain, like });
  }

  const key = relayed || MEMBER_SERVICES.has(domain) ? "" : nameKey(name);
  // A colleague's second address at the same firm is nothing to report.
  const sameFirm = (other: string) => !PUBLIC_PROVIDERS.has(domain) && organisationDomain(other) === domain;
  if (key && facts.ownNames.has(key)) {
    if (![...facts.ownAddresses].some(sameFirm)) warnings.push({ kind: "own-name", name });
  } else {
    const usual = key ? facts.knownNames.get(key) : undefined;
    if (usual && !usual.some(sameFirm)) warnings.push({ kind: "known-name", name, usual: usual[0]! });
  }
  return warnings;
}
