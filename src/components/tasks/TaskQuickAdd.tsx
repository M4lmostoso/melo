import { useState, useCallback, useRef } from "react";
import { Plus, Flag, ArrowDownLeft, ArrowUpRight, Calendar, X } from "lucide-react";
import { t } from "@/i18n";
import { DatePickerPopover, formatDateValue } from "@/components/ui/DatePicker";
import type { TaskDirection, TaskPriority } from "@/services/db/tasks";

const PRIORITY_FLAG_COLORS: Record<TaskPriority, string> = {
  none: "text-text-tertiary",
  low: "text-blue-400",
  medium: "text-amber-400",
  high: "text-orange-500",
  urgent: "text-danger",
};

const PRIORITY_LABEL_KEYS: Record<TaskPriority, string> = {
  none: "tasks.priorityNone",
  low: "tasks.priorityLow",
  medium: "tasks.priorityMedium",
  high: "tasks.priorityHigh",
  urgent: "tasks.priorityUrgent",
};

export interface TaskQuickAddDetails {
  direction: TaskDirection;
  /** Unix seconds, same encoding as TaskItem's date editor (UTC midnight of the picked day). */
  dueDate: number | null;
}

interface TaskQuickAddProps {
  onAdd: (title: string, priority: TaskPriority, details?: TaskQuickAddDetails) => void;
  placeholder?: string;
  /** Show the direction / priority / due-date row under the input (thread task sidebar). */
  showDetails?: boolean;
}

