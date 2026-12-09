import { getDb, selectFirstBy } from "./connection";

export interface DbCalendarEvent {
  id: string;
  account_id: string;
  google_event_id: string;
  summary: string | null;
  description: string | null;
  location: string | null;
  start_time: number;
  end_time: number;
  is_all_day: number;
  status: string;
  organizer_email: string | null;
  attendees_json: string | null;
  html_link: string | null;
  updated_at: number;
  // New CalDAV fields (nullable for backward compat)
  calendar_id: string | null;
  remote_event_id: string | null;
  etag: string | null;
  ical_data: string | null;
  uid: string | null;
  // Email invite fields (v45)
  source_message_id: string | null;
  rsvp_status: string | null;
  last_notified_at: number | null;
}

export async function upsertCalendarEvent(event: {
  accountId: string;
  googleEventId: string;
  summary: string | null;
  description: string | null;
  location: string | null;
  startTime: number;
  endTime: number;
  isAllDay: boolean;
  status: string;
  organizerEmail: string | null;
  attendeesJson: string | null;
  htmlLink: string | null;
  calendarId?: string | null;
  remoteEventId?: string | null;
  etag?: string | null;
  icalData?: string | null;
  uid?: string | null;
}): Promise<void> {
  const db = await getDb();
  const id = crypto.randomUUID();
  await db.execute(
    `INSERT INTO calendar_events (id, account_id, google_event_id, summary, description, location, start_time, end_time, is_all_day, status, organizer_email, attendees_json, html_link, calendar_id, remote_event_id, etag, ical_data, uid)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     ON CONFLICT(account_id, google_event_id) DO UPDATE SET
       summary = $4, description = $5, location = $6, start_time = $7, end_time = $8,
       is_all_day = $9, status = $10, organizer_email = $11, attendees_json = $12,
       html_link = $13, calendar_id = $14, remote_event_id = $15, etag = $16,
       ical_data = $17, uid = $18, updated_at = unixepoch()`,
    [
      id, event.accountId, event.googleEventId, event.summary, event.description,
      event.location, event.startTime, event.endTime, event.isAllDay ? 1 : 0,
      event.status, event.organizerEmail, event.attendeesJson, event.htmlLink,
      event.calendarId ?? null, event.remoteEventId ?? null, event.etag ?? null,
      event.icalData ?? null, event.uid ?? null,
    ],
  );
  // Remove any orphan row that was created from an email invite for the same event
  // (upsertEmailInviteEvent stores it as a separate row with source_message_id set).
  // The CalDAV-synced row is canonical, so the redundant invite row is dropped.
  //
  // Matching is by uid OR by event identity (same account + exact start/end + summary +
  // all-day flag). The identity fallback is required because some servers (Outlook/
  // Exchange via DavMail) hand out a different uid representation per source — the
  // CalDAV GlobalObjectId vs the email invite's CleanGlobalObjectId — so a uid-only
  // match leaves a visible duplicate.
  //
  // IMPORTANT: scope to email-invite rows (source_message_id IS NOT NULL). Recurring
  // CalDAV instances share the master's uid but have distinct google_event_id values
  // (`uid_<startTs>`) and distinct start/end times, so neither branch can wipe sibling
  // occurrences.
  await db.execute(
    `DELETE FROM calendar_events
     WHERE account_id = $1
       AND source_message_id IS NOT NULL
       AND (
         ($2 IS NOT NULL AND uid = $2)
         OR (start_time = $3 AND end_time = $4 AND is_all_day = $5 AND summary IS $6)
       )`,
    [
      event.accountId, event.uid ?? null,
      event.startTime, event.endTime, event.isAllDay ? 1 : 0, event.summary,
    ],
  );
}

/**
 * Collapse rows that describe the same meeting from different sources (CalDAV sync
 * vs an email invite) so the same event is never shown twice. The canonical
 * CalDAV-synced row (no source_message_id) wins over the email-invite row.
 *
 * Identity is account + exact start/end + summary + all-day flag — NOT uid. uid is
 * deliberately avoided because Outlook/Exchange (via DavMail) hands out a different
 * uid representation per source (CalDAV GlobalObjectId vs the invite's
 * CleanGlobalObjectId), so a uid key would fail to collapse the duplicate. Distinct
 * recurring occurrences have distinct start times, so they remain separate.
 */
