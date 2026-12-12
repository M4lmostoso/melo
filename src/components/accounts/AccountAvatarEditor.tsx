import { useRef, useState } from "react";
import { ImagePlus, Trash2 } from "lucide-react";
import { updateAccountMeta } from "@/services/db/accounts";
import { useAccountStore } from "@/stores/accountStore";
import { useContactsStore } from "@/stores/contactsStore";
import { useToastStore } from "@/stores/toastStore";
import { getGravatarUrl } from "@/services/contacts/gravatar";
import { imageFileToAvatarDataUrl } from "@/utils/avatarImage";
import { t } from "@/i18n";

/**
 * Picture of an account, shown in the account switcher and next to the user's
 * own messages. Saved at once (not with the form): Gmail fills it from the
 * Google profile when the account is added, IMAP accounts had no way to set one.
 */
export function AccountAvatarEditor({
  accountId,
  email,
  displayName,
}: {
  accountId: string;
  email: string;
  displayName: string | null;
}) {
  const avatarUrl = useAccountStore((s) => s.accounts.find((a) => a.id === accountId)?.avatarUrl ?? null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [imgError, setImgError] = useState(false);
  const toast = useToastStore((s) => s.showToast);

  const save = async (url: string | null) => {
    await updateAccountMeta(accountId, { avatarUrl: url });
    useAccountStore.setState((s) => ({
      accounts: s.accounts.map((a) => (a.id === accountId ? { ...a, avatarUrl: url } : a)),
    }));
    setImgError(false);
    await useContactsStore.getState().loadAvatars().catch(() => {});
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      await save(await imageFileToAvatarDataUrl(file));
    } catch (err) {
      console.error("Account image:", err);
      toast("error", t("accounts.avatar.invalid"));
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const handleGravatar = async () => {
    setBusy(true);
    try {
      const url = getGravatarUrl(email);
      const res = await fetch(url, { method: "HEAD" });
      if (!res.ok) {
        toast("info", t("accounts.avatar.noGravatar"));
        return;
      }
      await save(url);
    } catch {
      toast("error", t("accounts.avatar.gravatarFailed"));
    } finally {
      setBusy(false);
    }
  };

  const initial = (displayName?.[0] ?? email[0] ?? "?").toUpperCase();

  return (
    <div>
      <label className="block text-xs font-medium text-text-secondary mb-1">{t("accounts.avatar.label")}</label>
      <div className="flex items-center gap-3">
        <div className="w-12 h-12 rounded-full bg-accent/15 text-accent flex items-center justify-center shrink-0 text-lg font-semibold overflow-hidden">
          {avatarUrl && !imgError ? (
            <img
              key={avatarUrl}
              src={avatarUrl}
              alt=""
              className="w-full h-full object-cover"
              onError={() => setImgError(true)}
            />
          ) : (
            initial
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={inputRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            className="hidden"
            onChange={(e) => void handleFile(e.target.files?.[0])}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => inputRef.current?.click()}
            className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-md border border-border-primary text-text-primary hover:bg-bg-hover disabled:opacity-50"
          >
            <ImagePlus size={13} />
            {t("accounts.avatar.choose")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleGravatar()}
            className="text-xs px-2.5 py-1.5 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-hover disabled:opacity-50"
          >
            {t("accounts.avatar.useGravatar")}
          </button>
          {avatarUrl && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void save(null)}
              className="inline-flex items-center gap-1 text-xs px-2 py-1.5 rounded-md text-text-tertiary hover:text-text-primary hover:bg-bg-hover disabled:opacity-50"
            >
              <Trash2 size={12} />
              {t("accounts.avatar.remove")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
