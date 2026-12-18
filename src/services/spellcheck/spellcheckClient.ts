import { invoke } from "@tauri-apps/api/core";

export interface ParagraphInput {
  id: string;
  text: string;
  /** Language of the previous paragraph in the document (fallback for short paragraphs). */
  previousLanguage?: string | null;
}
/** Offsets are UTF-16 code units, as in JS strings. */
export interface MisspellingRange {
  start: number;
  length: number;
}
export interface ParagraphResult {
  id: string;
  language: string;
  misspellings: MisspellingRange[];
}

interface CachedEntry {
  language: string;
  misspellings: MisspellingRange[];
}

interface CheckResponse {
  supported: boolean;
  paragraphs: ParagraphResult[];
}

const MAX_CACHE_ENTRIES = 5000;
const MAX_SUGGESTIONS = 5;

const cache = new Map<string, CachedEntry>();
let unsupported = false;

function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function cacheKey(docTag: number, p: ParagraphInput): string {
  return `${docTag}\u0000${p.previousLanguage ?? ""}\u0000${p.text}`;
}

function cacheGet(key: string): CachedEntry | undefined {
  const hit = cache.get(key);
  if (hit) {
    // Refresh recency: Map iterates in insertion order.
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

function cacheSet(key: string, value: CachedEntry): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function isSpellcheckSupported(): boolean {
  return !unsupported && inTauri();
}

export function clearSpellCache(): void {
  cache.clear();
}

export async function checkParagraphs(
  paragraphs: ParagraphInput[],
  opts: { hintLanguage: string | null; docTag: number },
): Promise<ParagraphResult[]> {
  const empty = (p: ParagraphInput): ParagraphResult => ({
    id: p.id,
    language: "",
    misspellings: [],
  });
  if (!isSpellcheckSupported()) return paragraphs.map(empty);

  const results = new Map<number, ParagraphResult>();
  const toSend: { index: number; key: string; input: ParagraphInput }[] = [];

  paragraphs.forEach((p, index) => {
    if (p.text.trim() === "") {
      results.set(index, empty(p));
      return;
    }
    const key = cacheKey(opts.docTag, p);
    const hit = cacheGet(key);
    if (hit) {
      results.set(index, { id: p.id, ...hit });
    } else {
      toSend.push({ index, key, input: p });
    }
  });

  if (toSend.length > 0) {
    const response = await invoke<CheckResponse>("spell_check_paragraphs", {
      paragraphs: toSend.map(({ input }) => ({
        id: input.id,
        text: input.text,
        previousLanguage: input.previousLanguage ?? null,
      })),
      hintLanguage: opts.hintLanguage,
      docTag: opts.docTag,
    });
    if (!response.supported) {
      unsupported = true;
      return paragraphs.map(empty);
    }
    const byId = new Map(response.paragraphs.map((r) => [r.id, r]));
    for (const { index, key, input } of toSend) {
      const r = byId.get(input.id);
      const entry: CachedEntry = {
        language: r?.language ?? "",
        misspellings: r?.misspellings ?? [],
      };
      if (r) cacheSet(key, entry);
      results.set(index, { id: input.id, ...entry });
    }
  }

  return paragraphs.map((p, i) => results.get(i) ?? empty(p));
}

export async function suggest(word: string, language: string): Promise<string[]> {
  if (!isSpellcheckSupported()) return [];
  const list = await invoke<string[]>("spell_suggest", { word, language });
  return list.slice(0, MAX_SUGGESTIONS);
}

export async function detectLanguage(text: string): Promise<string | null> {
  if (!isSpellcheckSupported()) return null;
  return invoke<string | null>("spell_detect_language", { text });
}

export async function learnWord(word: string): Promise<void> {
  if (!isSpellcheckSupported()) return;
  await invoke("spell_learn", { word });
  clearSpellCache();
}

export async function ignoreWord(word: string, docTag: number): Promise<void> {
  if (!isSpellcheckSupported()) return;
  await invoke("spell_ignore", { word, docTag });
  clearSpellCache();
}

export async function openSpellDocument(): Promise<number> {
  if (!isSpellcheckSupported()) return 0;
  return invoke<number>("spell_open_document");
}

export async function closeSpellDocument(docTag: number): Promise<void> {
  if (!isSpellcheckSupported()) return;
  await invoke("spell_close_document", { docTag });
}
