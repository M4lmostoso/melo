import { useShortcutHint } from "@/hooks/useShortcutHint";

export const KBD_CLASS =
  "px-1.5 py-0.5 text-[0.625rem] font-mono bg-bg-tertiary border border-border-primary rounded text-text-tertiary";

/**
 * The key for an action, in a small <kbd>. Renders nothing when the action has
 * no key, or pressing it now would do nothing (no thread, wrong view, window
 * without global shortcuts).
 */
export function ShortcutHint({ actionId, className = "" }: { actionId: string; className?: string }) {
  const hint = useShortcutHint(actionId);
  if (!hint) return null;
  return <kbd className={`${KBD_CLASS} ${className}`}>{hint}</kbd>;
}
