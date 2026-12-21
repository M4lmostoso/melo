import { describe, it, expect, vi, beforeEach } from "vitest";
import { AiError } from "@/services/ai/errors";

const h = vi.hoisted(() => ({
  getCommitmentAccounts: vi.fn(),
  getPendingScans: vi.fn(),
  markScan: vi.fn(),
  bumpAttempt: vi.fn(),
  loadMessageForScan: vi.fn(),
  getAutoTasksForThread: vi.fn(),
  insertTask: vi.fn(),
  rescheduleAutoTask: vi.fn(),
  setDoneHint: vi.fn(),
  getUserAddresses: vi.fn(),
  extract: vi.fn(),
  promoteDuplicate: vi.fn(),
  getSetting: vi.fn(),
  refreshTaskBadges: vi.fn(),
  autoTaskExists: vi.fn(),
}));
vi.mock("@/services/db/accounts", () => ({ getCommitmentAccounts: h.getCommitmentAccounts }));
vi.mock("@/services/db/commitmentQueue", () => ({
  getPendingScans: h.getPendingScans,
  markScan: h.markScan,
  bumpAttempt: h.bumpAttempt,
  promoteDuplicate: h.promoteDuplicate,
  loadMessageForScan: h.loadMessageForScan,
}));
vi.mock("@/services/db/tasks", () => ({
  getAutoTasksForThread: h.getAutoTasksForThread,
  insertTask: h.insertTask,
  rescheduleAutoTask: h.rescheduleAutoTask,
  setDoneHint: h.setDoneHint,
  autoTaskExists: h.autoTaskExists,
}));
vi.mock("@/services/ai/userIdentity", () => ({ getUserAddresses: h.getUserAddresses }));
vi.mock("@/services/ai/aiService", () => ({ extractCommitmentsFromMessage: h.extract }));
vi.mock("@/services/db/settings", () => ({ getSetting: h.getSetting }));
vi.mock("@/stores/taskStore", () => ({ useTaskStore: { getState: () => ({ refreshTaskBadges: h.refreshTaskBadges }) } }));
vi.mock("@/i18n", () => ({
  getLocale: () => "it-IT",
  t: (key: string, params?: Record<string, string | number>) => `${key}:${JSON.stringify(params ?? {})}`,
}));

import { processPendingCommitments } from "./processor";

const row = (id = "m1") => ({ account_id: "a1", message_id: id, message_key: `${id}@x`, thread_id: "th1", status: "pending", attempts: 0 });
const message = {
  id: "m1", thread_id: "th1", from_address: "rossi@client.it", from_name: "Rossi", to_addresses: "me@work.it",
  body_html: null, body_text: "Ti mando i disegni lunedì 21.", list_unsubscribe: null, message_id_header: "<m1@x>",
  is_trashed: 0, in_spam: 0, category: null, date: Math.floor(new Date(2026, 11, 18, 10).getTime() / 1000),
};
const answer = (o: Record<string, unknown>) => JSON.stringify([{
  action: "new", ref: null, direction: "incoming", title: "Ricevere da Rossi i disegni",
  evidence: "Ti mando i disegni lunedì 21", due: null, ...o,
}]);

beforeEach(() => {
  vi.clearAllMocks();
  h.getCommitmentAccounts.mockResolvedValue([{ id: "a1", enabledAt: 0 }]);
  h.getPendingScans.mockResolvedValue([row()]);
  h.loadMessageForScan.mockResolvedValue(message);
  h.getAutoTasksForThread.mockResolvedValue([
    { ref: 1, taskId: "t1", direction: "incoming", title: "Ricevere disegni", due: 100, evidence: "x", state: "open" },
  ]);
  h.getUserAddresses.mockResolvedValue(new Set(["me@work.it"]));
  h.bumpAttempt.mockResolvedValue(1);
  h.autoTaskExists.mockResolvedValue(false);
  h.getSetting.mockResolvedValue("true");
});

