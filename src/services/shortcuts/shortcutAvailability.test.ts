import { describe, it, expect } from "vitest";
import {
  formatShortcut,
  isShortcutAvailable,
  pickActionForKey,
  withShortcut,
  type ShortcutContext,
} from "./shortcutAvailability";

const base: ShortcutContext = {
  activeLabel: "inbox",
  hasThread: true,
  hasMultiSelect: false,
  hasAccount: true,
  inboxViewMode: "unified",
  canUndo: false,
};
const noThread: ShortcutContext = { ...base, hasThread: false };
const noAccount: ShortcutContext = { ...base, hasAccount: false };
const multiOnly: ShortcutContext = { ...base, hasThread: false, hasMultiSelect: true };

describe("isShortcutAvailable", () => {
  it.each(["action.reply", "action.replyAll", "action.forward", "action.star", "action.pin", "action.unsubscribe"])(
    "%s needs a thread and its account, not a multi-selection",
    (id) => {
      expect(isShortcutAvailable(id, base)).toBe(true);
      expect(isShortcutAvailable(id, noThread)).toBe(false);
      expect(isShortcutAvailable(id, noAccount)).toBe(false);
      expect(isShortcutAvailable(id, multiOnly)).toBe(false);
    },
  );

  it.each(["action.archive", "action.markRead", "action.markUnread", "action.spam", "action.mute", "action.snooze"])(
    "%s works on a thread or the ticked rows, with an account",
    (id) => {
      expect(isShortcutAvailable(id, base)).toBe(true);
      expect(isShortcutAvailable(id, multiOnly)).toBe(true);
      expect(isShortcutAvailable(id, noThread)).toBe(false);
      expect(isShortcutAvailable(id, noAccount)).toBe(false);
    },
  );

  it.each(["action.delete", "action.moveToFolder"])("%s needs a thread or ticked rows", (id) => {
    expect(isShortcutAvailable(id, multiOnly)).toBe(true);
    expect(isShortcutAvailable(id, noAccount)).toBe(true);
    expect(isShortcutAvailable(id, noThread)).toBe(false);
  });

  it("deleteMessage needs a thread with its account, except in Scheduled where it cancels", () => {
    expect(isShortcutAvailable("action.deleteMessage", base)).toBe(true);
    expect(isShortcutAvailable("action.deleteMessage", noThread)).toBe(false);
    expect(isShortcutAvailable("action.deleteMessage", { ...noThread, activeLabel: "scheduled" })).toBe(true);
  });

  it("scheduled actions only in the Scheduled view", () => {
    for (const id of ["action.scheduled.edit", "action.scheduled.reschedule", "action.scheduled.cancel"]) {
      expect(isShortcutAvailable(id, base)).toBe(false);
      expect(isShortcutAvailable(id, { ...base, activeLabel: "scheduled" })).toBe(true);
    }
  });

  it("inbox category jumps only in the split inbox", () => {
    expect(isShortcutAvailable("nav.goPromotions", base)).toBe(false);
    expect(isShortcutAvailable("nav.goPromotions", { ...base, inboxViewMode: "split" })).toBe(true);
  });

  it("undo only while something is in the undo window", () => {
    expect(isShortcutAvailable("action.undo", base)).toBe(false);
    expect(isShortcutAvailable("action.undo", { ...base, canUndo: true })).toBe(true);
  });

  it("createTaskFromEmail needs a thread; sync needs an account; the rest always works", () => {
    expect(isShortcutAvailable("action.createTaskFromEmail", noThread)).toBe(false);
    expect(isShortcutAvailable("app.syncFolder", noAccount)).toBe(false);
    for (const id of ["action.compose", "nav.goInbox", "app.help", "app.commandPalette", "nav.escape"]) {
      expect(isShortcutAvailable(id, { ...noThread, hasAccount: false })).toBe(true);
    }
  });
});

describe("pickActionForKey", () => {
  const sharedD = ["action.deleteMessage", "action.scheduled.cancel"];

  it("runs deleteMessage outside Scheduled (both default to d)", () => {
    expect(pickActionForKey(sharedD, base)).toBe("action.deleteMessage");
  });

  it("runs the scheduled cancel in Scheduled", () => {
    expect(pickActionForKey([...sharedD].reverse(), { ...base, activeLabel: "scheduled" })).toBe("action.scheduled.cancel");
  });

  it("falls back to the first binding when none is available", () => {
    expect(pickActionForKey(sharedD, { ...noThread, activeLabel: "inbox" })).toBe("action.deleteMessage");
  });
});

describe("formatShortcut", () => {
  it("keeps bare keys as they are", () => {
    expect(formatShortcut("e", true)).toBe("e");
    expect(formatShortcut("#", false)).toBe("#");
    expect(formatShortcut("F5", true)).toBe("F5");
  });

  it("uses macOS symbols for modifiers", () => {
    expect(formatShortcut("Ctrl+Shift+E", true)).toBe("⌘⇧E");
    expect(formatShortcut("Shift+I", true)).toBe("⇧I");
    expect(formatShortcut("Ctrl+Enter", true)).toBe("⌘↵");
  });

  it("spells modifiers out elsewhere, Cmd as Ctrl", () => {
    expect(formatShortcut("Ctrl+Shift+E", false)).toBe("Ctrl+Shift+E");
    expect(formatShortcut("Cmd+k", false)).toBe("Ctrl+K");
  });

  it("shows two-key sequences with a space", () => {
    expect(formatShortcut("g then i", true)).toBe("g i");
  });

  it("names special keys", () => {
    expect(formatShortcut("Escape", false)).toBe("Esc");
    expect(formatShortcut("ArrowDown", true)).toBe("↓");
  });

  it("handles + as the key itself", () => {
    expect(formatShortcut("+", false)).toBe("+");
    expect(formatShortcut("Shift++", false)).toBe("Shift++");
  });
});

describe("withShortcut", () => {
  it("appends the hint, or leaves the label alone", () => {
    expect(withShortcut("Archive", "e")).toBe("Archive · e");
    expect(withShortcut("Archive", null)).toBe("Archive");
  });
});
