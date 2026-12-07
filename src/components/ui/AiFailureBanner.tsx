import { useUIStore } from "@/stores/uiStore";
import { AlertTriangle, X } from "lucide-react";
import { t } from "@/i18n";
import { navigateToSettings } from "@/router/navigate";
import { dismissAiFailure } from "@/services/ai/failureMonitor";

const PROVIDER_LABEL_KEYS: Record<string, string> = {
  claude: "settings.ai.providerClaude",
  openai: "settings.ai.providerOpenAI",
  gemini: "settings.ai.providerGemini",
  ollama: "settings.ai.providerOllama",
  copilot: "settings.ai.providerCopilot",
  kilo: "settings.ai.providerKilo",
  groq: "settings.ai.providerGroq",
  nvidia: "settings.ai.providerNvidia",
  openrouter: "settings.ai.providerOpenRouter",
};

/** Repeated AI failures while online (see ai/failureMonitor). Hidden while offline: OfflineBanner owns that slot. */
export function AiFailureBanner() {
  const failure = useUIStore((s) => s.aiFailure);
  const isOnline = useUIStore((s) => s.isOnline);

  if (!failure || !isOnline) return null;

  const labelKey = PROVIDER_LABEL_KEYS[failure.provider];
  const provider = labelKey ? t(labelKey) : failure.provider;
  const message =
    failure.kind === "auth"
      ? t("ui.aiFailureBanner.auth", { provider })
      : t("ui.aiFailureBanner.unreachable", { provider, count: failure.count });

  return (
    <div
      role="alert"
      title={failure.message}
      className="fixed top-8 left-0 right-0 z-50 flex items-center justify-center gap-2 bg-warning/90 text-white text-xs px-4 py-1.5 backdrop-blur-sm"
    >
      <AlertTriangle size={14} />
      <span>{message}</span>
      <button
        type="button"
        onClick={() => navigateToSettings("ai")}
        className="underline underline-offset-2 font-medium hover:opacity-80"
      >
        {t("ui.aiFailureBanner.openSettings")}
      </button>
      <button
        type="button"
        onClick={dismissAiFailure}
        aria-label={t("ui.aiFailureBanner.dismiss")}
        className="ml-1 p-0.5 rounded hover:bg-white/20"
      >
        <X size={12} />
      </button>
    </div>
  );
}
