import { useEffect, useState } from "react";
import { DateTimePickerDialog } from "@/components/ui/DateTimePickerDialog";
import { getSetting, setSetting } from "@/services/db/settings";
import type { SnoozeOptions } from "@/services/snooze/snoozeManager";
import { t } from "@/i18n";

/** The checkbox remembers its last state, so a user who always wants it sets it once. */
const UNTIL_REPLY_KEY = "snooze_until_reply";

interface SnoozeDialogProps {
  isOpen?: boolean;
  onSnooze: (until: number, options: SnoozeOptions) => void;
  onClose: () => void;
}

function getSnoozePresets(): { label: string; timestamp: number }[] {
  const now = new Date();
  const today = new Date(now);

  // Later today: 3 hours from now (or 5pm if before 2pm)
  const laterToday = new Date(now);
  if (now.getHours() < 14) {
    laterToday.setHours(17, 0, 0, 0);
  } else {
    laterToday.setTime(now.getTime() + 3 * 60 * 60 * 1000);
  }

  // Tomorrow 9am
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);

  // This weekend (Saturday 9am)
  const weekend = new Date(today);
  const dayOfWeek = weekend.getDay();
  const daysUntilSaturday = (6 - dayOfWeek + 7) % 7 || 7;
  weekend.setDate(weekend.getDate() + daysUntilSaturday);
  weekend.setHours(9, 0, 0, 0);

  // Next week (Monday 9am)
  const nextWeek = new Date(today);
  const daysUntilMonday = (1 - dayOfWeek + 7) % 7 || 7;
  nextWeek.setDate(nextWeek.getDate() + daysUntilMonday);
  nextWeek.setHours(9, 0, 0, 0);

  return [
    { label: t("email.snooze.laterToday"), timestamp: Math.floor(laterToday.getTime() / 1000) },
    { label: t("email.snooze.tomorrow"), timestamp: Math.floor(tomorrow.getTime() / 1000) },
    { label: t("email.snooze.thisWeekend"), timestamp: Math.floor(weekend.getTime() / 1000) },
    { label: t("email.snooze.nextWeek"), timestamp: Math.floor(nextWeek.getTime() / 1000) },
  ];
}

export function SnoozeDialog({ isOpen = true, onSnooze, onClose }: SnoozeDialogProps) {
  const presets = getSnoozePresets();
  const [untilReply, setUntilReply] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    getSetting(UNTIL_REPLY_KEY)
      .then((v) => {
        if (!cancelled) setUntilReply(v === "true");
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  const toggle = (checked: boolean) => {
    setUntilReply(checked);
    setSetting(UNTIL_REPLY_KEY, String(checked)).catch(() => {});
  };

  return (
    <DateTimePickerDialog
      isOpen={isOpen}
      onClose={onClose}
      title={t("email.snooze.title")}
      presets={presets}
      onSelect={(until) => onSnooze(until, { untilReply })}
      submitLabel={t("email.snooze.submitLabel")}
    >
      <label className="flex items-start gap-2 cursor-pointer select-none">
        <input
          type="checkbox"
          checked={untilReply}
          onChange={(e) => toggle(e.target.checked)}
          className="mt-0.5 accent-accent"
        />
        <span className="min-w-0">
          <span className="block text-sm text-text-primary">{t("email.snooze.untilReply")}</span>
          <span className="block text-xs text-text-tertiary">
            {t(untilReply ? "email.snooze.untilReplyOnHint" : "email.snooze.untilReplyOffHint")}
          </span>
        </span>
      </label>
    </DateTimePickerDialog>
  );
}
