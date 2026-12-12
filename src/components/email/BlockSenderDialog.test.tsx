import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock("@/stores/toastStore", () => ({ useToastStore: { getState: () => toast } }));
vi.mock("@/services/blockedSenders", () => ({
  blockSender: vi.fn(async (_a: string, address: string) => ({ address, filed: 3 })),
}));

import { BlockSenderDialog } from "./BlockSenderDialog";
import { blockSender } from "@/services/blockedSenders";

beforeEach(() => vi.clearAllMocks());

describe("BlockSenderDialog", () => {
  it("shows the address and blocks on confirm", async () => {
    const onClose = vi.fn();
    render(<BlockSenderDialog target={{ accountId: "acc", address: "spam@shop.com" }} onClose={onClose} />);
    expect(screen.getByText("Block spam@shop.com?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Block" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(blockSender).toHaveBeenCalledWith("acc", "spam@shop.com");
    expect(toast.showToast).toHaveBeenCalledWith("info", "spam@shop.com blocked · conversations moved: 3");
  });

  it("reports a failure instead of claiming success", async () => {
    vi.mocked(blockSender).mockRejectedValueOnce(new Error("db locked"));
    render(<BlockSenderDialog target={{ accountId: "acc", address: "spam@shop.com" }} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Block" }));
    await waitFor(() =>
      expect(toast.showToast).toHaveBeenCalledWith("error", "Could not block spam@shop.com"),
    );
  });

  it("renders nothing without a target", () => {
    render(<BlockSenderDialog target={null} onClose={vi.fn()} />);
    expect(screen.queryByText(/Block/)).not.toBeInTheDocument();
  });
});
