import { describe, it, expect, vi, beforeEach } from "vitest";

const store = vi.hoisted(() => new Map<string, string>());
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (k: string) => store.get(k) ?? null),
  setSetting: vi.fn(async (k: string, v: string) => {
    store.set(k, v);
  }),
}));

import { pushRecent, getRecentMoveTargets, recordRecentMoveTarget } from "./recentMoveTargets";
import { setSetting } from "@/services/db/settings";

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
});

describe("pushRecent", () => {
  it("puts the label first and removes its older occurrence", () => {
    expect(pushRecent(["a", "b", "c"], "c")).toEqual(["c", "a", "b"]);
  });

  it("caps the list", () => {
    expect(pushRecent(["a", "b", "c"], "d", 3)).toEqual(["d", "a", "b"]);
  });
});

describe("recordRecentMoveTarget", () => {
  it("keeps one MRU list per account", async () => {
    await recordRecentMoveTarget("acc-1", "work");
    await recordRecentMoveTarget("acc-1", "clients");
    await recordRecentMoveTarget("acc-2", "family");
    expect(await getRecentMoveTargets("acc-1")).toEqual(["clients", "work"]);
    expect(await getRecentMoveTargets("acc-2")).toEqual(["family"]);
  });

  it("ignores system labels", async () => {
    await recordRecentMoveTarget("acc-1", "INBOX");
    await recordRecentMoveTarget("acc-1", "TRASH");
    await recordRecentMoveTarget("acc-1", "CATEGORY_PROMOTIONS");
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("skips the write when the order does not change", async () => {
    await recordRecentMoveTarget("acc-1", "work");
    await recordRecentMoveTarget("acc-1", "work");
    expect(setSetting).toHaveBeenCalledTimes(1);
  });

  it("survives a corrupted setting", async () => {
    store.set("recent_move_targets_acc-1", "{not json");
    expect(await getRecentMoveTargets("acc-1")).toEqual([]);
    await recordRecentMoveTarget("acc-1", "work");
    expect(await getRecentMoveTargets("acc-1")).toEqual(["work"]);
  });
});
