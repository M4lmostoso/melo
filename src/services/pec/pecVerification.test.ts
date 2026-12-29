import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return { ...actual, getDb: vi.fn() };
});
vi.mock("@/services/db/accounts", () => ({ getAccount: vi.fn() }));
vi.mock("@/services/oauth/oauthTokenManager", () => ({ ensureFreshToken: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import { getDb } from "@/services/db/connection";
import { getAccount } from "@/services/db/accounts";
import { ensureFreshToken } from "@/services/oauth/oauthTokenManager";
import { MIGRATIONS_IMAP } from "@/services/db/migrations/imap";
import { MIGRATIONS_LABELS } from "@/services/db/migrations/labels";
import { createMockDb, createMockImapAccount } from "@/test/mocks";
import {
  isPecVerifiable,
  shouldAutoVerify,
  getCachedPecVerdict,
  verifyPecMessage,
  type PecVerdict,
} from "./pecVerification";

const mockDb = createMockDb();
const DAY = 86400;
const msg = { id: "m1", message_id_header: "abc@pec.it", raw_size: 1234 };

const valid: PecVerdict = {
  status: "valid",
  provider: "Aruba PEC",
  signer_email: "posta-certificata@pec.aruba.it",
  signed_at: 1700000000,
  digest: "sha256",
  canonicalized: false,
  trust_source: "cache",
};
const invalid: PecVerdict = { status: "invalid_signature", what: "digest" };
const untrusted: PecVerdict = {
  status: "untrusted_certificate",
  problems: ["unknown_issuer"],
  signer_emails: ["a@b.it"],
  issuer: "Some CA",
};

/** The message row as re-read from the DB before fetching. */
function stored(overrides: Record<string, unknown> = {}) {
  return {
    imap_uid: 42,
    imap_folder: "INBOX",
    message_id_header: msg.message_id_header,
    raw_size: msg.raw_size,
    ...overrides,
  };
}

/** Cache row as stored, `ageSeconds` old. */
function row(verdict: PecVerdict, ageSeconds: number) {
  return {
    status: verdict.status,
    detail_json: JSON.stringify(verdict),
    verified_at: Math.floor(Date.now() / 1000) - ageSeconds,
    message_id_header: msg.message_id_header as string | null,
    raw_size: msg.raw_size as number | null,
  };
}

function inserts() {
  return (mockDb.execute.mock.calls as unknown as [string, unknown[]][]).filter(([sql]) =>
    sql.includes("pec_verifications"),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.select.mockReset();
  mockDb.select.mockResolvedValue([stored()] as never);
  vi.mocked(getDb).mockResolvedValue(mockDb as unknown as Awaited<ReturnType<typeof getDb>>);
  vi.mocked(getAccount).mockResolvedValue(
    createMockImapAccount({ imap_password: "secret", auth_method: "password" }),
  );
  vi.mocked(invoke).mockResolvedValue(valid);
});

describe("isPecVerifiable", () => {
  const envelope = { from_address: "posta-certificata@pec.aruba.it", imap_uid: 1, imap_folder: "INBOX" };
  const account = { provider: "imap", pec_enabled: 1 };

  it("accepts a PEC envelope on a PEC-mode IMAP account, case-insensitively", () => {
    expect(isPecVerifiable(envelope, account)).toBe(true);
    expect(isPecVerifiable({ ...envelope, from_address: "Posta-Certificata@PEC.it" }, account)).toBe(true);
    expect(isPecVerifiable({ ...envelope, imap_uid: 0 }, account)).toBe(true);
  });

  it("rejects everything else", () => {
    expect(isPecVerifiable(envelope, { provider: "gmail_api", pec_enabled: 1 })).toBe(false);
    expect(isPecVerifiable(envelope, { provider: "imap", pec_enabled: 0 })).toBe(false);
    expect(isPecVerifiable({ ...envelope, from_address: "mario@pec.it" }, account)).toBe(false);
    expect(isPecVerifiable({ ...envelope, from_address: null }, account)).toBe(false);
    expect(isPecVerifiable({ ...envelope, imap_uid: null }, account)).toBe(false);
    expect(isPecVerifiable({ ...envelope, imap_folder: null }, account)).toBe(false);
    expect(isPecVerifiable({ ...envelope, imap_folder: "" }, account)).toBe(false);
  });
});

describe("shouldAutoVerify", () => {
  it("allows unknown sizes and up to 25 MB", () => {
    expect(shouldAutoVerify(null)).toBe(true);
    expect(shouldAutoVerify(25 * 1024 * 1024)).toBe(true);
    expect(shouldAutoVerify(25 * 1024 * 1024 + 1)).toBe(false);
  });
});

describe("getCachedPecVerdict", () => {
  it("returns null without a row", async () => {
    mockDb.select.mockResolvedValue([] as never);
    expect(await getCachedPecVerdict(msg)).toBeNull();
  });

  it("valid_cached_forever", async () => {
    mockDb.select.mockResolvedValue([row(valid, 365 * DAY)] as never);
    expect(await getCachedPecVerdict(msg)).toEqual(valid);
  });

  it("untrusted_and_invalid_expire_after_7_days", async () => {
    for (const verdict of [untrusted, invalid]) {
      mockDb.select.mockResolvedValue([row(verdict, 6 * DAY)] as never);
      expect(await getCachedPecVerdict(msg)).toEqual(verdict);
      mockDb.select.mockResolvedValue([row(verdict, 8 * DAY)] as never);
      expect(await getCachedPecVerdict(msg)).toBeNull();
    }
  });

  it("returns the verdict when the fingerprint matches, however the Message-ID is written", async () => {
    mockDb.select.mockResolvedValue([row(valid, 0)] as never);
    expect(await getCachedPecVerdict(msg)).toEqual(valid);
    expect(await getCachedPecVerdict({ ...msg, message_id_header: "<ABC@pec.it>" })).toEqual(valid);
  });

  it("ignores a row computed for a different Message-ID", async () => {
    mockDb.select.mockResolvedValue([row(valid, 0)] as never);
    expect(await getCachedPecVerdict({ ...msg, message_id_header: "other@pec.it" })).toBeNull();
    expect(await getCachedPecVerdict({ ...msg, message_id_header: null })).toBeNull();
  });

  it("ignores a row computed for a different size", async () => {
    mockDb.select.mockResolvedValue([row(valid, 0)] as never);
    expect(await getCachedPecVerdict({ ...msg, raw_size: 1235 })).toBeNull();
    expect(await getCachedPecVerdict({ ...msg, raw_size: null })).toBeNull();
  });

  it("never uses the cache for a message with no fingerprint", async () => {
    mockDb.select.mockResolvedValue([
      { ...row(valid, 0), message_id_header: null, raw_size: null },
    ] as never);
    expect(await getCachedPecVerdict({ id: "m1", message_id_header: null, raw_size: null })).toBeNull();
  });

  it("ignores an unreadable row", async () => {
    mockDb.select.mockResolvedValue([{ ...row(valid, 0), detail_json: "{" }] as never);
    expect(await getCachedPecVerdict(msg)).toBeNull();
  });
});

describe("verifyPecMessage", () => {
  it("invokes with the account's IMAP config and caches the verdict", async () => {
    expect(await verifyPecMessage(msg, "acc-imap")).toEqual(valid);
    expect(invoke).toHaveBeenCalledWith("pec_verify_message", {
      config: expect.objectContaining({ password: "secret", auth_method: "password" }),
      folder: "INBOX",
      uid: 42,
      expectedMessageId: "abc@pec.it",
      expectedSize: 1234,
    });
    const [sql, params] = inserts()[0]!;
    expect(sql).toContain("INSERT OR REPLACE INTO pec_verifications");
    expect(params.slice(0, 4)).toEqual(["m1", "acc-imap", "valid", JSON.stringify(valid)]);
    expect(params.slice(5)).toEqual(["abc@pec.it", 1234]);
  });

  it("does not ask Rust to match a placeholder Message-ID the server never had", async () => {
    const synthetic = "synthetic-0123456789abcdef@melo.local";
    mockDb.select.mockResolvedValue([stored({ message_id_header: synthetic })] as never);
    await verifyPecMessage({ ...msg, message_id_header: synthetic }, "acc-imap");
    expect(invoke).toHaveBeenCalledWith(
      "pec_verify_message",
      expect.objectContaining({ expectedMessageId: null, expectedSize: 1234 }),
    );
  });

  it("refuses a row that no longer holds the message asked for", async () => {
    for (const changed of [{ message_id_header: "other@pec.it" }, { raw_size: 999 }]) {
      mockDb.select.mockResolvedValue([stored(changed)] as never);
      expect(await verifyPecMessage(msg, "acc-imap")).toEqual({
        status: "unverifiable",
        reason: "fetch_failed",
      });
    }
    expect(invoke).not.toHaveBeenCalled();
    expect(inserts()).toHaveLength(0);
  });

  it("accepts the same Message-ID written differently in the row", async () => {
    mockDb.select.mockResolvedValue([stored({ message_id_header: "<ABC@pec.it>" })] as never);
    expect(await verifyPecMessage(msg, "acc-imap")).toEqual(valid);
  });

  it("does not share an in-flight call between two messages that held the same id", async () => {
    let release!: (v: PecVerdict) => void;
    vi.mocked(invoke).mockReturnValue(new Promise<PecVerdict>((r) => (release = r)));
    const first = verifyPecMessage(msg, "acc-imap");
    const otherId = verifyPecMessage({ ...msg, message_id_header: "other@pec.it" }, "acc-imap");
    const otherSize = verifyPecMessage({ ...msg, raw_size: 999 }, "acc-imap");
    expect(otherId).not.toBe(first);
    expect(otherSize).not.toBe(first);
    expect(verifyPecMessage({ ...msg, message_id_header: "<abc@pec.it>" }, "acc-imap")).toBe(first);
    // Settle them all, so nothing stays in flight for the tests that follow.
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    release(valid);
    await Promise.all([first, otherId, otherSize]);
  });

  it("uses a fresh token for OAuth accounts", async () => {
    vi.mocked(getAccount).mockResolvedValue(createMockImapAccount({ auth_method: "oauth2" }));
    vi.mocked(ensureFreshToken).mockResolvedValue("fresh-token");
    await verifyPecMessage(msg, "acc-imap");
    expect(invoke).toHaveBeenCalledWith(
      "pec_verify_message",
      expect.objectContaining({
        config: expect.objectContaining({ password: "fresh-token", auth_method: "oauth2" }),
      }),
    );
  });

  it("unverifiable_is_never_cached", async () => {
    vi.mocked(invoke).mockResolvedValue({ status: "unverifiable", reason: "no_trust_list" });
    expect(await verifyPecMessage(msg, "acc-imap")).toEqual({
      status: "unverifiable",
      reason: "no_trust_list",
    });
    expect(inserts()).toHaveLength(0);
  });

  it("reports fetch_failed and caches nothing when the invoke throws", async () => {
    vi.mocked(invoke).mockRejectedValue(new Error("IPC"));
    expect(await verifyPecMessage(msg, "acc-imap")).toEqual({
      status: "unverifiable",
      reason: "fetch_failed",
    });
    expect(inserts()).toHaveLength(0);
  });

  it("reports fetch_failed without invoking when the message has no coordinates", async () => {
    mockDb.select.mockResolvedValue([] as never);
    expect(await verifyPecMessage(msg, "acc-imap")).toEqual({
      status: "unverifiable",
      reason: "fetch_failed",
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("returns the verdict even if caching it fails", async () => {
    mockDb.execute.mockRejectedValueOnce(new Error("database is locked"));
    expect(await verifyPecMessage(msg, "acc-imap")).toEqual(valid);
  });

  it("shares one in-flight call per message, then allows a new one", async () => {
    let resolve!: (v: PecVerdict) => void;
    vi.mocked(invoke).mockReturnValue(new Promise<PecVerdict>((r) => (resolve = r)));
    const first = verifyPecMessage(msg, "acc-imap");
    const second = verifyPecMessage(msg, "acc-imap");
    expect(second).toBe(first);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    resolve(valid);
    await Promise.all([first, second]);
    expect(inserts()).toHaveLength(1);

    vi.mocked(invoke).mockResolvedValue(valid);
    await verifyPecMessage(msg, "acc-imap");
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});

describe("migration 85", () => {
  it("creates pec_verifications and runs after every IMAP-era migration", () => {
    const migration = MIGRATIONS_LABELS.at(-1)!;
    expect(migration.version).toBe(85);
    expect(migration.version).toBeGreaterThan(Math.max(...MIGRATIONS_IMAP.map((m) => m.version)));
    expect(migration.sql).toContain("CREATE TABLE IF NOT EXISTS pec_verifications");
  });
});
