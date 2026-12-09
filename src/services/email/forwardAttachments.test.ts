import { describe, it, expect, vi, beforeEach } from "vitest";
import type { DbAttachment } from "../db/attachments";

const getAttachmentsForMessage = vi.fn();
const fetchAttachment = vi.fn();
vi.mock("../db/attachments", () => ({ getAttachmentsForMessage: (...a: unknown[]) => getAttachmentsForMessage(...a) }));
vi.mock("./providerFactory", () => ({ getEmailProvider: async () => ({ fetchAttachment }) }));

import { fetchForwardAttachments } from "./forwardAttachments";

function att(over: Partial<DbAttachment>): DbAttachment {
  return {
    id: crypto.randomUUID(), message_id: "m1", account_id: "acc", filename: null, mime_type: null,
    size: 10, gmail_attachment_id: null, imap_part_id: "2", content_id: null, is_inline: 0, local_path: null,
    ...over,
  } as DbAttachment;
}

describe("fetchForwardAttachments", () => {
  beforeEach(() => {
    getAttachmentsForMessage.mockReset();
    fetchAttachment.mockReset().mockResolvedValue({ data: "QkVHSU4=" });
  });

  it("includes an inline text/calendar part, named invite.ics when it has no filename", async () => {
    getAttachmentsForMessage.mockResolvedValue([att({ mime_type: "text/calendar", is_inline: 1, filename: null })]);
    const out = await fetchForwardAttachments("acc", "m1");
    expect(out).toHaveLength(1);
    expect(out[0].filename).toBe("invite.ics");
    expect(out[0].mimeType).toBe("text/calendar");
  });

  it("still excludes other inline parts", async () => {
    getAttachmentsForMessage.mockResolvedValue([
      att({ mime_type: "image/png", is_inline: 1, filename: "logo.png" }),
      att({ mime_type: "application/pdf", is_inline: 0, filename: "a.pdf" }),
    ]);
    const out = await fetchForwardAttachments("acc", "m1");
    expect(out.map((a) => a.filename)).toEqual(["a.pdf"]);
  });

  it("skips the inline calendar copy when a named .ics is already attached", async () => {
    getAttachmentsForMessage.mockResolvedValue([
      att({ mime_type: "application/ics", is_inline: 0, filename: "invite.ics" }),
      att({ mime_type: "text/calendar", is_inline: 1, filename: "attachment" }),
    ]);
    const out = await fetchForwardAttachments("acc", "m1");
    expect(out).toHaveLength(1);
    expect(out[0].mimeType).toBe("application/ics");
  });

  it("keeps a non-inline calendar part that has no filename", async () => {
    getAttachmentsForMessage.mockResolvedValue([att({ mime_type: "text/calendar", is_inline: 0, filename: null })]);
    const out = await fetchForwardAttachments("acc", "m1");
    expect(out.map((a) => a.filename)).toEqual(["invite.ics"]);
  });
});
