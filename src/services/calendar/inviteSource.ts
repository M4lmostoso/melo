import type { DbCalendarEvent } from "../db/calendarEvents";
import { getInviteRowByUid } from "../db/calendarEvents";
import { getMessageRef } from "../db/messages";
import { getCalendarAttachmentCandidates } from "../db/attachments";
import { fetchIcsContent } from "./calendarInviteService";
import { extractIcsMethod, parseVEvents } from "./icalHelper";

export interface InviteSource {
  accountId: string;
  messageId: string;
  threadId: string;
}

/** Messages whose .ics is downloaded to prove a match, per lookup. */
const MAX_VERIFIED_MESSAGES = 5;

async function localMessage(accountId: string, messageId: string): Promise<InviteSource | null> {
  const ref = await getMessageRef(accountId, messageId);
  // A trashed invite still counts: Exchange moves an invite to Deleted Items as
  // soon as it is accepted, so for accepted meetings Trash is where it lives.
  if (!ref) return null;
  return { accountId: ref.account_id, messageId: ref.id, threadId: ref.thread_id };
}

/**
 * The invite email a calendar meeting came from, so it can be forwarded as an
 * invite. Most meetings are synced from Google/CalDAV with no link to any mail,
 * so after the direct links (source_message_id, an invite row with the same
 * UID) mail with a calendar file and the meeting's title in the subject is
 * shortlisted — and accepted ONLY when its .ics carries the same UID with a
 * REQUEST/PUBLISH method. A title alone never counts: recurring meetings share it.
 */
export async function findInviteSource(event: DbCalendarEvent): Promise<InviteSource | null> {
  if (event.source_message_id) {
    const found = await localMessage(event.account_id, event.source_message_id);
    if (found) return found;
  }
  if (!event.uid) return null;

  const row = await getInviteRowByUid(event.uid);
  if (row) {
    const found = await localMessage(row.account_id, row.source_message_id);
    if (found) return found;
  }

  const summary = event.summary?.trim();
  if (!summary) return null;

  const candidates = await getCalendarAttachmentCandidates(summary, MAX_VERIFIED_MESSAGES * 3);
  const seen = new Set<string>();
  for (const att of candidates) {
    const key = `${att.account_id}\u0000${att.message_id}`;
    if (!seen.has(key)) {
      if (seen.size >= MAX_VERIFIED_MESSAGES) break;
      seen.add(key);
    }
    try {
      const text = await fetchIcsContent(att);
      const method = extractIcsMethod(text);
      if (method !== "REQUEST" && method !== "PUBLISH") continue;
      if (parseVEvents(text).some((v) => v.uid === event.uid)) {
        return { accountId: att.account_id, messageId: att.message_id, threadId: att.thread_id };
      }
    } catch (err) {
      console.warn("[inviteSource] candidate check failed:", att.message_id, err);
    }
  }
  return null;
}
