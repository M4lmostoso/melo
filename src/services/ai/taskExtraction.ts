import { extractTaskFromThread as aiExtract } from "./aiService";
import type { DbMessage } from "@/services/db/messages";
import type { TaskPriority, TaskDirection } from "@/services/db/tasks";

export interface ExtractedTask {
  title: string;
  description: string | null;
  dueDate: number | null;
  priority: TaskPriority;
  direction: TaskDirection;
}

const VALID_PRIORITIES = new Set<TaskPriority>(["none", "low", "medium", "high", "urgent"]);
const VALID_DIRECTIONS = new Set<TaskDirection>(["incoming", "outgoing"]);

const DAY_S = 86_400;

/**
 * The model answers with a calendar date ("YYYY-MM-DD"), "ASAP" or null; the
 * timestamp is computed here. A date is due at the END of that local day, so a
 * task "by Friday" is not overdue on Friday morning. No deadline → 48 h, ASAP →
 * 24 h (the defaults the prompt used to make the model compute). A bare number
 * is still accepted as a Unix timestamp (seconds, or ms when it is that large).
 */
export function resolveDueDate(raw: unknown, nowMs: number = Date.now()): number {
  const nowS = Math.floor(nowMs / 1000);
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  if (typeof raw === "string") {
    const value = raw.trim();
    if (/^asap$/i.test(value)) return nowS + DAY_S;
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
    if (m) {
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59);
      // Reject rollovers like 2026-02-31 → March 3rd.
      if (d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3])) {
        return Math.floor(d.getTime() / 1000);
      }
    }
  }
  return nowS + 2 * DAY_S;
}

/**
 * Models told to compute timestamps wrote `"dueDate": 1797618581 + 172800`: not
 * JSON, so the whole answer was lost. Fold such sums before parsing.
 */
function foldNumericSums(json: string): string {
  return json.replace(/(:\s*)(\d+(?:\s*\+\s*\d+)+)(?=\s*[,}\]])/g, (_all, prefix: string, sum: string) =>
    prefix + String(sum.split("+").reduce((acc, n) => acc + Number(n.trim()), 0)),
  );
}

function parseOne(raw: unknown, fallbackTitle: string): ExtractedTask {
  if (typeof raw !== "object" || raw === null) {
    return { title: fallbackTitle, description: null, dueDate: null, priority: "medium", direction: "outgoing" };
  }
  const obj = raw as Record<string, unknown>;
  return {
    title: (typeof obj.title === "string" && obj.title.trim())
      ? obj.title.trim()
      : fallbackTitle,
    description: typeof obj.description === "string" ? obj.description : null,
    dueDate: resolveDueDate(obj.dueDate),
    priority: VALID_PRIORITIES.has(obj.priority as TaskPriority)
      ? (obj.priority as TaskPriority)
      : "medium",
    direction: VALID_DIRECTIONS.has(obj.direction as TaskDirection)
      ? (obj.direction as TaskDirection)
      : "outgoing",
  };
}

/**
 * Extract tasks from a thread using AI. Returns an array of tasks,
 * each classified as incoming (asked of you) or outgoing (you promised).
 */
export async function extractTasks(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
): Promise<ExtractedTask[]> {
  const raw = await aiExtract(threadId, accountId, messages);
  const subject = messages[0]?.subject ?? "Email task";
  const fallbackTitle = `Follow up on: ${subject}`;

  try {
    // Support both array [...] and single object {...} responses
    const jsonMatch = raw.match(/\[[\s\S]*\]|\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("No JSON in AI response");

    const parsed: unknown = JSON.parse(foldNumericSums(jsonMatch[0]));

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) return [{ title: fallbackTitle, description: null, dueDate: null, priority: "medium", direction: "outgoing" }];
      return parsed.map((item) => parseOne(item, fallbackTitle));
    }

    // Legacy single-object response — wrap in array
    return [parseOne(parsed, fallbackTitle)];
  } catch {
    return [{ title: fallbackTitle, description: null, dueDate: null, priority: "medium", direction: "outgoing" }];
  }
}

/** @deprecated Use extractTasks() for multi-task extraction */
export async function extractTask(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
): Promise<ExtractedTask> {
  const tasks = await extractTasks(threadId, accountId, messages);
  return tasks[0]!;
}
