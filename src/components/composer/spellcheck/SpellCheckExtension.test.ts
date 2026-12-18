import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { undo, redo } from "@tiptap/pm/history";
import type { ParagraphInput, ParagraphResult } from "@/services/spellcheck/spellcheckClient";

vi.mock("@/services/spellcheck/spellcheckClient", () => ({
  checkParagraphs: vi.fn(),
  openSpellDocument: vi.fn(async () => 7),
  closeSpellDocument: vi.fn(async () => {}),
  detectLanguage: vi.fn(async () => "it"),
  isSpellcheckSupported: vi.fn(() => true),
}));

import * as client from "@/services/spellcheck/spellcheckClient";
import {
  SpellCheck,
  spellCheckPluginKey,
  misspellingAt,
  replaceMisspelling,
  dropWordDecorations,
  reseedUserRangesFromHtml,
  rememberDeletedUserTexts,
  type SpellCheckOptions,
} from "./SpellCheckExtension";
import { userPartBoundary } from "./userPart";
import { useUIStore } from "@/stores/uiStore";

const checkMock = vi.mocked(client.checkParagraphs);

/** Fake checker: every occurrence of these words is a misspelling. */
const WRONG = ["tesot", "erore", "Mrio", "Rssi"];

function fakeCheck(paragraphs: ParagraphInput[]): ParagraphResult[] {
  return paragraphs.map((p) => {
    const misspellings = [];
    for (const w of WRONG) {
      let i = p.text.indexOf(w);
      while (i >= 0) {
        misspellings.push({ start: i, length: w.length });
        i = p.text.indexOf(w, i + 1);
      }
    }
    return { id: p.id, language: "it", misspellings };
  });
}

let editor: Editor | null = null;

function makeEditor(content: string, opts: Partial<SpellCheckOptions> = {}): Editor {
  return makeEditorWith(content, { enabled: () => true, ...opts });
}

/** No `enabled` override: the extension follows uiStore's `spellcheckEnabled`. */
function makeEditorWith(content: string, opts: Partial<SpellCheckOptions>): Editor {
  editor = new Editor({
    element: document.createElement("div"),
    extensions: [StarterKit, SpellCheck.configure(opts)],
    content,
  });
  return editor;
}

/** Type like a user: through handleTextInput, as ProseMirror does for keystrokes. */
function typeText(ed: Editor, text: string): void {
  const view = ed.view;
  const { from, to } = view.state.selection;
  const deflt = () => view.state.tr.insertText(text, from, to);
  const handled = view.someProp("handleTextInput", (f) => f(view, from, to, text, deflt));
  if (!handled) view.dispatch(deflt());
}

function decorated(ed: Editor): string[] {
  const set = spellCheckPluginKey.getState(ed.state)!.decorations;
  return set.find().map((d) => ed.state.doc.textBetween(d.from, d.to));
}

