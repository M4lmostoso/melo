import {
  getAllAccounts,
  getAccount,
  getAccountByEmail,
  insertImapAccount,
  insertAccount,
  deleteAccount,
  updateAccountTokens,
  updateAccountSyncState,
  updateImapAccount,
} from "./accounts";
import { createMockGmailAccount, createMockImapAccount } from "@/test/mocks";

const mockExecute = vi.fn();
const mockSelect = vi.fn();

vi.mock("./connection", () => ({
  getDb: vi.fn(() => ({
    execute: (...args: unknown[]) => mockExecute(...args),
    select: (...args: unknown[]) => mockSelect(...args),
  })),
  selectFirstBy: vi.fn(),
  withTransaction: vi.fn(async (fn: (db: any) => Promise<any>) => {
    const db = {
      execute: (...args: unknown[]) => mockExecute(...args),
      select: (...args: unknown[]) => mockSelect(...args),
    };
    return fn(db);
  }),
}));

vi.mock("@/utils/crypto", () => ({
  encryptValue: vi.fn((val: string) => Promise.resolve(`enc:${val}`)),
  decryptValue: vi.fn((val: string) => Promise.resolve(val.replace("enc:", ""))),
  isEncrypted: vi.fn((val: string) => val.startsWith("enc:")),
}));

import { selectFirstBy } from "./connection";

const mockSelectFirstBy = vi.mocked(selectFirstBy);

