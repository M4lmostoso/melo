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
import { useUIStore, SIGNATURE_W2A_EVENT } from "@/stores/uiStore";
import { useSignatureW2aSync } from "./useSignatureW2aSync";

describe("signature white → transparent across windows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUIStore.setState({ signatureWhiteTransparent: false });
  });

  it("the setter broadcasts the new value to the other windows", async () => {
    useUIStore.getState().setSignatureWhiteTransparent(true);
    await waitFor(() => expect(emit).toHaveBeenCalledWith(SIGNATURE_W2A_EVENT, true));
  });

  it("an open window applies a value broadcast by another one", async () => {
    const { unmount } = renderHook(() => useSignatureW2aSync());
    await waitFor(() => expect(handlers[SIGNATURE_W2A_EVENT]).toBeDefined());

    handlers[SIGNATURE_W2A_EVENT]!({ payload: true });
    expect(useUIStore.getState().signatureWhiteTransparent).toBe(true);

    handlers[SIGNATURE_W2A_EVENT]!({ payload: "junk" });
    expect(useUIStore.getState().signatureWhiteTransparent).toBe(true);

    unmount();
    await waitFor(() => expect(unlisten).toHaveBeenCalled());
  });
});
