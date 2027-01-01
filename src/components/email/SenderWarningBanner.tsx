import { useEffect, useState } from "react";
import { UserX } from "lucide-react";
import { t } from "@/i18n";
import { getSenderWarnings } from "@/services/phishing/senderCheck";
import { addToPhishingAllowlist } from "@/services/db/phishingAllowlist";
import type { SenderWarning } from "@/utils/senderWarnings";

interface SenderWarningBannerProps {
  accountId: string;
  fromName: string | null;
  fromAddress: string | null;
}

function describe(w: SenderWarning, address: string): string {
  switch (w.kind) {
    case "lookalike-domain":
      return t("email.senderWarning.lookalikeDomain", { domain: w.domain, like: w.like });
    case "address-in-name":
      return t("email.senderWarning.addressInName", { shown: w.shown, address });
    case "own-name":
      return t("email.senderWarning.ownName", { address });
    case "known-name":
      return t("email.senderWarning.knownName", { name: w.name, usual: w.usual, address });
  }
}

/** Says why the sender may not be who they seem; nothing for anybody the user already writes to. */
export function SenderWarningBanner({ accountId, fromName, fromAddress }: SenderWarningBannerProps) {
  const [warnings, setWarnings] = useState<SenderWarning[]>([]);

  useEffect(() => {
    let cancelled = false;
    setWarnings([]);
    getSenderWarnings(accountId, fromName, fromAddress)
      .then((w) => { if (!cancelled) setWarnings(w); })
      .catch((err) => console.error("Sender check failed:", err));
    return () => { cancelled = true; };
  }, [accountId, fromName, fromAddress]);

  if (warnings.length === 0 || !fromAddress) return null;

  // Only an imitated domain has no innocent explanation worth assuming.
  const severe = warnings.some((w) => w.kind === "lookalike-domain");
  const box = severe ? "bg-danger/10 border-danger/20" : "bg-warning/10 border-warning/30";
  const tone = severe ? "text-danger" : "text-warning";

  const handleTrust = () => {
    setWarnings([]);
    addToPhishingAllowlist(accountId, fromAddress).catch((err) => console.error("Failed to trust sender:", err));
  };

  return (
    <div role="alert" className={`border rounded-lg p-3 mb-3 flex items-start gap-2 ${box}`}>
      <UserX size={16} className={`shrink-0 mt-0.5 ${tone}`} />
      <div className="flex-1 min-w-0">
        <p className={`text-sm font-medium ${tone}`}>{t("email.senderWarning.title")}</p>
        {warnings.map((w) => (
          <p key={w.kind} className="text-xs text-text-secondary mt-0.5 break-words">{describe(w, fromAddress)}</p>
        ))}
      </div>
      <button
        onClick={handleTrust}
        className="shrink-0 text-xs px-2.5 py-1 rounded-md border border-border-primary text-text-secondary hover:bg-bg-hover transition-colors"
      >
        {t("email.phishing.trustSender")}
      </button>
    </div>
  );
}
