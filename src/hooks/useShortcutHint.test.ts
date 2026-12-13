import { describe, it, expect, vi, beforeEach } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative, resolve } from "path";

const nav = vi.hoisted(() => ({ label: "inbox" }));
vi.mock("@/router/navigate", () => ({
  getActiveLabel: () => nav.label,
  getSelectedThreadId: () => null,
}));
vi.mock("@/hooks/useRouteNavigation", () => ({ useActiveLabel: () => nav.label }));
vi.mock("@/services/undo/undoActions", () => ({ hasUndoableAction: () => false }));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn(), setSetting: vi.fn(async () => {}) }));

import { renderHook, act } from "@testing-library/react";
import { useShortcutHint, useShortcutKey } from "./useShortcutHint";
import { useShortcutStore } from "@/stores/shortcutStore";
import { useThreadStore, type Thread } from "@/stores/threadStore";
import { useAccountStore } from "@/stores/accountStore";
import { getDefaultKeyMap } from "@/constants/shortcuts";

const thread = { id: "th-1", accountId: "acc-1" } as Thread;

describe("useShortcutHint", () => {
  beforeEach(() => {
    nav.label = "inbox";
    useShortcutStore.setState({ keyMap: getDefaultKeyMap(), globalShortcutsActive: true });
    useThreadStore.setState({
      threads: [thread],
      threadMap: new Map([[thread.id, thread]]),
      selectedThreadId: thread.id,
      selectedThreadIds: new Set(),
    });
    useAccountStore.setState({ activeAccountId: "acc-1" });
  });

  it("shows the current key and follows a custom binding", () => {
    const { result } = renderHook(() => useShortcutHint("action.archive"));
    expect(result.current).toBe("e");
    act(() => useShortcutStore.getState().setKey("action.archive", "y"));
    expect(result.current).toBe("y");
  });

  it("shows nothing when pressing the key would do nothing", () => {
    useThreadStore.setState({ threads: [], threadMap: new Map(), selectedThreadId: null });
    const { result } = renderHook(() => useShortcutHint("action.archive"));
    expect(result.current).toBeNull();
  });

  it("shows nothing in a window without global shortcuts (ThreadWindow)", () => {
    useShortcutStore.setState({ globalShortcutsActive: false });
    expect(renderHook(() => useShortcutHint("action.archive")).result.current).toBeNull();
    expect(renderHook(() => useShortcutKey("action.createTaskFromEmail")).result.current).toBeNull();
  });

  it("gives d to deleteMessage outside Scheduled and to the scheduled cancel inside", () => {
    expect(renderHook(() => useShortcutHint("action.scheduled.cancel")).result.current).toBeNull();
    nav.label = "scheduled";
    expect(renderHook(() => useShortcutHint("action.scheduled.cancel")).result.current).toBe("d");
  });
});

/**
 * Every key a component shows must be one the keymap binds: a hardcoded "h"
 * for Snooze sat in the context menu while h was bound to nothing.
 */
describe("shortcut hints in the UI", () => {
  const SRC = resolve(__dirname, "..");
  const USAGE = /(?:\bhint|useShortcutHint|useShortcutKey)\(\s*"([^"]+)"\s*\)|<ShortcutHint[^>]*actionId="([^"]+)"/g;

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
    });
  }

  it("only refer to actions the keymap knows", () => {
    const known = new Set(Object.keys(getDefaultKeyMap()));
    const used: string[] = [];
    const unknown: string[] = [];
    for (const file of sourceFiles(SRC)) {
      for (const m of readFileSync(file, "utf-8").matchAll(USAGE)) {
        const id = m[1] ?? m[2]!;
        used.push(id);
        if (!known.has(id)) unknown.push(`${relative(SRC, file)}: ${id}`);
      }
    }
    expect(used.length).toBeGreaterThan(20); // the scan really finds the menus
    expect(unknown).toEqual([]);
  });

  // Components only: the Help page (constants/helpContent.ts) documents the defaults.
  it("are no longer written by hand in menus and tooltips", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(join(SRC, "components"))) {
      const text = readFileSync(file, "utf-8");
      for (const m of text.matchAll(/shortcut: "([^"]+)"/g)) offenders.push(`${relative(SRC, file)}: ${m[1]}`);
    }
    expect(offenders).toEqual([]);
  });
});
