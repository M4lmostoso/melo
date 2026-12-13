import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock dependencies needed for the hook to mount and dispatch events.
// The hook reads store state and calls navigate/emailActions — only mock
// what's needed for the three event-dispatch tests below.
vi.mock("@/stores/uiStore", () => ({
  useUIStore: { getState: () => ({ inboxViewMode: "unified", toggleSidebar: vi.fn() }) },
}));
vi.mock("@/stores/threadStore", () => ({
  useThreadStore: {
    getState: () => ({
      threads: [],
      selectedThreadIds: new Set(),
      removeThread: vi.fn(),
      removeThreads: vi.fn(),
      updateThread: vi.fn(),
      clearMultiSelect: vi.fn(),
      selectAll: vi.fn(),
      selectAllFromHere: vi.fn(),
    }),
  },
}));
vi.mock("@/stores/composerStore", () => ({
  useComposerStore: { getState: () => ({ isOpen: false, openComposer: vi.fn(), closeComposer: vi.fn() }) },
}));
const navState = vi.hoisted(() => ({ label: "inbox" }));
const accountState = vi.hoisted(() => ({
  accounts: [] as { id: string }[],
  activeAccountId: null as string | null,
  setActiveAccount: vi.fn(),
}));
vi.mock("@/stores/accountStore", () => ({
  useAccountStore: { getState: () => accountState },
}));
vi.mock("@/stores/shortcutStore", () => ({
  useShortcutStore: {
    setState: vi.fn(),
    getState: () => ({
      keyMap: {
        "app.askInbox": "i",
        "app.commandPalette": "/",
        "app.toggleSidebar": "Ctrl+Shift+E",
        "app.help": "?",
      },
    }),
  },
}));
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
}));
vi.mock("@/services/db/threads", () => ({
  deleteThread: vi.fn(),
  pinThread: vi.fn(),
  unpinThread: vi.fn(),
  muteThread: vi.fn(),
  unmuteThread: vi.fn(),
}));
vi.mock("@/services/gmail/draftDeletion", () => ({ deleteDraftsForThread: vi.fn() }));
vi.mock("@/services/gmail/tokenManager", () => ({ getGmailClient: vi.fn() }));
vi.mock("@/services/db/messages", () => ({ getMessagesForThread: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/services/gmail/syncManager", () => ({ triggerSync: vi.fn() }));

import { renderHook } from "@testing-library/react";
import { useKeyboardShortcuts } from "./useKeyboardShortcuts";
import { navigateToLabel } from "@/router/navigate";

describe("useKeyboardShortcuts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("dispatches melo-toggle-ask-inbox when 'i' is pressed", () => {
    renderHook(() => useKeyboardShortcuts());

    const listener = vi.fn();
    window.addEventListener("melo-toggle-ask-inbox", listener);

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "i", bubbles: true }),
    );

    expect(listener).toHaveBeenCalledTimes(1);

    window.removeEventListener("melo-toggle-ask-inbox", listener);
  });

  it("dispatches melo-toggle-command-palette when '/' is pressed", () => {
    renderHook(() => useKeyboardShortcuts());

    const listener = vi.fn();
    window.addEventListener("melo-toggle-command-palette", listener);

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "/", bubbles: true }),
    );

    expect(listener).toHaveBeenCalledTimes(1);

    window.removeEventListener("melo-toggle-command-palette", listener);
  });

  it("dispatches melo-toggle-shortcuts-help when '?' is pressed", () => {
    renderHook(() => useKeyboardShortcuts());

    const listener = vi.fn();
    window.addEventListener("melo-toggle-shortcuts-help", listener);

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true }),
    );

    expect(listener).toHaveBeenCalledTimes(1);

    window.removeEventListener("melo-toggle-shortcuts-help", listener);
  });

  describe("Cmd/Ctrl+1…9 switches account", () => {
    beforeEach(() => {
      accountState.accounts = [{ id: "acc-a" }, { id: "acc-b" }];
      accountState.activeAccountId = "acc-a";
    });

    const press = (init: KeyboardEventInit, target: EventTarget = window) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(event);
      return event;
    };

    it("switches to the account at position N and reopens its folder", () => {
      renderHook(() => useKeyboardShortcuts());
      const event = press({ key: "2", code: "Digit2", metaKey: true });
      expect(accountState.setActiveAccount).toHaveBeenCalledWith("acc-b");
      expect(navigateToLabel).toHaveBeenCalledWith("inbox");
      expect(event.defaultPrevented).toBe(true);
    });

    it("works with Ctrl and on layouts where the digit row is shifted (AZERTY)", () => {
      renderHook(() => useKeyboardShortcuts());
      press({ key: "é", code: "Digit2", ctrlKey: true });
      expect(accountState.setActiveAccount).toHaveBeenCalledWith("acc-b");
    });

    it("accepts the numeric keypad digits too", () => {
      renderHook(() => useKeyboardShortcuts());
      press({ key: "2", code: "Numpad2", metaKey: true });
      expect(accountState.setActiveAccount).toHaveBeenCalledWith("acc-b");
      press({ key: "0", code: "Numpad0", metaKey: true });
      expect(accountState.setActiveAccount).toHaveBeenCalledWith(null);
    });

    it("does nothing when N exceeds the number of accounts", () => {
      renderHook(() => useKeyboardShortcuts());
      const event = press({ key: "5", code: "Digit5", metaKey: true });
      expect(accountState.setActiveAccount).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    });

    it("does nothing for the account that is already active", () => {
      renderHook(() => useKeyboardShortcuts());
      press({ key: "1", code: "Digit1", metaKey: true });
      expect(accountState.setActiveAccount).not.toHaveBeenCalled();
      expect(navigateToLabel).not.toHaveBeenCalled();
    });

    it("ignores the combo while typing in a field", () => {
      renderHook(() => useKeyboardShortcuts());
      const input = document.createElement("input");
      document.body.appendChild(input);
      press({ key: "2", code: "Digit2", metaKey: true }, input);
      expect(accountState.setActiveAccount).not.toHaveBeenCalled();
      input.remove();
    });

    it("ignores Cmd+Alt+N", () => {
      renderHook(() => useKeyboardShortcuts());
      press({ key: "2", code: "Digit2", metaKey: true, altKey: true });
      expect(accountState.setActiveAccount).not.toHaveBeenCalled();
    });

    describe("Cmd/Ctrl+0 shows all accounts", () => {
      beforeEach(() => {
        navState.label = "inbox";
      });

      it("leaves the account and opens the unified inbox from Inbox", () => {
        renderHook(() => useKeyboardShortcuts());
        const event = press({ key: "0", code: "Digit0", metaKey: true });
        expect(accountState.setActiveAccount).toHaveBeenCalledWith(null);
        expect(navigateToLabel).toHaveBeenCalledWith("unified-inbox");
        expect(event.defaultPrevented).toBe(true);
      });

      it("keeps a folder that has a global version (Sent)", () => {
        navState.label = "sent";
        renderHook(() => useKeyboardShortcuts());
        press({ key: "0", code: "Digit0", ctrlKey: true });
        expect(accountState.setActiveAccount).toHaveBeenCalledWith(null);
        expect(navigateToLabel).toHaveBeenCalledWith("sent");
      });

      it("falls back to the unified inbox from an account-only label", () => {
        navState.label = "3f0c9d2e-user-label";
        renderHook(() => useKeyboardShortcuts());
        press({ key: "0", code: "Digit0", metaKey: true });
        expect(navigateToLabel).toHaveBeenCalledWith("unified-inbox");
      });

      it("does nothing when already in the unified view", () => {
        accountState.activeAccountId = null;
        navState.label = "unified-inbox";
        renderHook(() => useKeyboardShortcuts());
        press({ key: "0", code: "Digit0", metaKey: true });
        expect(accountState.setActiveAccount).not.toHaveBeenCalled();
        expect(navigateToLabel).not.toHaveBeenCalled();
      });
    });
  });
});
