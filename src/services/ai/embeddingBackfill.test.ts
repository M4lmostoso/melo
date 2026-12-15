import { describe, it, expect, vi } from "vitest";

vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn() }));
vi.mock("@/services/db/connection", () => ({ getDb: vi.fn() }));
vi.mock("./ollamaEmbeddings", () => ({
  chunkForEmbedding: vi.fn(),
  generateEmbedding: vi.fn(),
  storeEmbedding: vi.fn(),
  getEmbeddingPrefixes: vi.fn(() => ({ document: "", query: "" })),
}));

import { buildAttachmentNamesText } from "./embeddingBackfill";

describe("buildAttachmentNamesText", () => {
  it("lists subject and names, with separators spelled out as spaces", () => {
    const text = buildAttachmentNamesText(
      "NOYELLES : choix techniques",
      ["81711_-_LENS_-_Bilanci_-_R01.xlsx", "offerta"],
      2000,
    );
    expect(text).toBe(
      "Subject: NOYELLES : choix techniques\n" +
        "Attachments: 81711_-_LENS_-_Bilanci_-_R01.xlsx (81711 LENS Bilanci R01 xlsx); offerta",
    );
  });

  it("stops adding names past the cap but always keeps the first", () => {
    const names = Array.from({ length: 50 }, (_, i) => `documento-numero-${i}.pdf`);
    const text = buildAttachmentNamesText("Fatture", names, 200);
    expect(text.length).toBeLessThanOrEqual(200);
    expect(text).toContain("documento-numero-0.pdf");
    expect(text).not.toContain("documento-numero-49.pdf");
  });

  it("handles a missing subject", () => {
    expect(buildAttachmentNamesText(null, ["a.pdf"], 500)).toBe(
      "Subject: (no subject)\nAttachments: a.pdf (a pdf)",
    );
  });
});
