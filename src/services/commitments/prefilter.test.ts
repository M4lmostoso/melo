import { describe, it, expect } from "vitest";
import { passesPrefilter, COMMITMENT_HINT_RE } from "./prefilter";

const me = new Set(["me@work.it", "alias@work.it"]);
const base = {
  fromAddress: "rossi@client.it",
  toAddresses: "Me <me@work.it>",
  isFromUser: false,
  userAddresses: me,
  hasListUnsubscribe: false,
  category: null as string | null,
  inSpamOrTrash: false,
};

describe("passesPrefilter", () => {
  it.each([
    ["Puoi mandarmi il preventivo entro giovedì?", false],
    ["Ti mando i disegni lunedì", false],
    ["Ti faccio sapere domani", true],
    ["Mandami l'offerta firmata entro il 15", true],
  ])("lets the spec example through: %s", (newText, isFromUser) => {
    expect(passesPrefilter({ ...base, newText, isFromUser, fromAddress: isFromUser ? "me@work.it" : base.fromAddress, toAddresses: isFromUser ? "rossi@client.it" : base.toAddresses })).toBe(true);
  });

  it("rejects text with no time or commitment hint", () => {
    expect(passesPrefilter({ ...base, newText: "Grazie, ricevuto" })).toBe(false);
  });

  it("rejects mailing-list mail", () => {
    expect(passesPrefilter({ ...base, newText: "Offerta valida entro domani", hasListUnsubscribe: true })).toBe(false);
  });

  it("rejects received mail where the user is not a direct recipient", () => {
    expect(passesPrefilter({ ...base, newText: "Ti mando tutto domani", toAddresses: "boss@client.it" })).toBe(false);
  });

  it("matches the user's address case-insensitively and through aliases", () => {
    expect(passesPrefilter({ ...base, newText: "Ti mando tutto domani", toAddresses: "ALIAS@Work.it" })).toBe(true);
  });

  it("does not require To for the user's own mail", () => {
    expect(passesPrefilter({ ...base, newText: "Vi mando il report domani", isFromUser: true, toAddresses: "team@client.it" })).toBe(true);
  });

  it("rejects bulk categories, spam and trash", () => {
    expect(passesPrefilter({ ...base, newText: "entro domani", category: "Promotions" })).toBe(false);
    expect(passesPrefilter({ ...base, newText: "entro domani", category: "Updates" })).toBe(false);
    expect(passesPrefilter({ ...base, newText: "entro domani", inSpamOrTrash: true })).toBe(false);
  });

  it("rejects empty text", () => {
    expect(passesPrefilter({ ...base, newText: "" })).toBe(false);
  });
});

describe("COMMITMENT_HINT_RE", () => {
  it.each([
    "entro", "dopodomani", "oggi", "lunedi", "venerdì", "la settimana prossima", "prossima settimana", "a fine mese",
    "il 15/01", "ti invio", "vi faccio sapere", "attendo", "mi giri", "potresti", "riesci a",
    "by friday", "tomorrow", "next week", "I'll get back to you", "could you", "please send",
  ])("matches %s", (s) => {
    expect(COMMITMENT_HINT_RE.test(s)).toBe(true);
  });

  it("does not match plain thanks", () => {
    expect(COMMITMENT_HINT_RE.test("Grazie mille, buona giornata")).toBe(false);
  });
});

describe("formal and plural Italian", () => {
  it.each([
    "Le invio il preventivo appena possibile",
    "Potete inviarci la fattura?",
    "Le farò sapere quanto prima",
    "Mi manderà la documentazione?",
    "Vi chiedo di confermare",
    "La prego di inoltrarmi il file",
    "Le farò avere i disegni",
  ])("matches %s", (s) => {
    expect(COMMITMENT_HINT_RE.test(s)).toBe(true);
  });
});
