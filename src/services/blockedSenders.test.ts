import { describe, it, expect, vi, beforeEach } from "vitest";

const state = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  userLabels: [] as { id: string; name: string }[],
  mapped: new Set<string>(),
  blockable: [] as string[],
}));

vi.mock("@/services/db/connection", () => ({
  getDb: vi.fn(async () => ({
    select: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes("AND id = $2")) return state.userLabels.filter((l) => l.id === params[1]);
      if (sql.includes("LOWER(name)")) {
        return state.userLabels.filter((l) => l.name.toLowerCase() === String(params[1]).toLowerCase());
      }
      return [];
    }),
  })),
}));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (k: string) => state.settings.get(k) ?? null),
  setSetting: vi.fn(async (k: string, v: string) => {
    state.settings.set(k, v);
  }),
}));
vi.mock("@/services/db/folderLabelMappings", () => ({
  getLabelFolderMapping: vi.fn(async (_a: string, id: string) => (state.mapped.has(id) ? "Blocked" : null)),
}));
vi.mock("@/services/db/blockedSenders", async (orig) => ({
  ...(await orig<typeof import("@/services/db/blockedSenders")>()),
  insertBlockedSender: vi.fn(async () => {}),
  removeBlockedSender: vi.fn(async () => {}),
  getBlockedSenderSet: vi.fn(async () => new Set<string>()),
  findBlockableThreadIds: vi.fn(async (_a: string, _addr: string, opts: { threadIds?: string[] }) =>
    opts.threadIds ? opts.threadIds.filter((id) => state.blockable.includes(id)) : state.blockable,
  ),
}));
vi.mock("@/services/emailActions", () => ({
  addThreadLabel: vi.fn(async () => ({ success: true })),
  archiveThread: vi.fn(async () => ({ success: true })),
  markThreadRead: vi.fn(async () => ({ success: true })),
}));
vi.mock("@/stores/labelStore", () => ({
  useLabelStore: {
    getState: () => ({
      createLabel: vi.fn(async (_a: string, name: string) => {
        state.userLabels.push({ id: "new-label", name });
      }),
    }),
  },
}));

import {
  blockSender,
  blockedAddressOf,
  ensureBlockedLabel,
  fileBlockedArrivals,
  fileThreadsAsBlocked,
} from "./blockedSenders";
import { insertBlockedSender, findBlockableThreadIds } from "@/services/db/blockedSenders";
import { addThreadLabel, archiveThread, markThreadRead } from "@/services/emailActions";

beforeEach(() => {
  vi.clearAllMocks();
  state.settings.clear();
  state.userLabels = [];
  state.mapped.clear();
  state.blockable = [];
});

describe("ensureBlockedLabel", () => {
  it("creates the label once, then reuses it by id (survives a rename)", async () => {
    expect(await ensureBlockedLabel("acc")).toBe("new-label");
    state.userLabels[0]!.name = "Renamed";
    expect(await ensureBlockedLabel("acc")).toBe("new-label");
    expect(state.userLabels).toHaveLength(1);
  });

  it("adopts an existing label with the same name", async () => {
    state.userLabels = [{ id: "existing", name: "blocked" }];
    expect(await ensureBlockedLabel("acc")).toBe("existing");
  });
});

describe("fileThreadsAsBlocked", () => {
  it("labels, archives and marks read", async () => {
    state.userLabels = [{ id: "blk", name: "Blocked" }];
    await fileThreadsAsBlocked("acc", ["t1"]);
    expect(addThreadLabel).toHaveBeenCalledWith("acc", "t1", "blk");
    expect(archiveThread).toHaveBeenCalledWith("acc", "t1", []);
    expect(markThreadRead).toHaveBeenCalledWith("acc", "t1", [], true);
  });

  it("does not archive when the label is mapped to an IMAP folder (the label moves it)", async () => {
    state.userLabels = [{ id: "blk", name: "Blocked" }];
    state.mapped.add("blk");
    await fileThreadsAsBlocked("acc", ["t1"]);
    expect(addThreadLabel).toHaveBeenCalled();
    expect(archiveThread).not.toHaveBeenCalled();
  });
});

describe("blockSender", () => {
  it("stores the address and files the sender's threads in the inbox", async () => {
    state.blockable = ["t1", "t2"];
    const res = await blockSender("acc", " <Spam@Shop.com>");
    expect(insertBlockedSender).toHaveBeenCalledWith("acc", "spam@shop.com");
    expect(findBlockableThreadIds).toHaveBeenCalledWith("acc", "spam@shop.com", { inboxOnly: true });
    expect(res).toEqual({ address: "spam@shop.com", filed: 2 });
    expect(archiveThread).toHaveBeenCalledTimes(2);
  });
});

describe("sync hook", () => {
  it("blockedAddressOf matches the exact normalised address", () => {
    const blocked = new Set(["spam@shop.com"]);
    expect(blockedAddressOf(blocked, "SPAM@shop.com")).toBe("spam@shop.com");
    expect(blockedAddressOf(blocked, "superspam@shop.com")).toBeNull();
    expect(blockedAddressOf(blocked, null)).toBeNull();
    expect(blockedAddressOf(new Set(), "spam@shop.com")).toBeNull();
  });

  it("files only the hit threads that are entirely the sender's", async () => {
    state.blockable = ["own"];
    await fileBlockedArrivals(
      "acc",
      new Map([
        ["own", "spam@shop.com"],
        ["group", "spam@shop.com"],
      ]),
    );
    expect(findBlockableThreadIds).toHaveBeenCalledWith("acc", "spam@shop.com", { threadIds: ["own", "group"] });
    expect(archiveThread).toHaveBeenCalledTimes(1);
    expect(archiveThread).toHaveBeenCalledWith("acc", "own", []);
  });
});
