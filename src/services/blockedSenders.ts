import { getDb } from "@/services/db/connection";
import { getSetting, setSetting } from "@/services/db/settings";
import { getLabelFolderMapping } from "@/services/db/folderLabelMappings";
import {
  findBlockableThreadIds,
  insertBlockedSender,
  normalizeAddress,
  removeBlockedSender,
} from "@/services/db/blockedSenders";
import { addThreadLabel, archiveThread, markThreadRead } from "@/services/emailActions";
import { useLabelStore } from "@/stores/labelStore";
import { t } from "@/i18n";

export { getBlockedSenderSet } from "@/services/db/blockedSenders";

/**
 * Block sender: mail from a blocked address never notifies, and threads that are
 * only theirs (plus the user's replies) go to the "Blocked" label, archived and
 * read. Provider-agnostic — every change goes through emailActions (optimistic,
 * offline queue). Applied by both syncs on new mail and, at block time, to the
 * sender's threads already in the inbox.
 *
 * Where the mail ends up on the server: Gmail gets a real "Blocked" label;
 * IMAP has no labels, so the label is local and the archive moves the mail to
 * the Archive folder — unless the user mapped the label to a server folder
 * (Settings → Mail rules), in which case addThreadLabel moves it THERE and the
 * archive is skipped (it would move it on to Archive).
 */

const labelKey = (accountId: string) => `blocked_label_id_${accountId}`;

async function userLabelExists(accountId: string, labelId: string): Promise<boolean> {
  const db = await getDb();
  const rows = await db.select<{ id: string }[]>(
    "SELECT id FROM user_labels WHERE account_id = $1 AND id = $2",
    [accountId, labelId],
  );
  return rows.length > 0;
}

async function findUserLabelByName(accountId: string, name: string): Promise<string | null> {
  const db = await getDb();
  const rows = await db.select<{ id: string }[]>(
    "SELECT id FROM user_labels WHERE account_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1",
    [accountId, name],
  );
  return rows[0]?.id ?? null;
}

/**
 * The account's "Blocked" label, created on first use. Remembered by id, so the
 * user can rename it; recreated only if it was deleted.
 */
export async function ensureBlockedLabel(accountId: string): Promise<string> {
  const remembered = await getSetting(labelKey(accountId));
  if (remembered && (await userLabelExists(accountId, remembered))) return remembered;

  const name = t("blockedSenders.labelName");
  let id = await findUserLabelByName(accountId, name);
  if (!id) {
    await useLabelStore.getState().createLabel(accountId, name);
    id = await findUserLabelByName(accountId, name);
  }
  if (!id) throw new Error(`Could not create the "${name}" label`);
  await setSetting(labelKey(accountId), id);
  return id;
}

/** File threads under "Blocked": label, archive (unless the label moves them), read. */
export async function fileThreadsAsBlocked(accountId: string, threadIds: string[]): Promise<void> {
  if (threadIds.length === 0) return;
  const labelId = await ensureBlockedLabel(accountId);
  const movesToFolder = (await getLabelFolderMapping(accountId, labelId)) !== null;
  for (const threadId of threadIds) {
    try {
      await addThreadLabel(accountId, threadId, labelId);
      if (!movesToFolder) await archiveThread(accountId, threadId, []);
      await markThreadRead(accountId, threadId, [], true);
    } catch (err) {
      console.error(`[blockedSenders] could not file thread ${threadId}:`, err);
    }
  }
}

/** Block `address` on the account and file its threads already in the inbox. */
export async function blockSender(
  accountId: string,
  address: string,
): Promise<{ address: string; filed: number }> {
  const normalized = normalizeAddress(address);
  await insertBlockedSender(accountId, normalized);
  const threadIds = await findBlockableThreadIds(accountId, normalized, { inboxOnly: true });
  await fileThreadsAsBlocked(accountId, threadIds);
  return { address: normalized, filed: threadIds.length };
}

/** New mail from the address will arrive normally again. Filed mail stays where it is. */
export async function unblockSender(accountId: string, address: string): Promise<void> {
  await removeBlockedSender(accountId, address);
}

/**
 * Sync hook: load once per sync with getBlockedSenderSet, then ask for each new
 * inbox arrival. A hit means: no notification, and the thread goes to
 * fileBlockedArrivals once the sync has stored everything.
 */
export function blockedAddressOf(
  blocked: Set<string>,
  fromAddress: string | null | undefined,
): string | null {
  if (blocked.size === 0) return null;
  const addr = normalizeAddress(fromAddress);
  return addr && blocked.has(addr) ? addr : null;
}

/**
 * File the threads hit in this sync (threadId → blocked address) — only those
 * that are entirely the blocked sender's; a group thread just stays silent.
 */
export async function fileBlockedArrivals(
  accountId: string,
  hits: Map<string, string>,
): Promise<void> {
  if (hits.size === 0) return;
  const byAddress = new Map<string, string[]>();
  for (const [threadId, addr] of hits) {
    byAddress.set(addr, [...(byAddress.get(addr) ?? []), threadId]);
  }
  for (const [addr, threadIds] of byAddress) {
    const own = await findBlockableThreadIds(accountId, addr, { threadIds });
    await fileThreadsAsBlocked(accountId, own);
  }
}
