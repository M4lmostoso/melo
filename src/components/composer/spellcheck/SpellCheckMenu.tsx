import { t } from "@/i18n";
import type { ContextMenuItem } from "@/components/ui/ContextMenu";

/**
 * Items of the spell-check right-click menu: up to five suggestions (in the
 * checker's order), then Ignore and Add to dictionary. With no suggestion a
 * disabled "No suggestions" row keeps the menu from looking broken.
 */
export function buildSpellMenuItems(args: {
  suggestions: string[];
  onReplace: (s: string) => void;
  onIgnore: () => void;
  onLearn: () => void;
}): ContextMenuItem[] {
  const items: ContextMenuItem[] =
    args.suggestions.length > 0
      ? args.suggestions.slice(0, 5).map((s, i) => ({
          id: `s${i}`,
          label: s,
          action: () => args.onReplace(s),
        }))
      : [{ id: "none", label: t("composer.spellcheck.noSuggestions"), disabled: true }];

  items.push(
    { id: "sep", label: "", separator: true },
    { id: "ignore", label: t("composer.spellcheck.ignore"), action: args.onIgnore },
    { id: "learn", label: t("composer.spellcheck.addToDictionary"), action: args.onLearn },
  );
  return items;
}
