import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

vi.mock("@/services/db/accounts", () => ({ updateAccountMeta: vi.fn(async () => {}) }));
vi.mock("@/utils/avatarImage", () => ({
  imageFileToAvatarDataUrl: vi.fn(async () => "data:image/jpeg;base64,NEW"),
}));
vi.mock("@/stores/contactsStore", () => ({
  useContactsStore: { getState: () => ({ loadAvatars: vi.fn(async () => {}) }) },
}));

import { AccountAvatarEditor } from "./AccountAvatarEditor";
import { updateAccountMeta } from "@/services/db/accounts";
import { imageFileToAvatarDataUrl } from "@/utils/avatarImage";
import { useAccountStore } from "@/stores/accountStore";
import { useToastStore } from "@/stores/toastStore";

function setAvatar(url: string | null) {
  useAccountStore.setState({
    accounts: [{
      id: "acc", email: "me@work.it", displayName: "Me", avatarUrl: url, isActive: true,
      color: null, includeInGlobal: true, sortOrder: 0,
    } as never],
  });
}

describe("AccountAvatarEditor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useToastStore.setState({ toasts: [] });
    setAvatar(null);
  });

  it("saves a picked image and shows it at once", async () => {
    const { container } = render(<AccountAvatarEditor accountId="acc" email="me@work.it" displayName="Me" />);
    const input = container.querySelector('input[type="file"]')!;
    const file = new File(["x"], "me.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() =>
      expect(updateAccountMeta).toHaveBeenCalledWith("acc", { avatarUrl: "data:image/jpeg;base64,NEW" }),
    );
    expect(imageFileToAvatarDataUrl).toHaveBeenCalledWith(file);
    expect(useAccountStore.getState().accounts[0]?.avatarUrl).toBe("data:image/jpeg;base64,NEW");
    await waitFor(() => expect(container.querySelector("img")).toBeTruthy());
  });

  it("an unusable file leaves the picture alone and says so", async () => {
    vi.mocked(imageFileToAvatarDataUrl).mockRejectedValueOnce(new Error("not an image"));
    const { container } = render(<AccountAvatarEditor accountId="acc" email="me@work.it" displayName="Me" />);
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["x"], "a.txt", { type: "text/plain" })] },
    });
    await waitFor(() => expect(useToastStore.getState().toasts[0]?.kind).toBe("error"));
    expect(updateAccountMeta).not.toHaveBeenCalled();
  });

  it("removes the picture", async () => {
    setAvatar("data:image/jpeg;base64,OLD");
    render(<AccountAvatarEditor accountId="acc" email="me@work.it" displayName="Me" />);
    fireEvent.click(screen.getByText("Remove"));
    await waitFor(() => expect(updateAccountMeta).toHaveBeenCalledWith("acc", { avatarUrl: null }));
    expect(useAccountStore.getState().accounts[0]?.avatarUrl).toBeNull();
  });

  it("Gravatar: saves its URL only when the address has one", async () => {
    const fetchMock = vi.fn(async () => ({ ok: false }) as Response);
    vi.stubGlobal("fetch", fetchMock);
    render(<AccountAvatarEditor accountId="acc" email="me@work.it" displayName="Me" />);
    fireEvent.click(screen.getByText("Use Gravatar"));
    await waitFor(() => expect(useToastStore.getState().toasts[0]?.kind).toBe("info"));
    expect(updateAccountMeta).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce({ ok: true } as Response);
    fireEvent.click(screen.getByText("Use Gravatar"));
    await waitFor(() =>
      expect(updateAccountMeta).toHaveBeenCalledWith("acc", {
        avatarUrl: expect.stringMatching(/^https:\/\/www\.gravatar\.com\/avatar\//),
      }),
    );
    vi.unstubAllGlobals();
  });
});
