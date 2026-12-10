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
    expect(out[0].mimeType).toBe("application/octet-stream");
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
    expect(out[0].filename).toBe("invite.ics");
  });

  it("keeps a non-inline calendar part that has no filename", async () => {
    getAttachmentsForMessage.mockResolvedValue([att({ mime_type: "text/calendar", is_inline: 0, filename: null })]);
    const out = await fetchForwardAttachments("acc", "m1");
    expect(out.map((a) => a.filename)).toEqual(["invite.ics"]);
  });

  it("gives a calendar file an .ics name when the sync stored the 'attachment' placeholder", async () => {
    // Outlook invites carry the iCalendar as an UNNAMED text/calendar part; the
    // Rust sync stores it as "attachment". Sent as application/octet-stream with
    // that name, the recipient got a file with no extension and no type: Outlook
    // could neither open nor save it (2026-12-10).
    getAttachmentsForMessage.mockResolvedValue([
      att({ mime_type: "text/calendar", is_inline: 0, filename: "attachment" }),
    ]);
    const out = await fetchForwardAttachments("acc", "m1");
    expect(out.map((a) => a.filename)).toEqual(["invite.ics"]);
  });

  it("adds .ics to a calendar file named without the extension, keeps a real .ics name", async () => {
    getAttachmentsForMessage.mockResolvedValue([
      att({ mime_type: "text/calendar", is_inline: 0, filename: "Riunione", imap_part_id: "2" }),
      att({ mime_type: "application/ics", is_inline: 0, filename: "Pièce jointe.ics", imap_part_id: "3" }),
    ]);
    const out = await fetchForwardAttachments("acc", "m1");
    expect(out.map((a) => a.filename).sort()).toEqual(["Pièce jointe.ics", "Riunione.ics"]);
  });

  it("forwards calendar files as a generic attachment, never as text/calendar", async () => {
    // Exchange (via DavMail) turns any outgoing text/calendar REQUEST into a real
    // meeting request in the ORGANIZER's name: it reached the forwarder's own
    // Inbox "from" the organiser and renamed the meeting "Fwd: …" in the calendar.
    getAttachmentsForMessage.mockResolvedValue([
      att({ mime_type: "text/calendar", is_inline: 0, filename: "invite.ics" }),
      att({ mime_type: "application/ics", is_inline: 0, filename: "other.ics", imap_part_id: "3" }),
      att({ mime_type: "application/pdf", is_inline: 0, filename: "a.pdf", imap_part_id: "4" }),
    ]);
    const out = await fetchForwardAttachments("acc", "m1");
    const byName = Object.fromEntries(out.map((a) => [a.filename, a.mimeType]));
    expect(byName).toEqual({
      "invite.ics": "application/octet-stream",
      "other.ics": "application/octet-stream",
      "a.pdf": "application/pdf",
    });
  });
});
