import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { ReplaceAroundStep, ReplaceStep } from "@tiptap/pm/transform";
import { isHistoryTransaction } from "@tiptap/pm/history";
import { useUIStore } from "@/stores/uiStore";
import {
  checkParagraphs,
  closeSpellDocument,
  detectLanguage,
  isSpellcheckSupported,
  openSpellDocument,
  type ParagraphInput,
  type ParagraphResult,
} from "@/services/spellcheck/spellcheckClient";
import { extractParagraphs, misspellingsToRanges, type ExtractedParagraph } from "./paragraphs";
import { userPartBoundary } from "./userPart";

/**
 * Spell checking for the composer editors: misspellings are drawn as inline
 * ProseMirror decorations (never part of the document or of the HTML sent),
 * computed off the typing path — 400 ms after the last change, one async
 * batch for the whole document, results dropped for paragraphs that changed
 * while the check was in flight.
 */

export interface SpellCheckOptions {
  /** Read at every cycle. Default: the `spellcheck_enabled` setting (uiStore). */
  enabled: () => boolean;
  /**
   * Calls `onChange` whenever `enabled()` may have changed, returns the
   * unsubscribe. Default: uiStore's `spellcheckEnabled`. Off clears the
   * underlines at once; on starts a check at once (no debounce).
   */
  subscribeEnabled: (onChange: () => void) => () => void;
  /** Text of the quoted message (Composer/InlineReply): language hint. */
  getHintText?: () => string | null;
  /** QuoteEditor only: check only what the user typed or pasted. */
  trackUserRanges?: boolean;
  /**
   * Composer only: end of the user's own text in the content the editor is
   * created with (a reopened draft carries signature + quote after it), or
   * null when the whole doc is the user's. Read once, when the editor is
   * created: a number puts the editor in user-range mode seeded with
   * [0, end], so only that and what the user types or pastes is checked.
   */
  initialUserRangeEnd?: (schema: Schema) => number | null;
}

export interface SpellCheckState {
  decorations: DecorationSet;
  /** Only user ranges are checked (QuoteEditor, or a Composer seeded with initialUserRangeEnd). */
  userRangeMode: boolean;
  /** PM ranges [from, to) the user typed or pasted (only in userRangeMode). */
  userRanges: Array<[number, number]>;
  /**
   * User text deleted so far (last 200 pieces, userRangeMode only): undo /
   * redo re-inserting exactly one of them gives it back as user text — and
   * only those, so undoing a deletion of the original quote stays unchecked.
   */
  deletedUserTexts: string[];
  /**
   * userRangeMode only: the doc and its user ranges just before each of the
   * last 10 whole-document replacements (AI rewrite, undo of one). An undo /
   * redo landing on one of those docs gets its user ranges back.
   */
  wholeDocSnapshots: UserRangeSnapshot[];
  /** Textblock content-start position (as string) → language last resolved for it. */
  languages: Map<string, string>;
}

interface UserRangeSnapshot {
  doc: PMNode;
  userRanges: Array<[number, number]>;
}

interface SpellCheckStorage {
  /** Native spell document, opened on the first enabled cycle (never while disabled). */
  docTagPromise: Promise<number> | null;
  hintPromise: Promise<string | null> | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** Sequence number of the last check started / applied. */
  seq: number;
  appliedSeq: number;
  /** Misspelling left undecorated because the cursor was on it. */
  cursorSkip: { from: number; to: number } | null;
}

/** Re-run the check after the debounce; `followUp` marks the one extra language cycle. */
type Schedule = (followUp?: boolean) => void;

type SpellMeta =
  | { type: "userRanges"; ranges: Array<[number, number]> }
  | { type: "result"; decorations: DecorationSet; languages: Map<string, string> }
  | { type: "dropWord"; word: string }
  | { type: "userInput" };

interface DecorationSpec {
  word: string;
  language: string;
}

export const spellCheckPluginKey = new PluginKey<SpellCheckState>("spellCheck");

