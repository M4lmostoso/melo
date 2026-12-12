import { useCallback, useEffect, useState } from "react";
import { UserX } from "lucide-react";
import { t } from "@/i18n";
import { useAccountStore } from "@/stores/accountStore";
import { useToastStore } from "@/stores/toastStore";
import { listBlockedSenders, type BlockedSender } from "@/services/db/blockedSenders";
import { unblockSender } from "@/services/blockedSenders";
import { formatRelativeDate } from "@/utils/date";

/** Settings → People: the blocked addresses, per account, with Unblock. */
export function BlockedSendersManager() {
  const accounts = useAccountStore((s) => s.accounts);
  const [rows, setRows] = useState<BlockedSender[] | null>(null);

  const load = useCallback(() => {
    listBlockedSenders()
      .then(setRows)
      .catch((err) => {
        console.error("[BlockedSendersManager] load failed:", err);
        setRows([]);
      });
  }, []);

  useEffect(load, [load]);

  const handleUnblock = async (row: BlockedSender) => {
    await unblockSender(row.account_id, row.address);
    useToastStore.getState().showToast("info", t("blockedSenders.unblocked", { address: row.address }));
    load();
  };

  if (rows === null) return null;
  if (rows.length === 0) {
    return <p className="text-xs text-text-tertiary">{t("settings.people.blockedEmpty")}</p>;
  }

  const accountEmail = (id: string) => accounts.find((a) => a.id === id)?.email ?? id;
  const showAccount = new Set(rows.map((r) => r.account_id)).size > 1 || accounts.length > 1;

  return (
    <ul className="divide-y divide-border-secondary rounded-md border border-border-primary">
      {rows.map((row) => (
        <li key={`${row.account_id}:${row.address}`} className="flex items-center gap-3 px-3 py-2">
          <UserX size={14} className="shrink-0 text-text-tertiary" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm text-text-primary">{row.address}</div>
            <div className="truncate text-xs text-text-tertiary">
              {showAccount && `${accountEmail(row.account_id)} · `}
              {formatRelativeDate(row.created_at)}
            </div>
          </div>
          <button
            onClick={() => handleUnblock(row)}
            className="shrink-0 text-xs text-accent hover:text-accent-hover transition-colors"
          >
            {t("settings.people.unblock")}
          </button>
        </li>
      ))}
    </ul>
  );
}
