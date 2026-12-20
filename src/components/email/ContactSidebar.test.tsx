import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ContactSidebar } from "./ContactSidebar";
import threadViewSource from "./ThreadView.tsx?raw";
import type { DbContact, ContactAttachment, SameDomainContact } from "@/services/db/contacts";

const mockContact: DbContact = {
  id: "c-1",
  email: "alice@company.com",
  display_name: "Alice Smith",
  avatar_url: null,
  frequency: 10,
  last_contacted_at: Date.now(),
  notes: "Important client",
};

vi.mock("@/services/db/contacts", () => ({
  getContactByEmail: vi.fn(() => Promise.resolve(null)),
  getContactStats: vi.fn(() =>
    Promise.resolve({ emailCount: 5, firstEmail: 1700000000000, lastEmail: 1700100000000 }),
  ),
  getRecentThreadsWithContact: vi.fn(() => Promise.resolve([])),
  upsertContact: vi.fn(() => Promise.resolve()),
  updateContact: vi.fn(() => Promise.resolve()),
  updateContactNotes: vi.fn(() => Promise.resolve()),
  getAttachmentsFromContact: vi.fn(() => Promise.resolve([])),
  getAllContactsFromSameDomain: vi.fn(() => Promise.resolve([])),
  searchContactAttachments: vi.fn(() => Promise.resolve([])),
  toContactProfile: vi.fn((c: DbContact) => ({
    displayName: c.display_name ?? null, company: null, jobTitle: null, phones: [], manualFields: [],
  })),
  getLatestAuthResult: vi.fn(() => Promise.resolve(null)),
}));

vi.mock("@/services/contacts/contactProfile", () => ({
  refreshContactProfile: vi.fn(() => new Promise(() => {})),
}));

vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(() => Promise.resolve(null)),
  setSetting: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/services/attachments/previewWindow", () => ({
  openAttachmentPreviewWindow: vi.fn(() => true),
}));

vi.mock("@/services/db/attachments", () => ({
  getAttachmentById: vi.fn(() => Promise.resolve({ id: "att-1", filename: "report.pdf", mime_type: "application/pdf" })),
}));

vi.mock("@/components/email/AttachmentList", () => ({
  AttachmentPreview: () => <div>in-page-preview</div>,
}));

vi.mock("@/services/db/notificationVips", () => ({
  isVipSender: vi.fn(() => Promise.resolve(false)),
  addVipSender: vi.fn(() => Promise.resolve()),
  removeVipSender: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/services/contacts/gravatar", () => ({
  fetchAndCacheGravatarUrl: vi.fn(() => Promise.resolve(null)),
}));

vi.mock("@/services/db/threads", () => ({
  getThreadById: vi.fn(),
  getThreadLabelIds: vi.fn(),
}));

vi.mock("@/router/navigate", () => ({
  navigateToThread: vi.fn(),
}));

vi.mock("@/utils/fileTypeHelpers", () => ({
  formatFileSize: vi.fn((bytes: number) => `${bytes} B`),
  getFileKind: vi.fn(() => "generic"),
  getFileExtension: vi.fn(() => null),
}));

// Import mocked modules to configure per-test
import {
  getContactByEmail,
  getAttachmentsFromContact,
  getAllContactsFromSameDomain,
  getLatestAuthResult,
} from "@/services/db/contacts";
import { refreshContactProfile } from "@/services/contacts/contactProfile";
import { getSetting } from "@/services/db/settings";
import { openAttachmentPreviewWindow } from "@/services/attachments/previewWindow";
import { useUIStore } from "@/stores/uiStore";
import { isVipSender } from "@/services/db/notificationVips";

const defaultProps = {
  email: "alice@company.com",
  name: "Alice Smith",
  accountId: "acc-1",
  onClose: vi.fn(),
};

