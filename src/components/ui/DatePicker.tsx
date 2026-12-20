import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
  type RefObject,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Calendar, X } from "lucide-react";
import { t, getLocale } from "@/i18n";

/**
 * Melo's own date picker. The native `<input type="date">` popup follows the
 * app bundle's language (always English in Melo) instead of the UI language,
 * and it drops below the field even at the bottom of the window, where it
 * leaves the app. This one speaks the UI language and opens on whichever side
 * of its anchor has room.
 *
 * Values are "YYYY-MM-DD" strings, exactly what `<input type="date">` produced,
 * so callers keep their existing parsing.
 */

const GAP = 6;
const MARGIN = 8;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function toDateValue(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** "YYYY-MM-DD" → local Date at midnight, or null. */
export function parseDateValue(value: string | null | undefined): Date | null {
  if (!value) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}

function capitalize(s: string): string {
  return s.charAt(0).toLocaleUpperCase() + s.slice(1);
}

/** Week starts on Sunday for US English, Monday everywhere Melo is translated to. */
function firstDayOfWeek(locale: string): number {
  return locale === "en-US" ? 0 : 1;
}

export function formatDateValue(value: string, opts?: Intl.DateTimeFormatOptions): string {
  const d = parseDateValue(value);
  if (!d) return value;
  return d.toLocaleDateString(getLocale(), opts ?? { day: "numeric", month: "short", year: "numeric" });
}

interface DatePickerPopoverProps {
  anchorRef: RefObject<HTMLElement | null>;
  open: boolean;
  value: string;
  onSelect: (value: string) => void;
  onClose: () => void;
  /** Show a "Clear" button that selects "". */
  clearable?: boolean;
}

export function DatePickerPopover({ anchorRef, open, value, onSelect, onClose, clearable = false }: DatePickerPopoverProps) {
  if (!open) return null;
  return (
    <DatePickerPanel
      anchorRef={anchorRef}
      value={value}
      onSelect={onSelect}
      onClose={onClose}
      clearable={clearable}
    />
  );
}

function DatePickerPanel({
  anchorRef,
  value,
  onSelect,
  onClose,
  clearable,
}: Omit<DatePickerPopoverProps, "open">) {
  const locale = getLocale();
  const selected = parseDateValue(value);
  const today = useMemo(() => {
    const n = new Date();
    return new Date(n.getFullYear(), n.getMonth(), n.getDate());
  }, []);
  const [focused, setFocused] = useState<Date>(selected ?? today);
  const panelRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  // Place the panel below the anchor, or above when there is no room below.
  const place = useCallback(() => {
    const panel = panelRef.current;
    const anchor = anchorRef.current;
    if (!panel || !anchor) return;
    const r = anchor.getBoundingClientRect();
    const h = panel.offsetHeight;
    const w = panel.offsetWidth;
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const below = vh - r.bottom - GAP - MARGIN;
    const above = r.top - GAP - MARGIN;
    let top = below >= h || below >= above ? r.bottom + GAP : r.top - GAP - h;
    top = Math.max(MARGIN, Math.min(top, vh - h - MARGIN));
    let left = r.left;
    left = Math.max(MARGIN, Math.min(left, vw - w - MARGIN));
    panel.style.top = `${top}px`;
    panel.style.left = `${left}px`;
    panel.style.visibility = "visible";
  }, [anchorRef]);

  useLayoutEffect(() => {
    place();
  });

  useEffect(() => {
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [place]);

  const close = useCallback(() => {
    onClose();
    anchorRef.current?.focus?.();
  }, [onClose, anchorRef]);

  // Outside click closes; Escape closes without reaching a parent Modal's own
  // Escape handler (which listens on document, in the bubble phase).
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        close();
      }
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [anchorRef, onClose, close]);

  // Keep keyboard focus on the focused day.
  useEffect(() => {
    const btn = gridRef.current?.querySelector<HTMLButtonElement>(`[data-date="${toDateValue(focused)}"]`);
    btn?.focus({ preventScroll: true });
  }, [focused]);

  const year = focused.getFullYear();
  const month = focused.getMonth();
  const first = firstDayOfWeek(locale);

  const days = useMemo(() => {
    const start = new Date(year, month, 1);
    const offset = (start.getDay() - first + 7) % 7;
    const gridStart = new Date(year, month, 1 - offset);
    return Array.from({ length: 42 }, (_, i) => new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i));
  }, [year, month, first]);

  const weekdays = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(locale, { weekday: "narrow" });
    // 2023-01-01 was a Sunday.
    return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2023, 0, 1 + ((i + first) % 7))));
  }, [locale, first]);

  const monthTitle = capitalize(
    new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(new Date(year, month, 1)),
  );
  const dayLabel = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" });

  const shiftMonth = (delta: number) => {
    const d = new Date(year, month + delta, 1);
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    setFocused(new Date(d.getFullYear(), d.getMonth(), Math.min(focused.getDate(), last)));
  };

  const shiftDays = (delta: number) => {
    setFocused(new Date(year, month, focused.getDate() + delta));
  };

  const handleGridKey = (e: ReactKeyboardEvent) => {
    const moves: Record<string, () => void> = {
      ArrowLeft: () => shiftDays(-1),
      ArrowRight: () => shiftDays(1),
      ArrowUp: () => shiftDays(-7),
      ArrowDown: () => shiftDays(7),
      PageUp: () => shiftMonth(-1),
      PageDown: () => shiftMonth(1),
    };
    const move = moves[e.key];
    if (move) {
      e.preventDefault();
      move();
    }
  };

  const pick = (v: string) => {
    onSelect(v);
    close();
  };

  const navBtn = "p-1 rounded text-text-tertiary hover:text-text-primary hover:bg-bg-hover transition-colors";

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={t("ui.datePicker.title")}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      style={{ position: "fixed", top: 0, left: 0, visibility: "hidden" }}
      className="z-[1000] w-64 p-3 bg-bg-primary border border-border-primary rounded-lg shadow-xl glass-modal select-none"
    >
      <div className="flex items-center justify-between mb-2">
        <button type="button" onClick={() => shiftMonth(-1)} className={navBtn} aria-label={t("ui.datePicker.previousMonth")}>
          <ChevronLeft size={14} />
        </button>
        <span className="text-sm font-medium text-text-primary">{monthTitle}</span>
        <button type="button" onClick={() => shiftMonth(1)} className={navBtn} aria-label={t("ui.datePicker.nextMonth")}>
          <ChevronRight size={14} />
        </button>
      </div>

      <div className="grid grid-cols-7 mb-1">
        {weekdays.map((w, i) => (
          <span key={i} className="text-center text-[0.625rem] font-medium uppercase text-text-tertiary py-1">
            {w}
          </span>
        ))}
      </div>

      <div ref={gridRef} role="grid" className="grid grid-cols-7 gap-0.5" onKeyDown={handleGridKey}>
        {days.map((d) => {
          const v = toDateValue(d);
          const inMonth = d.getMonth() === month;
          const isSelected = selected !== null && d.getTime() === selected.getTime();
          const isToday = d.getTime() === today.getTime();
          const isFocused = d.getTime() === focused.getTime();
          return (
            <button
              key={v}
              type="button"
              data-date={v}
              tabIndex={isFocused ? 0 : -1}
              aria-label={dayLabel.format(d)}
              aria-pressed={isSelected}
              onClick={() => pick(v)}
              className={`h-8 rounded-md text-xs tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
                isSelected
                  ? "bg-accent text-white font-semibold"
                  : isToday
                  ? "text-accent font-semibold ring-1 ring-inset ring-accent/40 hover:bg-accent/10"
                  : inMonth
                  ? "text-text-primary hover:bg-bg-hover"
                  : "text-text-tertiary/60 hover:bg-bg-hover"
              }`}
            >
              {d.getDate()}
            </button>
          );
        })}
      </div>

      <div className="flex items-center justify-between mt-2 pt-2 border-t border-border-secondary">
        <button
          type="button"
          onClick={() => pick(toDateValue(today))}
          className="text-xs text-accent hover:opacity-80 font-medium"
        >
          {t("ui.datePicker.today")}
        </button>
        {clearable && value && (
          <button
            type="button"
            onClick={() => pick("")}
            className="text-xs text-text-tertiary hover:text-text-primary"
          >
            {t("ui.datePicker.clear")}
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}

interface DateFieldProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  clearable?: boolean;
  className?: string;
}

