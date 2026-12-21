import { getDb } from "./connection";

/** Extended view of DbTask with the thread subject joined from the threads table. */
export interface DbTaskWithSubject extends DbTask {
  thread_subject: string | null;
}

export type TaskPriority = "none" | "low" | "medium" | "high" | "urgent";
export type TaskDirection = "incoming" | "outgoing";

export interface DbTask {
  id: string;
  account_id: string | null;
  title: string;
  description: string | null;
  priority: TaskPriority;
  direction: TaskDirection;
  is_completed: number;
  completed_at: number | null;
  due_date: number | null;
  parent_id: string | null;
  thread_id: string | null;
  thread_account_id: string | null;
  sort_order: number;
  recurrence_rule: string | null;
  next_recurrence_at: number | null;
  tags_json: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  /** 1 = soft-deleted because its thread went to Trash (restored with it). */
  deleted_with_thread?: number;
  /** 'auto' = created by the commitment extractor (badge "auto"). */
  source: TaskSource;
  source_message_key: string | null;
  /** Verbatim sentence the auto task was extracted from. */
  evidence: string | null;
  /** "Maybe done" suggestion: never completes the task by itself. */
  done_hint_text: string | null;
  done_hint_from: string | null;
  done_hint_at: number | null;
  done_hint_message_key: string | null;
}

export type TaskSource = "manual" | "auto";

/** An auto task as the commitment prompt sees it (`ref` is 1-based). */
export interface AutoTaskContext {
  ref: number;
  taskId: string | null;
  direction: TaskDirection;
  title: string;
  due: number | null;
  evidence: string | null;
  state: "open" | "discarded";
}

export interface DbTaskTag {
  tag: string;
  account_id: string | null;
  color: string | null;
  sort_order: number;
  created_at: number;
}

export async function getTasksForAccount(
  accountId: string | null,
  includeCompleted = false,
): Promise<DbTask[]> {
  const db = await getDb();
  if (includeCompleted) {
    return db.select<DbTask[]>(
      `SELECT * FROM tasks WHERE (account_id = $1 OR account_id IS NULL) AND parent_id IS NULL AND deleted_at IS NULL
       ORDER BY is_completed ASC, sort_order ASC, created_at DESC`,
      [accountId],
    );
  }
  return db.select<DbTask[]>(
    `SELECT * FROM tasks WHERE (account_id = $1 OR account_id IS NULL) AND parent_id IS NULL AND is_completed = 0 AND deleted_at IS NULL
     ORDER BY sort_order ASC, created_at DESC`,
    [accountId],
  );
}

export async function getTasksByDirection(
  accountId: string | null,
  direction: TaskDirection,
  includeCompleted = false,
): Promise<DbTask[]> {
  const db = await getDb();
  if (includeCompleted) {
    return db.select<DbTask[]>(
      `SELECT * FROM tasks WHERE (account_id = $1 OR account_id IS NULL) AND parent_id IS NULL AND direction = $2 AND deleted_at IS NULL
       ORDER BY is_completed ASC, sort_order ASC, created_at DESC`,
      [accountId, direction],
    );
  }
  return db.select<DbTask[]>(
    `SELECT * FROM tasks WHERE (account_id = $1 OR account_id IS NULL) AND parent_id IS NULL AND direction = $2 AND is_completed = 0 AND deleted_at IS NULL
     ORDER BY sort_order ASC, created_at DESC`,
    [accountId, direction],
  );
}

/**
 * Load all active tasks for an account, joined with their thread subject.
 * Sorted so that threads containing at least one overdue incomplete task appear first,
 * then chronologically by nearest due_date (NULLs last).
 */
