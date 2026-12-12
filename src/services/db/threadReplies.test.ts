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
import { hasReplyFromOthersSince, getMessageDateMs } from "./threadReplies";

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

const SINCE_MS = 1_765_000_000_000; // a Gmail-style ms timestamp
const AFTER_MS = SINCE_MS + 60_000;
const BEFORE_MS = SINCE_MS - 60_000;

let db: Db;

function msg(
  id: string,
  from: string | null,
  date: number,
  extra: { isDraft?: number; isTrashed?: number; thread?: string } = {},
) {
  db.prepare(
    "INSERT INTO messages (id, account_id, thread_id, from_address, date, is_draft, is_trashed) VALUES (?, 'acc', ?, ?, ?, ?, ?)",
  ).run(id, extra.thread ?? "t1", from, date, extra.isDraft ?? 0, extra.isTrashed ?? 0);
}

describeSqlite("hasReplyFromOthersSince", () => {
  beforeEach(() => {
    db = new DatabaseSync!(":memory:");
    db.exec(`
      CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT, imap_username TEXT);
      CREATE TABLE send_as_aliases (id TEXT, account_id TEXT, email TEXT);
      CREATE TABLE messages (
        id TEXT, account_id TEXT, thread_id TEXT, from_address TEXT, date INTEGER,
        is_draft INTEGER DEFAULT 0, is_trashed INTEGER DEFAULT 0
      );
      INSERT INTO accounts VALUES ('acc', 'Me@Example.com', NULL);
      INSERT INTO send_as_aliases VALUES ('al1', 'acc', 'alias@example.com');
    `);
    vi.mocked(getDb).mockResolvedValue(adapter(db) as never);
  });

  it("finds a later message from someone else", async () => {
    msg("m1", "client@acme.com", AFTER_MS);
    expect(await hasReplyFromOthersSince("acc", "t1", SINCE_MS)).toBe(true);
  });

  it("ignores messages from before the threshold", async () => {
    msg("m1", "client@acme.com", BEFORE_MS);
    expect(await hasReplyFromOthersSince("acc", "t1", SINCE_MS)).toBe(false);
  });

  it("does not count the user's own mail — account email (any case) or alias", async () => {
    msg("m1", "me@example.com", AFTER_MS);
    msg("m2", "ALIAS@example.com", AFTER_MS);
    expect(await hasReplyFromOthersSince("acc", "t1", SINCE_MS)).toBe(false);
  });

  it("does not count the IMAP login address", async () => {
    db.exec("UPDATE accounts SET imap_username = 'login@corp.local' WHERE id = 'acc'");
    msg("m1", "login@corp.local", AFTER_MS);
    expect(await hasReplyFromOthersSince("acc", "t1", SINCE_MS)).toBe(false);
  });

  it("normalises IMAP dates stored in seconds", async () => {
    msg("m1", "client@acme.com", Math.floor(AFTER_MS / 1000));
    msg("m2", "other@acme.com", Math.floor(BEFORE_MS / 1000), { thread: "t2" });
    expect(await hasReplyFromOthersSince("acc", "t1", SINCE_MS)).toBe(true);
    expect(await hasReplyFromOthersSince("acc", "t2", SINCE_MS)).toBe(false);
  });

  it("ignores drafts, trashed copies, other threads and missing senders", async () => {
    msg("m1", "client@acme.com", AFTER_MS, { isDraft: 1 });
    msg("m2", "client@acme.com", AFTER_MS, { isTrashed: 1 });
    msg("m3", "client@acme.com", AFTER_MS, { thread: "t2" });
    msg("m4", null, AFTER_MS);
    expect(await hasReplyFromOthersSince("acc", "t1", SINCE_MS)).toBe(false);
  });

  it("getMessageDateMs returns ms for both storage units", async () => {
    msg("gmail", "x@y.z", AFTER_MS);
    msg("imap", "x@y.z", Math.floor(AFTER_MS / 1000));
    expect(await getMessageDateMs("acc", "gmail")).toBe(AFTER_MS);
    expect(await getMessageDateMs("acc", "imap")).toBe(Math.floor(AFTER_MS / 1000) * 1000);
    expect(await getMessageDateMs("acc", "missing")).toBeNull();
  });
});
