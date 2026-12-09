import { getMessagesForThread } from "@/services/db/messages";
import { useComposerStore } from "@/stores/composerStore";
import { buildForwardQuote } from "@/utils/quoteBuilder";

/**
 * Open the composer forwarding one stored message, attachments included (the
 * composer lazy-fetches them from `forwardSourceMessageId`). Returns false when
 * the message is no longer in the thread, so the caller can say so.
 */
export async function openForwardComposer(
  accountId: string,
  threadId: string,
  messageId: string,
): Promise<boolean> {
  // includeTrashed: an accepted invite is usually in Trash (Exchange moves it there).
  const messages = await getMessagesForThread(accountId, threadId, true);
  const msg = messages.find((m) => m.id === messageId);
  if (!msg) return false;
  useComposerStore.getState().openComposer({
    mode: "forward",
    to: [],
    subject: `Fwd: ${msg.subject ?? ""}`,
    quotedHtml: buildForwardQuote(msg),
    threadId,
    inReplyToMessageId: msg.message_id_header ?? null,
    forwardSourceMessageId: messageId,
    accountId,
  });
  return true;
}
