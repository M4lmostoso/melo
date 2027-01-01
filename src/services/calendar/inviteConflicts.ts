import { getDb } from "../db/connection";
import type { DbCalendarEvent } from "../db/calendarEvents";
import type { CalendarEventData } from "./types";

export interface InviteConflict {
  id: string;
  summary: string | null;
  startTime: number;
  endTime: number;
  isAllDay: boolean;
  /** An invitation in the calendar the user has not answered yet. */
  unanswered: boolean;
}

type ConflictRow = Pick<
  DbCalendarEvent,
  "id" | "summary" | "start_time" | "end_time" | "is_all_day" | "uid" | "source_message_id" | "rsvp_status" | "ical_data"
>;

/**
 * Does this row take up the user's time? All-day entries are mostly birthdays
 * and holidays: they count only when marked busy or out of office.
 */
function isBusy(row: ConflictRow): boolean {
  const ical = row.ical_data ?? "";
  if (/^TRANSP:TRANSPARENT/im.test(ical) || /^X-MICROSOFT-CDO-BUSYSTATUS:FREE/im.test(ical)) return false;
  if (!row.is_all_day) return true;
  return /^TRANSP:OPAQUE/im.test(ical) || /^X-MICROSOFT-CDO-BUSYSTATUS:(BUSY|OOF)/im.test(ical);
}

/**
 * What the user already has at the time of an invitation, across every account's
 * visible calendars (a private appointment clashes with a work meeting too).
 * Only the invitation's own slot: for a series, its first occurrence.
 */
export async function findInviteConflicts(event: CalendarEventData, messageId: string): Promise<InviteConflict[]> {
  if (!event.startTime || !event.endTime || event.endTime * 1000 < Date.now()) return [];
  const db = await getDb();
  const rows = await db.select<ConflictRow[]>(
    `SELECT e.id, e.summary, e.start_time, e.end_time, e.is_all_day, e.uid, e.source_message_id, e.rsvp_status, e.ical_data
       FROM calendar_events e
       LEFT JOIN calendars c ON c.id = e.calendar_id
      WHERE e.start_time < $2 AND e.end_time > $1
        AND COALESCE(c.is_visible, 1) = 1
        AND (e.rsvp_status IS NULL OR e.rsvp_status != 'declined')
        AND COALESCE(e.status, 'confirmed') != 'cancelled'
      ORDER BY e.start_time`,
    [event.startTime, event.endTime],
  );

  const seen = new Set<string>();
  const conflicts: InviteConflict[] = [];
  for (const row of rows) {
    // The meeting itself is already in the calendar: added when the mail was
    // opened, or synced by the server under another uid (Exchange does that).
    const isSame =
      row.source_message_id === messageId ||
      (!!event.uid && row.uid === event.uid) ||
      (row.start_time === event.startTime && row.end_time === event.endTime && row.summary === event.summary);
    if (isSame || !isBusy(row)) continue;
    // The same appointment in two accounts' calendars is one clash.
    const key = `${row.start_time}:${row.end_time}:${row.summary ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    conflicts.push({
      id: row.id,
      summary: row.summary,
      startTime: row.start_time,
      endTime: row.end_time,
      isAllDay: row.is_all_day === 1,
      unanswered: row.source_message_id !== null && row.rsvp_status === null,
    });
  }
  return conflicts;
}

/** True when the invitation repeats (VTIMEZONE blocks have RRULEs of their own). */
export function isRecurringInvite(icsText: string): boolean {
  const event = icsText.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/i)?.[0] ?? "";
  return /^RRULE[:;]/im.test(event);
}
