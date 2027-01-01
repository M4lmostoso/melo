import { describe, it, expect } from "vitest";
import { buildSenderFacts, checkSender, nameKey, organisationDomain } from "./senderWarnings";

const names: Record<string, string> = {
  "anna.verdi@acmeforniture.it": "Anna Verdi",
  "luca.neri@gmail.com": "Neri, Luca",
};
const facts = buildSenderFacts({
  ownAddresses: ["me@studio.example"],
  ownNames: ["Mario Rossi", null],
  known: Object.keys(names),
  nameOf: (a) => names[a],
});
const kinds = (name: string | null, address: string) => checkSender(name, address, facts).map((w) => w.kind);

describe("checkSender", () => {
  it("never questions an address the user writes to, nor their own", () => {
    expect(kinds("Mario Rossi", "Anna.Verdi@acmeforniture.it")).toEqual([]);
    expect(kinds("Mario Rossi", "me@studio.example")).toEqual([]);
  });

  it("reports a correspondent's name on an address never written to", () => {
    expect(checkSender("VERDI Anna", "anna@evil.example", facts)).toEqual([
      { kind: "known-name", name: "VERDI Anna", usual: "anna.verdi@acmeforniture.it" },
    ]);
  });

  it("accepts a second address at the same firm, but not at a public provider", () => {
    expect(kinds("Anna Verdi", "a.verdi@mail.acmeforniture.it")).toEqual([]);
    expect(kinds("Luca Neri", "luca.neri99@gmail.com")).toEqual(["known-name"]);
  });

  it("accepts services that write in a member's name", () => {
    expect(kinds("Anna Verdi", "messages-noreply@linkedin.com")).toEqual([]);
  });

  it("reports the user's own name on somebody else's address", () => {
    expect(kinds("Rossi Mario", "x@evil.example")).toEqual(["own-name"]);
  });

  it("reports an address of another organisation in the name", () => {
    expect(checkSender("info@bank.it", "x@evil.example", facts)).toEqual([{ kind: "address-in-name", shown: "info@bank.it" }]);
    expect(kinds("info@bank.it", "news@mail.bank.it")).toEqual([]);
    expect(kinds("Per conto di: a@b.it", "posta-certificata@pec.gestore.it")).toEqual([]);
  });

  it.each(["acmeforniture", "acrneforniture"])("knows the imitation of a domain from the domain (%s)", (label) => {
    const expected = label === "acmeforniture" ? [] : ["lookalike-domain"];
    expect(kinds("Ufficio", `x@${label}.it`)).toEqual(expected);
  });

  it("reports one letter's difference, not a different number or suffix", () => {
    expect(kinds(null, "x@acmefornitura.it")).toEqual(["lookalike-domain"]);
    expect(kinds(null, "x@acmefornitrue.it")).toEqual(["lookalike-domain"]);
    expect(kinds(null, "x@acmeforniture.com")).toEqual([]);
    expect(kinds(null, "x@acmeforniture2.it")).toEqual([]);
  });

  it("says nothing without an address", () => {
    expect(checkSender("Mario Rossi", null, facts)).toEqual([]);
  });
});

describe("name and domain keys", () => {
  it("ignores order, case, accents and company", () => {
    expect(nameKey("ROSSI, Nicolò (ACME)")).toBe(nameKey("Nicolo Rossi"));
    expect(nameKey("Support")).toBe("");
  });

  it("keeps the registered domain", () => {
    expect(organisationDomain("a@mail.x.co.uk")).toBe("x.co.uk");
    expect(organisationDomain("a@mail.x.it")).toBe("x.it");
  });
});
