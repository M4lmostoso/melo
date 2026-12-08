// Attachments of a locally-saved draft, kept in `local_drafts.attachments`
// (JSON), keyed by the draft's message row id.
//
// Why it exists: the IMAP draft's local row (stable UUID in `messages`) stores
// the body only — the attachments reached the server copy alone, and only once
// the 18s APPEND debounce had fired. Undoing a send (which stops autosave) or
// closing the composer early left the draft in Drafts with its attachments gone,
// and reopening a draft never loaded attachments at all. This cache is what the
// Drafts view reads back when the draft is reopened.
import { getDb } from "./connection";
import type { ComposerAttachment } from "@/stores/composerStore";

interface StoredDraftAttachment {
  filename: string;
  mimeType: string;
  size: number;
  content: string;
}

/**
 * Store (or clear, when `attachments` is empty) the attachments of the draft
 * whose message row id is `draftMessageId`.
 */
export async function saveDraftAttachments(
  accountId: string,
  draftMessageId: string,
  attachments: ComposerAttachment[],
): Promise<void> {
  const db = await getDb();
  if (attachments.length === 0) {
    await db.execute("DELETE FROM local_drafts WHERE id = $1", [draftMessageId]);
    return;
  }
  const stored: StoredDraftAttachment[] = attachments.map((a) => ({
    filename: a.filename,
    mimeType: a.mimeType,
    size: a.size,
    content: a.content,
  }));
  await db.execute(
    `INSERT INTO local_drafts (id, account_id, attachments, updated_at)
     VALUES ($1, $2, $3, unixepoch())
     ON CONFLICT(id) DO UPDATE SET attachments = excluded.attachments, updated_at = excluded.updated_at`,
    [draftMessageId, accountId, JSON.stringify(stored)],
  );
}

/** Attachments saved for a draft, ready to hand to openComposer (fresh ids). */
export async function getDraftAttachments(
  accountId: string,
  draftMessageId: string,
): Promise<ComposerAttachment[]> {
  const db = await getDb();
  const rows = await db.select<{ attachments: string | null }[]>(
    "SELECT attachments FROM local_drafts WHERE id = $1 AND account_id = $2",
    [draftMessageId, accountId],
  );
  const json = rows[0]?.attachments;
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as StoredDraftAttachment[];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((a) => a && typeof a.content === "string" && typeof a.filename === "string")
      .map((a) => ({
        id: crypto.randomUUID(),
        filename: a.filename,
        mimeType: a.mimeType || "application/octet-stream",
        size: typeof a.size === "number" ? a.size : 0,
        content: a.content,
      }));
  } catch {
    return [];
  }
}

/** Drop the saved attachments of the given draft rows. */
export async function deleteDraftAttachments(draftMessageIds: string[]): Promise<void> {
  if (draftMessageIds.length === 0) return;
  const db = await getDb();
  for (const id of draftMessageIds) {
    await db.execute("DELETE FROM local_drafts WHERE id = $1", [id]);
  }
}

/**
 * Remove saved attachments whose draft row no longer exists (sent, discarded,
 * deleted from the Drafts view). Startup housekeeping: the content can be MBs.
 */
export async function purgeOrphanDraftAttachments(): Promise<number> {
  const db = await getDb();
  const result = await db.execute(
    `DELETE FROM local_drafts
     WHERE NOT EXISTS (
       SELECT 1 FROM messages m
       WHERE m.account_id = local_drafts.account_id AND m.id = local_drafts.id AND m.is_draft = 1
     )`,
  );
  return result.rowsAffected ?? 0;
}
