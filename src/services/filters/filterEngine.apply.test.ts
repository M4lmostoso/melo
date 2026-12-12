// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

// Node's built-in SQLite, imported through a variable so Vite never bundles it
// (same pattern as purgeGhostDrafts.test.ts); older runtimes skip the suite.
type SqliteModule = typeof import("node:sqlite");
const sqliteSpecifier = "node:sqlite";
const sqlite = (await import(/* @vite-ignore */ sqliteSpecifier).catch(
  () => null,
)) as SqliteModule | null;
const DatabaseSync = sqlite?.DatabaseSync;
const describeSqlite = describe.skipIf(!DatabaseSync);

const mapped = vi.hoisted(() => new Set<string>());
vi.mock("../db/connection", () => ({ getDb: vi.fn() }));
vi.mock("../db/filters", () => ({ getEnabledFiltersForAccount: vi.fn(async () => []) }));
vi.mock("../db/folderLabelMappings", () => ({
  getLabelFolderMapping: vi.fn(async (_a: string, id: string) => (mapped.has(id) ? "Clients" : null)),
}));
vi.mock("../emailActions", () => ({
  addThreadLabel: vi.fn(async () => ({ success: true })),
  archiveThread: vi.fn(async () => ({ success: true })),
  trashThread: vi.fn(async () => ({ success: true })),
  markThreadRead: vi.fn(async () => ({ success: true })),
  starThread: vi.fn(async () => ({ success: true })),
}));

import {
  applyFilterResults,
  computeFilterActions,
  evaluateFilters,
  filtersNeedBody,
  loadFilterableMessages,
  silencesNotification,
  type FilterableMessage,
  type ParsedFilter,
} from "./filterEngine";
import { getDb } from "../db/connection";
import { addThreadLabel, archiveThread, trashThread, markThreadRead, starThread } from "../emailActions";

const msg = (over: Partial<FilterableMessage> = {}): FilterableMessage => ({
  threadId: "t1",
  fromName: "Shop",
  fromAddress: "news@shop.com",
  toAddresses: "me@example.com",
  subject: "Sale",
  bodyText: null,
  bodyHtml: null,
  hasAttachments: false,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mapped.clear();
});

describe("evaluateFilters + silencesNotification", () => {
  const filters: ParsedFilter[] = [
    { criteria: { from: "shop.com" }, actions: { archive: true } },
    { criteria: { subject: "invoice" }, actions: { applyLabel: "lbl-bills" } },
  ];

  it("aggregates per thread and only for matching messages", () => {
    const res = evaluateFilters(filters, [
      msg(),
      msg({ threadId: "t2", fromAddress: "boss@work.it", subject: "Invoice 12" }),
      msg({ threadId: "t3", fromAddress: "friend@x.it", subject: "hi" }),
    ]);
    expect([...res.keys()].sort()).toEqual(["t1", "t2"]);
    expect(silencesNotification(res.get("t1")!)).toBe(true); // archived
    expect(silencesNotification(res.get("t2")!)).toBe(false); // label only
  });

  it("trash and mark-read silence too; star does not", () => {
    expect(silencesNotification(computeFilterActions({ trash: true }))).toBe(true);
    expect(silencesNotification(computeFilterActions({ markRead: true }))).toBe(true);
    expect(silencesNotification(computeFilterActions({ star: true }))).toBe(false);
  });

  it("no filters → no results", () => {
    expect(evaluateFilters([], [msg()]).size).toBe(0);
  });

  it("filtersNeedBody only when a body criterion exists", () => {
    expect(filtersNeedBody(filters)).toBe(false);
    expect(filtersNeedBody([{ criteria: { body: "unsubscribe" }, actions: {} }])).toBe(true);
  });
});

describe("applyFilterResults — real provider operations", () => {
  it("archive goes through archiveThread (removing INBOX did nothing on IMAP)", async () => {
    await applyFilterResults("acc", new Map([["t1", computeFilterActions({ archive: true })]]));
    expect(archiveThread).toHaveBeenCalledWith("acc", "t1", []);
    expect(addThreadLabel).not.toHaveBeenCalled();
  });

  it("trash goes through trashThread, without also archiving", async () => {
    await applyFilterResults("acc", new Map([["t1", computeFilterActions({ trash: true, archive: true })]]));
    expect(trashThread).toHaveBeenCalledWith("acc", "t1", []);
    expect(archiveThread).not.toHaveBeenCalled();
    expect(addThreadLabel).not.toHaveBeenCalledWith("acc", "t1", "TRASH");
  });

  it("star and read use their own actions, not a STARRED label", async () => {
    await applyFilterResults("acc", new Map([["t1", computeFilterActions({ star: true, markRead: true })]]));
    expect(starThread).toHaveBeenCalledWith("acc", "t1", [], true);
    expect(markThreadRead).toHaveBeenCalledWith("acc", "t1", [], true);
    expect(addThreadLabel).not.toHaveBeenCalled();
  });

  it("label + archive: archives, unless the label is linked to an IMAP folder", async () => {
    await applyFilterResults("acc", new Map([["t1", computeFilterActions({ applyLabel: "lbl", archive: true })]]));
    expect(addThreadLabel).toHaveBeenCalledWith("acc", "t1", "lbl");
    expect(archiveThread).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    mapped.add("lbl");
    await applyFilterResults("acc", new Map([["t1", computeFilterActions({ applyLabel: "lbl", archive: true })]]));
    expect(addThreadLabel).toHaveBeenCalledWith("acc", "t1", "lbl");
    expect(archiveThread).not.toHaveBeenCalled();
  });
});

describeSqlite("loadFilterableMessages", () => {
  it("reads the filter fields back, body only on request", async () => {
    const db = new DatabaseSync!(":memory:");
    db.exec(`
      CREATE TABLE messages (id TEXT, account_id TEXT, thread_id TEXT, from_name TEXT, from_address TEXT,
        to_addresses TEXT, subject TEXT, has_attachments INTEGER, body_text TEXT, body_html TEXT);
      INSERT INTO messages VALUES ('m1', 'acc', 't1', 'Shop', 'news@shop.com', 'me@example.com', 'Sale', 1, 'hello', '<p>hello</p>');
      INSERT INTO messages VALUES ('m2', 'other', 't9', 'X', 'x@y.z', NULL, NULL, 0, NULL, NULL);
    `);
    const bind = (params: unknown[] = []) => {
      const named: Record<string, unknown> = {};
      params.forEach((p, i) => { named[String(i + 1)] = p as never; });
      return named;
    };
    vi.mocked(getDb).mockResolvedValue({
      select: async (sql: string, params?: unknown[]) => db.prepare(sql).all(bind(params)),
    } as never);

    const lean = await loadFilterableMessages("acc", ["m1", "m2"], false);
    expect(lean).toEqual([
      {
        threadId: "t1", fromName: "Shop", fromAddress: "news@shop.com", toAddresses: "me@example.com",
        subject: "Sale", bodyText: null, bodyHtml: null, hasAttachments: true,
      },
    ]);
    const full = await loadFilterableMessages("acc", ["m1"], true);
    expect(full[0]).toMatchObject({ bodyText: "hello", bodyHtml: "<p>hello</p>" });
    expect(await loadFilterableMessages("acc", [], true)).toEqual([]);
  });
});
