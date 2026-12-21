// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from "vitest";

// Node's built-in SQLite, imported through a variable so Vite never bundles it
// (same pattern as purgeGhostDrafts.test.ts); older runtimes skip the suite.
type SqliteModule = typeof import("node:sqlite");
const sqliteSpecifier = "node:sqlite";
const sqlite = (await import(/* @vite-ignore */ sqliteSpecifier).catch(
  () => null,
)) as SqliteModule | null;
const DatabaseSync = sqlite?.DatabaseSync;
const describeSqlite = describe.skipIf(!DatabaseSync);

const conn = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("../db/connection", () => ({
  getDb: vi.fn(async () => conn.db),
  withTransaction: vi.fn(async (fn: (db: unknown) => Promise<void>) => fn(conn.db)),
}));
vi.mock("../notifications/notificationManager", () => ({ notifySnoozeReturn: vi.fn() }));
vi.mock("../emailActions", () => ({ markThreadRead: vi.fn(async () => ({ success: true })) }));
vi.mock("../backgroundCheckers", () => ({
  createBackgroundChecker: () => ({ start: vi.fn(), stop: vi.fn() }),
}));

// The checker pings the UI through window events; node has no window.
vi.stubGlobal("window", { dispatchEvent: vi.fn() });
vi.stubGlobal("Event", class { constructor(public type: string) {} });

import {
  checkSnoozedThreads,
  snoozeThread,
  unsnoozeThread,
  getSnoozeHeldThreadIds,
} from "./snoozeManager";
import { MIGRATIONS_IMAP } from "../db/migrations/imap";
import { notifySnoozeReturn } from "../notifications/notificationManager";
import { markThreadRead } from "../emailActions";

type Db = InstanceType<NonNullable<typeof DatabaseSync>>;

function adapter(db: Db) {
  const bind = (params: unknown[] = []) => {
    const named: Record<string, unknown> = {};
    params.forEach((p, i) => { named[String(i + 1)] = p as never; });
    return named;
  };
  return {
    select: async <T>(sql: string, params?: unknown[]): Promise<T> =>
      db.prepare(sql).all(bind(params)) as unknown as T,
    execute: async (sql: string, params?: unknown[]) => {
      const r = db.prepare(sql).run(bind(params));
      return { rowsAffected: Number(r.changes), lastInsertId: Number(r.lastInsertRowid) };
    },
  };
}

let db: Db;
const nowSec = () => Math.floor(Date.now() / 1000);

function labels(threadId: string): string[] {
  return (
    db.prepare("SELECT label_id FROM thread_labels WHERE thread_id = ? ORDER BY label_id").all(threadId) as {
      label_id: string;
    }[]
  ).map((r) => r.label_id);
}

function threadRow(threadId: string) {
  return db.prepare("SELECT * FROM threads WHERE id = ?").get(threadId) as Record<string, unknown>;
}

const MIGRATION_75 = MIGRATIONS_IMAP.find((m) => m.version === 75)!.sql;

/** Snooze `threadId` now, then pretend the snooze time has passed. */
async function snoozeAndExpire(threadId: string, untilReply = false) {
  await snoozeThread("acc", threadId, nowSec() + 3600, { untilReply });
  expire(threadId);
}

function expire(threadId: string) {
  db.prepare("UPDATE threads SET snooze_until = ? WHERE id = ?").run(nowSec() - 1, threadId);
}

/**
 * What the Rust sink does on every sync touching a thread: drop every non-user
 * label, then insert the labels derived from the messages.
 */
function syncRebuild(threadId: string, labelIds: string[]) {
  db.prepare("DELETE FROM thread_labels WHERE thread_id = ?").run(threadId);
  for (const l of labelIds) {
    db.prepare("INSERT OR IGNORE INTO thread_labels VALUES ('acc', ?, ?)").run(threadId, l);
  }
}

/** A message arriving in the thread, stored the way the sync stores it. */
function reply(threadId: string, from: string) {
  db.prepare(
    "INSERT INTO messages (id, account_id, thread_id, from_address, date) VALUES (?, 'acc', ?, ?, ?)",
  ).run(`r-${threadId}-${from}`, threadId, from, Date.now() + 1000);
  syncRebuild(threadId, ["INBOX", "UNREAD"]);
}

