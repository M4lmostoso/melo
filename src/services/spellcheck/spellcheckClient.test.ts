import { describe, it, expect, vi, beforeEach } from "vitest";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

type Client = typeof import("./spellcheckClient");
let c: Client;
const win = window as unknown as Record<string, unknown>;

beforeEach(async () => {
  vi.resetModules();
  invokeMock.mockReset();
  win.__TAURI_INTERNALS__ = {};
  c = await import("./spellcheckClient");
});

const okResponse = {
  supported: true,
  paragraphs: [{ id: "a", language: "it", misspellings: [{ start: 3, length: 4 }] }],
};
const opts = { hintLanguage: null, docTag: 1 };

describe("spellcheckClient", () => {
  it("sends only uncached paragraphs", async () => {
    invokeMock.mockResolvedValue(okResponse);
    const first = await c.checkParagraphs([{ id: "a", text: "ciao mondo" }], opts);
    const second = await c.checkParagraphs([{ id: "a", text: "ciao mondo" }], opts);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(invokeMock).toHaveBeenCalledWith("spell_check_paragraphs", {
      paragraphs: [{ id: "a", text: "ciao mondo", previousLanguage: null }],
      hintLanguage: null,
      docTag: 1,
    });
  });

  it("skips blank paragraphs", async () => {
    const res = await c.checkParagraphs([{ id: "x", text: "   " }], opts);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(res).toEqual([{ id: "x", language: "", misspellings: [] }]);
  });

  it("keeps input order when mixing cached, blank and new paragraphs", async () => {
    invokeMock.mockResolvedValueOnce(okResponse);
    await c.checkParagraphs([{ id: "a", text: "uno" }], opts);
    invokeMock.mockResolvedValueOnce({
      supported: true,
      paragraphs: [{ id: "c", language: "en", misspellings: [] }],
    });
    const res = await c.checkParagraphs(
      [
        { id: "c", text: "three" },
        { id: "b", text: " " },
        { id: "a2", text: "uno" },
      ],
      opts,
    );
    expect(res.map((r) => r.id)).toEqual(["c", "b", "a2"]);
    expect(res[2].language).toBe("it");
    expect(invokeMock.mock.calls[1][1].paragraphs).toHaveLength(1);
  });

  it("cache key includes previousLanguage", async () => {
    invokeMock.mockResolvedValue(okResponse);
    await c.checkParagraphs([{ id: "a", text: "Ok", previousLanguage: "it" }], opts);
    await c.checkParagraphs([{ id: "a", text: "Ok", previousLanguage: "en" }], opts);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("suggest caps at five", async () => {
    invokeMock.mockResolvedValue(["1", "2", "3", "4", "5", "6", "7"]);
    expect(await c.suggest("tset", "en")).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("unsupported disables further calls", async () => {
    invokeMock.mockResolvedValue({ supported: false, paragraphs: [] });
    await c.checkParagraphs([{ id: "a", text: "hello" }], opts);
    expect(c.isSpellcheckSupported()).toBe(false);
    await c.checkParagraphs([{ id: "a", text: "other" }], opts);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("is unsupported outside Tauri", async () => {
    delete win.__TAURI_INTERNALS__;
    expect(c.isSpellcheckSupported()).toBe(false);
    await c.checkParagraphs([{ id: "a", text: "hello" }], opts);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("clearSpellCache forces recheck", async () => {
    invokeMock.mockResolvedValue(okResponse);
    await c.checkParagraphs([{ id: "a", text: "ciao" }], opts);
    c.clearSpellCache();
    await c.checkParagraphs([{ id: "a", text: "ciao" }], opts);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("learnWord and ignoreWord invoke and clear the cache", async () => {
    invokeMock.mockResolvedValue(okResponse);
    await c.checkParagraphs([{ id: "a", text: "ciao" }], opts);
    await c.learnWord("ciao");
    expect(invokeMock).toHaveBeenCalledWith("spell_learn", { word: "ciao" });
    await c.checkParagraphs([{ id: "a", text: "ciao" }], opts);
    await c.ignoreWord("ciao", 1);
    expect(invokeMock).toHaveBeenCalledWith("spell_ignore", { word: "ciao", docTag: 1 });
    await c.checkParagraphs([{ id: "a", text: "ciao" }], opts);
    expect(invokeMock.mock.calls.filter((x) => x[0] === "spell_check_paragraphs")).toHaveLength(3);
  });
});
