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

/** Rust's per-paragraph answer: also says whether the language came from the context. */
interface ParagraphResponse extends ParagraphResult {
  /** True when the paragraph's own text did not decide its language (previous / hint / default did). */
  languageFromFallback?: boolean;
}

interface CachedEntry {
  language: string;
  misspellings: MisspellingRange[];
}

interface CheckResponse {
  supported: boolean;
  paragraphs: ParagraphResponse[];
  /** Bumped by Rust when its language setup reloads with different dictionaries. */
  setupVersion?: number;
}

const MAX_CACHE_ENTRIES = 5000;
const MAX_SUGGESTIONS = 5;

const cache = new Map<string, CachedEntry>();
/**
 * Bumped by clearSpellCache(): a check that was already in flight when the
 * cache was cleared (Ignore / Add to dictionary) may still return its result,
 * but must not store it — it predates the word list change.
 */
let cacheGeneration = 0;
/** Rust language-setup version the cached results were computed with (null: none seen yet). */
let lastSetupVersion: number | null = null;
let unsupported = false;

function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Cache keys. A paragraph whose language came from its own text has the same
 * result whatever precedes it: keyed by text (+ doc tag + hint). One whose
 * language was a fallback depends on the previous paragraph's language too.
 */
function ownKey(docTag: number, hint: string | null, p: ParagraphInput): string {
  return `own\u0000${docTag}\u0000${hint ?? ""}\u0000${p.text}`;
}

function fallbackKey(docTag: number, hint: string | null, p: ParagraphInput): string {
  return `fb\u0000${docTag}\u0000${hint ?? ""}\u0000${p.previousLanguage ?? ""}\u0000${p.text}`;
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

/**
 * Melo's checker works only inside Tauri on macOS (NSSpellChecker). Sync, so
 * an editor can decide at creation whether to keep the webview's native
 * checker on (everywhere else) or turn it off (no double underline).
 */
export function spellcheckPlatformSupported(): boolean {
  if (!inTauri() || typeof navigator === "undefined") return false;
  return navigator.userAgent.includes("Mac") || (navigator.platform ?? "").includes("Mac");
}

/** Value of the editors' `spellcheck` attribute: the native checker stays on where Melo's does not run. */
export function nativeSpellcheckAttr(): "true" | "false" {
  return spellcheckPlatformSupported() ? "false" : "true";
}

export function clearSpellCache(): void {
  cache.clear();
  cacheGeneration++;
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

  let generation = cacheGeneration;
  const hint = opts.hintLanguage;
  const results = new Map<number, ParagraphResult>();
  const toSend: { index: number; input: ParagraphInput }[] = [];

  paragraphs.forEach((p, index) => {
    if (p.text.trim() === "") {
      results.set(index, empty(p));
      return;
    }
    const hit = cacheGet(ownKey(opts.docTag, hint, p)) ?? cacheGet(fallbackKey(opts.docTag, hint, p));
    if (hit) {
      results.set(index, { id: p.id, ...hit });
    } else {
      toSend.push({ index, input: p });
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
    // Dictionaries added / removed since the cached results were computed: drop them.
    // This answer already comes from the new setup, so it may still be stored.
    // Versions only go up: an older one arriving late (a check that started
    // before the reload) is answered but neither cached nor allowed to lower it.
    const version = response.setupVersion;
    let staleSetup = false;
    if (typeof version === "number") {
      if (lastSetupVersion === null) {
        lastSetupVersion = version;
      } else if (version > lastSetupVersion) {
        const unchanged = generation === cacheGeneration;
        clearSpellCache();
        if (unchanged) generation = cacheGeneration;
        lastSetupVersion = version;
      } else if (version < lastSetupVersion) {
        staleSetup = true;
      }
    }
    const byId = new Map(response.paragraphs.map((r) => [r.id, r]));
    // The word lists or the setup changed while this check ran: answer, but do not cache.
    const store = generation === cacheGeneration && !staleSetup;
    for (const { index, input } of toSend) {
      const r = byId.get(input.id);
      const entry: CachedEntry = {
        language: r?.language ?? "",
        misspellings: r?.misspellings ?? [],
      };
      if (r && store) {
        const own = r.languageFromFallback === false;
        cacheSet(own ? ownKey(opts.docTag, hint, input) : fallbackKey(opts.docTag, hint, input), entry);
      }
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
