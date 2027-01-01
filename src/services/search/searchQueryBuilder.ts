import type { ParsedSearchQuery, SearchFilters } from "./searchParser";
import { buildFtsQuery, type FtsMatchMode } from "./ftsQuery";

export interface BuiltQuery {
  sql: string;
  params: unknown[];
  /**
   * The FROM + WHERE fragment (and its params) behind `sql`, so callers that
   * need a different projection — a COUNT, for instance — can compose one
   * instead of rewriting the generated SQL with regexes.
   */
  fromSql: string;
  whereSql: string;
  whereParams: unknown[];
  /** True when the free text was all shorter than the trigram window. */
  tooShort: boolean;
}

export interface BuildSearchOptions {
  accountId?: string | string[];
  limit?: number;
  /**
   * Exclude threads that live only in TRASH/SPAM (and pure-draft threads).
   * Lifted automatically by `label:trash` / `in:trash` / `in:anywhere`.
   */
  excludeSystemLabels?: boolean;
  /**
   * "relevance" ranks by weighted BM25 with a recency/attention multiplier;
   * "date" is a straight reverse-chronological listing. Relevance silently
   * degrades to date when there is no free text to score.
   */
  sort?: "relevance" | "date";
  /**
   * Collapse to one row per thread, keeping each thread's best-scoring
   * message. Without this a LIMIT is spent on messages, so a single noisy
   * thread can crowd every other conversation out of the result window.
   */
  groupByThread?: boolean;
  /**
   * How free-text terms combine — "all" (default) demands every word, "any"
   * trades precision for recall. See FtsMatchMode.
   */
  matchMode?: FtsMatchMode;
}

// ---------------------------------------------------------------------------
// Relevance
// ---------------------------------------------------------------------------

/**
 * Column weights for bm25(), in the order the FTS table declares them:
 * subject, from_name, from_address, body_text, snippet.
 *
 * Unweighted BM25 (the default `rank`) scores a hit buried in the body of a
 * long newsletter the same as — often better than — an exact subject match,
 * because a long document repeats the term more often. The subject and the
 * sender are what people actually search by, so they dominate here.
 */
const BM25_WEIGHTS = "12.0, 6.0, 6.0, 1.0, 3.0";

const DAY_MS = 86_400_000;

/**
 * Relevance × recency × attention.
 *
 * bm25() returns a negative number (more negative = better match), so it is
 * negated into a positive "higher is better" scale before the multipliers are
 * applied. Buckets are used rather than exp() because SQLite only exposes the
 * math functions when compiled with SQLITE_ENABLE_MATH_FUNCTIONS.
 */
function scoreExpression(nowParam: string): string {
  return `(-bm25(messages_fts, ${BM25_WEIGHTS}))
      * (CASE
          WHEN m.date >= ${nowParam} - ${7 * DAY_MS}   THEN 1.60
          WHEN m.date >= ${nowParam} - ${30 * DAY_MS}  THEN 1.35
          WHEN m.date >= ${nowParam} - ${90 * DAY_MS}  THEN 1.15
          WHEN m.date >= ${nowParam} - ${365 * DAY_MS} THEN 1.00
          ELSE 0.85
        END)
      * (CASE WHEN m.is_starred = 1 THEN 1.15 ELSE 1.0 END)
      * (CASE WHEN m.is_read = 0 THEN 1.08 ELSE 1.0 END)`;
}

const RESULT_COLUMNS = [
  "message_id",
  "account_id",
  "thread_id",
  "subject",
  "from_name",
  "from_address",
  "snippet",
  "date",
];

