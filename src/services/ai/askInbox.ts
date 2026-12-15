import { searchMessages, getMessageExcerpts, type SearchResult } from "@/services/db/search";
import { askInbox as callAskInbox, planMailQuery } from "./aiService";
import { parseQueryPlan, hasStructuralFilters, type MailQueryPlan } from "./mailQuery/plan";
import { executeMailQuery, formatMailQueryResult } from "./mailQuery/execute";
import { getAttachmentNamesForMessages } from "@/services/db/attachments";
import { getSetting } from "@/services/db/settings";
import { getAccountRagEnabled, getRagEnabledAccountIds } from "@/services/db/accounts";
import {
  generateEmbedding,
  sanitizeForEmbedding,
  getEmbeddingPrefixes,
} from "./ollamaEmbeddings";
import { invoke } from "@tauri-apps/api/core";

interface RustSearchHit {
  message_id: string;
  account_id: string;
  thread_id: string;
  subject: string | null;
  from_name: string | null;
  from_address: string | null;
  snippet: string | null;
  date: number;
  score: number;
  chunk_text: string | null;
}

export function extractSearchTerms(question: string): string {
  const stopWords = new Set([
    "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
    "have", "has", "had", "do", "does", "did", "will", "would", "could",
    "should", "may", "might", "shall", "can", "need", "dare", "ought",
    "used", "to", "of", "in", "for", "on", "with", "at", "by", "from",
    "as", "into", "through", "during", "before", "after", "above", "below",
    "between", "out", "off", "over", "under", "again", "further", "then",
    "once", "here", "there", "when", "where", "why", "how", "what", "which",
    "who", "whom", "this", "that", "these", "those", "am", "about", "up",
    "my", "me", "i", "we", "our", "you", "your", "he", "she", "it", "they",
    "them", "his", "her", "its", "and", "but", "or", "nor", "not", "so",
    "very", "just", "also", "any", "each", "every", "all", "both", "few",
    "more", "most", "some", "such", "no", "only", "own", "same", "than",
    "too", "if", "tell", "know", "find", "get", "got",
    // Italian
    "il", "lo", "la", "le", "li", "gli", "un", "una", "uno", "dei", "del",
    "della", "dello", "delle", "degli", "al", "allo", "alla", "alle", "agli",
    "ai", "dal", "dalla", "dallo", "dalle", "dagli", "dai", "nel", "nella",
    "nello", "nelle", "negli", "nei", "sul", "sulla", "sullo", "sulle",
    "sugli", "sui", "per", "tra", "fra", "con", "su", "da", "di", "in",
    "e", "o", "ma", "se", "che", "chi", "cui", "non", "si", "mi", "ti",
    "ci", "vi", "lo", "li", "ne", "è", "sono", "era", "ho", "ha", "hai",
    "quando", "dove", "come", "cosa", "quale", "quali", "perché", "anche",
    "già", "ancora", "sempre", "mai", "fissata", "stato", "stata", "questo",
    "questa", "questi", "queste", "loro", "mio", "mia", "tuo", "tua",
    // Italian elided forms — the apostrophe split below leaves these behind
    "dell", "nell", "all", "sull", "dall", "quell", "quest", "un",
  ]);

  return question
    // Elisions ("l'ultima", "dell'auto") must split into two tokens, not
    // collapse into a nonword ("lultima") that FTS will never match.
    .replace(/['’]/g, " ")
    .replace(/[?!.,;:"]/g, "")
    .split(/\s+/)
    .filter((word) => !stopWords.has(word.toLowerCase()) && word.length > 1)
    .join(" ");
}

/** How many messages are retrieved before the answer is composed. */
const RETRIEVAL_LIMIT = 20;

/** How many of them are quoted into the model's context. */
const CONTEXT_MESSAGES = 10;

/** "List" questions quote more mails, each with a shorter excerpt. */
const LIST_CONTEXT_MESSAGES = 25;
const LIST_EXCERPT_CHARS = 300;

/** Characters of body text per context entry. */
const CONTEXT_EXCERPT_CHARS = 1200;

export interface AskInboxResult {
  answer: string;
  sourceMessages: SearchResult[];
}

function rustHitToSearchResult(h: RustSearchHit): SearchResult & { chunk_text?: string | null } {
  return {
    chunk_text: h.chunk_text,
    message_id: h.message_id,
    account_id: h.account_id,
    thread_id: h.thread_id,
    subject: h.subject,
    from_name: h.from_name,
    from_address: h.from_address,
    snippet: h.snippet,
    date: h.date,
    rank: h.score,
  };
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function formatDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Returns the lower bound as a Unix-ms timestamp (midnight local time of the
// matched day) so the hybrid Rust path can filter by message date directly.
// The FTS fallback formats it back to an `after:YYYY-MM-DD` token.
export function extractDateConstraint(question: string): number | null {
  const q = question.toLowerCase();
  const now = new Date();

  const daysAgo = (n: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() - n);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };

  if (/\boggi\b|\btoday\b/.test(q)) return daysAgo(0);
  if (/\bieri\b|\byesterday\b/.test(q)) return daysAgo(1);
  if (/ultime?\s+24\s+ore|last\s+24\s+hours?|past\s+24\s+hours?/.test(q)) return daysAgo(1);
  if (/ultime?\s+48\s+ore|last\s+48\s+hours?/.test(q)) return daysAgo(2);
  if (/questa\s+settimana|this\s+week/.test(q)) return daysAgo(7);
  if (/settimana\s+scorsa|last\s+week/.test(q)) return daysAgo(14);
  if (/questo\s+mese|this\s+month/.test(q)) return daysAgo(30);
  if (/mese\s+scorso|last\s+month/.test(q)) return daysAgo(60);

  const nDays = q.match(/ultim[io]\s+(\d+)\s+giorn[io]i?|last\s+(\d+)\s+days?/);
  if (nDays) return daysAgo(parseInt(nDays[1] ?? nDays[2] ?? "7", 10));

  const nWeeks = q.match(/ultime?\s+(\d+)\s+settimane?|last\s+(\d+)\s+weeks?/);
  if (nWeeks) return daysAgo(parseInt(nWeeks[1] ?? nWeeks[2] ?? "2", 10) * 7);

  return null;
}

/** Retrieval settings shared by the FTS-only fallbacks in askMyInbox. */
const RETRIEVAL_OPTIONS = (accountId: string | null) =>
  ({
    accountId: accountId ?? undefined,
    limit: RETRIEVAL_LIMIT,
    sort: "relevance" as const,
    matchMode: "any" as const,
  });

type RetrievedMessage = SearchResult & { chunk_text?: string | null };

/**
 * Relevance retrieval (hybrid FTS + vectors when RAG is on, FTS otherwise):
 * the mails whose CONTENT best matches the question. Used for content
 * questions; questions about the mailbox as a whole go through the query plan.
 */
async function retrieveRelevant(question: string, accountId: string | null): Promise<RetrievedMessage[]> {
  const terms = extractSearchTerms(question);
  const afterMs = extractDateConstraint(question);
  if (!terms.trim() && afterMs == null) return [];

  // The extracted keywords are a guess, so they are matched with "any" (OR)
  // rather than the search bar's "all" (AND) — a question that mentions one
  // term the mail does not use must not zero the retrieval.
  const ftsQuery = [
    terms.trim(),
    afterMs != null ? `after:${formatDate(new Date(afterMs))}` : null,
  ]
    .filter(Boolean)
    .join(" ");

  // Semantic accounts: the active one (if RAG-enabled), or — in the unified
  // "all accounts" view — every RAG-enabled account at once.
  const ragEnabled = await getSetting("rag_enabled");
  let ragAccountIds: string[] = [];
  if (ragEnabled === "true") {
    if (accountId != null) {
      if (await getAccountRagEnabled(accountId)) ragAccountIds = [accountId];
    } else {
      ragAccountIds = await getRagEnabledAccountIds();
    }
  }
  const serverUrl = ragAccountIds.length > 0 ? await getSetting("ollama_server_url") : null;
  const embeddingModel = (await getSetting("embedding_model")) ?? "nomic-embed-text";

  if (serverUrl && ragAccountIds.length > 0) {
    // Generate query embedding from Ollama (still JS-side, network call)
    const cleanQuery = sanitizeForEmbedding(question, 256);
    const { query: queryPrefix } = getEmbeddingPrefixes(embeddingModel);
    const prefixedQuery = cleanQuery
      ? queryPrefix ? `${queryPrefix}${cleanQuery}` : cleanQuery
      : cleanQuery;

    const queryEmbedding = prefixedQuery
      ? await generateEmbedding(prefixedQuery, serverUrl, embeddingModel)
      : null;

    if (queryEmbedding) {
      // Hybrid FTS + vector retrieval with RRF fusion — fully in Rust
      const hits = await invoke<RustSearchHit[]>("ask_inbox_rust", {
        queryEmbedding,
        accountIds: ragAccountIds,
        ftsTerms: terms,
        limit: 20,
        afterMs,
        model: embeddingModel,
      });
      return hits.map(rustHitToSearchResult);
    }
    // Ollama unreachable — fall back to FTS silently
  }
  return searchMessages(ftsQuery, RETRIEVAL_OPTIONS(accountId));
}

function contextSize(plan: MailQueryPlan | null): number {
  return plan?.op === "list" ? LIST_CONTEXT_MESSAGES : CONTEXT_MESSAGES;
}

/** The question as a validated query plan, or null (planner failed or unreadable). */
async function planQuestion(question: string): Promise<MailQueryPlan | null> {
  try {
    return parseQueryPlan(await planMailQuery(question));
  } catch (err) {
    console.warn("[askInbox] query planner unavailable, using retrieval only:", err);
    return null;
  }
}

export async function askMyInbox(
  question: string,
  accountId: string | null,
): Promise<AskInboxResult> {
  // Step 1 — what is being asked, as filters + an operation. Counting,
  // grouping and listing run on the whole mailbox: the model only ever sees a
  // sample of ~10 mails and used to count those ("4" for a sender with 442).
  const plan = await planQuestion(question);

  let results: RetrievedMessage[] | null = null;
  let queryResults = "";
  if (plan && (plan.op !== "answer" || hasStructuralFilters(plan))) {
    try {
      const result = await executeMailQuery(plan, accountId);
      const quoted = Math.min(result.messages.length, contextSize(plan));
      queryResults = formatMailQueryResult(plan, result, quoted);
      results = result.messages;
    } catch (err) {
      console.warn("[askInbox] query plan failed, using retrieval only:", err);
    }
  }

  // Step 2 — content questions (and filtered ones that found nothing) use
  // relevance retrieval. A count of zero is an answer, not a miss.
  if (results == null || (results.length === 0 && plan?.op === "answer")) {
    results = await retrieveRelevant(question, accountId);
  }

  if (results.length === 0 && !queryResults) {
    return {
      answer: "I couldn't find any relevant emails for your question. Try a different question or check your search terms.",
      sourceMessages: [],
    };
  }

  const quotedCount = contextSize(plan);

  // Short positional markers ("[#3]") instead of the raw message id: models
  // mangle 55-char ids (one dropped UUID character breaks every citation),
  // and the index maps straight back onto `sourceMessages`.
  //
  // The body — not the snippet — is what the model needs. The hybrid path
  // already returns the passage whose embedding matched; everything else gets
  // an excerpt pulled from the message here.
  const needExcerpt = results
    .filter((r) => !r.chunk_text)
    .slice(0, quotedCount)
    .map((r) => ({ accountId: r.account_id, messageId: r.message_id }));
  const contextRefs = results
    .slice(0, quotedCount)
    .map((r) => ({ accountId: r.account_id, messageId: r.message_id }));
  // Attachment names go to the model with every mail: a question about a
  // file ("where is the Lens balance sheet?") needs the file's name, and the
  // body rarely spells it out.
  const [excerpts, attachmentNames] = await Promise.all([
    getMessageExcerpts(needExcerpt, plan?.op === "list" ? LIST_EXCERPT_CHARS : CONTEXT_EXCERPT_CHARS),
    getAttachmentNamesForMessages(contextRefs).catch((err) => {
      console.warn("[askInbox] attachment names unavailable:", err);
      return new Map<string, string[]>();
    }),
  ]);

  const context = results
    .slice(0, quotedCount)
    .map((r, i) => {
      const date = new Date(r.date).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
      const from = r.from_name
        ? `${r.from_name} <${r.from_address}>`
        : (r.from_address ?? "Unknown");
      const body =
        r.chunk_text?.trim() ||
        excerpts.get(r.message_id) ||
        r.snippet ||
        "";
      const names = attachmentNames.get(r.message_id);
      const attachments = names?.length ? `\nAttachments: ${names.join(", ")}` : "";
      return `[#${i + 1}]\nFrom: ${from}\nDate: ${date}\nSubject: ${r.subject ?? "(no subject)"}${attachments}\nContent: ${body}`;
    })
    .join("\n---\n");

  const answer = await callAskInbox(question, accountId, context, queryResults);
  return { answer, sourceMessages: results };
}
