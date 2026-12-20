import { describe, it, expect } from "vitest";
import { filterTasks, autoTaskControls, parseAutoTaskFilter } from "./taskFilters";
import type { DbTaskWithSubject } from "@/services/db/tasks";

const task = (o: Partial<DbTaskWithSubject>): DbTaskWithSubject => ({
  id: "x", title: "t", description: null, priority: "none", direction: "outgoing", is_completed: 0, completed_at: null,
  source: "manual", done_hint_text: null, ...o,
} as DbTaskWithSubject);

const base = { status: "incomplete" as const, priority: "all" as const, direction: "all" as const, query: "", archiveHours: 0, autoFilter: "all" as const, nowS: 1000 };

describe("filterTasks", () => {
  const tasks = [
    task({ id: "manual" }),
    task({ id: "auto", source: "auto" }),
    task({ id: "hint", source: "auto", done_hint_text: "ecco" }),
    task({ id: "hint-done", source: "auto", done_hint_text: "ecco", is_completed: 1 }),
  ];

  it("'all' shows manual and automatic tasks", () => {
    expect(filterTasks(tasks, base).map((t) => t.id)).toEqual(["manual", "auto", "hint"]);
  });

  it("'hide' hides automatic tasks", () => {
    expect(filterTasks(tasks, { ...base, autoFilter: "hide" }).map((t) => t.id)).toEqual(["manual"]);
  });

  it("'only' shows only automatic tasks", () => {
    expect(filterTasks(tasks, { ...base, autoFilter: "only" }).map((t) => t.id)).toEqual(["auto", "hint"]);
  });

  it("'to confirm' lists open tasks with a maybe-done suggestion, whatever the auto filter", () => {
    expect(filterTasks(tasks, { ...base, status: "to_confirm", autoFilter: "hide" }).map((t) => t.id)).toEqual(["hint"]);
  });

  it("keeps the existing filters working", () => {
    expect(filterTasks(tasks, { ...base, status: "completed" }).map((t) => t.id)).toEqual(["hint-done"]);
    expect(filterTasks(tasks, { ...base, status: "deleted" })).toEqual([]);
  });
});

describe("parseAutoTaskFilter", () => {
  it("defaults to 'all' and reads the stored value", () => {
    expect(parseAutoTaskFilter(null)).toBe("all");
    expect(parseAutoTaskFilter("only")).toBe("only");
    expect(parseAutoTaskFilter("hide")).toBe("hide");
    expect(parseAutoTaskFilter("garbage")).toBe("all");
  });

  it("maps the old on/off switch values", () => {
    expect(parseAutoTaskFilter("false")).toBe("hide");
    expect(parseAutoTaskFilter("true")).toBe("all");
  });
});

describe("autoTaskControls", () => {
  it("with the feature off, hides the controls, shows every task and leaves 'to confirm'", () => {
    expect(autoTaskControls(false, "hide", "to_confirm")).toEqual({ visible: false, autoFilter: "all", status: "incomplete" });
    expect(autoTaskControls(false, "only", "completed")).toEqual({ visible: false, autoFilter: "all", status: "completed" });
  });

  it("with the feature on, the user's choices apply", () => {
    expect(autoTaskControls(true, "only", "to_confirm")).toEqual({ visible: true, autoFilter: "only", status: "to_confirm" });
  });
});