/** The SQL conditions of a set of operators; `bind` registers a value and returns its placeholder. */
function filterClauses(filters: SearchFilters, bind: (value: unknown) => string): string[] {
  const clauses: string[] = [];

  // from: operator
  if (filters.from) {
    const p = bind(filters.from);
    clauses.push(`(m.from_address LIKE '%' || ${p} || '%' OR m.from_name LIKE '%' || ${p} || '%')`);
  }

  // to: operator
  if (filters.to) {
    const p = bind(filters.to);
    clauses.push(`m.to_addresses LIKE '%' || ${p} || '%'`);
  }

  // cc: operator
  if (filters.cc) {
    const p = bind(filters.cc);
    clauses.push(`m.cc_addresses LIKE '%' || ${p} || '%'`);
  }

  // filename: operator — inline parts included: some programs mark a real PDF inline
  if (filters.filename) {
    const p = bind(filters.filename);
    clauses.push(
      `EXISTS (SELECT 1 FROM attachments af WHERE af.account_id = m.account_id AND af.message_id = m.id AND af.filename LIKE '%' || ${p} || '%')`,
    );
  }

  // subject: operator
  if (filters.subject) {
    const p = bind(filters.subject);
    clauses.push(`m.subject LIKE '%' || ${p} || '%'`);
  }

  // has:attachment — exclude inline CID images (e.g. signature logos)
  if (filters.hasAttachment) {
    clauses.push(
      `EXISTS (SELECT 1 FROM attachments a WHERE a.account_id = m.account_id AND a.message_id = m.id AND a.is_inline = 0)`,
    );
  }

  // has:calendar — messages with .ics attachments or calendar MIME type
  if (filters.hasCalendar) {
    clauses.push(
      `EXISTS (SELECT 1 FROM attachments a WHERE a.account_id = m.account_id AND a.message_id = m.id AND (a.mime_type LIKE '%calendar%' OR a.filename LIKE '%.ics'))`,
    );
  }

  // is:unread
  if (filters.isUnread) {
    clauses.push(`m.is_read = 0`);
    clauses.push(`m.is_draft = 0`);
  }

  // is:read
  if (filters.isRead) {
    clauses.push(`m.is_read = 1`);
  }

  // is:starred
  if (filters.isStarred) {
    clauses.push(`m.is_starred = 1`);
  }

  // is:ricevuta — PEC receipts
  if (filters.isPecReceipt) {
    clauses.push(`m.is_pec_receipt = 1`);
  }

  // before: date
  if (filters.before !== undefined) {
    const p = bind(filters.before);
    clauses.push(`m.date < ${p}`);
  }

  // after: date
  if (filters.after !== undefined) {
    const p = bind(filters.after);
    clauses.push(`m.date > ${p}`);
  }

  // date: operator — the whole period, first instant included
  if (filters.dateRange) {
    clauses.push(`(m.date >= ${bind(filters.dateRange.start)} AND m.date < ${bind(filters.dateRange.end)})`);
  }

  // label: operator
  if (filters.label) {
    const p = bind(filters.label);
    clauses.push(
      `EXISTS (SELECT 1 FROM thread_labels tl JOIN labels l ON l.account_id = tl.account_id AND l.id = tl.label_id WHERE tl.account_id = m.account_id AND tl.thread_id = m.thread_id AND LOWER(l.name) = LOWER(${p}))`,
    );
  }

  // in: operator — pin the search to one system folder. "ANYWHERE" only lifts
  // the default exclusion below and adds no clause of its own.
  if (filters.in && filters.in !== "ANYWHERE") {
    const p = bind(filters.in);
    clauses.push(
      `EXISTS (SELECT 1 FROM thread_labels tli WHERE tli.account_id = m.account_id AND tli.thread_id = m.thread_id AND tli.label_id = ${p})`,
    );
  }

  return clauses;
}

/**
 * Build a parameterized SQL query from a parsed search query.
 * Returns { sql, params } for safe execution.
 */