/** Button styled like an input that opens the Melo date picker. */
export function DateField({ value, onChange, placeholder, ariaLabel, clearable = false, className = "" }: DateFieldProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <span className={`relative inline-flex items-center ${className}`}>
      <button
        ref={ref}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}
        className={`w-full inline-flex items-center gap-1.5 text-left bg-bg-tertiary border rounded text-text-primary outline-none transition-colors ${
          open ? "border-accent" : "border-border-primary hover:border-text-tertiary/40"
        } focus-visible:border-accent px-2 py-1 text-xs`}
      >
        <Calendar size={12} className="text-text-tertiary shrink-0" />
        <span className={`flex-1 truncate ${value ? "" : "text-text-tertiary"}`}>
          {value ? formatDateValue(value) : (placeholder ?? t("ui.datePicker.placeholder"))}
        </span>
      </button>
      {clearable && value && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onChange(""); }}
          className="absolute right-1.5 text-text-tertiary hover:text-text-primary transition-colors"
          title={t("ui.datePicker.clear")}
          aria-label={t("ui.datePicker.clear")}
        >
          <X size={11} />
        </button>
      )}
      <DatePickerPopover
        anchorRef={ref}
        open={open}
        value={value}
        onSelect={onChange}
        onClose={() => setOpen(false)}
        clearable={clearable}
      />
    </span>
  );
}

