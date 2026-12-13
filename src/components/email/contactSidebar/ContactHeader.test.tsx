import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ContactHeader } from "./ContactHeader";
import type { ContactProfile } from "@/services/db/contacts";

vi.mock("@/services/db/contacts", () => ({
  saveManualProfileField: vi.fn(() => Promise.resolve()),
  getContactByEmail: vi.fn(() => Promise.resolve(null)),
  toContactProfile: vi.fn(),
}));

import { saveManualProfileField } from "@/services/db/contacts";

const base: ContactProfile = {
  displayName: null, company: null, jobTitle: null, phones: [], manualFields: [],
};

function setup(profile: ContactProfile | null, extra: Record<string, unknown> = {}) {
  const props = {
    email: "mario@acme.it",
    fallbackName: null,
    profile,
    avatarUrl: null,
    authResults: null,
    isVip: false,
    hasContactRow: true,
    stats: null,
    onToggleVip: vi.fn(),
    onCompose: vi.fn(),
    onAddContact: vi.fn(),
    onProfileSaved: vi.fn(),
    ...extra,
  };
  render(<ContactHeader {...props} />);
  return props;
}

describe("ContactHeader", () => {
  beforeEach(() => vi.clearAllMocks());

  it("renders no role/company element when both empty", () => {
    setup(base);
    expect(screen.queryByTestId("contact-role-company")).toBeNull();
  });

  it("renders job title and company", () => {
    setup({ ...base, jobTitle: "CTO", company: "Acme" });
    expect(screen.getByTestId("contact-role-company").textContent).toBe("CTO · Acme");
  });

  it("title-cases an automatic name", () => {
    setup({ ...base, displayName: "MARIO ROSSI" });
    expect(screen.getByText("Mario Rossi")).toBeTruthy();
  });

  it("shows a manual name exactly as typed", () => {
    setup({ ...base, displayName: "MARIO rossi", manualFields: ["display_name"] });
    expect(screen.getByText("MARIO rossi")).toBeTruthy();
  });

  it("disables phone button when no phones", () => {
    setup(base);
    const btn = screen.getByTitle("No phone numbers") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it("saves an edited company on Enter", async () => {
    setup(base);
    fireEvent.click(screen.getByTitle("Edit profile"));
    const input = screen.getByPlaceholderText("Company");
    fireEvent.change(input, { target: { value: "Acme" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(saveManualProfileField).toHaveBeenCalledWith("mario@acme.it", "company", "Acme"));
    expect(saveManualProfileField).toHaveBeenCalledTimes(1);
  });

  it("cancels editing on Escape without saving", () => {
    setup(base);
    fireEvent.click(screen.getByTitle("Edit profile"));
    const input = screen.getByPlaceholderText("Company");
    fireEvent.change(input, { target: { value: "Acme" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByPlaceholderText("Company")).toBeNull();
    expect(saveManualProfileField).not.toHaveBeenCalled();
  });

  it("opens phone popover listing numbers", () => {
    setup({ ...base, phones: [{ value: "+39 333 1", type: "mobile", source: "signature" }] });
    fireEvent.click(screen.getByTitle("Phone"));
    expect(screen.getByText("+39 333 1")).toBeTruthy();
    expect(screen.getByText("Mobile")).toBeTruthy();
  });
});
