import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { AttachmentLibrary } from "./AttachmentLibrary";
import type { AttachmentWithContext, AttachmentSender } from "@/services/db/attachments";

// Mock dependencies
vi.mock("@/stores/accountStore", () => ({
  useAccountStore: vi.fn(
    (
      selector: (s: {
        accounts: { id: string; includeInGlobal: boolean; color: string | null; label: string | null; displayName: string | null; email: string }[];
        activeAccountId: string | null;
      }) => unknown,
    ) =>
      selector({
        accounts: [
          { id: "acc-1", includeInGlobal: true, color: null, label: null, displayName: "Acc One", email: "one@example.com" },
        ],
        activeAccountId: "acc-1",
      }),
  ),
}));

vi.mock("@/services/db/attachments", () => ({
  ATTACHMENT_PAGE_SIZE: 200,
  searchAttachments: vi.fn(() => Promise.resolve([])),
  countAttachments: vi.fn(() => Promise.resolve(0)),
  getAttachmentSenders: vi.fn(() => Promise.resolve([])),
  getAttachmentSendersForAccounts: vi.fn(() => Promise.resolve([])),
}));

vi.mock("@/services/email/providerFactory", () => ({
  getEmailProvider: vi.fn(),
}));

vi.mock("@/components/email/AttachmentList", () => ({
  AttachmentPreview: vi.fn(() => null),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tauri-apps/plugin-fs")>();
  return { ...actual, writeFile: vi.fn() };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("@/router/navigate", () => ({
  navigateToLabel: vi.fn(),
}));

import {
  searchAttachments,
  countAttachments,
  getAttachmentSenders,
  getAttachmentSendersForAccounts,
} from "@/services/db/attachments";
import { useAccountStore } from "@/stores/accountStore";

const mockAttachments: AttachmentWithContext[] = [
  {
    id: "att-1",
    message_id: "msg-1",
    account_id: "acc-1",
    filename: "report.pdf",
    mime_type: "application/pdf",
    size: 2_000_000,
    gmail_attachment_id: "gid-1",
    content_id: null,
    is_inline: 0,
    local_path: null,
    from_address: "alice@example.com",
    from_name: "Alice",
    date: Date.now() - 3600000,
    subject: "Q4 Report",
    thread_id: "thread-1",
  },
  {
    id: "att-2",
    message_id: "msg-2",
    account_id: "acc-1",
    filename: "photo.png",
    mime_type: "image/png",
    size: 500_000,
    gmail_attachment_id: "gid-2",
    content_id: null,
    is_inline: 0,
    local_path: null,
    from_address: "bob@example.com",
    from_name: "Bob",
    date: Date.now() - 86400000,
    subject: "Photos",
    thread_id: "thread-2",
  },
];

const mockSenders: AttachmentSender[] = [
  { from_address: "alice@example.com", from_name: "Alice", count: 3 },
  { from_address: "bob@example.com", from_name: "Bob", count: 1 },
];

describe("AttachmentLibrary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders empty state when no attachments", async () => {
    vi.mocked(searchAttachments).mockResolvedValue([]);
    vi.mocked(countAttachments).mockResolvedValue(0);
    vi.mocked(getAttachmentSenders).mockResolvedValue([]);

    render(<AttachmentLibrary />);

    expect(await screen.findByText("No attachments found")).toBeInTheDocument();
  });

  it("renders attachments in grid view", async () => {
    vi.mocked(searchAttachments).mockResolvedValue(mockAttachments);
    vi.mocked(countAttachments).mockResolvedValue(mockAttachments.length);
    vi.mocked(getAttachmentSenders).mockResolvedValue(mockSenders);

    render(<AttachmentLibrary />);

    expect(await screen.findByText("report.pdf")).toBeInTheDocument();
    expect(screen.getByText("photo.png")).toBeInTheDocument();
  });

  it("switches to list view", async () => {
    vi.mocked(searchAttachments).mockResolvedValue(mockAttachments);
    vi.mocked(countAttachments).mockResolvedValue(mockAttachments.length);
    vi.mocked(getAttachmentSenders).mockResolvedValue(mockSenders);

    render(<AttachmentLibrary />);
    await screen.findByText("report.pdf");

    fireEvent.click(screen.getByTitle("List view"));

    expect(screen.getByText("report.pdf")).toBeInTheDocument();
  });

  it("runs the search in the DB across the whole archive", async () => {
    vi.mocked(searchAttachments).mockResolvedValue(mockAttachments);
    vi.mocked(countAttachments).mockResolvedValue(mockAttachments.length);
    vi.mocked(getAttachmentSenders).mockResolvedValue(mockSenders);

    render(<AttachmentLibrary />);
    await screen.findByText("report.pdf");

    vi.mocked(searchAttachments).mockResolvedValue([mockAttachments[0]!]);
    vi.mocked(countAttachments).mockResolvedValue(1);
    fireEvent.change(screen.getByPlaceholderText("Search attachments..."), {
      target: { value: "report" },
    });

    await waitFor(() => expect(screen.queryByText("photo.png")).not.toBeInTheDocument());
    expect(screen.getByText("report.pdf")).toBeInTheDocument();
    expect(searchAttachments).toHaveBeenLastCalledWith(
      ["acc-1"], expect.objectContaining({ query: "report" }), 200, 0,
    );
  });

  it("hides signature images by default and shows them from the pill", async () => {
    vi.mocked(searchAttachments).mockResolvedValue(mockAttachments);
    vi.mocked(countAttachments).mockImplementation(async (_ids, f) =>
      f?.signatureImages === "only" ? 7 : mockAttachments.length,
    );
    vi.mocked(getAttachmentSenders).mockResolvedValue(mockSenders);

    render(<AttachmentLibrary />);
    await screen.findByText("report.pdf");
    expect(searchAttachments).toHaveBeenLastCalledWith(
      ["acc-1"], expect.objectContaining({ signatureImages: "hide" }), 200, 0,
    );

    fireEvent.click(await screen.findByText("Show signature images (7)"));

    await screen.findByText("Hide signature images (7)");
    expect(searchAttachments).toHaveBeenLastCalledWith(
      ["acc-1"], expect.objectContaining({ signatureImages: "show" }), 200, 0,
    );
  });

  it("leaves the pill out when no signature image matches", async () => {
    vi.mocked(searchAttachments).mockResolvedValue(mockAttachments);
    vi.mocked(countAttachments).mockResolvedValue(mockAttachments.length);
    vi.mocked(getAttachmentSenders).mockResolvedValue(mockSenders);
    vi.mocked(countAttachments).mockImplementation(async (_ids, f) =>
      f?.signatureImages === "only" ? 0 : mockAttachments.length,
    );

    render(<AttachmentLibrary />);
    await screen.findByText("report.pdf");
    expect(screen.queryByText(/signature images/)).not.toBeInTheDocument();
  });

  it("passes the type filter to the DB query", async () => {
    vi.mocked(searchAttachments).mockResolvedValue(mockAttachments);
    vi.mocked(countAttachments).mockResolvedValue(mockAttachments.length);
    vi.mocked(getAttachmentSenders).mockResolvedValue(mockSenders);

    render(<AttachmentLibrary />);
    await screen.findByText("report.pdf");

    vi.mocked(searchAttachments).mockResolvedValue([mockAttachments[1]!]);
    vi.mocked(countAttachments).mockResolvedValue(1);
    fireEvent.change(screen.getByDisplayValue("All types"), { target: { value: "images" } });

    await waitFor(() => expect(screen.queryByText("report.pdf")).not.toBeInTheDocument());
    expect(screen.getByText("photo.png")).toBeInTheDocument();
    expect(searchAttachments).toHaveBeenLastCalledWith(
      ["acc-1"], expect.objectContaining({ type: "images" }), 200, 0,
    );
  });

  it("loads the next page when more matches exist than are shown", async () => {
    vi.mocked(searchAttachments).mockResolvedValue([mockAttachments[0]!]);
    vi.mocked(countAttachments).mockResolvedValue(2);
    vi.mocked(getAttachmentSenders).mockResolvedValue(mockSenders);

    render(<AttachmentLibrary />);
    await screen.findByText("report.pdf");
    expect(screen.getByText("(2)")).toBeInTheDocument();

    vi.mocked(searchAttachments).mockResolvedValue([mockAttachments[1]!]);
    fireEvent.click(screen.getByText("Load more (1 of 2)"));

    expect(await screen.findByText("photo.png")).toBeInTheDocument();
    expect(searchAttachments).toHaveBeenLastCalledWith(["acc-1"], expect.any(Object), 200, 1);
    expect(screen.queryByText(/Load more/)).not.toBeInTheDocument();
  });

  it("shows correct count", async () => {
    vi.mocked(searchAttachments).mockResolvedValue(mockAttachments);
    vi.mocked(countAttachments).mockResolvedValue(mockAttachments.length);
    vi.mocked(getAttachmentSenders).mockResolvedValue(mockSenders);

    render(<AttachmentLibrary />);
    await screen.findByText("report.pdf");

    expect(screen.getByText("(2)")).toBeInTheDocument();
  });

  it("renders header with title", async () => {
    vi.mocked(searchAttachments).mockResolvedValue([]);
    vi.mocked(countAttachments).mockResolvedValue(0);
    vi.mocked(getAttachmentSenders).mockResolvedValue([]);

    render(<AttachmentLibrary />);

    expect(await screen.findByText("Attachments")).toBeInTheDocument();
  });

  it("loads attachments across all global accounts in unified view", async () => {
    // activeAccountId null = unified; two accounts included in global.
    vi.mocked(useAccountStore).mockImplementation((selector: (s: unknown) => unknown) =>
      selector({
        accounts: [
          { id: "acc-1", includeInGlobal: true, color: "#f00", label: "Work", displayName: null, email: "one@example.com" },
          { id: "acc-2", includeInGlobal: true, color: "#00f", label: "Personal", displayName: null, email: "two@example.com" },
        ],
        activeAccountId: null,
      }),
    );
    vi.mocked(searchAttachments).mockResolvedValue(mockAttachments);
    vi.mocked(countAttachments).mockResolvedValue(mockAttachments.length);
    vi.mocked(getAttachmentSendersForAccounts).mockResolvedValue(mockSenders);

    render(<AttachmentLibrary />);
    await screen.findByText("report.pdf");

    expect(searchAttachments).toHaveBeenCalledWith(["acc-1", "acc-2"], expect.any(Object), 200, 0);
    // Per-account subdivision filter is offered.
    expect(screen.getByText("All accounts")).toBeInTheDocument();
  });
});
