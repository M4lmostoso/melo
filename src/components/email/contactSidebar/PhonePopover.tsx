import { useEffect, useRef, useState } from "react";
import { Check, X } from "lucide-react";
import { t } from "@/i18n";
import type { ContactPhone } from "@/services/contacts/signatureParse";

interface PhonePopoverProps {
  phones: ContactPhone[];
  /** The toggle button: a press on it is not an outside click (it closes via its own toggle). */
  anchorRef?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onSave: (phones: ContactPhone[]) => void | Promise<void>;
}

const digitsOf = (v: string) => v.replace(/\D/g, "");

export function PhonePopover({ phones, anchorRef, onClose, onSave }: PhonePopoverProps) {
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
      const target = e.target as Node;
      if (anchorRef?.current?.contains(target)) return;
      if (ref.current && !ref.current.contains(target)) onClose();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown);
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [onClose, anchorRef]);

  const copy = (value: string) => {
    navigator.clipboard.writeText(value);
    setCopied(value);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(null), 1500);
  };

  const save = async (list: ContactPhone[]) => {
    if (saving) return false;
    setSaving(true);
    try {
      await onSave(list);
      return true;
    } catch (err) {
      console.error("[contact-header] save failed", err);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const add = async () => {
    const value = draft.trim();
    if (!value) return;
    const digits = digitsOf(value);
    // Same digits already listed: nothing to add.
    if (phones.some((p) => digitsOf(p.value) === digits)) {
      setDraft("");
      return;
    }
    if (await save([...phones, { value, type: null, source: "manual" }])) setDraft("");
  };

  const remove = (index: number) => {
    void save(phones.filter((_, i) => i !== index));
  };

  return (
    <div
      ref={ref}
      className="absolute left-1/2 -translate-x-1/2 top-full mt-1 z-20 w-56 rounded-lg border border-border-primary bg-bg-primary shadow-lg p-1.5 text-left"
    >
      {phones.map((p, i) => (
        <div key={`${i}:${p.value}`} className="flex items-center gap-0.5">
          <button
            onClick={() => copy(p.value)}
            title={copied === p.value ? t("email.contactSidebar.phoneCopied") : undefined}
            className="flex-1 min-w-0 flex items-center justify-between gap-2 px-2 py-1.5 text-xs rounded hover:bg-bg-hover transition-colors"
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
          <button
            onClick={() => remove(i)}
            disabled={saving}
            title={t("email.contactSidebar.removePhone")}
            className="shrink-0 p-1 text-text-tertiary hover:text-danger rounded hover:bg-bg-hover transition-colors"
          >
            <X size={12} />
          </button>
        </div>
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