/** "930", "9:30", "9.30", "21" → "09:30" / "21:00"; null when not a time. */
export function parseTimeInput(raw: string): string | null {
  const s = raw.trim();
  let m = /^(\d{1,2})(?:[:.,h ](\d{1,2}))?$/.exec(s);
  if (!m) {
    const compact = /^(\d{3,4})$/.exec(s);
    if (!compact) return null;
    const digits = compact[1]!.padStart(4, "0");
    m = ["", digits.slice(0, 2), digits.slice(2)] as unknown as RegExpExecArray;
  }
  const h = Number(m[1]);
  const min = m[2] === undefined ? 0 : Number(m[2]);
  if (h > 23 || min > 59) return null;
  return `${pad(h)}:${pad(min)}`;
}

interface TimeFieldProps {
  /** "HH:MM", 24-hour. */
  value: string;
  onChange: (value: string) => void;
  ariaLabel?: string;
  className?: string;
}

/**
 * 24-hour time field. The native `<input type="time">` shows AM/PM in Melo
 * for the same reason the native calendar is English.
 */
export function TimeField({ value, onChange, ariaLabel, className = "" }: TimeFieldProps) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);

  const commit = () => {
    const parsed = parseTimeInput(draft);
    if (parsed) {
      setDraft(parsed);
      if (parsed !== value) onChange(parsed);
    } else {
      setDraft(value);
    }
  };

  const step = (delta: number) => {
    const base = parseTimeInput(draft) ?? value ?? "00:00";
    const [h, m] = base.split(":").map(Number) as [number, number];
    const total = (((h * 60 + m + delta) % 1440) + 1440) % 1440;
    const next = `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
    setDraft(next);
    onChange(next);
  };

  return (
    <input
      type="text"
      inputMode="numeric"
      value={draft}
      aria-label={ariaLabel ?? t("ui.datePicker.time")}
      placeholder="hh:mm"
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") { e.preventDefault(); commit(); }
        else if (e.key === "ArrowUp") { e.preventDefault(); step(15); }
        else if (e.key === "ArrowDown") { e.preventDefault(); step(-15); }
      }}
      className={`w-14 text-center tabular-nums bg-bg-tertiary border border-border-primary rounded text-text-primary outline-none focus:border-accent px-2 py-1 text-xs ${className}`}
    />
  );
}

interface DateTimeFieldProps {
  /** "YYYY-MM-DDTHH:mm", as `<input type="datetime-local">` produced. */
  value: string;
  onChange: (value: string) => void;
  label?: string;
  className?: string;
}

export function DateTimeField({ value, onChange, label, className = "" }: DateTimeFieldProps) {
  const [date = "", time = "09:00"] = value.split("T");
  const hm = time.slice(0, 5);
  return (
    <div className={className}>
      {label && <span className="text-sm text-text-secondary block mb-1.5">{label}</span>}
      <div className="flex items-center gap-1.5">
        <DateField
          value={date}
          onChange={(d) => d && onChange(`${d}T${hm}`)}
          ariaLabel={label}
          className="flex-1 min-w-0"
        />
        <TimeField value={hm} onChange={(tm) => onChange(`${date}T${tm}`)} />
      </div>
    </div>
  );
}
