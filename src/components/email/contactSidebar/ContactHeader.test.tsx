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

  it("Escape in the phone popover closes it without reaching global handlers", () => {
    setup({ ...base, phones: [{ value: "+39 333 1", type: "mobile", source: "signature" }] });
    const globalSpy = vi.fn();
    window.addEventListener("keydown", globalSpy);
    fireEvent.click(screen.getByTitle("Phone"));
    fireEvent.keyDown(screen.getByText("+39 333 1"), { key: "Escape" });
    window.removeEventListener("keydown", globalSpy);
    expect(screen.queryByText("+39 333 1")).toBeNull();
    expect(globalSpy).not.toHaveBeenCalled();
  });

  it("keeps the editor open when save fails and does not throw", async () => {
    vi.mocked(saveManualProfileField).mockRejectedValueOnce(new Error("boom"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    setup(base);
    fireEvent.click(screen.getByTitle("Edit profile"));
    const input = screen.getByPlaceholderText("Company");
    fireEvent.change(input, { target: { value: "Acme" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(screen.getByPlaceholderText("Company")).toBeTruthy();
    spy.mockRestore();
  });

  it("ignores Enter while a save is in flight", async () => {
    let release: () => void = () => {};
    vi.mocked(saveManualProfileField).mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
    setup(base);
    fireEvent.click(screen.getByTitle("Edit profile"));
    const input = screen.getByPlaceholderText("Company");
    fireEvent.change(input, { target: { value: "Acme" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(saveManualProfileField).toHaveBeenCalledTimes(1);
    release();
  });

  it("adds a first phone number from the edit panel", async () => {
    setup(base);
    fireEvent.click(screen.getByTitle("Edit profile"));
    const input = screen.getByPlaceholderText("Add number");
    fireEvent.change(input, { target: { value: "+39 02 1234" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(saveManualProfileField).toHaveBeenCalledWith(
      "mario@acme.it", "phones", [{ value: "+39 02 1234", type: null, source: "manual" }],
    ));
  });

  it("labels the name input 'Name', not the save action", () => {
    setup(base);
    fireEvent.click(screen.getByTitle("Edit profile"));
    expect(screen.getByPlaceholderText("Name")).toBeTruthy();
  });

  it("the phone button closes its own popover", () => {
    setup({ ...base, phones: [{ value: "+39 333 1", type: "mobile", source: "signature" }] });
    const btn = screen.getByTitle("Phone");
    fireEvent.click(btn);
    expect(screen.getByText("+39 333 1")).toBeTruthy();
    fireEvent.mouseDown(btn);
    fireEvent.click(btn);
    expect(screen.queryByText("+39 333 1")).toBeNull();
  });

  it("removes a phone from the popover and saves the rest as manual", async () => {
    setup({
      ...base,
      phones: [
        { value: "+39 333 1", type: "mobile", source: "signature" },
        { value: "+39 02 999", type: "work", source: "signature" },
      ],
    });
    fireEvent.click(screen.getByTitle("Phone"));
    fireEvent.click(screen.getAllByTitle("Remove number")[0]!);
    await waitFor(() => expect(saveManualProfileField).toHaveBeenCalledWith(
      "mario@acme.it", "phones", [{ value: "+39 02 999", type: "work", source: "signature" }],
    ));
  });

  it("does not add a number already listed (same digits)", () => {
    setup({ ...base, phones: [{ value: "+39 333 1234", type: "mobile", source: "signature" }] });
    fireEvent.click(screen.getByTitle("Phone"));
    const input = screen.getAllByPlaceholderText("Add number")[0]!;
    fireEvent.change(input, { target: { value: "+39-333-1234" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(saveManualProfileField).not.toHaveBeenCalled();
  });
});
