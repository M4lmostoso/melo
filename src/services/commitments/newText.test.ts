import { describe, it, expect } from "vitest";
import { extractNewText } from "./newText";

const html = (body_html: string) => ({ body_html, body_text: null });
const text = (body_text: string) => ({ body_html: null, body_text });

describe("extractNewText", () => {
  it("drops a Gmail quote", () => {
    const out = extractNewText(html(
      `<div dir="ltr">Va bene, te lo mando entro venerdì.</div><br>` +
      `<div class="gmail_quote"><div dir="ltr" class="gmail_attr">Il giorno lun 14 dic 2026, Rossi &lt;r@x.it&gt; ha scritto:<br></div>` +
      `<blockquote class="gmail_quote">Ti mando il listino entro martedì</blockquote></div>`,
    ));
    expect(out).toContain("entro venerdì");
    expect(out).not.toContain("listino");
    expect(out).not.toContain("ha scritto");
  });

  it("drops an Outlook/DavMail header block and the old thread below it", () => {
    const out = extractNewText(html(
      `<div class="WordSection1"><p class="MsoNormal">Ciao, ti giro i disegni domani.</p>` +
      `<div style="border:none;border-top:solid #E1E1E1 1.0pt;padding:3.0pt 0cm 0cm 0cm">` +
      `<p class="MsoNormal"><b>Da:</b> Rossi Mario &lt;r@x.it&gt;<br><b>Inviato:</b> lunedì 14 dicembre 2026 10:00<br>` +
      `<b>A:</b> Me &lt;me@x.it&gt;<br><b>Oggetto:</b> Disegni</p></div>` +
      `<p class="MsoNormal">Mi mandi i disegni entro giovedì?</p></div>`,
    ));
    expect(out).toContain("ti giro i disegni domani");
    expect(out).not.toContain("entro giovedì");
    expect(out).not.toContain("Inviato");
  });

  it("drops plain-text > quotes and their attribution", () => {
    const out = extractNewText(text(
      "Ok, aspetto il documento per il 15.\n\nIl giorno 14/12/2026 Rossi <r@x.it> ha scritto:\n> Ti mando tutto entro domani\n> grazie",
    ));
    expect(out).toContain("aspetto il documento per il 15");
    expect(out).not.toContain("entro domani");
  });

  it("keeps only the text above a forwarded message", () => {
    const out = extractNewText(text(
      "Puoi occupartene tu entro lunedì?\n\n---------- Messaggio inoltrato ---------\nDa: Rossi <r@x.it>\nData: 14 dic 2026\nOggetto: Offerta\nA: me@x.it\n\nVi invio l'offerta entro fine mese",
    ));
    expect(out).toContain("entro lunedì");
    expect(out).not.toContain("fine mese");
  });

  it("drops a signature after the -- separator", () => {
    const out = extractNewText(text("Te lo mando domani.\n-- \nMario Rossi\nTel. 02 1234 entro le 18"));
    expect(out).toBe("Te lo mando domani.");
  });

  it("drops declared signature containers", () => {
    const out = extractNewText(html(`<p>Ti faccio sapere domani</p><div class="gmail_signature">Ufficio aperto entro le 9</div>`));
    expect(out).toBe("Ti faccio sapere domani");
  });

  it("returns null with no body and empty when only a quote is left", () => {
    expect(extractNewText({ body_html: null, body_text: null })).toBeNull();
    expect(extractNewText(text("> solo citazione\n> entro domani"))).toBe("");
  });

  it("collapses whitespace and truncates", () => {
    expect(extractNewText(text("a   b\n\n\nc"))).toBe("a b\nc");
    expect(extractNewText(text("x".repeat(5000)), 100)).toHaveLength(100);
  });
});

describe("plain-text Outlook quotes", () => {
  it("cuts at a Da:/Inviato: header block without > lines", () => {
    const out = extractNewText({ body_html: null, body_text:
      "Ok, te lo mando domani.\n\nDa: Rossi Mario <r@x.it>\nInviato: lunedì 14 dicembre 2026 10:00\nA: Me <me@x.it>\nOggetto: Preventivo\n\nPuoi mandarmi il preventivo entro giovedì?" });
    expect(out).toBe("Ok, te lo mando domani.");
  });

  it("cuts at an English From:/Sent: block and at an unquoted attribution line", () => {
    expect(extractNewText({ body_html: null, body_text:
      "Sure, by Friday.\nFrom: Bob <b@x.com>\nSent: Monday\nTo: me\nSubject: x\n\nCould you send it?" })).toBe("Sure, by Friday.");
    expect(extractNewText({ body_html: null, body_text:
      "Va bene.\nIl giorno lun 14 dic 2026 alle 10:00 Rossi <r@x.it> ha scritto:\nTi mando tutto entro domani" })).toBe("Va bene.");
  });

  it("does not cut a sentence that merely starts with Da:", () => {
    expect(extractNewText({ body_html: null, body_text: "Da: domani sono in ferie\nTi mando tutto lunedì" }))
      .toBe("Da: domani sono in ferie\nTi mando tutto lunedì");
  });
});