describeSqlite("snoozeManager", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db = new DatabaseSync!(":memory:");
    db.exec(`
      CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT, imap_username TEXT);
      CREATE TABLE send_as_aliases (id TEXT, account_id TEXT, email TEXT);
      CREATE TABLE threads (
        id TEXT, account_id TEXT, subject TEXT,
        is_snoozed INTEGER DEFAULT 0, snooze_until INTEGER, snooze_since INTEGER,
        PRIMARY KEY (account_id, id)
      );
      CREATE TABLE thread_labels (
        account_id TEXT, thread_id TEXT, label_id TEXT,
        PRIMARY KEY (account_id, thread_id, label_id)
      );
      CREATE TABLE messages (
        id TEXT, account_id TEXT, thread_id TEXT, from_address TEXT, date INTEGER,
        is_draft INTEGER DEFAULT 0, is_trashed INTEGER DEFAULT 0
      );
      INSERT INTO accounts VALUES ('acc', 'me@example.com', NULL);
      INSERT INTO send_as_aliases VALUES ('al', 'acc', 'alias@example.com');
      INSERT INTO threads (id, account_id, subject) VALUES ('t1', 'acc', 'Offer');
      INSERT INTO thread_labels VALUES ('acc', 't1', 'INBOX');
    `);
    db.exec(MIGRATION_75);
    conn.db = adapter(db);
  });

  it("snoozing moves the thread from INBOX to SNOOZED and records when and how", async () => {
    await snoozeThread("acc", "t1", nowSec() + 3600, { untilReply: true });
    expect(labels("t1")).toEqual(["SNOOZED"]);
    expect(threadRow("t1")).toMatchObject({ is_snoozed: 1, snooze_until_reply: 1 });
    expect(threadRow("t1").snooze_since).toBeGreaterThanOrEqual(nowSec() - 1);
  });

  it("at expiry: back to INBOX, out of SNOOZED, notified", async () => {
    await snoozeAndExpire("t1");
    await checkSnoozedThreads();
    expect(labels("t1")).toEqual(["INBOX"]);
    expect(threadRow("t1")).toMatchObject({ is_snoozed: 0, snooze_until: null, snooze_since: null });
    expect(notifySnoozeReturn).toHaveBeenCalledWith("Offer");
  });

  it("at expiry the latest message comes back unread (through markThreadRead, so the server follows)", async () => {
    db.prepare(
      "INSERT INTO messages (id, account_id, thread_id, from_address, date) VALUES ('m-old', 'acc', 't1', 'a@x.com', ?), ('m-new', 'acc', 't1', 'a@x.com', ?)",
    ).run(Date.now() - 2000, Date.now() - 1000);
    await snoozeAndExpire("t1");
    await checkSnoozedThreads();
    expect(markThreadRead).toHaveBeenCalledWith("acc", "t1", ["m-new"], false);
  });

  it("a snooze still running is not marked unread", async () => {
    await snoozeThread("acc", "t1", nowSec() + 3600);
    await checkSnoozedThreads();
    expect(markThreadRead).not.toHaveBeenCalled();
  });

  describe("plain snooze holds until its time", () => {
    it("a reply stored by the sync does not bring it back", async () => {
      await snoozeThread("acc", "t1", nowSec() + 3600);
      reply("t1", "client@acme.com");
      expect(labels("t1")).toEqual(["SNOOZED", "UNREAD"]);
      await checkSnoozedThreads();
      expect(threadRow("t1")).toMatchObject({ is_snoozed: 1 });
      expect(labels("t1")).not.toContain("INBOX");
    });

    it("any other label rebuild (e.g. read on the phone) does not either", async () => {
      await snoozeThread("acc", "t1", nowSec() + 3600);
      syncRebuild("t1", ["INBOX"]);
      expect(labels("t1")).toEqual(["SNOOZED"]);
    });

    it("comes back at expiry even after replies", async () => {
      await snoozeThread("acc", "t1", nowSec() + 3600);
      reply("t1", "client@acme.com");
      expire("t1");
      await checkSnoozedThreads();
      expect(labels("t1")).toEqual(["INBOX", "UNREAD"]);
      expect(notifySnoozeReturn).toHaveBeenCalled();
    });

    it("its new-mail notifications are suppressed, until-reply ones are not", async () => {
      db.exec("INSERT INTO threads (id, account_id, subject) VALUES ('t2', 'acc', 'Quote')");
      await snoozeThread("acc", "t1", nowSec() + 3600);
      await snoozeThread("acc", "t2", nowSec() + 3600, { untilReply: true });
      expect([...(await getSnoozeHeldThreadIds("acc"))]).toEqual(["t1"]);
    });
  });

  describe("until-reply snooze", () => {
    it("a reply from someone else brings it back at once, silently", async () => {
      await snoozeThread("acc", "t1", nowSec() + 3600, { untilReply: true });
      reply("t1", "client@acme.com");
      expect(labels("t1")).not.toContain("INBOX"); // held until the check runs
      await checkSnoozedThreads();
      expect(labels("t1")).toEqual(["INBOX", "UNREAD"]);
      expect(threadRow("t1")).toMatchObject({ is_snoozed: 0, snooze_until_reply: 0 });
      expect(notifySnoozeReturn).not.toHaveBeenCalled();
    });

    it("the user's own reply (from an alias) does not end it", async () => {
      await snoozeThread("acc", "t1", nowSec() + 3600, { untilReply: true });
      reply("t1", "alias@example.com");
      await checkSnoozedThreads();
      expect(threadRow("t1")).toMatchObject({ is_snoozed: 1 });
    });

    it("mail older than the snooze is not a reply", async () => {
      db.prepare(
        "INSERT INTO messages (id, account_id, thread_id, from_address, date) VALUES ('old', 'acc', 't1', 'client@acme.com', ?)",
      ).run(Date.now() - 86_400_000);
      await snoozeThread("acc", "t1", nowSec() + 3600, { untilReply: true });
      await checkSnoozedThreads();
      expect(threadRow("t1")).toMatchObject({ is_snoozed: 1 });
    });
  });

  it("re-adds SNOOZED when a rebuild without INBOX dropped it", async () => {
    await snoozeThread("acc", "t1", nowSec() + 3600);
    syncRebuild("t1", ["STARRED"]);
    expect(labels("t1")).toEqual(["STARRED"]);
    await checkSnoozedThreads();
    expect(labels("t1")).toEqual(["SNOOZED", "STARRED"]);
  });

  it("unsnooze: back to INBOX at once (the trigger lets it through), no notification", async () => {
    await snoozeThread("acc", "t1", nowSec() + 3600);
    await unsnoozeThread("acc", "t1");
    expect(labels("t1")).toEqual(["INBOX"]);
    expect(threadRow("t1")).toMatchObject({ is_snoozed: 0, snooze_until: null, snooze_since: null });
    await checkSnoozedThreads();
    expect(notifySnoozeReturn).not.toHaveBeenCalled();
    expect(markThreadRead).not.toHaveBeenCalled();
  });

  it("overlapping checks share one run (no double notification)", async () => {
    await snoozeAndExpire("t1");
    await Promise.all([checkSnoozedThreads(), checkSnoozedThreads()]);
    expect(notifySnoozeReturn).toHaveBeenCalledTimes(1);
  });
});

