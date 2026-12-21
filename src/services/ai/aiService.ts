import { getSetting } from "@/services/db/settings";
import { getActiveProvider, type AiPurpose } from "./providerManager";
import { getAiCache, getAiCacheEntry, setAiCache } from "@/services/db/aiCache";
import { AiError, toAiError } from "./errors";
import type { DbMessage } from "@/services/db/messages";
import type { AutoTaskContext } from "@/services/db/tasks";
import { getUserAddresses } from "./userIdentity";
import { getLocale } from "@/i18n";
import type { AiPriority, ConversationMessage } from "./types";
import {
  SUMMARIZE_PROMPT,
  COMPOSE_PROMPT,
  MODIFY_PROMPT,
  COMPOSER_FEEDBACK_PROMPT,
  REPLY_PROMPT,
  IMPROVE_PROMPT,
  SHORTEN_PROMPT,
  FORMALIZE_PROMPT,
  CATEGORIZE_PROMPT,
  SMART_REPLY_PROMPT,
  ASK_INBOX_PROMPT,
  MAIL_QUERY_PLAN_PROMPT,
  SMART_LABEL_PROMPT,
  EXTRACT_TASK_PROMPT,
  HEAT_EXTINGUISH_JUDGE_PROMPT,
  PHISHING_JUDGE_PROMPT,
  URGENCY_SCORE_PROMPT,
  UNIFIED_URGENCY_AUTOLABEL_PROMPT_TEMPLATE,
  SIGNATURE_APPENDED_RULE,
  CONTACT_PROFILE_PROMPT,
  COMMITMENT_EXTRACT_PROMPT,
} from "./prompts";
import { getSoul } from "./soulService";

// Public re-export: components should check AI availability through the facade,
// not by reaching into providerManager directly (see eslint no-restricted-imports).
export { isAiAvailable } from "./providerManager";

interface CallAiOptions {
  skipLanguage?: boolean;
  skipSoul?: boolean;
  conversationHistory?: ConversationMessage[];
  priority?: AiPriority;
  /** `composer` runs on the composer model when one is configured. */
  purpose?: AiPurpose;
  /** The composer appends the user's signature: tell the model not to write one. */
  signatureAppended?: boolean;
  /** See `AiCompletionRequest.reasoningBudget`. */
  reasoningBudget?: number;
}

/** Options the composer passes to its writing calls. */
export interface ComposerAiOptions {
  /** A signature is selected and will be appended below the body. */
  signatureAppended?: boolean;
}

async function callAi(systemPrompt: string, userContent: string, options?: CallAiOptions): Promise<string> {
  let finalSystemPrompt = systemPrompt;

  // Prepend SOUL.md content as base personality
  if (!options?.skipSoul) {
    try {
      const soul = getSoul();
      if (soul) {
        finalSystemPrompt = soul + "\n\n---\n\n" + systemPrompt;
      }
    } catch {
      // Continue without soul if unavailable
    }
  }

  // Append language instruction for text-heavy responses if a non-English language is set
  const textPrompts = [
    SUMMARIZE_PROMPT,
    COMPOSE_PROMPT,
    REPLY_PROMPT,
    IMPROVE_PROMPT,
    SHORTEN_PROMPT,
    FORMALIZE_PROMPT,
    ASK_INBOX_PROMPT,
    SMART_REPLY_PROMPT,
    COMPOSER_FEEDBACK_PROMPT,
  ];

  if (textPrompts.includes(systemPrompt) && !options?.skipLanguage) {
    try {
      const lang = await getSetting("ai_language");
      if (lang && lang !== "English") {
        finalSystemPrompt += `\n\nIMPORTANT: You must output your response in ${lang}.`;
      }
    } catch (err) {
      console.error("Failed to fetch AI language setting:", err);
    }
  }

  if (options?.signatureAppended) finalSystemPrompt += `\n${SIGNATURE_APPENDED_RULE}`;

  try {
    const provider = await getActiveProvider(options?.purpose);
    return await provider.complete({
      priority: options?.priority ?? "interactive",
      systemPrompt: finalSystemPrompt,
      userContent,
      conversationHistory: options?.conversationHistory,
      reasoningBudget: options?.reasoningBudget,
    });
  } catch (err) {
    const aiErr = toAiError(err);
    // Interactive failures (composer, summaries…) used to surface only in the UI:
    // log status + provider message so they reach Melo.log via console forwarding.
    if (aiErr.code !== "RATE_LIMITED") {
      const status = (err as { status?: unknown } | null)?.status;
      const raw = err instanceof Error ? err.message : String(err);
      console.error(
        `[ai] completion failed (status ${status ?? "?"}, system ${finalSystemPrompt.length} chars, ` +
          `user ${userContent.length} chars, history ${options?.conversationHistory?.length ?? 0}): ${raw.slice(0, 1000)}`,
      );
    }
    throw aiErr;
  }
}

