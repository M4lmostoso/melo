import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { Thread } from "@/stores/threadStore";

const store = vi.hoisted(() => ({ updateThread: vi.fn(), removeThread: vi.fn() }));
const route = vi.hoisted(() => ({ label: "inbox" }));

vi.mock("@/stores/threadStore", () => ({
  useThreadStore: (sel: (s: unknown) => unknown) =>
    sel({ ...store, selectedMessageId: null }),
}));
vi.mock("@/stores/accountStore", () => ({
  useAccountStore: (sel: (s: unknown) => unknown) => sel({ activeAccountId: "acc", accounts: [] }),
}));
vi.mock("@/hooks/useRouteNavigation", () => ({ useActiveLabel: () => route.label }));
vi.mock("@/services/emailActions", () => ({}));
vi.mock("@/services/db/threads", () => ({}));
vi.mock("@/services/ai/reputationEngine", () => ({ logInteraction: vi.fn() }));
vi.mock("@/services/db/followUpReminders", () => ({
  getFollowUpForThread: vi.fn(async () => null),
  insertFollowUpReminder: vi.fn(),
  cancelFollowUpForThread: vi.fn(),
}));
vi.mock("@/services/unsubscribe/unsubscribeLinks", () => ({
  findThreadUnsubscribeTarget: () => null,
  describeUnsubscribeResult: vi.fn(),
}));
vi.mock("@/services/snooze/snoozeManager", () => ({
  snoozeThread: vi.fn(),
  unsnoozeThread: vi.fn(async () => {}),
  isSnoozedThread: (th: { labelIds: string[] }) => th.labelIds.includes("SNOOZED"),
}));
vi.mock("./SnoozeDialog", () => ({ SnoozeDialog: () => null }));
vi.mock("./FollowUpDialog", () => ({ FollowUpDialog: () => null }));
// The hint hook reads stores these tests only stub in part: give Archive its key, nothing else.
vi.mock("@/hooks/useShortcutHint", () => ({
  useShortcutHints: () => (id: string) => (id === "action.archive" ? "e" : null),
}));

import { ActionBar } from "./ActionBar";
import { unsnoozeThread } from "@/services/snooze/snoozeManager";

const thread = (labelIds: string[]): Thread => ({
  id: "t1",
  accountId: "acc",
  subject: "Offer",
  snippet: null,
  lastMessageAt: 0,
  messageCount: 1,
  unreadCount: 0,
  isRead: true,
  isStarred: false,
  isPinned: false,
  isMuted: false,
  hasAttachments: false,
  labelIds,
  fromName: null,
  fromAddress: null,
});

const UNSNOOZE = "Unsnooze — back to Inbox now";

beforeEach(() => {
  vi.clearAllMocks();
  route.label = "inbox";
});

describe("ActionBar — unsnooze", () => {
  it("is hidden for a thread that is not snoozed", () => {
    render(<ActionBar thread={thread(["INBOX"])} />);
    expect(screen.queryByTitle(UNSNOOZE)).not.toBeInTheDocument();
  });

  it("in the Snoozed folder: unsnoozes and drops the thread from the list", async () => {
    route.label = "snoozed";
    render(<ActionBar thread={thread(["SNOOZED"])} />);
    fireEvent.click(screen.getByTitle(UNSNOOZE));
    await waitFor(() => expect(store.removeThread).toHaveBeenCalledWith("t1"));
    expect(unsnoozeThread).toHaveBeenCalledWith("acc", "t1");
  });

  it("elsewhere: swaps SNOOZED for INBOX on the row", async () => {
    route.label = "starred";
    render(<ActionBar thread={thread(["SNOOZED", "STARRED"])} />);
    fireEvent.click(screen.getByTitle(UNSNOOZE));
    await waitFor(() =>
      expect(store.updateThread).toHaveBeenCalledWith("t1", { labelIds: ["STARRED", "INBOX"] }),
    );
    expect(store.removeThread).not.toHaveBeenCalled();
  });
});

describe("ActionBar — text labels (cards style)", () => {
  it("renders short labels that only show in cards style when the bar is wide enough", () => {
    render(<ActionBar thread={thread(["INBOX"])} messages={[]} />);
    const archive = screen.getByText("Archive");
    // hidden by default (classic never shows it); cards + container width reveal it
    expect(archive.className.split(/\s+/)).toContain("hidden");
    expect(archive.className).toMatch(/cards:@\[\d+rem\]:inline/);
    expect(screen.getByText("Snooze").className.split(/\s+/)).toContain("hidden");
  });

  it("keeps the full tooltip as the accessible name when the label is visible", () => {
    render(<ActionBar thread={thread(["INBOX"])} messages={[]} />);
    // label span is aria-hidden: the name stays the tooltip "Archive · e" (with its key hint), not the short "Archive"
    expect(screen.getByText("Archive").getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByRole("button", { name: "Archive · e" })).toBeInTheDocument();
  });
});

