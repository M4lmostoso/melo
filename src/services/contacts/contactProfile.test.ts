import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/connection", () => ({ getDb: vi.fn() }));
vi.mock("@/services/db/contacts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/contacts")>();
  return {
    ...actual,
    ensureContactRow: vi.fn(),
    getContactByEmail: vi.fn(),
    saveExtractedProfile: vi.fn(),
  };
});
vi.mock("@/services/ai/aiService", () => ({
  isAiAvailable: vi.fn(),
  extractCompanyAndRole: vi.fn(),
}));

import { getDb } from "@/services/db/connection";
import {
  ensureContactRow, getContactByEmail, saveExtractedProfile, type DbContact,
} from "@/services/db/contacts";
import { isAiAvailable, extractCompanyAndRole } from "@/services/ai/aiService";
import { AiError } from "@/services/ai/errors";
import { hashSignatureBlock } from "./signatureParse";
import { refreshContactProfile } from "./contactProfile";

const BODY = "Hi,\nthanks.\n\n--\nMario Rossi\nSales Manager\nAcme Srl\nTel: +39 333 1234567";

function row(over: Partial<DbContact> = {}): DbContact {
  return {
    id: "1", email: "mario@acme.it", display_name: "Mario", avatar_url: null, frequency: 3,
    last_contacted_at: null, notes: null, company: null, job_title: null, phones: null,
    manual_fields: null, google_fields: null, extracted_sig_hash: null, extracted_at: null, ...over,
  };
}

