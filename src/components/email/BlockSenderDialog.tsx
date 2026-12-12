import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { blockSender } from "@/services/blockedSenders";
import { useToastStore } from "@/stores/toastStore";
import { t } from "@/i18n";

export interface BlockSenderTarget {
  accountId: string;
  address: string;
}

interface BlockSenderDialogProps {
  target: BlockSenderTarget | null;
  onClose: () => void;
}

/** Confirm, then block the sender and file their inbox threads under "Blocked". */
export function BlockSenderDialog({ target, onClose }: BlockSenderDialogProps) {
  const [busy, setBusy] = useState(false);

  const handleConfirm = async () => {
    if (!target) return;
    setBusy(true);
    const { showToast } = useToastStore.getState();
    try {
      const { address, filed } = await blockSender(target.accountId, target.address);
      showToast("info", t("blockedSenders.done", { address, count: filed }));
      window.dispatchEvent(new Event("melo-sync-done"));
    } catch (err) {
      console.error("[blockSender] failed:", err);
      showToast("error", t("blockedSenders.failed", { address: target.address }));
    } finally {
      setBusy(false);
      onClose();
    }
  };

  return (
    <ConfirmDialog
      isOpen={target !== null}
      onClose={onClose}
      onConfirm={handleConfirm}
      title={t("blockedSenders.confirmTitle", { address: target?.address ?? "" })}
      message={
        <div className="space-y-2">
          <p>{t("blockedSenders.confirmBody")}</p>
          <p className="text-xs text-text-tertiary">{t("blockedSenders.confirmSyncNote")}</p>
        </div>
      }
      confirmLabel={t("blockedSenders.confirm")}
      variant="primary"
      loading={busy}
    />
  );
}
