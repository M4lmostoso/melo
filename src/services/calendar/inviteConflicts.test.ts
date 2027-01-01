// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { CalendarEventData } from "./types";

// Same guard as searchQueryBuilder.integration.test.ts: older Node has no SQLite.
type SqliteModule = typeof import("node:sqlite");
const specifier = "node:sqlite";
const sqlite = (await import(/* @vite-ignore */ specifier).catch(() => null)) as SqliteModule | null;

let db: InstanceType<SqliteModule["DatabaseSync"]>;
vi.mock("../db/connection", () => ({
  getDb: async () => ({
    select: async (sql: string, params: unknown[]) =>
      db.prepare(sql).all(Object.fromEntries(params.map((p, i) => [String(i + 1), p])) as never),
  }),
}));

import { findInviteConflicts, isRecurringInvite } from "./inviteConflicts";

const T = Math.floor(Date.now() / 1000) + 86_400;
const invite = { uid: "inv", summary: "Kickoff", startTime: T, endTime: T + 3600 } as CalendarEventData;

function add(id: string, start: number, end: number, extra: Record<string, string | number | null> = {}) {
  const row = {
    id, calendar_id: null, summary: id, start_time: start, end_time: end, is_all_day: 0, uid: id,
    source_message_id: null, rsvp_status: null, status: "confirmed", ical_data: null, ...extra,
  };
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO calendar_events (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
    .run(...(Object.values(row) as never[]));
}
const ids = async (e = invite) => (await findInviteConflicts(e, "msg-1")).map((c) => c.id);

describe.skipIf(!sqlite)("findInviteConflicts", () => {
  beforeEach(() => {
    db = new sqlite!.DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE calendars (id TEXT, is_visible INTEGER);
      CREATE TABLE calendar_events (id TEXT, calendar_id TEXT, summary TEXT, start_time INTEGER, end_time INTEGER,
        is_all_day INTEGER, uid TEXT, source_message_id TEXT, rsvp_status TEXT, status TEXT, ical_data TEXT);
      INSERT INTO calendars VALUES ('shown', 1), ('hidden', 0);
    `);
  });
  afterEach(() => db.close());

  it("finds what overlaps, not what merely touches", async () => {
    add("inside", T + 600, T + 1200);
    add("around", T - 600, T + 7200, { calendar_id: "shown" });
    add("before", T - 3600, T);
    add("after", T + 3600, T + 7200);
    expect(await ids()).toEqual(["around", "inside"]);
  });

  it("does not report the invitation itself, whatever copy it is", async () => {
    add("a", T, T + 3600, { uid: "inv" });
    add("b", T, T + 3600, { source_message_id: "msg-1" });
    add("c", T, T + 3600, { summary: "Kickoff" });
    expect(await ids()).toEqual([]);
  });

  it("leaves out declined, cancelled, free and hidden events", async () => {
    add("declined", T, T + 60, { rsvp_status: "declined" });
    add("cancelled", T, T + 60, { status: "cancelled" });
    add("free", T, T + 60, { ical_data: "BEGIN:VEVENT\r\nTRANSP:TRANSPARENT\r\n" });
    add("hidden", T, T + 60, { calendar_id: "hidden" });
    expect(await ids()).toEqual([]);
  });

  it("counts an all-day event only when it is marked busy", async () => {
    add("birthday", T - 40_000, T + 40_000, { is_all_day: 1 });
    add("leave", T - 40_000, T + 40_000, { is_all_day: 1, ical_data: "X-MICROSOFT-CDO-BUSYSTATUS:OOF" });
    expect(await ids()).toEqual(["leave"]);
  });

  it("shows an appointment kept in two calendars once, and says what is unanswered", async () => {
    add("x1", T, T + 60, { summary: "Dentist" });
    add("x2", T, T + 60, { summary: "Dentist" });
    add("other", T + 60, T + 120, { source_message_id: "msg-2" });
    const found = await findInviteConflicts(invite, "msg-1");
    expect(found.map((c) => [c.summary, c.unanswered])).toEqual([["Dentist", false], ["other", true]]);
  });

  it("says nothing about a past invitation", async () => {
    add("old", T - 200_000, T - 190_000);
    expect(await ids({ ...invite, startTime: T - 200_000, endTime: T - 190_000 })).toEqual([]);
  });
});

describe("isRecurringInvite", () => {
  it("looks at the event, not at the time zone rules", () => {
    const zone = "BEGIN:VTIMEZONE\r\nRRULE:FREQ=YEARLY\r\nEND:VTIMEZONE\r\n";
    expect(isRecurringInvite(`${zone}BEGIN:VEVENT\r\nUID:1\r\nEND:VEVENT`)).toBe(false);
    expect(isRecurringInvite(`${zone}BEGIN:VEVENT\r\nRRULE:FREQ=WEEKLY\r\nEND:VEVENT`)).toBe(true);
  });
});
