// @vitest-environment node
import { describe, it, expect, beforeAll, vi } from "vitest";

// Node's built-in SQLite, as in searchQueryBuilder.integration.test.ts: the
// generated SQL runs for real, FTS5 included.
type SqliteModule = typeof import("node:sqlite");
const sqliteSpecifier = "node:sqlite";
const sqlite = (await import(/* @vite-ignore */ sqliteSpecifier).catch(() => null)) as SqliteModule | null;
const DatabaseSync = sqlite?.DatabaseSync;
const describeSqlite = describe.skipIf(!DatabaseSync);

let db: InstanceType<NonNullable<typeof DatabaseSync>>;

vi.mock("@/services/db/connection", () => ({
  getDb: async () => ({
    select: async (sql: string, params: unknown[] = []) => {
      const named: Record<string, unknown> = {};
      params.forEach((p, i) => (named[String(i + 1)] = p));
      return db.prepare(sql).all(named as never);
    },
  }),
}));

import { executeMailQuery, formatMailQueryResult } from "./execute";
import { parseQueryPlan } from "./plan";

const DAY = 86_400_000;
const T0 = new Date(2026, 11, 15).getTime();

function plan(json: object) {
  return parseQueryPlan(JSON.stringify(json))!;
}

beforeAll(() => {
  if (!DatabaseSync) return;
  db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT, imap_username TEXT);
    CREATE TABLE send_as_aliases (account_id TEXT, email TEXT);
    CREATE TABLE labels (id TEXT, account_id TEXT, imap_folder_path TEXT);
    CREATE TABLE messages (
      id TEXT, account_id TEXT, thread_id TEXT, from_address TEXT, from_name TEXT,
      to_addresses TEXT, cc_addresses TEXT, subject TEXT, snippet TEXT, date INTEGER,
      is_read INTEGER DEFAULT 1, is_starred INTEGER DEFAULT 0, body_text TEXT,
      imap_folder TEXT, is_draft INTEGER DEFAULT 0, gmail_label_ids TEXT, is_trashed INTEGER DEFAULT 0
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      subject, from_name, from_address, body_text, snippet,
      content='messages', content_rowid='rowid', tokenize='trigram remove_diacritics 1'
    );
    CREATE TABLE attachments (
      id TEXT, message_id TEXT, account_id TEXT, filename TEXT, is_inline INTEGER DEFAULT 0, content_id TEXT
    );
    INSERT INTO accounts VALUES ('acc', 'me@work.it', NULL), ('gm', 'me@gmail.com', NULL);
    INSERT INTO labels VALUES ('INBOX','acc','INBOX'), ('SENT','acc','Sent'), ('TRASH','acc','Trash'), ('SPAM','acc','Junk');
  `);
  const insert = db.prepare(
    `INSERT INTO messages (id, account_id, thread_id, from_address, from_name, to_addresses, subject, body_text, date,
       imap_folder, is_draft, gmail_label_ids, is_trashed, is_read)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const rows: unknown[][] = [];
  // 30 mails from Diego (mixed-case address), one per day; 5 in the last week.
  for (let i = 0; i < 30; i++) {
    rows.push([`d${i}`, "acc", `t${i}`, "D.Gando@termo.com", "Diego Gando", "me@work.it", `Offerta ${i}`,
      i === 3 ? "allegato il bilancio Lens" : "testo", T0 - i * DAY - 3600_000, "INBOX", 0, null, 0, 1]);
  }
  rows.push(["r1", "acc", "tr", "rossi@x.it", "Mario Rossi", "me@work.it", "Ciao", "testo", T0 - 2 * DAY, "INBOX", 0, null, 0, 0]);
  rows.push(["s1", "acc", "ts", "ME@work.it", "Me", "Anna <anna@y.it>", "Re: offerta", "testo", T0 - DAY, "Sent", 0, null, 0, 1]);
  rows.push(["tr1", "acc", "tt", "D.Gando@termo.com", "Diego Gando", "me@work.it", "Vecchia", "testo", T0 - DAY, "Trash", 0, null, 1, 1]);
  rows.push(["dr1", "acc", "td", "D.Gando@termo.com", "Diego Gando", "me@work.it", "Bozza", "testo", T0 - DAY, "Drafts", 1, null, 0, 1]);
  rows.push(["g1", "gm", "tg", "diego@gando.it", "Diego Gando", "me@gmail.com", "Gmail", "testo", T0 - DAY, null, 0, '["INBOX"]', 0, 1]);
  rows.push(["g2", "gm", "tg2", "spam@x.it", "Spammer", "me@gmail.com", "Win", "testo", T0 - DAY, null, 0, '["SPAM"]', 0, 1]);
  for (const r of rows) insert.run(...(r as never[]));
  db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
  db.exec(`INSERT INTO attachments VALUES
    ('a1','d3','acc','81711_LENS_Bilanci.xlsx',0,NULL),
    ('a2','d4','acc','logo.png',1,'cid1')`);
});

describeSqlite("executeMailQuery on a real SQLite", () => {
  it("counts a sender across accounts, case-insensitively, without trash, spam or drafts", async () => {
    const r = await executeMailQuery(plan({ op: "count", from: ["diego gando"] }), null);
    expect(r.total).toBe(31); // 30 on acc + 1 on Gmail
  });

  it("restricts to an account and a period", async () => {
    const p = plan({ op: "count", from: ["Gando"], after: "2026-12-08" });
    expect((await executeMailQuery(p, "acc")).total).toBe(7);
  });

  it("groups received mail by sender, biggest first", async () => {
    const r = await executeMailQuery(plan({ op: "group", group_by: "sender", direction: "received" }), "acc");
    expect(r.groups.map((g) => [g.label, g.count])).toEqual([
      ["Diego Gando <d.gando@termo.com>", 30],
      ["Mario Rossi <rossi@x.it>", 1],
    ]);
  });

  it("finds what the user sent to someone", async () => {
    const r = await executeMailQuery(plan({ op: "count", direction: "sent", to: ["Anna"] }), null);
    expect(r.total).toBe(1);
  });

  it("filters by content and attachment name", async () => {
    expect((await executeMailQuery(plan({ op: "list", text: "bilancio lens" }), null)).messages.map((m) => m.message_id)).toEqual(["d3"]);
    expect((await executeMailQuery(plan({ op: "list", attachment_name: "bilanci" }), null)).total).toBe(1);
    // An inline logo is not an attachment.
    expect((await executeMailQuery(plan({ op: "count", has_attachment: true }), null)).total).toBe(1);
  });

  it("looks in trash and spam only when asked", async () => {
    expect((await executeMailQuery(plan({ op: "count", folder: "trash" }), null)).total).toBe(1);
    expect((await executeMailQuery(plan({ op: "count", folder: "spam" }), null)).total).toBe(1);
    expect((await executeMailQuery(plan({ op: "count", unread: true }), null)).total).toBe(1);
  });

  it("groups by month and lists newest first with a limit", async () => {
    const r = await executeMailQuery(plan({ op: "group", group_by: "month", from: ["Gando"], limit: 3 }), "acc");
    expect(r.groups.reduce((n, g) => n + g.count, 0)).toBe(30);
    expect(r.messages.map((m) => m.message_id)).toEqual(["d0", "d1", "d2"]);
    expect(formatMailQueryResult(plan({ op: "count", from: ["Gando"], limit: 3 }), r)).toContain(
      "The emails quoted below are the 3 newest of these 30.",
    );
  });
});
