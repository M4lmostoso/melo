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
import { getArchiveThreads } from "./threads";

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
  };
}

const ME_GMAIL = "me@gmail.com";
const ME_IMAP = "me@work.it";

function makeDb(): Db {
  const db = new DatabaseSync!(":memory:");
  db.exec(`
    CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT, provider TEXT);
    CREATE TABLE threads (
      id TEXT, account_id TEXT, is_pinned INTEGER DEFAULT 0, last_message_at INTEGER,
      PRIMARY KEY (account_id, id)
    );
    CREATE TABLE thread_labels (
      thread_id TEXT NOT NULL, account_id TEXT NOT NULL, label_id TEXT NOT NULL,
      PRIMARY KEY (account_id, thread_id, label_id)
    );
    CREATE TABLE messages (
      id TEXT, account_id TEXT, thread_id TEXT, from_name TEXT, from_address TEXT,
      to_addresses TEXT, date INTEGER, is_read INTEGER DEFAULT 1,
      is_draft INTEGER DEFAULT 0, is_trashed INTEGER DEFAULT 0
    );
  `);
  db.prepare("INSERT INTO accounts VALUES ('g', ?, 'gmail_api')").run(ME_GMAIL);
  db.prepare("INSERT INTO accounts VALUES ('i', ?, 'imap')").run(ME_IMAP);
  return db;
}

let seq = 0;
function thread(
  db: Db,
  account: string,
  id: string,
  labels: string[],
  msgs: { from: string; trashed?: number; draft?: number }[],
) {
  db.prepare("INSERT INTO threads (id, account_id, last_message_at) VALUES (?, ?, ?)").run(id, account, ++seq);
  for (const l of labels) db.prepare("INSERT INTO thread_labels VALUES (?, ?, ?)").run(id, account, l);
  for (const m of msgs) {
    db.prepare(
      "INSERT INTO messages (id, account_id, thread_id, from_address, date, is_draft, is_trashed) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(`${id}-${++seq}`, account, id, m.from, seq, m.draft ?? 0, m.trashed ?? 0);
  }
}

const archived = async (accounts: string[]) =>
  (await getArchiveThreads(accounts)).map((t) => t.id).sort();

describeSqlite("getArchiveThreads", () => {
  let db: Db;
  beforeEach(() => {
    db = makeDb();
    vi.mocked(getDb).mockResolvedValue(adapter(db) as never);
  });

  it("Gmail: a thread out of INBOX with mail from someone else is archived", async () => {
    thread(db, "g", "archived", ["IMPORTANT", "SENT"], [{ from: "bob@x.it" }, { from: ME_GMAIL }]);
    thread(db, "g", "inbox", ["INBOX"], [{ from: "bob@x.it" }]);
    thread(db, "g", "spam", ["SPAM"], [{ from: "bob@x.it" }]);
    thread(db, "g", "snoozed", ["SNOOZED"], [{ from: "bob@x.it" }]);
    expect(await archived(["g"])).toEqual(["archived"]);
  });

  it("Gmail: own sent-only threads, drafts and fully trashed threads stay out", async () => {
    thread(db, "g", "sentOnly", ["SENT"], [{ from: ME_GMAIL.toUpperCase() }]);
    thread(db, "g", "draft", ["DRAFT"], [{ from: "bob@x.it", draft: 1 }]);
    thread(db, "g", "trashed", ["TRASH"], [{ from: "bob@x.it", trashed: 1 }]);
    expect(await archived(["g"])).toEqual([]);
  });

  it("Gmail: a thread with one trashed copy but live mail is still archived", async () => {
    thread(db, "g", "mixed", ["TRASH"], [{ from: "bob@x.it", trashed: 1 }, { from: "bob@x.it" }]);
    expect(await archived(["g"])).toEqual(["mixed"]);
  });

  it("IMAP: only threads in the Archive folder, never 'not in inbox'", async () => {
    thread(db, "i", "inArchive", ["archive"], [{ from: "bob@x.it" }]);
    thread(db, "i", "customFolder", ["some-label-uuid"], [{ from: "bob@x.it" }]);
    thread(db, "i", "sent", ["SENT"], [{ from: "bob@x.it" }]);
    expect(await archived(["i"])).toEqual(["inArchive"]);
  });

  it("unified view mixes both providers and respects the account list", async () => {
    thread(db, "g", "gArchived", [], [{ from: "bob@x.it" }]);
    thread(db, "i", "iArchived", ["archive"], [{ from: "bob@x.it" }]);
    expect(await archived(["g", "i"])).toEqual(["gArchived", "iArchived"]);
    expect(await archived(["i"])).toEqual(["iArchived"]);
  });
});
