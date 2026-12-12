import type { FilterCriteria, FilterActions } from "../db/filters";
import { getEnabledFiltersForAccount } from "../db/filters";
import type { ParsedMessage } from "../gmail/messageParser";
import {
  addThreadLabel,
  archiveThread,
  markThreadRead,
  starThread,
  trashThread,
} from "../emailActions";
import { getLabelFolderMapping } from "../db/folderLabelMappings";
import { getDb } from "../db/connection";

/** What a filter looks at — a Gmail ParsedMessage, or an IMAP row read from the DB. */
export type FilterableMessage = Pick<
  ParsedMessage,
  "threadId" | "fromName" | "fromAddress" | "toAddresses" | "subject" | "bodyText" | "bodyHtml" | "hasAttachments"
>;

/**
 * Check if a parsed message matches the given filter criteria.
 * All set criteria must match (AND logic). Matching is case-insensitive substring.
 */
export function messageMatchesFilter(
  message: FilterableMessage,
  criteria: FilterCriteria,
): boolean {
  if (criteria.from) {
    const fromStr = `${message.fromName ?? ""} ${message.fromAddress ?? ""}`.toLowerCase();
    if (!fromStr.includes(criteria.from.toLowerCase())) return false;
  }

  if (criteria.to) {
    const toStr = (message.toAddresses ?? "").toLowerCase();
    if (!toStr.includes(criteria.to.toLowerCase())) return false;
  }

  if (criteria.subject) {
    const subjectStr = (message.subject ?? "").toLowerCase();
    if (!subjectStr.includes(criteria.subject.toLowerCase())) return false;
  }

  if (criteria.body) {
    const bodyStr = `${message.bodyText ?? ""} ${message.bodyHtml ?? ""}`.toLowerCase();
    if (!bodyStr.includes(criteria.body.toLowerCase())) return false;
  }

  if (criteria.hasAttachment) {
    if (!message.hasAttachments) return false;
  }

  return true;
}

export interface FilterResult {
  addLabelIds: string[];
  removeLabelIds: string[];
  markRead: boolean;
  star: boolean;
}

/**
 * Compute the aggregate label/flag changes from a set of filter actions.
 */
export function computeFilterActions(actions: FilterActions): FilterResult {
  const addLabelIds: string[] = [];
  const removeLabelIds: string[] = [];

  if (actions.applyLabel) {
    addLabelIds.push(actions.applyLabel);
  }

  if (actions.archive) {
    removeLabelIds.push("INBOX");
  }

  if (actions.trash) {
    addLabelIds.push("TRASH");
    removeLabelIds.push("INBOX");
  }

  if (actions.star) {
    addLabelIds.push("STARRED");
  }

  return {
    addLabelIds,
    removeLabelIds,
    markRead: actions.markRead ?? false,
    star: actions.star ?? false,
  };
}

export interface ParsedFilter {
  criteria: FilterCriteria;
  actions: FilterActions;
}

/** Enabled filters of the account, JSON parsed once (bad rows skipped). */
export async function loadFilters(accountId: string): Promise<ParsedFilter[]> {
  const filters = await getEnabledFiltersForAccount(accountId);
  return filters.flatMap((filter) => {
    try {
      return [{
        criteria: JSON.parse(filter.criteria_json) as FilterCriteria,
        actions: JSON.parse(filter.actions_json) as FilterActions,
      }];
    } catch {
      return [];
    }
  });
}

/**
 * New messages read back from the DB in the shape filters match on — the IMAP
 * sync's headers carry neither recipients nor bodies. Bodies are read only when
 * a filter needs them (they are the heavy columns of `messages`).
 */
