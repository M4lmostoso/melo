import { describe, it, expect, vi, beforeEach } from "vitest";

// Minimal in-memory stand-in for local_drafts (id → { account_id, attachments }).
const table = new Map<string, { account_id: string; attachments: string }>();
const execute = vi.fn(async (sql: string, params: unknown[] = []) => {
  if (sql.startsWith("DELETE FROM local_drafts WHERE id")) {
    table.delete(params[0] as string);
  } else if (sql.includes("INSERT INTO local_drafts")) {
    table.set(params[0] as string, { account_id: params[1] as string, attachments: params[2] as string });
  }
  return { rowsAffected: 1 };
});
const select = vi.fn(async (_sql: string, params: unknown[] = []) => {
  const row = table.get(params[0] as string);
  return row && row.account_id === params[1] ? [{ attachments: row.attachments }] : [];
});
vi.mock("./connection", () => ({ getDb: vi.fn(async () => ({ execute, select })) }));

import { saveDraftAttachments, getDraftAttachments, deleteDraftAttachments } from "./draftAttachments";

const pdf = { id: "a1", filename: "offerta.pdf", mimeType: "application/pdf", size: 1234, content: "JVBERi0x" };

describe("draftAttachments", () => {
  beforeEach(() => {
    table.clear();
    vi.clearAllMocks();
  });

  it("round-trips a draft's attachments with their content", async () => {
    await saveDraftAttachments("acc-1", "draft-uuid", [pdf]);
    const loaded = await getDraftAttachments("acc-1", "draft-uuid");
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({
      filename: "offerta.pdf",
      mimeType: "application/pdf",
      size: 1234,
      content: "JVBERi0x",
    });
    // Fresh composer ids, never the stale ones of the previous session.
    expect(loaded[0]!.id).not.toBe("a1");
  });

  it("clears the cache when the draft no longer has attachments", async () => {
    await saveDraftAttachments("acc-1", "draft-uuid", [pdf]);
    await saveDraftAttachments("acc-1", "draft-uuid", []);
    expect(await getDraftAttachments("acc-1", "draft-uuid")).toEqual([]);
  });

  it("does not hand one account's attachments to another", async () => {
    await saveDraftAttachments("acc-1", "draft-uuid", [pdf]);
    expect(await getDraftAttachments("acc-2", "draft-uuid")).toEqual([]);
  });

  it("returns nothing for a corrupt cache entry", async () => {
    table.set("draft-uuid", { account_id: "acc-1", attachments: "{not json" });
    expect(await getDraftAttachments("acc-1", "draft-uuid")).toEqual([]);
  });

  it("deletes the entries of the given drafts", async () => {
    await saveDraftAttachments("acc-1", "d1", [pdf]);
    await saveDraftAttachments("acc-1", "d2", [pdf]);
    await deleteDraftAttachments(["d1"]);
    expect(await getDraftAttachments("acc-1", "d1")).toEqual([]);
    expect(await getDraftAttachments("acc-1", "d2")).toHaveLength(1);
  });
});