describe("processPendingCommitments", () => {
  it("reads pending rows of ticked accounts only", async () => {
    h.getPendingScans.mockResolvedValue([]);
    await processPendingCommitments(5);
    expect(h.getPendingScans).toHaveBeenCalledWith(5, ["a1"]);
  });

  it("creates an auto task with no priority and a 2-working-day deadline when none is given", async () => {
    h.extract.mockResolvedValue(answer({}));
    await processPendingCommitments();
    expect(h.insertTask).toHaveBeenCalledWith(expect.objectContaining({
      accountId: "a1",
      title: "Ricevere da Rossi i disegni",
      priority: "none",
      direction: "incoming",
      // Friday 18 → Tuesday 22 (the weekend is skipped).
      dueDate: Date.UTC(2026, 11, 22) / 1000,
      threadId: "th1",
      threadAccountId: "a1",
      source: "auto",
      sourceMessageKey: "m1@x",
      evidence: "Ti mando i disegni lunedì 21",
    }));
    expect(h.insertTask.mock.calls[0]![0].description).toContain("Ti mando i disegni lunedì 21");
    expect(h.markScan).toHaveBeenCalledWith("a1", "m1", "done");
  });

  it("postpones an open task instead of creating a new one", async () => {
    h.extract.mockResolvedValue(answer({ action: "reschedule", ref: 1, due: "2027-01-15" }));
    await processPendingCommitments();
    expect(h.insertTask).not.toHaveBeenCalled();
    expect(h.rescheduleAutoTask).toHaveBeenCalledWith(
      "t1",
      Date.UTC(2027, 0, 15) / 1000,
      expect.stringContaining("tasks.auto.rescheduledNote"),
    );
  });

  it("keeps a deadline the mail gives", async () => {
    h.extract.mockResolvedValue(answer({ due: "2026-12-21" }));
    await processPendingCommitments();
    expect(h.insertTask).toHaveBeenCalledWith(expect.objectContaining({
      dueDate: Date.UTC(2026, 11, 21) / 1000,
    }));
  });

  it("gives a postponement without a date the default deadline", async () => {
    h.extract.mockResolvedValue(answer({ action: "reschedule", ref: 1 }));
    await processPendingCommitments();
    expect(h.rescheduleAutoTask).toHaveBeenCalledWith(
      "t1",
      Date.UTC(2026, 11, 22) / 1000,
      expect.any(String),
    );
  });

  it("only suggests completion, never completes", async () => {
    h.extract.mockResolvedValue(answer({ action: "maybe_done", ref: 1 }));
    await processPendingCommitments();
    expect(h.setDoneHint).toHaveBeenCalledWith("t1", expect.objectContaining({
      text: "Ti mando i disegni lunedì 21", from: "Rossi", messageKey: "m1@x",
    }));
    expect(h.insertTask).not.toHaveBeenCalled();
  });

  it("marks an empty answer done without touching tasks", async () => {
    h.extract.mockResolvedValue("[]");
    await processPendingCommitments();
    expect(h.insertTask).not.toHaveBeenCalled();
    expect(h.markScan).toHaveBeenCalledWith("a1", "m1", "done");
  });

  it("leaves the row pending and stops the batch while rate-limited", async () => {
    h.getPendingScans.mockResolvedValue([row("m1"), row("m2")]);
    h.extract.mockRejectedValue(new AiError("RATE_LIMITED", "paused"));
    await processPendingCommitments();
    expect(h.extract).toHaveBeenCalledTimes(1);
    expect(h.bumpAttempt).not.toHaveBeenCalled();
    expect(h.markScan).not.toHaveBeenCalled();
  });

  it("fails a row on the third generic error", async () => {
    h.extract.mockRejectedValue(new Error("boom"));
    h.bumpAttempt.mockResolvedValue(3);
    await processPendingCommitments();
    expect(h.markScan).toHaveBeenCalledWith("a1", "m1", "failed", "boom");
  });

  it("keeps a row pending after a first generic error", async () => {
    h.extract.mockRejectedValue(new Error("boom"));
    h.bumpAttempt.mockResolvedValue(1);
    await processPendingCommitments();
    expect(h.markScan).not.toHaveBeenCalled();
  });

  it("skips a row whose message is gone", async () => {
    h.loadMessageForScan.mockResolvedValue(null);
    await processPendingCommitments();
    expect(h.extract).not.toHaveBeenCalled();
    expect(h.markScan).toHaveBeenCalledWith("a1", "m1", "skipped");
  });

  it("passes the message date, not today, and the thread context to the model", async () => {
    h.extract.mockResolvedValue("[]");
    await processPendingCommitments();
    expect(h.extract).toHaveBeenCalledWith(expect.objectContaining({
      messageDateIso: "2026-12-18",
      isFromUser: false,
      userAddresses: ["me@work.it"],
      context: expect.arrayContaining([expect.objectContaining({ ref: 1 })]),
    }));
  });
});