const DEBOUNCE_MS = 400;
const HINT_MAX_CHARS = 2000;
const MISSPELLED_CLASS = "melo-misspelled";
/** Safety cap per cycle (a huge pasted or reopened body): paragraphs, UTF-16 units. */
const MAX_PARAGRAPHS_PER_CYCLE = 300;
const MAX_UNITS_PER_CYCLE = 60_000;
/** Longest paragraph the native side checks (Rust skips longer ones): never sent, never counted. */
const MAX_PARAGRAPH_UNITS = 10_000;
/** How many deleted pieces of user text undo / redo can recognise… */
const MAX_DELETED_USER_TEXTS = 200;
/** …each at most this long (a longer one is not remembered)… */
const MAX_DELETED_USER_TEXT_CHARS = 5_000;
/** …and all of them together under this many chars (oldest dropped first). */
const MAX_DELETED_USER_TEXTS_TOTAL_CHARS = 100_000;
/** Whole-document replacements whose user ranges an undo / redo can restore. */
const MAX_WHOLE_DOC_SNAPSHOTS = 10;
/** Separators for comparing deleted and re-inserted text. */
const BLOCK_SEP = "\n";
const LEAF_TEXT = "\uFFFC";

/** Ranges touched by a transaction, in the coordinates of its final doc. */
function changedRanges(tr: Transaction): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  tr.mapping.maps.forEach((map, i) => {
    const rest = tr.mapping.slice(i + 1);
    map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      out.push([rest.map(newStart, -1), rest.map(newEnd, 1)]);
    });
  });
  return out;
}

function isUserInput(tr: Transaction): boolean {
  const meta = tr.getMeta(spellCheckPluginKey) as SpellMeta | undefined;
  if (meta?.type === "userInput") return true;
  const ui = tr.getMeta("uiEvent");
  if (ui === "paste" || ui === "drop") return true;
  return tr.getMeta("composition") != null;
}

/** The transaction replaces the whole document (`setContent`): loading content, not writing it. */
function replacesWholeDoc(tr: Transaction): boolean {
  return tr.steps.some((step, i) => {
    if (!(step instanceof ReplaceStep || step instanceof ReplaceAroundStep)) return false;
    const before = tr.docs[i];
    return !!before && step.from === 0 && step.to === before.content.size;
  });
}

/**
 * Text a transaction adds counts as the user's in user-range mode, except
 * when it replaces the whole document (setContent) and is not explicit user
 * input: templates, AI inserts, input rules and redo are all tracked.
 */
function addsUserText(tr: Transaction): boolean {
  return isUserInput(tr) || !replacesWholeDoc(tr);
}

/**
 * Append deleted user texts within the memory bounds: pieces longer than
 * 5,000 chars are skipped, at most 200 pieces and 100,000 chars in total are
 * kept, the oldest dropped first.
 */
export function rememberDeletedUserTexts(list: string[], added: string[]): string[] {
  const kept = added.filter((t) => t.length <= MAX_DELETED_USER_TEXT_CHARS);
  if (!kept.length) return list;
  const out = [...list, ...kept].slice(-MAX_DELETED_USER_TEXTS);
  let total = out.reduce((n, t) => n + t.length, 0);
  let drop = 0;
  while (total >= MAX_DELETED_USER_TEXTS_TOTAL_CHARS && drop < out.length) {
    total -= out[drop]!.length;
    drop++;
  }
  return drop ? out.slice(drop) : out;
}

/** Text of the user ranges (given in `tr.before` coordinates) that `tr` deletes. */
function deletedUserText(tr: Transaction, userRanges: Array<[number, number]>): string[] {
  const out: string[] = [];
  if (!userRanges.length) return out;
  tr.steps.forEach((step, i) => {
    const doc = tr.docs[i];
    if (!doc) return;
    const toStep = tr.mapping.slice(0, i);
    const ranges = userRanges
      .map(([a, b]) => [toStep.map(a, 1), toStep.map(b, -1)] as const)
      .filter(([a, b]) => b > a);
    step.getMap().forEach((oldStart, oldEnd) => {
      if (oldEnd <= oldStart) return;
      for (const [a, b] of ranges) {
        const from = Math.max(a, oldStart);
        const to = Math.min(b, oldEnd);
        if (to <= from) continue;
        const text = doc.textBetween(from, to, BLOCK_SEP, LEAF_TEXT);
        if (text) out.push(text);
      }
    });
  });
  return out;
}

/** `[0, end]` clamped to the doc, or no range when the user part is empty. */
function userRangeUpTo(end: number, docSize: number): Array<[number, number]> {
  const clamped = Math.min(Math.max(0, end), docSize);
  return clamped > 0 ? [[0, clamped]] : [];
}

/** Sort and merge overlapping or adjacent ranges. */
function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = ranges.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Content-start position of every textblock, in document order. */
function textblockStarts(doc: PMNode): number[] {
  const starts: number[] = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      starts.push(pos + 1);
      return false;
    }
    return true;
  });
  return starts;
}

