import { useCallback, useEffect, useRef, useState } from "react";
import { Mail, Clock, Send, Copy, Star, UserPlus, Check, Phone, Pencil } from "lucide-react";
import { t } from "@/i18n";
import {
  saveManualProfileField, getContactByEmail, toContactProfile,
  type ContactProfile, type ContactStats,
} from "@/services/db/contacts";
import type { ContactPhone } from "@/services/contacts/signatureParse";
import { titleCaseName } from "@/utils/titleCaseName";
import { formatRelativeDate } from "@/utils/date";
import { AuthBadge } from "../AuthBadge";
import { PhonePopover } from "./PhonePopover";

export interface ContactHeaderProps {
  email: string;
  fallbackName: string | null;
  profile: ContactProfile | null;
  avatarUrl: string | null;
  authResults: string | null;
  isVip: boolean;
  hasContactRow: boolean;
  stats: ContactStats | null;
  onToggleVip(): void;
  onCompose(): void;
  onAddContact(): void;
  onProfileSaved(p: ContactProfile): void;
}

export function ContactHeader({
  email, fallbackName, profile, avatarUrl, authResults, isVip, hasContactRow,
  stats, onToggleVip, onCompose, onAddContact, onProfileSaved,
}: ContactHeaderProps) {
  const [copyFeedback, setCopyFeedback] = useState(false);
  const [addedFeedback, setAddedFeedback] = useState(false);
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [nameVal, setNameVal] = useState("");
  const [roleVal, setRoleVal] = useState("");
  const [companyVal, setCompanyVal] = useState("");
  const [phoneVal, setPhoneVal] = useState("");
  const [saving, setSaving] = useState(false);
  const phoneBtnRef = useRef<HTMLButtonElement>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const addedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
    if (addedTimer.current) clearTimeout(addedTimer.current);
  }, []);

  const phones = profile?.phones ?? [];
  const isManualName = profile?.manualFields.includes("display_name") ?? false;
  const displayName = isManualName && profile?.displayName
    ? profile.displayName
    : titleCaseName(profile?.displayName ?? fallbackName ?? email.split("@")[0] ?? email);
  const initial = (displayName[0] ?? "?").toUpperCase();
  const roleCompany = [profile?.jobTitle, profile?.company].filter(Boolean).join(" · ");

  const handleCopy = () => {
    navigator.clipboard.writeText(email);
    setCopyFeedback(true);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopyFeedback(false), 1500);
  };

  const handleAdd = () => {
    onAddContact();
    setAddedFeedback(true);
    if (addedTimer.current) clearTimeout(addedTimer.current);
    addedTimer.current = setTimeout(() => setAddedFeedback(false), 1500);
  };

  const refresh = useCallback(async () => {
    const row = await getContactByEmail(email);
    if (row) onProfileSaved(toContactProfile(row));
  }, [email, onProfileSaved]);

  const startEdit = () => {
    setNameVal(displayName);
    setRoleVal(profile?.jobTitle ?? "");
    setCompanyVal(profile?.company ?? "");
    setPhoneVal("");
    setPhoneOpen(false);
    setEditing(true);
  };

  const saveEdit = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const changes: Array<["display_name" | "job_title" | "company", string, string | null]> = [
        ["display_name", nameVal.trim(), displayName],
        ["job_title", roleVal.trim(), profile?.jobTitle ?? ""],
        ["company", companyVal.trim(), profile?.company ?? ""],
      ];
      for (const [field, next, prev] of changes) {
        if (next !== (prev ?? "")) await saveManualProfileField(email, field, next || null);
      }
      const newPhone = phoneVal.trim();
      const newDigits = newPhone.replace(/\D/g, "");
      if (newPhone && !phones.some((p) => p.value.replace(/\D/g, "") === newDigits)) {
        await saveManualProfileField(email, "phones", [
          ...phones,
          { value: newPhone, type: null, source: "manual" },
        ]);
      }
      await refresh();
      setEditing(false);
    } catch (err) {
      console.error("[contact-header] save failed", err);
    } finally {
      setSaving(false);
    }
  };

  const savePhones = async (list: ContactPhone[]) => {
    await saveManualProfileField(email, "phones", list);
    await refresh();
  };

  const editKeys = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") saveEdit();
    if (e.key === "Escape") setEditing(false);
  };
  const inputCls =
    "w-full text-xs text-center bg-bg-primary border border-border-primary rounded px-1.5 py-0.5 text-text-primary placeholder:text-text-tertiary focus:outline-none focus:ring-1 focus:ring-accent";

  return (
    <div>
      <div className="flex flex-col items-center text-center mb-4">
        {avatarUrl ? (
          <img src={avatarUrl} alt={displayName} className="w-16 h-16 rounded-full mb-2" />
        ) : (
          <div className="w-16 h-16 rounded-full bg-accent/20 text-accent flex items-center justify-center text-xl font-semibold mb-2">
            {initial}
          </div>
        )}

        {editing ? (
          <div className="w-full space-y-1 mb-0.5">
            <input autoFocus type="text" value={nameVal} onChange={(e) => setNameVal(e.target.value)}
              onKeyDown={editKeys} disabled={saving} placeholder={t("email.contactSidebar.name")} className={inputCls} />
            <input type="text" value={roleVal} onChange={(e) => setRoleVal(e.target.value)}
              onKeyDown={editKeys} disabled={saving} placeholder={t("email.contactSidebar.jobTitle")} className={inputCls} />
            <input type="text" value={companyVal} onChange={(e) => setCompanyVal(e.target.value)}
              onKeyDown={editKeys} disabled={saving} placeholder={t("email.contactSidebar.company")} className={inputCls} />
            <input type="text" value={phoneVal} onChange={(e) => setPhoneVal(e.target.value)}
              onKeyDown={editKeys} disabled={saving} placeholder={t("email.contactSidebar.addPhone")} className={inputCls} />
          </div>
        ) : (
          <>
            <div className="flex items-center gap-1 text-sm font-medium text-text-primary">
              <span>{displayName}</span>
              <AuthBadge authResults={authResults} fromAddress={email} />
              <button
                onClick={startEdit}
                title={t("email.contactSidebar.editProfile")}
                className="p-0.5 text-text-tertiary hover:text-text-primary transition-colors"
              >
                <Pencil size={11} />
              </button>
            </div>
            {roleCompany && (
              <div data-testid="contact-role-company" className="text-xs text-text-secondary mt-0.5">
                {roleCompany}
              </div>
            )}
          </>
        )}

        <div className="text-xs text-text-tertiary mt-0.5">{email}</div>
      </div>

      <div className="relative flex items-center justify-center gap-3 mb-4">
        <button
          onClick={onCompose}
          title={t("email.contactSidebar.sendEmail")}
          className="p-2 text-text-secondary hover:text-accent hover:bg-bg-hover rounded-lg transition-colors"
        >
          <Send size={16} />
        </button>
        <button
          onClick={handleCopy}
          title={copyFeedback ? t("email.contactSidebar.copied") : t("email.contactSidebar.copyEmail")}
          className="p-2 text-text-secondary hover:text-accent hover:bg-bg-hover rounded-lg transition-colors"
        >
          {copyFeedback ? <Check size={16} className="text-success" /> : <Copy size={16} />}
        </button>
        <button
          onClick={onToggleVip}
          title={isVip ? t("email.contactSidebar.removeVip") : t("email.contactSidebar.markAsVip")}
          className={`p-2 rounded-lg transition-colors ${
            isVip
              ? "text-warning hover:text-warning/80 hover:bg-bg-hover"
              : "text-text-secondary hover:text-warning hover:bg-bg-hover"
          }`}
        >
          <Star size={16} fill={isVip ? "currentColor" : "none"} />
        </button>
        <button
          ref={phoneBtnRef}
          onClick={() => setPhoneOpen((o) => !o)}
          disabled={phones.length === 0}
          title={phones.length === 0 ? t("email.contactSidebar.noPhones") : t("email.contactSidebar.phone")}
          className="p-2 text-text-secondary hover:text-accent hover:bg-bg-hover rounded-lg transition-colors disabled:opacity-40 disabled:hover:text-text-secondary disabled:hover:bg-transparent"
        >
          <Phone size={16} />
        </button>
        {phoneOpen && phones.length > 0 && (
          <PhonePopover
            phones={phones}
            anchorRef={phoneBtnRef}
            onClose={() => setPhoneOpen(false)}
            onSave={savePhones}
          />
        )}
      </div>

      {!hasContactRow && (
        <button
          onClick={handleAdd}
          className="w-full flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-accent border border-accent/30 rounded-md hover:bg-accent/10 transition-colors mb-4"
        >
          {addedFeedback ? (
            <>
              <Check size={12} className="text-success" />
              <span className="text-success">{t("email.contactSidebar.added")}</span>
            </>
          ) : (
            <>
              <UserPlus size={12} />
              <span>{t("email.contactSidebar.addToContacts")}</span>
            </>
          )}
        </button>
      )}

      {stats && (
        <div className="space-y-2 mb-4">
          <div className="flex items-center gap-2 text-xs text-text-secondary">
            <Mail size={12} className="text-text-tertiary shrink-0" />
            <span>{t("email.contactSidebar.emails", { count: stats.emailCount })}</span>
          </div>
          {stats.firstEmail && (
            <div className="flex items-center gap-2 text-xs text-text-secondary">
              <Clock size={12} className="text-text-tertiary shrink-0" />
              <span>{t("email.contactSidebar.firstEmail", { date: formatRelativeDate(stats.firstEmail) })}</span>
            </div>
          )}
          {stats.lastEmail && (
            <div className="flex items-center gap-2 text-xs text-text-secondary">
              <Clock size={12} className="text-text-tertiary shrink-0" />
              <span>{t("email.contactSidebar.lastEmail", { date: formatRelativeDate(stats.lastEmail) })}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