export async function getTasksWithSubjects(
  accountId: string | null,
  includeCompleted = false,
): Promise<DbTaskWithSubject[]> {
  const db = await getDb();
  const completedFilter = includeCompleted ? "" : "AND t.is_completed = 0";
  const ORDER_BY = `ORDER BY
       CASE WHEN t.thread_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM tasks t2
         WHERE t2.thread_id = t.thread_id
           AND t2.is_completed = 0
           AND t2.due_date IS NOT NULL
           AND t2.due_date < unixepoch()
           AND t2.deleted_at IS NULL
       ) THEN 0 ELSE 1 END ASC,
       CASE WHEN t.due_date IS NULL THEN 1 ELSE 0 END ASC,
       t.due_date ASC,
       t.created_at DESC`;

  // Unified mode (null): show all tasks across every account
  if (accountId === null) {
    return db.select<DbTaskWithSubject[]>(
      `SELECT t.*, th.subject AS thread_subject
       FROM tasks t
       LEFT JOIN threads th ON th.account_id = t.thread_account_id AND th.id = t.thread_id
       WHERE t.parent_id IS NULL AND t.deleted_at IS NULL ${completedFilter}
       ${ORDER_BY}`,
    );
  }

  return db.select<DbTaskWithSubject[]>(
    `SELECT t.*, th.subject AS thread_subject
     FROM tasks t
     LEFT JOIN threads th ON th.account_id = t.thread_account_id AND th.id = t.thread_id
     WHERE (t.account_id = $1 OR t.account_id IS NULL)
       AND t.parent_id IS NULL
       AND t.deleted_at IS NULL
       ${completedFilter}
     ${ORDER_BY}`,
    [accountId],
  );
}

export async function getTaskById(id: string): Promise<DbTask | null> {
  const db = await getDb();
  const rows = await db.select<DbTask[]>(
    "SELECT * FROM tasks WHERE id = $1",
    [id],
  );
  return rows[0] ?? null;
}

export async function getTasksForThread(
  accountId: string,
  threadId: string,
): Promise<DbTask[]> {
  const db = await getDb();
  return db.select<DbTask[]>(
    `SELECT * FROM tasks WHERE thread_account_id = $1 AND thread_id = $2 AND deleted_at IS NULL
     ORDER BY is_completed ASC, sort_order ASC, created_at DESC`,
    [accountId, threadId],
  );
}

export async function getSubtasks(parentId: string): Promise<DbTask[]> {
  const db = await getDb();
  return db.select<DbTask[]>(
    "SELECT * FROM tasks WHERE parent_id = $1 AND deleted_at IS NULL ORDER BY sort_order ASC, created_at ASC",
    [parentId],
  );
}

