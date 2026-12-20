import {
  getTasksForAccount,
  getTaskById,
  getTasksForThread,
  getSubtasks,
  insertTask,
  updateTask,
  deleteTask,
  completeTask,
  uncompleteTask,
  reorderTasks,
  getIncompleteTaskCount,
  getTaskTags,
  upsertTaskTag,
  deleteTaskTag,
} from "./tasks";
import { getDb } from "./connection";

vi.mock("./connection", () => ({
  getDb: vi.fn(),
}));

const mockDb = {
  select: vi.fn(),
  execute: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getDb).mockResolvedValue(mockDb as never);
});

describe("tasks DB service", () => {
  describe("getTasksForAccount", () => {
    it("fetches incomplete tasks by default", async () => {
      mockDb.select.mockResolvedValue([]);
      await getTasksForAccount("acc1");
      expect(mockDb.select).toHaveBeenCalledWith(
        expect.stringContaining("is_completed = 0"),
        ["acc1"],
      );
    });

    it("includes completed tasks when requested", async () => {
      mockDb.select.mockResolvedValue([]);
      await getTasksForAccount("acc1", true);
      expect(mockDb.select).toHaveBeenCalledWith(
        expect.not.stringContaining("is_completed = 0"),
        ["acc1"],
      );
    });
  });

  describe("getTaskById", () => {
    it("returns task when found", async () => {
      const task = { id: "t1", title: "Test" };
      mockDb.select.mockResolvedValue([task]);
      const result = await getTaskById("t1");
      expect(result).toEqual(task);
    });

    it("returns null when not found", async () => {
      mockDb.select.mockResolvedValue([]);
      const result = await getTaskById("nonexistent");
      expect(result).toBeNull();
    });
  });

  describe("getTasksForThread", () => {
    it("queries by thread_account_id and thread_id", async () => {
      mockDb.select.mockResolvedValue([]);
      await getTasksForThread("acc1", "thread1");
      expect(mockDb.select).toHaveBeenCalledWith(
        expect.stringContaining("thread_account_id = $1 AND thread_id = $2"),
        ["acc1", "thread1"],
      );
    });
  });

  describe("getSubtasks", () => {
    it("queries by parent_id", async () => {
      mockDb.select.mockResolvedValue([]);
      await getSubtasks("parent1");
      expect(mockDb.select).toHaveBeenCalledWith(
        expect.stringContaining("parent_id = $1"),
        ["parent1"],
      );
    });
  });

  describe("insertTask", () => {
    it("inserts a task with defaults", async () => {
      const id = await insertTask({ accountId: "acc1", title: "Buy milk" });
      expect(id).toBeTruthy();
      expect(mockDb.execute).toHaveBeenCalledWith(
        expect.stringContaining("INSERT INTO tasks"),
        expect.arrayContaining(["acc1", "Buy milk"]),
      );
    });

    it("uses provided id if given", async () => {
      const id = await insertTask({ id: "custom-id", accountId: "acc1", title: "Test" });
      expect(id).toBe("custom-id");
    });
  });

  describe("updateTask", () => {
    it("updates specified fields", async () => {
      await updateTask("t1", { title: "Updated", priority: "high" });
      expect(mockDb.execute).toHaveBeenCalledWith(
        expect.stringContaining("UPDATE tasks SET"),
        expect.arrayContaining(["Updated", "high", "t1"]),
      );
    });

    it("links a task to a thread (thread_id + thread_account_id)", async () => {
      await updateTask("t1", { threadId: "imap-thread-abc", threadAccountId: "acc-1" });
      expect(mockDb.execute).toHaveBeenCalledWith(
        expect.stringContaining("thread_id ="),
        expect.arrayContaining(["imap-thread-abc", "acc-1", "t1"]),
      );
      expect(mockDb.execute).toHaveBeenCalledWith(
        expect.stringContaining("thread_account_id ="),
        expect.anything(),
      );
    });
  });

  describe("deleteTask", () => {
    it("deletes by id", async () => {
      await deleteTask("t1");
      expect(mockDb.execute).toHaveBeenCalledWith(
        "DELETE FROM tasks WHERE id = $1",
        ["t1"],
      );
    });
  });

  describe("completeTask", () => {
    it("sets is_completed and completed_at", async () => {
      await completeTask("t1");
      expect(mockDb.execute).toHaveBeenCalledWith(
        expect.stringContaining("is_completed = 1"),
        ["t1"],
      );
    });
  });

  describe("uncompleteTask", () => {
    it("clears is_completed and completed_at", async () => {
      await uncompleteTask("t1");
      expect(mockDb.execute).toHaveBeenCalledWith(
        expect.stringContaining("is_completed = 0"),
        ["t1"],
      );
    });
  });

  describe("reorderTasks", () => {
    it("updates sort_order for each task", async () => {
      await reorderTasks(["t1", "t2", "t3"]);
      expect(mockDb.execute).toHaveBeenCalledTimes(3);
      expect(mockDb.execute).toHaveBeenCalledWith(
        expect.stringContaining("sort_order = $1"),
        [0, "t1"],
      );
      expect(mockDb.execute).toHaveBeenCalledWith(
        expect.stringContaining("sort_order = $1"),
        [2, "t3"],
      );
    });
  });

  describe("getIncompleteTaskCount", () => {
    it("returns count", async () => {
      mockDb.select.mockResolvedValue([{ count: 5 }]);
      const result = await getIncompleteTaskCount("acc1");
      expect(result).toBe(5);
    });
  });

  describe("task tags", () => {
    it("getTaskTags queries correctly", async () => {
      mockDb.select.mockResolvedValue([]);
      await getTaskTags("acc1");
      expect(mockDb.select).toHaveBeenCalled();
    });

    it("upsertTaskTag inserts with color", async () => {
      await upsertTaskTag("urgent", "acc1", "#ff0000");
      expect(mockDb.execute).toHaveBeenCalledWith(
        expect.stringContaining("INSERT INTO task_tags"),
        ["urgent", "acc1", "#ff0000"],
      );
    });

    it("deleteTaskTag removes tag", async () => {
      await deleteTaskTag("urgent", "acc1");
      expect(mockDb.execute).toHaveBeenCalledWith(
        expect.stringContaining("DELETE FROM task_tags"),
        ["urgent", "acc1"],
      );
    });
  });
});

