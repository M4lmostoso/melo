// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Node's built-in SQLite, imported through a variable so Vite never bundles it
// (same pattern as snoozeManager.test.ts); older runtimes skip the suite.
type SqliteModule = typeof import("node:sqlite");
const sqliteSpecifier = "node:sqlite";
const sqlite = (await import(/* @vite-ignore */ sqliteSpecifier).catch(
  () => null,
)) as SqliteModule | null;
const DatabaseSync = sqlite?.DatabaseSync;
const describeSqlite = describe.skipIf(!DatabaseSync);

const h = vi.hoisted(() => ({
  db: null as unknown,
  raw: null as unknown,
  setting: null as string | null,
  cancel: vi.fn(async (_id: string) => true),
  runExpired: vi.fn(async (_id: string) => true),
}));

vi.mock("@/services/db/connection", () => ({
  getDb: vi.fn(async () => h.db),
  // Like the Rust command: ?N placeholders, all-or-nothing.
  executeAtomicBatch: vi.fn(async (stmts: { sql: string; params?: unknown[] }[]) => {
    const raw = h.raw as { exec: (s: string) => void; prepare: (s: string) => { run: (...p: unknown[]) => void } };
    raw.exec("BEGIN");
    try {
      for (const s of stmts) raw.prepare(s.sql).run(...((s.params ?? []) as unknown[]));
      raw.exec("COMMIT");
    } catch (err) {
      raw.exec("ROLLBACK");
      throw err;
    }
    return stmts.length;
  }),
}));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn(async () => h.setting) }));
vi.mock("@/services/db/pendingOperations", () => ({ cancelUndoOperation: h.cancel }));
vi.mock("@/services/queue/queueProcessor", () => ({ runExpiredUndoOperation: h.runExpired }));
vi.mock("@/services/badgeManager", () => ({ updateBadgeCount: vi.fn(async () => {}) }));
vi.mock("@/i18n", () => ({ t: (key: string) => key }));

vi.stubGlobal("window", { dispatchEvent: vi.fn() });
vi.stubGlobal("Event", class { constructor(public type: string) {} });

import {
  snapshotThread,
  restoreThreadSnapshot,
  createUndoBatch,
  commitUndoBatch,
  undoLast,
  hasUndoableAction,
  getUndoWindowSeconds,
} from "./undoActions";
import {
  softDeleteAutoTasksForTrashedThread,
  restoreAutoTasksForUntrashedThread,
  softDeleteTask,
  restoreTask,
} from "@/services/db/tasks";
import { useToastStore } from "@/stores/toastStore";
import { MIGRATIONS_IMAP } from "@/services/db/migrations/imap";

type Db = InstanceType<NonNullable<typeof DatabaseSync>>;
let db: Db;

function adapter(d: Db) {
  const bind = (params: unknown[] = []) => {
    const named: Record<string, unknown> = {};
    params.forEach((p, i) => { named[String(i + 1)] = p as never; });
    return named;
  };
  return {
    select: async <T>(sql: string, params?: unknown[]): Promise<T> =>
      d.prepare(sql).all(bind(params)) as unknown as T,
    execute: async (sql: string, params?: unknown[]) => {
      const r = d.prepare(sql).run(bind(params));
      return { rowsAffected: Number(r.changes), lastInsertId: Number(r.lastInsertRowid) };
    },
  };
}

const MIGRATION_75 = MIGRATIONS_IMAP.find((m) => m.version === 75)!.sql;
const MIGRATION_84 = MIGRATIONS_IMAP.find((m) => m.version === 84)!.sql;

function labels(threadId: string): string[] {
  return (
    db.prepare("SELECT label_id FROM thread_labels WHERE thread_id = ? ORDER BY label_id").all(threadId) as {
      label_id: string;
    }[]
  ).map((r) => r.label_id);
}

function state(threadId: string) {
  return {
    thread: db.prepare("SELECT * FROM threads WHERE id = ?").get(threadId),
    labels: labels(threadId),
    messages: db.prepare("SELECT * FROM messages WHERE thread_id = ? ORDER BY id").all(threadId),
  };
}

/** What applyLocalDbUpdate does for `trash` (plus ending a snooze). */
function localTrash(threadId: string) {
  db.prepare(
    "UPDATE threads SET is_snoozed = 0, snooze_until = NULL, snooze_since = NULL, snooze_until_reply = 0, is_read = 1 WHERE id = ?",
  ).run(threadId);
  db.prepare("DELETE FROM thread_labels WHERE thread_id = ? AND label_id IN ('INBOX','SNOOZED','SPAM','SENT','DRAFT')").run(threadId);
  db.prepare("INSERT OR IGNORE INTO thread_labels VALUES ('acc', ?, 'TRASH')").run(threadId);
  db.prepare(`UPDATE messages SET is_trashed = 1, is_read = 1, gmail_label_ids = '["TRASH"]' WHERE thread_id = ?`).run(threadId);
}

