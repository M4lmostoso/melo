import { describe, it, expect, vi, beforeEach } from "vitest";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

type Client = typeof import("./spellcheckClient");
let c: Client;
const win = window as unknown as Record<string, unknown>;

beforeEach(async () => {
  vi.restoreAllMocks();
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

  it("a result started before clearSpellCache is returned but not cached", async () => {
    let release: (v: unknown) => void = () => {};
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    const pending = c.checkParagraphs([{ id: "a", text: "ciao" }], opts);
    await Promise.resolve();
    c.clearSpellCache(); // e.g. Ignore / Add to dictionary while the check runs
    release(okResponse);
    expect(await pending).toEqual([{ id: "a", language: "it", misspellings: [{ start: 3, length: 4 }] }]);
    invokeMock.mockResolvedValue(okResponse);
    await c.checkParagraphs([{ id: "a", text: "ciao" }], opts);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("a paragraph with its own language is cached whatever the previous language", async () => {
    invokeMock.mockResolvedValue({
      supported: true,
      paragraphs: [{ id: "a", language: "fr", languageFromFallback: false, misspellings: [] }],
    });
    await c.checkParagraphs([{ id: "a", text: "Bonjour à tous", previousLanguage: "it" }], opts);
    const res = await c.checkParagraphs([{ id: "b", text: "Bonjour à tous", previousLanguage: "en" }], opts);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(res).toEqual([{ id: "b", language: "fr", misspellings: [] }]);
  });

  it("a fallback-language paragraph is cached per previous language", async () => {
    invokeMock.mockResolvedValue({
      supported: true,
      paragraphs: [{ id: "a", language: "it", languageFromFallback: true, misspellings: [] }],
    });
    await c.checkParagraphs([{ id: "a", text: "Ok", previousLanguage: "it" }], opts);
    await c.checkParagraphs([{ id: "a", text: "Ok", previousLanguage: "it" }], opts);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    await c.checkParagraphs([{ id: "a", text: "Ok", previousLanguage: "en" }], opts);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("the hint language is part of the cache key", async () => {
    invokeMock.mockResolvedValue({
      supported: true,
      paragraphs: [{ id: "a", language: "it", languageFromFallback: false, misspellings: [] }],
    });
    await c.checkParagraphs([{ id: "a", text: "ciao a tutti" }], { hintLanguage: "it", docTag: 1 });
    await c.checkParagraphs([{ id: "a", text: "ciao a tutti" }], { hintLanguage: "en", docTag: 1 });
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  describe("spellcheckPlatformSupported", () => {
    const setUserAgent = (ua: string, platform: string) => {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua);
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    };

    it("is true inside Tauri on macOS", () => {
      setUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", "MacIntel");
      expect(c.spellcheckPlatformSupported()).toBe(true);
      expect(c.nativeSpellcheckAttr()).toBe("false");
    });

    it("is false on Windows / Linux", () => {
      setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/120", "Win32");
      expect(c.spellcheckPlatformSupported()).toBe(false);
      expect(c.nativeSpellcheckAttr()).toBe("true");
    });

    it("is false outside Tauri, even on a Mac", () => {
      setUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "MacIntel");
      delete win.__TAURI_INTERNALS__;
      expect(c.spellcheckPlatformSupported()).toBe(false);
      expect(c.nativeSpellcheckAttr()).toBe("true");
    });
  });

  it("a new Rust setup version drops the cached results", async () => {
    const answer = (setupVersion: number) => ({
      supported: true,
      setupVersion,
      paragraphs: [{ id: "a", language: "it", languageFromFallback: false, misspellings: [] }],
    });
    invokeMock.mockResolvedValueOnce(answer(1));
    await c.checkParagraphs([{ id: "a", text: "ciao a tutti" }], opts);
    await c.checkParagraphs([{ id: "a", text: "ciao a tutti" }], opts);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    // Another paragraph's check reports a reloaded setup (a dictionary was added).
    invokeMock.mockResolvedValueOnce({ ...answer(2), paragraphs: [{ ...answer(2).paragraphs[0], id: "b" }] });
    await c.checkParagraphs([{ id: "b", text: "altro testo" }], opts);
    invokeMock.mockResolvedValueOnce(answer(2));
    await c.checkParagraphs([{ id: "a", text: "ciao a tutti" }], opts);
    expect(invokeMock).toHaveBeenCalledTimes(3); // re-checked
    // The answer that brought the new version was cached.
    await c.checkParagraphs([{ id: "b", text: "altro testo" }], opts);
    expect(invokeMock).toHaveBeenCalledTimes(3);
  });

  it("an older setup version arriving late is neither cached nor lowers the version", async () => {
    const answer = (setupVersion: number, id = "a") => ({
      supported: true,
      setupVersion,
      paragraphs: [{ id, language: "it", languageFromFallback: false, misspellings: [] }],
    });
    // A check starts under setup 1…
    let releaseOld: (v: unknown) => void = () => {};
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => (releaseOld = resolve)));
    const slow = c.checkParagraphs([{ id: "a", text: "vecchio testo" }], opts);
    // …meanwhile another one already saw setup 2.
    invokeMock.mockResolvedValueOnce(answer(2, "b"));
    await c.checkParagraphs([{ id: "b", text: "nuovo testo" }], opts);
    releaseOld(answer(1));
    expect(await slow).toEqual([{ id: "a", language: "it", misspellings: [] }]);
    // Not cached: asked again.
    invokeMock.mockResolvedValueOnce(answer(2));
    await c.checkParagraphs([{ id: "a", text: "vecchio testo" }], opts);
    expect(invokeMock).toHaveBeenCalledTimes(3);
    // Version not lowered to 1: a later version-2 answer does not clear the cache.
    invokeMock.mockResolvedValueOnce(answer(2, "c"));
    await c.checkParagraphs([{ id: "c", text: "altro" }], opts);
    await c.checkParagraphs([{ id: "b", text: "nuovo testo" }], opts);
    expect(invokeMock).toHaveBeenCalledTimes(4);
  });
});
