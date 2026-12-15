/**
 * Ask Inbox query plans.
 *
 * Retrieval alone cannot answer questions about the mailbox as a whole: the
 * model only ever sees a sample of ~10 mails, so "how many…", "who writes to
 * me most…", "what did X send me in March…" were answered by counting or
 * reading the sample. A first AI call now turns the question into a small,
 * declarative plan (filters + one operation); Melo runs it on the database
 * with a fixed set of operations (./execute.ts) and the answer is written from
 * the real results. The model never writes SQL: every field below is
 * validated and anything unknown is dropped.
 */

export type QueryOp = "answer" | "count" | "list" | "group";
export type GroupBy = "sender" | "month" | "year" | "account";
export type Direction = "received" | "sent" | "any";
export type Folder = "inbox" | "sent" | "trash" | "spam" | "all";

export interface MailQueryPlan {
  op: QueryOp;
  groupBy?: GroupBy;
  /** People or addresses who SENT the mails (any of them). */
  from: string[];
  /** People or addresses the mails were sent TO / CC (any of them). */
  to: string[];
  direction: Direction;
  /** Content keywords (subject + body). */
  text?: string;
  /** Inclusive lower bound, local midnight of a YYYY-MM-DD day. */
  afterMs?: number;
  /** Exclusive upper bound, local midnight of a YYYY-MM-DD day. */
  beforeMs?: number;
  hasAttachment?: boolean;
  attachmentName?: string;
  unread?: boolean;
  starred?: boolean;
  folder: Folder;
  sort: "newest" | "oldest";
  /** How many mails to show/quote, 1..50. */
  limit: number;
}

const OPS: QueryOp[] = ["answer", "count", "list", "group"];
const GROUP_BYS: GroupBy[] = ["sender", "month", "year", "account"];
const DIRECTIONS: Direction[] = ["received", "sent", "any"];
const FOLDERS: Folder[] = ["inbox", "sent", "trash", "spam", "all"];

export const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_PEOPLE = 5;
const MAX_TEXT = 200;

function pick<T extends string>(value: unknown, allowed: T[]): T | undefined {
  return typeof value === "string" && (allowed as string[]).includes(value.toLowerCase())
    ? (value.toLowerCase() as T)
    : undefined;
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const s = value.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
  return s || undefined;
}

function people(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return list.map(cleanString).filter((s): s is string => !!s).slice(0, MAX_PEOPLE);
}

/** "2026-11-01" → local midnight in ms; anything else → undefined. */
export function parseDay(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(y, mo - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return undefined;
  return date.getTime();
}

const bool = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);

/**
 * Parse and validate the planner's answer. Returns null when no JSON object
 * can be read — the caller then falls back to plain retrieval.
 */
export function parseQueryPlan(raw: string): MailQueryPlan | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let json: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw.slice(start, end + 1));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    json = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const op = pick(json.op, OPS) ?? "answer";
  const groupBy = pick(json.group_by, GROUP_BYS);
  const limit = typeof json.limit === "number" && Number.isFinite(json.limit)
    ? Math.min(MAX_LIMIT, Math.max(1, Math.round(json.limit)))
    : DEFAULT_LIMIT;

  let afterMs = parseDay(json.after);
  let beforeMs = parseDay(json.before);
  if (afterMs != null && beforeMs != null && afterMs >= beforeMs) [afterMs, beforeMs] = [undefined, undefined];

  return {
    op: op === "group" && !groupBy ? "count" : op,
    groupBy: op === "group" ? groupBy : undefined,
    from: people(json.from),
    to: people(json.to),
    direction: pick(json.direction, DIRECTIONS) ?? "any",
    text: cleanString(json.text),
    afterMs,
    beforeMs,
    hasAttachment: bool(json.has_attachment),
    attachmentName: cleanString(json.attachment_name),
    unread: bool(json.unread),
    starred: bool(json.starred),
    folder: pick(json.folder, FOLDERS) ?? "all",
    sort: json.sort === "oldest" ? "oldest" : "newest",
    limit,
  };
}

/** Anything beyond plain keywords: such plans pick their mails by database filter. */
export function hasStructuralFilters(plan: MailQueryPlan): boolean {
  return (
    plan.from.length > 0 ||
    plan.to.length > 0 ||
    plan.direction !== "any" ||
    plan.afterMs != null ||
    plan.beforeMs != null ||
    plan.hasAttachment != null ||
    plan.attachmentName != null ||
    plan.unread != null ||
    plan.starred != null ||
    plan.folder !== "all"
  );
}

const day = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** Human-readable plan, shown to the answer model next to the results. */
export function describePlan(plan: MailQueryPlan): string {
  const parts: string[] = [];
  if (plan.from.length) parts.push(`from ${plan.from.join(" or ")}`);
  if (plan.to.length) parts.push(`to ${plan.to.join(" or ")}`);
  if (plan.direction !== "any") parts.push(plan.direction === "sent" ? "sent by the user" : "received by the user");
  if (plan.text) parts.push(`containing "${plan.text}"`);
  if (plan.afterMs != null) parts.push(`on or after ${day(plan.afterMs)}`);
  if (plan.beforeMs != null) parts.push(`before ${day(plan.beforeMs)}`);
  if (plan.hasAttachment === true) parts.push("with attachments");
  if (plan.hasAttachment === false) parts.push("without attachments");
  if (plan.attachmentName) parts.push(`with an attachment named like "${plan.attachmentName}"`);
  if (plan.unread === true) parts.push("unread");
  if (plan.unread === false) parts.push("read");
  if (plan.starred === true) parts.push("starred");
  if (plan.folder !== "all") parts.push(`in ${plan.folder}`);
  else parts.push("trash and spam excluded");
  return parts.join(", ");
}
