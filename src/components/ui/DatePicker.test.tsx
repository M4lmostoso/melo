import { useRef, useState } from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { DatePickerPopover, DateField, TimeField, parseTimeInput, parseDateValue, toDateValue } from "./DatePicker";
import { setLocale } from "@/i18n";

function Harness({ onSelect = vi.fn(), onClose = vi.fn(), value = "2026-12-24" }: {
  onSelect?: (v: string) => void;
  onClose?: () => void;
  value?: string;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={ref}>anchor</button>
      <DatePickerPopover anchorRef={ref} open value={value} onSelect={onSelect} onClose={onClose} clearable />
    </>
  );
}

describe("DatePicker", () => {
  afterEach(() => setLocale("en-US"));

  it("parses and formats YYYY-MM-DD without a timezone shift", () => {
    const d = parseDateValue("2026-03-01")!;
    expect(d.getDate()).toBe(1);
    expect(toDateValue(d)).toBe("2026-03-01");
    expect(parseDateValue("garbage")).toBeNull();
  });

  it("renders month and weekdays in the UI language, Monday first in Italian", () => {
    setLocale("it-IT");
    render(<Harness />);
    expect(screen.getByText("Dicembre 2026")).toBeInTheDocument();
    // 1 Dec 2026 is a Tuesday: a Monday-first grid starts on 30 Nov.
    const first = screen.getByRole("grid").querySelector("button")!;
    expect(first.getAttribute("data-date")).toBe("2026-11-30");
    expect(screen.getByText("Oggi")).toBeInTheDocument();
  });

  it("starts the week on Sunday in US English", () => {
    render(<Harness />);
    const first = screen.getByRole("grid").querySelector("button")!;
    expect(first.getAttribute("data-date")).toBe("2026-11-29");
  });

  it("selects a day and closes", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(<Harness onSelect={onSelect} onClose={onClose} />);
    fireEvent.click(screen.getByRole("grid").querySelector('[data-date="2026-12-31"]')!);
    expect(onSelect).toHaveBeenCalledWith("2026-12-31");
    expect(onClose).toHaveBeenCalled();
  });

  it("moves between months", () => {
    render(<Harness />);
    fireEvent.click(screen.getByLabelText("Next month"));
    expect(screen.getByText("January 2027")).toBeInTheDocument();
  });

  it("Escape closes without reaching document listeners (a parent Modal)", () => {
    const onClose = vi.fn();
    const modalEscape = vi.fn();
    document.addEventListener("keydown", modalEscape);
    render(<Harness onClose={onClose} />);
    fireEvent.keyDown(screen.getByRole("grid"), { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
    expect(modalEscape).not.toHaveBeenCalled();
    document.removeEventListener("keydown", modalEscape);
  });

  it("opens above the anchor when there is no room below", () => {
    render(<Harness />);
    const anchor = screen.getByText("anchor");
    const panel = screen.getByRole("dialog");
    Object.defineProperty(panel, "offsetHeight", { value: 300, configurable: true });
    Object.defineProperty(panel, "offsetWidth", { value: 256, configurable: true });
    anchor.getBoundingClientRect = () =>
      ({ top: window.innerHeight - 40, bottom: window.innerHeight - 20, left: 10, right: 60, width: 50, height: 20 }) as DOMRect;
    fireEvent(window, new Event("resize"));
    expect(parseFloat(panel.style.top)).toBe(window.innerHeight - 40 - 6 - 300);
  });

  it("DateField shows the picked date and clears it", () => {
    function Field() {
      const [v, setV] = useState("2026-12-24");
      return <DateField value={v} onChange={setV} clearable />;
    }
    render(<Field />);
    expect(screen.getByText("Dec 24, 2026")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Clear"));
    expect(screen.getByText("Pick a date")).toBeInTheDocument();
  });
});

describe("TimeField", () => {
  it("parses loose time input as 24h", () => {
    expect(parseTimeInput("930")).toBe("09:30");
    expect(parseTimeInput("9:5")).toBe("09:05");
    expect(parseTimeInput("21")).toBe("21:00");
    expect(parseTimeInput("14.45")).toBe("14:45");
    expect(parseTimeInput("25:00")).toBeNull();
    expect(parseTimeInput("abc")).toBeNull();
  });

  it("commits on blur and reverts invalid input", () => {
    const onChange = vi.fn();
    function Field() {
      const [v, setV] = useState("09:00");
      return <TimeField value={v} onChange={(x) => { onChange(x); setV(x); }} />;
    }
    render(<Field />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "1730" } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledWith("17:30");
    fireEvent.change(input, { target: { value: "nope" } });
    fireEvent.blur(input);
    expect(input.value).toBe("17:30");
  });

  it("steps by 15 minutes with the arrow keys", () => {
    const onChange = vi.fn();
    render(<TimeField value="23:50" onChange={onChange} />);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "ArrowUp" });
    expect(onChange).toHaveBeenCalledWith("00:05");
  });
});
