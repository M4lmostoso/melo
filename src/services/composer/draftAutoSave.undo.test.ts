import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useComposerStore } from "@/stores/composerStore";
import { startAutoSave, stopAutoSave, startDiscard, saveLocalAfterUndo } from "./draftAutoSave";
import { saveDraftAttachments } from "@/services/db/draftAttachments";
import { upsertMessage } from "@/services/db/messages";
// Pre-load modules saveLocal() imports dynamically (see draftAutoSave.killInFlight.test.ts).
import "@/services/email/providerFactory";
import "@/services/db/messages";
import "@/services/db/threads";
import "@/services/db/connection";
import "@/services/db/draftAttachments";

vi.mock("@/services/email/providerFactory", () => ({
  getEmailProvider: vi.fn().mockResolvedValue({ createDraft: vi.fn(), updateDraft: vi.fn() }),
}));
vi.mock("@/services/db/draftAttachments", () => ({
  saveDraftAttachments: vi.fn().mockResolvedValue(undefined),
  deleteDraftAttachments: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/emailActions", () => ({
  tombstoneImapDraft: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn().mockResolvedValue(null),
  setSetting: vi.fn().mockResolvedValue(undefined),
  deleteSetting: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/db/messages", () => ({
  upsertMessage: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/db/threads", () => ({
  upsertThread: vi.fn().mockResolvedValue(undefined),
  getThreadLabelIds: vi.fn().mockResolvedValue([]),
  setThreadLabels: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/db/connection", () => ({
  getDb: vi.fn().mockResolvedValue({
    execute: vi.fn().mockResolvedValue(undefined),
    select: vi.fn().mockResolvedValue([]),
  }),
}));

import { createMockAccountStoreState } from "@/test/mocks";

vi.mock("@/stores/accountStore", () => ({
  useAccountStore: {
    getState: () =>
      createMockAccountStoreState({
        accounts: [{ id: "account-1", email: "test@example.com", provider: "imap" }],
      }),
  },
}));

const attachment = {
  id: "att-1",
  filename: "contratto.pdf",
  mimeType: "application/pdf",
  size: 42,
  content: "JVBERi0x",
};

describe("draftAutoSave — undo send keeps the attachments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    useComposerStore.setState({
      isOpen: true,
      mode: "new",
      to: ["recipient@example.com"],
      cc: [],
      bcc: [],
      subject: "Con allegato",
      bodyHtml: "<p>Ciao</p>",
      threadId: null,
      inReplyToMessageId: null,
      showCcBcc: false,
      draftId: null,
      localDraftId: "local-uuid-1",
      undoSendTimer: null,
      undoSendVisible: false,
      attachments: [],
      lastSavedAt: null,
      isSaving: false,
      isSending: false,
      signatureHtml: "",
      signatureId: null,
    });
  });

  afterEach(() => {
    stopAutoSave();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("writes the attachments next to the local draft row on the regular local save", async () => {
    startAutoSave("account-1");
    await vi.advanceTimersByTimeAsync(2500); // past the open cooldown
    useComposerStore.getState().addAttachment(attachment);
    await vi.advanceTimersByTimeAsync(3500);

    expect(saveDraftAttachments).toHaveBeenCalledWith("account-1", "local-uuid-1", [attachment]);
  });

  it("saves the draft with its attachments after an undo, even when Send stopped autosave first", async () => {
    startAutoSave("account-1");
    // Attach and press Send before the 3s local debounce fires: Send calls
    // startDiscard(), so no autosave ever wrote the attachment.
    useComposerStore.getState().addAttachment(attachment);
    startDiscard();
    await vi.advanceTimersByTimeAsync(20000);
    expect(saveDraftAttachments).not.toHaveBeenCalled();

    // Undo: the draft goes back to Drafts — with the attachment.
    await saveLocalAfterUndo();

    expect(upsertMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: "local-uuid-1", isDraft: true }),
    );
    expect(saveDraftAttachments).toHaveBeenCalledWith("account-1", "local-uuid-1", [attachment]);
  });
});
