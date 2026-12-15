import { getDb } from "@/services/db/connection";
import { buildFtsQuery } from "@/services/search/ftsQuery";
import { ownAddressesSql } from "@/services/db/threadReplies";
import type { SearchResult } from "@/services/db/search";
import { describePlan, type MailQueryPlan } from "./plan";

/**
 * Runs a validated MailQueryPlan on the database. Every clause is written
 * here and every value travels as a parameter: the plan only selects among
 * them. Drafts are never counted; trash and spam only when the plan asks for
 * those folders.
 */

export interface MailQueryGroup {
  key: string;
  label: string;
  count: number;
}

export interface MailQueryResult {
  total: number;
  groups: MailQueryGroup[];
  /** Matching mails (newest or oldest first), for quoting and citations. */
  messages: SearchResult[];
}

const MAX_GROUPS = 24;

/** Message lives in the given system folder (IMAP: folder path; Gmail: label). */
function inSystemFolder(labelId: "INBOX" | "SENT" | "TRASH" | "SPAM"): string {
  return `(EXISTS (SELECT 1 FROM labels l WHERE l.account_id = m.account_id AND l.id = '${labelId}'
             AND l.imap_folder_path IS NOT NULL AND l.imap_folder_path != ''
             AND l.imap_folder_path = m.imap_folder)
           OR COALESCE(m.gmail_label_ids, '') LIKE '%"${labelId}"%')`;
}

const NOT_TRASH_OR_SPAM = `m.is_trashed = 0 AND NOT ${inSystemFolder("TRASH")} AND NOT ${inSystemFolder("SPAM")}`;

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** @internal exported for tests */
export function buildMailQueryWhere(
  plan: MailQueryPlan,
  accountId: string | null,
): { where: string; params: unknown[] } {
  const params: unknown[] = [];
  const p = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  const like = (value: string) => p(`%${escapeLike(value.toLowerCase())}%`);

  const where = ["COALESCE(m.is_draft, 0) = 0"];
  if (accountId) where.push(`m.account_id = ${p(accountId)}`);

  switch (plan.folder) {
    case "inbox": where.push(`m.is_trashed = 0 AND ${inSystemFolder("INBOX")}`); break;
    case "sent": where.push(`m.is_trashed = 0 AND ${inSystemFolder("SENT")}`); break;
    case "trash": where.push(`(m.is_trashed = 1 OR ${inSystemFolder("TRASH")})`); break;
    case "spam": where.push(inSystemFolder("SPAM")); break;
    default: where.push(NOT_TRASH_OR_SPAM);
  }

  // A person matches when every word of the given name (or the address) is
  // found in the name or address: "diego gando", "Gando", "d.gando@…".
  const personClause = (field: string, person: string) => {
    const words = person.includes("@") ? [person] : person.split(/\s+/).filter((w) => w.length >= 2);
    if (words.length === 0) return null;
    return `(${words.map((w) => `LOWER(${field}) LIKE ${like(w)} ESCAPE '\\'`).join(" AND ")})`;
  };
  const anyPerson = (field: string, list: string[]) => {
    const clauses = list.map((person) => personClause(field, person)).filter(Boolean);
    if (clauses.length) where.push(`(${clauses.join(" OR ")})`);
  };
  anyPerson("COALESCE(m.from_name, '') || ' ' || COALESCE(m.from_address, '')", plan.from);
  anyPerson("COALESCE(m.to_addresses, '') || ' ' || COALESCE(m.cc_addresses, '')", plan.to);

  if (plan.direction === "sent") where.push(`LOWER(m.from_address) IN (${ownAddressesSql("m.account_id")})`);
  if (plan.direction === "received") where.push(`LOWER(COALESCE(m.from_address, '')) NOT IN (${ownAddressesSql("m.account_id")})`);

  if (plan.text) {
    const fts = buildFtsQuery(plan.text, "all");
    if (fts.match) {
      where.push(`m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${p(fts.match)})`);
    } else if (fts.tooShort) {
      where.push(`LOWER(COALESCE(m.subject, '')) LIKE ${like(plan.text)} ESCAPE '\\'`);
    }
  }

  if (plan.afterMs != null) where.push(`m.date >= ${p(plan.afterMs)}`);
  if (plan.beforeMs != null) where.push(`m.date < ${p(plan.beforeMs)}`);

  const realAttachment = `FROM attachments a WHERE a.account_id = m.account_id AND a.message_id = m.id
      AND a.is_inline = 0 AND a.content_id IS NULL AND a.filename IS NOT NULL AND a.filename != ''`;
  if (plan.attachmentName) {
    where.push(`EXISTS (SELECT 1 ${realAttachment} AND LOWER(a.filename) LIKE ${like(plan.attachmentName)} ESCAPE '\\')`);
  } else if (plan.hasAttachment === true) {
    where.push(`EXISTS (SELECT 1 ${realAttachment})`);
  } else if (plan.hasAttachment === false) {
    where.push(`NOT EXISTS (SELECT 1 ${realAttachment})`);
  }

  if (plan.unread != null) where.push(`m.is_read = ${plan.unread ? 0 : 1}`);
  if (plan.starred != null) where.push(`m.is_starred = ${plan.starred ? 1 : 0}`);

  return { where: where.join("\n   AND "), params };
}

