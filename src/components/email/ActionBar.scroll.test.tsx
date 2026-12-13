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
// Tooltips without key hints: the hint hook reads stores these tests only stub in part.
vi.mock("@/hooks/useShortcutHint", () => ({ useShortcutHints: () => () => null }));

import { ActionBar } from "./ActionBar";

import type { DbMessage } from "@/services/db/messages";

const thread: Thread = {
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
  labelIds: ["INBOX"],
  fromName: null,
  fromAddress: null,
};
const messages = [{ id: "m1", account_id: "acc", thread_id: "t1" }] as unknown as DbMessage[];

beforeEach(() => {
  vi.clearAllMocks();
  route.label = "inbox";
});

describe("ActionBar — overflow scrolling", () => {
  it("scrolls the actions after Forward horizontally, without a scrollbar", () => {
    render(<ActionBar thread={thread} messages={messages} />);
    const scroller = screen.getByTestId("action-bar-scroll");
    expect(scroller.className).toContain("overflow-x-auto");
    expect(scroller.className).toContain("scrollbar-hidden");
    expect(scroller.className).toContain("min-w-0");
    expect(scroller.className).toContain("[&>*]:shrink-0");
    expect(scroller.contains(screen.getByTitle("Archive"))).toBe(true);
    expect(scroller.contains(screen.getByTitle("Print"))).toBe(true);
    expect(scroller.contains(screen.getByTitle("Forward"))).toBe(false);
    expect(scroller.contains(screen.getByTitle("Reply"))).toBe(false);
  });

  it("keeps the cards-style button look on the scrolled buttons", () => {
    render(<ActionBar thread={thread} messages={messages} />);
    expect(screen.getByTestId("action-bar-scroll").className).toContain("cards:[&>button]:rounded-full");
  });

  it("turns a vertical wheel into horizontal scrolling", () => {
    render(<ActionBar thread={thread} messages={messages} />);
    const scroller = screen.getByTestId("action-bar-scroll");
    Object.defineProperty(scroller, "scrollWidth", { value: 800, configurable: true });
    Object.defineProperty(scroller, "clientWidth", { value: 300, configurable: true });
    fireEvent.wheel(scroller, { deltaY: 40, deltaX: 0 });
    expect(scroller.scrollLeft).toBe(40);
  });
});
