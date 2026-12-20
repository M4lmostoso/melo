import { describe, it, expect, vi, beforeEach } from "vitest";

const mockExecute = vi.fn(async (..._args: unknown[]) => ({ rowsAffected: 1 }));
const mockSelect = vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []);
vi.mock("./connection", () => ({
  getDb: vi.fn(async () => ({ execute: mockExecute, select: mockSelect })),
}));

import {
  recordScan,
  isKeyClaimed,
  getUnseenMessageIds,
  getPendingScans,
  markScan,
  bumpAttempt,
  purgeOldScans,
} from "./commitmentQueue";

beforeEach(() => {
  mockExecute.mockClear();
  mockSelect.mockReset();
  mockSelect.mockResolvedValue([]);
});

describe("recordScan", () => {
  it("inserts with OR IGNORE so the same message is recorded once", async () => {
    await recordScan({ accountId: "a", messageId: "m1", messageKey: "k@x", threadId: "t", status: "pending" });
    const [sql, params] = mockExecute.mock.calls[0]!;
    expect(sql).toMatch(/INSERT OR IGNORE INTO commitment_scan_queue/);
    expect(params).toEqual(["a", "m1", "k@x", "t", "pending"]);
  });
});

describe("isKeyClaimed", () => {
  it("ignores skipped rows and counts every other status", async () => {
    mockSelect.mockResolvedValueOnce([]);
    expect(await isKeyClaimed("a", "k@x")).toBe(false);
    const [sql, params] = mockSelect.mock.calls[0]!;
    expect(sql).toMatch(/status NOT IN \('skipped', 'waiting'\)/);
    // A pending claim whose local row vanished (renamed Sent placeholder,
    // DavMail renumber) must not block the live copy.
    expect(sql).toMatch(/status <> 'pending' OR EXISTS[\s\S]*FROM messages/);
    expect(params).toEqual(["a", "k@x"]);
    mockSelect.mockResolvedValueOnce([{ x: 1 }]);
    expect(await isKeyClaimed("a", "k@x")).toBe(true);
  });
});

describe("getUnseenMessageIds", () => {
  it("queries both date units and excludes messages already in the queue", async () => {
    mockSelect.mockResolvedValueOnce([{ id: "m1" }, { id: "m2" }]);
    const ids = await getUnseenMessageIds("a", 1_800_000_000_000, 50);
    expect(ids).toEqual(["m1", "m2"]);
    const [sql, params] = mockSelect.mock.calls[0]!;
    // Two pure range scans, never an OR (which defeats idx_messages_date).
    expect(sql).toMatch(/date >= \$2\s+UNION ALL[\s\S]*date >= \$3 AND date < 1000000000000/);
    expect(sql).not.toMatch(/\bOR\b/);
    expect(sql).toMatch(/NOT EXISTS[\s\S]*commitment_scan_queue/);
    expect(sql).toMatch(/is_draft = 0/);
    expect(params).toEqual(["a", 1_800_000_000_000, 1_800_000_000, 50]);
  });
});

describe("queue processing helpers", () => {
  it("getPendingScans returns oldest pending rows first", async () => {
    await getPendingScans(5, ["a1", "a2"]);
    const [sql, params] = mockSelect.mock.calls[0]!;
    expect(sql).toMatch(/status = 'pending'/);
    expect(sql).toMatch(/account_id IN \(\$2, \$3\)/);
    expect(sql).toMatch(/ORDER BY created_at ASC/);
    expect(params).toEqual([5, "a1", "a2"]);
  });

  it("getPendingScans with no ticked account reads nothing", async () => {
    expect(await getPendingScans(5, [])).toEqual([]);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("markScan stamps processed_at", async () => {
    await markScan("a", "m1", "done");
    const [sql, params] = mockExecute.mock.calls[0]!;
    expect(sql).toMatch(/processed_at = unixepoch\(\)/);
    expect(params).toEqual(["done", null, "a", "m1"]);
  });

  it("bumpAttempt returns the new attempt count", async () => {
    mockSelect.mockResolvedValueOnce([{ attempts: 2 }]);
    expect(await bumpAttempt("a", "m1", "boom")).toBe(2);
    expect(mockExecute.mock.calls[0]![0]).toMatch(/attempts = attempts \+ 1/);
  });

  it("purgeOldScans also drops old tombstones", async () => {
    await purgeOldScans(90);
    const sqls = mockExecute.mock.calls.map((c) => c[0] as string);
    const queueDelete = sqls.find((s) => /DELETE FROM commitment_scan_queue/.test(s));
    // A row whose message still exists must survive, or the scanner re-analyses it.
    expect(queueDelete).toMatch(/NOT EXISTS[\s\S]*FROM messages/);
    expect(sqls.some((s) => /DELETE FROM auto_task_tombstones/.test(s))).toBe(true);
  });
});

describe("loadMessageForScan", () => {
  it("reads the message with its thread's category and spam label", async () => {
    const { loadMessageForScan } = await import("./commitmentQueue");
    mockSelect.mockResolvedValueOnce([{ id: "m1" }]);
    expect(await loadMessageForScan("a", "m1")).toEqual({ id: "m1" });
    const [sql, params] = mockSelect.mock.calls[0]!;
    expect(sql).toMatch(/thread_categories/);
    expect(sql).toMatch(/label_id = 'SPAM'/);
    expect(params).toEqual(["a", "m1"]);
    mockSelect.mockResolvedValueOnce([]);
    expect(await loadMessageForScan("a", "gone")).toBeNull();
  });
});

describe("promoteDuplicate", () => {
  it("re-queues a live duplicate copy of a vanished message", async () => {
    const { promoteDuplicate } = await import("./commitmentQueue");
    mockExecute.mockResolvedValueOnce({ rowsAffected: 1 });
    expect(await promoteDuplicate("a", "k@x")).toBe(true);
    const [sql, params] = mockExecute.mock.calls[0]!;
    expect(sql).toMatch(/SET status = 'pending'/);
    expect(sql).toMatch(/status = 'duplicate'/);
    expect(sql).toMatch(/EXISTS[\s\S]*FROM messages/);
    expect(params).toEqual(["a", "k@x"]);
  });
});

describe("waiting rows", () => {
  it("getWaitingScans lists an account's waiting rows", async () => {
    const { getWaitingScans } = await import("./commitmentQueue");
    await getWaitingScans("a", 20);
    const [sql, params] = mockSelect.mock.calls[0]!;
    expect(sql).toMatch(/status = 'waiting'/);
    expect(params).toEqual(["a", 20]);
  });

  it("a waiting copy does not claim the key", async () => {
    await isKeyClaimed("a", "k");
    expect(mockSelect.mock.calls[0]![0]).toMatch(/status NOT IN \('skipped', 'waiting'\)/);
  });
});
