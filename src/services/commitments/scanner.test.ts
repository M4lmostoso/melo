import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  getSetting: vi.fn(),
  getCommitmentAccounts: vi.fn(),
  getUnseenMessageIds: vi.fn(),
  loadMessageForScan: vi.fn(),
  recordScan: vi.fn(),
  isKeyClaimed: vi.fn(),
  getUserAddresses: vi.fn(),
  getWaitingScans: vi.fn(),
  markScan: vi.fn(),
}));
vi.mock("@/services/db/settings", () => ({ getSetting: h.getSetting }));
vi.mock("@/services/db/accounts", () => ({ getCommitmentAccounts: h.getCommitmentAccounts }));
vi.mock("@/services/db/commitmentQueue", () => ({
  getUnseenMessageIds: h.getUnseenMessageIds,
  loadMessageForScan: h.loadMessageForScan,
  recordScan: h.recordScan,
  isKeyClaimed: h.isKeyClaimed,
  getWaitingScans: h.getWaitingScans,
  markScan: h.markScan,
}));
vi.mock("./newText", async (orig) => {
  const real = await orig<typeof import("./newText")>();
  return { extractNewText: vi.fn(real.extractNewText) };
});
vi.mock("@/services/ai/userIdentity", () => ({ getUserAddresses: h.getUserAddresses }));

import { scanNewMessages, normalizeMessageKey } from "./scanner";
import { extractNewText } from "./newText";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

function msg(over: Record<string, unknown> = {}) {
  return {
    id: "m1", thread_id: "t1", from_address: "rossi@client.it", to_addresses: "me@work.it",
    body_html: null, body_text: "Ti mando i disegni lunedì", list_unsubscribe: null,
    message_id_header: "<Abc@X.it>", is_trashed: 0, in_spam: 0, category: null, date: NOW - HOUR,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.getSetting.mockResolvedValue("true");
  h.getCommitmentAccounts.mockResolvedValue([{ id: "a1", enabledAt: NOW - 10 * HOUR }]);
  h.getUnseenMessageIds.mockResolvedValue(["m1"]);
  h.loadMessageForScan.mockResolvedValue(msg());
  h.isKeyClaimed.mockResolvedValue(false);
  h.getUserAddresses.mockResolvedValue(new Set(["me@work.it"]));
  h.getWaitingScans.mockResolvedValue([]);
});

describe("normalizeMessageKey", () => {
  it("strips brackets and lowercases, falling back to the local id", () => {
    expect(normalizeMessageKey("<Abc@X.it>", "m1")).toBe("abc@x.it");
    expect(normalizeMessageKey(" abc@x.it> ", "m1")).toBe("abc@x.it");
    expect(normalizeMessageKey(null, "m1")).toBe("m1");
    expect(normalizeMessageKey("  ", "m1")).toBe("m1");
  });
});

describe("scanNewMessages", () => {
  it("does nothing while the switch is off", async () => {
    h.getSetting.mockResolvedValue("false");
    await scanNewMessages(NOW);
    expect(h.getCommitmentAccounts).not.toHaveBeenCalled();
    expect(h.getUnseenMessageIds).not.toHaveBeenCalled();
  });

  it("queries each ticked account from its own watermark only", async () => {
    h.getCommitmentAccounts.mockResolvedValue([{ id: "a1", enabledAt: 100 }, { id: "a2", enabledAt: 200 }]);
    h.getUnseenMessageIds.mockResolvedValue([]);
    await scanNewMessages(NOW);
    expect(h.getUnseenMessageIds.mock.calls).toEqual([["a1", 100, 50], ["a2", 200, 50]]);
  });

  it("queues a promise addressed to the user as pending", async () => {
    const r = await scanNewMessages(NOW);
    expect(h.recordScan).toHaveBeenCalledWith({ accountId: "a1", messageId: "m1", messageKey: "abc@x.it", threadId: "t1", status: "pending" });
    expect(r).toEqual({ queued: 1, skipped: 0 });
  });

  it("marks a second copy of an already-claimed message as duplicate", async () => {
    h.isKeyClaimed.mockResolvedValue(true);
    await scanNewMessages(NOW);
    expect(h.recordScan).toHaveBeenCalledWith(expect.objectContaining({ status: "duplicate" }));
  });

  it("skips what the prefilter rejects", async () => {
    h.loadMessageForScan.mockResolvedValue(msg({ body_text: "Grazie, ricevuto" }));
    const r = await scanNewMessages(NOW);
    expect(h.recordScan).toHaveBeenCalledWith(expect.objectContaining({ status: "skipped" }));
    expect(r).toEqual({ queued: 0, skipped: 1 });
  });

  it("records a body-less message as waiting, even when its Date header is old", async () => {
    // The 24 h wait counts from the first sighting, not from the Date header.
    h.loadMessageForScan.mockResolvedValue(msg({ body_text: null, date: Math.floor((NOW - 30 * HOUR) / 1000) }));
    await scanNewMessages(NOW);
    expect(h.recordScan).toHaveBeenCalledWith(expect.objectContaining({ status: "waiting" }));
  });

  it("re-checks waiting rows: body arrived → evaluated, 24 h after first sighting → skipped", async () => {
    h.getUnseenMessageIds.mockResolvedValue([]);
    h.getWaitingScans.mockResolvedValue([{ message_id: "m1", created_at: Math.floor((NOW - HOUR) / 1000) }]);
    await scanNewMessages(NOW);
    expect(h.markScan).toHaveBeenCalledWith("a1", "m1", "pending");

    h.markScan.mockClear();
    h.loadMessageForScan.mockResolvedValue(msg({ body_text: null }));
    await scanNewMessages(NOW);
    expect(h.markScan).not.toHaveBeenCalled();

    h.getWaitingScans.mockResolvedValue([{ message_id: "m1", created_at: Math.floor((NOW - 25 * HOUR) / 1000) }]);
    await scanNewMessages(NOW);
    expect(h.markScan).toHaveBeenCalledWith("a1", "m1", "skipped");
  });

  it("rejects bulk mail before parsing its body", async () => {
    h.loadMessageForScan.mockResolvedValue(msg({ list_unsubscribe: "<mailto:x@y>" }));
    vi.mocked(extractNewText).mockClear();
    await scanNewMessages(NOW);
    expect(extractNewText).not.toHaveBeenCalled();
    expect(h.recordScan).toHaveBeenCalledWith(expect.objectContaining({ status: "skipped" }));
  });

  it("treats the user's own mail as sent (no To check)", async () => {
    h.loadMessageForScan.mockResolvedValue(msg({ from_address: "ME@work.it", to_addresses: "rossi@client.it", body_text: "Ti faccio sapere domani" }));
    await scanNewMessages(NOW);
    expect(h.recordScan).toHaveBeenCalledWith(expect.objectContaining({ status: "pending" }));
  });

  it("skips a message that vanished between the two reads", async () => {
    h.loadMessageForScan.mockResolvedValue(null);
    await scanNewMessages(NOW);
    expect(h.recordScan).not.toHaveBeenCalled();
  });
});
