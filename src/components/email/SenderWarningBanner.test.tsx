import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const getSenderWarnings = vi.fn();
const addToPhishingAllowlist = vi.fn();
vi.mock("@/services/phishing/senderCheck", () => ({ getSenderWarnings: (...a: unknown[]) => getSenderWarnings(...a) }));
vi.mock("@/services/db/phishingAllowlist", () => ({
  addToPhishingAllowlist: (...a: unknown[]) => addToPhishingAllowlist(...a),
}));

import { SenderWarningBanner } from "./SenderWarningBanner";

const banner = <SenderWarningBanner accountId="a" fromName="Anna Verdi" fromAddress="anna@evil.example" />;

describe("SenderWarningBanner", () => {
  beforeEach(() => {
    getSenderWarnings.mockReset();
    addToPhishingAllowlist.mockReset().mockResolvedValue(undefined);
  });

  it("shows nothing when there is nothing to say", async () => {
    getSenderWarnings.mockResolvedValue([]);
    const { container } = render(banner);
    await waitFor(() => expect(getSenderWarnings).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("names the usual address as a caution, and trusting removes it", async () => {
    getSenderWarnings.mockResolvedValue([{ kind: "known-name", name: "Anna Verdi", usual: "anna@acme.it" }]);
    render(banner);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("anna@acme.it");
    expect(alert).toHaveTextContent("anna@evil.example");
    expect(alert.className).toContain("warning");
    fireEvent.click(screen.getByRole("button"));
    expect(addToPhishingAllowlist).toHaveBeenCalledWith("a", "anna@evil.example");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("uses the danger tone for an imitated domain", async () => {
    getSenderWarnings.mockResolvedValue([{ kind: "lookalike-domain", domain: "acrne.it", like: "acme.it" }]);
    render(banner);
    expect((await screen.findByRole("alert")).className).toContain("danger");
  });
});
