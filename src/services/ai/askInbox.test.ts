import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/services/db/search", () => ({ searchMessages: vi.fn(), getMessageExcerpts: vi.fn() }));
vi.mock("@/services/db/attachments", () => ({ getAttachmentNamesForMessages: vi.fn() }));
vi.mock("./mailQuery/execute", () => ({
  executeMailQuery: vi.fn(),
  formatMailQueryResult: vi.fn(() => "QUERY RESULTS"),
}));
vi.mock("./aiService", () => ({ askInbox: vi.fn(), planMailQuery: vi.fn() }));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn() }));
vi.mock("@/services/db/accounts", () => ({
  getAccountRagEnabled: vi.fn(),
  getRagEnabledAccountIds: vi.fn(),
}));
vi.mock("./ollamaEmbeddings", () => ({
  generateEmbedding: vi.fn(),
  sanitizeForEmbedding: vi.fn((s: string) => s),
  getEmbeddingPrefixes: vi.fn(() => ({ document: "", query: "" })),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { extractSearchTerms, extractDateConstraint, askMyInbox } from "./askInbox";
import { searchMessages, getMessageExcerpts } from "@/services/db/search";
import { getAttachmentNamesForMessages } from "@/services/db/attachments";
import { askInbox as callAskInbox, planMailQuery } from "./aiService";
import { executeMailQuery } from "./mailQuery/execute";
import { getSetting } from "@/services/db/settings";

describe("extractSearchTerms", () => {
  it("removes stopwords and keeps content words", () => {
    expect(extractSearchTerms("quando scade il contratto di noleggio")).toBe(
      "scade contratto noleggio",
    );
  });

  it("splits Italian elisions instead of collapsing them into nonwords", () => {
    const terms = extractSearchTerms("documenti per il noleggio dell'auto");
    expect(terms).toContain("auto");
    expect(terms).not.toContain("dellauto");
    expect(terms).not.toContain("dell");
  });

  it("handles typographic apostrophes too", () => {
    const terms = extractSearchTerms("qual è l’ultima fattura");
    expect(terms).toContain("ultima");
    expect(terms).not.toContain("lultima");
  });
});

describe("extractDateConstraint", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-14T15:30:00"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns midnight-today ms for 'oggi'", () => {
    const ms = extractDateConstraint("che email ho ricevuto oggi");
    expect(ms).toBe(new Date("2026-07-14T00:00:00").getTime());
  });

  it("returns midnight-yesterday ms for 'yesterday'", () => {
    const ms = extractDateConstraint("what came in yesterday");
    expect(ms).toBe(new Date("2026-07-13T00:00:00").getTime());
  });

  it("handles 'questa settimana' as 7 days back", () => {
    const ms = extractDateConstraint("fatture ricevute questa settimana");
    expect(ms).toBe(new Date("2026-07-07T00:00:00").getTime());
  });

  it("handles explicit day counts", () => {
    const ms = extractDateConstraint("email degli ultimi 3 giorni");
    expect(ms).toBe(new Date("2026-07-11T00:00:00").getTime());
  });

  it("returns null when no date is mentioned", () => {
    expect(extractDateConstraint("fattura del commercialista")).toBeNull();
  });
});

describe("askMyInbox context", () => {
  const hit = (id: string) => ({
    message_id: id, account_id: "acc-1", thread_id: `t-${id}`, subject: `Subject ${id}`,
    from_name: "Bob", from_address: "bob@x.it", snippet: "snippet", date: 1_700_000_000_000, rank: 1,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getSetting).mockResolvedValue(null); // RAG off → FTS path
    vi.mocked(getMessageExcerpts).mockResolvedValue(new Map([["m1", "body one"], ["m2", "body two"]]));
    vi.mocked(callAskInbox).mockResolvedValue("answer");
    // Default: the planner reads it as a plain content question.
    vi.mocked(planMailQuery).mockResolvedValue('{"op":"answer","text":"bilancio Lens"}');
  });

  it("lists each mail's attachment names for the model", async () => {
    vi.mocked(searchMessages).mockResolvedValue([hit("m1"), hit("m2")] as never);
    vi.mocked(getAttachmentNamesForMessages).mockResolvedValue(
      new Map([["m1", ["81711 - LENS - Bilans matiere.pdf", "offerta.xlsx"]]]),
    );

    await askMyInbox("dove trovo il bilancio Lens", "acc-1");

    const context = vi.mocked(callAskInbox).mock.calls[0]![2] as string;
    const [first, second] = context.split("\n---\n");
    expect(first).toContain("Attachments: 81711 - LENS - Bilans matiere.pdf, offerta.xlsx");
    expect(first).toContain("Content: body one");
    expect(second).not.toContain("Attachments:");
  });

  it("answers counting questions from the database, not from the sample", async () => {
    vi.mocked(planMailQuery).mockResolvedValue('{"op":"count","from":["Diego Gando"],"after":"2026-11-15"}');
    vi.mocked(executeMailQuery).mockResolvedValue({ total: 31, groups: [], messages: [hit("m1")] } as never);
    vi.mocked(getAttachmentNamesForMessages).mockResolvedValue(new Map());

    const result = await askMyInbox("Quante mail mi ha scritto diego gando ultimamente?", null);

    const [plan, accountId] = vi.mocked(executeMailQuery).mock.calls[0]!;
    expect(plan).toMatchObject({ op: "count", from: ["Diego Gando"] });
    expect(accountId).toBeNull();
    expect(vi.mocked(callAskInbox).mock.calls[0]![3]).toBe("QUERY RESULTS");
    expect(searchMessages).not.toHaveBeenCalled();
    expect(result.sourceMessages.map((m) => m.message_id)).toEqual(["m1"]);
  });

  it("reports a count of zero instead of falling back to retrieval", async () => {
    vi.mocked(planMailQuery).mockResolvedValue('{"op":"count","from":["Nessuno"]}');
    vi.mocked(executeMailQuery).mockResolvedValue({ total: 0, groups: [], messages: [] } as never);
    vi.mocked(getAttachmentNamesForMessages).mockResolvedValue(new Map());

    const result = await askMyInbox("quante mail mi ha scritto Nessuno?", null);

    expect(searchMessages).not.toHaveBeenCalled();
    expect(result.answer).toBe("answer");
  });

  it("uses relevance retrieval for content questions and when the planner fails", async () => {
    vi.mocked(searchMessages).mockResolvedValue([hit("m1")] as never);
    vi.mocked(getAttachmentNamesForMessages).mockResolvedValue(new Map());
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await askMyInbox("quando scade il contratto di noleggio?", null);
    vi.mocked(planMailQuery).mockRejectedValueOnce(new Error("provider down"));
    await askMyInbox("quando scade il contratto di noleggio?", null);

    expect(executeMailQuery).not.toHaveBeenCalled();
    expect(searchMessages).toHaveBeenCalledTimes(2);
    expect(vi.mocked(callAskInbox).mock.calls[0]![3]).toBe("");
  });

  it("still answers when the attachment lookup fails", async () => {
    vi.mocked(searchMessages).mockResolvedValue([hit("m1")] as never);
    vi.mocked(getAttachmentNamesForMessages).mockRejectedValue(new Error("db busy"));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await askMyInbox("dove trovo il bilancio Lens", "acc-1");

    expect(result.answer).toBe("answer");
  });
});
