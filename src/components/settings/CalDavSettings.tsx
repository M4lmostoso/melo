import { useState, useCallback, useEffect } from "react";
import { Loader2, CheckCircle2, XCircle } from "lucide-react";
import { t } from "@/i18n";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/TextField";
import { discoverCalDavSettings, testCalDavConnection } from "@/services/calendar/autoDiscovery";
import { updateAccountCalDav, type DbAccount } from "@/services/db/accounts";
import { removeCalendarProvider } from "@/services/calendar/providerFactory";

interface CalDavSettingsProps {
  account: DbAccount;
  onSaved: () => void;
}

export function CalDavSettings({ account, onSaved }: CalDavSettingsProps) {
  const [caldavUrl, setCaldavUrl] = useState(account.caldav_url ?? "");
  // iCloud serves mail and calendar with the same Apple ID and app-specific
  // password, so an iCloud mail account starts from its own IMAP credentials.
  const isICloud = account.provider === "icloud";
  const reusesMailPassword = isICloud && !account.caldav_password && !!account.imap_password;
  const [username, setUsername] = useState(
    account.caldav_username || (isICloud ? account.imap_username : null) || account.email,
  );
  const [password, setPassword] = useState(
    account.caldav_password || (isICloud ? account.imap_password : null) || "",
  );
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [discovered, setDiscovered] = useState(false);

  // Auto-discover on mount if not already configured
  useEffect(() => {
    if (!account.caldav_url && !discovered) {
      setDiscovered(true);
      discoverCalDavSettings(account.email).then((result) => {
        if (result.caldavUrl) {
          setCaldavUrl(result.caldavUrl);
        }
      });
    }
  }, [account.email, account.caldav_url, discovered]);

  const handleTest = useCallback(async () => {
    setTesting(true);
    setTestResult(null);
    const result = await testCalDavConnection(caldavUrl, username, password);
    setTestResult(result);
    setTesting(false);
  }, [caldavUrl, username, password]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setTestResult(null);
    try {
      // Never store credentials the server refuses: the calendar would just
      // stay empty with the error buried in the log.
      const check = await testCalDavConnection(caldavUrl, username, password);
      if (!check.success) {
        setTestResult(check);
        return;
      }
      await updateAccountCalDav(account.id, {
        caldavUrl,
        caldavUsername: username,
        caldavPassword: password,
        calendarProvider: "caldav",
      });
      removeCalendarProvider(account.id);
      // Fetch the calendars now, so they are listed (and their events shown)
      // without waiting for the next mail sync cycle.
      const { syncCalendarForAccount } = await import("@/services/gmail/syncManager");
      await syncCalendarForAccount(account.id);
      onSaved();
    } catch (err) {
      console.error("Failed to save CalDAV settings:", err);
    } finally {
      setSaving(false);
    }
  }, [account.id, caldavUrl, username, password, onSaved]);

  const handleRemove = useCallback(async () => {
    setSaving(true);
    try {
      await updateAccountCalDav(account.id, {
        caldavUrl: "",
        caldavUsername: "",
        caldavPassword: "",
        calendarProvider: "",
      });
      removeCalendarProvider(account.id);
      setCaldavUrl("");
      setUsername(account.email);
      setPassword("");
      setTestResult(null);
      onSaved();
    } finally {
      setSaving(false);
    }
  }, [account.id, account.email, onSaved]);

  const isConfigured = !!account.caldav_url;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h4 className="text-sm font-medium text-text-primary">{t("settings.calDavSettings.title")}</h4>
        {isConfigured && (
          <span className="text-xs text-success font-medium">{t("settings.calDavSettings.connected")}</span>
        )}
      </div>
      <p className="text-xs text-text-tertiary">
        {t("settings.calDavSettings.description")}
      </p>

      <TextField
        label={t("settings.calDavSettings.url")}
        type="url"
        value={caldavUrl}
        onChange={(e) => setCaldavUrl(e.target.value)}
        placeholder="https://caldav.example.com/"
      />

      <TextField
        label={t("settings.calDavSettings.username")}
        type="text"
        value={username}
        onChange={(e) => setUsername(e.target.value)}
        placeholder="your@email.com"
      />

      <TextField
        label={t("settings.calDavSettings.password")}
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        placeholder={t("settings.calDavSettings.passwordPlaceholder")}
      />
      {reusesMailPassword && (
        <p className="text-xs text-text-tertiary -mt-2">
          {t("settings.calDavSettings.icloudReusesMailPassword")}
        </p>
      )}

      {testResult && (
        <div className={`flex items-center gap-2 text-xs ${testResult.success ? "text-success" : "text-danger"}`}>
          {testResult.success ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
          {testResult.message}
        </div>
      )}

      <div className="flex items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={handleTest}
          disabled={testing || !caldavUrl || !password}
        >
          {testing && <Loader2 size={14} className="animate-spin" />}
          {testing ? t("common.testing") : t("settings.calDavSettings.testConnection")}
        </Button>

        <Button
          variant="primary"
          size="sm"
          onClick={handleSave}
          disabled={saving || !caldavUrl || !password}
        >
          {saving ? t("common.saving") : t("settings.calDavSettings.save")}
        </Button>

        {isConfigured && (
          <Button
            variant="ghost"
            size="sm"
            onClick={handleRemove}
            disabled={saving}
          >
            {t("settings.calDavSettings.remove")}
          </Button>
        )}
      </div>
    </div>
  );
}