/** Let the async check (open doc, hint, checkParagraphs) settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  useUIStore.setState({ spellcheckEnabled: true });
  checkMock.mockReset();
  checkMock.mockImplementation(async (ps) => fakeCheck(ps));
});

afterEach(() => {
  editor?.destroy();
  editor = null;
  vi.useRealTimers();
});

describe("SpellCheck extension", () => {
  it("decorates after debounce", async () => {
    const ed = makeEditor("<p></p>");
    ed.commands.setTextSelection(1);
    typeText(ed, "tesot");
    typeText(ed, " ok"); // cursor moves away from the misspelled word
    await vi.advanceTimersByTimeAsync(399);
    await flush();
    expect(decorated(ed)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);
    expect(ed.view.dom.querySelectorAll(".melo-misspelled")).toHaveLength(1);
    expect(misspellingAt(ed.state, 3)).toEqual({ from: 1, to: 6, word: "tesot", language: "it" });
    expect(misspellingAt(ed.state, 8)).toBeNull();
  });

  it("does not decorate the word holding the cursor, then does once it leaves", async () => {
    const ed = makeEditor("<p>ok </p>");
    ed.commands.setTextSelection(4);
    typeText(ed, "tesot");
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual([]); // cursor right after the word
    ed.commands.setTextSelection(1); // the cursor leaves: no doc change
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);
  });

  it("stale result is dropped", async () => {
    let release: (r: ParagraphResult[]) => void = () => {};
    let sent: ParagraphInput[] = [];
    checkMock.mockImplementationOnce(
      (ps) =>
        new Promise((resolve) => {
          sent = ps;
          release = resolve;
        }),
    );
    const ed = makeEditor("<p></p>");
    ed.commands.setTextSelection(1);
    typeText(ed, "tesot ok");
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(checkMock).toHaveBeenCalledTimes(1);
    // The user corrects the word before the answer arrives (same length).
    ed.commands.insertContentAt({ from: 1, to: 6 }, "testo");
    ed.commands.setTextSelection(ed.state.doc.content.size - 1); // cursor off the word
    release(fakeCheck(sent));
    await flush();
    expect(decorated(ed)).toEqual([]);
  });

  it("batches changed paragraphs in one call", async () => {
    const ed = makeEditor("<p></p>");
    const html = Array.from({ length: 50 }, (_, i) => `<p>paragrafo ${i} tesot</p>`).join("");
    ed.commands.setContent(html);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(checkMock).toHaveBeenCalledTimes(1);
    expect(checkMock.mock.calls[0][0]).toHaveLength(50);
    expect(checkMock.mock.calls[0][1]).toEqual({ hintLanguage: null, docTag: 7 });
  });

  it("passes the previous paragraph's language and the hint", async () => {
    const ed = makeEditor("<p>uno</p><p>due</p>", { getHintText: () => "ciao a tutti" });
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(client.detectLanguage).toHaveBeenCalledWith("ciao a tutti");
    expect(checkMock.mock.calls[0][0].map((p) => p.previousLanguage)).toEqual([null, null]);
    expect(checkMock.mock.calls[0][1].hintLanguage).toBe("it");
    ed.commands.insertContentAt(ed.state.doc.content.size, "<p>tre</p>");
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(checkMock.mock.calls[1][0].map((p) => p.previousLanguage)).toEqual([null, "it", "it"]);
  });

  it("disabled does nothing", async () => {
    const ed = makeEditor("<p>tesot</p>", { enabled: () => false });
    ed.commands.setContent("<p>erore tesot</p>");
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(checkMock).not.toHaveBeenCalled();
    expect(decorated(ed)).toEqual([]);
  });

  it("quote editor checks only user ranges", async () => {
    const ed = makeEditor("<p>erore</p>", { trackUserRanges: true });
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(checkMock).not.toHaveBeenCalled(); // nothing written by the user yet
    ed.commands.setContent("<p>erore citato</p>"); // programmatic: never a user range
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(checkMock).not.toHaveBeenCalled();
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    typeText(ed, " tesot");
    typeText(ed, " ok");
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);
  });

  it("drops decorations of a paragraph that becomes a blockquote", async () => {
    const ed = makeEditor("<p>ciao tesot ok</p><p>altro ok</p>"); // 2nd paragraph keeps the check running
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);
    ed.commands.setTextSelection(2);
    ed.commands.toggleBlockquote();
    ed.commands.setTextSelection(ed.state.doc.content.size - 2);
    expect(ed.state.doc.firstChild?.type.name).toBe("blockquote");
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual([]);
    expect(misspellingAt(ed.state, 8)).toBeNull();
  });

  it("html output has no decoration markup", async () => {
    const ed = makeEditor("<p>tesot ok</p>");
    ed.commands.setTextSelection(ed.state.doc.content.size - 1); // cursor off the first word
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);
    expect(ed.getHTML()).not.toContain("melo-misspelled");
  });

  it("replaceMisspelling keeps bold", async () => {
    const ed = makeEditor("<p><strong>tesot</strong> ok</p>");
    ed.commands.setTextSelection(ed.state.doc.content.size - 1); // cursor off the first word
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    const m = misspellingAt(ed.state, 2)!;
    expect(m.word).toBe("tesot");
    replaceMisspelling(ed, m, "testo");
    expect(ed.getHTML()).toBe("<p><strong>testo</strong> ok</p>");
    expect(decorated(ed)).toEqual([]);
    undo(ed.state, ed.view.dispatch);
    expect(ed.getHTML()).toBe("<p><strong>tesot</strong> ok</p>");
  });

  it("dropWordDecorations removes every occurrence of the word", async () => {
    const ed = makeEditor("<p>tesot erore tesot ok</p>");
    ed.commands.setTextSelection(ed.state.doc.content.size - 1); // cursor off the first word
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot", "erore", "tesot"]);
    dropWordDecorations(ed, "tesot");
    expect(decorated(ed)).toEqual(["erore"]);
  });

  it("reopened draft: only the user part before the signature is checked", async () => {
    const body = '<p>Ciao tesot</p><div class="melo-signature" style="margin-top:16px"><p>Mrio Rssi</p></div>';
    const ed = makeEditor(body, { initialUserRangeEnd: (schema) => userPartBoundary(body, schema) });
    // The Composer re-setContent's the same body once mounted: the seed must survive it.
    ed.commands.setContent(body);
    ed.commands.setTextSelection(ed.state.doc.content.size - 1); // cursor off the words
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);
    // What the user types later is checked, wherever it is.
    typeText(ed, " erore");
    typeText(ed, " ok");
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot", "erore"]);
  });

  it("no boundary: the whole document is checked", async () => {
    const body = "<p>Ciao tesot</p><p>Mrio Rssi</p>";
    const ed = makeEditor(body, { initialUserRangeEnd: (schema) => userPartBoundary(body, schema) });
    ed.commands.setTextSelection(1); // cursor off the misspelled words
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot", "Mrio", "Rssi"]);
  });

  it("caps one cycle at 300 paragraphs", async () => {
    const ed = makeEditor("<p></p>");
    ed.commands.setContent(Array.from({ length: 400 }, (_, i) => `<p>riga ${i}</p>`).join(""));
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(checkMock).toHaveBeenCalledTimes(1);
    const sent = checkMock.mock.calls[0][0];
    expect(sent).toHaveLength(300);
    expect(sent[0].text).toBe("riga 0"); // document order
    expect(sent[299].text).toBe("riga 299");
  });

  it("caps one cycle at 60,000 UTF-16 units", async () => {
    const ed = makeEditor("<p></p>");
    const line = "a".repeat(999);
    ed.commands.setContent(Array.from({ length: 100 }, (_, i) => `<p>${i % 10}${line}</p>`).join(""));
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(checkMock.mock.calls[0][0]).toHaveLength(60);
  });

  it("re-checks once a short paragraph's predecessor has a language", async () => {
    makeEditor("<p>uno</p><p>due</p>");
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(checkMock.mock.calls[0][0].map((p) => p.previousLanguage)).toEqual([null, null]);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(checkMock).toHaveBeenCalledTimes(2);
    expect(checkMock.mock.calls[1][0].map((p) => p.previousLanguage)).toEqual([null, "it"]);
    // One follow-up per cycle, never a loop.
    await vi.advanceTimersByTimeAsync(4000);
    await flush();
    expect(checkMock).toHaveBeenCalledTimes(2);
  });

  it("waits for an IME composition to end", async () => {
    const ed = makeEditor("<p>tesot ok</p>");
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    let composing = true;
    Object.defineProperty(ed.view, "composing", { get: () => composing, configurable: true });
    await vi.advanceTimersByTimeAsync(1200);
    await flush();
    expect(decorated(ed)).toEqual([]);
    composing = false;
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);
  });

  it("drops a result that lands mid-composition and retries", async () => {
    let release: (r: ParagraphResult[]) => void = () => {};
    let sent: ParagraphInput[] = [];
    checkMock.mockImplementationOnce(
      (ps) =>
        new Promise((resolve) => {
          sent = ps;
          release = resolve;
        }),
    );
    const ed = makeEditor("<p>tesot ok</p>");
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    let composing = true;
    Object.defineProperty(ed.view, "composing", { get: () => composing, configurable: true });
    release(fakeCheck(sent));
    await flush();
    expect(decorated(ed)).toEqual([]);
    composing = false;
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);
  });

  it("opens and closes the spell document", async () => {
    const ed = makeEditor("<p>ciao</p>");
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(client.openSpellDocument).not.toHaveBeenCalled(); // opened by the first cycle, not at creation
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(client.openSpellDocument).toHaveBeenCalled();
    ed.destroy();
    await flush();
    expect(client.closeSpellDocument).toHaveBeenCalledWith(7);
  });

  it("disabled opens no spell document and detects no hint until enabled", async () => {
    let on = false;
    makeEditor("<p>tesot ok</p>", { enabled: () => on, getHintText: () => "ciao a tutti" });
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(client.openSpellDocument).not.toHaveBeenCalled();
    expect(client.detectLanguage).not.toHaveBeenCalled();
    expect(checkMock).not.toHaveBeenCalled();
    on = true;
    editor!.commands.insertContentAt(editor!.state.doc.content.size - 1, "!");
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(client.openSpellDocument).toHaveBeenCalledTimes(1);
    expect(client.detectLanguage).toHaveBeenCalledWith("ciao a tutti");
    expect(checkMock).toHaveBeenCalledTimes(1);
  });

  it("turning the setting off clears the underlines at once, on re-checks at once", async () => {
    const ed = makeEditorWith("<p>tesot ok</p>", {});
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);

    useUIStore.setState({ spellcheckEnabled: false }); // no timer advanced
    expect(decorated(ed)).toEqual([]);
    expect(misspellingAt(ed.state, 3)).toBeNull();

    checkMock.mockClear();
    useUIStore.setState({ spellcheckEnabled: true });
    await vi.advanceTimersByTimeAsync(0); // no debounce
    await flush();
    expect(checkMock).toHaveBeenCalledTimes(1);
    expect(decorated(ed)).toEqual(["tesot"]);
  });

  it("a check in flight when the setting turns off draws nothing", async () => {
    let release: (r: ParagraphResult[]) => void = () => {};
    let sent: ParagraphInput[] = [];
    checkMock.mockImplementationOnce(
      (ps) =>
        new Promise((resolve) => {
          sent = ps;
          release = resolve;
        }),
    );
    const ed = makeEditorWith("<p>tesot ok</p>", {});
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    useUIStore.setState({ spellcheckEnabled: false });
    release(fakeCheck(sent));
    await flush();
    expect(decorated(ed)).toEqual([]);
  });

  it("quote editor: inserted content (template, AI insert) is user text, setContent is not", async () => {
    const ed = makeEditor("<p>erore</p>", { trackUserRanges: true });
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    ed.commands.insertContent(" tesot ok"); // not typed: a template / AI insert
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);
    ed.commands.setContent("<p>erore tesot ok, citato</p>"); // whole document replaced
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual([]);
  });

  it("quote editor: redo restores user text as user text", async () => {
    const ed = makeEditor("<p>erore</p>", { trackUserRanges: true });
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    typeText(ed, " tesot ok");
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);
    undo(ed.state, ed.view.dispatch);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(ed.state.doc.textContent).toBe("erore");
    expect(decorated(ed)).toEqual([]);
    redo(ed.state, ed.view.dispatch);
    ed.commands.setTextSelection(1);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(ed.state.doc.textContent).toBe("erore tesot ok");
    expect(decorated(ed)).toEqual(["tesot"]);
  });

  it("an input rule's text is user text", async () => {
    const ed = makeEditor("<p>erore</p>", { trackUserRanges: true });
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    // A transaction ProseMirror input rules dispatch: partial, not tagged as typed.
    ed.view.dispatch(ed.state.tr.insertText(" tesot ok", ed.state.doc.content.size - 1));
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);
  });

  it("skips a paragraph too long to check without stopping at it", async () => {
    const ed = makeEditor("<p></p>");
    const filler = Array.from({ length: 55 }, (_, i) => `<p>${i % 10}${"a".repeat(999)}</p>`).join("");
    ed.commands.setContent(`${filler}<p>${"b".repeat(10_001)}</p><p>riga tesot</p>`);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    const sent = checkMock.mock.calls[0][0];
    expect(sent.some((p) => p.text.length > 10_000)).toBe(false);
    expect(sent).toHaveLength(56);
    expect(sent[55].text).toBe("riga tesot");
  });

  it("a paragraph grown past the limit loses its underlines", async () => {
    const ed = makeEditor("<p>tesot ok</p><p>altro</p>");
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);
    ed.commands.insertContentAt(9, "c".repeat(10_001));
    ed.commands.insertContentAt(ed.state.doc.content.size - 1, " ok"); // keep a sendable paragraph changing
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual([]);
  });

  it("closeSpellDocument failure is logged", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(client.closeSpellDocument).mockRejectedValueOnce(new Error("boom"));
    const ed = makeEditor("<p>tesot ok</p>");
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    ed.destroy();
    await flush();
    expect(warn).toHaveBeenCalledWith("[spellcheck] close document failed", expect.any(Error));
    warn.mockRestore();
  });

  it("destroy with a pending debounce: no check, no throw, document closed", async () => {
    const ed = makeEditor("<p>tesot ok</p>");
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(checkMock).toHaveBeenCalledTimes(1);
    ed.commands.insertContentAt(ed.state.doc.content.size - 1, "!"); // debounce pending
    ed.destroy();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(checkMock).toHaveBeenCalledTimes(1);
    expect(client.closeSpellDocument).toHaveBeenCalledWith(7);
  });

  it("destroy with a check in flight: no dispatch when it lands, document closed", async () => {
    let release: (r: ParagraphResult[]) => void = () => {};
    let sent: ParagraphInput[] = [];
    checkMock.mockImplementationOnce(
      (ps) =>
        new Promise((resolve) => {
          sent = ps;
          release = resolve;
        }),
    );
    const ed = makeEditor("<p>tesot ok</p>");
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    const dispatch = vi.spyOn(ed.view, "dispatch");
    ed.destroy();
    release(fakeCheck(sent));
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    expect(dispatch).not.toHaveBeenCalled();
    expect(client.closeSpellDocument).toHaveBeenCalledWith(7);
  });

  it("quote editor: undoing a deletion of the original quote does not make it user text", async () => {
    const ed = makeEditor("<p>erore ok</p>", { trackUserRanges: true });
    ed.commands.deleteRange({ from: 1, to: 6 }); // the user deletes the original "erore"
    expect(ed.state.doc.textContent).toBe(" ok");
    undo(ed.state, ed.view.dispatch);
    expect(ed.state.doc.textContent).toBe("erore ok");
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(checkMock).not.toHaveBeenCalled();
    expect(decorated(ed)).toEqual([]);
  });

  it("quote editor: undoing a deletion of the user's text makes it user text again", async () => {
    const ed = makeEditor("<p>erore ok</p>", { trackUserRanges: true });
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    typeText(ed, " tesot");
    ed.commands.setTextSelection(1); // cursor off the word
    await vi.advanceTimersByTimeAsync(1000); // a separate undo step
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);
    const end = ed.state.doc.content.size - 1;
    ed.commands.deleteRange({ from: end - " tesot".length, to: end });
    expect(ed.state.doc.textContent).toBe("erore ok");
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual([]);
    undo(ed.state, ed.view.dispatch);
    expect(ed.state.doc.textContent).toBe("erore ok tesot");
    ed.commands.setTextSelection(1);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]);
  });

  it("AI rewrite of a reopened draft re-seeds the user part from the new body", async () => {
    const draft = '<p>Ciao tesot</p><div class="melo-signature"><p>Mrio Rssi</p></div>';
    const ed = makeEditor(draft, { initialUserRangeEnd: (schema) => userPartBoundary(draft, schema) });
    const rewrite = '<p>Ciao erore e tesot</p><div class="melo-signature"><p>Mrio Rssi</p></div>';
    ed.commands.setContent(rewrite); // what AiAssistPanel does…
    reseedUserRangesFromHtml(ed, rewrite); // …followed by the re-seed
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["erore", "tesot"]); // never the signature
  });

  it("AI rewrite without signature / quote markers: the whole doc is user text", async () => {
    const draft = '<p>Ciao</p><div class="melo-signature"><p>Mrio Rssi</p></div>';
    const ed = makeEditor(draft, { initialUserRangeEnd: (schema) => userPartBoundary(draft, schema) });
    const rewrite = "<p>Ciao erore</p><p>Saluti tesot</p>";
    ed.commands.setContent(rewrite);
    reseedUserRangesFromHtml(ed, rewrite);
    ed.commands.setTextSelection(1);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["erore", "tesot"]);
  });

  it("re-seeding is a no-op outside user-range mode", async () => {
    const ed = makeEditor("<p>ciao tesot</p>");
    reseedUserRangesFromHtml(ed, '<p>x</p><div class="melo-signature"><p>y</p></div>');
    expect(spellCheckPluginKey.getState(ed.state)!.userRangeMode).toBe(false);
  });

  it("undoing an AI rewrite of a reopened draft restores the original user ranges", async () => {
    const draft = '<p>Ciao tesot</p><div class="melo-signature"><p>Mrio Rssi</p></div>';
    const ed = makeEditor(draft, { initialUserRangeEnd: (schema) => userPartBoundary(draft, schema) });
    const before = spellCheckPluginKey.getState(ed.state)!.userRanges;
    const rewrite = "<p>Gentile cliente erore</p>"; // no markers: the whole rewrite is user text
    ed.commands.setContent(rewrite);
    reseedUserRangesFromHtml(ed, rewrite);
    expect(spellCheckPluginKey.getState(ed.state)!.userRanges).toEqual([[0, ed.state.doc.content.size]]);
    undo(ed.state, ed.view.dispatch);
    expect(ed.getHTML()).toContain("Mrio Rssi");
    expect(spellCheckPluginKey.getState(ed.state)!.userRanges).toEqual(before);
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(decorated(ed)).toEqual(["tesot"]); // the signature still unchecked
    // Redo brings the rewrite back with its own (re-seeded) ranges.
    redo(ed.state, ed.view.dispatch);
    expect(spellCheckPluginKey.getState(ed.state)!.userRanges).toEqual([[0, ed.state.doc.content.size]]);
  });

  it("deleted user texts stay within the memory bounds", () => {
    expect(rememberDeletedUserTexts([], ["x".repeat(5_001)])).toEqual([]); // too long: skipped
    expect(rememberDeletedUserTexts([], ["x".repeat(5_000)])).toHaveLength(1);
    let list: string[] = [];
    for (let i = 0; i < 30; i++) list = rememberDeletedUserTexts(list, [`${i}`.padEnd(5_000, "x")]);
    expect(list.reduce((n, t) => n + t.length, 0)).toBeLessThan(100_000);
    expect(list[list.length - 1]!.startsWith("29")).toBe(true); // newest kept, oldest dropped
    expect(list[0]!.startsWith("29")).toBe(false);
    list = [];
    for (let i = 0; i < 250; i++) list = rememberDeletedUserTexts(list, [`w${i}`]);
    expect(list).toHaveLength(200);
    expect(list[0]).toBe("w50");
  });
});