export async function insertTask(task: {
  id?: string;
  accountId: string | null;
  title: string;
  description?: string | null;
  priority?: TaskPriority;
  direction?: TaskDirection;
  dueDate?: number | null;
  parentId?: string | null;
  threadId?: string | null;
  threadAccountId?: string | null;
  sortOrder?: number;
  recurrenceRule?: string | null;
  tagsJson?: string;
  source?: TaskSource;
  sourceMessageKey?: string | null;
  evidence?: string | null;
}): Promise<string> {
  const db = await getDb();
  const id = task.id ?? crypto.randomUUID();
  await db.execute(
    `INSERT INTO tasks (id, account_id, title, description, priority, direction, due_date, parent_id, thread_id, thread_account_id, sort_order, recurrence_rule, tags_json, source, source_message_key, evidence)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [
      id,
      task.accountId,
      task.title,
      task.description ?? null,
      task.priority ?? "none",
      task.direction ?? "outgoing",
      task.dueDate ?? null,
      task.parentId ?? null,
      task.threadId ?? null,
      task.threadAccountId ?? null,
      task.sortOrder ?? 0,
      task.recurrenceRule ?? null,
      task.tagsJson ?? "[]",
      task.source ?? "manual",
      task.sourceMessageKey ?? null,
      task.evidence ?? null,
    ],
  );
  return id;
}

export async function updateTask(
  id: string,
  updates: {
    title?: string;
    description?: string | null;
    priority?: TaskPriority;
    direction?: TaskDirection;
    dueDate?: number | null;
    sortOrder?: number;
    recurrenceRule?: string | null;
    nextRecurrenceAt?: number | null;
    tagsJson?: string;
    threadId?: string | null;
    threadAccountId?: string | null;
  },
): Promise<void> {
  const db = await getDb();
  const sets: string[] = ["updated_at = unixepoch()"];
  const params: unknown[] = [];
  let idx = 1;

  if (updates.title !== undefined) {
    sets.push(`title = $${idx++}`);
    params.push(updates.title);
  }
  if (updates.description !== undefined) {
    sets.push(`description = $${idx++}`);
    params.push(updates.description);
  }
  if (updates.priority !== undefined) {
    sets.push(`priority = $${idx++}`);
    params.push(updates.priority);
  }
  if (updates.direction !== undefined) {
    sets.push(`direction = $${idx++}`);
    params.push(updates.direction);
  }
  if (updates.dueDate !== undefined) {
    sets.push(`due_date = $${idx++}`);
    params.push(updates.dueDate);
  }
  if (updates.sortOrder !== undefined) {
    sets.push(`sort_order = $${idx++}`);
    params.push(updates.sortOrder);
  }
  if (updates.recurrenceRule !== undefined) {
    sets.push(`recurrence_rule = $${idx++}`);
    params.push(updates.recurrenceRule);
  }
  if (updates.nextRecurrenceAt !== undefined) {
    sets.push(`next_recurrence_at = $${idx++}`);
    params.push(updates.nextRecurrenceAt);
  }
  if (updates.tagsJson !== undefined) {
    sets.push(`tags_json = $${idx++}`);
    params.push(updates.tagsJson);
  }
  if (updates.threadId !== undefined) {
    sets.push(`thread_id = $${idx++}`);
    params.push(updates.threadId);
  }
  if (updates.threadAccountId !== undefined) {
    sets.push(`thread_account_id = $${idx++}`);
    params.push(updates.threadAccountId);
  }

  params.push(id);
  await db.execute(
    `UPDATE tasks SET ${sets.join(", ")} WHERE id = $${idx}`,
    params,
  );
}

export async function deleteTask(id: string): Promise<void> {
  // Same as hardDeleteTask: a deleted auto task must stay known to the extractor.
  await hardDeleteTask(id);
}

export async function softDeleteTask(id: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE tasks SET deleted_at = unixepoch(), deleted_with_thread = 0, updated_at = unixepoch() WHERE id = $1",
    [id],
  );
}

export async function softDeleteTasksByThread(
  accountId: string,
  threadId: string,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE tasks SET deleted_at = unixepoch(), deleted_with_thread = 0, updated_at = unixepoch() WHERE thread_account_id = $1 AND thread_id = $2 AND deleted_at IS NULL",
    [accountId, threadId],
  );
}

export async function restoreTask(id: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE tasks SET deleted_at = NULL, deleted_with_thread = 0, updated_at = unixepoch() WHERE id = $1",
    [id],
  );
}

export async function getDeletedTasksForThread(
  accountId: string,
  threadId: string,
): Promise<DbTask[]> {
  const db = await getDb();
  return db.select<DbTask[]>(
    `SELECT * FROM tasks WHERE thread_account_id = $1 AND thread_id = $2 AND deleted_at IS NOT NULL
     ORDER BY deleted_at DESC`,
    [accountId, threadId],
  );
}

export async function getDeletedTasksWithSubjects(
  accountId: string | null,
): Promise<DbTaskWithSubject[]> {
  const db = await getDb();
  if (accountId === null) {
    return db.select<DbTaskWithSubject[]>(
      `SELECT t.*, th.subject AS thread_subject
       FROM tasks t
       LEFT JOIN threads th ON th.account_id = t.thread_account_id AND th.id = t.thread_id
       WHERE t.parent_id IS NULL AND t.deleted_at IS NOT NULL
       ORDER BY t.deleted_at DESC`,
    );
  }
  return db.select<DbTaskWithSubject[]>(
    `SELECT t.*, th.subject AS thread_subject
     FROM tasks t
     LEFT JOIN threads th ON th.account_id = t.thread_account_id AND th.id = t.thread_id
     WHERE (t.account_id = $1 OR t.account_id IS NULL)
       AND t.parent_id IS NULL
       AND t.deleted_at IS NOT NULL
     ORDER BY t.deleted_at DESC`,
    [accountId],
  );
}

export async function restoreDeletedTasksByThread(
  accountId: string,
  threadId: string,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE tasks SET deleted_at = NULL, deleted_with_thread = 0, updated_at = unixepoch() WHERE thread_account_id = $1 AND thread_id = $2 AND deleted_at IS NOT NULL",
    [accountId, threadId],
  );
}

/**
 * Trashing a thread soft-deletes its OPEN auto tasks (created by the commitment
 * extractor): the mail they came from is gone, so the reminder is too. Manual
 * tasks and completed ones are left alone. `deleted_with_thread = 1` marks them
 * so restoring the thread out of Trash (or undoing the trash) brings back exactly
 * these and not tasks the user deleted by hand. Returns how many were deleted.
 */
export async function softDeleteAutoTasksForTrashedThread(
  accountId: string,
  threadId: string,
): Promise<number> {
  const db = await getDb();
  const res = await db.execute(
    `UPDATE tasks SET deleted_at = unixepoch(), deleted_with_thread = 1, updated_at = unixepoch()
     WHERE thread_account_id = $1 AND thread_id = $2 AND source = 'auto'
       AND is_completed = 0 AND deleted_at IS NULL`,
    [accountId, threadId],
  );
  return res.rowsAffected;
}

/** Reverse of softDeleteAutoTasksForTrashedThread, when the thread leaves Trash. */
export async function restoreAutoTasksForUntrashedThread(
  accountId: string,
  threadId: string,
): Promise<number> {
  const db = await getDb();
  const res = await db.execute(
    `UPDATE tasks SET deleted_at = NULL, deleted_with_thread = 0, updated_at = unixepoch()
     WHERE thread_account_id = $1 AND thread_id = $2 AND deleted_with_thread = 1 AND deleted_at IS NOT NULL`,
    [accountId, threadId],
  );
  return res.rowsAffected;
}

// A deleted auto task must stay known to the commitment extractor after the
// row is gone, or the next postponement in its thread would recreate it.
export async function hardDeleteTask(id: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT OR IGNORE INTO auto_task_tombstones (id, account_id, thread_id, thread_account_id, direction, title, evidence)
     SELECT id, account_id, thread_id, thread_account_id, direction, title, evidence FROM tasks
     WHERE id = $1 AND source = 'auto' AND thread_id IS NOT NULL`,
    [id],
  );
  await db.execute("DELETE FROM tasks WHERE id = $1", [id]);
}

