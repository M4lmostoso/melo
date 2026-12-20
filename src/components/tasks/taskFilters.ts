import type { DbTaskWithSubject, TaskPriority } from "@/services/db/tasks";
import type { TaskFilterStatus, TaskDirectionFilter, AutoTaskFilter } from "@/stores/taskStore";

/** Stored as `tasks_show_auto`; the old on/off switch wrote "true"/"false". */
export function parseAutoTaskFilter(raw: string | null): AutoTaskFilter {
  if (raw === "only" || raw === "hide" || raw === "all") return raw;
  if (raw === "false") return "hide";
  return "all";
}

export interface TaskFilterOptions {
  status: TaskFilterStatus;
  priority: TaskPriority | "all";
  direction: TaskDirectionFilter;
  query: string;
  /** Completed tasks stay visible under "active" for this many hours (0 = never). */
  archiveHours: number;
  /** Automatic tasks: all, only them, or hidden. Ignored by "to confirm", which would otherwise look empty. */
  autoFilter: AutoTaskFilter;
  nowS: number;
}

export function filterTasks(tasks: DbTaskWithSubject[], o: TaskFilterOptions): DbTaskWithSubject[] {
  if (o.status === "deleted") return [];
  let result = tasks;

  if (o.status === "to_confirm") {
    result = result.filter((t) => !t.is_completed && !!t.done_hint_text);
  } else {
    if (o.autoFilter === "hide") result = result.filter((t) => t.source !== "auto");
    else if (o.autoFilter === "only") result = result.filter((t) => t.source === "auto");
    if (o.status === "completed") {
      result = result.filter((t) => t.is_completed);
    } else if (o.status === "incomplete") {
      result = result.filter((t) => {
        if (!t.is_completed) return true;
        if (o.archiveHours > 0 && t.completed_at !== null) {
          return t.completed_at > o.nowS - o.archiveHours * 3600;
        }
        return false;
      });
    }
  }

  if (o.priority !== "all") result = result.filter((t) => t.priority === o.priority);
  if (o.direction !== "all") result = result.filter((t) => t.direction === o.direction);

  if (o.query.trim()) {
    const q = o.query.toLowerCase();
    result = result.filter(
      (t) => t.title.toLowerCase().includes(q) || t.description?.toLowerCase().includes(q),
    );
  }
  return result;
}

/**
 * The automatic-tasks menu and the "to confirm" filter exist only while
 * commitment extraction is on. Off, they are hidden and neutral: every task is
 * shown (a menu left on "hide" or "only" would filter with no visible control),
 * and a lingering "to confirm" status falls back to the active list.
 */
export function autoTaskControls(
  featureOn: boolean,
  autoFilter: AutoTaskFilter,
  status: TaskFilterStatus,
): { visible: boolean; autoFilter: AutoTaskFilter; status: TaskFilterStatus } {
  if (featureOn) return { visible: true, autoFilter, status };
  return { visible: false, autoFilter: "all", status: status === "to_confirm" ? "incomplete" : status };
}
