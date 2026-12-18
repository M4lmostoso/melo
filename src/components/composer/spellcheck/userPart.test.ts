import { describe, it, expect, afterEach } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { findUserPartEnd, userPartBoundary } from "./userPart";
import { buildForwardQuote, buildReplyQuote, QUOTE_STYLE } from "@/utils/quoteBuilder";
import { wrapSignature } from "@/utils/signatureImages";
import enUS from "../../../../public/locale/en-US.json";
import itIT from "../../../../public/locale/it-IT.json";

const USER = "<p>Ciao tesot</p>";
const MSG = {
  from_name: "Mario",
  from_address: "mario@example.com",
  date: 0,
  subject: "Oggetto",
  to_addresses: "me@example.com",
  body_html: "<p>originale</p>",
  body_text: null,
};

describe("findUserPartEnd", () => {
  it("finds Melo's signature", () => {
    const html = `${USER}${wrapSignature("<p>Mario Rossi</p>")}`;
    expect(findUserPartEnd(html)).toBe(USER.length);
  });

  it("finds Melo's reply quote", () => {
    const html = `${USER}${buildReplyQuote(MSG)}`;
    expect(findUserPartEnd(html)).toBe(html.indexOf("<div"));
    expect(findUserPartEnd(`${USER}<div style="${QUOTE_STYLE};">x</div>`)).toBe(USER.length);
  });

  it("ignores a div with another style", () => {
    expect(findUserPartEnd(`${USER}<div style="color:red">x</div>`)).toBeNull();
  });

  it("finds the forwarded header in either locale", () => {
    const html = `${USER}${buildForwardQuote(MSG)}`;
    expect(findUserPartEnd(html)).toBe(USER.length + "<br><br>".length);
    for (const header of [enUS.composer.quote.forwardedHeader, itIT.composer.quote.forwardedHeader]) {
      expect(findUserPartEnd(`${USER}<br>${header}<br>x`)).toBe(USER.length + 4);
    }
  });

  it("finds Gmail and Outlook quote markers", () => {
    expect(findUserPartEnd(`${USER}<div class="gmail_quote">x</div>`)).toBe(USER.length);
    expect(findUserPartEnd(`${USER}<div id="divRplyFwdMsg">x</div>`)).toBe(USER.length);
    expect(findUserPartEnd(`${USER}<div id="appendonsend"></div>`)).toBe(USER.length);
  });

  it("returns the earliest marker", () => {
    const html = `${USER}${wrapSignature("<p>Mario</p>")}${buildReplyQuote(MSG)}`;
    expect(findUserPartEnd(html)).toBe(USER.length);
  });

  it("returns null without markers", () => {
    expect(findUserPartEnd(USER)).toBeNull();
    expect(findUserPartEnd("")).toBeNull();
  });
});

describe("userPartBoundary", () => {
  let editor: Editor | null = null;
  afterEach(() => {
    editor?.destroy();
    editor = null;
  });

  function docFor(html: string) {
    editor = new Editor({ element: document.createElement("div"), extensions: [StarterKit], content: html });
    return editor;
  }

  it("ends right after the user's paragraphs", () => {
    const html = `${USER}<p>secondo</p>${wrapSignature("<p>Mario</p>")}`;
    const ed = docFor(html);
    const end = userPartBoundary(html, ed.schema)!;
    expect(ed.state.doc.textBetween(0, end)).toBe("Ciao tesotsecondo");
    expect(ed.state.doc.textBetween(end, ed.state.doc.content.size)).toBe("Mario");
  });

  it("ends mid-paragraph when the forward header continues it", () => {
    const html = `Ciao tesot${buildForwardQuote(MSG)}`;
    const ed = docFor(html);
    const end = userPartBoundary(html, ed.schema)!;
    expect(ed.state.doc.textBetween(0, end)).toBe("Ciao tesot");
    expect(ed.state.doc.textBetween(end, end + 3)).toBe("---");
  });

  it("is 0 when the body starts with the signature, null without markers", () => {
    const html = wrapSignature("<p>Mario</p>");
    const ed = docFor(html);
    expect(userPartBoundary(html, ed.schema)).toBe(0);
    expect(userPartBoundary(USER, ed.schema)).toBeNull();
  });
});
