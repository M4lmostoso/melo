import { describe, it, expect, vi } from "vitest";

const runShortcutAction = vi.hoisted(() => vi.fn(async () => {}));
const getGmailClient = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/useKeyboardShortcuts", () => ({ runShortcutAction }));
vi.mock("@/services/gmail/tokenManager", () => ({ getGmailClient }));
vi.mock("@/hooks/useShortcutHint", () => ({ useShortcutHints: () => () => null }));
vi.mock("@/hooks/useRouteNavigation", () => ({ useActiveLabel: () => "inbox" }));
vi.mock("@/router/navigate", () => ({
  navigateToLabel: vi.fn(),
  navigateBack: vi.fn(),
  getSelectedThreadId: () => "th-1",
}));
vi.mock("@/services/db/templates", () => ({ getTemplatesForAccount: vi.fn(async () => []) }));

import { render, screen, fireEvent } from "@testing-library/react";
import { CommandPalette } from "./CommandPalette";
import { useAccountStore } from "@/stores/accountStore";

describe("CommandPalette — Report spam", () => {
  it("runs the same action as the ! key, for any provider, instead of calling Gmail", () => {
    useAccountStore.setState({ activeAccountId: "imap-acc" });
    const onClose = vi.fn();
    render(<CommandPalette isOpen onClose={onClose} />);
    fireEvent.click(screen.getByText("Report Spam"));
    expect(onClose).toHaveBeenCalled();
    expect(runShortcutAction).toHaveBeenCalledWith("action.spam");
    expect(getGmailClient).not.toHaveBeenCalled();
  });
});
