import { describe, it, expect } from "vitest";
import { extractSignatureBlock, extractPhones, hashSignatureBlock } from "./signatureParse";

describe("extractPhones", () => {
  it("finds mobile and work phones", () => {
    const r = extractPhones("Mario Rossi\nCell. +39 333 123 4567\nTel 02 1234567");
    expect(r).toEqual([
      { value: "+39 333 123 4567", type: "mobile", source: "signature" },
      { value: "02 1234567", type: "work", source: "signature" },
    ]);
  });
  it("drops fax", () => {
    expect(extractPhones("Fax: 02 7654321")).toEqual([]);
  });
  it("ignores order numbers, VAT, dates, IBAN", () => {
    expect(extractPhones("Ordine 2024-00123\nP.IVA 01234567890\n12/03/2025")).toEqual([]);
    expect(extractPhones("IBAN IT60X0542811101000000123456\nCAP 20100 Milano")).toEqual([]);
  });
  it("accepts a +/00 prefix without label", () => {
    expect(extractPhones("+39 02 1234567")[0].type).toBeNull();
    expect(extractPhones("0039 333 1234567")).toHaveLength(1);
  });
  it("dedups by digits", () => {
    expect(extractPhones("Tel 02 1234567\nT. 02-1234567")).toHaveLength(1);
  });
  it("handles several labels on one line", () => {
    const r = extractPhones("T. 02 1234567 | M. 333 1234567");
    expect(r.map((p) => p.type)).toEqual(["work", "mobile"]);
  });
  it("does not leak a label onto later unlabeled numbers", () => {
    for (const line of [
      "Tel 02 1234567 | REA MI-1234567",
      "Tel. 02 1234567 - Reg. Imprese 12345678",
      "Tel 02 1234567 - ID cliente 8890123",
    ]) {
      const r = extractPhones(line);
      expect(r.map((p) => p.value)).toEqual(["02 1234567"]);
    }
  });
  it("keeps two labeled prefixed phones on one line", () => {
    const r = extractPhones("Tel. +39 02 1234567 - Cell. +39 333 1234567");
    expect(r.map((p) => p.type)).toEqual(["work", "mobile"]);
  });
  it("enforces 6-15 digits", () => {
    expect(extractPhones("Tel 123")).toEqual([]);
  });
});

describe("extractSignatureBlock", () => {
  it("stops before Italian reply header and ignores > lines", () => {
    const body = "Grazie\nMario\nTel 02 1234567\n\nIl giorno lun 3 mar 2025 Mario ha scritto:\n> vecchio\nCell 333 1112222";
    const b = extractSignatureBlock(body);
    expect(b).toContain("Tel 02 1234567");
    expect(b).not.toContain("ha scritto");
    expect(b).not.toContain("333 1112222");
  });
  it("stops at English headers and Outlook headers", () => {
    expect(extractSignatureBlock("Hi\nOn Mon, Mar 3, Bob wrote:\nold")).toBe("Hi");
    expect(extractSignatureBlock("Hi\n-----Original Message-----\nold")).toBe("Hi");
    expect(extractSignatureBlock("Hi\nDa: Bob\nInviato: lunedì\nold")).toBe("Hi");
  });
  it("drops > lines and keeps last 15 non-empty", () => {
    const lines = Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n");
    const b = extractSignatureBlock("> quoted\n" + lines);
    expect(b.split("\n")).toHaveLength(15);
    expect(b.endsWith("l19")).toBe(true);
    expect(b).not.toContain("quoted");
  });
});

describe("hashSignatureBlock", () => {
  it("normalises whitespace", () => {
    expect(hashSignatureBlock("a  b")).toBe(hashSignatureBlock("a b"));
    expect(hashSignatureBlock("a b")).not.toBe(hashSignatureBlock("a c"));
  });
});
