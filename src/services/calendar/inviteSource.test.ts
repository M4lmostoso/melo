import { describe, it, expect, vi, beforeEach } from "vitest";
import type { DbCalendarEvent } from "../db/calendarEvents";
import type { DbAttachment } from "../db/attachments";

const getInviteRowByUid = vi.fn();
const getMessageRef = vi.fn();
const getCalendarAttachmentCandidates = vi.fn();
const fetchIcsContent = vi.fn();

vi.mock("../db/calendarEvents", () => ({ getInviteRowByUid: (...a: unknown[]) => getInviteRowByUid(...a) }));
vi.mock("../db/messages", () => ({ getMessageRef: (...a: unknown[]) => getMessageRef(...a) }));
vi.mock("../db/attachments", () => ({
  getCalendarAttachmentCandidates: (...a: unknown[]) => getCalendarAttachmentCandidates(...a),
}));
vi.mock("./calendarInviteService", () => ({ fetchIcsContent: (...a: unknown[]) => fetchIcsContent(...a) }));

import { findInviteSource } from "./inviteSource";

const ics = (uid: string, method = "REQUEST") =>
  ["BEGIN:VCALENDAR", `METHOD:${method}`, "BEGIN:VEVENT", `UID:${uid}`, "SUMMARY:Riunione", "DTSTART:20261210T090000Z", "DTEND:20261210T100000Z", "END:VEVENT", "END:VCALENDAR"].join("\r\n");

function ev(over: Partial<DbCalendarEvent> = {}): DbCalendarEvent {
  return { id: "e1", account_id: "cal-acc", uid: "uid-1", summary: "Riunione", source_message_id: null, ...over } as DbCalendarEvent;
}
function cand(messageId: string, accountId = "mail-acc"): DbAttachment & { thread_id: string } {
  return { id: `${messageId}_a`, message_id: messageId, account_id: accountId, thread_id: `t-${messageId}`, mime_type: "text/calendar", filename: "invite.ics", is_inline: 0 } as DbAttachment & { thread_id: string };
}

describe("findInviteSource", () => {
  beforeEach(() => {
    for (const f of [getInviteRowByUid, getMessageRef, getCalendarAttachmentCandidates, fetchIcsContent]) f.mockReset();
    getInviteRowByUid.mockResolvedValue(null);
    getMessageRef.mockResolvedValue(null);
    getCalendarAttachmentCandidates.mockResolvedValue([]);
  });

  it("uses source_message_id when present", async () => {
    getMessageRef.mockResolvedValue({ id: "m1", account_id: "cal-acc", thread_id: "t1", is_trashed: 0 });
    const r = await findInviteSource(ev({ source_message_id: "m1" }));
    expect(r).toEqual({ accountId: "cal-acc", messageId: "m1", threadId: "t1" });
    expect(getCalendarAttachmentCandidates).not.toHaveBeenCalled();
  });

  it("falls back to an invite row with the same uid, in any account", async () => {
    getInviteRowByUid.mockResolvedValue({ account_id: "mail-acc", source_message_id: "m2" });
    getMessageRef.mockImplementation(async (acc: string, id: string) =>
      acc === "mail-acc" && id === "m2" ? { id, account_id: acc, thread_id: "t2", is_trashed: 0 } : null);
    expect(await findInviteSource(ev())).toEqual({ accountId: "mail-acc", messageId: "m2", threadId: "t2" });
  });

  it("accepts a trashed source message — Exchange moves an invite to Deleted Items once accepted", async () => {
    getMessageRef.mockResolvedValue({ id: "m1", account_id: "cal-acc", thread_id: "t1", is_trashed: 1 });
    expect(await findInviteSource(ev({ source_message_id: "m1" }))).toEqual({ accountId: "cal-acc", messageId: "m1", threadId: "t1" });
  });

  it("verifies candidates by UID and skips a same-title meeting with another UID", async () => {
    getCalendarAttachmentCandidates.mockResolvedValue([cand("other"), cand("good")]);
    fetchIcsContent.mockImplementation(async (a: DbAttachment) => (a.message_id === "other" ? ics("uid-OTHER") : ics("uid-1")));
    expect(await findInviteSource(ev())).toEqual({ accountId: "mail-acc", messageId: "good", threadId: "t-good" });
    expect(getCalendarAttachmentCandidates).toHaveBeenCalledWith("Riunione", expect.any(Number));
  });

  it("skips CANCEL and REPLY files", async () => {
    getCalendarAttachmentCandidates.mockResolvedValue([cand("c"), cand("r")]);
    fetchIcsContent.mockImplementation(async (a: DbAttachment) => ics("uid-1", a.message_id === "c" ? "CANCEL" : "REPLY"));
    expect(await findInviteSource(ev())).toBeNull();
  });

  it("returns null without a uid", async () => {
    expect(await findInviteSource(ev({ uid: null }))).toBeNull();
    expect(getCalendarAttachmentCandidates).not.toHaveBeenCalled();
  });

  it("continues after a candidate fetch error", async () => {
    getCalendarAttachmentCandidates.mockResolvedValue([cand("bad"), cand("good")]);
    fetchIcsContent.mockImplementation(async (a: DbAttachment) => {
      if (a.message_id === "bad") throw new Error("offline");
      return ics("uid-1");
    });
    expect((await findInviteSource(ev()))?.messageId).toBe("good");
  });

  it("verifies at most 5 distinct messages", async () => {
    getCalendarAttachmentCandidates.mockResolvedValue(
      ["a", "a", "b", "c", "d", "e", "f", "g"].map((m) => cand(m)),
    );
    fetchIcsContent.mockResolvedValue(ics("uid-OTHER"));
    expect(await findInviteSource(ev())).toBeNull();
    const verified = new Set(fetchIcsContent.mock.calls.map((c) => (c[0] as DbAttachment).message_id));
    expect(verified.size).toBe(5);
    expect(verified.has("f")).toBe(false);
  });
});
