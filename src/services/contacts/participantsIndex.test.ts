import { describe, it, expect, beforeEach, vi } from "vitest";

const store = new Map<string, string>();
const select = vi.fn();
const execute = vi.fn();
vi.mock("@/services/db/connection", () => ({
  getDb: vi.fn(async () => ({ select, execute })),
  executeAtomicBatch: vi.fn(async () => 0),
}));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (k: string) => store.get(k) ?? null),
  setSetting: vi.fn(async (k: string, v: string) => void store.set(k, v)),
  deleteSetting: vi.fn(async (k: string) => void store.delete(k)),
}));

import { executeAtomicBatch } from "@/services/db/connection";
import { participantRows, runParticipantsIndexer, isParticipantsIndexReady } from "./participantsIndex";
import { getRecentThreadsWithContact } from "@/services/db/contacts";

const msg = (rowid: number) => ({
  rowid, account_id: "a", id: `m${rowid}`, thread_id: "t", from_address: "x@y.it",
  to_addresses: "Mario <MARIO@acme.it>", cc_addresses: null, date: 5,
});

describe("participantRows", () => {
  it("extracts from/to/cc, normalized and deduped", () => {
    const rows = participantRows({ from_address: "Me <me@x.it>", to_addresses: "Mario <MARIO@acme.it>, b@x.it, b@x.it", cc_addresses: null });
    expect(rows).toEqual([
      { email: "me@x.it", role: "from" },
      { email: "mario@acme.it", role: "to" },
      { email: "b@x.it", role: "to" },
    ]);
  });
});

describe("runParticipantsIndexer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
    execute.mockImplementation(async (sql: string, p: unknown[]) => {
      if (sql.startsWith("INSERT OR IGNORE")) { if (!store.has(p[0] as string)) store.set(p[0] as string, p[1] as string); }
      else if (sql.startsWith("UPDATE settings") && Number(store.get(p[1] as string)) < (p[2] as number)) store.set(p[1] as string, p[0] as string);
      return { rowsAffected: 1 };
    });
  });

  it("advances cursor, marks done on a short batch and releases the claim", async () => {
    select.mockResolvedValueOnce([msg(1), msg(2)]).mockResolvedValueOnce([msg(3)]);
    const res = await runParticipantsIndexer({ batchSize: 2 });
    expect(res).toEqual({ indexed: 3, done: true });
    expect(executeAtomicBatch).toHaveBeenCalledTimes(2);
    const last = vi.mocked(executeAtomicBatch).mock.calls[1][0];
    expect(last[last.length - 1].params).toEqual(["3"]);
    expect(await isParticipantsIndexReady()).toBe(true);
    expect(store.has("participants_index_claim")).toBe(false);
  });

  it("pauses 75 ms between batches", async () => {
    const spy = vi.spyOn(globalThis, "setTimeout");
    select.mockResolvedValueOnce([msg(1), msg(2)]).mockResolvedValueOnce([]);
    await runParticipantsIndexer({ batchSize: 2 });
    expect(spy.mock.calls.some((c) => c[1] === 75)).toBe(true);
    expect(spy.mock.calls.some((c) => c[1] === 0)).toBe(false);
    spy.mockRestore();
  });

  it("does not run while a fresh claim is held, but takes a stale one", async () => {
    store.set("participants_index_claim", String(Date.now() - 1000));
    const res = await runParticipantsIndexer();
    expect(res.indexed).toBe(0);
    expect(select).not.toHaveBeenCalled();
    store.set("participants_index_claim", String(Date.now() - 11 * 60 * 1000));
    select.mockResolvedValueOnce([]);
    expect((await runParticipantsIndexer()).done).toBe(true);
  });

  it("resets a cursor above max(rowid) (post-VACUUM) and re-indexes from 0", async () => {
    store.set("participants_index_cursor", "9000");
    store.set("participants_index_backfill_done", "1");
    select
      .mockResolvedValueOnce([{ m: 5 }])
      .mockResolvedValueOnce([msg(1)]);
    const res = await runParticipantsIndexer({ batchSize: 10 });
    expect(select.mock.calls[1][1]).toEqual([0, 10]);
    expect(res.indexed).toBe(1);
    const b = vi.mocked(executeAtomicBatch).mock.calls[0][0];
    expect(b[b.length - 1].params).toEqual(["1"]);
  });

  it("keeps a valid cursor", async () => {
    store.set("participants_index_cursor", "3");
    select.mockResolvedValueOnce([{ m: 10 }]).mockResolvedValueOnce([]);
    await runParticipantsIndexer({ batchSize: 10 });
    expect(select.mock.calls[1][1]).toEqual([3, 10]);
  });

  it("releases the claim on error", async () => {
    select.mockRejectedValueOnce(new Error("boom"));
    await expect(runParticipantsIndexer()).rejects.toThrow("boom");
    expect(store.has("participants_index_claim")).toBe(false);
  });
});

describe("getRecentThreadsWithContact", () => {
  beforeEach(() => { store.clear(); select.mockReset(); select.mockResolvedValue([]); });

  it("uses the participants SQL when the index is ready (recipient-only contact)", async () => {
    store.set("participants_index_backfill_done", "1");
    await getRecentThreadsWithContact("Mario <MARIO@acme.it>", 20);
    expect(select.mock.calls[0][0]).toContain("message_participants");
    expect(select.mock.calls[0][1]).toEqual(["mario@acme.it", 20]);
  });

  it("falls back to the from-address SQL otherwise, honouring the limit", async () => {
    await getRecentThreadsWithContact("mario@acme.it", 50);
    expect(select.mock.calls[0][0]).toContain("m.from_address");
    expect(select.mock.calls[0][1]).toEqual(["mario@acme.it", 50]);
  });
});