function localArchive(threadId: string) {
  db.prepare("DELETE FROM thread_labels WHERE thread_id = ? AND label_id = 'INBOX'").run(threadId);
}

describeSqlite("undoActions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.cancel.mockResolvedValue(true);
    h.setting = null;
    useToastStore.setState({ toasts: [] });
    db = new DatabaseSync!(":memory:");
    db.exec(`
      CREATE TABLE threads (
        id TEXT, account_id TEXT, is_read INTEGER DEFAULT 0, is_starred INTEGER DEFAULT 0,
        is_snoozed INTEGER DEFAULT 0, snooze_until INTEGER, snooze_since INTEGER,
        PRIMARY KEY (account_id, id)
      );
      CREATE TABLE thread_labels (
        account_id TEXT, thread_id TEXT, label_id TEXT,
        PRIMARY KEY (account_id, thread_id, label_id)
      );
      CREATE TABLE messages (
        id TEXT, account_id TEXT, thread_id TEXT, is_read INTEGER DEFAULT 0,
        is_starred INTEGER DEFAULT 0, is_trashed INTEGER DEFAULT 0, gmail_label_ids TEXT
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, thread_id TEXT, thread_account_id TEXT,
        source TEXT NOT NULL DEFAULT 'manual', is_completed INTEGER DEFAULT 0,
        deleted_at INTEGER, updated_at INTEGER
      );
    `);
    db.exec(MIGRATION_84);
    // snooze_until_reply + the snooze-hold trigger, exactly as shipped.
    db.exec(MIGRATION_75);
    db.exec(`
      INSERT INTO threads (id, account_id, is_read, is_starred) VALUES ('t1', 'acc', 0, 1);
      INSERT INTO thread_labels VALUES ('acc', 't1', 'INBOX'), ('acc', 't1', 'UNREAD'), ('acc', 't1', 'lbl-x');
      INSERT INTO messages VALUES ('m1', 'acc', 't1', 0, 1, 0, '["INBOX","UNREAD"]');
      INSERT INTO messages VALUES ('m2', 'acc', 't1', 1, 0, 0, '["INBOX"]');
    `);
    h.raw = db;
    h.db = adapter(db);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("puts back labels, read/star and trash flags exactly as they were", async () => {
    const before = state("t1");
    const snap = await snapshotThread("acc", "t1");
    localTrash("t1");
    expect(labels("t1")).toEqual(["TRASH", "UNREAD", "lbl-x"]);

    await restoreThreadSnapshot(snap);
    expect(state("t1")).toEqual(before);
  });

  describe("auto tasks follow the thread into and out of Trash", () => {
    function deleted(): Record<string, [number, number]> {
      const rows = db.prepare("SELECT id, deleted_at, deleted_with_thread FROM tasks ORDER BY id").all() as {
        id: string; deleted_at: number | null; deleted_with_thread: number;
      }[];
      return Object.fromEntries(rows.map((r) => [r.id, [r.deleted_at == null ? 0 : 1, r.deleted_with_thread]]));
    }

    beforeEach(() => {
      db.exec(`
        INSERT INTO tasks (id, thread_id, thread_account_id, source, is_completed, deleted_at) VALUES
          ('auto-open', 't1', 'acc', 'auto', 0, NULL),
          ('auto-done', 't1', 'acc', 'auto', 1, NULL),
          ('auto-user-deleted', 't1', 'acc', 'auto', 0, 100),
          ('manual', 't1', 'acc', 'manual', 0, NULL),
          ('other-thread', 't2', 'acc', 'auto', 0, NULL);
      `);
    });

    it("trash deletes only the thread's open auto tasks; undo brings back exactly those", async () => {
      const snap = await snapshotThread("acc", "t1");
      localTrash("t1");
      expect(await softDeleteAutoTasksForTrashedThread("acc", "t1")).toBe(1);
      expect(deleted()).toEqual({
        "auto-open": [1, 1],
        "auto-done": [0, 0],
        "auto-user-deleted": [1, 0],
        manual: [0, 0],
        "other-thread": [0, 0],
      });

      await restoreThreadSnapshot(snap);
      expect(deleted()).toEqual({
        "auto-open": [0, 0],
        "auto-done": [0, 0],
        "auto-user-deleted": [1, 0],
        manual: [0, 0],
        "other-thread": [0, 0],
      });
    });

    it("undoing an action on a thread already in Trash does not resurrect its tasks", async () => {
      localTrash("t1");
      await softDeleteAutoTasksForTrashedThread("acc", "t1");
      const snap = await snapshotThread("acc", "t1");
      await restoreThreadSnapshot(snap);
      expect(deleted()["auto-open"]).toEqual([1, 1]);
    });

    it("a task restored then deleted by hand is not brought back by a later untrash", async () => {
      await softDeleteAutoTasksForTrashedThread("acc", "t1");
      await restoreTask("auto-open");
      await softDeleteTask("auto-open");
      expect(await restoreAutoTasksForUntrashedThread("acc", "t1")).toBe(0);
      expect(deleted()["auto-open"]).toEqual([1, 0]);
    });
  });

  it("restores INBOX on a thread that was not snoozed (trigger lets it through)", async () => {
    const snap = await snapshotThread("acc", "t1");
    localArchive("t1");
    await restoreThreadSnapshot(snap);
    expect(labels("t1")).toContain("INBOX");
  });

  it("puts a snooze ended by the action back in place", async () => {
    db.exec(`
      UPDATE threads SET is_snoozed = 1, snooze_until = 9999999999, snooze_since = 1, snooze_until_reply = 1 WHERE id = 't1';
      DELETE FROM thread_labels WHERE thread_id = 't1' AND label_id = 'INBOX';
      INSERT INTO thread_labels VALUES ('acc', 't1', 'SNOOZED');
    `);
    const before = state("t1");
    const snap = await snapshotThread("acc", "t1");
    localTrash("t1");

    await restoreThreadSnapshot(snap);
    expect(state("t1")).toEqual(before);
    expect(labels("t1")).not.toContain("INBOX");
  });

  it("Undo cancels every queued op and restores the oldest snapshot last", async () => {
    vi.useFakeTimers();
    const before = state("t1");
    const undo = createUndoBatch();
    undo.delaySeconds = 5;
    // Two actions on the same thread in one gesture (label + remove INBOX).
    undo.entries.push({ opId: "op-1", snapshot: await snapshotThread("acc", "t1") });
    db.prepare("INSERT INTO thread_labels VALUES ('acc', 't1', 'lbl-y')").run();
    undo.entries.push({ opId: "op-2", snapshot: await snapshotThread("acc", "t1") });
    localArchive("t1");

    commitUndoBatch(undo, "Moved");
    expect(useToastStore.getState().toasts[0]?.action?.label).toBe("undo.action");

    expect(await undoLast()).toBe(true);
    expect(h.cancel.mock.calls.map((c) => c[0]).sort()).toEqual(["op-1", "op-2"]);
    expect(state("t1")).toEqual(before);
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual(["undo.done"]);
    expect(hasUndoableAction()).toBe(false);

    // The window timer no longer runs anything.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.runExpired).not.toHaveBeenCalled();
  });

  it("too late: leaves the local state alone and says so", async () => {
    h.cancel.mockResolvedValue(false);
    const undo = createUndoBatch();
    undo.delaySeconds = 5;
    undo.entries.push({ opId: "op-1", snapshot: await snapshotThread("acc", "t1") });
    localArchive("t1");

    commitUndoBatch(undo, "Archived");
    await undoLast();
    expect(labels("t1")).not.toContain("INBOX");
    expect(useToastStore.getState().toasts.map((t) => t.kind)).toEqual(["warning"]);
  });

  it("when the window closes, runs each op and drops the toast", async () => {
    vi.useFakeTimers();
    const undo = createUndoBatch();
    undo.delaySeconds = 5;
    undo.entries.push({ opId: "op-1", snapshot: await snapshotThread("acc", "t1") });
    commitUndoBatch(undo, "Archived");

    await vi.advanceTimersByTimeAsync(4_999);
    expect(h.runExpired).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(h.runExpired).toHaveBeenCalledWith("op-1"));
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(await undoLast()).toBe(false);
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it("shows nothing for a gesture with no deferred action", () => {
    commitUndoBatch(createUndoBatch(), "Archived");
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("reads the window from settings: default 5, 0 disables, junk falls back", async () => {
    expect(await getUndoWindowSeconds()).toBe(5);
    h.setting = "0";
    expect(await getUndoWindowSeconds()).toBe(0);
    h.setting = "abc";
    expect(await getUndoWindowSeconds()).toBe(5);
    h.setting = "20";
    expect(await getUndoWindowSeconds()).toBe(20);
  });
});
