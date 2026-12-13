import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { ContactCards } from "./ContactCards";

vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(() => Promise.resolve(null)),
  setSetting: vi.fn(() => Promise.resolve()),
}));

import { getSetting, setSetting } from "@/services/db/settings";

const att = (id: string, filename: string) => ({
  id, message_id: "m" + id, account_id: "a", filename,
  mime_type: "application/pdf", size: 1000, date: 1700000000000,
});

function setup(extra: Record<string, unknown> = {}) {
  const props = {
    email: "mario@acme.it",
    domain: "acme.it" as string | null,
    hasContactRow: true,
    notes: "",
    onNotesChange: vi.fn(),
    onNotesBlur: vi.fn(),
    threads: [{ thread_id: "t1", subject: "Hello thread", last_message_at: 1700000000000 }],
    onThreadClick: vi.fn(),
    colleagues: [
      { email: "anna@acme.it", display_name: "Anna", avatar_url: null },
      { email: "luca@acme.it", display_name: "Luca", avatar_url: null },
    ],
    onSelectColleague: vi.fn(),
    attachments: [att("1", "recent.pdf")],
    onSearchAttachments: vi.fn(() => Promise.resolve([att("2", "found.pdf")])),
    onPreviewAttachment: vi.fn(),
    ...extra,
  };
  render(<ContactCards {...props} />);
  return props;
}

const header = (re: RegExp) => screen.getByRole("button", { name: re });

describe("ContactCards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getSetting).mockResolvedValue(null);
  });
  afterEach(() => vi.useRealTimers());

  it("opens threads by default", async () => {
    setup();
    expect(await screen.findByText("Hello thread")).toBeTruthy();
    expect(header(/Recent Conversations/i).getAttribute("aria-expanded")).toBe("true");
  });

  it("clicking Files opens it and closes threads, persisting", async () => {
    setup();
    fireEvent.click(header(/Shared Files/i));
    expect(await screen.findByText("recent.pdf")).toBeTruthy();
    expect(screen.queryByText("Hello thread")).toBeNull();
    expect(setSetting).toHaveBeenCalledWith("contact_sidebar_open_card", "files");
  });

  it("each section is its own card in the cards style; the open one grows", async () => {
    setup();
    await screen.findByText("Hello thread");
    const threads = screen.getByTestId("contact-card-threads");
    const files = screen.getByTestId("contact-card-files");
    for (const el of [threads, files]) {
      expect(el.className).toContain("cards:rounded-(--card-radius)");
      expect(el.className).toContain("cards:bg-bg-primary");
      expect(el.className).not.toContain("cards:overflow-hidden");
    }
    expect(threads.className).toContain("flex-1");
    expect(files.className).toContain("shrink-0");
    expect(header(/shared files/i).className).toContain("cards:border-t-0");
  });

  it("card titles stay left-aligned when they wrap onto two lines", async () => {
    setup();
    await screen.findByText("Hello thread");
    const btn = header(/shared files/i);
    expect(btn.className).toContain("text-left");
    expect(btn.querySelector("span")!.className).toContain("text-left");
  });

  it("open body is a growing, min-height, scrolling flex child", async () => {
    setup();
    const body = await screen.findByTestId("contact-card-body");
    expect(body.className).toContain("flex-1");
    expect(body.className).toContain("min-h-[12.5rem]");
    expect(body.className).toContain("overflow-y-auto");
    expect(screen.queryByTestId("contact-cards-spacer")).toBeNull();
  });

  it("search cards pin the input and keep 4 list rows", async () => {
    setup();
    fireEvent.click(header(/Shared Files/i));
    const input = await screen.findByPlaceholderText("Search files...");
    const body = screen.getByTestId("contact-card-body");
    expect(body.className).toContain("min-h-[14rem]");
    expect(body.className).toContain("flex-1");
    expect(input.className).toContain("shrink-0");
    const list = screen.getByTestId("contact-card-list");
    expect(list.className).toContain("overflow-y-auto");
    expect(list.className).toContain("min-h-0");
    expect(list.contains(input)).toBe(false);
  });

  it("stored hidden card falls back to threads", async () => {
    vi.mocked(getSetting).mockResolvedValue("domain");
    setup({ colleagues: [] });
    expect(await screen.findByText("Hello thread")).toBeTruthy();
    await waitFor(() => expect(getSetting).toHaveBeenCalled());
    expect(screen.queryByTestId("contact-cards-spacer")).toBeNull();
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("clicking the open header closes it and shows the spacer", async () => {
    setup();
    await screen.findByText("Hello thread");
    fireEvent.click(header(/Recent Conversations/i));
    expect(screen.queryByTestId("contact-card-body")).toBeNull();
    const spacer = screen.getByTestId("contact-cards-spacer");
    expect(spacer.className).toContain("flex-1");
    // In the cards style the header card takes the spacer's room instead.
    expect(spacer.className).toContain("cards:hidden");
    expect(spacer.hasAttribute("data-cards-spacer")).toBe(true);
    expect(setSetting).toHaveBeenCalledWith("contact_sidebar_open_card", "none");
  });

  it("restores the stored card", async () => {
    vi.mocked(getSetting).mockResolvedValue("files");
    setup();
    expect(await screen.findByText("recent.pdf")).toBeTruthy();
  });

  it("filters colleagues client-side", async () => {
    setup();
    fireEvent.click(header(/Others at @acme.it/i));
    const input = await screen.findByPlaceholderText("Search colleagues...");
    fireEvent.change(input, { target: { value: "ann" } });
    expect(screen.getByText("Anna")).toBeTruthy();
    expect(screen.queryByText("Luca")).toBeNull();
  });

  it("hides notes without a contact row and domain card without colleagues", async () => {
    setup({ hasContactRow: false, colleagues: [] });
    await screen.findByText("Hello thread");
    expect(screen.queryByRole("button", { name: /^Notes/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Others at/i })).toBeNull();
  });

  it("debounces the files search by 200ms and shows results", async () => {
    const props = setup();
    await screen.findByText("Hello thread");
    fireEvent.click(header(/Shared Files/i));
    const input = await screen.findByPlaceholderText("Search files...");
    vi.useFakeTimers();
    fireEvent.change(input, { target: { value: "pdf" } });
    expect(props.onSearchAttachments).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(props.onSearchAttachments).toHaveBeenCalledTimes(1);
    expect(props.onSearchAttachments).toHaveBeenCalledWith("pdf");
    vi.useRealTimers();
    expect(await screen.findByText("found.pdf")).toBeTruthy();
  });

  it("ignores out-of-order search responses", async () => {
    let resolveFirst: (v: ReturnType<typeof att>[]) => void = () => {};
    const search = vi.fn()
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => Promise.resolve([att("3", "second.pdf")]));
    setup({ onSearchAttachments: search });
    await screen.findByText("Hello thread");
    fireEvent.click(header(/Shared Files/i));
    const input = await screen.findByPlaceholderText("Search files...");
    vi.useFakeTimers();
    fireEvent.change(input, { target: { value: "a" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    fireEvent.change(input, { target: { value: "ab" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    vi.useRealTimers();
    expect(await screen.findByText("second.pdf")).toBeTruthy();
    await act(async () => { resolveFirst([att("9", "stale.pdf")]); });
    expect(screen.queryByText("stale.pdf")).toBeNull();
    expect(screen.getByText("second.pdf")).toBeTruthy();
  });

  it("shows nothing-yet for an empty threads body", async () => {
    setup({ threads: [] });
    await waitFor(() => expect(screen.getByText("Nothing here yet")).toBeTruthy());
  });
});
