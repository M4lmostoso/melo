import { getSetting, setSetting } from "@/services/db/settings";
import { isSystemLabel } from "@/stores/labelStore";

/**
 * Most-recently-used "Move to" destinations, per account, for the 1-2-3 keys
 * of the Move dialog. Stores LABEL IDS, never IMAP folder paths: user labels get
 * a UUID even on IMAP, and the folder is resolved by addThreadLabel at move time.
 *
 * Keeps a few more than the dialog shows, so a deleted label (dropped at display
 * time) does not leave the "Recent" section short.
 */
const STORED_MAX = 6;
export const SHOWN_MAX = 3;

const keyFor = (accountId: string) => `recent_move_targets_${accountId}`;

/** Pure MRU update: `labelId` to the front, no duplicates, capped. */
export function pushRecent(list: string[], labelId: string, max = STORED_MAX): string[] {
  return [labelId, ...list.filter((id) => id !== labelId)].slice(0, max);
}

export async function getRecentMoveTargets(accountId: string): Promise<string[]> {
  try {
    const raw = await getSetting(keyFor(accountId));
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Record a move into a user label. System labels (INBOX, TRASH, CATEGORY_*…)
 * are ignored: they already have their own keys and would only crowd out the
 * folders the user actually files into. Never throws — a lost MRU entry is
 * not worth failing a move for.
 */
export async function recordRecentMoveTarget(accountId: string, labelId: string): Promise<void> {
  if (!accountId || !labelId || isSystemLabel(labelId)) return;
  try {
    const current = await getRecentMoveTargets(accountId);
    const next = pushRecent(current, labelId);
    if (next.join("\n") === current.join("\n")) return;
    await setSetting(keyFor(accountId), JSON.stringify(next));
  } catch (err) {
    console.warn("[recentMoveTargets] could not record", err);
  }
}
