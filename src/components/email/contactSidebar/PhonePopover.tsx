import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { t } from "@/i18n";
import type { ContactPhone } from "@/services/contacts/signatureParse";

interface PhonePopoverProps {
  phones: ContactPhone[];
  onClose: () => void;
  onSave: (phones: ContactPhone[]) => void | Promise<void>;
}

export function PhonePopover({ phones, onClose, onSave }: PhonePopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // Capture phase + stopPropagation: the global nav.escape handler (window,
    // bubble) must not also navigate back / close the composer.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown);
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [onClose]);

  const copy = (value: string) => {
    navigator.clipboard.writeText(value);
    setCopied(value);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(null), 1500);
  };

  const add = async () => {
    const value = draft.trim();
    if (!value) return;
    if (saving) return;
    setSaving(true);
    try {
      await onSave([...phones, { value, type: null, source: "manual" }]);
      setDraft("");
    } catch (err) {
      console.error("[contact-header] save failed", err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      ref={ref}
      className="absolute left-1/2 -translate-x-1/2 top-full mt-1 z-20 w-56 rounded-lg border border-border-primary bg-bg-primary shadow-lg p-1.5 text-left"
    >
      {phones.map((p) => (
        <button
          key={p.value}
          onClick={() => copy(p.value)}
          title={copied === p.value ? t("email.contactSidebar.phoneCopied") : undefined}
          className="w-full flex items-center justify-between gap-2 px-2 py-1.5 text-xs rounded hover:bg-bg-hover transition-colors"
        >
          <span className="text-text-primary truncate">{p.value}</span>
          {copied === p.value ? (
            <Check size={12} className="text-success shrink-0" />
          ) : p.type ? (
            <span className="text-text-tertiary text-[0.625rem] shrink-0">
              {t(`email.contactSidebar.phoneTypes.${p.type}`)}
            </span>
          ) : null}
        </button>
      ))}
      <input
        type="text"
        value={draft}
        disabled={saving}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") add(); }}
        placeholder={t("email.contactSidebar.addPhone")}
        className="w-full mt-1 text-xs bg-bg-secondary border border-border-primary rounded px-1.5 py-1 text-text-primary placeholder:text-text-tertiary focus:outline-none focus:ring-1 focus:ring-accent"
      />
    </div>
  );
}