export function dedupeCalendarEvents(events: DbCalendarEvent[]): DbCalendarEvent[] {
  const identityKey = (e: DbCalendarEvent) =>
    `${e.account_id}:${e.start_time}:${e.end_time}:${e.is_all_day}:${e.summary ?? ""}`;

  const byKey = new Map<string, DbCalendarEvent>();
  for (const e of events) {
    const key = identityKey(e);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, e);
      continue;
    }
    // Prefer the canonical CalDAV-synced row (source_message_id IS NULL) over an invite row.
    if (existing.source_message_id != null && e.source_message_id == null) {
      byKey.set(key, e);
    }
  }
  // Preserve the original (start_time ASC) ordering.
  return events.filter((e) => byKey.get(identityKey(e)) === e);
}

export async function getCalendarEventsInRange(
  accountId: string,
  startTime: number,
  endTime: number,
): Promise<DbCalendarEvent[]> {
  const db = await getDb();
  const rows = await db.select<DbCalendarEvent[]>(
    `SELECT * FROM calendar_events
     WHERE account_id = $1 AND start_time < $3 AND end_time > $2
       AND (rsvp_status IS NULL OR rsvp_status != 'declined')
       AND status != 'cancelled'
     ORDER BY start_time ASC`,
    [accountId, startTime, endTime],
  );
  return dedupeCalendarEvents(rows);
}

export async function getCalendarEventsInRangeMulti(
  accountId: string,
  calendarIds: string[],
  startTime: number,
  endTime: number,
): Promise<DbCalendarEvent[]> {
  if (calendarIds.length === 0) {
    return getCalendarEventsInRange(accountId, startTime, endTime);
  }
  const db = await getDb();
  const placeholders = calendarIds.map((_, i) => `$${i + 4}`).join(", ");
  const rows = await db.select<DbCalendarEvent[]>(
    `SELECT * FROM calendar_events
     WHERE account_id = $1 AND start_time < $3 AND end_time > $2
       AND (calendar_id IN (${placeholders}) OR calendar_id IS NULL)
       AND (rsvp_status IS NULL OR rsvp_status != 'declined')
       AND status != 'cancelled'
     ORDER BY start_time ASC`,
    [accountId, startTime, endTime, ...calendarIds],
  );
  return dedupeCalendarEvents(rows);
}

/**
 * @param includeCancelled Sync-only escape hatch: the CalDAV deletion reconciliation
 * must still SEE locally stored STATUS:CANCELLED rows so it can delete them. UI
 * callers leave it false — a cancelled meeting is gone, not shown struck through.
 */
export async function getCalendarEventsInRangeForCalendars(
  calendarIds: string[],
  startTime: number,
  endTime: number,
  includeCancelled = false,
): Promise<DbCalendarEvent[]> {
  if (calendarIds.length === 0) return [];
  const db = await getDb();
  const placeholders = calendarIds.map((_, i) => `$${i + 3}`).join(", ");
  const rows = await db.select<DbCalendarEvent[]>(
    `SELECT * FROM calendar_events
     WHERE start_time < $2 AND end_time > $1
       AND calendar_id IN (${placeholders})
       AND (rsvp_status IS NULL OR rsvp_status != 'declined')
       ${includeCancelled ? "" : "AND status != 'cancelled'"}
     ORDER BY start_time ASC`,
    [startTime, endTime, ...calendarIds],
  );
  return dedupeCalendarEvents(rows);
}

export async function deleteEventsForCalendar(calendarId: string): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM calendar_events WHERE calendar_id = $1", [calendarId]);
}

export async function deleteEventsByUid(accountId: string, uid: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    "DELETE FROM calendar_events WHERE account_id = $1 AND uid = $2",
    [accountId, uid],
  );
}