function paragraphEnd(p: ExtractedParagraph): number {
  return p.offsetToPos(p.text.length);
}

export const SpellCheck = Extension.create<SpellCheckOptions, SpellCheckStorage>({
  name: "spellCheck",
  // Last in line for handleTextInput, so input rules keep their turn.
  priority: 1,

  addOptions() {
    return {
      enabled: () => useUIStore.getState().spellcheckEnabled,
      subscribeEnabled: (onChange: () => void) =>
        useUIStore.subscribe((state, prev) => {
          if (state.spellcheckEnabled !== prev.spellcheckEnabled) onChange();
        }),
      getHintText: undefined,
      trackUserRanges: false,
      initialUserRangeEnd: undefined,
    };
  },

  addStorage() {
    return {
      docTagPromise: null,
      hintPromise: null,
      timer: null,
      seq: 0,
      appliedSeq: 0,
      cursorSkip: null,
    };
  },

  onDestroy() {
    const storage = this.storage;
    if (storage.timer) clearTimeout(storage.timer);
    storage.timer = null;
    const tagPromise = storage.docTagPromise;
    if (tagPromise) {
      void tagPromise
        .then((tag) => (tag ? closeSpellDocument(tag) : undefined))
        .catch((err) => console.warn("[spellcheck] close document failed", err));
    }
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    const storage = this.storage;
    const options = this.options;
    const trackUserRanges = !!options.trackUserRanges;

    const schedule = (view: EditorView, followUp = false, delay = DEBOUNCE_MS) => {
      if (storage.timer) clearTimeout(storage.timer);
      storage.timer = setTimeout(() => {
        storage.timer = null;
        void runCheck(editor, view, storage, options, followUp, (f) => schedule(view, f));
      }, delay);
    };

    return [
      new Plugin<SpellCheckState>({
        key: spellCheckPluginKey,
        state: {
          init: (_config, instance) => {
            // The doc already holds the content the editor was created with.
            const seed = trackUserRanges ? null : (options.initialUserRangeEnd?.(instance.schema) ?? null);
            return {
              decorations: DecorationSet.empty,
              userRangeMode: trackUserRanges || seed !== null,
              userRanges: seed === null ? [] : userRangeUpTo(seed, instance.doc.content.size),
              deletedUserTexts: [],
              wholeDocSnapshots: [],
              languages: new Map(),
            };
          },
          apply(tr, prev) {
            let { decorations, userRanges, languages, deletedUserTexts, wholeDocSnapshots } = prev;
            const { userRangeMode } = prev;

            if (tr.docChanged) {
              const changed = changedRanges(tr);
              decorations = decorations.map(tr.mapping, tr.doc);
              for (const [a, b] of changed) {
                decorations = decorations.remove(decorations.find(a, b));
              }

              const remapped = new Map<string, string>();
              for (const [key, lang] of languages) {
                const r = tr.mapping.mapResult(Number(key), -1);
                if (!r.deleted) remapped.set(String(r.pos), lang);
              }
              languages = remapped;

              // Reloading the same content (the Composer re-setContent's the
              // body it was created with) keeps positions: ranges stay valid.
              const sameDoc =
                tr.before.content.size === tr.doc.content.size && tr.doc.eq(tr.before);
              if (userRangeMode && !sameDoc) {
                const mapped = userRanges.map(
                  ([a, b]) => [tr.mapping.map(a, 1), tr.mapping.map(b, -1)] as [number, number],
                );
                const history = isHistoryTransaction(tr);
                const deleted = deletedUserText(tr, userRanges);
                if (deleted.length) deletedUserTexts = rememberDeletedUserTexts(deletedUserTexts, deleted);
                if (replacesWholeDoc(tr)) {
                  wholeDocSnapshots = [...wholeDocSnapshots, { doc: tr.before, userRanges }].slice(
                    -MAX_WHOLE_DOC_SNAPSHOTS,
                  );
                }
                // Undo / redo back to a doc a whole-doc replacement left: its ranges as they were.
                const snapshot = history
                  ? [...prev.wholeDocSnapshots].reverse().find((snap) => snap.doc.eq(tr.doc))
                  : undefined;
                if (snapshot) {
                  userRanges = snapshot.userRanges;
                } else {
                  // Undo / redo: only text that was the user's when it was deleted. A single
                  // deletion spanning original AND user text comes back as one range that
                  // matches no recorded piece, so it stays unchecked (errs toward checking less).
                  const added = history
                    ? changed.filter(
                        ([a, b]) =>
                          b > a && deletedUserTexts.includes(tr.doc.textBetween(a, b, BLOCK_SEP, LEAF_TEXT)),
                      )
                    : addsUserText(tr)
                      ? changed
                      : [];
                  userRanges = mergeRanges([...mapped, ...added]);
                }
              }
            }

            const meta = tr.getMeta(spellCheckPluginKey) as SpellMeta | undefined;
            if (meta?.type === "userRanges") {
              if (userRangeMode) userRanges = mergeRanges(meta.ranges);
            } else if (meta?.type === "result") {
              decorations = meta.decorations;
              languages = meta.languages;
            } else if (meta?.type === "dropWord") {
              decorations = decorations.remove(
                decorations.find(undefined, undefined, (spec) => (spec as DecorationSpec).word === meta.word),
              );
            }

            if (
              decorations === prev.decorations &&
              userRanges === prev.userRanges &&
              deletedUserTexts === prev.deletedUserTexts &&
              wholeDocSnapshots === prev.wholeDocSnapshots &&
              languages === prev.languages
            ) {
              return prev;
            }
            return { decorations, userRangeMode, userRanges, deletedUserTexts, wholeDocSnapshots, languages };
          },
        },
        props: {
          decorations(state) {
            return spellCheckPluginKey.getState(state)?.decorations;
          },
          handleTextInput(view, _from, _to, _text, deflt) {
            if (!spellCheckPluginKey.getState(view.state)?.userRangeMode) return false;
            // Same transaction ProseMirror would dispatch, tagged as typed by the user.
            view.dispatch(deflt().setMeta(spellCheckPluginKey, { type: "userInput" } satisfies SpellMeta));
            return true;
          },
        },
        view(view) {
          schedule(view); // check the initial content (drafts, replies)
          // The setting toggled (here or in another window): react now, not at the next edit.
          const unsubscribe = options.subscribeEnabled(() => {
            if (editor.isDestroyed) return;
            if (options.enabled()) {
              schedule(view, false, 0);
              return;
            }
            if (storage.timer) clearTimeout(storage.timer);
            storage.timer = null;
            storage.cursorSkip = null;
            clearDecorations(editor);
          });
          return {
            update(v, prevState) {
              if (v.state.doc !== prevState.doc) {
                schedule(v);
                return;
              }
              const skip = storage.cursorSkip;
              if (skip && !v.state.selection.eq(prevState.selection)) {
                const head = v.state.selection.head;
                if (!v.state.selection.empty || head < skip.from || head > skip.to) {
                  storage.cursorSkip = null;
                  schedule(v);
                }
              }
            },
            destroy() {
              unsubscribe();
              if (storage.timer) clearTimeout(storage.timer);
              storage.timer = null;
            },
          };
        },
      }),
    ];
  },
});

