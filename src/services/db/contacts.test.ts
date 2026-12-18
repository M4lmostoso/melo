import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return {
    ...actual,
    getDb: vi.fn(),
  };
});

import { getDb } from "@/services/db/connection";
import {
  getAllContacts, updateContact, deleteContact,
  updateContactNotes, getAttachmentsFromContact,
  getContactsFromSameDomain, getLatestAuthResult,
  applyContactNames, mergePhones, importContact, toContactProfile, ensureContactRow,
  saveExtractedProfile, saveManualProfileField, searchContactAttachments,
  getAllContactsFromSameDomain, searchContacts,
  type DbContact,
} from "./contacts";
import { createMockDb } from "@/test/mocks";

const mockDb = createMockDb();

describe("contacts service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDb).mockResolvedValue(mockDb as unknown as Awaited<ReturnType<typeof getDb>>);
  });

  describe("applyContactNames", () => {
    it("replaces the header name with the stored contact name", async () => {
      mockDb.select.mockResolvedValueOnce([
        { email: "mario@x.it", display_name: "Mario Rossi" },
      ]);
      const out = await applyContactNames([
        '"ROSSI Mario (EXT)" <Mario@x.it>',
        "Anna <anna@y.it>",
        "bare@z.it",
      ]);
      expect(out).toEqual(["Mario Rossi <Mario@x.it>", "Anna <anna@y.it>", "bare@z.it"]);
      expect(mockDb.select).toHaveBeenCalledWith(
        expect.stringContaining("FROM contacts"),
        ["mario@x.it", "anna@y.it", "bare@z.it"],
      );
    });

    it("adds the stored name to a bare address and quotes specials", async () => {
      mockDb.select.mockResolvedValueOnce([
        { email: "b@suez.com", display_name: "Melki, Benjamin" },
      ]);
      expect(await applyContactNames(["b@suez.com"])).toEqual([
        '"Melki, Benjamin" <b@suez.com>',
      ]);
    });

    it("keeps the input unchanged when the lookup fails", async () => {
      mockDb.select.mockRejectedValueOnce(new Error("db locked"));
      const input = ["Anna <anna@y.it>"];
      expect(await applyContactNames(input)).toEqual(input);
    });

    it("skips the query for an empty list", async () => {
      expect(await applyContactNames([])).toEqual([]);
      expect(mockDb.select).not.toHaveBeenCalled();
    });
  });

  describe("searchContacts", () => {
    it("keeps the messages lookups on idx_messages_from_lower (no affinity on c.email)", async () => {
      mockDb.select.mockResolvedValueOnce([]);
      await searchContacts("ma", 5);
      const sql = mockDb.select.mock.calls[0]![0] as string;
      expect(sql).not.toMatch(/LOWER\(from_address\) = c\.email/);
      expect(sql.match(/LOWER\(from_address\) = \+c\.email/g)).toHaveLength(3);
      expect(mockDb.select.mock.calls[0]![1]).toEqual(["%ma%", 5]);
    });
  });

  describe("getAllContacts", () => {
    it("calls db.select with correct SQL and default params", async () => {
      await getAllContacts();

      expect(mockDb.select).toHaveBeenCalledWith(
        expect.stringContaining("SELECT * FROM contacts"),
        [10000, 0],
      );
    });

    it("passes limit and offset params", async () => {
      await getAllContacts(100, 50);

      expect(mockDb.select).toHaveBeenCalledWith(
        expect.stringContaining("LIMIT $1 OFFSET $2"),
        [100, 50],
      );
    });
  });

  describe("updateContact", () => {
    it("calls db.execute with correct SQL params", async () => {
      await updateContact("contact-123", "John Doe");

      expect(mockDb.execute).toHaveBeenCalledWith(
        expect.stringContaining("UPDATE contacts SET display_name = $1"),
        ["John Doe", "contact-123"],
      );
    });
  });

  describe("deleteContact", () => {
    it("calls db.execute with correct SQL and id", async () => {
      await deleteContact("contact-456");

      expect(mockDb.execute).toHaveBeenCalledWith(
        "DELETE FROM contacts WHERE id = $1",
        ["contact-456"],
      );
    });
  });

  describe("updateContactNotes", () => {
    it("calls db.execute with correct SQL and normalized email", async () => {
      await updateContactNotes("John@Example.COM", "Great client");

      expect(mockDb.execute).toHaveBeenCalledWith(
        expect.stringContaining("UPDATE contacts SET notes = $1"),
        ["Great client", "john@example.com"],
      );
    });

    it("stores null for empty notes", async () => {
      await updateContactNotes("user@test.com", "");

      expect(mockDb.execute).toHaveBeenCalledWith(
        expect.stringContaining("UPDATE contacts SET notes = $1"),
        [null, "user@test.com"],
      );
    });
  });

  describe("getAttachmentsFromContact", () => {
    it("queries with correct JOIN and default limit", async () => {
      await getAttachmentsFromContact("sender@test.com");

      expect(mockDb.select).toHaveBeenCalledWith(
        expect.stringContaining("FROM attachments a"),
        ["sender@test.com", 20],
      );
      expect(mockDb.select).toHaveBeenCalledWith(
        expect.stringContaining("a.is_inline = 0"),
        expect.any(Array),
      );
    });

    it("passes custom limit", async () => {
      await getAttachmentsFromContact("sender@test.com", 10);

      expect(mockDb.select).toHaveBeenCalledWith(
        expect.any(String),
        ["sender@test.com", 10],
      );
    });
  });

  describe("getContactsFromSameDomain", () => {
    it("queries contacts with same domain", async () => {
      await getContactsFromSameDomain("alice@company.com");

      expect(mockDb.select).toHaveBeenCalledWith(
        expect.stringContaining("LIKE $1"),
        ["%@company.com", "alice@company.com", 5],
      );
    });

    it("returns empty array for public domains", async () => {
      const result = await getContactsFromSameDomain("user@gmail.com");

      expect(result).toEqual([]);
      expect(mockDb.select).not.toHaveBeenCalled();
    });

    it("returns empty array for email without @", async () => {
      const result = await getContactsFromSameDomain("invalid-email");

      expect(result).toEqual([]);
      expect(mockDb.select).not.toHaveBeenCalled();
    });
  });

  describe("getLatestAuthResult", () => {
    it("queries most recent auth_results", async () => {
      mockDb.select.mockResolvedValueOnce([{ auth_results: '{"aggregate":"pass"}' }]);

      const result = await getLatestAuthResult("sender@test.com");

      expect(result).toBe('{"aggregate":"pass"}');
      expect(mockDb.select).toHaveBeenCalledWith(
        expect.stringContaining("auth_results FROM messages"),
        ["sender@test.com"],
      );
    });

    it("returns null when no results", async () => {
      mockDb.select.mockResolvedValueOnce([]);

      const result = await getLatestAuthResult("unknown@test.com");

      expect(result).toBeNull();
    });
  });

  describe("contact profile layer", () => {
    const row = (o: Partial<DbContact> = {}): DbContact => ({
      id: "c1", email: "a@x.it", display_name: null, avatar_url: null,
      frequency: 3, last_contacted_at: null, notes: null,
      company: null, job_title: null, phones: null, manual_fields: null, google_fields: null,
      extracted_sig_hash: null, extracted_at: null, ...o,
    });

    it("mergePhones keeps manual, replaces same-source entries, dedups by digits", () => {
      const out = mergePhones(
        [
          { value: "+39 333 111 2222", type: "mobile", source: "manual" },
          { value: "02 1234567", type: "work", source: "signature" },
          { value: "+1 555 000 1111", type: null, source: "google" },
        ],
        [
          { value: "02-7654321", type: "work", source: "signature" },
          { value: "+39 333 1112222", type: "mobile", source: "signature" },
        ],
        "signature",
      );
      expect(out.map((p) => p.value)).toEqual([
        "+39 333 111 2222", "+1 555 000 1111", "02-7654321",
      ]);
    });

    it("toContactProfile tolerates bad JSON", () => {
      const p = toContactProfile(row({ phones: "not json", manual_fields: "{" }));
      expect(p.phones).toEqual([]);
      expect(p.manualFields).toEqual([]);
    });

    it("toContactProfile drops malformed phones and unknown manual fields", () => {
      const p = toContactProfile(row({
        phones: '[{"value":"+39 1234567","type":null,"source":"manual"},"x",null,{"value":5},{"type":"work"}]',
        manual_fields: '["company","bogus",3,"phones"]',
      }));
      expect(p.phones.map((x) => x.value)).toEqual(["+39 1234567"]);
      expect(p.manualFields).toEqual(["company", "phones"]);
    });

    it("importContact keeps a manually typed display name", async () => {
      await importContact("a@x.it", "Google Name");
      const [sql] = mockDb.execute.mock.calls[0] as [string];
      expect(sql).toMatch(/display_name = CASE WHEN COALESCE\(manual_fields, ''\) LIKE '%"display_name"%'\s+THEN display_name ELSE COALESCE\(\$3, display_name\) END/);
    });

    it("importContact records the fields Google wrote in google_fields", async () => {
      mockDb.select.mockResolvedValue([row({ manual_fields: '["job_title"]' })]);
      await importContact("a@x.it", "A", { company: "Acme", jobTitle: "CEO" });
      const g = mockDb.execute.mock.calls.find((c) => String(c[0]).includes("google_fields"));
      expect(g).toBeDefined();
      expect((g![1] as unknown[])[0]).toBe('["company"]');
      mockDb.select.mockReset();
    });

    it("importContact leaves google_fields alone when nothing new was written", async () => {
      mockDb.select.mockResolvedValue([row({ google_fields: '["company"]' })]);
      await importContact("a@x.it", "A", { company: "Acme" });
      expect(mockDb.execute.mock.calls.some((c) => String(c[0]).includes("google_fields"))).toBe(false);
      mockDb.select.mockReset();
    });

    it("toContactProfile parses valid JSON", () => {
      const p = toContactProfile(row({
        company: "Acme", phones: '[{"value":"1","type":null,"source":"manual"}]',
        manual_fields: '["company"]',
      }));
      expect(p.company).toBe("Acme");
      expect(p.phones).toHaveLength(1);
      expect(p.manualFields).toEqual(["company"]);
    });

    it("ensureContactRow inserts when missing, without touching frequency of existing", async () => {
      mockDb.select.mockResolvedValueOnce([]).mockResolvedValueOnce([row()]);
      await ensureContactRow("A@X.it", "A");
      const sqls = mockDb.execute.mock.calls.map((c) => String(c[0]));
      expect(sqls.some((q) => q.includes("INSERT"))).toBe(true);
      expect(sqls.some((q) => q.includes("frequency"))).toBe(false);

      mockDb.execute.mockClear();
      mockDb.select.mockResolvedValueOnce([row()]);
      const c = await ensureContactRow("a@x.it", "A");
      expect(c.id).toBe("c1");
      expect(mockDb.execute).not.toHaveBeenCalled();
    });

    it("saveExtractedProfile skips manual fields", async () => {
      mockDb.select.mockResolvedValueOnce([row({ manual_fields: '["company"]' })]);
      await saveExtractedProfile("a@x.it", { company: "Acme", jobTitle: "CEO" }, "h1");
      const [sql, params] = mockDb.execute.mock.calls[0] as [string, unknown[]];
      expect(sql).not.toContain("company");
      expect(sql).toContain("job_title");
      expect(sql).toContain("extracted_sig_hash");
      expect(params).toContain("CEO");
      expect(params).not.toContain("Acme");
    });

    it("saveExtractedProfile leaves hash alone when sigHash is null", async () => {
      mockDb.select.mockResolvedValueOnce([row()]);
      await saveExtractedProfile("a@x.it", { company: "Acme" }, null);
      const [sql] = mockDb.execute.mock.calls[0] as [string];
      expect(sql).not.toContain("extracted_sig_hash");
    });

    it("saveManualProfileField writes value and registers the field", async () => {
      mockDb.select.mockResolvedValueOnce([row({ manual_fields: '["company"]' })]);
      await saveManualProfileField("a@x.it", "job_title", "CTO");
      const [sql, params] = mockDb.execute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("job_title = $");
      expect(sql).toContain("manual_fields");
      expect(params).toContain("CTO");
      expect(params).toContain('["company","job_title"]');
    });

    it("searchContactAttachments escapes % and _", async () => {
      await searchContactAttachments("a@x.it", "50%_x");
      const [sql, params] = mockDb.select.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("ESCAPE");
      expect(params).toEqual(["a@x.it", "%50\\%\\_x%", 100]);
    });

    it("getAllContactsFromSameDomain returns [] for public domains", async () => {
      expect(await getAllContactsFromSameDomain("a@gmail.com")).toEqual([]);
      expect(mockDb.select).not.toHaveBeenCalled();
    });
  });
});
