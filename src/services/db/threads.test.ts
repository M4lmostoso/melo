import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return {
    ...actual,
    getDb: vi.fn(),
    withTransaction: vi.fn(async (fn: (db: any) => Promise<any>) => fn(mockDb)),
  };
});

import { getDb } from "@/services/db/connection";
import { muteThread, unmuteThread, getMutedThreadIds, deleteAllThreadsForAccount, recalculateThreadStats, getUnreadCountsByLabel, getUnreadCountsByCategory, getUnreadInboxCount, getGlobalUnreadCounts } from "./threads";
import { createMockDb } from "@/test/mocks";

const mockDb = createMockDb();

describe("threads service - recalculateThreadStats IMAP label derivation", () => {
  // Drives the IMAP branch by stubbing select() per SQL. Verifies that a message
  // trashed in-place (still in a non-Trash folder) does NOT keep its thread in
  // INBOX/SENT — which previously left a ghost thread rendering as "unknown sender".
  function stubSelect(opts: { nonTrashedFolderLabels: string[]; trashedCount: number }) {
    let capturedFolderSql = "";
    vi.mocked(getDb).mockResolvedValue(mockDb as unknown as Awaited<ReturnType<typeof getDb>>);
    mockDb.select.mockImplementation((sql: string) => {
      if (sql.includes("gmail_label_ids FROM messages")) return Promise.resolve([]); // → IMAP branch
      if (sql.includes("l.imap_folder_path = m.imap_folder")) {
        capturedFolderSql = sql;
        return Promise.resolve(opts.nonTrashedFolderLabels.map((id) => ({ id })));
      }
      if (sql.includes("COUNT(*) AS n") && sql.includes("is_trashed = 1")) {
        return Promise.resolve([{ n: opts.trashedCount }]);
      }
      if (sql.includes("SELECT is_read, is_starred FROM threads")) {
        return Promise.resolve([{ is_read: 1, is_starred: 0 }]);
      }
      return Promise.resolve([]);
    });
    return () => capturedFolderSql;
  }

  function insertedLabels(): string[] {
    return mockDb.execute.mock.calls
      .filter((c) => String(c[0]).includes("INSERT OR IGNORE INTO thread_labels"))
      .map((c) => (c[1] as unknown[])[2] as string);
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("only the TRASH label remains when the sole message is trashed in-place", async () => {
    const getFolderSql = stubSelect({ nonTrashedFolderLabels: [], trashedCount: 1 });

    await recalculateThreadStats("acc-1", "th-1");

    // Folder→label derivation must exclude trashed messages.
    expect(getFolderSql()).toContain("is_trashed = 0");
    const labels = insertedLabels();
    expect(labels).toContain("TRASH");
    expect(labels).not.toContain("INBOX");
  });

  it("keeps INBOX (from the surviving message) and adds TRASH when one of several is trashed", async () => {
    stubSelect({ nonTrashedFolderLabels: ["INBOX"], trashedCount: 1 });

    await recalculateThreadStats("acc-1", "th-1");

    const labels = insertedLabels();
    expect(labels).toContain("INBOX");
    expect(labels).toContain("TRASH");
  });

  it("keeps the user's own labels: they are not derivable from folders", async () => {
    // A custom label on IMAP lives only in thread_labels (no mapped folder, or a
    // mapped one whose folder label id differs). Wiping it here erased every AI
    // auto-label as soon as the user saved a reply draft or sent a reply.
    stubSelect({ nonTrashedFolderLabels: ["INBOX", "SENT"], trashedCount: 0 });

    await recalculateThreadStats("acc-1", "th-1");

    const wipes = mockDb.execute.mock.calls
      .map((c) => String(c[0]))
      .filter((sql) => sql.includes("DELETE FROM thread_labels"));
    expect(wipes).toHaveLength(1);
    expect(wipes[0]).toContain("NOT IN (SELECT id FROM user_labels WHERE account_id = $1)");
  });
});

describe("threads service - deleteAllThreadsForAccount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDb).mockResolvedValue(mockDb as unknown as Awaited<ReturnType<typeof getDb>>);
  });

  it("deletes all threads for the given account", async () => {
    await deleteAllThreadsForAccount("acc-1");

    expect(mockDb.execute).toHaveBeenCalledWith(
      "DELETE FROM threads WHERE account_id = $1",
      ["acc-1"],
    );
  });
});