/**
 * Open the native spell document and resolve the hint language, once per
 * editor — lazily, on the first enabled cycle: a disabled checker does no work.
 */
function ensureSession(storage: SpellCheckStorage, options: SpellCheckOptions): void {
  if (storage.docTagPromise) return;
  if (!isSpellcheckSupported()) {
    storage.docTagPromise = Promise.resolve(0);
    storage.hintPromise = Promise.resolve(null);
    return;
  }
  storage.docTagPromise = openSpellDocument().catch((err) => {
    console.warn("[spellcheck] open document failed", err);
    return 0;
  });
  const hintText = options.getHintText?.()?.slice(0, HINT_MAX_CHARS).trim() ?? "";
  storage.hintPromise = hintText
    ? detectLanguage(hintText).catch(() => null)
    : Promise.resolve(null);
}

function dispatchMeta(editor: Editor, meta: SpellMeta): void {
  if (editor.isDestroyed) return;
  editor.view.dispatch(editor.state.tr.setMeta(spellCheckPluginKey, meta).setMeta("addToHistory", false));
}

/** Remove every underline (checker off). */
function clearDecorations(editor: Editor): void {
  if (editor.isDestroyed) return;
  const pluginState = spellCheckPluginKey.getState(editor.state);
  if (!pluginState || pluginState.decorations === DecorationSet.empty) return;
  dispatchMeta(editor, { type: "result", decorations: DecorationSet.empty, languages: pluginState.languages });
}

/**
 * The editor's native spell document tag, once open (0 when unsupported or
 * never opened). Ignore must wait for it: sent as 0 the word would be ignored
 * in no document at all.
 */