export async function loadFilterableMessages(
  accountId: string,
  messageIds: string[],
  withBody: boolean,
): Promise<FilterableMessage[]> {
  if (messageIds.length === 0) return [];
  const db = await getDb();
  const out: FilterableMessage[] = [];
  const CHUNK = 400;
  for (let i = 0; i < messageIds.length; i += CHUNK) {
    const ids = messageIds.slice(i, i + CHUNK);
    const placeholders = ids.map((_, k) => `$${k + 2}`).join(",");
    const rows = await db.select<{
      thread_id: string;
      from_name: string | null;
      from_address: string | null;
      to_addresses: string | null;
      subject: string | null;
      has_attachments: number | null;
      body_text?: string | null;
      body_html?: string | null;
    }[]>(
      `SELECT thread_id, from_name, from_address, to_addresses, subject, has_attachments
         ${withBody ? ", body_text, body_html" : ""}
       FROM messages WHERE account_id = $1 AND id IN (${placeholders})`,
      [accountId, ...ids],
    );
    for (const r of rows) {
      out.push({
        threadId: r.thread_id,
        fromName: r.from_name,
        fromAddress: r.from_address,
        toAddresses: r.to_addresses,
        subject: r.subject,
        bodyText: r.body_text ?? null,
        bodyHtml: r.body_html ?? null,
        hasAttachments: r.has_attachments === 1,
      });
    }
  }
  return out;
}

/** Whether any filter looks at the body — the IMAP sync loads bodies only then. */
export function filtersNeedBody(filters: ParsedFilter[]): boolean {
  return filters.some((f) => !!f.criteria.body);
}

/** Per-thread aggregate of every filter that matches one of its new messages. */
export function evaluateFilters(
  filters: ParsedFilter[],
  messages: FilterableMessage[],
): Map<string, FilterResult> {
  const threadActions = new Map<string, FilterResult>();
  if (filters.length === 0) return threadActions;
  for (const msg of messages) {
    for (const { criteria, actions } of filters) {
      if (!messageMatchesFilter(msg, criteria)) continue;
      const result = computeFilterActions(actions);
      const existing = threadActions.get(msg.threadId);
      if (existing) {
        existing.addLabelIds.push(...result.addLabelIds);
        existing.removeLabelIds.push(...result.removeLabelIds);
        existing.markRead = existing.markRead || result.markRead;
        existing.star = existing.star || result.star;
      } else {
        threadActions.set(msg.threadId, result);
      }
    }
  }
  return threadActions;
}

/**
 * A filter that archives, trashes or marks the mail read means "don't bother me
 * with it": the syncs evaluate filters BEFORE notifying and skip these. (They
 * used to run after the notification had already gone out.) Labelling or
 * starring alone still notifies.
 */
export function silencesNotification(result: FilterResult): boolean {
  return (
    result.markRead ||
    result.addLabelIds.includes("TRASH") ||
    result.removeLabelIds.includes("INBOX")
  );
}

/**
 * Apply evaluated results through emailActions (optimistic + offline queue),
 * translating to the real provider operations: archive → archiveThread and
 * trash → trashThread. "Remove the INBOX label" did nothing on the server for
 * IMAP, and the next sync put the thread back in the inbox. A user label linked
 * to an IMAP folder already moves the mail out of the inbox, so archive is
 * skipped then (it would move it on from the folder to Archive).
 */
export async function applyFilterResults(
  accountId: string,
  results: Map<string, FilterResult>,
): Promise<void> {
  await Promise.allSettled(
    [...results].map(async ([threadId, result]) => {
      const trash = result.addLabelIds.includes("TRASH");
      const archive = !trash && result.removeLabelIds.includes("INBOX");
      const userLabels = [...new Set(result.addLabelIds)].filter(
        (id) => id !== "TRASH" && id !== "STARRED",
      );
      try {
        let movedByLabel = false;
        for (const labelId of userLabels) {
          await addThreadLabel(accountId, threadId, labelId);
          if ((await getLabelFolderMapping(accountId, labelId)) !== null) movedByLabel = true;
        }
        if (trash) {
          await trashThread(accountId, threadId, []);
        } else if (archive && !movedByLabel) {
          await archiveThread(accountId, threadId, []);
        }
        if (result.markRead) await markThreadRead(accountId, threadId, [], true);
        if (result.star) await starThread(accountId, threadId, [], true);
      } catch (err) {
        console.error(`Failed to apply filter actions to thread ${threadId}:`, err);
      }
    }),
  );
}

/**
 * Apply all enabled filters to a set of new messages for the given account.
 */
export async function applyFiltersToMessages(
  accountId: string,
  messages: FilterableMessage[],
): Promise<void> {
  const filters = await loadFilters(accountId);
  await applyFilterResults(accountId, evaluateFilters(filters, messages));
}
