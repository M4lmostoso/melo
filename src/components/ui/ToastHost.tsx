import { useEffect } from "react";
import { AlertCircle, AlertTriangle, Info, X } from "lucide-react";
import { useToastStore, type Toast } from "@/stores/toastStore";
import { useTransferStore } from "@/stores/transferStore";
import { TransferProgressHost } from "./TransferProgressHost";

const AUTO_DISMISS_MS = 8000;

const ICONS = {
  error: AlertCircle,
  warning: AlertTriangle,
  info: Info,
} as const;

const COLORS = {
  error: "border-danger/40 text-danger",
  warning: "border-warning/40 text-warning",
  info: "border-border-primary text-text-secondary",
} as const;

function ToastItem({ toast }: { toast: Toast }) {
  const dismissToast = useToastStore((s) => s.dismissToast);
  const Icon = ICONS[toast.kind];

  useEffect(() => {
    const timer = setTimeout(() => dismissToast(toast.id), toast.durationMs ?? AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [toast.id, toast.durationMs, dismissToast]);

  return (
    <div
      className={`glass-panel flex items-start gap-2 px-3 py-2.5 rounded-lg border shadow-lg max-w-sm ${COLORS[toast.kind]}`}
    >
      <Icon size={15} className="shrink-0 mt-0.5" />
      <span className="text-xs text-text-primary flex-1 break-words">{toast.message}</span>
      {toast.action && (
        <button
          onClick={() => {
            const run = toast.action?.run;
            dismissToast(toast.id);
            run?.();
          }}
          className="text-xs font-medium text-accent hover:underline shrink-0"
        >
          {toast.action.label}
        </button>
      )}
      <button
        onClick={() => dismissToast(toast.id)}
        className="text-text-tertiary hover:text-text-primary shrink-0"
      >
        <X size={13} />
      </button>
    </div>
  );
}

/**
 * Mounted once in App — renders the global toast stack (bottom-right), with the
 * cross-account transfer progress panel sharing the same column so the two can
 * never overlap.
 */
export function ToastHost() {
  const toasts = useToastStore((s) => s.toasts);
  const transfers = useTransferStore((s) => s.transfers);
  if (toasts.length === 0 && transfers.length === 0) return null;
  return (
    <div className="fixed bottom-4 right-4 z-[70] flex flex-col gap-2 items-end">
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} />
      ))}
      <TransferProgressHost />
    </div>
  );
}