export function spellDocTag(editor: Editor): Promise<number> {
  const storage = (editor.storage as unknown as Record<string, SpellCheckStorage | undefined>).spellCheck;
  return storage?.docTagPromise ?? Promise.resolve(0);
}

function currentParagraphs(state: EditorState): ExtractedParagraph[] {
  const pluginState = spellCheckPluginKey.getState(state);
  if (!pluginState?.userRangeMode) return extractParagraphs(state.doc);
  const ranges = pluginState.userRanges;
  return ranges.length ? extractParagraphs(state.doc, { onlyRanges: ranges }) : [];
}

/**
 * The first paragraphs in document order within the per-cycle cap. A
 * paragraph too long for the native checker is skipped (not sent, not
 * counted), so one huge pasted line never stops the paragraphs after it.
 */
function capParagraphs(paragraphs: ExtractedParagraph[]): ExtractedParagraph[] {
  const out: ExtractedParagraph[] = [];
  let units = 0;
  for (const p of paragraphs) {
    if (p.text.length > MAX_PARAGRAPH_UNITS) continue;
    if (out.length >= MAX_PARAGRAPHS_PER_CYCLE || units + p.text.length > MAX_UNITS_PER_CYCLE) break;
    units += p.text.length;
    out.push(p);
  }
  return out;
}

/** Content-start position of the textblock before the one starting at `from`, or null. */
function previousBlockStart(starts: number[], startIndex: Map<number, number>, from: number): number | null {
  const i = startIndex.get(from) ?? 0;
  return i > 0 ? (starts[i - 1] ?? null) : null;
}

async function runCheck(
  editor: Editor,
  view: EditorView,
  storage: SpellCheckStorage,
  options: SpellCheckOptions,
  followUp: boolean,
  schedule: Schedule,
): Promise<void> {
  if (editor.isDestroyed) return;
  // Never touch the doc mid-composition (IME): try again after the debounce.
  if (view.composing) {
    schedule();
    return;
  }
  const pluginState = spellCheckPluginKey.getState(view.state);
  if (!pluginState) return;

  if (!options.enabled() || !isSpellcheckSupported()) {
    clearDecorations(editor);
    return;
  }

  const sent = capParagraphs(currentParagraphs(view.state));
  const seq = ++storage.seq;
  if (sent.length === 0) {
    storage.appliedSeq = seq;
    if (pluginState.decorations !== DecorationSet.empty) {
      dispatchMeta(editor, { type: "result", decorations: DecorationSet.empty, languages: pluginState.languages });
    }
    return;
  }

  // previousLanguage: language last resolved for the textblock just before.
  const starts = textblockStarts(view.state.doc);
  const startIndex = new Map(starts.map((s, i) => [s, i]));
  const inputs: ParagraphInput[] = sent.map((p) => {
    const prevStart = previousBlockStart(starts, startIndex, p.from);
    return {
      id: p.id,
      text: p.text,
      previousLanguage: prevStart === null ? null : (pluginState.languages.get(String(prevStart)) ?? null),
    };
  });

  ensureSession(storage, options);
  let results: ParagraphResult[];
  try {
    const [docTag, hintLanguage] = await Promise.all([storage.docTagPromise!, storage.hintPromise!]);
    results = await checkParagraphs(inputs, { hintLanguage, docTag });
  } catch (err) {
    console.warn("[spellcheck] check failed", err);
    return;
  }
  // A newer check already landed: this one can only be older news.
  if (editor.isDestroyed || seq < storage.appliedSeq) return;
  // Turned off while the check ran: the underlines stay off.
  if (!options.enabled()) return;
  if (view.composing) {
    schedule();
    return;
  }
  storage.appliedSeq = seq;

  applyResults(editor, sent, results, storage);

  // A short paragraph sent with no previous language (first cycle) fell back
  // to the hint/default; once its predecessor's language is known, check it
  // again — once, never a loop. A pending timer already means a fresh cycle.
  if (followUp || storage.timer) return;
  const after = view.state;
  const languages = spellCheckPluginKey.getState(after)?.languages;
  if (!languages) return;
  const nowStarts = textblockStarts(after.doc);
  const nowIndex = new Map(nowStarts.map((s, i) => [s, i]));
  const needsFollowUp = sent.some((p, i) => {
    if (inputs[i]?.previousLanguage != null || !nowIndex.has(p.from)) return false;
    const prevStart = previousBlockStart(nowStarts, nowIndex, p.from);
    return prevStart !== null && languages.has(String(prevStart));
  });
  if (needsFollowUp) schedule(true);
}

