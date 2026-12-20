import { transformHtml, transformPlainText } from "@/utils/forwardedMessage";

/**
 * Everything the reader collapses or that is not the sender's own new words.
 * `transformHtml`/`transformPlainText` already turn quotes, Outlook/DavMail
 * "Da: … Inviato: …" blocks and forwards into `.q-quote` / `.fw-blk` — the same
 * recognition the reading pane relies on, so the extractor sees what the user
 * sees above the "…" toggle.
 */
const DROP_SELECTOR = [
  ".q-quote", ".q-tgl", ".fw-blk", "blockquote", ".gmail_quote",
  ".gmail_signature", ".moz-signature", ".melo-signature", '[class*="signature" i]',
  "style", "script", "head", "title",
].join(",");

const BLOCK_TAGS = new Set(["P", "DIV", "BR", "LI", "TR", "H1", "H2", "H3", "H4", "H5", "H6", "PRE", "TABLE", "UL", "OL"]);

function toText(root: Element): string {
  const out: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const block = BLOCK_TAGS.has(el.tagName);
    if (block) out.push("\n");
    for (const child of Array.from(el.childNodes)) walk(child);
    if (block) out.push("\n");
  };
  walk(root);
  return out.join("");
}

const HEADER_FROM_RE = /^\s*(?:Da|From|De|Von)\s*:\s*\S/i;
const HEADER_NEXT_RE = /^\s*(?:Inviato|Sent|Data|Date|Envoy[ée]|Gesendet|A|To|Oggetto|Subject)\s*:/i;
const ATTRIBUTION_RE = /^\s*(?:Il|On|Le|Am)\b.{5,200}(?:ha scritto|wrote|a [ée]crit|schrieb)\s*:\s*$/i;
const ORIGINAL_RE = /^\s*-{2,}\s*(?:Original Message|Messaggio originale|Messaggio inoltrato|Forwarded message)/i;

/**
 * Where a plain-text quote starts that the HTML-oriented passes miss: an
 * Outlook/DavMail "Da: … / Inviato: …" block (a "Da:" line followed within
 * three lines by another header key), an attribution line, or a separator.
 */
function quoteStartIndex(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (ATTRIBUTION_RE.test(line) || ORIGINAL_RE.test(line)) return i;
    if (HEADER_FROM_RE.test(line) && lines.slice(i + 1, i + 4).some((l) => HEADER_NEXT_RE.test(l))) return i;
  }
  return lines.length;
}

/** Lines from a quote start or signature separator on, and quoted `>` lines, are not new text. */
function trimPlain(text: string): string {
  const all = text.split("\n");
  const lines = all.slice(0, quoteStartIndex(all));
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\s*--\s*$/.test(line)) break;
    if (/^\s*>/.test(line)) continue;
    kept.push(line);
  }
  return kept
    .map((l) => l.replace(/[ \t\u00a0]+/g, " ").trim())
    .filter((l) => l.length > 0)
    .join("\n");
}

/**
 * The new text of ONE message: no quotes, forwards or signatures. `null` when
 * the message has no body (not downloaded yet), `""` when nothing is left.
 */
export function extractNewText(
  msg: { body_html: string | null; body_text: string | null },
  maxChars = 4000,
): string | null {
  const hasHtml = !!msg.body_html && msg.body_html.trim().length > 0;
  const hasText = !!msg.body_text && msg.body_text.trim().length > 0;
  if (!hasHtml && !hasText) return null;

  let transformed: string;
  try {
    transformed = hasHtml ? transformHtml(msg.body_html!) : transformPlainText(msg.body_text!);
  } catch {
    transformed = hasHtml ? msg.body_html! : msg.body_text!;
  }
  const doc = new DOMParser().parseFromString(transformed, "text/html");
  doc.body.querySelectorAll(DROP_SELECTOR).forEach((el) => el.remove());
  return trimPlain(toText(doc.body)).slice(0, maxChars);
}
