import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";

vi.mock("@/services/db/settings", () => ({
  setSetting: vi.fn(() => Promise.resolve()),
}));

import { useUIStore } from "@/stores/uiStore";
import { useUiStyleClass } from "./useUiStyleClass";

describe("useUiStyleClass", () => {
  beforeEach(() => {
    document.documentElement.classList.remove("ui-cards");
    useUIStore.setState({ uiStyle: "classic" });
  });

  it("toggles ui-cards on <html> following the store", () => {
    useUIStore.setState({ uiStyle: "cards" });
    renderHook(() => useUiStyleClass());
    expect(document.documentElement.classList.contains("ui-cards")).toBe(true);

    act(() => useUIStore.setState({ uiStyle: "classic" }));
    expect(document.documentElement.classList.contains("ui-cards")).toBe(false);
  });

  it("leaves <html> untouched for the classic style", () => {
    renderHook(() => useUiStyleClass());
    expect(document.documentElement.classList.contains("ui-cards")).toBe(false);
  });
});
