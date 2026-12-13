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

import { runDbVacuum } from "./maintenance";

describe("runDbVacuum", () => {
  beforeEach(() => vi.clearAllMocks());
  it("resets the participants index cursor and done flag", async () => {
    await runDbVacuum();
    expect(store.get("participants_index_cursor")).toBe("0");
    expect(store.has("participants_index_backfill_done")).toBe(false);
  });
});