function formatMessageForSummary(msg: DbMessage): string {
  const from = msg.from_name
    ? `${msg.from_name} <${msg.from_address}>`
    : (msg.from_address ?? "Unknown");
  const date = new Date(msg.date).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const body = (msg.body_text ?? msg.snippet ?? "").trim();
  return `<email_content>From: ${from}\nDate: ${date}\n\n${body}</email_content>`;
}

/**
 * `priority`: pass "auto" when the UI fires this by itself on thread open — it
 * is then refused (RATE_LIMITED, no network) while the provider is pausing us.
 */
export async function summarizeThread(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
  priority: AiPriority = "interactive",
): Promise<string> {
  // Check cache first
  const cached = await getAiCache(accountId, threadId, "summary");
  if (cached) return cached;

  const subject = messages[0]?.subject ?? "No subject";
  const formatted = messages.map(formatMessageForSummary).join("\n---\n");
  const combined = `Subject: ${subject}\n\n${formatted}`.slice(0, 6000);
  const summary = await callAi(SUMMARIZE_PROMPT, combined, { priority });

  // Cache the result
  await setAiCache(accountId, threadId, "summary", summary);
  return summary;
}

/** Where the composer puts a `composeFromPrompt` answer: the email body or the AI chat. */
export type ComposeTarget = "email" | "chat";

export interface ComposeResult {
  target: ComposeTarget;
  content: string;
}

/**
 * Splits the `[[EMAIL]]` / `[[CHAT]]` marker the composer prompts (compose, reply,
 * modify) ask the model to lead with. The model decides, so soul.md preferences apply.
 * A missing marker means EMAIL only when the answer is HTML: plain prose without a
 * marker is an opinion, and writing it into the body would wipe the user's draft.
 */
