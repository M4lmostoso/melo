import { create } from "zustand";

export interface Toast {
  id: string;
  kind: "error" | "warning" | "info";
  message: string;
  createdAt: number;
  /** Auto-dismiss delay; ToastHost's default when absent. */
  durationMs?: number;
  /** One inline button, e.g. "Undo". */
  action?: { label: string; run: () => void };
}

export interface ToastOptions {
  durationMs?: number;
  action?: Toast["action"];
}

interface ToastState {
  toasts: Toast[];
  /** Show a toast; auto-dismissed by ToastHost after a few seconds. Returns its id. */
  showToast: (kind: Toast["kind"], message: string, options?: ToastOptions) => string;
  dismissToast: (id: string) => void;
}

/**
 * Minimal global toast channel for background failures that would otherwise be
 * invisible in-app (OS notifications can be blocked). Not a general-purpose
 * notification system — use sparingly for actionable errors.
 */
export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  showToast: (kind, message, options) => {
    const id = crypto.randomUUID();
    set((s) => {
      // Collapse duplicates: re-showing the same message refreshes it instead
      // of stacking copies (e.g. a retry loop failing every 30s).
      const existing = s.toasts.filter((t) => t.message !== message);
      return {
        toasts: [
          ...existing,
          {
            id,
            kind,
            message,
            createdAt: Date.now(),
            ...(options?.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
            ...(options?.action ? { action: options.action } : {}),
          },
        ].slice(-4),
      };
    });
    return id;
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));
