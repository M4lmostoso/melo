import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { PecSignatureBadge } from "./PecSignatureBadge";
import { getCachedPecVerdict, verifyPecMessage, type PecVerdict } from "@/services/pec/pecVerification";
import type { DbMessage } from "@/services/db/messages";
import type { Account } from "@/stores/accountStore";

vi.mock("@/services/pec/pecVerification", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/pec/pecVerification")>()),
  getCachedPecVerdict: vi.fn(),
  verifyPecMessage: vi.fn(),
}));

const account = { id: "a1", provider: "imap", pecEnabled: true } as Account;

function message(over: Partial<DbMessage> = {}): DbMessage {
  return {
    id: "m1",
    account_id: "a1",
    from_address: "posta-certificata@pec.aruba.it",
    imap_uid: 7,
    imap_folder: "INBOX",
    message_id_header: "<x@y>",
    raw_size: 1000,
    ...over,
  } as DbMessage;
}

const valid: PecVerdict = {
  status: "valid",
  provider: "ArubaPEC S.p.A.",
  signer_email: "posta-certificata@pec.aruba.it",
  signed_at: 1_700_000_000,
  digest: "sha256",
  canonicalized: false,
  trust_source: "cache",
};

const NO_PROVIDER = /A PEC envelope is signed by the PEC provider, not by the sender/;

async function openPopover(label: string) {
  fireEvent.click(await screen.findByRole("button", { name: label }));
  return screen.getByRole("dialog");
}

describe("PecSignatureBadge", () => {
  beforeEach(() => {
    vi.mocked(getCachedPecVerdict).mockReset().mockResolvedValue(null);
    vi.mocked(verifyPecMessage).mockReset().mockResolvedValue(valid);
  });

  it.each([
    ["a non-PEC account", message(), { ...account, pecEnabled: false }],
    ["a Gmail account", message(), { ...account, provider: "gmail_api" }],
    ["another sender", message({ from_address: "mario@pec.it" }), account],
    ["no account", message(), undefined],
  ])("renders nothing for %s", (_name, msg, acc) => {
    const { container } = render(<PecSignatureBadge message={msg} account={acc} />);
    expect(container.innerHTML).toBe("");
    expect(verifyPecMessage).not.toHaveBeenCalled();
  });

  it("shows a valid envelope with the provider and signing date", async () => {
    render(<PecSignatureBadge message={message()} account={account} />);
    const trigger = await screen.findByRole("button", { name: "Provider signature verified" });
    expect(trigger.className).toContain("text-success");
    const popover = await openPopover("Provider signature verified");
    expect(popover.textContent).toContain("PEC provider (ArubaPEC S.p.A.), not to the sender");
    expect(popover.textContent).toContain("Signed on ");
    expect(popover.textContent).toContain("2023");
    expect(verifyPecMessage).toHaveBeenCalledWith(
      { id: "m1", message_id_header: "<x@y>", raw_size: 1000 },
      "a1",
    );
  });

  it("shows an altered envelope as danger", async () => {
    vi.mocked(verifyPecMessage).mockResolvedValue({ status: "invalid_signature", what: "digest" });
    render(<PecSignatureBadge message={message()} account={account} />);
    const label = "Envelope altered after signing";
    expect((await screen.findByRole("button", { name: label })).className).toContain("text-danger");
    const popover = await openPopover(label);
    expect(popover.textContent).toContain("the envelope was changed after it was issued");
    expect(popover.textContent).toMatch(NO_PROVIDER);
  });

  it("shows an unrecognised signer as warning, listing every problem", async () => {
    vi.mocked(verifyPecMessage).mockResolvedValue({
      status: "untrusted_certificate",
      problems: ["unknown_issuer", "other_address", "from_the_future" as never],
      signer_emails: [],
      issuer: "CN=x",
    });
    render(<PecSignatureBadge message={message()} account={account} />);
    const label = "Signer not recognised as a PEC provider";
    expect((await screen.findByRole("button", { name: label })).className).toContain("text-warning");
    const popover = await openPopover(label);
    expect(popover.textContent).toContain("not one of a recognised PEC provider");
    expect(popover.textContent).toContain("the certificate does not lead to a recognised authority");
    expect(popover.textContent).toContain("does not belong to the envelope's sender address");
    expect(popover.textContent).toContain("from_the_future");
    expect(popover.textContent).toMatch(NO_PROVIDER);
  });

  it("shows an unverifiable signature neutrally and can retry", async () => {
    vi.mocked(verifyPecMessage).mockResolvedValueOnce({ status: "unverifiable", reason: "fetch_failed" });
    render(<PecSignatureBadge message={message()} account={account} />);
    const label = "Signature could not be verified";
    expect((await screen.findByRole("button", { name: label })).className).toContain("text-text-tertiary");
    const popover = await openPopover(label);
    expect(popover.textContent).toContain("(the message could not be downloaded from the server)");
    expect(popover.textContent).toMatch(NO_PROVIDER);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("button", { name: "Provider signature verified" });
    expect(verifyPecMessage).toHaveBeenCalledTimes(2);
  });

  it("puts an unknown reason code into the sentence as it is", async () => {
    vi.mocked(verifyPecMessage).mockResolvedValue({ status: "unverifiable", reason: "brand_new" as never });
    render(<PecSignatureBadge message={message()} account={account} />);
    const popover = await openPopover("Signature could not be verified");
    expect(popover.textContent).toContain("(brand_new)");
  });

  it("waits for a click above the download budget", async () => {
    render(<PecSignatureBadge message={message({ raw_size: 30 * 1024 * 1024 })} account={account} />);
    const button = await screen.findByRole("button", { name: "Verify signature" });
    expect(verifyPecMessage).not.toHaveBeenCalled();
    fireEvent.click(button);
    await screen.findByRole("button", { name: "Provider signature verified" });
    expect(verifyPecMessage).toHaveBeenCalledTimes(1);
  });

  it("says it is verifying while the check runs", async () => {
    vi.mocked(verifyPecMessage).mockReturnValue(new Promise(() => {}));
    render(<PecSignatureBadge message={message()} account={account} />);
    expect(await screen.findByText("Verifying…")).toBeInTheDocument();
  });

  it("uses the cached verdict without verifying again", async () => {
    vi.mocked(getCachedPecVerdict).mockResolvedValue(valid);
    render(<PecSignatureBadge message={message()} account={account} />);
    await screen.findByRole("button", { name: "Provider signature verified" });
    expect(verifyPecMessage).not.toHaveBeenCalled();
  });

  it("verifies when the cache cannot be read", async () => {
    vi.mocked(getCachedPecVerdict).mockRejectedValue(new Error("db locked"));
    render(<PecSignatureBadge message={message()} account={account} />);
    await screen.findByRole("button", { name: "Provider signature verified" });
  });

  it("does not download anything for a message that was never opened", async () => {
    const { rerender, container } = render(
      <PecSignatureBadge message={message()} account={account} opened={false} />,
    );
    await waitFor(() => expect(getCachedPecVerdict).toHaveBeenCalled());
    expect(verifyPecMessage).not.toHaveBeenCalled();
    expect(container.innerHTML).toBe("");
    rerender(<PecSignatureBadge message={message()} account={account} opened />);
    await screen.findByRole("button", { name: "Provider signature verified" });
  });

  it("does not let clicks reach the message header around it", async () => {
    const onHeaderClick = vi.fn();
    render(
      <div onClick={onHeaderClick}>
        <PecSignatureBadge message={message()} account={account} />
      </div>,
    );
    const popover = await openPopover("Provider signature verified");
    fireEvent.click(popover);
    expect(onHeaderClick).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
