import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ShieldCheck, ShieldAlert, ShieldX, ShieldQuestion } from "lucide-react";
import { t } from "@/i18n";
import { formatFullDate } from "@/utils/date";
import {
  getCachedPecVerdict,
  isPecVerifiable,
  shouldAutoVerify,
  verifyPecMessage,
  type PecVerdict,
} from "@/services/pec/pecVerification";
import type { DbMessage } from "@/services/db/messages";
import type { Account } from "@/stores/accountStore";

interface PecSignatureBadgeProps {
  message: DbMessage;
  account: Account | undefined;
  /**
   * False while the message is collapsed: only a cached verdict is shown then,
   * so opening a thread does not download every envelope in it.
   */
  opened?: boolean;
}

type Check =
  | { key: string; phase: "idle" }
  | { key: string; phase: "checking" }
  | { key: string; phase: "done"; verdict: PecVerdict };

/** A code this build has no phrase for (newer backend) is shown as it is. */
function codePhrase(group: "reason" | "problem", code: string): string {
  const key = `email.pecSignature.${group}.${code}`;
  const phrase = t(key);
  return phrase === key.split(".").pop() ? code : phrase;
}

function describe(verdict: PecVerdict) {
  switch (verdict.status) {
    case "valid":
      return { Icon: ShieldCheck, color: "text-success", label: t("email.pecSignature.valid") };
    case "invalid_signature":
      return { Icon: ShieldX, color: "text-danger", label: t("email.pecSignature.invalid") };
    case "untrusted_certificate":
      return { Icon: ShieldAlert, color: "text-warning", label: t("email.pecSignature.untrusted") };
    default:
      return {
        Icon: ShieldQuestion,
        color: "text-text-tertiary",
        label: t("email.pecSignature.unverifiable"),
      };
  }
}

/** The message header is a <button>: nothing done here may toggle it. */
function stop(e: React.SyntheticEvent) {
  e.stopPropagation();
}

/**
 * Verdict on the PEC provider's signature of a certified envelope or receipt,
 * with a popover explaining what that signature does and does not certify.
 */