describe("ContactSidebar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getSetting).mockResolvedValue(null);
  });

  it("stays scrollable in the cards style (card overflow-hidden must not win)", async () => {
    const { container } = render(<ContactSidebar {...defaultProps} />);
    await waitFor(() => expect(screen.getByTitle("Send email")).toBeInTheDocument());
    const classes = container.firstElementChild!.className.split(/\s+/);
    expect(classes).toContain("overflow-y-auto");
    expect(classes).not.toContain("cards:overflow-hidden");
  });

  it("in the cards style the header card grows down to the cards when none is open", async () => {
    const { container } = render(<ContactSidebar {...defaultProps} />);
    await waitFor(() => expect(screen.getByTitle("Send email")).toBeInTheDocument());
    expect(container.firstElementChild!.className.split(/\s+/)).toContain("group/contact");
    expect(screen.getByTestId("contact-sidebar-header").className).toContain(
      "cards:group-has-[>[data-cards-spacer]]/contact:flex-1",
    );
  });

  it("renders quick action buttons (compose, copy, VIP)", async () => {
    render(<ContactSidebar {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTitle("Send email")).toBeInTheDocument();
      expect(screen.getByTitle("Copy email")).toBeInTheDocument();
      expect(screen.getByTitle("Mark as VIP")).toBeInTheDocument();
    });
  });

  it("shows 'Add to Contacts' when contact does not exist", async () => {
    vi.mocked(getContactByEmail).mockResolvedValueOnce(null);

    render(<ContactSidebar {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText("Add to Contacts")).toBeInTheDocument();
    });
  });

  it("shows 'Edit profile' when contact exists", async () => {
    vi.mocked(getContactByEmail).mockResolvedValueOnce(mockContact);

    render(<ContactSidebar {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTitle("Edit profile")).toBeInTheDocument();
    });
  });

  it("renders Notes section toggle when contact exists", async () => {
    vi.mocked(getContactByEmail).mockResolvedValueOnce(mockContact);

    render(<ContactSidebar {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText("Notes")).toBeInTheDocument();
    });

    // Notes textarea should not be visible initially
    expect(screen.queryByPlaceholderText("Add a note...")).not.toBeInTheDocument();

    // Click to expand
    fireEvent.click(screen.getByText("Notes"));

    expect(screen.getByPlaceholderText("Add a note...")).toBeInTheDocument();
  });

  it("renders attachments section when data present", async () => {
    const mockAttachments: ContactAttachment[] = [
      { id: "att-1", message_id: "m1", account_id: "acc-1", filename: "report.pdf", mime_type: "application/pdf", size: 1024, date: 1700000000000 },
    ];
    vi.mocked(getAttachmentsFromContact).mockResolvedValueOnce(mockAttachments);
    vi.mocked(getSetting).mockResolvedValue("files");

    render(<ContactSidebar {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText("Shared Files")).toBeInTheDocument();
      expect(screen.getByText("report.pdf")).toBeInTheDocument();
    });
  });

  it("renders same-domain contacts section when data present", async () => {
    const mockDomainContacts: SameDomainContact[] = [
      { email: "bob@company.com", display_name: "Bob Jones", avatar_url: null },
    ];
    vi.mocked(getAllContactsFromSameDomain).mockResolvedValueOnce(mockDomainContacts);
    vi.mocked(getSetting).mockResolvedValue("domain");

    render(<ContactSidebar {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText("Bob Jones")).toBeInTheDocument();
      expect(screen.getByText("bob@company.com")).toBeInTheDocument();
    });
  });

  it("renders AuthBadge next to name when auth results present", async () => {
    const authJson = JSON.stringify({
      spf: { result: "pass", detail: null },
      dkim: { result: "pass", detail: null },
      dmarc: { result: "pass", detail: null },
      aggregate: "pass",
    });
    vi.mocked(getLatestAuthResult).mockResolvedValueOnce(authJson);

    const { container } = render(<ContactSidebar {...defaultProps} />);

    await waitFor(() => {
      const badge = container.querySelector("[aria-label='Authentication passed']");
      expect(badge).toBeInTheDocument();
    });
  });

  it("shows VIP star as filled when sender is VIP", async () => {
    vi.mocked(isVipSender).mockResolvedValueOnce(true);

    render(<ContactSidebar {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByTitle("Remove VIP")).toBeInTheDocument();
    });
  });

  it("does not show Notes section when contact does not exist", async () => {
    vi.mocked(getContactByEmail).mockResolvedValueOnce(null);

    render(<ContactSidebar {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText("Add to Contacts")).toBeInTheDocument();
    });

    expect(screen.queryByText("Notes")).not.toBeInTheDocument();
  });

  it("clicking a colleague switches the sidebar to that contact", async () => {
    vi.mocked(getAllContactsFromSameDomain).mockResolvedValueOnce([
      { email: "bob@company.com", display_name: "Bob Jones", avatar_url: null },
    ]);
    vi.mocked(getSetting).mockResolvedValue("domain");
    const open = vi.spyOn(useUIStore.getState(), "openContactSidebar").mockImplementation(() => {});
    useUIStore.setState({ openContactSidebar: open });

    render(<ContactSidebar {...defaultProps} />);
    fireEvent.click(await screen.findByText("Bob Jones"));

    expect(open).toHaveBeenCalledWith("bob@company.com", "Bob Jones");
  });

  it("shows the refreshed role and company in the header", async () => {
    vi.mocked(refreshContactProfile).mockResolvedValueOnce({
      displayName: "Alice Smith", company: "Acme", jobTitle: "CTO", phones: [], manualFields: [],
    });

    render(<ContactSidebar {...defaultProps} />);

    expect(await screen.findByText("CTO · Acme")).toBeInTheDocument();
  });

  it("opens the preview window for a file, no modal when it succeeds", async () => {
    vi.mocked(getAttachmentsFromContact).mockResolvedValueOnce([
      { id: "att-1", message_id: "m1", account_id: "acc-1", filename: "report.pdf", mime_type: "application/pdf", size: 1, date: 1700000000000 },
    ]);
    vi.mocked(getSetting).mockResolvedValue("files");

    render(<ContactSidebar {...defaultProps} />);
    fireEvent.click(await screen.findByText("report.pdf"));

    await waitFor(() => expect(openAttachmentPreviewWindow).toHaveBeenCalled());
    expect(screen.queryByText("in-page-preview")).not.toBeInTheDocument();
  });

  it("falls back to the in-page preview when no window can open", async () => {
    vi.mocked(openAttachmentPreviewWindow).mockReturnValueOnce(false);
    vi.mocked(getAttachmentsFromContact).mockResolvedValueOnce([
      { id: "att-1", message_id: "m1", account_id: "acc-1", filename: "report.pdf", mime_type: "application/pdf", size: 1, date: 1700000000000 },
    ]);
    vi.mocked(getSetting).mockResolvedValue("files");

    render(<ContactSidebar {...defaultProps} />);
    fireEvent.click(await screen.findByText("report.pdf"));

    expect(await screen.findByText("in-page-preview")).toBeInTheDocument();
  });

  it("shows notes card and hides Add to Contacts once refresh creates the row", async () => {
    vi.mocked(getContactByEmail).mockResolvedValueOnce(null).mockResolvedValueOnce(mockContact);
    vi.mocked(refreshContactProfile).mockResolvedValueOnce({
      displayName: "Alice Smith", company: null, jobTitle: null, phones: [], manualFields: [],
    });

    render(<ContactSidebar {...defaultProps} />);

    expect(await screen.findByText("Notes")).toBeInTheDocument();
    expect(screen.queryByText("Add to Contacts")).not.toBeInTheDocument();
  });

  it("keeps the refreshed profile when refresh resolves before the contact read", async () => {
    let resolveRead: (c: DbContact | null) => void = () => {};
    vi.mocked(getContactByEmail).mockImplementationOnce(() => new Promise((r) => { resolveRead = r; }));
    vi.mocked(refreshContactProfile).mockResolvedValueOnce({
      displayName: "Alice Smith", company: "Acme", jobTitle: "CTO", phones: [], manualFields: [],
    });

    render(<ContactSidebar {...defaultProps} />);
    resolveRead(mockContact);

    expect(await screen.findByText("CTO · Acme")).toBeInTheDocument();
  });

  it("keeps 'Add to Contacts' when the refresh found nothing to store (no row created)", async () => {
    vi.mocked(getContactByEmail).mockResolvedValue(null);
    vi.mocked(refreshContactProfile).mockResolvedValueOnce({
      displayName: null, company: null, jobTitle: null, phones: [], manualFields: [],
    });
    render(<ContactSidebar {...defaultProps} />);
    await waitFor(() => expect(getContactByEmail).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Add to Contacts")).toBeInTheDocument();
    vi.mocked(getContactByEmail).mockImplementation(() => Promise.resolve(null));
  });

  it("logs instead of rejecting when the contact read fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(getContactByEmail).mockRejectedValueOnce(new Error("db"));
    render(<ContactSidebar {...defaultProps} />);
    await waitFor(() => expect(warn).toHaveBeenCalledWith("[contact-sidebar] profile load failed:", expect.any(Error)));
    warn.mockRestore();
  });

  it("is keyed by email in ThreadView, so a contact switch drops the open editor", async () => {
    expect(threadViewSource).toMatch(/<ContactSidebar\s+key=\{sidebarEmail\}/);
    vi.mocked(getContactByEmail).mockResolvedValue(mockContact);
    const { rerender } = render(<ContactSidebar key="alice@company.com" {...defaultProps} />);
    fireEvent.click(await screen.findByTitle("Edit profile"));
    expect(screen.getByPlaceholderText("Company")).toBeInTheDocument();
    rerender(
      <ContactSidebar key="bob@company.com" {...defaultProps} email="bob@company.com" name="Bob" />,
    );
    expect(screen.queryByPlaceholderText("Company")).not.toBeInTheDocument();
    vi.mocked(getContactByEmail).mockImplementation(() => Promise.resolve(null));
  });
});
