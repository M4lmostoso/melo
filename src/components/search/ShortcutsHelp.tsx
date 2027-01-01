import { SHORTCUTS } from "@/constants/shortcuts";
import { useShortcutStore } from "@/stores/shortcutStore";
import { Modal } from "@/components/ui/Modal";
import { t } from "@/i18n";

const isMac = navigator.userAgent.includes("Macintosh");
const ACCOUNT_SHORTCUTS = [
  { key: "switchAccount", keys: "1…9" },
  { key: "allAccounts", keys: "0" },
];

interface ShortcutsHelpProps {
  isOpen: boolean;
  onClose: () => void;
}

export function ShortcutsHelp({ isOpen, onClose }: ShortcutsHelpProps) {
  const keyMap = useShortcutStore((s) => s.keyMap);

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={t("search.shortcuts.title")} width="w-full max-w-lg" zIndex="z-[60]" closeOnPanelClick>
      <div className="p-4 max-h-[60vh] overflow-y-auto space-y-4">
        {SHORTCUTS.map((section) => (
          <div key={section.category}>
            <h3 className="text-xs font-semibold uppercase tracking-wider text-text-tertiary mb-2">
              {t(`settings.shortcuts.categories.${section.category.toLowerCase()}`)}
            </h3>
            <div className="space-y-1">
              {section.items.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between py-1"
                >
                  <span className="text-sm text-text-secondary">
                    {t(`settings.shortcuts.items.${item.id}`)}
                  </span>
                  <kbd className="text-xs text-text-tertiary bg-bg-tertiary px-2 py-0.5 rounded font-mono">
                    {keyMap[item.id] ?? item.keys}
                  </kbd>
                </div>
              ))}
              {/* Fixed (not rebindable) combo, handled in useKeyboardShortcuts */}
              {section.category === "Navigation" &&
                ACCOUNT_SHORTCUTS.map(({ key, keys }) => (
                  <div key={key} className="flex items-center justify-between py-1">
                    <span className="text-sm text-text-secondary">
                      {t(`settings.shortcuts.items.nav.${key}`)}
                    </span>
                    <kbd className="text-xs text-text-tertiary bg-bg-tertiary px-2 py-0.5 rounded font-mono">
                      {`${isMac ? "⌘" : "Ctrl+"}${keys}`}
                    </kbd>
                  </div>
                ))}
            </div>
          </div>
        ))}
      </div>
    </Modal>
  );
}