describe("threads service - mute", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDb).mockResolvedValue(mockDb as unknown as Awaited<ReturnType<typeof getDb>>);
  });

  describe("muteThread", () => {
    it("calls db.execute with correct SQL to set is_muted = 1", async () => {
      await muteThread("acc-1", "thread-1");

      expect(mockDb.execute).toHaveBeenCalledWith(
        "UPDATE threads SET is_muted = 1, urgency_score = 0.05 WHERE account_id = $1 AND id = $2",
        ["acc-1", "thread-1"],
      );
    });
  });

  describe("unmuteThread", () => {
    it("calls db.execute with correct SQL to set is_muted = 0", async () => {
      await unmuteThread("acc-1", "thread-1");

      expect(mockDb.execute).toHaveBeenCalledWith(
        "UPDATE threads SET is_muted = 0 WHERE account_id = $1 AND id = $2",
        ["acc-1", "thread-1"],
      );
    });
  });

  describe("getMutedThreadIds", () => {
    it("returns a Set of muted thread IDs", async () => {
      mockDb.select.mockResolvedValueOnce([
        { id: "thread-1" },
        { id: "thread-3" },
      ]);

      const result = await getMutedThreadIds("acc-1");

      expect(mockDb.select).toHaveBeenCalledWith(
        "SELECT id FROM threads WHERE account_id = $1 AND is_muted = 1",
        ["acc-1"],
      );
      expect(result).toBeInstanceOf(Set);
      expect(result.size).toBe(2);
      expect(result.has("thread-1")).toBe(true);
      expect(result.has("thread-3")).toBe(true);
    });

    it("returns an empty Set when no threads are muted", async () => {
      mockDb.select.mockResolvedValueOnce([]);

      const result = await getMutedThreadIds("acc-1");

      expect(result.size).toBe(0);
    });
  });

  describe("getUnreadCountsByLabel", () => {
    // Regression: a conversation that spans folders (an unread INBOX/SPAM reply
    // plus older, already-read messages sitting in Trash) must NOT put a phantom
    // "1" on the Trash folder. The per-label count must come from messages that
    // belong to each label's folder view, never the thread-level is_read flag.
    it("counts unread from folder-appropriate messages, not the thread is_read flag", async () => {
      let capturedSql = "";
      mockDb.select.mockImplementationOnce((sql: string) => {
        capturedSql = sql;
        return Promise.resolve([]);
      });

      await getUnreadCountsByLabel("acc-1");

      // Must not gate the whole query on the thread-level flag...
      expect(capturedSql).not.toContain("t.is_read = 0");
      // ...but count trashed-unread for TRASH and non-trashed-unread otherwise.
      expect(capturedSql).toContain("tl.label_id = 'TRASH'");
      expect(capturedSql).toContain("mu.is_read = 0 AND mu.is_draft = 0 AND mu.is_trashed = 1");
      expect(capturedSql).toContain("mu.is_read = 0 AND mu.is_draft = 0 AND mu.is_trashed = 0");
    });

    it("maps rows into a label→count record", async () => {
      mockDb.select.mockResolvedValueOnce([
        { label_id: "INBOX", count: 3 },
        { label_id: "SPAM", count: 1 },
      ]);

      const result = await getUnreadCountsByLabel("acc-1");

      expect(result).toEqual({ INBOX: 3, SPAM: 1 });
    });
  });

  // Regression: a stale thread-level is_read=0 (left behind when a message is
  // removed from a thread without recomputing flags) produced a phantom Inbox
  // badge while the "unread" smart folder — which counts actual messages —
  // showed 0. Every Inbox/category/global count must be message-based.
  describe("Inbox unread counts are message-based, not thread-flag based", () => {
    it("getUnreadCountsByCategory counts non-trashed unread INBOX messages", async () => {
      let capturedSql = "";
      mockDb.select.mockImplementationOnce((sql: string) => {
        capturedSql = sql;
        return Promise.resolve([]);
      });

      await getUnreadCountsByCategory("acc-1");

      expect(capturedSql).not.toContain("t.is_read = 0");
      expect(capturedSql).toContain("mu.is_read = 0 AND mu.is_draft = 0 AND mu.is_trashed = 0");
    });

    it("getUnreadInboxCount counts non-trashed unread INBOX messages", async () => {
      let capturedSql = "";
      mockDb.select.mockImplementationOnce((sql: string) => {
        capturedSql = sql;
        return Promise.resolve([{ count: 0 }]);
      });

      await getUnreadInboxCount("acc-1");

      expect(capturedSql).not.toContain("t.is_read = 0");
      expect(capturedSql).toContain("mu.is_read = 0 AND mu.is_draft = 0 AND mu.is_trashed = 0");
    });

    it("getGlobalUnreadCounts splits TRASH from other labels and ignores the thread flag", async () => {
      let capturedSql = "";
      mockDb.select.mockImplementationOnce((sql: string) => {
        capturedSql = sql;
        return Promise.resolve([]);
      });

      await getGlobalUnreadCounts(["acc-1"]);

      expect(capturedSql).not.toContain("t.is_read = 0");
      expect(capturedSql).toContain("tl.label_id = 'TRASH'");
      expect(capturedSql).toContain("mu.is_read = 0 AND mu.is_draft = 0 AND mu.is_trashed = 1");
      expect(capturedSql).toContain("mu.is_read = 0 AND mu.is_draft = 0 AND mu.is_trashed = 0");
    });
  });
});