function applyResults(
  editor: Editor,
  sent: ExtractedParagraph[],
  results: ParagraphResult[],
  storage: SpellCheckStorage,
): void {
  const state = editor.state;
  const pluginState = spellCheckPluginKey.getState(state);
  if (!pluginState) return;

  const sentById = new Map(sent.map((p) => [p.id, p]));
  const resultById = new Map(results.map((r) => [r.id, r]));
  const cursor = state.selection.empty ? state.selection.head : null;

  let decorations = pluginState.decorations;
  const added: Decoration[] = [];
  const languages = new Map(pluginState.languages);
  const blockStarts = new Set(textblockStarts(state.doc).map(String));
  for (const key of languages.keys()) if (!blockStarts.has(key)) languages.delete(key);
  storage.cursorSkip = null;

  // Drop decorations outside every checkable paragraph: a paragraph that
  // became a quote / code block, or (QuoteEditor) left the user ranges.
  const current = currentParagraphs(state);
  const spans = current.map((p) => [p.from, paragraphEnd(p)] as const);
  decorations = decorations.remove(
    decorations.find().filter((d) => !spans.some(([a, b]) => a <= d.from && d.to <= b)),
  );

  for (const p of current) {
    // Grown past what the native checker reads: never sent, its old underlines go.
    if (p.text.length > MAX_PARAGRAPH_UNITS) {
      decorations = decorations.remove(decorations.find(p.from, paragraphEnd(p)));
      continue;
    }
    const before = sentById.get(p.id);
    const result = resultById.get(p.id);
    // Paragraph changed (or moved) since the request: its result is stale.
    if (!before || !result || before.text !== p.text) continue;

    decorations = decorations.remove(decorations.find(p.from, paragraphEnd(p)));
    if (result.language) languages.set(String(p.from), result.language);

    for (const r of misspellingsToRanges(p, result.misspellings, null)) {
      if (cursor !== null && r.from <= cursor && cursor <= r.to) {
        storage.cursorSkip = { from: r.from, to: r.to };
        continue;
      }
      added.push(
        Decoration.inline(
          r.from,
          r.to,
          { class: MISSPELLED_CLASS },
          { word: r.word, language: result.language } satisfies DecorationSpec,
        ),
      );
    }
  }

  if (added.length) decorations = decorations.add(state.doc, added);
  dispatchMeta(editor, { type: "result", decorations, languages });
}

/** The misspelling under `pos` (e.g. a right-click), or null. */
export function misspellingAt(
  state: EditorState,
  pos: number,
): { from: number; to: number; word: string; language: string } | null {
  const set = spellCheckPluginKey.getState(state)?.decorations;
  if (!set) return null;
  const hit = set.find(pos, pos).find((d) => d.from <= pos && pos <= d.to);
  if (!hit) return null;
  const spec = hit.spec as DecorationSpec;
  return {
    from: hit.from,
    to: hit.to,
    word: state.doc.textBetween(hit.from, hit.to),
    language: spec.language,
  };
}

/** Replace a misspelled word in one transaction (one undo step), keeping its marks. */
export function replaceMisspelling(
  editor: Editor,
  range: { from: number; to: number },
  replacement: string,
): void {
  const { state } = editor;
  const $from = state.doc.resolve(range.from);
  const $to = state.doc.resolve(range.to);
  const marks = $from.marksAcross($to) ?? $from.marks();
  const tr = replacement
    ? state.tr.replaceWith(range.from, range.to, state.schema.text(replacement, marks))
    : state.tr.delete(range.from, range.to);
  editor.view.dispatch(tr);
}

/**
 * The editor's content was just replaced by `html` (an AI rewrite of a
 * reopened draft): re-seed the user range from it with the same boundary the
 * Composer computes at creation (`userPartBoundary`) — the user part before
 * the signature / quote, or the whole doc when there is no marker. No-op
 * outside user-range mode (the whole doc is checked anyway).
 */
export function reseedUserRangesFromHtml(editor: Editor, html: string): void {
  if (editor.isDestroyed || !spellCheckPluginKey.getState(editor.state)?.userRangeMode) return;
  const size = editor.state.doc.content.size;
  const boundary = userPartBoundary(html, editor.schema);
  dispatchMeta(editor, { type: "userRanges", ranges: userRangeUpTo(boundary ?? size, size) });
}

/** Remove every decoration on `word` (after Ignore / Add to dictionary). */
export function dropWordDecorations(editor: Editor, word: string): void {
  dispatchMeta(editor, { type: "dropWord", word });
}