export function TaskQuickAdd({ onAdd, placeholder, showDetails = false }: TaskQuickAddProps) {
  const resolvedPlaceholder = placeholder ?? t("tasks.quickAddPlaceholder");
  const [value, setValue] = useState("");
  const [priority, setPriority] = useState<TaskPriority>("none");
  const [direction, setDirection] = useState<TaskDirection>("outgoing");
  const [dueDate, setDueDate] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const dateRef = useRef<HTMLButtonElement>(null);
  const [datePickerOpen, setDatePickerOpen] = useState(false);

  const handleSubmit = useCallback(() => {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (showDetails) {
      const ts = dueDate ? Math.floor(new Date(dueDate).getTime() / 1000) : null;
      onAdd(trimmed, priority, { direction, dueDate: Number.isFinite(ts) ? ts : null });
    } else {
      onAdd(trimmed, priority);
    }
    setValue("");
    setPriority("none");
    setDirection("outgoing");
    setDueDate("");
    setDatePickerOpen(false);
    inputRef.current?.focus();
  }, [value, priority, direction, dueDate, showDetails, onAdd]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleSubmit();
    }
  };

  const prioritySelect = (className: string) => (
    <select
      value={priority}
      onChange={(e) => setPriority(e.target.value as TaskPriority)}
      aria-label={t("tasks.item.priorityLabel")}
      className={className}
    >
      <option value="none">{t("tasks.priorityNone")}</option>
      <option value="low">{t("tasks.priorityLow")}</option>
      <option value="medium">{t("tasks.priorityMedium")}</option>
      <option value="high">{t("tasks.priorityHigh")}</option>
      <option value="urgent">{t("tasks.priorityUrgent")}</option>
    </select>
  );

  if (!showDetails) {
    return (
      <div className="flex items-center gap-2 px-3 py-2">
        <Plus size={14} className="text-text-tertiary shrink-0" />
        <input
          ref={inputRef}
          type="text"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={resolvedPlaceholder}
          className="flex-1 bg-transparent text-sm text-text-primary placeholder:text-text-tertiary outline-none"
        />
        <div className="relative shrink-0 flex items-center">
          <Flag size={13} className={PRIORITY_FLAG_COLORS[priority]} />
          {prioritySelect("absolute inset-0 opacity-0 cursor-pointer w-full")}
        </div>
      </div>
    );
  }

  const expanded = value.length > 0;
  const priorityKey = PRIORITY_LABEL_KEYS[priority];
  const dueLabel = dueDate ? formatDateValue(dueDate, { day: "numeric", month: "short" }) : t("tasks.item.dueDateLabel");
  const chip =
    "relative inline-flex items-center gap-1 h-6 px-2 rounded-full text-[0.6875rem] border transition-colors";
  const chipIdle = "border-border-primary text-text-tertiary hover:text-text-primary hover:bg-bg-hover";

  return (
    <div className="px-3 py-2">
      {/* Options: collapsed until the user starts typing, so the idle footer stays a single clean line. */}
      <div
        className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out ${
          expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
        }`}
        inert={!expanded}
      >
        <div className="overflow-hidden">
          <div className="flex items-center gap-1.5 flex-wrap pb-2">
            <div
              role="radiogroup"
              aria-label={t("tasks.item.directionLabel")}
              className="inline-flex items-center h-6 p-0.5 rounded-full bg-bg-tertiary text-[0.6875rem]"
            >
              <button
                type="button"
                role="radio"
                aria-checked={direction === "incoming"}
                onClick={() => setDirection("incoming")}
                title={t("tasks.item.incomingHint")}
                className={`inline-flex items-center gap-0.5 h-5 px-2 rounded-full transition-colors ${
                  direction === "incoming"
                    ? "bg-blue-500/20 text-blue-400"
                    : "text-text-tertiary hover:text-text-primary"
                }`}
              >
                <ArrowDownLeft size={10} />
                {t("tasks.sidebar.incoming")}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={direction === "outgoing"}
                onClick={() => setDirection("outgoing")}
                title={t("tasks.item.outgoingHint")}
                className={`inline-flex items-center gap-0.5 h-5 px-2 rounded-full transition-colors ${
                  direction === "outgoing"
                    ? "bg-emerald-500/20 text-emerald-400"
                    : "text-text-tertiary hover:text-text-primary"
                }`}
              >
                <ArrowUpRight size={10} />
                {t("tasks.page.outbox")}
              </button>
            </div>

            {/* Priority: a chip with the native select laid invisibly on top of it. */}
            <span
              className={`${chip} ${
                priority === "none" ? chipIdle : `border-transparent bg-bg-tertiary ${PRIORITY_FLAG_COLORS[priority]}`
              }`}
            >
              <Flag size={10} className={PRIORITY_FLAG_COLORS[priority]} />
              {priority === "none" ? t("tasks.item.priorityLabel") : t(priorityKey)}
              {prioritySelect("absolute inset-0 opacity-0 cursor-pointer w-full")}
            </span>

            {/* Due date: chip opens the native picker; the input itself stays invisible. */}
            <span
              className={`${chip} ${
                dueDate ? "border-transparent bg-accent/15 text-accent" : chipIdle
              }`}
            >
              <button
                ref={dateRef}
                type="button"
                aria-haspopup="dialog"
                aria-expanded={datePickerOpen}
                onClick={() => setDatePickerOpen((o) => !o)}
                className="inline-flex items-center gap-1"
              >
                <Calendar size={10} />
                {dueLabel}
              </button>
              {dueDate && (
                <button
                  type="button"
                  onClick={() => setDueDate("")}
                  className="opacity-70 hover:opacity-100 transition-opacity"
                  title={t("tasks.item.clearDueDate")}
                  aria-label={t("tasks.item.clearDueDate")}
                >
                  <X size={10} />
                </button>
              )}
              <DatePickerPopover
                anchorRef={dateRef}
                open={datePickerOpen}
                value={dueDate}
                onSelect={setDueDate}
                onClose={() => setDatePickerOpen(false)}
                clearable
              />
            </span>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <Plus size={14} className="text-text-tertiary shrink-0" />
        <input
          ref={inputRef}
          type="text"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={resolvedPlaceholder}
          className="flex-1 min-w-0 bg-transparent text-sm text-text-primary placeholder:text-text-tertiary outline-none"
        />
      </div>
    </div>
  );
}
