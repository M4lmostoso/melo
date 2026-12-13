export type PhoneType = "mobile" | "work" | "other";

export interface ContactPhone {
  value: string;
  type: PhoneType | null;
  source: "google" | "signature" | "manual";
}

const MAX_BLOCK_LINES = 15;

const REPLY_HEADER_RES: RegExp[] = [
  /^on\b.{0,200}\bwrote:?\s*$/i,
  /^il\b.{0,200}\bha scritto:?\s*$/i,
  /^-{2,}\s*(original message|messaggio originale|forwarded message)\s*-{2,}$/i,
  /^_{5,}$/,
];

function isReplyHeaderStart(lines: string[], i: number): boolean {
  const line = (lines[i] ?? "").trim();
  if (REPLY_HEADER_RES.some((re) => re.test(line))) return true;
  // Outlook-style: "Da: x" followed shortly by "Inviato:" / "From:" + "Sent:"
  if (/^(da|from):/i.test(line)) {
    for (let j = i + 1; j <= i + 3 && j < lines.length; j++) {
      if (/^(inviato|sent|date|data):/i.test((lines[j] ?? "").trim())) return true;
    }
  }
  return false;
}

export function extractSignatureBlock(bodyText: string): string {
  const lines = (bodyText ?? "").replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (isReplyHeaderStart(lines, i)) break;
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed.startsWith(">")) continue;
    if (trimmed) kept.push(trimmed);
  }
  return kept.slice(-MAX_BLOCK_LINES).join("\n");
}

const LABEL_RE =
  /(?:^|[^\p{L}\d])(telefono|tel|phone|cellulare|cell|mobile|mob|ufficio|office|fax|[mt])(?=\s*[.:]|\s+[+\d(])/giu;
const NUMBER_RE = /(?:\+|00)?\d[\d\s().\-/]{4,}\d/g;
const NON_PHONE_LINE_RE = /\b(p\.?\s*iva|partita\s+iva|vat|iban|c\.?f\.?|cod(?:ice)?\.?\s*fisc|ordine|order|cap)\b/i;
const DATE_RE = /^\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}$/;

type LabelKind = PhoneType | "fax";

function labelKind(word: string): LabelKind {
  const w = word.toLowerCase();
  if (w === "fax") return "fax";
  if (w === "cell" || w === "cellulare" || w === "mobile" || w === "mob" || w === "m") return "mobile";
  if (w === "t" || w === "tel" || w === "telefono" || w === "phone" || w === "ufficio" || w === "office")
    return "work";
  return "other";
}

export function extractPhones(block: string): ContactPhone[] {
  const out: ContactPhone[] = [];
  const seen = new Set<string>();
  for (const line of (block ?? "").split(/\r?\n/)) {
    if (NON_PHONE_LINE_RE.test(line)) continue;
    const labels: { end: number; kind: LabelKind }[] = [];
    for (const m of line.matchAll(LABEL_RE)) {
      labels.push({ end: (m.index ?? 0) + m[0].length, kind: labelKind(m[1] ?? "") });
    }
    for (const m of line.matchAll(NUMBER_RE)) {
      const raw = (m[0] ?? "").trim().replace(/[\s\-/.]+$/, "");
      const start = m.index ?? 0;
      const digits = raw.replace(/\D/g, "");
      if (digits.length < 6 || digits.length > 15) continue;
      const prefixed = /^(\+|00)/.test(raw);
      let label: LabelKind | null = null;
      for (const l of labels) {
        if (l.end > start) continue;
        // the label only applies when nothing but separators sits between it and the number
        label = /\p{L}/u.test(line.slice(l.end, start)) ? null : l.kind;
      }
      if (label === "fax") continue;
      if (!label && !prefixed) continue;
      if (!prefixed && DATE_RE.test(raw)) continue;
      if (seen.has(digits)) continue;
      seen.add(digits);
      out.push({ value: raw, type: label, source: "signature" });
    }
  }
  return out;
}

export function hashSignatureBlock(block: string): string {
  const s = (block ?? "").replace(/\s+/g, " ").trim();
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}
