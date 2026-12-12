import { getDb } from "../db/connection";
import {
  getPendingFollowUpReminders,
  updateFollowUpStatus,
} from "../db/followUpReminders";
import { notifyFollowUpDue } from "../notifications/notificationManager";
import { createBackgroundChecker } from "../backgroundCheckers";
import { getMessageDateMs, hasReplyFromOthersSince } from "../db/threadReplies";

/**
 * Check for follow-up reminders that have fired.
 * If a reply has been received since the reminder was created, auto-cancel it.
 * Otherwise, trigger a notification.
 */
async function checkFollowUpReminders(): Promise<void> {
  const reminders = await getPendingFollowUpReminders();
  if (reminders.length === 0) return;

  const db = await getDb();

  for (const reminder of reminders) {
    // Has a reply arrived after the tracked message? "From someone else" excludes
    // every address the user sends as — the bare account-email check counted the
    // user's own reply from an alias as a reply and cancelled the reminder.
    const trackedMs = await getMessageDateMs(reminder.account_id, reminder.message_id);
    const replied =
      trackedMs !== null &&
      (await hasReplyFromOthersSince(reminder.account_id, reminder.thread_id, trackedMs));

    if (replied) {
      // Reply exists — auto-cancel the reminder
      await updateFollowUpStatus(reminder.id, "cancelled");
    } else {
      // No reply — trigger notification
      await updateFollowUpStatus(reminder.id, "triggered");

      // Get thread subject for notification
      const threads = await db.select<{ subject: string | null }[]>(
        "SELECT subject FROM threads WHERE account_id = $1 AND id = $2",
        [reminder.account_id, reminder.thread_id],
      );
      const subject = threads[0]?.subject ?? "";

      notifyFollowUpDue(subject, reminder.thread_id, reminder.account_id);
    }
  }

  // Refresh UI
  window.dispatchEvent(new Event("melo-sync-done"));
}

const followUpChecker = createBackgroundChecker("FollowUp", checkFollowUpReminders);
export const startFollowUpChecker = followUpChecker.start;
export const stopFollowUpChecker = followUpChecker.stop;