describeSqlite("migration 75", () => {
  it("closes snoozes a sync had already brought back, keeps the others", () => {
    const mdb = new DatabaseSync!(":memory:");
    mdb.exec(`
      CREATE TABLE threads (
        id TEXT, account_id TEXT, is_snoozed INTEGER DEFAULT 0, snooze_until INTEGER, snooze_since INTEGER,
        PRIMARY KEY (account_id, id)
      );
      CREATE TABLE thread_labels (account_id TEXT, thread_id TEXT, label_id TEXT,
        PRIMARY KEY (account_id, thread_id, label_id));
      INSERT INTO threads VALUES ('back', 'acc', 1, 9999999999, 1), ('held', 'acc', 1, 9999999999, 1);
      INSERT INTO thread_labels VALUES ('acc', 'back', 'INBOX'), ('acc', 'back', 'SNOOZED'), ('acc', 'held', 'SNOOZED');
    `);
    mdb.exec(MIGRATION_75);
    const rows = mdb.prepare("SELECT id, is_snoozed FROM threads ORDER BY id").all();
    expect(rows).toEqual([
      { id: "back", is_snoozed: 0 },
      { id: "held", is_snoozed: 1 },
    ]);
    const lbls = mdb.prepare("SELECT thread_id, label_id FROM thread_labels ORDER BY thread_id, label_id").all();
    expect(lbls).toEqual([
      { thread_id: "back", label_id: "INBOX" },
      { thread_id: "held", label_id: "SNOOZED" },
    ]);
  });
});
