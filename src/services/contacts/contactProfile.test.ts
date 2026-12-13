import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/connection", () => ({ getDb: vi.fn() }));
vi.mock("@/services/db/contacts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/contacts")>();
  return { ...actual, ensureContactRow: vi.fn(), saveExtractedProfile: vi.fn() };
});
vi.mock("@/services/ai/aiService", () => ({
  isAiAvailable: vi.fn(),
  extractCompanyAndRole: vi.fn(),
}));

import { getDb } from "@/services/db/connection";
import { ensureContactRow, saveExtractedProfile, type DbContact } from "@/services/db/contacts";
import { isAiAvailable, extractCompanyAndRole } from "@/services/ai/aiService";
import { AiError } from "@/services/ai/errors";
import { hashSignatureBlock } from "./signatureParse";
import { refreshContactProfile } from "./contactProfile";

const BODY = "Hi,\nthanks.\n\n--\nMario Rossi\nSales Manager\nAcme Srl\nTel: +39 333 1234567";

function row(over: Partial<DbContact> = {}): DbContact {
  return {
    id: "1", email: "mario@acme.it", display_name: "Mario", avatar_url: null, frequency: 3,
    last_contacted_at: null, notes: null, company: null, job_title: null, phones: null,
    manual_fields: null, extracted_sig_hash: null, extracted_at: null, ...over,
  };
}

describe("refreshContactProfile", () => {
  const select = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    select.mockImplementation(async (sql: string) => (sql.includes("SELECT account_id") ? [{ account_id: "a", id: "m1", date: 1 }] : [{ body_text: BODY }]));
    vi.mocked(getDb).mockResolvedValue({ select } as never);
    vi.mocked(ensureContactRow).mockResolvedValue(row());
    vi.mocked(isAiAvailable).mockResolvedValue(true);
    vi.mocked(extractCompanyAndRole).mockResolvedValue({ company: "Acme", jobTitle: "Sales Manager" });
  });

  it("same hash -> AI not called, nothing saved", async () => {
    const { extractSignatureBlock } = await import("./signatureParse");
    const hash = hashSignatureBlock(extractSignatureBlock(BODY));
    vi.mocked(ensureContactRow).mockResolvedValue(row({ extracted_sig_hash: hash }));
    await refreshContactProfile("mario@acme.it", "Mario");
    expect(extractCompanyAndRole).not.toHaveBeenCalled();
    expect(saveExtractedProfile).not.toHaveBeenCalled();
  });

  it("RATE_LIMITED -> phones saved, hash NOT saved", async () => {
    vi.mocked(extractCompanyAndRole).mockRejectedValue(new AiError("RATE_LIMITED", "429"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await refreshContactProfile("mario@acme.it", "Mario");
    expect(saveExtractedProfile).toHaveBeenCalledTimes(1);
    const [, patch, hash] = vi.mocked(saveExtractedProfile).mock.calls[0];
    expect(patch.phones?.length).toBeGreaterThan(0);
    expect(hash).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("both fields manual -> AI not called", async () => {
    vi.mocked(ensureContactRow).mockResolvedValue(
      row({ manual_fields: JSON.stringify(["company", "job_title"]) }),
    );
    await refreshContactProfile("mario@acme.it", "Mario");
    expect(extractCompanyAndRole).not.toHaveBeenCalled();
  });

  it("AI available false -> AI not called, hash not saved", async () => {
    vi.mocked(isAiAvailable).mockResolvedValue(false);
    await refreshContactProfile("mario@acme.it", "Mario");
    expect(extractCompanyAndRole).not.toHaveBeenCalled();
    expect(vi.mocked(saveExtractedProfile).mock.calls.every((c) => c[2] === null)).toBe(true);
  });

  it("empty job_title -> null and hash saved", async () => {
    vi.mocked(extractCompanyAndRole).mockResolvedValue({ company: "Acme", jobTitle: null });
    await refreshContactProfile("mario@acme.it", "Mario");
    const last = vi.mocked(saveExtractedProfile).mock.calls.at(-1)!;
    expect(last[1].company).toBe("Acme");
    expect(last[1].jobTitle).toBeNull();
    expect(typeof last[2]).toBe("string");
  });

  it("never touches display_name; no messages -> no AI", async () => {
    select.mockResolvedValue([]);
    await refreshContactProfile("mario@acme.it", "Mario");
    expect(extractCompanyAndRole).not.toHaveBeenCalled();
    for (const c of vi.mocked(saveExtractedProfile).mock.calls) expect("displayName" in c[1]).toBe(false);
  });

  it("phase A selects only leading columns with LIMIT 20", async () => {
    await refreshContactProfile("mario@acme.it", "Mario");
    const sql = String(select.mock.calls[0][0]);
    expect(sql).toContain("SELECT account_id, id, date FROM messages WHERE from_address = $1");
    expect(sql).toContain("LIMIT 20");
    expect(sql).not.toMatch(/body_|is_draft|is_trashed|imap_folder|gmail_label_ids/);
    expect(String(select.mock.calls[1][0])).toContain("is_trashed = 0");
  });

  it("never rejects when ensureContactRow throws", async () => {
    vi.mocked(ensureContactRow).mockRejectedValue(new Error("db"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const p = await refreshContactProfile("mario@acme.it", "Mario");
    expect(p.phones).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