export async function executeMailQuery(
  plan: MailQueryPlan,
  accountId: string | null,
): Promise<MailQueryResult> {
  const db = await getDb();
  const { where, params } = buildMailQueryWhere(plan, accountId);
  const n = params.length;

  const [countRows, messages] = await Promise.all([
    db.select<{ total: number }[]>(`SELECT COUNT(*) AS total FROM messages m WHERE ${where}`, params),
    db.select<SearchResult[]>(
      `SELECT m.id AS message_id, m.account_id, m.thread_id, m.subject, m.from_name,
              m.from_address, m.snippet, m.date, 0 AS rank
       FROM messages m
       WHERE ${where}
       ORDER BY m.date ${plan.sort === "oldest" ? "ASC" : "DESC"}
       LIMIT $${n + 1}`,
      [...params, plan.limit],
    ),
  ]);

  let groups: MailQueryGroup[] = [];
  if (plan.op === "group" && plan.groupBy) {
    const grouping = {
      sender: {
        key: "LOWER(m.from_address)",
        label: "COALESCE(MAX(m.from_name), '') || ' <' || LOWER(m.from_address) || '>'",
        order: "n DESC",
      },
      month: {
        key: "strftime('%Y-%m', m.date / 1000, 'unixepoch', 'localtime')",
        label: "strftime('%Y-%m', m.date / 1000, 'unixepoch', 'localtime')",
        order: "group_key DESC",
      },
      year: {
        key: "strftime('%Y', m.date / 1000, 'unixepoch', 'localtime')",
        label: "strftime('%Y', m.date / 1000, 'unixepoch', 'localtime')",
        order: "group_key DESC",
      },
      account: {
        key: "m.account_id",
        label: "(SELECT COALESCE(acc.email, m.account_id) FROM accounts acc WHERE acc.id = m.account_id)",
        order: "n DESC",
      },
    }[plan.groupBy];
    const rows = await db.select<{ group_key: string; label: string; n: number }[]>(
      `SELECT ${grouping.key} AS group_key, ${grouping.label} AS label, COUNT(*) AS n
       FROM messages m
       WHERE ${where}
       GROUP BY ${grouping.key}
       ORDER BY ${grouping.order}
       LIMIT ${MAX_GROUPS}`,
      params,
    );
    groups = rows.map((r) => ({ key: r.group_key, label: r.label, count: r.n }));
  }

  return { total: countRows[0]?.total ?? 0, groups, messages };
}

/** Plain-text results for the answer model. */
export function formatMailQueryResult(
  plan: MailQueryPlan,
  result: MailQueryResult,
  quoted = result.messages.length,
): string {
  const lines = [
    `Query: emails ${describePlan(plan)}.`,
    `Matching emails: ${result.total}.`,
  ];
  if (result.groups.length > 0) {
    lines.push(`Grouped by ${plan.groupBy} (top ${result.groups.length}):`);
    for (const g of result.groups) lines.push(`- ${g.label}: ${g.count}`);
  }
  if (quoted > 0 && result.total > quoted) {
    lines.push(
      `The emails quoted below are the ${quoted} ${plan.sort === "oldest" ? "oldest" : "newest"} of these ${result.total}.`,
    );
  }
  return lines.join("\n");
}
