import { useEffect } from "react";
import { useUIStore, SPELLCHECK_EVENT } from "@/stores/uiStore";

/**
 * Keeps `spellcheckEnabled` in step across windows: the setting is toggled in
 * the main window, while open thread/composer windows have their own store.
 * The editors' SpellCheck extension follows the store at once.
 */
export function useSpellcheckSync(): void {
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<unknown>(SPELLCHECK_EVENT, (event) => {
          if (typeof event.payload === "boolean") {
            useUIStore.setState({ spellcheckEnabled: event.payload });
          }
        }),
      )
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // Non-Tauri context (tests / browser dev).
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
}