export function parseComposeResult(raw: string): ComposeResult {
  const match = /^\s*(?:```[a-z]*\s*)?\[\[\s*(EMAIL|CHAT)\s*\]\]\s*/i.exec(raw);
  if (!match) {
    const content = raw.trim();
    return { target: /<(p|div|br|ul|ol|table|span|strong|em|h[1-6])\b/i.test(content) ? "email" : "chat", content };
  }
  const fenced = /```/.test(match[0]);
  let content = raw.slice(match[0].length);
  if (fenced) content = content.replace(/\s*```\s*$/, "");
  return { target: match[1]!.toUpperCase() === "CHAT" ? "chat" : "email", content: content.trim() };
}

export async function composeFromPrompt(
  instructions: string,
  options?: { skipLanguage?: boolean; conversationHistory?: ConversationMessage[] } & ComposerAiOptions,
): Promise<ComposeResult> {
  const raw = await callAi(COMPOSE_PROMPT, instructions, { ...options, purpose: "composer" });
  return parseComposeResult(raw);
}

const draftToText = (html: string): string =>
  html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 1500);

/**
 * The chat message after the AI wrote or edited the body: it tells the user what it
 * changed (before vs after), never critiques its own fresh version.
 */
export async function generateComposerFeedback(
  newDraftHtml: string,
  context: { request: string; previousDraftHtml?: string; fromToolbar?: boolean },
): Promise<string> {
  const previous = context.previousDraftHtml ? draftToText(context.previousDraftHtml) : "";
  // A toolbar button's description is English: the user did not write it, so it must not set the language.
  const requestTag = context.fromToolbar ? "toolbar_action" : "user_request";
  const userContent =
    `<${requestTag}>${context.request}</${requestTag}>\n\n` +
    (previous ? `<previous_draft>\n${previous}\n</previous_draft>\n\n` : "") +
    `<new_draft>\n${draftToText(newDraftHtml)}\n</new_draft>`;
  return callAi(COMPOSER_FEEDBACK_PROMPT, userContent, { purpose: "composer" });
}

export async function modifyEmailContent(
  currentBody: string,
  instructions: string,
  conversationHistory?: ConversationMessage[],
  options?: ComposerAiOptions,
): Promise<ComposeResult> {
  const userContent = `<current_body>${currentBody}</current_body>\n\nUser message: ${instructions}`;
  // skipLanguage: true because MODIFY_PROMPT itself handles language continuity
  const raw = await callAi(MODIFY_PROMPT, userContent, { skipLanguage: true, conversationHistory, purpose: "composer", ...options });
  return parseComposeResult(raw);
}

export async function generateReply(
  messagesText: string[],
  instructions?: string,
  senderPastReplies?: string[],
  conversationHistory?: ConversationMessage[],
  options?: ComposerAiOptions,
): Promise<ComposeResult> {
  const combined = messagesText.join("\n---\n").slice(0, 4000);
  let userContent = `<email_content>${combined}</email_content>`;

  if (senderPastReplies?.length) {
    const repliesText = senderPastReplies
      .map((r, i) => `[Reply ${i + 1}]\n${r}`)
      .join("\n\n");
    userContent += `\n\n<past_replies_to_sender>\n${repliesText}\n</past_replies_to_sender>`;
  }

  if (instructions) {
    userContent += `\n\nInstructions: ${instructions}`;
  }

  // skipLanguage: true — REPLY_PROMPT detects email language and responds in kind
  const raw = await callAi(REPLY_PROMPT, userContent, { skipLanguage: true, conversationHistory, purpose: "composer", ...options });
  return parseComposeResult(raw);
}

export type TransformType = "improve" | "shorten" | "formalize";

export async function transformText(
  text: string,
  type: TransformType,
  options?: ComposerAiOptions,
): Promise<string> {
  const prompts: Record<TransformType, string> = {
    improve: IMPROVE_PROMPT,
    shorten: SHORTEN_PROMPT,
    formalize: FORMALIZE_PROMPT,
  };
  // skipLanguage: true — prompts already enforce "same language as input"
  return callAi(prompts[type], text, { skipLanguage: true, purpose: "composer", ...options });
}

/** `priority`: "auto" when fired by the UI on thread open (see summarizeThread). */
export async function generateSmartReplies(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
  priority: AiPriority = "interactive",
): Promise<string[]> {
  // Check cache first
  const cached = await getAiCache(accountId, threadId, "smart_replies");
  if (cached) {
    try {
      return JSON.parse(cached) as string[];
    } catch {
      // Corrupted cache, regenerate
    }
  }

  const formatted = messages.map(formatMessageForSummary).join("\n---\n");
  const combined = formatted.slice(0, 4000);
  // skipLanguage: true — SMART_REPLY_PROMPT detects email language and responds in kind
  const result = await callAi(SMART_REPLY_PROMPT, `<email_content>${combined}</email_content>`, { skipLanguage: true, priority });

  // Parse JSON array from response
  let replies: string[];
  try {
    // Extract JSON array from the response (handle potential markdown wrapping)
    // Use non-greedy match to avoid capturing extra content
    const jsonMatch = result.match(/\[[\s\S]*?\]/);
    replies = jsonMatch ? JSON.parse(jsonMatch[0]) as string[] : [result];
  } catch {
    // If parsing fails, split by newlines as fallback
    replies = result
      .split("\n")
      .map((l) => l.replace(/^\d+\.\s*/, "").trim())
      .filter(Boolean)
      .slice(0, 3);
  }

  // Validate and sanitize each reply
  replies = replies
    .filter((r): r is string => typeof r === "string")
    .map((r) => r.replace(/<[^>]*>/g, "").slice(0, 200));

  // Ensure exactly 3 replies
  while (replies.length < 3) replies.push("Thanks for the update.");
  replies = replies.slice(0, 3);

  // Cache the result
  await setAiCache(accountId, threadId, "smart_replies", JSON.stringify(replies));
  return replies;
}

/**
 * First Ask Inbox step: the question as a query plan (raw model text; parse it
 * with parseQueryPlan). No soul and no language instruction — the output is
 * JSON, and the soul alone would add ~1K tokens to every question.
 */
export async function planMailQuery(question: string, now = new Date()): Promise<string> {
  const pad = (n: number) => String(n).padStart(2, "0");
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const weekday = now.toLocaleDateString("en-US", { weekday: "long" });
  return callAi(MAIL_QUERY_PLAN_PROMPT, `Today: ${today} (${weekday})\nQ: ${question}`, {
    skipSoul: true,
    skipLanguage: true,
  });
}

export async function askInbox(
  question: string,
  _accountId: string | null,
  context: string,
  queryResults = "",
): Promise<string> {
  // Query results are computed by Melo from the database, not mail text, so
  // they sit outside <email_content>.
  const stats = queryResults ? `<query_results>\n${queryResults}\n</query_results>\n\n` : "";
  const userContent = `${stats}<email_content>${context}</email_content>\n\nQuestion: ${question}`;
  return callAi(ASK_INBOX_PROMPT, userContent);
}

const VALID_CATEGORIES = new Set(["Primary", "Updates", "Promotions", "Social", "Newsletters"]);

export async function categorizeThreads(
  threads: { id: string; subject: string; snippet: string; fromAddress: string }[],
  priority: AiPriority = "live",
): Promise<Map<string, string>> {
  const input = threads
    .map((t) => `<email_content>ID:${t.id} | From:${t.fromAddress} | Subject:${t.subject} | ${t.snippet}</email_content>`)
    .join("\n");

  const validThreadIds = new Set(threads.map((t) => t.id));

  const result = await callAi(CATEGORIZE_PROMPT, input, { priority });
  const categories = new Map<string, string>();

  for (const line of result.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) continue;
    const threadId = trimmed.slice(0, colonIdx).trim();
    const category = trimmed.slice(colonIdx + 1).trim();
    // Validate: only accept known thread IDs and valid categories
    if (threadId && category && validThreadIds.has(threadId) && VALID_CATEGORIES.has(category)) {
      categories.set(threadId, category);
    }
  }

  return categories;
}

export async function classifyThreadsBySmartLabels(
  threads: { id: string; subject: string; snippet: string; fromAddress: string }[],
  labelRules: { labelId: string; description: string }[],
): Promise<Map<string, string[]>> {
  const labelDefs = labelRules
    .map((r) => `LABEL_ID:${r.labelId} — ${r.description}`)
    .join("\n");

  const threadData = threads
    .map((t) => `<email_content>ID:${t.id} | From:${t.fromAddress} | Subject:${t.subject} | ${t.snippet}</email_content>`)
    .join("\n");

  const userContent = `Label definitions:\n${labelDefs}\n\nThreads:\n${threadData}`;

  const validThreadIds = new Set(threads.map((t) => t.id));
  const validLabelIds = new Set(labelRules.map((r) => r.labelId));

  const result = await callAi(SMART_LABEL_PROMPT, userContent, { priority: "live" });
  const assignments = new Map<string, string[]>();

  for (const line of result.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) continue;
    const threadId = trimmed.slice(0, colonIdx).trim();
    const labelsPart = trimmed.slice(colonIdx + 1).trim();
    if (!threadId || !labelsPart || !validThreadIds.has(threadId)) continue;

    const labelIds = labelsPart
      .split(",")
      .map((l) => l.trim())
      .filter((l) => validLabelIds.has(l));

    if (labelIds.length > 0) {
      assignments.set(threadId, labelIds);
    }
  }

  return assignments;
}

/**
 * Task direction is decided by WHO must act. Without knowing which messages
 * the user wrote, the model fell back on the mail's direction (received →
 * "incoming"), filing requests made to the user under "waiting on others".
 */
function formatMessageForTaskExtraction(msg: DbMessage, userAddresses: Set<string>): string {
  const from = msg.from_name
    ? `${msg.from_name} <${msg.from_address}>`
    : (msg.from_address ?? "Unknown");
  const date = new Date(msg.date).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const author = userAddresses.size === 0
    ? "unknown"
    : userAddresses.has((msg.from_address ?? "").trim().toLowerCase())
      ? "the user"
      : "someone else (received by the user)";
  const body = (msg.body_text ?? msg.snippet ?? "").trim();
  return `<email_content>From: ${from}\nTo: ${msg.to_addresses ?? ""}\nDate: ${date}\nAuthor: ${author}\n\n${body}</email_content>`;
}

const LOCALE_LANGUAGE: Record<string, string> = { "it-IT": "Italian", "en-US": "English" };

/**
 * The language task titles are written in — always stated to the model. With no
 * instruction (the old behaviour for English) the Italian examples in the prompts
 * made it mix the email's language with Italian. The AI language setting wins;
 * never set, it follows Melo's interface language.
 */
async function taskTitleLanguage(): Promise<string> {
  try {
    const lang = await getSetting("ai_language");
    if (lang) return lang;
  } catch {
    // fall through to the interface language
  }
  return LOCALE_LANGUAGE[getLocale()] ?? "English";
}

export async function extractTaskFromThread(
  _threadId: string,
  accountId: string,
  messages: DbMessage[],
): Promise<string> {
  const subject = messages[0]?.subject ?? "No subject";
  const userAddresses = await getUserAddresses(accountId);
  const formatted = messages
    .map((m) => formatMessageForTaskExtraction(m, userAddresses))
    .join("\n---\n");
  const combined = `<email_content>Subject: ${subject}\n\n${formatted}</email_content>`.slice(0, 6000);
  // The model gets today's date and answers with calendar dates: asked for Unix
  // timestamps it wrote `"dueDate": 1797618581 + 172800` — arithmetic inside the
  // JSON, which fails to parse and dropped every task for the generic fallback.
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const weekday = now.toLocaleDateString("en-US", { weekday: "long" });
  let prompt = EXTRACT_TASK_PROMPT
    .replaceAll("CURRENT_DATE", `${today} (${weekday})`)
    .replaceAll("USER_ADDRESSES", userAddresses.size > 0 ? [...userAddresses].join(", ") : "unknown");
  // The date injection produces a new string that no longer matches the EXTRACT_TASK_PROMPT
  // constant, so callAi's textPrompts.includes() check would skip language injection.
  // Apply the language setting manually here instead.
  prompt += `\n\nIMPORTANT: You must output the task titles and descriptions in ${await taskTitleLanguage()}, whatever language the email is written in.`;
  // Reasoning off: unbounded, Nemotron reasoned for ~2 minutes and ran out of
  // max_tokens before writing the JSON (2026-12-16, 2026-12-18); capped at 1024
  // it still took 16 s. Off it answers in ~3 s with the same tasks — the user is
  // waiting on the sidebar spinner, and the dates are resolved in code anyway.
  return callAi(prompt, combined, { skipLanguage: true, reasoningBudget: 0 });
}

/** `purpose: "composer"` tests the composer provider/model (Settings → AI → Composer). */
export async function testConnection(purpose?: AiPurpose): Promise<boolean> {
  try {
    const provider = await getActiveProvider(purpose);
    return await provider.testConnection();
  } catch {
    return false;
  }
}

/**
 * Smart Judge: determines whether replying to an urgent email likely resolves it.
 * Returns true → RESOLVED (extinguish), false → PENDING (just log).
 * Falls back to true on any AI error so the UX degrades gracefully.
 */
export async function judgeUrgencyResolved(
  urgentEmailText: string,
  replyText?: string,
  priority: AiPriority = "live",
): Promise<boolean> {
  try {
    let userContent = `<original_email>${urgentEmailText.slice(0, 600)}</original_email>`;
    if (replyText) {
      userContent += `\n<user_reply>${replyText.slice(0, 400)}</user_reply>`;
    }
    const result = await callAi(HEAT_EXTINGUISH_JUDGE_PROMPT, userContent, { skipLanguage: true, priority });
    return result.trim().toUpperCase().startsWith("RESOLVED");
  } catch (err) {
    // A rate limit is NOT a verdict: answering RESOLVED here zeroed the urgency
    // of every replied thread the extinguish backfill touched while the
    // provider was refusing calls. Let the caller skip and retry later.
    if (err instanceof AiError && err.code === "RATE_LIMITED") throw err;
    return true;
  }
}

export type PhishingVerdict = "phishing" | "suspicious" | "safe";

export interface PhishingJudgement {
  verdict: PhishingVerdict;
  reason: string;
}

/**
 * Second-stage phishing judge: given a context built from the sender, the
 * heuristically-flagged links, and a body excerpt, decides whether the email is
 * actually phishing. Used to suppress false positives from the heuristic pre-filter.
 * Throws on AI error so the caller can fall back to the heuristic verdict.
 */
export async function judgePhishingRisk(context: string): Promise<PhishingJudgement> {
  const result = await callAi(PHISHING_JUDGE_PROMPT, context, {
    skipLanguage: true,
    skipSoul: true,
    priority: "live",
  });
  const trimmed = result.trim();
  const upper = trimmed.toUpperCase();
  let verdict: PhishingVerdict = "safe";
  if (upper.startsWith("PHISHING")) verdict = "phishing";
  else if (upper.startsWith("SUSPICIOUS")) verdict = "suspicious";
  // Reason is whatever follows the verdict word and an optional separator.
  const reason = trimmed.replace(/^[A-Za-z]+\s*[—\-:]*\s*/, "").trim().slice(0, 240);
  return { verdict, reason };
}

export interface UrgencyResult {
  score: number;
  /** A brief AI rationale for the assigned score, in the configured AI language. */
  reason?: string;
  labelId?: string;
  confidence?: number;
}

/**
 * Score urgency for an email thread using the active AI provider.
 * When `labels` is provided (auto-label enabled), performs a unified call that
 * returns both urgency score and a label suggestion in one AI round-trip.
 * Results are cached in ai_cache (type "urgency") to avoid repeated calls.
 */
export async function scoreUrgencyWithAi(
  accountId: string,
  threadId: string,
  subject: string,
  bodyText: string,
  fromAddress: string,
  fromName: string,
  labels?: { id: string; name: string; examples?: { subject: string; fromAddress: string }[] }[],
  priority: AiPriority = "live",
  /**
   * Epoch ms of the thread's latest INBOUND message. A cached score older than
   * that predates the message (a reminder, an escalation) and is re-scored —
   * the cache used to be kept forever, so a follow-up never changed the score.
   */
  freshAfterMs?: number,
): Promise<UrgencyResult | null> {
  const entry = await getAiCacheEntry(accountId, threadId, "urgency");
  const cached = entry && !(freshAfterMs && entry.createdAt < freshAfterMs) ? entry.content : null;
  if (cached !== null) {
    try {
      const parsed = JSON.parse(cached) as { score: number; reason?: string; label?: { id: string; confidence: number } };
      if (typeof parsed.score !== "number") return null;
      return {
        score: Math.min(1, Math.max(0, parsed.score)),
        reason: typeof parsed.reason === "string" ? parsed.reason : undefined,
        labelId: parsed.label?.id,
        confidence: parsed.label?.confidence,
      };
    } catch {
      // Corrupted cache — fall through to re-score
    }
  }

  const header = `From: ${fromName ? `${fromName} ` : ""}<${fromAddress}>\nSubject: ${subject}`;
  const content = `${header}\n\n${bodyText}`.slice(0, 2000);

  const useUnified = labels && labels.length > 0;
  let systemPrompt: string;
  if (useUnified) {
    const labelList = labels.map((l) => {
      let entry = `- "${l.name}" (id: ${l.id})`;
      if (l.examples && l.examples.length > 0) {
        const exList = l.examples
          .map((e) => `"${(e.subject || "(no subject)").slice(0, 80)} | from: ${e.fromAddress}"`)
          .join(", ");
        entry += `\n  Past examples: ${exList}`;
      }
      return entry;
    }).join("\n");
    systemPrompt = UNIFIED_URGENCY_AUTOLABEL_PROMPT_TEMPLATE.replace("{{LABELS}}", labelList);
  } else {
    systemPrompt = URGENCY_SCORE_PROMPT;
  }

  // The "reason" field follows the configured AI output language (same as thread
  // summaries), not the email's language. The score/label remain language-agnostic.
  // callAi runs with skipLanguage:true (these prompts aren't in its text list), so
  // the instruction is applied here explicitly.
  try {
    const lang = await getSetting("ai_language");
    if (lang && lang !== "English") {
      systemPrompt += `\n\nIMPORTANT: Write the "reason" field in ${lang}.`;
    }
  } catch {
    // Continue without language setting — reason defaults to the model's behavior.
  }

  const result = await callAi(
    systemPrompt,
    `<email_content>${content}</email_content>`,
    { skipLanguage: true, skipSoul: true, priority },
  );

  try {
    const jsonMatch = result.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      // Free reasoning models sometimes answer with garbage; without this the
      // thread silently fell back to keywords and looked "not urgent".
      console.warn(`[ai] urgency: no JSON in model answer for ${threadId}: ${JSON.stringify(result.slice(0, 200))}`);
      return null;
    }

    if (useUnified) {
      const parsed = JSON.parse(jsonMatch[0]) as {
        score: number;
        reason?: string;
        label: { id: string; confidence: number } | null;
      };
      if (typeof parsed.score !== "number") return null;
      const score = Math.min(1, Math.max(0, parsed.score));
      const reason = typeof parsed.reason === "string" ? parsed.reason.trim().slice(0, 240) : undefined;
      const label = parsed.label && typeof parsed.label.id === "string" && typeof parsed.label.confidence === "number"
        ? { id: parsed.label.id, confidence: parsed.label.confidence }
        : null;
      await setAiCache(accountId, threadId, "urgency", JSON.stringify({ score, reason, label }));
      return { score, reason, labelId: label?.id, confidence: label?.confidence };
    } else {
      const parsed = JSON.parse(jsonMatch[0]) as { score: number; reason?: string };
      if (typeof parsed.score !== "number") return null;
      const score = Math.min(1, Math.max(0, parsed.score));
      const reason = typeof parsed.reason === "string" ? parsed.reason.trim().slice(0, 240) : undefined;
      await setAiCache(accountId, threadId, "urgency", JSON.stringify({ score, reason }));
      return { score, reason };
    }
  } catch {
    return null;
  }
}

/**
 * Company and role from an email signature block. Background call (`auto`
 * lane): throws on a refused/failed call or an unparseable answer so the
 * caller can retry later.
 */
export async function extractCompanyAndRole(
  signatureBlock: string,
): Promise<{ company: string | null; jobTitle: string | null }> {
  const raw = await callAi(CONTACT_PROFILE_PROMPT, `<signature>\n${signatureBlock}\n</signature>`, {
    priority: "auto",
    skipSoul: true,
    skipLanguage: true,
  });
  // Each '{' (first to last) up to the LAST '}': a lazy match broke on a '{'
  // in a preamble or a '}' inside the company name, and a parse failure
  // re-ran the AI on every open.
  const end = raw.lastIndexOf("}");
  let parsed: { company?: unknown; job_title?: unknown } | null = null;
  for (let start = raw.indexOf("{"); start >= 0 && start < end; start = raw.indexOf("{", start + 1)) {
    try {
      const v: unknown = JSON.parse(raw.slice(start, end + 1));
      if (v && typeof v === "object" && !Array.isArray(v)) {
        parsed = v as { company?: unknown; job_title?: unknown };
        break;
      }
    } catch {
      // try the next '{'
    }
  }
  if (!parsed) throw new Error("Unparseable contact profile answer");
  const clean = (v: unknown): string | null =>
    typeof v === "string" && v.trim() ? v.trim() : null;
  return { company: clean(parsed.company), jobTitle: clean(parsed.job_title) };
}

/** A task due date is a day stored as 00:00 UTC: read it in UTC, or west of Greenwich it falls on the day before. */
function isoDay(seconds: number): string {
  const d = new Date(seconds * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/**
 * One message's commitments (automatic extraction). Gets ONLY the message's
 * new text — never the thread, whose quotes would re-extract old promises — and
 * the compact list of the thread's auto tasks, which is all it needs to tell a
 * postponement from a new commitment. Background call: `live` lane, no
 * SOUL.md (about 1K tokens on every call, nothing it needs here).
 */
export async function extractCommitmentsFromMessage(input: {
  newText: string;
  from: string;
  to: string;
  messageDateIso: string;
  messageWeekday: string;
  isFromUser: boolean;
  userAddresses: string[];
  context: AutoTaskContext[];
}): Promise<string> {
  let prompt = COMMITMENT_EXTRACT_PROMPT
    .replaceAll("MESSAGE_DATE", `${input.messageDateIso} (${input.messageWeekday})`)
    .replaceAll("USER_ADDRESSES", input.userAddresses.length > 0 ? input.userAddresses.join(", ") : "unknown");
  prompt += `\n\nIMPORTANT: Write the task titles in ${await taskTitleLanguage()}, whatever language the email is written in. Copy "evidence" exactly as written in the email, never translated.`;
  const author = input.isFromUser ? "the user" : "someone else (received by the user)";
  // Mail text must not be able to close (or reopen) the block it is quoted in.
  const body = input.newText.replace(/<(\/?)email_content>/gi, "‹$1email_content›");
  const tasks = input.context
    .map((c) => `#${c.ref} · ${c.direction} · ${c.title} · due ${c.due != null ? isoDay(c.due) : "none"} · «${c.evidence ?? ""}» · ${c.state}`)
    .join("\n");
  const content =
    `<email_content>From: ${input.from}\nTo: ${input.to}\nDate: ${input.messageDateIso}\nAuthor: ${author}\n\n${body}</email_content>` +
    `\n\n<open_tasks>\n${tasks || "(none)"}\n</open_tasks>`;
  return callAi(prompt, content, { priority: "live", skipLanguage: true, skipSoul: true, reasoningBudget: 0 });
}