describe("review fixes", () => {
  it("hands a vanished message over to a live duplicate copy", async () => {
    h.loadMessageForScan.mockResolvedValue(null);
    await processPendingCommitments();
    expect(h.promoteDuplicate).toHaveBeenCalledWith("a1", "m1@x");
    expect(h.markScan).toHaveBeenCalledWith("a1", "m1", "skipped");
  });

  it("spends no attempt on a network error once the app is offline, and stops the batch", async () => {
    const { useUIStore } = await import("@/stores/uiStore");
    h.getPendingScans.mockResolvedValue([row("m1"), row("m2")]);
    h.extract.mockImplementation(async () => {
      useUIStore.setState({ isOnline: false });
      throw new AiError("NETWORK_ERROR", "offline");
    });
    await processPendingCommitments();
    useUIStore.setState({ isOnline: true });
    expect(h.extract).toHaveBeenCalledTimes(1);
    expect(h.bumpAttempt).not.toHaveBeenCalled();
    expect(h.markScan).not.toHaveBeenCalled();
  });

  it("does not insert a task again when a retry re-processes the same message", async () => {
    h.extract.mockResolvedValue(answer({}));
    h.autoTaskExists.mockResolvedValue(true);
    await processPendingCommitments();
    expect(h.autoTaskExists).toHaveBeenCalledWith("m1@x", "Ti mando i disegni lunedì 21");
    expect(h.insertTask).not.toHaveBeenCalled();
    expect(h.markScan).toHaveBeenCalledWith("a1", "m1", "done");
  });
});

describe("minor fixes", () => {
  it("tells the task views and badges when tasks changed", async () => {
    h.extract.mockResolvedValue(answer({}));
    const seen: string[] = [];
    const listener = (e: Event) => seen.push(e.type);
    window.addEventListener("melo-tasks-changed", listener);
    await processPendingCommitments();
    window.removeEventListener("melo-tasks-changed", listener);
    expect(seen).toEqual(["melo-tasks-changed"]);
    expect(h.refreshTaskBadges).toHaveBeenCalled();
  });

  it("stops the batch when the switch is turned off mid-batch", async () => {
    h.getPendingScans.mockResolvedValue([row("m1"), row("m2")]);
    h.extract.mockImplementation(async () => {
      h.getSetting.mockResolvedValue("false");
      return "[]";
    });
    await processPendingCommitments();
    expect(h.extract).toHaveBeenCalledTimes(1);
  });

  it("stops processing an account unticked mid-batch", async () => {
    h.getPendingScans.mockResolvedValue([row("m1"), row("m2")]);
    h.extract.mockImplementation(async () => {
      h.getCommitmentAccounts.mockResolvedValue([]);
      return "[]";
    });
    await processPendingCommitments();
    expect(h.extract).toHaveBeenCalledTimes(1);
  });

  it("writes dates in the app's locale", async () => {
    h.extract.mockResolvedValue(answer({}));
    await processPendingCommitments();
    const expected = new Date(message.date * 1000).toLocaleDateString("it-IT");
    expect(h.insertTask.mock.calls[0]![0].description).toContain(expected);
  });
});
