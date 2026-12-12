import { useEffect, useState } from "react";
import { getSetting, setSetting } from "@/services/db/settings";
import { UNDO_WINDOW_SETTING, getUndoWindowSeconds } from "@/services/undo/undoActions";
import { SettingRow } from "./tabs/shared";
import { t } from "@/i18n";

const CHOICES = ["0", "5", "10", "20"] as const;

/** How long archive/trash/move/label/read actions wait for Undo (0 = off). */
export function UndoWindowSetting() {
  const [value, setValue] = useState("5");

  useEffect(() => {
    void getSetting(UNDO_WINDOW_SETTING).then(async (raw) => {
      if (raw !== null && raw !== undefined && raw !== "") setValue(raw);
      else setValue(String(await getUndoWindowSeconds()));
    });
  }, []);

  return (
    <SettingRow label={t("settings.general.undoWindow")}>
      <select
        value={value}
        onChange={async (e) => {
          setValue(e.target.value);
          await setSetting(UNDO_WINDOW_SETTING, e.target.value);
        }}
        className="w-48 bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none"
      >
        {CHOICES.map((c) => (
          <option key={c} value={c}>
            {c === "0" ? t("settings.general.undoWindowOff") : t("settings.general.undoWindowSeconds", { count: c })}
          </option>
        ))}
      </select>
    </SettingRow>
  );
}
