// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createMockImapAccount } from "@/test/mocks";

// Same guard as searchQueryBuilder.integration.test.ts: older Node has no SQLite.
type SqliteModule = typeof import("node:sqlite");
const specifier = "node:sqlite";
const sqlite = (await import(/* @vite-ignore */ specifier).catch(() => null)) as SqliteModule | null;

let db: InstanceType<SqliteModule["DatabaseSync"]>;
const queries: string[] = [];
const named = (params: unknown[]) => Object.fromEntries(params.map((p, i) => [String(i + 1), p])) as never;
vi.mock("../db/connection", () => ({
  getDb: async () => ({
    select: async (sql: string, params: unknown[] = []) => {
      queries.push(sql);
      return db.prepare(sql).all(named(params));
    },
  }),
}));
vi.mock("../db/accounts", () => ({ getAccount: async () => createMockImapAccount({ id: "acc" }) }));
const storeThreads = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => 0));
vi.mock("./tauriCommands", () => ({ imapStoreThreads: storeThreads }));
vi.mock("@/router/navigate", () => ({}));

import { MIGRATIONS_LABELS } from "../db/migrations/labels";
import { reconcileFragmentedThreads } from "./imapSync";

function add(id: string, thread: string, date: number, extra: Record<string, string | number | null> = {}) {
  const row = {
    id, account_id: "acc", thread_id: thread, date, subject: id, message_id_header: `${id}@x`,
    snippet: `snippet ${id}`, is_read: 1, is_starred: 0, is_trashed: 0, body_html: "x", ...extra,
  };
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO messages (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
    .run(...(Object.values(row) as never[]));
}

describe.skipIf(!sqlite)("reconcileFragmentedThreads", () => {
  beforeEach(() => {
    queries.length = 0;
    storeThreads.mockClear();
    db = new sqlite!.DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE messages (id TEXT, account_id TEXT, thread_id TEXT, from_address TEXT, to_addresses TEXT,
        subject TEXT, snippet TEXT, date INTEGER, is_read INTEGER, is_starred INTEGER, body_html TEXT, raw_size INTEGER,
        message_id_header TEXT, references_header TEXT, in_reply_to_header TEXT, is_trashed INTEGER,
        PRIMARY KEY (account_id, id));
      CREATE TABLE thread_labels (account_id TEXT, thread_id TEXT, label_id TEXT);
      CREATE TABLE attachments (account_id TEXT, message_id TEXT);
    `);
    db.exec(MIGRATIONS_LABELS.find((m) => m.sql.includes("idx_messages_threading"))!.sql);
  });
  afterEach(() => db.close());

  it("reads every message's headers from the index alone", async () => {
    add("a", "t1", 1000);
    await reconcileFragmentedThreads("acc");
    expect(storeThreads).not.toHaveBeenCalled();
    expect(queries).toHaveLength(1);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${queries[0]}`).all(named(["acc"])) as { detail: string }[];
    expect(plan.map((p) => p.detail).join()).toContain("COVERING INDEX idx_messages_threading");
    expect(plan.map((p) => p.detail).join()).not.toContain("TEMP B-TREE");
  });

  it("joins an old message and its reply, with the labels and state of both", async () => {
    add("old", "t1", 1000, { is_starred: 1 });
    add("other", "t3", 1500);
    add("reply", "t2", 2000, { subject: "Re: old", in_reply_to_header: "<old@x>", is_read: 0 });
    db.exec(`INSERT INTO thread_labels VALUES ('acc','t1','SENT'), ('acc','t2','INBOX');
             INSERT INTO attachments VALUES ('acc','old');`);

    expect(await reconcileFragmentedThreads("acc")).toBe(1);

    const [, updates, oldThreads] = storeThreads.mock.calls[0]! as unknown as [string, Record<string, unknown>[], string[]];
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      message_ids: ["old", "reply"], subject: "old", snippet: "snippet reply", last_message_at: 2000,
      is_read: false, is_starred: true, has_attachments: true,
    });
    expect([...(updates[0]!.label_ids as string[])].sort()).toEqual(["INBOX", "SENT", "STARRED", "UNREAD"]);
    expect([...oldThreads].sort()).toEqual(["t1", "t2"]);
  });

  it("does not let an unread message in Trash mark the joined thread unread", async () => {
    add("old", "t1", 1000);
    add("reply", "t2", 2000, { in_reply_to_header: "<old@x>", is_read: 0, is_trashed: 1 });
    await reconcileFragmentedThreads("acc");
    expect((storeThreads.mock.calls[0]![1] as unknown as { is_read: boolean }[])[0]!.is_read).toBe(true);
  });

  it("still handles messages stored without a Message-ID", async () => {
    add("legacy", "t1", 1000, { message_id_header: null, from_address: "a@x", to_addresses: "b@x", raw_size: 10 });
    expect(await reconcileFragmentedThreads("acc")).toBe(0);
    expect(queries).toHaveLength(2);
  });
});