describe("auto-task helpers", () => {
  it("purgeOldDeletedTasks keeps a tombstone of auto tasks before deleting them", async () => {
    const { purgeOldDeletedTasks } = await import("./tasks");
    mockDb.execute.mockResolvedValue({ rowsAffected: 0 });
    await purgeOldDeletedTasks(7);
    const sqls = mockDb.execute.mock.calls.map((c) => c[0] as string);
    const tomb = sqls.findIndex((s) => /INSERT OR IGNORE INTO auto_task_tombstones/.test(s) && /source = 'auto'/.test(s));
    const del = sqls.findIndex((s) => /DELETE FROM tasks/.test(s));
    expect(tomb).toBeGreaterThanOrEqual(0);
    expect(del).toBeGreaterThan(tomb);
  });

  it("hardDeleteTask keeps a tombstone of an auto task before deleting it", async () => {
    const { hardDeleteTask } = await import("./tasks");
    mockDb.execute.mockResolvedValue({ rowsAffected: 0 });
    await hardDeleteTask("t1");
    const sqls = mockDb.execute.mock.calls.map((c) => c[0] as string);
    expect(sqls[0]).toMatch(/INSERT OR IGNORE INTO auto_task_tombstones/);
    expect(sqls[1]).toMatch(/DELETE FROM tasks/);
  });

  it("getAutoTasksForThread numbers open, deleted and tombstoned tasks", async () => {
    const { getAutoTasksForThread } = await import("./tasks");
    mockDb.select
      .mockResolvedValueOnce([
        { id: "t1", direction: "incoming", title: "Ricevere offerta", due_date: 100, evidence: "ti mando", deleted_at: null },
        { id: "t2", direction: "outgoing", title: "Inviare disegni", due_date: null, evidence: null, deleted_at: 5 },
      ])
      .mockResolvedValueOnce([
        { id: "x", direction: "outgoing", title: "Vecchia", evidence: "e" },
      ]);
    const ctx = await getAutoTasksForThread("acc", "th");
    expect(ctx).toEqual([
      { ref: 1, taskId: "t1", direction: "incoming", title: "Ricevere offerta", due: 100, evidence: "ti mando", state: "open" },
      { ref: 2, taskId: "t2", direction: "outgoing", title: "Inviare disegni", due: null, evidence: null, state: "discarded" },
      { ref: 3, taskId: null, direction: "outgoing", title: "Vecchia", due: null, evidence: "e", state: "discarded" },
    ]);
    expect(mockDb.select.mock.calls[0]![0]).toMatch(/source = 'auto'[\s\S]*is_completed = 0/);
  });

  it("rescheduleAutoTask appends the note to the description", async () => {
    const { rescheduleAutoTask } = await import("./tasks");
    mockDb.execute.mockResolvedValue({ rowsAffected: 1 });
    await rescheduleAutoTask("t1", 200, "Rinviata");
    const [sql, params] = mockDb.execute.mock.calls[0]!;
    expect(sql).toMatch(/description = CASE WHEN description IS NULL OR description = '' THEN \$2 ELSE description \|\| char\(10\) \|\| char\(10\) \|\| \$2 END/);
    expect(params).toEqual([200, "Rinviata", "t1"]);
  });

  it("setDoneHint sets and clears the suggestion", async () => {
    const { setDoneHint } = await import("./tasks");
    mockDb.execute.mockResolvedValue({ rowsAffected: 1 });
    await setDoneHint("t1", { text: "ecco", from: "Rossi", at: 9, messageKey: "k" });
    expect(mockDb.execute.mock.calls[0]![1]).toEqual(["ecco", "Rossi", 9, "k", "t1"]);
    await setDoneHint("t1", null);
    expect(mockDb.execute.mock.calls[1]![1]).toEqual([null, null, null, null, "t1"]);
  });

  it("insertTask stores source, message key and evidence", async () => {
    mockDb.execute.mockResolvedValue({ rowsAffected: 1 });
    await insertTask({ accountId: "a", title: "x", source: "auto", sourceMessageKey: "k", evidence: "ev" });
    const [sql, params] = mockDb.execute.mock.calls[0]!;
    expect(sql).toMatch(/source, source_message_key, evidence/);
    expect(params!.slice(-3)).toEqual(["auto", "k", "ev"]);
  });
});

describe("autoTaskExists", () => {
  it("matches an auto task of the same message and sentence, deleted ones included", async () => {
    const { autoTaskExists } = await import("./tasks");
    mockDb.select.mockResolvedValueOnce([{ x: 1 }]);
    expect(await autoTaskExists("k@x", "ti mando")).toBe(true);
    const [sql, params] = mockDb.select.mock.calls[0]!;
    expect(sql).toMatch(/source_message_key = \$1 AND evidence = \$2/);
    expect(sql).not.toMatch(/deleted_at IS NULL/);
    expect(params).toEqual(["k@x", "ti mando"]);
    mockDb.select.mockResolvedValueOnce([]);
    expect(await autoTaskExists("k@x", "ti mando")).toBe(false);
  });
});

describe("deleteTask tombstone", () => {
  it("keeps a tombstone of an auto task before deleting it", async () => {
    mockDb.execute.mockResolvedValue({ rowsAffected: 0 });
    await deleteTask("t1");
    const sqls = mockDb.execute.mock.calls.map((c) => c[0] as string);
    expect(sqls[0]).toMatch(/INSERT OR IGNORE INTO auto_task_tombstones/);
    expect(sqls[1]).toMatch(/DELETE FROM tasks/);
  });
});