/**
 * Remove the calendar rows for a meeting the organizer cancelled by email
 * (METHOD:CANCEL). Matches the same two ways as the invite/CalDAV dedup, because
 * Outlook/Exchange via DavMail hands out a different uid per source (CalDAV
 * GlobalObjectId vs the invite's CleanGlobalObjectId):
 *   1. by uid — the whole series when the CANCEL has no RECURRENCE-ID, or just the
 *      one occurrence slot (`uid_<recurrenceId>` / `uid_override_<recurrenceId>`
 *      / the generated `uid_<startTs>` instance) when it has one;
 *   2. by event identity (exact start/end + all-day flag) for the rows whose uid
 *      representation differs.
 */
export async function deleteCancelledInviteEvents(params: {
  accountId: string;
  uid: string | null;
  recurrenceId: number | null;
  startTime: number;
  endTime: number;
  isAllDay: boolean;
}): Promise<void> {
  const db = await getDb();
  const { accountId, uid, recurrenceId, startTime, endTime, isAllDay } = params;

  const uidClause = recurrenceId != null
    ? `($2 IS NOT NULL AND uid = $2 AND google_event_id IN ($6, $7, $8))`
    : `($2 IS NOT NULL AND uid = $2)`;

  await db.execute(
    `DELETE FROM calendar_events
     WHERE account_id = $1
       AND (
         ${uidClause}
         OR (start_time = $3 AND end_time = $4 AND is_all_day = $5)
       )`,
    recurrenceId != null
      ? [
          accountId, uid, startTime, endTime, isAllDay ? 1 : 0,
          `${uid}_${recurrenceId}`, `${uid}_override_${recurrenceId}`, `${uid}_${startTime}`,
        ]
      : [accountId, uid, startTime, endTime, isAllDay ? 1 : 0],
  );
}

export async function getEventByRemoteId(
  calendarId: string,
  remoteEventId: string,
): Promise<DbCalendarEvent | null> {
  return selectFirstBy<DbCalendarEvent>(
    "SELECT * FROM calendar_events WHERE calendar_id = $1 AND remote_event_id = $2",
    [calendarId, remoteEventId],
  );
}

export async function deleteEventByRemoteId(
  calendarId: string,
  remoteEventId: string,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "DELETE FROM calendar_events WHERE calendar_id = $1 AND remote_event_id = $2",
    [calendarId, remoteEventId],
  );
}

export async function deleteCalendarEvent(eventId: string): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM calendar_events WHERE id = $1", [eventId]);
}

export async function getCalendarEventByMessageId(messageId: string): Promise<DbCalendarEvent | null> {
  return selectFirstBy<DbCalendarEvent>(
    "SELECT * FROM calendar_events WHERE source_message_id = $1 LIMIT 1",
    [messageId],
  );
}

export async function upsertEmailInviteEvent(event: {
  accountId: string;
  sourceMessageId: string;
  uid: string;
  recurrenceId?: number | null;
  summary: string | null;
  description: string | null;
  location: string | null;
  startTime: number;
  endTime: number;
  isAllDay: boolean;
  status: string;
  organizerEmail: string | null;
  attendeesJson: string | null;
  icalData: string;
  rsvpStatus: string | null;
}): Promise<void> {
  const db = await getDb();
  const id = crypto.randomUUID();
  // For recurring overrides, use uid_recurrenceId so it conflicts with the CalDAV-synced
  // slot (uid_startTs) and doesn't create a duplicate alongside the original occurrence.
  const googleEventId = event.recurrenceId != null
    ? `${event.uid}_${event.recurrenceId}`
    : event.uid;

  if (event.recurrenceId != null) {
    // Remove any CalDAV-synced rows for the same occurrence slot (the original unmodified
    // instance and any previous override), so only this email-invite version remains.
    await db.execute(
      `DELETE FROM calendar_events
       WHERE account_id = $1 AND uid = $2
         AND (google_event_id = $3 OR google_event_id = $4)
         AND source_message_id IS NULL`,
      [
        event.accountId, event.uid,
        `${event.uid}_${event.recurrenceId}`,
        `${event.uid}_override_${event.recurrenceId}`,
      ],
    );
  }

  await db.execute(
    `INSERT INTO calendar_events
       (id, account_id, google_event_id, summary, description, location, start_time, end_time,
        is_all_day, status, organizer_email, attendees_json, html_link, ical_data, uid,
        source_message_id, rsvp_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NULL,$13,$14,$15,$16)
     ON CONFLICT(account_id, google_event_id) DO UPDATE SET
       summary=$4, description=$5, location=$6, start_time=$7, end_time=$8,
       is_all_day=$9, status=$10, organizer_email=$11, attendees_json=$12,
       ical_data=$13, uid=$14, source_message_id=$15, rsvp_status=$16,
       updated_at=unixepoch()`,
    [
      id, event.accountId, googleEventId,
      event.summary, event.description, event.location,
      event.startTime, event.endTime, event.isAllDay ? 1 : 0,
      event.status, event.organizerEmail, event.attendeesJson,
      event.icalData, event.uid, event.sourceMessageId, event.rsvpStatus,
    ],
  );
}

