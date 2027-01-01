import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ShortcutsHelp } from "./ShortcutsHelp";

describe("ShortcutsHelp", () => {
  it("closes on a click anywhere, the list included", () => {
    const onClose = vi.fn();
    render(<ShortcutsHelp isOpen onClose={onClose} />);
    fireEvent.click(screen.getByText("?"));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(document.querySelector(".glass-backdrop")!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
