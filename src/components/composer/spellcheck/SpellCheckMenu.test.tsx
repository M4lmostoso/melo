import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import type { ParagraphInput, ParagraphResult } from "@/services/spellcheck/spellcheckClient";
import { t } from "@/i18n";

vi.mock("@/services/spellcheck/spellcheckClient", () => ({
  checkParagraphs: vi.fn(),
  openSpellDocument: vi.fn(async () => 7),
  closeSpellDocument: vi.fn(async () => {}),
  detectLanguage: vi.fn(async () => "it"),
  isSpellcheckSupported: vi.fn(() => true),
  suggest: vi.fn(async () => ["testo", "tesoro"]),
  ignoreWord: vi.fn(async () => {}),
  learnWord: vi.fn(async () => {}),
}));

import * as client from "@/services/spellcheck/spellcheckClient";
import { SpellCheck, spellCheckPluginKey } from "./SpellCheckExtension";
import { buildSpellMenuItems } from "./SpellCheckMenu";
import { useSpellCheckMenu } from "./useSpellCheckMenu";

const WRONG = ["tesot"];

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

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function decorated(ed: Editor): string[] {
  const set = spellCheckPluginKey.getState(ed.state)!.decorations;
  return set.find().map((d) => ed.state.doc.textBetween(d.from, d.to));
}

let editor: Editor | null = null;

/** Editor with "tesot" decorated; posAtCoords is stubbed (jsdom has no layout). */
async function makeCheckedEditor(content: string): Promise<Editor> {
  vi.useFakeTimers();
  const element = document.createElement("div");
  document.body.appendChild(element);
  editor = new Editor({
    element,
    extensions: [StarterKit, SpellCheck.configure({ enabled: () => true })],
    content,
  });
  editor.commands.setTextSelection(editor.state.doc.content.size - 1); // cursor off the word
  await vi.advanceTimersByTimeAsync(400);
  await flush();
  vi.useRealTimers();
  return editor;
}

function Harness({ ed }: { ed: Editor }) {
  const { menu } = useSpellCheckMenu(ed);
  return <>{menu}</>;
}

/** The element rendering document position `pos` (the event target of a click there). */
function elementAt(ed: Editor, pos: number): Element {
  const { node } = ed.view.domAtPos(pos);
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement!;
}

/**
 * Right-click on document position `pos`, dispatched on the element there
 * (or on `target`); returns the dispatched event.
 */
async function rightClickAt(ed: Editor, pos: number, target?: Element): Promise<MouseEvent> {
  ed.view.posAtCoords = vi.fn(() => ({ pos, inside: -1 }));
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 60 });
  await act(async () => {
    (target ?? elementAt(ed, pos)).dispatchEvent(event);
    await flush();
  });
  return event;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(client.checkParagraphs).mockImplementation(async (ps) => fakeCheck(ps));
});

afterEach(() => {
  cleanup();
  const el = editor?.options.element as HTMLElement | undefined;
  editor?.destroy();
  el?.remove();
  editor = null;
  vi.useRealTimers();
});

describe("buildSpellMenuItems", () => {
  const noop = () => {};

  it("builds up to five suggestions then actions", () => {
    const onReplace = vi.fn();
    const items = buildSpellMenuItems({
      suggestions: ["a", "b", "c", "d", "e"],
      onReplace,
      onIgnore: noop,
      onLearn: noop,
    });
    expect(items.map((i) => i.id)).toEqual(["s0", "s1", "s2", "s3", "s4", "sep", "ignore", "learn"]);
    expect(items.slice(0, 5).map((i) => i.label)).toEqual(["a", "b", "c", "d", "e"]);
    expect(items[5].separator).toBe(true);
    expect(items[6].label).toBe(t("composer.spellcheck.ignore"));
    expect(items[7].label).toBe(t("composer.spellcheck.addToDictionary"));
    items[2].action!();
    expect(onReplace).toHaveBeenCalledWith("c");
  });

  it("no suggestions shows disabled row", () => {
    const items = buildSpellMenuItems({ suggestions: [], onReplace: noop, onIgnore: noop, onLearn: noop });
    expect(items[0]).toMatchObject({ disabled: true, label: t("composer.spellcheck.noSuggestions") });
    expect(items.map((i) => i.id).slice(1)).toEqual(["sep", "ignore", "learn"]);
  });
});