/**
 * Persist (or clear, with nulls) the CalDAV server coordinates of an email-invite
 * row after it has been pushed to / removed from the calendar server, so a later
 * decline can delete the right object.
 */
export async function setEmailInviteServerEvent(
  sourceMessageId: string,
  calendarId: string | null,
  remoteEventId: string | null,
  etag: string | null,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE calendar_events
       SET calendar_id = $1, remote_event_id = $2, etag = $3, updated_at = unixepoch()
     WHERE source_message_id = $4`,
    [calendarId, remoteEventId, etag, sourceMessageId],
  );
}

export async function updateCalendarEventRsvp(
  sourceMessageId: string,
  rsvpStatus: string,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE calendar_events SET rsvp_status = $1, updated_at = unixepoch() WHERE source_message_id = $2",
    [rsvpStatus, sourceMessageId],
  );
}

/**
 * Return events that start within [windowStartSec, windowEndSec] (unix timestamps),
 * are not all-day, not cancelled, and have not yet been notified.
 */
export async function getUpcomingEventsToNotify(
  windowStartSec: number,
  windowEndSec: number,
): Promise<DbCalendarEvent[]> {
  const db = await getDb();
  const rows = await db.select<DbCalendarEvent[]>(
    `SELECT * FROM calendar_events
     WHERE is_all_day = 0
       AND status != 'cancelled'
       AND start_time >= $1
       AND start_time <= $2
       AND last_notified_at IS NULL`,
    [windowStartSec, windowEndSec],
  );
  return dedupeCalendarEvents(rows);
}

export async function markCalendarEventNotified(eventId: string, notifiedAt: number): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE calendar_events SET last_notified_at = $1 WHERE id = $2",
    [notifiedAt, eventId],
  );
}

/**
 * Mark every row that describes the given meeting (same identity, across CalDAV and
 * email-invite sources) as notified. Marking only the single deduped row would leave
 * its duplicate twin with last_notified_at NULL, so the very next checker pass would
 * fire a second notification for the same event.
 */
export async function markCalendarEventNotifiedByIdentity(
  event: DbCalendarEvent,
  notifiedAt: number,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE calendar_events SET last_notified_at = $1
     WHERE account_id = $2 AND start_time = $3 AND end_time = $4
       AND is_all_day = $5 AND summary IS $6`,
    [notifiedAt, event.account_id, event.start_time, event.end_time, event.is_all_day, event.summary],
  );
}

/**
 * The email-invite row for a meeting UID, in any account: the calendar that
 * shows the meeting (Google/CalDAV, maybe a calendar-only account) is often not
 * the mail account the invite arrived in. Newest first.
 */
export async function getInviteRowByUid(
  uid: string,
): Promise<{ account_id: string; source_message_id: string } | null> {
  return selectFirstBy<{ account_id: string; source_message_id: string }>(
    `SELECT account_id, source_message_id FROM calendar_events
     WHERE uid = $1 AND source_message_id IS NOT NULL
     ORDER BY updated_at DESC LIMIT 1`,
    [uid],
  );
}
