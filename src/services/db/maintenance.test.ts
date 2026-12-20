import { describe, it, expect, vi, beforeEach } from "vitest";

const store = new Map<string, string>([
  ["participants_index_cursor", "500"],
  ["participants_index_backfill_done", "1"],
]);
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({})) }));
vi.mock("../backgroundCheckers", () => ({ createBackgroundChecker: vi.fn(() => ({})) }));
vi.mock("./settings", () => ({
  getSetting: vi.fn(async (k: string) => store.get(k) ?? null),
  setSetting: vi.fn(async (k: string, v: string) => void store.set(k, v)),
  deleteSetting: vi.fn(async (k: string) => void store.delete(k)),
}));

import { invoke } from "@tauri-apps/api/core";
import { runDbVacuum, sweepAttachmentCacheIfDue } from "./maintenance";

describe("runDbVacuum", () => {
  beforeEach(() => vi.clearAllMocks());
  it("resets the participants index cursor and done flag", async () => {
    await runDbVacuum();
    expect(store.get("participants_index_cursor")).toBe("0");
    expect(store.has("participants_index_backfill_done")).toBe(false);
  });
});

describe("sweepAttachmentCacheIfDue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.delete("attachment_cache_last_sweep_at");
  });

  it("sweeps when it never ran and records the run", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ removed: 3, freedBytes: 2_097_152 });
    await sweepAttachmentCacheIfDue();
    expect(invoke).toHaveBeenCalledWith("sweep_attachment_cache_orphans");
    expect(store.has("attachment_cache_last_sweep_at")).toBe(true);
  });

  it("skips while the last sweep is under a day old", async () => {
    store.set("attachment_cache_last_sweep_at", String(Math.floor(Date.now() / 1000) - 3600));
    await sweepAttachmentCacheIfDue();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does not record a failed sweep, so the next hourly check retries it", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("database is locked"));
    await expect(sweepAttachmentCacheIfDue()).rejects.toThrow("database is locked");
    expect(store.has("attachment_cache_last_sweep_at")).toBe(false);
  });
});
