import { describe, it, expect, vi, beforeEach } from "vitest";

const getMessagesForThread = vi.fn();
vi.mock("@/services/db/messages", () => ({ getMessagesForThread: (...a: unknown[]) => getMessagesForThread(...a) }));

import { useComposerStore } from "@/stores/composerStore";
import { openForwardComposer } from "./openForward";

const msg = (id: string, over: Record<string, unknown> = {}) => ({
  id, from_name: "Org", from_address: "org@x.it", date: 1765000000000, subject: "Riunione budget",
  to_addresses: "me@x.it", body_html: `<p>${id}</p>`, body_text: null, message_id_header: `<${id}@x.it>`, ...over,
});

describe("openForwardComposer", () => {
  const openComposer = vi.fn();
  beforeEach(() => {
    openComposer.mockReset();
    useComposerStore.setState({ openComposer });
    getMessagesForThread.mockReset().mockResolvedValue([msg("m1"), msg("m2"), msg("m3")]);
  });

  it("opens the composer in forward mode on the given account with forwardSourceMessageId", async () => {
    const ok = await openForwardComposer("mail-acc", "t1", "m2");
    expect(ok).toBe(true);
    // includeTrashed: an accepted invite usually sits in Trash
    expect(getMessagesForThread).toHaveBeenCalledWith("mail-acc", "t1", true);
    const opts = openComposer.mock.calls[0][0];
    expect(opts).toMatchObject({
      mode: "forward", to: [], accountId: "mail-acc", threadId: "t1",
      forwardSourceMessageId: "m2", inReplyToMessageId: "<m2@x.it>",
    });
    expect(opts.quotedHtml).toContain("<p>m2</p>");
    expect(opts.quotedHtml).not.toContain("<p>m3</p>");
  });

  it('uses "Fwd: <subject>" as subject', async () => {
    await openForwardComposer("mail-acc", "t1", "m2");
    expect(openComposer.mock.calls[0][0].subject).toBe("Fwd: Riunione budget");
  });

  it("returns false and opens nothing when the message is gone", async () => {
    expect(await openForwardComposer("mail-acc", "t1", "missing")).toBe(false);
    expect(openComposer).not.toHaveBeenCalled();
  });
});