describe("useSpellCheckMenu", () => {
  it("no menu outside a misspelling", async () => {
    const ed = await makeCheckedEditor("<p>tesot ok</p>");
    expect(decorated(ed)).toEqual(["tesot"]);
    render(<Harness ed={ed} />);
    const event = await rightClickAt(ed, 8); // inside "ok"
    expect(event.defaultPrevented).toBe(false);
    expect(client.suggest).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens the menu on a misspelling", async () => {
    const ed = await makeCheckedEditor("<p>tesot ok</p>");
    render(<Harness ed={ed} />);
    const event = await rightClickAt(ed, 3);
    expect(event.defaultPrevented).toBe(true);
    expect(client.suggest).toHaveBeenCalledWith("tesot", "it");
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(screen.getAllByRole("menuitem").map((b) => b.textContent)).toEqual([
      "testo",
      "tesoro",
      t("composer.spellcheck.ignore"),
      t("composer.spellcheck.addToDictionary"),
    ]);
  });

  it("no menu on the space or punctuation next to a misspelling", async () => {
    const ed = await makeCheckedEditor("<p>tesot, ok</p>");
    render(<Harness ed={ed} />);
    // The pointer is on the paragraph (the comma), not on the underlined word,
    // even where posAtCoords lands on the word's end.
    const p = ed.view.dom.querySelector("p")!;
    const onComma = await rightClickAt(ed, 6, p);
    expect(onComma.defaultPrevented).toBe(false);
    const outside = await rightClickAt(ed, 3, p);
    expect(outside.defaultPrevented).toBe(false);
    expect(client.suggest).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("right half of the last letter opens the menu (posAtCoords returns the word's end)", async () => {
    const ed = await makeCheckedEditor("<p>tesot, ok</p>");
    render(<Harness ed={ed} />);
    const word = ed.view.dom.querySelector(".melo-misspelled")!;
    const atEnd = await rightClickAt(ed, 6, word); // pos === to
    expect(atEnd.defaultPrevented).toBe(true);
    expect(client.suggest).toHaveBeenCalledWith("tesot", "it");
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("typing closes the open menu", async () => {
    const ed = await makeCheckedEditor("<p>tesot ok</p>");
    render(<Harness ed={ed} />);
    await rightClickAt(ed, 3);
    expect(screen.getByRole("menu")).toBeTruthy();
    // A key the menu does not handle: the user went back to typing.
    await act(async () => {
      fireEvent.keyDown(window, { key: "a" });
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("menu keys keep the menu open", async () => {
    const ed = await makeCheckedEditor("<p>tesot ok</p>");
    render(<Harness ed={ed} />);
    await rightClickAt(ed, 3);
    await act(async () => {
      fireEvent.keyDown(window, { key: "ArrowDown" });
    });
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("a document change closes the open menu", async () => {
    const ed = await makeCheckedEditor("<p>tesot ok</p>");
    render(<Harness ed={ed} />);
    ed.commands.setTextSelection(3); // inside the word: no selectionUpdate from the edit below
    await rightClickAt(ed, 3);
    await act(async () => {
      ed.view.dispatch(ed.state.tr.insertText("!", ed.state.doc.content.size - 1));
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("selection leaving the word closes the menu, selecting the word does not", async () => {
    const ed = await makeCheckedEditor("<p>tesot ok</p>");
    render(<Harness ed={ed} />);
    await rightClickAt(ed, 3);
    await act(async () => {
      ed.commands.setTextSelection({ from: 1, to: 6 }); // WebKit selects the right-clicked word
    });
    expect(screen.getByRole("menu")).toBeTruthy();
    await act(async () => {
      ed.commands.setTextSelection(8);
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("replace via menu", async () => {
    const ed = await makeCheckedEditor("<p>tesot ok</p>");
    render(<Harness ed={ed} />);
    await rightClickAt(ed, 5); // last letter of the word
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "testo" }));
    });
    expect(ed.state.doc.textContent).toBe("testo ok");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("ignore removes all decorations of the word", async () => {
    const ed = await makeCheckedEditor("<p>tesot ok tesot</p><p>altro ok</p>");
    expect(decorated(ed)).toEqual(["tesot", "tesot"]);
    render(<Harness ed={ed} />);
    await rightClickAt(ed, 3);
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: t("composer.spellcheck.ignore") }));
      await flush();
    });
    expect(decorated(ed)).toEqual([]);
    // The client clears its own cache (spellcheckClient.test): the hook only asks it to ignore.
    expect(client.ignoreWord).toHaveBeenCalledWith("tesot", 7);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("ignore waits for the editor's spell document tag", async () => {
    const ed = await makeCheckedEditor("<p>tesot ok</p>");
    let releaseTag: (tag: number) => void = () => {};
    const storage = (ed.storage as unknown as Record<string, { docTagPromise: Promise<number> | null }>).spellCheck;
    storage.docTagPromise = new Promise<number>((resolve) => (releaseTag = resolve));
    render(<Harness ed={ed} />);
    await rightClickAt(ed, 3);
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: t("composer.spellcheck.ignore") }));
      await flush();
    });
    expect(client.ignoreWord).not.toHaveBeenCalled(); // never sent with tag 0
    await act(async () => {
      releaseTag(11);
      await flush();
    });
    expect(client.ignoreWord).toHaveBeenCalledWith("tesot", 11);
  });

  it("a slow suggest overtaken by a second right-click never opens its menu", async () => {
    const ed = await makeCheckedEditor("<p>tesot ok tesot ok</p>");
    render(<Harness ed={ed} />);
    let releaseFirst: (s: string[]) => void = () => {};
    vi.mocked(client.suggest)
      .mockImplementationOnce(() => new Promise<string[]>((resolve) => (releaseFirst = resolve)))
      .mockImplementationOnce(async () => ["secondo"]);
    await rightClickAt(ed, 3); // first word: suggest still pending
    expect(screen.queryByRole("menu")).toBeNull();
    await rightClickAt(ed, 12); // second word: answers at once
    expect(screen.getAllByRole("menuitem").map((b) => b.textContent)[0]).toBe("secondo");
    await act(async () => {
      releaseFirst(["primo"]);
      await flush();
    });
    const labels = screen.getAllByRole("menuitem").map((b) => b.textContent);
    expect(labels).toContain("secondo");
    expect(labels).not.toContain("primo");
  });

  it("a slow suggest overtaken by closing never opens a menu", async () => {
    const ed = await makeCheckedEditor("<p>tesot ok</p>");
    render(<Harness ed={ed} />);
    let release: (s: string[]) => void = () => {};
    vi.mocked(client.suggest).mockImplementationOnce(
      () => new Promise<string[]>((resolve) => (release = resolve)),
    );
    await rightClickAt(ed, 3);
    // The user goes back to typing before the suggestions arrive.
    await act(async () => {
      ed.view.dispatch(ed.state.tr.insertText("!", ed.state.doc.content.size - 1));
    });
    await act(async () => {
      release(["testo"]);
      await flush();
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("add to dictionary learns the word and removes its decorations", async () => {
    const ed = await makeCheckedEditor("<p>tesot ok tesot</p>");
    render(<Harness ed={ed} />);
    await rightClickAt(ed, 3);
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: t("composer.spellcheck.addToDictionary") }));
      await flush();
    });
    expect(decorated(ed)).toEqual([]);
    expect(client.learnWord).toHaveBeenCalledWith("tesot");
  });
});