describe("accounts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("getAccount", () => {
    it("returns null for non-existent account", async () => {
      mockSelectFirstBy.mockResolvedValue(null);

      const result = await getAccount("nonexistent");

      expect(result).toBeNull();
    });

    it("returns a Gmail account with decrypted tokens", async () => {
      mockSelectFirstBy.mockResolvedValue(createMockGmailAccount());

      const result = await getAccount("acc-gmail");

      expect(result).not.toBeNull();
      expect(result!.id).toBe("acc-gmail");
      expect(result!.provider).toBe("gmail_api");
      expect(result!.access_token).toBe("access-token");
      expect(result!.refresh_token).toBe("refresh-token");
    });

    it("returns an IMAP account with decrypted imap_password", async () => {
      mockSelectFirstBy.mockResolvedValue(createMockImapAccount());

      const result = await getAccount("acc-imap");

      expect(result).not.toBeNull();
      expect(result!.provider).toBe("imap");
      expect(result!.imap_host).toBe("imap.example.com");
      expect(result!.imap_port).toBe(993);
      expect(result!.imap_security).toBe("tls");
      expect(result!.smtp_host).toBe("smtp.example.com");
      expect(result!.smtp_port).toBe(465);
      expect(result!.smtp_security).toBe("tls");
      expect(result!.auth_method).toBe("password");
      expect(result!.imap_password).toBe("secret-password");
    });

    it("handles IMAP account with null imap_password gracefully", async () => {
      mockSelectFirstBy.mockResolvedValue(
        createMockImapAccount({ imap_password: null }),
      );

      const result = await getAccount("acc-imap");

      expect(result!.imap_password).toBeNull();
    });
  });

  describe("getAccountByEmail", () => {
    it("returns account matching email", async () => {
      mockSelectFirstBy.mockResolvedValue(createMockImapAccount());

      const result = await getAccountByEmail("user@example.com");

      expect(result).not.toBeNull();
      expect(result!.email).toBe("user@example.com");
    });

    it("returns null when email not found", async () => {
      mockSelectFirstBy.mockResolvedValue(null);

      const result = await getAccountByEmail("unknown@example.com");

      expect(result).toBeNull();
    });
  });

  describe("getAllAccounts", () => {
    it("returns all accounts with decrypted tokens", async () => {
      mockSelect.mockResolvedValue([createMockGmailAccount(), createMockImapAccount()]);

      const result = await getAllAccounts();

      expect(result).toHaveLength(2);
      expect(result[0]!.provider).toBe("gmail_api");
      expect(result[0]!.access_token).toBe("access-token");
      expect(result[1]!.provider).toBe("imap");
      expect(result[1]!.imap_password).toBe("secret-password");
    });

    it("returns empty array when no accounts exist", async () => {
      mockSelect.mockResolvedValue([]);

      const result = await getAllAccounts();

      expect(result).toEqual([]);
    });

    it("decrypts imap_password for IMAP accounts in the list", async () => {
      mockSelect.mockResolvedValue([createMockImapAccount()]);

      const result = await getAllAccounts();

      expect(result[0]!.imap_password).toBe("secret-password");
    });
  });

  describe("insertImapAccount", () => {
    it("inserts IMAP account with encrypted password", async () => {
      mockExecute.mockResolvedValue(undefined);

      await insertImapAccount({
        id: "new-imap",
        email: "user@fastmail.com",
        displayName: "Fastmail User",
        avatarUrl: null,
        imapHost: "imap.fastmail.com",
        imapPort: 993,
        imapSecurity: "ssl",
        smtpHost: "smtp.fastmail.com",
        smtpPort: 465,
        smtpSecurity: "ssl",
        authMethod: "password",
        password: "my-app-password",
      });

      expect(mockExecute).toHaveBeenCalledTimes(1);
      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("INSERT INTO accounts");
      expect(sql).toContain("provider"); // provider is parameterized ($17)
      expect(params).toEqual([
        "new-imap",
        "user@fastmail.com",
        "Fastmail User",
        null,
        "imap.fastmail.com",
        993,
        "ssl",
        "smtp.fastmail.com",
        465,
        "ssl",
        "password",
        "enc:my-app-password", // encrypted imap_password
        null, // smtp_password
        null, // smtp_username
        null, // imap_username
        0, // accept_invalid_certs
        "imap", // provider
      ]);
    });

    it("inserts IMAP account with custom username", async () => {
      mockExecute.mockResolvedValue(undefined);

      await insertImapAccount({
        id: "new-imap-2",
        email: "user@example.com",
        displayName: null,
        avatarUrl: null,
        imapHost: "imap.example.com",
        imapPort: 993,
        imapSecurity: "ssl",
        smtpHost: "smtp.example.com",
        smtpPort: 465,
        smtpSecurity: "ssl",
        authMethod: "password",
        password: "pass",
        imapUsername: "custom-login-id",
      });

      expect(mockExecute).toHaveBeenCalledTimes(1);
      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("imap_username");
      expect(params).toContain("custom-login-id");
    });

    it("sets access_token and refresh_token to NULL for IMAP accounts", async () => {
      mockExecute.mockResolvedValue(undefined);

      await insertImapAccount({
        id: "imap-1",
        email: "test@test.com",
        displayName: null,
        avatarUrl: null,
        imapHost: "imap.test.com",
        imapPort: 993,
        imapSecurity: "tls",
        smtpHost: "smtp.test.com",
        smtpPort: 587,
        smtpSecurity: "starttls",
        authMethod: "password",
        password: "pass",
      });

      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("NULL, NULL");
      expect(params).toContain("imap"); // provider is parameterized ($17)
    });
  });

  describe("insertAccount (Gmail/OAuth)", () => {
    it("inserts OAuth account with encrypted tokens", async () => {
      mockExecute.mockResolvedValue(undefined);

      await insertAccount({
        id: "gmail-1",
        email: "user@gmail.com",
        displayName: "Test User",
        avatarUrl: "https://example.com/avatar.jpg",
        accessToken: "access-token-123",
        refreshToken: "refresh-token-456",
        tokenExpiresAt: 9999999999,
      });

      expect(mockExecute).toHaveBeenCalledTimes(1);
      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("INSERT INTO accounts");
      expect(params).toContain("enc:access-token-123");
      expect(params).toContain("enc:refresh-token-456");
    });
  });

  describe("deleteAccount", () => {
    it("deletes account by id", async () => {
      mockExecute.mockResolvedValue(undefined);

      await deleteAccount("acc-1");

      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("DELETE FROM accounts");
      expect(params).toEqual(["acc-1"]);
    });
  });

  describe("updateAccountTokens", () => {
    it("updates access_token with encryption", async () => {
      mockExecute.mockResolvedValue(undefined);

      await updateAccountTokens("acc-1", "new-token", 1234567890);

      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("UPDATE accounts SET access_token");
      expect(params).toContain("enc:new-token");
      expect(params).toContain(1234567890);
    });
  });

  describe("updateAccountSyncState", () => {
    it("updates history_id and last_sync_at", async () => {
      mockExecute.mockResolvedValue(undefined);

      await updateAccountSyncState("acc-1", "history-999");

      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("UPDATE accounts SET history_id");
      expect(params).toEqual(["history-999", "acc-1"]);
    });
  });

  describe("updateImapAccount", () => {
    const baseFields = {
      displayName: "Test",
      imapHost: "localhost",
      imapPort: 1143,
      imapSecurity: "none",
      smtpHost: "localhost",
      smtpPort: 1025,
      smtpSecurity: "none",
      imapUsername: "landenna",
      newPassword: null as string | null,
      newSmtpPassword: null as string | null,
      smtpSameAsImap: true,
      acceptInvalidCerts: false,
    };

    it("mirrors a new IMAP password into caldav_password for CalDAV accounts", async () => {
      mockExecute.mockResolvedValue(undefined);

      await updateImapAccount("acc-1", { ...baseFields, newPassword: "new-secret" });

      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      // Same encrypted value used for both imap_password and caldav_password.
      expect(sql).toContain("imap_password = $");
      expect(sql).toContain("caldav_password = CASE WHEN calendar_provider = 'caldav' THEN $");
      expect(params).toContain("enc:new-secret");
      // The caldav_username is kept aligned with the IMAP username (only when CalDAV configured).
      expect(sql).toContain("caldav_username = CASE WHEN calendar_provider = 'caldav' THEN $8 ELSE caldav_username END");
    });

    it("does not touch caldav_password when the password is unchanged", async () => {
      mockExecute.mockResolvedValue(undefined);

      await updateImapAccount("acc-1", { ...baseFields, newPassword: null });

      const [sql] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).not.toContain("caldav_password");
      // Username alignment still applies on any save.
      expect(sql).toContain("caldav_username = CASE WHEN calendar_provider = 'caldav'");
    });
  });
});

