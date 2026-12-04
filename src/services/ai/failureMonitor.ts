/**
 * Turns a run of failed AI calls into a visible warning.
 *
 * Between 2026-11-30 and 2026-12-04 Kilo answered 401 to every call (~250 a
 * day): urgency, categories, smart labels and summaries all stopped, and the
 * only trace was in Melo.log — the user thought the features had been turned
 * off. Rate limits are excluded (the limiter pauses and resumes on its own) and
 * so are failures while offline (the offline banner already says so); anything
 * else, AI_FAILURE_THRESHOLD times in a row for the same provider, raises the banner.
 * The first success clears it.
 */
import { useUIStore } from "@/stores/uiStore";
import { isRateLimitError, toAiError } from "./errors";

export const AI_FAILURE_THRESHOLD = 5;

export type AiFailureKind = "auth" | "unreachable";

export interface AiFailureState {
  provider: string;
  kind: AiFailureKind;
  count: number;
  message: string;
}

const streaks = new Map<string, number>();

function isOnline(): boolean {
  if (!useUIStore.getState().isOnline) return false;
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

export function recordAiFailure(provider: string, err: unknown): void {
  if (isRateLimitError(err)) return;
  const aiErr = toAiError(err);
  if (aiErr.code === "RATE_LIMITED" || aiErr.code === "NOT_CONFIGURED") return;
  if (!isOnline()) return;

  const count = (streaks.get(provider) ?? 0) + 1;
  streaks.set(provider, count);
  if (count < AI_FAILURE_THRESHOLD) return;

  const raw = err instanceof Error ? err.message : String(err ?? "");
  useUIStore.getState().setAiFailure({
    provider,
    kind: aiErr.code === "AUTH_ERROR" ? "auth" : "unreachable",
    count,
    message: raw.slice(0, 300),
  });
}

export function recordAiSuccess(provider: string): void {
  streaks.delete(provider);
  const current = useUIStore.getState().aiFailure;
  if (current?.provider === provider) useUIStore.getState().setAiFailure(null);
}

/** User closed the banner: it comes back only after another full run of failures. */
export function dismissAiFailure(): void {
  const current = useUIStore.getState().aiFailure;
  if (current) streaks.delete(current.provider);
  useUIStore.getState().setAiFailure(null);
}

export function __resetAiFailureMonitorForTests(): void {
  streaks.clear();
}
