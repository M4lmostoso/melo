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

vi.mock("./connection", () => ({ getDb: vi.fn() }));

import { getDb } from "./connection";
import {
  normalizeAddress,
  insertBlockedSender,
  removeBlockedSender,
  getBlockedSenderSet,
  findBlockableThreadIds,
  getLatestOtherSender,
} from "./blockedSenders";
import { MIGRATIONS_IMAP } from "./migrations/imap";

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
let n = 0;

function thread(id: string, labels: string[] = ["INBOX"]) {
  db.prepare("INSERT INTO threads (id, account_id) VALUES (?, 'acc')").run(id);
  for (const l of labels) db.prepare("INSERT INTO thread_labels VALUES ('acc', ?, ?)").run(id, l);
}

function msg(threadId: string, from: string, date = 1_765_000_000_000 + n, isDraft = 0) {
  n++;
  db.prepare(
    "INSERT INTO messages (id, account_id, thread_id, from_address, date, is_draft) VALUES (?, 'acc', ?, ?, ?, ?)",
  ).run(`m${n}`, threadId, from, date, isDraft);
}

describe("normalizeAddress", () => {
  it("lower-cases, trims and drops angle brackets", () => {
    expect(normalizeAddress("  <Mario@X.it> ")).toBe("mario@x.it");
    expect(normalizeAddress(null)).toBe("");
  });
});

describeSqlite("blocked senders", () => {
  beforeEach(() => {
    db = new DatabaseSync!(":memory:");
    db.exec(`
      CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT, imap_username TEXT);
      CREATE TABLE send_as_aliases (id TEXT, account_id TEXT, email TEXT);
      CREATE TABLE threads (id TEXT, account_id TEXT, PRIMARY KEY (account_id, id));
      CREATE TABLE thread_labels (account_id TEXT, thread_id TEXT, label_id TEXT,
        PRIMARY KEY (account_id, thread_id, label_id));
      CREATE TABLE messages (
        id TEXT, account_id TEXT, thread_id TEXT, from_address TEXT, date INTEGER,
        is_draft INTEGER DEFAULT 0, is_trashed INTEGER DEFAULT 0
      );
      INSERT INTO accounts VALUES ('acc', 'me@example.com', NULL);
      INSERT INTO send_as_aliases VALUES ('al', 'acc', 'alias@example.com');
    `);
    db.exec(MIGRATIONS_IMAP.find((m) => m.version === 76)!.sql);
    vi.mocked(getDb).mockResolvedValue(adapter(db) as never);
  });

  it("stores normalised addresses per account, idempotently", async () => {
    await insertBlockedSender("acc", "Spam@Shop.com");
    await insertBlockedSender("acc", "spam@shop.com");
    expect([...(await getBlockedSenderSet("acc"))]).toEqual(["spam@shop.com"]);
    expect((await getBlockedSenderSet("other")).size).toBe(0);
    await removeBlockedSender("acc", "<SPAM@shop.com>");
    expect((await getBlockedSenderSet("acc")).size).toBe(0);
  });

  describe("findBlockableThreadIds", () => {
    it("takes threads of the sender alone, or with the user's replies (any alias)", async () => {
      thread("solo");
      msg("solo", "Spam@Shop.com");
      thread("withMe");
      msg("withMe", "spam@shop.com");
      msg("withMe", "me@example.com");
      msg("withMe", "ALIAS@example.com");
      expect((await findBlockableThreadIds("acc", "spam@shop.com")).sort()).toEqual(["solo", "withMe"]);
    });

    it("never takes a conversation where someone else also wrote", async () => {
      thread("group");
      msg("group", "spam@shop.com");
      msg("group", "colleague@work.it");
      expect(await findBlockableThreadIds("acc", "spam@shop.com")).toEqual([]);
    });

    it("matches the exact address, not a substring", async () => {
      thread("t");
      msg("t", "superspam@shop.com");
      expect(await findBlockableThreadIds("acc", "spam@shop.com")).toEqual([]);
    });

    it("ignores drafts on both sides", async () => {
      thread("onlyDraft");
      msg("onlyDraft", "spam@shop.com", undefined, 1);
      thread("draftByOther");
      msg("draftByOther", "spam@shop.com");
      msg("draftByOther", "someone@else.com", undefined, 1);
      expect(await findBlockableThreadIds("acc", "spam@shop.com")).toEqual(["draftByOther"]);
    });

    it("inboxOnly and threadIds restrict the result", async () => {
      thread("inInbox");
      msg("inInbox", "spam@shop.com");
      thread("archived", []);
      msg("archived", "spam@shop.com");
      expect(await findBlockableThreadIds("acc", "spam@shop.com", { inboxOnly: true })).toEqual(["inInbox"]);
      expect(await findBlockableThreadIds("acc", "spam@shop.com", { threadIds: ["archived"] })).toEqual(["archived"]);
      expect(await findBlockableThreadIds("acc", "spam@shop.com", { threadIds: [] })).toEqual([]);
    });
  });

  it("getLatestOtherSender skips the user's own messages", async () => {
    thread("t");
    msg("t", "Client@Acme.com", 1_000);
    msg("t", "other@acme.com", 2_000);
    msg("t", "me@example.com", 3_000);
    expect(await getLatestOtherSender("acc", "t")).toBe("other@acme.com");
    thread("mine");
    msg("mine", "alias@example.com");
    expect(await getLatestOtherSender("acc", "mine")).toBeNull();
  });
});
