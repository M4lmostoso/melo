import { describe, it, expect, afterEach } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Image } from "@tiptap/extension-image";
import type { Node as PMNode } from "@tiptap/pm/model";
import { extractParagraphs, misspellingsToRanges } from "./paragraphs";

let editor: Editor | null = null;

/** StarterKit in TipTap 3 bundles Link, so `<a href>` becomes a link mark. */
function docOf(html: string): PMNode {
  editor = new Editor({
    element: document.createElement("div"),
    // Inline images, as in the Composer: a non-text inline atom inside a paragraph.
    extensions: [StarterKit, Image.configure({ inline: true, allowBase64: true })],
    content: html,
  });
  return editor.state.doc;
}

/** UTF-16 misspelling covering the first occurrence of `word` in `text`. */
function msFor(text: string, word: string) {
  const start = text.indexOf(word);
  if (start < 0) throw new Error(`"${word}" not in "${text}"`);
  return { start, length: word.length };
}

afterEach(() => {
  editor?.destroy();
  editor = null;
});

describe("extractParagraphs + misspellingsToRanges", () => {
  it("maps offsets past emoji", () => {
    const doc = docOf("<p>ok 👍 tesot</p>");
    const [p] = extractParagraphs(doc);
    expect(p.text).toBe("ok 👍 tesot");
    const ranges = misspellingsToRanges(p, [{ start: 6, length: 5 }], null);
    expect(ranges).toHaveLength(1);
    expect(doc.textBetween(ranges[0].from, ranges[0].to)).toBe("tesot");
    expect(ranges[0].word).toBe("tesot");
  });

  it("maps offsets past hardBreak", () => {
    const doc = docOf("<p>ciao<br>tesot</p>");
    const [p] = extractParagraphs(doc);
    expect(p.text).toBe("ciao\ntesot");
    const ranges = misspellingsToRanges(p, [msFor(p.text, "tesot")], null);
    expect(ranges).toHaveLength(1);
    expect(doc.textBetween(ranges[0].from, ranges[0].to)).toBe("tesot");
  });

  it("maps offsets in a later paragraph", () => {
    const doc = docOf("<p>primo</p><p>secondo tesot</p>");
    const ps = extractParagraphs(doc);
    expect(ps.map((p) => p.text)).toEqual(["primo", "secondo tesot"]);
    const ranges = misspellingsToRanges(ps[1], [msFor(ps[1].text, "tesot")], null);
    expect(doc.textBetween(ranges[0].from, ranges[0].to)).toBe("tesot");
  });

  it("gives every paragraph a unique id, even with identical text", () => {
    const doc = docOf("<p>ciao</p><p>ciao</p>");
    const ps = extractParagraphs(doc);
    expect(ps).toHaveLength(2);
    expect(ps[0].id).not.toBe(ps[1].id);
  });

  it("skips blockquote paragraphs", () => {
    const doc = docOf("<p>mio tesot</p><blockquote><p>citato tesot</p></blockquote>");
    const ps = extractParagraphs(doc);
    expect(ps.map((p) => p.text)).toEqual(["mio tesot"]);
  });

  it("skips code blocks", () => {
    const doc = docOf("<p>mio</p><pre><code>cnost x = 1</code></pre>");
    expect(extractParagraphs(doc).map((p) => p.text)).toEqual(["mio"]);
  });

  it("skips nodes whose class attribute matches an excluded selector", () => {
    const doc = docOf("<p>mio</p>");
    const schema = doc.type.schema;
    // Simulate a schema that preserves `class` (ours does not): fake the attr.
    const para = schema.nodes.paragraph.create(null, schema.text("firma tesot"));
    Object.defineProperty(para, "attrs", { value: { class: "x melo-signature" } });
    const custom = schema.nodes.doc.create(null, [
      schema.nodes.paragraph.create(null, schema.text("mio")),
      para,
    ]);
    expect(extractParagraphs(custom).map((p) => p.text)).toEqual(["mio"]);
  });

  it("drops misspelling inside link", () => {
    const doc = docOf('<p>vedi <a href="https://x.it">tesot</a> ora</p>');
    const [p] = extractParagraphs(doc);
    expect(misspellingsToRanges(p, [msFor(p.text, "tesot")], null)).toEqual([]);
  });

  it("drops misspelling inside inline code", () => {
    const doc = docOf("<p>usa <code>tesot</code> qui</p>");
    const [p] = extractParagraphs(doc);
    expect(misspellingsToRanges(p, [msFor(p.text, "tesot")], null)).toEqual([]);
  });

  it("drops url and email tokens", () => {
    const doc = docOf("<p>vedi www.exmaple.com o mario@exmaple.it</p>");
    const [p] = extractParagraphs(doc);
    const ms = [
      msFor(p.text, "exmaple.com").start,
      p.text.lastIndexOf("exmaple"),
    ].map((start) => ({ start, length: "exmaple".length }));
    expect(misspellingsToRanges(p, ms, null)).toEqual([]);
  });

  it("a hardBreak ends an email token: the word before it is still checked", () => {
    const doc = docOf("<p>Grazei<br>mario@x.it</p>");
    const [p] = extractParagraphs(doc);
    const ranges = misspellingsToRanges(p, [msFor(p.text, "Grazei")], null);
    expect(ranges.map((r) => r.word)).toEqual(["Grazei"]);
  });

  it("a hardBreak ends a url token: the word after it is still checked", () => {
    const doc = docOf("<p>www.x.it<br>Grazei</p>");
    const [p] = extractParagraphs(doc);
    const ranges = misspellingsToRanges(p, [msFor(p.text, "Grazei")], null);
    expect(ranges.map((r) => r.word)).toEqual(["Grazei"]);
  });

  it("drops https url tokens but keeps the words around them", () => {
    const doc = docOf("<p>tesot https://exmaple.com/pagina</p>");
    const [p] = extractParagraphs(doc);
    const ranges = misspellingsToRanges(
      p,
      [msFor(p.text, "tesot"), msFor(p.text, "exmaple")],
      null,
    );
    expect(ranges.map((r) => r.word)).toEqual(["tesot"]);
  });

  it("drops word under cursor", () => {
    const doc = docOf("<p>scrivo tesot ora</p>");
    const [p] = extractParagraphs(doc);
    const ms = [msFor(p.text, "tesot")];
    const wordFrom = p.offsetToPos(ms[0].start);
    const wordTo = p.offsetToPos(ms[0].start + ms[0].length);

    expect(misspellingsToRanges(p, ms, wordFrom + 2)).toEqual([]);
    // Caret right after the last letter: the user may still be typing.
    expect(misspellingsToRanges(p, ms, wordTo)).toEqual([]);
    expect(misspellingsToRanges(p, ms, wordFrom)).toEqual([]);
    // Caret elsewhere → decorated.
    expect(misspellingsToRanges(p, ms, p.from)).toHaveLength(1);
    expect(misspellingsToRanges(p, ms, wordTo + 2)).toHaveLength(1);
  });

  it("onlyRanges limits to user text", () => {
    // QuoteEditor: the user typed "mio tesot" in front of the original "ogni erorre".
    const doc = docOf("<p>mio tesot</p><p>ogni erorre</p>");
    const all = extractParagraphs(doc);
    const userFrom = all[0].from;
    const userTo = all[0].from + all[0].text.length;

    const ps = extractParagraphs(doc, { onlyRanges: [[userFrom, userTo]] });
    expect(ps.map((p) => p.text)).toEqual(["mio tesot"]);
    const ranges = misspellingsToRanges(ps[0], [msFor(ps[0].text, "tesot")], null);
    expect(ranges.map((r) => r.word)).toEqual(["tesot"]);
  });

  it("onlyRanges drops misspellings in the original part of a mixed paragraph", () => {
    const doc = docOf("<p>erorre originale e tesot</p>");
    const [whole] = extractParagraphs(doc);
    // The user typed only "e tesot" at the end.
    const userStart = whole.offsetToPos(whole.text.indexOf("e tesot"));
    const userEnd = whole.offsetToPos(whole.text.length);

    const [p] = extractParagraphs(doc, { onlyRanges: [[userStart, userEnd]] });
    const ranges = misspellingsToRanges(
      p,
      [msFor(p.text, "erorre"), msFor(p.text, "tesot")],
      null,
    );
    expect(ranges.map((r) => r.word)).toEqual(["tesot"]);
  });

  it("onlyRanges keeps a misspelling whose word only partly overlaps user text", () => {
    // The user appended "ot" to the original "tes" → the whole word is checked.
    const doc = docOf("<p>tesot</p>");
    const [whole] = extractParagraphs(doc);
    const userStart = whole.offsetToPos(3);
    const userEnd = whole.offsetToPos(5);
    const [p] = extractParagraphs(doc, { onlyRanges: [[userStart, userEnd]] });
    // Native checker reported only a fragment; extension to the whole word still intersects.
    const ranges = misspellingsToRanges(p, [{ start: 0, length: 2 }], null);
    expect(ranges).toHaveLength(1);
  });

  it("maps offsets past NFD-decomposed accents", () => {
    // "perché" typed with a combining acute accent: 7 UTF-16 units, not 6.
    const text = "perch\u0065\u0301 tesot";
    const doc = docOf(`<p>${text}</p>`);
    const [p] = extractParagraphs(doc);
    expect(p.text).toBe(text);
    const ranges = misspellingsToRanges(p, [msFor(p.text, "tesot")], null);
    expect(ranges).toHaveLength(1);
    expect(doc.textBetween(ranges[0].from, ranges[0].to)).toBe("tesot");
    // The accented word itself maps onto all 7 units.
    const [accented] = misspellingsToRanges(p, [{ start: 0, length: 7 }], null);
    expect(doc.textBetween(accented.from, accented.to)).toBe("perch\u0065\u0301");
  });

  it("maps offsets past an inline image", () => {
    const img = '<img src="data:image/png;base64,AAAA">';
    const doc = docOf(`<p>ciao ${img} tesot</p>`);
    const [p] = extractParagraphs(doc);
    expect(p.text).toBe("ciao \uFFFC tesot");
    const ranges = misspellingsToRanges(p, [msFor(p.text, "tesot")], null);
    expect(ranges).toHaveLength(1);
    expect(doc.textBetween(ranges[0].from, ranges[0].to)).toBe("tesot");
    expect(ranges[0].word).toBe("tesot");
  });

  it("an inline image right before a word does not glue it to a url", () => {
    const img = '<img src="data:image/png;base64,AAAA">';
    const doc = docOf(`<p>www.x.it${img}tesot</p>`);
    const [p] = extractParagraphs(doc);
    const ranges = misspellingsToRanges(p, [msFor(p.text, "tesot")], null);
    expect(ranges.map((r) => r.word)).toEqual(["tesot"]);
  });

  it("trailing punctuation is not part of a url token", () => {
    for (const punct of [".", ",", ";", ":", "!", "?", ")", "]", "}", "'", '"', "»"]) {
      const text = `vedi https://x.it/a${punct} ciao`;
      const doc = docOf(`<p>${text.replace(/"/g, "&quot;")}</p>`);
      const [p] = extractParagraphs(doc);
      expect(p.text).toBe(text);
      const url = "https://x.it/a";
      const start = text.indexOf(url);
      expect(p.excluded).toContainEqual([start, start + url.length]);
      expect(p.excluded).not.toContainEqual([start, start + url.length + 1]);
    }
    // Punctuation inside the URL stays part of it.
    const doc = docOf("<p>www.x.it/a.b?c=1 ok</p>");
    const [p] = extractParagraphs(doc);
    expect(p.excluded).toContainEqual([0, "www.x.it/a.b?c=1".length]);
  });

  it("onlyRanges widens a word across letters outside the BMP (surrogate pairs)", () => {
    // U+10437 DESERET SMALL LETTER YEE: a letter, two UTF-16 units.
    const yee = "\u{10437}";
    const doc = docOf(`<p>${yee}${yee}ab</p>`);
    const [whole] = extractParagraphs(doc);
    expect(whole.text).toBe(`${yee}${yee}ab`);
    // The user typed only the first letter; the checker flags "ab" only.
    const userStart = whole.offsetToPos(0);
    const userEnd = whole.offsetToPos(2);
    const [p] = extractParagraphs(doc, { onlyRanges: [[userStart, userEnd]] });
    const ranges = misspellingsToRanges(p, [{ start: 4, length: 2 }], null);
    expect(ranges).toHaveLength(1);
  });
});
