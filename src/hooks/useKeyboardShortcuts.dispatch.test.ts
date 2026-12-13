import { describe, it, expect, vi, beforeEach } from "vitest";

// Real default keymap, one selected thread on one account: checks which action a
// key really runs, including keys shared by two actions ("d").
const threadState = vi.hoisted(() => ({
  threads: [{ id: "th-1", accountId: "acc-1", isStarred: false, isPinned: false, isMuted: false, labelIds: ["INBOX"] }],
  threadMap: new Map(),
  visibleThreadIds: [] as string[],
  selectedThreadId: "th-1" as string | null,
  selectedThreadIds: new Set<string>(),
  selectedMessageId: "msg-1" as string | null,
  removeThread: vi.fn(),
  updateThread: vi.fn(),
  clearMultiSelect: vi.fn(),
  selectThread: vi.fn(),
}));
threadState.threadMap = new Map(threadState.threads.map((t) => [t.id, t]));
const navState = vi.hoisted(() => ({ label: "inbox" }));

vi.mock("@/stores/threadStore", () => ({ useThreadStore: { getState: () => threadState } }));
vi.mock("@/stores/uiStore", () => ({
  useUIStore: { getState: () => ({ inboxViewMode: "unified", toggleSidebar: vi.fn(), setSyncingFolder: vi.fn() }) },
}));
vi.mock("@/stores/composerStore", () => ({
  useComposerStore: { getState: () => ({ isOpen: false, openComposer: vi.fn(), closeComposer: vi.fn() }) },
}));
vi.mock("@/stores/accountStore", () => ({
  useAccountStore: { getState: () => ({ accounts: [{ id: "acc-1", email: "me@x.it" }], activeAccountId: "acc-1" }) },
}));
vi.mock("@/stores/shortcutStore", async () => {
  const { getDefaultKeyMap } = await import("@/constants/shortcuts");
  const state = { keyMap: getDefaultKeyMap(), globalShortcutsActive: false };
  return { useShortcutStore: { getState: () => state, setState: (p: object) => Object.assign(state, p) } };
});
vi.mock("@/stores/contextMenuStore", () => ({
  useContextMenuStore: { getState: () => ({ menuType: null, closeMenu: vi.fn() }) },
}));
vi.mock("@/router/navigate", () => ({
  navigateToLabel: vi.fn(),
  navigateToThread: vi.fn(),
  navigateBack: vi.fn(),
  getActiveLabel: () => navState.label,
  getSelectedThreadId: () => null,
}));
vi.mock("@/services/emailActions", () => ({
  archiveThread: vi.fn(),
  trashThread: vi.fn(),
  permanentDeleteThread: vi.fn(),
  starThread: vi.fn(),
  spamThread: vi.fn(),
  markThreadRead: vi.fn(),
  deleteDraftThread: vi.fn(),
  deleteSingleMessage: vi.fn(),
}));
vi.mock("@/services/db/threads", () => ({
  deleteThread: vi.fn(),
  pinThread: vi.fn(),
  unpinThread: vi.fn(),
  muteThread: vi.fn(),
  unmuteThread: vi.fn(),
}));
vi.mock("@/services/undo/undoActions", () => ({
  createUndoBatch: () => ({ entries: [] }),
  commitUndoBatch: vi.fn(),
  undoMessage: () => "",
  undoLast: vi.fn(),
  hasUndoableAction: () => false,
}));
vi.mock("@/services/ai/reputationEngine", () => ({ logInteraction: vi.fn() }));
vi.mock("@/services/db/messages", () => ({ getMessagesForThread: vi.fn(async () => []) }));
vi.mock("@/services/gmail/syncManager", () => ({ triggerSync: vi.fn() }));

import { renderHook } from "@testing-library/react";
import { useKeyboardShortcuts } from "./useKeyboardShortcuts";
import { deleteSingleMessage } from "@/services/emailActions";

const press = (key: string) =>
  window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("keys shared by two actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    navState.label = "inbox";
  });

  it("d deletes the selected message outside Scheduled", async () => {
    const { unmount } = renderHook(() => useKeyboardShortcuts());
    const cancel = vi.fn();
    window.addEventListener("melo-scheduled-cancel-selected", cancel);
    press("d");
    await flush();
    expect(deleteSingleMessage).toHaveBeenCalledWith("acc-1", "th-1", "msg-1", false);
    expect(cancel).not.toHaveBeenCalled();
    window.removeEventListener("melo-scheduled-cancel-selected", cancel);
    unmount();
  });

  it("d cancels the selected scheduled email in Scheduled", async () => {
    navState.label = "scheduled";
    const { unmount } = renderHook(() => useKeyboardShortcuts());
    const cancel = vi.fn();
    window.addEventListener("melo-scheduled-cancel-selected", cancel);
    press("d");
    await flush();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(deleteSingleMessage).not.toHaveBeenCalled();
    window.removeEventListener("melo-scheduled-cancel-selected", cancel);
    unmount();
  });
});

describe("h snoozes", () => {
  it("asks for a snooze time for the selected thread", async () => {
    navState.label = "inbox";
    const { unmount } = renderHook(() => useKeyboardShortcuts());
    const listener = vi.fn();
    window.addEventListener("melo-snooze", listener);
    press("h");
    await flush();
    expect(listener).toHaveBeenCalledTimes(1);
    expect((listener.mock.calls[0]![0] as CustomEvent).detail).toEqual({ threadIds: ["th-1"], accountId: "acc-1" });
    window.removeEventListener("melo-snooze", listener);
    unmount();
  });
});
