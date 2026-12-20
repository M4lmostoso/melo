import { render, screen, fireEvent } from "@testing-library/react";
import { TaskItem } from "./TaskItem";
import type { DbTask } from "@/services/db/tasks";

function makeTask(overrides: Partial<DbTask> = {}): DbTask {
  return {
    id: "t1",
    account_id: "acc1",
    title: "Test task",
    description: null,
    priority: "none",
    is_completed: 0,
    completed_at: null,
    due_date: null,
    parent_id: null,
    thread_id: null,
    thread_account_id: null,
    sort_order: 0,
    recurrence_rule: null,
    next_recurrence_at: null,
    tags_json: "[]",
    created_at: 1000,
    updated_at: 1000,
    ...overrides,
  };
}

describe("TaskItem", () => {
  it("renders task title", () => {
    render(
      <TaskItem
        task={makeTask({ title: "Buy groceries" })}
        onToggleComplete={vi.fn()}
      />,
    );
    expect(screen.getByText("Buy groceries")).toBeInTheDocument();
  });

  it("shows completed styling", () => {
    render(
      <TaskItem
        task={makeTask({ is_completed: 1, title: "Done task" })}
        onToggleComplete={vi.fn()}
      />,
    );
    const title = screen.getByText("Done task");
    expect(title.className).toContain("line-through");
  });

  it("calls onToggleComplete when checkbox clicked", () => {
    const onToggle = vi.fn();
    render(
      <TaskItem
        task={makeTask()}
        onToggleComplete={onToggle}
      />,
    );
    // Click the circle button (first button in the component)
    const buttons = screen.getAllByRole("button");
    fireEvent.click(buttons[0]!);
    expect(onToggle).toHaveBeenCalledWith("t1", true);
  });

  it("renders tags", () => {
    render(
      <TaskItem
        task={makeTask({ tags_json: '["urgent","work"]' })}
        onToggleComplete={vi.fn()}
      />,
    );
    expect(screen.getByText("urgent")).toBeInTheDocument();
    expect(screen.getByText("work")).toBeInTheDocument();
  });

  it("shows due date badge", () => {
    const tomorrow = Math.floor(Date.now() / 1000) + 86400;
    render(
      <TaskItem
        task={makeTask({ due_date: tomorrow })}
        onToggleComplete={vi.fn()}
      />,
    );
    expect(screen.getByText("Tomorrow")).toBeInTheDocument();
  });

  describe("inline due date editor", () => {
    const tomorrow = Math.floor(Date.now() / 1000) + 86400;

    function openEditor(onDueDateChange: () => void) {
      render(
        <TaskItem
          task={makeTask({ due_date: tomorrow })}
          onToggleComplete={vi.fn()}
          onDueDateChange={onDueDateChange}
        />,
      );
      fireEvent.click(screen.getByText("Tomorrow"));
      return screen.getByRole("dialog");
    }

    it("opens Melo's date picker, not the native input", () => {
      openEditor(vi.fn());
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      expect(document.querySelector('input[type="date"]')).toBeNull();
    });

    it("commits the picked day", () => {
      const onDueDateChange = vi.fn();
      const dialog = openEditor(onDueDateChange);
      const today = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const value = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
      fireEvent.click(dialog.querySelector(`[data-date="${value}"]`)!);
      expect(onDueDateChange).toHaveBeenCalledWith(
        "t1",
        Math.floor(new Date(value).getTime() / 1000),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("clears the due date from the picker", () => {
      const onDueDateChange = vi.fn();
      openEditor(onDueDateChange);
      fireEvent.click(screen.getByText("Clear"));
      expect(onDueDateChange).toHaveBeenCalledWith("t1", null);
    });

    it("discards on Escape", () => {
      const onDueDateChange = vi.fn();
      openEditor(onDueDateChange);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onDueDateChange).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByText("Tomorrow")).toBeInTheDocument();
    });
  });

  describe("auto tasks", () => {
    const auto = (o: Partial<DbTask> = {}) =>
      makeTask({ source: "auto", evidence: "Ti mando i disegni lunedì", ...o } as Partial<DbTask>);

    it("shows the auto badge only on automatic tasks", () => {
      const { rerender } = render(<TaskItem task={auto()} onToggleComplete={vi.fn()} />);
      expect(screen.getByText("auto")).toBeInTheDocument();
      rerender(<TaskItem task={makeTask({ source: "manual" } as Partial<DbTask>)} onToggleComplete={vi.fn()} />);
      expect(screen.queryByText("auto")).not.toBeInTheDocument();
    });

    it("shows the maybe-done row with its sentence and sender", () => {
      render(
        <TaskItem
          task={auto({ done_hint_text: "in allegato i disegni", done_hint_from: "Rossi", done_hint_at: 1_800_000_000 } as Partial<DbTask>)}
          onToggleComplete={vi.fn()}
        />,
      );
      expect(screen.getByText(/Maybe done/)).toBeInTheDocument();
      expect(screen.getByText(/in allegato i disegni/)).toBeInTheDocument();
      expect(screen.getByText(/Rossi/)).toBeInTheDocument();
    });

    it("hides the maybe-done row on a completed task", () => {
      render(
        <TaskItem
          task={auto({ is_completed: 1, done_hint_text: "in allegato i disegni" } as Partial<DbTask>)}
          onToggleComplete={vi.fn()}
        />,
      );
      expect(screen.queryByText(/Maybe done/)).not.toBeInTheDocument();
    });

    it("Complete completes the task, Not yet dismisses the suggestion", () => {
      const onToggle = vi.fn();
      const onDismiss = vi.fn();
      render(
        <TaskItem
          task={auto({ done_hint_text: "in allegato i disegni", done_hint_from: "Rossi" } as Partial<DbTask>)}
          onToggleComplete={onToggle}
          onDismissDoneHint={onDismiss}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Complete" }));
      expect(onToggle).toHaveBeenCalledWith("t1", true);
      expect(onDismiss).toHaveBeenCalledWith("t1");
      onDismiss.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Not yet" }));
      expect(onDismiss).toHaveBeenCalledWith("t1");
    });
  });
});