export function PecSignatureBadge({ message, account, opened = true }: PecSignatureBadgeProps) {
  const eligible =
    !!account &&
    isPecVerifiable(message, {
      provider: account.provider ?? "",
      pec_enabled: account.pecEnabled ? 1 : 0,
    });
  const key = `${message.account_id}\n${message.id}\n${message.message_id_header}\n${message.raw_size}`;
  const keyRef = useRef(key);
  keyRef.current = key;

  const [stored, setStored] = useState<Check | null>(null);
  // A verdict is only ever shown for the message it was computed for.
  const check = stored?.key === key ? stored : null;

  const triggerRef = useRef<HTMLSpanElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<React.CSSProperties | null>(null);

  const ref = { id: message.id, message_id_header: message.message_id_header, raw_size: message.raw_size };

  const verify = async () => {
    setStored({ key, phase: "checking" });
    const verdict = await verifyPecMessage(ref, message.account_id);
    if (keyRef.current === key) setStored({ key, phase: "done", verdict });
  };

  useEffect(() => {
    if (!eligible || check?.phase === "done" || check?.phase === "checking") return;
    let cancelled = false;
    void (async () => {
      const cached = await getCachedPecVerdict(ref).catch(() => null);
      if (cancelled) return;
      if (cached) setStored({ key, phase: "done", verdict: cached });
      else if (opened && shouldAutoVerify(message.raw_size)) await verify();
      else setStored({ key, phase: "idle" });
    })();
    return () => {
      cancelled = true;
    };
    // `check` is read, not watched: it changes because of this effect.
  }, [key, eligible, opened]); // eslint-disable-line react-hooks/exhaustive-deps

  const close = useCallback(() => setPosition(null), []);
  const open = position !== null;

  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      const target = e.target as Node;
      if (!popoverRef.current?.contains(target) && !triggerRef.current?.contains(target)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Escape closes the popover only, not the thread behind it.
      e.stopPropagation();
      close();
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("scroll", outside, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("scroll", outside, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, close]);

  if (!eligible || !check) return null;

  const toggle = () => {
    const el = triggerRef.current;
    if (open || !el) return close();
    const r = el.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.left, window.innerWidth - 296));
    const below = window.innerHeight - r.bottom - 12;
    // Flip above the icon when there is little room underneath.
    setPosition(
      below < 240 && r.top > below
        ? { left, bottom: window.innerHeight - r.top + 4, maxHeight: r.top - 12 }
        : { left, top: r.bottom + 4, maxHeight: below },
    );
  };

  // Never checked: only an opened message offers to do it.
  if (check.phase === "idle" && !opened) return null;

  const verdict = check.phase === "done" ? check.verdict : null;
  const shown = verdict ? describe(verdict) : null;
  const activate = verdict ? toggle : () => check.phase === "idle" && void verify();

  return (
    <>
      <span
        ref={triggerRef}
        role="button"
        tabIndex={0}
        aria-label={shown?.label}
        aria-expanded={verdict ? open : undefined}
        title={shown?.label}
        onClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          activate();
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.stopPropagation();
          e.preventDefault();
          activate();
        }}
        className={`inline-flex items-center gap-1 shrink-0 cursor-pointer rounded-sm focus-visible:ring-2 focus-visible:ring-accent focus:outline-none ${
          shown?.color ?? "text-text-tertiary"
        }`}
      >
        {shown ? (
          <shown.Icon size={14} className="shrink-0" />
        ) : (
          <>
            <ShieldQuestion size={14} className="shrink-0" />
            <span className="text-xs font-normal">
              {check.phase === "checking"
                ? t("email.pecSignature.checking")
                : t("email.pecSignature.verifyAction")}
            </span>
          </>
        )}
      </span>
      {position &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            style={{ position: "fixed", zIndex: 100, ...position }}
            // React events bubble through portals up to the message header.
            onClick={stop}
            onKeyDown={stop}
            onContextMenu={stop}
            className="w-72 overflow-y-auto px-3 py-2.5 space-y-1.5 text-left text-xs font-normal whitespace-normal bg-bg-secondary border border-border-primary rounded-lg shadow-lg"
          >
            {shown && verdict ? (
              <div className={`flex items-center gap-1.5 text-sm font-medium ${shown.color}`}>
                <shown.Icon size={14} className="shrink-0" />
                <span>{shown.label}</span>
              </div>
            ) : (
              <div className="text-sm text-text-tertiary">{t("email.pecSignature.checking")}</div>
            )}
            {verdict && <VerdictDetail verdict={verdict} onRetry={() => void verify()} />}
            <p className="text-text-tertiary">
              {verdict?.status === "valid"
                ? t("email.pecSignature.whatItCertifies", { provider: verdict.provider })
                : t("email.pecSignature.whatItCertifiesNoProvider")}
            </p>
          </div>,
          document.body,
        )}
    </>
  );
}

function VerdictDetail({ verdict, onRetry }: { verdict: PecVerdict; onRetry: () => void }) {
  switch (verdict.status) {
    case "valid":
      return verdict.signed_at === null ? null : (
        <p className="text-text-secondary">
          {t("email.pecSignature.signedAt", { date: formatFullDate(verdict.signed_at) })}
        </p>
      );
    case "invalid_signature":
      return <p className="text-text-secondary">{t("email.pecSignature.invalidDetail")}</p>;
    case "untrusted_certificate":
      return (
        <div className="space-y-1 text-text-secondary">
          <p>{t("email.pecSignature.untrustedDetail")}</p>
          <ul className="list-disc pl-4">
            {verdict.problems.map((problem) => (
              <li key={problem}>{codePhrase("problem", problem)}</li>
            ))}
          </ul>
        </div>
      );
    default:
      return (
        <div className="space-y-1.5 text-text-secondary">
          <p>
            {t("email.pecSignature.unverifiableDetail", {
              reason: codePhrase("reason", verdict.reason),
            })}
          </p>
          <button
            type="button"
            onClick={onRetry}
            className="px-2 py-1 rounded-md border border-border-secondary text-text-primary hover:bg-bg-hover transition-colors"
          >
            {t("email.pecSignature.retry")}
          </button>
        </div>
      );
  }
}
