import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";

vi.mock("@/services/db/settings", () => ({
  setSetting: vi.fn(() => Promise.resolve()),
}));

type Handler = (event: { payload: unknown }) => void;
const handlers: Record<string, Handler> = {};
const unlisten = vi.fn();
vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(() => Promise.resolve()),
  listen: vi.fn((name: string, cb: Handler) => {
    handlers[name] = cb;
    return Promise.resolve(unlisten);
  }),
}));

import { emit } from "@tauri-apps/api/event";
import { useUIStore, SPELLCHECK_EVENT } from "@/stores/uiStore";
import { useSpellcheckSync } from "./useSpellcheckSync";

describe("spell check setting across windows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUIStore.setState({ spellcheckEnabled: true });
  });

  it("the setter broadcasts the new value to the other windows", async () => {
    useUIStore.getState().setSpellcheckEnabled(false);
    await waitFor(() => expect(emit).toHaveBeenCalledWith(SPELLCHECK_EVENT, false));
  });

  it("an open window applies a value broadcast by another one", async () => {
    const { unmount } = renderHook(() => useSpellcheckSync());
    await waitFor(() => expect(handlers[SPELLCHECK_EVENT]).toBeDefined());

    handlers[SPELLCHECK_EVENT]!({ payload: false });
    expect(useUIStore.getState().spellcheckEnabled).toBe(false);

    handlers[SPELLCHECK_EVENT]!({ payload: "junk" });
    expect(useUIStore.getState().spellcheckEnabled).toBe(false);

    unmount();
    await waitFor(() => expect(unlisten).toHaveBeenCalled());
  });
});
