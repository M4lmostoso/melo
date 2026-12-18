import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { undo } from "@tiptap/pm/history";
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
  type SpellCheckOptions,
} from "./SpellCheckExtension";
import { userPartBoundary } from "./userPart";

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
  editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit,
      SpellCheck.configure({ enabled: () => true, ...opts }),
    ],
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
    const ed = makeEditor("<p></p>");
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(client.openSpellDocument).toHaveBeenCalled();
    ed.destroy();
    await flush();
    expect(client.closeSpellDocument).toHaveBeenCalledWith(7);
  });
});