export async function purgeOldDeletedTasks(retentionDays = 7): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT OR IGNORE INTO auto_task_tombstones (id, account_id, thread_id, thread_account_id, direction, title, evidence)
     SELECT id, account_id, thread_id, thread_account_id, direction, title, evidence FROM tasks
     WHERE source = 'auto' AND thread_id IS NOT NULL
       AND deleted_at IS NOT NULL AND deleted_at < (unixepoch() - $1 * 86400)`,
    [retentionDays],
  );
  await db.execute(
    "DELETE FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at < (unixepoch() - $1 * 86400)",
    [retentionDays],
  );
}

export async function purgeOldCompletedTasks(retentionDays: number): Promise<void> {
  const db = await getDb();
  await db.execute(
    "DELETE FROM tasks WHERE is_completed = 1 AND completed_at IS NOT NULL AND completed_at < (unixepoch() - $1 * 86400) AND deleted_at IS NULL",
    [retentionDays],
  );
}

export async function completeTask(id: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE tasks SET is_completed = 1, completed_at = unixepoch(), updated_at = unixepoch() WHERE id = $1",
    [id],
  );
}

export async function uncompleteTask(id: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE tasks SET is_completed = 0, completed_at = NULL, updated_at = unixepoch() WHERE id = $1",
    [id],
  );
}

export async function reorderTasks(
  taskIds: string[],
): Promise<void> {
  const db = await getDb();
  for (let i = 0; i < taskIds.length; i++) {
    await db.execute(
      "UPDATE tasks SET sort_order = $1, updated_at = unixepoch() WHERE id = $2",
      [i, taskIds[i]],
    );
  }
}

export async function getTaskBadgeCounts(): Promise<
  Array<{ account_id: string | null; active: number; overdue: number }>
> {
  const db = await getDb();
  return db.select<Array<{ account_id: string | null; active: number; overdue: number }>>(
    `SELECT account_id,
            COUNT(*) as active,
            SUM(CASE WHEN due_date IS NOT NULL AND due_date < unixepoch() THEN 1 ELSE 0 END) as overdue
     FROM tasks
     WHERE is_completed = 0 AND deleted_at IS NULL AND parent_id IS NULL
     GROUP BY account_id`,
  );
}

export async function getIncompleteTaskCount(
  accountId: string | null,
): Promise<number> {
  const db = await getDb();
  if (accountId === null) {
    const rows = await db.select<{ count: number }[]>(
      "SELECT COUNT(*) as count FROM tasks WHERE is_completed = 0 AND deleted_at IS NULL",
    );
    return rows[0]?.count ?? 0;
  }
  const rows = await db.select<{ count: number }[]>(
    "SELECT COUNT(*) as count FROM tasks WHERE (account_id = $1 OR account_id IS NULL) AND is_completed = 0 AND deleted_at IS NULL",
    [accountId],
  );
  return rows[0]?.count ?? 0;
}

export async function getTaskTags(
  accountId: string | null,
): Promise<DbTaskTag[]> {
  const db = await getDb();
  return db.select<DbTaskTag[]>(
    "SELECT * FROM task_tags WHERE account_id = $1 OR account_id IS NULL ORDER BY sort_order ASC",
    [accountId],
  );
}

export async function upsertTaskTag(
  tag: string,
  accountId: string | null,
  color?: string | null,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT INTO task_tags (tag, account_id, color)
     VALUES ($1, $2, $3)
     ON CONFLICT(tag, account_id) DO UPDATE SET color = $3`,
    [tag, accountId, color ?? null],
  );
}