describe("commitment extraction per account", () => {
  beforeEach(() => { mockExecute.mockReset(); mockSelect.mockReset(); });

  it("ticking never moves an existing watermark", async () => {
    const { setAccountCommitmentEnabled } = await import("./accounts");
    await setAccountCommitmentEnabled("a1", true);
    const [sql, params] = mockExecute.mock.calls[0]!;
    expect(sql).toMatch(/commitment_enabled_at = \$1 WHERE id = \$2 AND commitment_enabled_at IS NULL/);
    expect(params[1]).toBe("a1");
    expect(typeof params[0]).toBe("number");
  });

  it("unticking clears the watermark", async () => {
    const { setAccountCommitmentEnabled } = await import("./accounts");
    await setAccountCommitmentEnabled("a1", false);
    expect(mockExecute.mock.calls[0]![0]).toMatch(/commitment_enabled_at = NULL WHERE id = \$1/);
  });

  it("enableCommitmentsForAllAccounts only fills empty watermarks", async () => {
    const { enableCommitmentsForAllAccounts } = await import("./accounts");
    await enableCommitmentsForAllAccounts();
    expect(mockExecute.mock.calls[0]![0]).toMatch(/WHERE commitment_enabled_at IS NULL/);
  });

  it("getCommitmentAccounts returns only ticked accounts", async () => {
    const { getCommitmentAccounts } = await import("./accounts");
    mockSelect.mockResolvedValueOnce([{ id: "a1", commitment_enabled_at: 5 }]);
    expect(await getCommitmentAccounts()).toEqual([{ id: "a1", enabledAt: 5 }]);
    expect(mockSelect.mock.calls[0]![0]).toMatch(/commitment_enabled_at IS NOT NULL/);
  });
});

describe("resetCommitmentWatermarks", () => {
  it("moves every ticked account's watermark to now, leaving un-ticked ones alone", async () => {
    const { resetCommitmentWatermarks } = await import("./accounts");
    mockExecute.mockReset();
    await resetCommitmentWatermarks();
    expect(mockExecute.mock.calls[0]![0]).toMatch(/SET commitment_enabled_at = \$1 WHERE commitment_enabled_at IS NOT NULL/);
  });
});

describe("deleteAccount cleanup", () => {
  it("removes the account's commitment queue and tombstones", async () => {
    const { deleteAccount } = await import("./accounts");
    mockExecute.mockReset();
    mockExecute.mockResolvedValue(undefined);
    await deleteAccount("acc-1");
    const sqls = mockExecute.mock.calls.map((c) => c[0] as string);
    expect(sqls.some((s) => /DELETE FROM commitment_scan_queue WHERE account_id = \$1/.test(s))).toBe(true);
    expect(sqls.some((s) => /DELETE FROM auto_task_tombstones WHERE account_id = \$1/.test(s))).toBe(true);
  });
});