describe("refreshContactProfile", () => {
  const select = vi.fn();
  const bodies = (...b: string[]) =>
    select.mockImplementation(async (sql: string) =>
      sql.includes("SELECT account_id")
        ? b.map((_, i) => ({ account_id: "a", id: `m${i}`, date: 10 - i }))
        : b.map((body_text) => ({ body_text })));
  let uniq = 0;
  /** Fresh address per test: the no-row hash memo is module state. */
  const addr = () => `user${++uniq}@acme.it`;

  beforeEach(() => {
    vi.clearAllMocks();
    bodies(BODY);
    vi.mocked(getDb).mockResolvedValue({ select } as never);
    vi.mocked(getContactByEmail).mockResolvedValue(row());
    vi.mocked(ensureContactRow).mockResolvedValue(row());
    vi.mocked(isAiAvailable).mockResolvedValue(true);
    vi.mocked(extractCompanyAndRole).mockResolvedValue({ company: "Acme", jobTitle: "Sales Manager" });
  });

  it("same hash -> AI not called, nothing saved", async () => {
    const { extractSignatureBlock } = await import("./signatureParse");
    const hash = hashSignatureBlock(extractSignatureBlock(BODY));
    vi.mocked(getContactByEmail).mockResolvedValue(row({ extracted_sig_hash: hash }));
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
    vi.mocked(getContactByEmail).mockResolvedValue(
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

  it("empty job_title -> job_title untouched (not cleared) and hash saved", async () => {
    vi.mocked(extractCompanyAndRole).mockResolvedValue({ company: "Acme", jobTitle: null });
    await refreshContactProfile("mario@acme.it", "Mario");
    const last = vi.mocked(saveExtractedProfile).mock.calls.at(-1)!;
    expect(last[1].company).toBe("Acme");
    expect("jobTitle" in last[1]).toBe(false);
    expect(typeof last[2]).toBe("string");
  });

  it("newest mail without a signature -> older signed mail is used", async () => {
    bodies("Ok grazie\nInviato da iPhone", BODY);
    await refreshContactProfile("mario@acme.it", "Mario");
    expect(extractCompanyAndRole).toHaveBeenCalledWith(expect.stringContaining("Sales Manager"));
  });

  it("no signature in any recent mail -> profile unchanged, AI not called, nothing written", async () => {
    bodies("Ok grazie\nInviato da iPhone", "Va bene, a domani");
    const stored = row({ company: "Acme", phones: '[{"value":"+39 333 1234567","type":"work","source":"signature"}]' });
    vi.mocked(getContactByEmail).mockResolvedValue(stored);
    const p = await refreshContactProfile("mario@acme.it", "Mario");
    expect(extractCompanyAndRole).not.toHaveBeenCalled();
    expect(saveExtractedProfile).not.toHaveBeenCalled();
    expect(p.company).toBe("Acme");
    expect(p.phones).toHaveLength(1);
  });

  it("signature without phones -> stored signature phones kept", async () => {
    bodies("Hi\n--\nMario Rossi\nAcme Srl");
    vi.mocked(getContactByEmail).mockResolvedValue(
      row({ phones: '[{"value":"+39 333 1234567","type":"work","source":"signature"}]' }),
    );
    await refreshContactProfile("mario@acme.it", "Mario");
    for (const c of vi.mocked(saveExtractedProfile).mock.calls) expect(c[1].phones).toBeUndefined();
  });

  it("AI returns nulls -> stored company kept, only the hash written", async () => {
    vi.mocked(getContactByEmail).mockResolvedValue(row({ company: "Acme" }));
    vi.mocked(extractCompanyAndRole).mockResolvedValue({ company: null, jobTitle: null });
    await refreshContactProfile("mario@acme.it", "Mario");
    const last = vi.mocked(saveExtractedProfile).mock.calls.at(-1)!;
    expect(last[1]).toEqual({});
    expect(typeof last[2]).toBe("string");
  });

  it("company from Google + AI returns another company -> stored kept", async () => {
    vi.mocked(getContactByEmail).mockResolvedValue(
      row({ company: "Acme Google", google_fields: '["company"]' }),
    );
    vi.mocked(extractCompanyAndRole).mockResolvedValue({ company: "Other Srl", jobTitle: "CTO" });
    await refreshContactProfile("mario@acme.it", "Mario");
    const last = vi.mocked(saveExtractedProfile).mock.calls.at(-1)!;
    expect("company" in last[1]).toBe(false);
    expect(last[1].jobTitle).toBe("CTO");
  });

  it("company and role both from Google -> AI skipped, hash saved", async () => {
    vi.mocked(getContactByEmail).mockResolvedValue(
      row({ google_fields: '["company","job_title"]' }),
    );
    await refreshContactProfile("mario@acme.it", "Mario");
    expect(extractCompanyAndRole).not.toHaveBeenCalled();
    expect(typeof vi.mocked(saveExtractedProfile).mock.calls.at(-1)![2]).toBe("string");
  });

  it("AI-derived company + new signature -> updated to the new company", async () => {
    vi.mocked(getContactByEmail).mockResolvedValue(
      row({ company: "Old Srl", job_title: "Intern", extracted_sig_hash: "deadbeef" }),
    );
    vi.mocked(extractCompanyAndRole).mockResolvedValue({ company: "Acme", jobTitle: "Sales Manager" });
    await refreshContactProfile("mario@acme.it", "Mario");
    const last = vi.mocked(saveExtractedProfile).mock.calls.at(-1)!;
    expect(last[1]).toEqual({ company: "Acme", jobTitle: "Sales Manager" });
  });

  it("no row and nothing found -> no row created, AI not called again for the same block", async () => {
    const email = addr();
    bodies("Thanks\n--\nThe Team");
    vi.mocked(getContactByEmail).mockResolvedValue(null);
    vi.mocked(extractCompanyAndRole).mockResolvedValue({ company: null, jobTitle: null });
    await refreshContactProfile(email, null);
    expect(ensureContactRow).not.toHaveBeenCalled();
    expect(saveExtractedProfile).not.toHaveBeenCalled();
    await refreshContactProfile(email, null);
    expect(extractCompanyAndRole).toHaveBeenCalledTimes(1);
  });

  it("no row and data found -> row created with the name", async () => {
    const email = addr();
    vi.mocked(getContactByEmail).mockResolvedValue(null);
    await refreshContactProfile(email, "Mario");
    expect(ensureContactRow).toHaveBeenCalledWith(email, "Mario");
    expect(saveExtractedProfile).toHaveBeenCalled();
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
    expect(sql).toContain("SELECT account_id, id, date FROM messages WHERE LOWER(from_address) = $1");
    expect(sql).toContain("LIMIT 20");
    expect(sql).not.toMatch(/body_|is_draft|is_trashed|imap_folder|gmail_label_ids/);
    expect(String(select.mock.calls[1][0])).toContain("is_trashed = 0");
  });

  it("never rejects when the row read throws", async () => {
    vi.mocked(getContactByEmail).mockRejectedValue(new Error("db"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const p = await refreshContactProfile("mario@acme.it", "Mario");
    expect(p.phones).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
