import { useEffect } from "react";
import { useUIStore } from "@/stores/uiStore";

/**
 * Mirrors the UI style onto <html> as `ui-cards`, which drives the Tailwind
 * `cards:` variant and the token overrides in globals.css. Every window
 * (main, thread, composer, preview) calls this once.
 */
export function useUiStyleClass(): void {
  const uiStyle = useUIStore((s) => s.uiStyle);
  useEffect(() => {
    document.documentElement.classList.toggle("ui-cards", uiStyle === "cards");
  }, [uiStyle]);
}
