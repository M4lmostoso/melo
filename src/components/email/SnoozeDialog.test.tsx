import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const settings = vi.hoisted(() => new Map<string, string>());
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (k: string) => settings.get(k) ?? null),
  setSetting: vi.fn(async (k: string, v: string) => {
    settings.set(k, v);
  }),
}));

import { SnoozeDialog } from "./SnoozeDialog";
import { setSetting } from "@/services/db/settings";

beforeEach(() => {
  settings.clear();
  vi.clearAllMocks();
});

describe("SnoozeDialog — come back early if someone replies", () => {
  it("is off by default: a plain snooze", () => {
    const onSnooze = vi.fn();
    render(<SnoozeDialog onSnooze={onSnooze} onClose={() => {}} />);
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(screen.getByText(/stays hidden until the chosen time/)).toBeInTheDocument();
    fireEvent.click(screen.getByText("Tomorrow"));
    expect(onSnooze).toHaveBeenCalledWith(expect.any(Number), { untilReply: false });
  });

  it("passes untilReply when ticked and remembers the choice", () => {
    const onSnooze = vi.fn();
    render(<SnoozeDialog onSnooze={onSnooze} onClose={() => {}} />);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(setSetting).toHaveBeenCalledWith("snooze_until_reply", "true");
    expect(screen.getByText(/first reply from someone else/)).toBeInTheDocument();
    fireEvent.click(screen.getByText("Tomorrow"));
    expect(onSnooze).toHaveBeenCalledWith(expect.any(Number), { untilReply: true });
  });

  it("starts ticked when it was ticked last time", async () => {
    settings.set("snooze_until_reply", "true");
    render(<SnoozeDialog onSnooze={vi.fn()} onClose={() => {}} />);
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
  });
});
