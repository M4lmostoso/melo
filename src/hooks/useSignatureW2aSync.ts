import { useEffect } from "react";
import { useUIStore, SIGNATURE_W2A_EVENT } from "@/stores/uiStore";

/**
 * Keeps `signatureWhiteTransparent` in step across windows: the setting is toggled
 * in the main window, while open thread/composer/preview windows have their own store.
 */
export function useSignatureW2aSync(): void {
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<unknown>(SIGNATURE_W2A_EVENT, (event) => {
          if (typeof event.payload === "boolean") {
            useUIStore.setState({ signatureWhiteTransparent: event.payload });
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
