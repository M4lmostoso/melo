import type { Node as PMNode } from "@tiptap/pm/model";
import type { MisspellingRange } from "@/services/spellcheck/spellcheckClient";

/**
 * Pure helpers for the SpellCheck TipTap extension: turn a ProseMirror doc into
 * the plain paragraph texts the native checker reads, and map its UTF-16
 * offsets back to ProseMirror positions.
 */

export interface ExtractedParagraph {
  /** Unique within one doc: block start position + hash of the text. */
  id: string;
  /** Textblock text; hardBreak → "\n", any other non-text inline node (image) → U+FFFC. */
  text: string;
  /** ProseMirror position where the textblock's content starts. */
  from: number;
  offsetToPos: (utf16Offset: number) => number;
  /** UTF-16 intervals [start, end) never to decorate (link, code, URL, email). */
  excluded: Array<[number, number]>;
  /** QuoteEditor only: PM ranges of user-written text a misspelling must touch. */
  onlyRanges?: Array<[number, number]>;
}

const OBJECT_REPLACEMENT = "\uFFFC";
/** A line break is a sure word separator for the native checker (1 UTF-16 unit, like U+FFFC). */
const HARD_BREAK = "\n";

/** Node types whose textblocks are never checked (quotes, code). */
const EXCLUDED_NODE_TYPES = new Set(["blockquote", "codeBlock"]);
/** Classes marking quoted mail or a signature, if a schema ever keeps `class`. */
const EXCLUDED_CLASSES = ["q-quote", "gmail_quote", "fw-blk", "fw-body", "melo-signature"];
const EXCLUDED_MARKS = new Set(["link", "code"]);

// A hardBreak ("\n", in `\s`) and U+FFFC (image) both end a token: `\S` would glue the next word to an image.
// Trailing sentence punctuation (`.` `,` `;` `:` `!` `?` closing brackets, quotes, `»`) is not part of a URL.
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s\uFFFC]*[^\s\uFFFC.,;:!?)\]}'"»]/g;
const EMAIL_RE = /[^\s\uFFFC]+@[^\s\uFFFC]+\.[^\s\uFFFC]+/g;
const WORD_CHAR_RE = /^[\p{L}\p{M}\p{N}]$/u;

function isExcludedNode(node: PMNode): boolean {
  if (EXCLUDED_NODE_TYPES.has(node.type.name)) return true;
  const cls = (node.attrs as Record<string, unknown> | undefined)?.class;
  if (typeof cls !== "string" || !cls) return false;
  const classes = cls.split(/\s+/);
  return EXCLUDED_CLASSES.some((c) => classes.includes(c));
}

function hashText(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** [a, b) and [c, d) overlap. */
function overlaps(a: number, b: number, c: number, d: number): boolean {
  return a < d && c < b;
}

interface Segment {
  offset: number; // UTF-16 start in paragraph text
  length: number; // UTF-16 length in paragraph text
  pos: number; // PM position of the segment start
  isText: boolean;
  nodeSize: number;
}

function buildParagraph(block: PMNode, from: number): ExtractedParagraph {
  const segments: Segment[] = [];
  const excluded: Array<[number, number]> = [];
  let text = "";

  block.forEach((child, childOffset) => {
    const pos = from + childOffset;
    const offset = text.length;
    if (child.isText) {
      const t = child.text ?? "";
      segments.push({ offset, length: t.length, pos, isText: true, nodeSize: t.length });
      if (child.marks.some((m) => EXCLUDED_MARKS.has(m.type.name))) {
        excluded.push([offset, offset + t.length]);
      }
      text += t;
    } else {
      segments.push({ offset, length: 1, pos, isText: false, nodeSize: child.nodeSize });
      text += child.type.name === "hardBreak" ? HARD_BREAK : OBJECT_REPLACEMENT;
    }
  });

  for (const re of [URL_RE, EMAIL_RE]) {
    for (const m of text.matchAll(re)) {
      excluded.push([m.index, m.index + m[0].length]);
    }
  }

  const end = from + block.content.size;
  const offsetToPos = (o: number): number => {
    if (o <= 0) return from;
    for (const s of segments) {
      if (o < s.offset + s.length) {
        // Inside a non-text node only its start is addressable.
        return s.isText ? s.pos + (o - s.offset) : s.pos;
      }
      if (o === s.offset + s.length) return s.pos + s.nodeSize;
    }
    return end;
  };

  return { id: `${from}:${hashText(text)}`, text, from, offsetToPos, excluded };
}

export function extractParagraphs(
  doc: PMNode,
  opts?: { onlyRanges?: Array<[number, number]> },
): ExtractedParagraph[] {
  const onlyRanges = opts?.onlyRanges;
  const out: ExtractedParagraph[] = [];

  doc.descendants((node, pos) => {
    if (isExcludedNode(node)) return false;
    if (!node.isTextblock) return true;

    const from = pos + 1;
    const to = from + node.content.size;
    if (onlyRanges && !onlyRanges.some(([a, b]) => overlaps(from, to, a, b))) return false;

    const p = buildParagraph(node, from);
    if (p.text.trim() === "") return false;
    if (onlyRanges) p.onlyRanges = onlyRanges;
    out.push(p);
    return false;
  });

  return out;
}

/** The code point ending at UTF-16 offset `i` (a surrogate pair counts as one). */
function codePointBefore(text: string, i: number): string {
  const low = text.charCodeAt(i - 1);
  if (i >= 2 && low >= 0xdc00 && low <= 0xdfff) {
    const high = text.charCodeAt(i - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(i - 2, i);
  }
  return text.charAt(i - 1);
}

/** The code point starting at UTF-16 offset `i`. */
function codePointAt(text: string, i: number): string {
  return String.fromCodePoint(text.codePointAt(i)!);
}

/**
 * Widen [start, end) to the whole word around it (letters, marks, digits),
 * one code point at a time: a letter outside the BMP is a surrogate pair.
 */
function wordBounds(text: string, start: number, end: number): [number, number] {
  let s = start;
  let e = end;
  while (s > 0) {
    const ch = codePointBefore(text, s);
    if (!WORD_CHAR_RE.test(ch)) break;
    s -= ch.length;
  }
  while (e < text.length) {
    const ch = codePointAt(text, e);
    if (!WORD_CHAR_RE.test(ch)) break;
    e += ch.length;
  }
  return [s, e];
}

export function misspellingsToRanges(
  p: ExtractedParagraph,
  ms: MisspellingRange[],
  cursorPos: number | null,
): Array<{ from: number; to: number; word: string }> {
  const out: Array<{ from: number; to: number; word: string }> = [];

  for (const m of ms) {
    const start = m.start;
    const end = m.start + m.length;
    if (m.length <= 0 || start < 0 || end > p.text.length) continue;
    if (p.excluded.some(([a, b]) => overlaps(start, end, a, b))) continue;

    const from = p.offsetToPos(start);
    const to = p.offsetToPos(end);
    if (cursorPos !== null && from <= cursorPos && cursorPos <= to) continue;

    if (p.onlyRanges) {
      const [ws, we] = wordBounds(p.text, start, end);
      const wFrom = p.offsetToPos(ws);
      const wTo = p.offsetToPos(we);
      if (!p.onlyRanges.some(([a, b]) => overlaps(wFrom, wTo, a, b))) continue;
    }

    out.push({ from, to, word: p.text.slice(start, end) });
  }

  return out;
}
