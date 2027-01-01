/**
 * Parses search query strings with operator support.
 * Supported operators: from:, to:, cc:, subject:, filename: (allegato:),
 * has:attachment, is:unread, is:read, is:starred, before:, after:,
 * date: (data:), label:, in:. A leading "-" excludes what the operator matches.
 */

import { parseDateRange, type DateRange } from "./dateWords";

/** What one or more operators ask for; every field set must hold. */
export interface SearchFilters {
  from?: string;
  to?: string;
  cc?: string;
  /** Part of an attachment's name. */
  filename?: string;
  subject?: string;
  hasAttachment?: boolean;
  hasCalendar?: boolean;
  isUnread?: boolean;
  isRead?: boolean;
  isStarred?: boolean;
  /** is:ricevuta — PEC receipts (accettazione/consegna), flagged is_pec_receipt. */
  isPecReceipt?: boolean;
  before?: number; // unix timestamp (milliseconds)
  after?: number;  // unix timestamp (milliseconds)
  /** date: operator — a whole period, "last week" or 2026-03. */
  dateRange?: DateRange;
  label?: string;
  /**
   * in: operator — restricts to a system folder ("inbox", "sent", "trash",
   * "spam", "drafts"), or "anywhere" to lift the default Trash/Spam exclusion.
   * Normalised to the system label id, or "ANYWHERE".
   */
  in?: string;
}

export interface ParsedSearchQuery extends SearchFilters {
  freeText: string;
  /** One entry per negated operator (`-from:x`): a message matching any is left out. */
  excluded?: SearchFilters[];
}

const OPERATORS = "from|to|cc|subject|filename|allegato|has|is|before|after|date|data|label|in";
const OPERATOR_REGEX = new RegExp(`(?:^|\\s)(-?)(${OPERATORS}):\\s*(?:"([^"]+)"|(\\S+))`, "gi");
/** An operator still waiting for its value, as while typing. */
const DANGLING_OPERATOR_REGEX = new RegExp(`(?:^|\\s)-?(?:${OPERATORS}):(?=\\s|$)`, "gi");

const DATE_OPERATORS = new Set(["before", "after", "date", "data"]);
/** "last 7 days": the longest period written without quotes. */
const MAX_DATE_WORDS = 3;

/**
 * in: values → system label id. "anywhere" is the escape hatch that lifts the
 * default Trash/Spam exclusion without pinning the search to one folder.
 */
const IN_LABELS: Record<string, string> = {
  inbox: "INBOX",
  sent: "SENT",
  trash: "TRASH",
  cestino: "TRASH",
  spam: "SPAM",
  junk: "SPAM",
  draft: "DRAFT",
  drafts: "DRAFT",
  bozze: "DRAFT",
  starred: "STARRED",
  archive: "ARCHIVE",
  anywhere: "ANYWHERE",
  ovunque: "ANYWHERE",
};

/**
 * The period after an unquoted date operator. It may span words the operator
 * regex stops short of (`date:settimana scorsa`), so the longest reading wins;
 * `length` is how much of `text` it takes.
 */
function readDateWords(text: string): { range: DateRange; length: number } | null {
  const words = [...text.matchAll(/\S+/g)].slice(0, MAX_DATE_WORDS);
  for (let i = words.length - 1; i >= 0; i--) {
    const length = words[i]!.index + words[i]![0].length;
    const range = parseDateRange(text.slice(0, length));
    if (range) return { range, length };
  }
  return null;
}

/** The filters an operator stands for; empty when its value means nothing. */
function filtersFor(operator: string, value: string): SearchFilters {
  const lower = value.toLowerCase();
  switch (operator) {
    case "from":
      return { from: value };
    case "to":
      return { to: value };
    case "cc":
      return { cc: value };
    case "subject":
      return { subject: value };
    case "filename":
    case "allegato": {
      // Already a substring match: the stars of "*.pdf" add nothing.
      const name = value.replace(/^\*+|\*+$/g, "");
      return name ? { filename: name } : {};
    }
    case "has":
      if (lower === "attachment") return { hasAttachment: true };
      if (lower === "calendar") return { hasCalendar: true };
      return {};
    case "is":
      switch (lower) {
        case "unread":
          return { isUnread: true };
        case "read":
          return { isRead: true };
        case "starred":
          return { isStarred: true };
        case "ricevuta":
        case "ricevute":
          return { isPecReceipt: true };
      }
      return {};
    case "label":
      return { label: value };
    case "in": {
      const mapped = IN_LABELS[lower];
      return mapped ? { in: mapped } : {};
    }
  }
  return {};
}

function dateFilters(operator: string, range: DateRange): SearchFilters {
  if (operator === "before") return { before: range.start };
  if (operator === "after") return { after: range.start };
  return { dateRange: range };
}

export function parseSearchQuery(input: string): ParsedSearchQuery {
  const result: ParsedSearchQuery = { freeText: "" };
  const excluded: SearchFilters[] = [];
  let freeText = "";
  let consumed = 0;
  let match: RegExpExecArray | null;

  OPERATOR_REGEX.lastIndex = 0;
  while ((match = OPERATOR_REGEX.exec(input)) !== null) {
    const operator = match[2]!.toLowerCase();
    let end = match.index + match[0].length;
    let filters: SearchFilters;

    if (DATE_OPERATORS.has(operator)) {
      let range: DateRange | null;
      if (match[3] !== undefined) {
        range = parseDateRange(match[3]);
      } else {
        const valueStart = end - match[4]!.length;
        const read = readDateWords(input.slice(valueStart));
        range = read?.range ?? null;
        if (read) end = valueStart + read.length;
      }
      // "data: vedi sotto" is ordinary text; before:/after: never are.
      if (!range && (operator === "date" || operator === "data")) continue;
      filters = range ? dateFilters(operator, range) : {};
    } else {
      filters = filtersFor(operator, match[3] ?? match[4] ?? "");
    }

    if (match[1] === "-") {
      if (Object.keys(filters).length > 0) excluded.push(filters);
    } else {
      Object.assign(result, filters);
    }
    freeText += input.slice(consumed, match.index);
    consumed = end;
    OPERATOR_REGEX.lastIndex = end;
  }

  result.freeText = (freeText + input.slice(consumed)).replace(/\s+/g, " ").trim();
  if (excluded.length > 0) result.excluded = excluded;
  return result;
}

/** The words of a query that are searched as text, for highlighting. */
export function searchedText(query: string): string {
  return parseSearchQuery(query).freeText.replace(DANGLING_OPERATOR_REGEX, " ");
}

/**
 * Returns true if the query string contains any search operators.
 */
export function hasSearchOperators(query: string): boolean {
  OPERATOR_REGEX.lastIndex = 0;
  return OPERATOR_REGEX.test(query);
}
