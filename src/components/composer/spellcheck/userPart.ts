import { createDocument } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import { QUOTE_STYLE } from "@/utils/quoteBuilder";
import enUS from "../../../../public/locale/en-US.json";
import itIT from "../../../../public/locale/it-IT.json";

/**
 * Where the user's own text ends in a body the Composer reopens (a draft, an
 * edited scheduled mail): those bodies carry the signature and the quote
 * Melo appended, and the Composer schema flattens their wrappers into plain
 * paragraphs — so without a boundary they would be spell-checked like the
 * user's text.
 */

/** The forwarded-message header in every locale: a draft may predate a language switch. */
const FORWARDED_HEADERS = [enUS, itIT]
  .map((l) => (l as { composer?: { quote?: { forwardedHeader?: string } } }).composer?.quote?.forwardedHeader)
  .filter((s): s is string => !!s);

/** Markers of quoted mail written by other clients (Gmail, Outlook). */
const FOREIGN_QUOTE_RES = [
  /<[a-z][^>]*\bclass\s*=\s*["'][^"']*\bgmail_quote\b/i,
  /<[a-z][^>]*\bid\s*=\s*["']?(?:divRplyFwdMsg|appendonsend)\b/i,
];
const SIGNATURE_RE = /<[a-z][^>]*\bclass\s*=\s*["'][^"']*\bmelo-signature\b/i;
const DIV_STYLE_RE = /<div\b[^>]*?\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

function normalizeStyle(style: string): string {
  return style.replace(/\s+/g, "").replace(/;+$/, "").toLowerCase();
}

const QUOTE_STYLE_NORMALIZED = normalizeStyle(QUOTE_STYLE);

function escapeHtmlText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Index in `html` where the first signature / quote marker starts, or null
 * when there is none: a `.melo-signature` element, Melo's reply-quote `<div>`
 * (style === QUOTE_STYLE), the forwarded-message header (either locale),
 * Gmail's `.gmail_quote`, Outlook's `#divRplyFwdMsg` / `#appendonsend`.
 */
export function findUserPartEnd(html: string): number | null {
  const hits: number[] = [];

  const sig = SIGNATURE_RE.exec(html);
  if (sig) hits.push(sig.index);

  for (const m of html.matchAll(DIV_STYLE_RE)) {
    if (normalizeStyle(m[1] ?? m[2] ?? "") === QUOTE_STYLE_NORMALIZED) {
      hits.push(m.index);
      break;
    }
  }

  for (const header of FORWARDED_HEADERS) {
    for (const form of new Set([header, escapeHtmlText(header)])) {
      const i = html.indexOf(form);
      if (i >= 0) hits.push(i);
    }
  }

  for (const re of FOREIGN_QUOTE_RES) {
    const m = re.exec(html);
    if (m) hits.push(m.index);
  }

  return hits.length ? Math.min(...hits) : null;
}

/**
 * The user part of `html` as a ProseMirror position in the doc `schema`
 * parses it into: user-written text lies in [0, boundary]. Null when the body
 * has no signature/quote marker (the whole doc is the user's).
 *
 * The prefix is parsed on its own; its size minus the closing token of its
 * last block is where the user text ends in the full doc too — also when the
 * marker continues the same paragraph (the forwarded header has no wrapper).
 */
export function userPartBoundary(html: string, schema: Schema): number | null {
  const end = findUserPartEnd(html);
  if (end === null) return null;
  const prefix = html.slice(0, end);
  const visible = prefix.replace(/<[^>]*>/g, "").replace(/&nbsp;|\s/g, "");
  if (!visible) return 0;
  return Math.max(0, createDocument(prefix, schema).content.size - 1);
}
