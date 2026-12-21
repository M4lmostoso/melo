import type { AutoTaskContext, TaskDirection } from "@/services/db/tasks";

export interface CommitmentItem {
  action: "new" | "reschedule" | "maybe_done";
  ref: number | null;
  direction: TaskDirection;
  title: string;
  evidence: string;
  due: number | null;
}

const ACTIONS = new Set(["new", "reschedule", "maybe_done"]);
const DIRECTIONS = new Set(["incoming", "outgoing"]);
/** A couple of words: shorter "evidence" ("ti", "ok") would be found in any mail. */
const MIN_EVIDENCE_CHARS = 8;

/** Lowercase, typographic quotes → ASCII, whitespace collapsed, trailing period dropped. */
function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/[“”«»]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.]+$/, "")
    .trim();
}

/** `YYYY-MM-DD` → that day as a due-date value (`dayTimestamp`, no time). Anything else → null (no deadline). */
export function resolveCommitmentDue(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) return null;
  return Math.floor(d.getTime() / 1000);
}

/**
 * The model's answer, kept only where the code can check it: the evidence must
 * literally occur in the new text (that is what stops invented commitments),
 * refs must name an OPEN task of the context. An unparseable answer is `[]`,
 * never a fallback task.
 */
export function parseCommitments(
  raw: string,
  newText: string,
  context: AutoTaskContext[],
  /** The message's day (`messageDayTimestamp`): an earlier due date is a model slip (wrong year), not a deadline. */
  messageDayStartS?: number,
): CommitmentItem[] {
  const match = raw.match(/\[[\s\S]*\]/);
  if (!match) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const haystack = normalize(newText);
  const byRef = new Map(context.map((c) => [c.ref, c]));
  const out: CommitmentItem[] = [];
  const seen = new Set<string>();

  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) continue;
    const o = entry as Record<string, unknown>;
    const action = o.action;
    const direction = o.direction;
    const title = typeof o.title === "string" ? o.title.trim() : "";
    const evidence = typeof o.evidence === "string" ? o.evidence.trim() : "";
    const ref = typeof o.ref === "number" && Number.isInteger(o.ref) ? o.ref : null;

    if (typeof action !== "string" || !ACTIONS.has(action)) continue;
    if (typeof direction !== "string" || !DIRECTIONS.has(direction)) continue;
    if (!title) continue;
    const ev = normalize(evidence);
    if (ev.length < MIN_EVIDENCE_CHARS || !haystack.includes(ev)) continue;

    if (ref !== null) {
      const target = byRef.get(ref);
      if (!target || target.state === "discarded") continue;
    }
    if (action !== "new" && ref === null) continue;
    // The same item answered twice would become two identical tasks.
    const key = `${action}|${ref ?? ""}|${ev}`;
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      action: action as CommitmentItem["action"],
      ref: action === "new" ? null : ref,
      direction: direction as TaskDirection,
      title,
      evidence,
      due: (() => {
        const due = resolveCommitmentDue(o.due);
        return due !== null && messageDayStartS !== undefined && due < messageDayStartS ? null : due;
      })(),
    });
  }
  return out;
}
