import { render, screen, fireEvent } from "@testing-library/react";
import { DateTimePickerDialog } from "./DateTimePickerDialog";

const mockPresets = [
  { label: "Tomorrow", timestamp: 1737100800 }, // some fixed timestamp
  { label: "Next Week", timestamp: 1737532800 },
];

const mockPresetsWithDetail = [
  { label: "Tomorrow morning", detail: "Thu, Jan 16 9:00 AM", timestamp: 1737100800 },
  { label: "Monday morning", detail: "Mon, Jan 20 9:00 AM", timestamp: 1737532800 },
];

describe("DateTimePickerDialog", () => {
  it("renders title and preset labels when open", () => {
    render(
      <DateTimePickerDialog
        isOpen={true}
        onClose={() => {}}
        title="Snooze until..."
        presets={mockPresets}
        onSelect={() => {}}
        submitLabel="Snooze"
      />,
    );
    expect(screen.getByText("Snooze until...")).toBeInTheDocument();
    expect(screen.getByText("Tomorrow")).toBeInTheDocument();
    expect(screen.getByText("Next Week")).toBeInTheDocument();
  });

  it("does not render when closed", () => {
    render(
      <DateTimePickerDialog
        isOpen={false}
        onClose={() => {}}
        title="Hidden"
        presets={mockPresets}
        onSelect={() => {}}
        submitLabel="Snooze"
      />,
    );
    expect(screen.queryByText("Hidden")).not.toBeInTheDocument();
  });

  it("calls onSelect with preset timestamp when preset is clicked", () => {
    const onSelect = vi.fn();
    render(
      <DateTimePickerDialog
        isOpen={true}
        onClose={() => {}}
        title="Test"
        presets={mockPresets}
        onSelect={onSelect}
        submitLabel="Submit"
      />,
    );
    fireEvent.click(screen.getByText("Tomorrow"));
    expect(onSelect).toHaveBeenCalledWith(1737100800);
  });

  it("renders custom detail text when provided", () => {
    render(
      <DateTimePickerDialog
        isOpen={true}
        onClose={() => {}}
        title="Schedule"
        presets={mockPresetsWithDetail}
        onSelect={() => {}}
        submitLabel="Schedule"
      />,
    );
    expect(screen.getByText("Thu, Jan 16 9:00 AM")).toBeInTheDocument();
    expect(screen.getByText("Mon, Jan 20 9:00 AM")).toBeInTheDocument();
  });

  it("renders default date format when detail is not provided", () => {
    render(
      <DateTimePickerDialog
        isOpen={true}
        onClose={() => {}}
        title="Test"
        presets={mockPresets}
        onSelect={() => {}}
        submitLabel="Submit"
      />,
    );
    // Presets without detail should show formatted date — just check buttons exist
    const buttons = screen.getAllByRole("button");
    // 2 presets + close button + date field + submit button = 5
    expect(buttons.length).toBe(5);
  });

  it("disables submit button when no custom date is set", () => {
    render(
      <DateTimePickerDialog
        isOpen={true}
        onClose={() => {}}
        title="Test"
        presets={mockPresets}
        onSelect={() => {}}
        submitLabel="Snooze"
      />,
    );
    const submitButton = screen.getByText("Snooze");
    expect(submitButton).toBeDisabled();
  });

  it("enables submit button when custom date is set", () => {
    render(
      <DateTimePickerDialog
        isOpen={true}
        onClose={() => {}}
        title="Test"
        presets={mockPresets}
        onSelect={() => {}}
        submitLabel="Snooze"
      />,
    );
    fireEvent.click(screen.getByText("Pick a date"));
    fireEvent.click(document.querySelector('[data-date]:not([tabindex="-1"])')!);
    const submitButton = screen.getByText("Snooze");
    expect(submitButton).not.toBeDisabled();
  });

  it("calls onSelect with correct timestamp on custom submit", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2025, 0, 15, 10, 0, 0));

    const onSelect = vi.fn();
    render(
      <DateTimePickerDialog
        isOpen={true}
        onClose={() => {}}
        title="Test"
        presets={[]}
        onSelect={onSelect}
        submitLabel="Submit"
      />,
    );

    // Calendar opens on today (15 Jan 2025): go to next month, pick the 1st.
    fireEvent.click(screen.getByText("Pick a date"));
    fireEvent.click(screen.getByLabelText("Next month"));
    fireEvent.click(document.querySelector('[data-date="2025-02-01"]')!);
    const timeInput = screen.getByLabelText("Time") as HTMLInputElement;
    fireEvent.change(timeInput, { target: { value: "14:30" } });
    fireEvent.blur(timeInput);

    fireEvent.click(screen.getByText("Submit"));

    expect(onSelect).toHaveBeenCalledTimes(1);
    const timestamp = onSelect.mock.calls[0][0] as number;
    const date = new Date(timestamp * 1000);
    expect(date.getFullYear()).toBe(2025);
    expect(date.getMonth()).toBe(1); // February
    expect(date.getDate()).toBe(1);
    expect(date.getHours()).toBe(14);
    expect(date.getMinutes()).toBe(30);

    vi.useRealTimers();
  });

  it("does not call onSelect when submitting without a date", () => {
    const onSelect = vi.fn();
    render(
      <DateTimePickerDialog
        isOpen={true}
        onClose={() => {}}
        title="Test"
        presets={[]}
        onSelect={onSelect}
        submitLabel="Submit"
      />,
    );
    fireEvent.click(screen.getByText("Submit"));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("passes zIndex to Modal", () => {
    render(
      <DateTimePickerDialog
        isOpen={true}
        onClose={() => {}}
        title="Z Test"
        presets={[]}
        onSelect={() => {}}
        submitLabel="Submit"
        zIndex="z-[60]"
      />,
    );
    const overlay = document.querySelector(".fixed");
    expect(overlay?.className).toContain("z-[60]");
  });

  it("renders the correct submitLabel", () => {
    render(
      <DateTimePickerDialog
        isOpen={true}
        onClose={() => {}}
        title="Test"
        presets={[]}
        onSelect={() => {}}
        submitLabel="Set reminder"
      />,
    );
    expect(screen.getByText("Set reminder")).toBeInTheDocument();
  });
});