export function buildSearchQuery(
  parsed: ParsedSearchQuery,
  options: BuildSearchOptions = {},
): BuiltQuery {
  const {
    accountId,
    limit = 50,
    sort = "relevance",
    groupByThread = false,
    matchMode = "all",
  } = options;

  const params: unknown[] = [];
  let paramIdx = 1;

  const whereClauses: string[] = [];
  let needsFts = false;

  // Base query - we'll add FTS join conditionally
  let fromClause = "FROM messages m";

  // Free text search via FTS5. The raw text is never passed through: FTS5
  // would parse it as a query expression and throw on an email address, a
  // filename, or an apostrophe. See ./ftsQuery.ts.
  const fts = buildFtsQuery(parsed.freeText, matchMode);
  if (fts.match) {
    needsFts = true;
    fromClause = "FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid";
    whereClauses.push(`messages_fts MATCH $${paramIdx}`);
    params.push(fts.match);
    paramIdx++;
  } else if (fts.tooShort) {
    // Every term was below the trigram window (e.g. "ok", "hi"). FTS5 cannot
    // match those at all, so fall back to a substring scan of the fields a
    // one- or two-letter search plausibly targets.
    const needle = fts.shortText;
    whereClauses.push(
      `(m.subject LIKE '%' || $${paramIdx} || '%'
        OR m.from_name LIKE '%' || $${paramIdx} || '%'
        OR m.from_address LIKE '%' || $${paramIdx} || '%')`,
    );
    params.push(needle);
    paramIdx++;
  }

  if (fts.exclude) {
    whereClauses.push(`m.rowid NOT IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH $${paramIdx})`);
    params.push(fts.exclude);
    paramIdx++;
  }

  // Account filter
  if (Array.isArray(accountId)) {
    if (accountId.length > 0) {
      const placeholders = accountId.map((_, i) => `$${paramIdx + i}`).join(", ");
      whereClauses.push(`m.account_id IN (${placeholders})`);
      params.push(...accountId);
      paramIdx += accountId.length;
    }
  } else if (accountId) {
    whereClauses.push(`m.account_id = $${paramIdx}`);
    params.push(accountId);
    paramIdx++;
  }

  const bind = (value: unknown): string => {
    params.push(value);
    return `$${paramIdx++}`;
  };
  whereClauses.push(...filterClauses(parsed, bind));
  for (const filters of parsed.excluded ?? []) {
    const clauses = filterClauses(filters, bind);
    // COALESCE: a message with no Cc or no subject gives NULL, and NOT NULL
    // would drop it although it does not match what is excluded.
    if (clauses.length > 0) whereClauses.push(`NOT COALESCE((${clauses.join(" AND ")}), 0)`);
  }

  // Exclude TRASH and SPAM unless the query explicitly targets those labels.
  // DRAFT is excluded only for pure-draft threads (DRAFT without INBOX) — threads
  // with a draft reply in progress (DRAFT + INBOX) should still appear in smart folders.
  const targetsSystemFolder =
    !!parsed.label ||
    parsed.in === "TRASH" ||
    parsed.in === "SPAM" ||
    parsed.in === "DRAFT" ||
    parsed.in === "ANYWHERE";
  if ((options.excludeSystemLabels ?? false) && !targetsSystemFolder) {
    // Exclude threads that are in TRASH/SPAM but NOT in INBOX (fully trashed/spammed threads).
    // Threads with both INBOX and TRASH are valid (some messages individually trashed) and must
    // still appear in smart folders and badge counts.
    whereClauses.push(
      `NOT (EXISTS (SELECT 1 FROM thread_labels tl2 WHERE tl2.account_id = m.account_id AND tl2.thread_id = m.thread_id AND tl2.label_id IN ('TRASH', 'SPAM')) AND NOT EXISTS (SELECT 1 FROM thread_labels tl2i WHERE tl2i.account_id = m.account_id AND tl2i.thread_id = m.thread_id AND tl2i.label_id = 'INBOX'))`,
    );
    whereClauses.push(
      `NOT (EXISTS (SELECT 1 FROM thread_labels tl3 WHERE tl3.account_id = m.account_id AND tl3.thread_id = m.thread_id AND tl3.label_id = 'DRAFT') AND NOT EXISTS (SELECT 1 FROM thread_labels tl4 WHERE tl4.account_id = m.account_id AND tl4.thread_id = m.thread_id AND tl4.label_id = 'INBOX'))`,
    );
  }

  const whereStr = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const whereParams = [...params];

  // Relevance needs something to score; without a MATCH there is no bm25 to
  // read, so a date listing is the only meaningful order.
  const useRelevance = sort === "relevance" && needsFts;

  let scoreSql: string;
  if (useRelevance) {
    scoreSql = scoreExpression(`$${paramIdx}`);
    params.push(Date.now());
    paramIdx++;
  } else {
    // Sorting by score DESC then equals date DESC, so the two paths share one
    // shape — including the MAX(score) group-by, which picks each thread's
    // most recent message.
    scoreSql = "m.date";
  }

  // The scored rows always go through a CTE: `messages_fts` itself exposes a
  // column called `rank`, so scoring in the outer SELECT would make the name
  // ambiguous. Inside the CTE the score is `score`; only the outer projection
  // renames it to `rank` for the SearchResult shape.
  // MATERIALIZED, always: left to itself SQLite may flatten the CTE into the
  // outer query, and when that outer query aggregates it moves bm25() into an
  // aggregate context where FTS5 refuses to evaluate it ("unable to use
  // function bm25 in the requested context"). Pinning it costs a scored pass
  // over the matches — tens of milliseconds — and takes the query plan out of
  // the correctness argument entirely.
  const hitsCte = `WITH hits AS MATERIALIZED (
    SELECT m.id as message_id,
      m.account_id,
      m.thread_id,
      m.subject,
      m.from_name,
      m.from_address,
      m.snippet,
      m.date,
      ${scoreSql} as score
    ${fromClause}
    ${whereStr}
  )`;

  const sql = groupByThread
    // One row per thread, keeping the best-scoring message of each. SQLite
    // resolves the bare columns from the row that produced MAX(score).
    ? `${hitsCte}
  SELECT ${RESULT_COLUMNS.join(", ")}, MAX(score) as rank
  FROM hits
  GROUP BY account_id, thread_id
  ORDER BY rank DESC, date DESC
  LIMIT $${paramIdx}`
    : `${hitsCte}
  SELECT DISTINCT ${RESULT_COLUMNS.join(", ")}, score as rank
  FROM hits
  ORDER BY rank DESC, date DESC
  LIMIT $${paramIdx}`;

  params.push(limit);

  return {
    sql,
    params,
    fromSql: fromClause,
    whereSql: whereStr,
    whereParams,
    tooShort: fts.tooShort,
  };
}