export async function deleteTaskTag(
  tag: string,
  accountId: string | null,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "DELETE FROM task_tags WHERE tag = $1 AND account_id = $2",
    [tag, accountId],
  );
}

/**
 * The auto tasks of a thread as context for the commitment extractor: open
 * ones (can be postponed or marked maybe-done) and discarded ones (soft-deleted
 * or tombstoned — the model must not recreate them). Completed tasks are left out.
 */
export async function getAutoTasksForThread(
  threadAccountId: string,
  threadId: string,
): Promise<AutoTaskContext[]> {
  const db = await getDb();
  const tasks = await db.select<
    { id: string; direction: TaskDirection; title: string; due_date: number | null; evidence: string | null; deleted_at: number | null }[]
  >(
    `SELECT id, direction, title, due_date, evidence, deleted_at FROM tasks
     WHERE thread_account_id = $1 AND thread_id = $2 AND source = 'auto' AND is_completed = 0
     ORDER BY created_at ASC`,
    [threadAccountId, threadId],
  );
  const tombs = await db.select<{ id: string; direction: TaskDirection; title: string; evidence: string | null }[]>(
    `SELECT id, direction, title, evidence FROM auto_task_tombstones
     WHERE thread_account_id = $1 AND thread_id = $2 ORDER BY deleted_at ASC`,
    [threadAccountId, threadId],
  );
  const ctx: AutoTaskContext[] = tasks.map((t, i) => ({
    ref: i + 1,
    taskId: t.id,
    direction: t.direction,
    title: t.title,
    due: t.due_date,
    evidence: t.evidence,
    state: t.deleted_at == null ? "open" : "discarded",
  }));
  for (const t of tombs) {
    ctx.push({ ref: ctx.length + 1, taskId: null, direction: t.direction, title: t.title, due: null, evidence: t.evidence, state: "discarded" });
  }
  return ctx;
}

export async function setDoneHint(
  id: string,
  hint: { text: string; from: string; at: number; messageKey: string } | null,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE tasks SET done_hint_text = $1, done_hint_from = $2, done_hint_at = $3, done_hint_message_key = $4,
       updated_at = unixepoch() WHERE id = $5`,
    [hint?.text ?? null, hint?.from ?? null, hint?.at ?? null, hint?.messageKey ?? null, id],
  );
}

/** A postponement: new due date, with the previous one kept as a note in the description. */
export async function rescheduleAutoTask(id: string, dueDate: number | null, note: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE tasks SET due_date = $1,
       description = CASE WHEN description IS NULL OR description = '' THEN $2 ELSE description || char(10) || char(10) || $2 END,
       updated_at = unixepoch()
     WHERE id = $3`,
    [dueDate, note, id],
  );
}

/**
 * An auto task from this message and sentence already exists (deleted ones
 * included): a retry after a failed DB write must not insert it again.
 */
export async function autoTaskExists(sourceMessageKey: string, evidence: string): Promise<boolean> {
  const db = await getDb();
  const rows = await db.select<{ x: number }[]>(
    `SELECT 1 AS x FROM tasks
     WHERE source = 'auto' AND source_message_key = $1 AND evidence = $2 LIMIT 1`,
    [sourceMessageKey, evidence],
  );
  return rows.length > 0;
}
