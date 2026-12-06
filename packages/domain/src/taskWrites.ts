/**
 * Task mutation persistence.
 *
 * REST, CalDAV, capture, the scheduler, timezone rebase, the agent store, and
 * undo all persist task rows through this module. That makes the physical row
 * shape, revision bump, activity row, completion row, and delivery-cancellation
 * policy one implementation instead of seven drifting copies.
 *
 * The package takes every database handle explicitly. The app server keeps a
 * thin `taskMutationService` wrapper that resolves its process singleton; the
 * package itself never imports getDb.
 */
import type { BetterDb } from "@morrow/db";
import { nowIso } from "@morrow/shared";
import {
  cancelPendingDeliveriesForTask,
  cancelPendingDeliveriesForTaskIds,
  deletePendingDeliveriesForTask,
} from "./deliveries.js";
import { writeActivityTx } from "./activity.js";
import type { TaskCompletionRow, TaskRow } from "./types.js";

export type TaskWriteMode = "create" | "update" | "delete";
export type TaskDeliveryPolicy = "none" | "all" | "lost-access";

export interface TaskCompletionInput {
  /** Explicit id when the caller already built a completion snapshot. */
  id?: string;
  key: string;
  status: "completed" | "skipped";
  at: string;
  source: "user" | "scheduler" | "import";
}

export interface TaskPersistInput {
  mode: TaskWriteMode;
  before: TaskRow | null;
  after: TaskRow;
  actor: "user" | "caldav" | "capture-token" | "agent" | "scheduler";
  actorId: string;
  action: string;
  summary: string;
  eventType: string;
  /** Activity-only view (e.g. include the completion row); never persisted. */
  activityAfter?: unknown;
  deliveryPolicy?: TaskDeliveryPolicy;
  completion?: TaskCompletionInput | null;
  opId?: string | null;
  /** Group several task writes under one undoable activity batch. */
  batchId?: string | null;
  /** Extra statements that must commit/rollback with the task row. */
  txWork?: (persistedAfter: TaskRow) => void;
}

export interface TaskPersistResult {
  before: TaskRow | null;
  after: TaskRow;
  event: {
    type: string;
    entityKind: "task";
    entityId: string;
    rev: number;
  } | null;
}

/** Exact physical columns a task writer may set. */
export const TASK_WRITE_COLUMNS = [
  "id",
  "user_id",
  "list_id",
  "title",
  "notes",
  "ical_uid",
  "caldav_href",
  "ical_sequence",
  "status",
  "priority",
  "due_at",
  "due_date",
  "all_day",
  "timezone",
  "remind_at",
  "reminder_time_local",
  "remind_offset_minutes",
  "snoozed_until",
  "dtstart_local",
  "next_occurrence_at",
  "next_occurrence_local",
  "occurrence_seq",
  "rrule",
  "recurrence_until_utc",
  "recurrence_until_date",
  "recurrence_count",
  "wkst",
  "recurrence_mode",
  "clamp_policy",
  "series_ended_at",
  "missed_count",
  "completed_at",
  "sort_key",
  "created_by",
  "updated_by",
  "rev",
  "created_at",
  "updated_at",
  "deleted_at",
] as const;

type TaskWriteColumn = (typeof TASK_WRITE_COLUMNS)[number];
const TASK_WRITE_COLUMN_SET = new Set<string>(TASK_WRITE_COLUMNS);

/**
 * Columns an undo snapshot may restore. Identity (`id`), ownership
 * (`user_id`), revision and clocks are owned by the undo engine itself; every
 * other physical column is restorable. Unknown keys fail closed.
 */
const TASK_UNDO_WRITABLE = new Set<string>([
  "list_id",
  "title",
  "notes",
  "ical_uid",
  "caldav_href",
  "ical_sequence",
  "status",
  "priority",
  "due_at",
  "due_date",
  "all_day",
  "timezone",
  "remind_at",
  "reminder_time_local",
  "remind_offset_minutes",
  "snoozed_until",
  "dtstart_local",
  "next_occurrence_at",
  "next_occurrence_local",
  "occurrence_seq",
  "rrule",
  "recurrence_until_utc",
  "recurrence_until_date",
  "recurrence_count",
  "wkst",
  "recurrence_mode",
  "clamp_policy",
  "series_ended_at",
  "missed_count",
  "completed_at",
  "sort_key",
  "created_by",
  "updated_by",
  "deleted_at",
]);

const SAFE_COLUMN_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** SQLite computes these; they can appear in SELECT * snapshots but never be written. */
const TASK_GENERATED_COLUMNS = new Set<string>(["sort_day_key", "sort_ts"]);

/** Full row in undo snapshots, minus identity/ownership/clock columns. */
const TASK_FULL_UNDO_PROTECTED = new Set<string>([
  "id",
  "user_id",
  "rev",
  "created_at",
  "updated_at",
]);

function assertColumn(column: string): TaskWriteColumn {
  if (!TASK_WRITE_COLUMN_SET.has(column) || !SAFE_COLUMN_RE.test(column)) {
    throw new Error(`Non-writable task column: ${column.slice(0, 64)}`);
  }
  return column as TaskWriteColumn;
}

function rowValue(row: TaskRow, column: string): unknown {
  return (row as unknown as Record<string, unknown>)[column] ?? null;
}

/**
 * CalDAV SEQUENCE is not in every row literal (REST create does not set it).
 * Create defaults to 0; an update preserves the existing value when the after
 * row omitted it, so a REST edit cannot reset a client's sequence.
 */
function columnValue(
  row: TaskRow,
  column: string,
  fallback: TaskRow | null,
): unknown {
  if (column === "ical_sequence") {
    const value = (row as { ical_sequence?: unknown }).ical_sequence;
    if (typeof value === "number") return value;
    const previous = (fallback as { ical_sequence?: unknown } | null)
      ?.ical_sequence;
    return typeof previous === "number" ? previous : 0;
  }
  return rowValue(row, column);
}

/** Insert one task row from a column→value map (capture, agent create, …). */
export function insertTaskRow(
  db: BetterDb,
  values: Record<string, unknown>,
): void {
  const columns = Object.keys(values);
  if (columns.length === 0) throw new Error("Cannot insert an empty task row");
  for (const column of columns) assertColumn(column);
  db.prepare(
    `INSERT INTO tasks (${columns.join(", ")})
     VALUES (${columns.map(() => "?").join(", ")})`,
  ).run(...columns.map((column) => values[column] ?? null));
}

/**
 * Update named columns on one task row. `bumpRev` defaults to true because
 * almost every task mutation is a revision; schedule re-derivation passes it
 * off to preserve the original single-revision behaviour.
 */
export function updateTaskRow(
  db: BetterDb,
  id: string,
  fields: Record<string, unknown>,
  options: {
    bumpRev?: boolean;
    updatedAt?: string | null;
    updatedBy?: string | null;
    requireLive?: boolean;
  } = {},
): void {
  const assignments: string[] = [];
  const args: unknown[] = [];
  for (const [column, value] of Object.entries(fields)) {
    assertColumn(column);
    assignments.push(`${column} = ?`);
    args.push(value ?? null);
  }
  if (options.bumpRev !== false && !("rev" in fields)) {
    assignments.push("rev = rev + 1");
  }
  if (options.updatedAt !== undefined && !("updated_at" in fields)) {
    assignments.push("updated_at = ?");
    args.push(options.updatedAt);
  }
  if (options.updatedBy !== undefined && !("updated_by" in fields)) {
    assignments.push("updated_by = ?");
    args.push(options.updatedBy);
  }
  if (assignments.length === 0) return;
  args.push(id);
  db.prepare(
    `UPDATE tasks SET ${assignments.join(", ")} WHERE id = ?${
      options.requireLive ? " AND deleted_at IS NULL" : ""
    }`,
  ).run(...args);
}

/** Bump a task's revision without changing content (CalDAV journal touch). */
export function bumpTaskRev(db: BetterDb, id: string, at: string): void {
  db.prepare(
    "UPDATE tasks SET rev = rev + 1, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
  ).run(at, id);
}

/** Soft-delete one task row with an explicit revision. */
export function softDeleteTaskRow(
  db: BetterDb,
  id: string,
  options: {
    deletedAt: string;
    updatedAt: string;
    updatedBy?: string | null;
    rev?: number;
  },
): void {
  if (typeof options.rev === "number") {
    db.prepare(
      `UPDATE tasks
          SET deleted_at = ?, rev = ?, updated_at = ?, updated_by = ?
        WHERE id = ?`,
    ).run(
      options.deletedAt,
      options.rev,
      options.updatedAt,
      options.updatedBy ?? null,
      id,
    );
  } else {
    db.prepare(
      `UPDATE tasks
          SET deleted_at = ?, rev = rev + 1, updated_at = ?, updated_by = ?
        WHERE id = ?`,
    ).run(options.deletedAt, options.updatedAt, options.updatedBy ?? null, id);
  }
}

/**
 * Unlink every task in a list (REST/CalDAV collection delete), preserving the
 * original "member tasks survive as Inbox tasks" behaviour.
 */
export function unlinkTasksFromList(
  db: BetterDb,
  listId: string,
  at: string,
): void {
  db.prepare(
    "UPDATE tasks SET list_id = NULL, rev = rev + 1, updated_at = ? WHERE list_id = ?",
  ).run(at, listId);
}

/** Restore a trashed task row, optionally rebinding it to an accessible list. */
export function restoreTaskFromTrash(
  db: BetterDb,
  id: string,
  listId: string | null,
  at: string,
): number {
  return Number(
    db
      .prepare(
        `UPDATE tasks
            SET deleted_at = NULL, list_id = ?, rev = rev + 1, updated_at = ?
          WHERE id = ?`,
      )
      .run(listId, at, id).changes,
  );
}

/** Permanently remove a trashed task row (attachment bytes are caller-owned). */
export function purgeTaskRow(db: BetterDb, id: string): number {
  return Number(db.prepare("DELETE FROM tasks WHERE id = ?").run(id).changes);
}

/** Reattach tasks that fell back to Inbox when their list was trashed. */
export function reattachTasksToList(
  db: BetterDb,
  listId: string,
  taskIds: readonly string[],
  at: string,
): number {
  const ids = [...new Set(taskIds.filter((id) => id !== ""))];
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => "?").join(", ");
  return Number(
    db
      .prepare(
        `UPDATE tasks
            SET list_id = ?, rev = rev + 1, updated_at = ?
          WHERE id IN (${placeholders}) AND list_id IS NULL AND deleted_at IS NULL`,
      )
      .run(listId, at, ...ids).changes,
  );
}

/** Restore a prior snapshot over a live task row (agent undo helper). */
export function restoreTaskRowFields(
  db: BetterDb,
  id: string,
  snapshot: Record<string, unknown>,
  at: string,
): void {
  const columns: string[] = [];
  for (const column of Object.keys(snapshot)) {
    if (TASK_GENERATED_COLUMNS.has(column)) continue;
    if (!TASK_UNDO_WRITABLE.has(column) || !SAFE_COLUMN_RE.test(column)) {
      throw new Error(
        `Undo snapshot contains a non-undoable task column: ${column.slice(0, 64)}`,
      );
    }
    columns.push(column);
  }
  const assignments = columns.map((column) => `"${column}" = ?`);
  assignments.push("rev = rev + 1", "updated_at = ?");
  db.prepare(
    `UPDATE tasks SET ${assignments.join(", ")} WHERE id = ?`,
  ).run(
    ...columns.map((column) => snapshot[column] ?? null),
    at,
    id,
  );
}

/**
 * Restore a full before snapshot (delete undo). Updates in place when the row
 * still exists, otherwise re-inserts it. `rev` is bumped and `updated_at` is
 * now; `user_id` may come from the snapshot because restore is the one path
 * that recreates a purged row.
 */
export function restoreTaskRowSnapshot(
  db: BetterDb,
  id: string,
  snapshot: Record<string, unknown>,
  now: string,
): Record<string, unknown> {
  const columns: string[] = [];
  for (const column of Object.keys(snapshot)) {
    if (TASK_GENERATED_COLUMNS.has(column)) continue;
    if (TASK_FULL_UNDO_PROTECTED.has(column) || column === "deleted_at") {
      continue;
    }
    if (
      !TASK_WRITE_COLUMN_SET.has(column) ||
      !SAFE_COLUMN_RE.test(column)
    ) {
      throw new Error(
        `Undo snapshot contains a non-undoable task column: ${column.slice(0, 64)}`,
      );
    }
    columns.push(column);
  }
  const current = readTaskRow(db, id);
  if (current) {
    if (columns.length > 0) {
      db.prepare(
        `UPDATE tasks SET ${columns.map((c) => `"${c}" = ?`).join(", ")} WHERE id = ?`,
      ).run(...columns.map((c) => snapshot[c] ?? null), id);
    }
    db.prepare(
      "UPDATE tasks SET deleted_at = ?, rev = rev + 1, updated_at = ? WHERE id = ?",
    ).run((snapshot["deleted_at"] ?? null) as string | null, now, id);
    return readTaskRow(db, id) ?? {};
  }

  const nextRev =
    typeof snapshot["rev"] === "number" ? (snapshot["rev"] as number) + 1 : 1;
  const createdAt =
    typeof snapshot["created_at"] === "string"
      ? (snapshot["created_at"] as string)
      : now;
  const insertColumns = [...columns, "created_at", "rev", "updated_at", "deleted_at"];
  db.prepare(
    `INSERT INTO tasks (id${
      insertColumns.length > 0
        ? ", " + insertColumns.map((c) => `"${c}"`).join(", ")
        : ""
    })
     VALUES (?${
       insertColumns.length > 0
         ? ", " + insertColumns.map(() => "?").join(", ")
         : ""
     })`,
  ).run(
    id,
    ...columns.map((column) => snapshot[column] ?? null),
    createdAt,
    nextRev,
    now,
    (snapshot["deleted_at"] ?? null) as string | null,
  );
  return readTaskRow(db, id) ?? {};
}

export function readTaskRow(
  db: BetterDb,
  id: string,
): Record<string, unknown> | null {
  const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ?? null;
}

export function getTaskCompletionRow(
  db: BetterDb,
  taskId: string,
  occurrenceKey: string,
): TaskCompletionRow | null {
  return (
    (db
      .prepare(
        "SELECT * FROM task_completions WHERE task_id = ? AND occurrence_key = ? AND deleted_at IS NULL",
      )
      .get(taskId, occurrenceKey) as TaskCompletionRow | undefined) ?? null
  );
}

export function insertTaskCompletion(
  db: BetterDb,
  input: {
    id?: string;
    taskId: string;
    occurrenceKey: string;
    status: "completed" | "skipped" | "missed";
    at: string | null;
    source: "user" | "scheduler" | "import";
    now: string;
  },
): TaskCompletionRow | null {
  const id =
    input.id ?? `tc_${input.taskId}_${input.occurrenceKey}`.slice(0, 200);
  // A scheduler `missed` row may already occupy the occurrence key. The user
  // can still resolve that occurrence: upgrade the row in place instead of
  // letting the partial unique index ignore the completion.
  const live = getTaskCompletionRow(db, input.taskId, input.occurrenceKey);
  if (live) {
    if (live.status === input.status) return live;
    if (live.status === "missed") {
      db.prepare(
        `UPDATE task_completions
            SET status = ?, completed_at = ?, source = ?, rev = rev + 1
          WHERE id = ? AND deleted_at IS NULL`,
      ).run(input.status, input.at, input.source, live.id);
      return getTaskCompletionRow(db, input.taskId, input.occurrenceKey);
    }
    return live;
  }
  const existing = db
    .prepare("SELECT * FROM task_completions WHERE id = ?")
    .get(id) as TaskCompletionRow | undefined;
  if (existing && existing.deleted_at == null) return existing;
  if (existing) {
    // Undo soft-deletes the completion row. Completing the same occurrence
    // again revives that row instead of silently ignoring the insert; the
    // live-row partial unique index still prevents a duplicate.
    db.prepare(
      `UPDATE task_completions
          SET deleted_at = NULL, completed_at = ?, source = ?, rev = rev + 1
        WHERE id = ?`,
    ).run(input.at, input.source, id);
    return getTaskCompletionRow(db, input.taskId, input.occurrenceKey);
  }
  db.prepare(
    `INSERT OR IGNORE INTO task_completions
       (id, task_id, occurrence_key, status, completed_at, source, rev, created_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL)`,
  ).run(
    id,
    input.taskId,
    input.occurrenceKey,
    input.status,
    input.at,
    input.source,
    input.now,
  );
  return getTaskCompletionRow(db, input.taskId, input.occurrenceKey);
}

export function softDeleteTaskCompletion(
  db: BetterDb,
  id: string,
  at: string,
  expectedTaskId?: string,
): number {
  const info = db
    .prepare(
      `UPDATE task_completions
          SET deleted_at = ?, rev = rev + 1
        WHERE id = ?${expectedTaskId === undefined ? "" : " AND task_id = ?"} AND deleted_at IS NULL`,
    )
    .run(
      at,
      id,
      ...(expectedTaskId === undefined ? [] : [expectedTaskId]),
    );
  return Number(info.changes);
}

export class TaskMutationService {
  constructor(private readonly resolveDb: () => BetterDb) {}

  /** Low-level insert used by capture and the agent store. */
  insertRow(values: Record<string, unknown>): void {
    insertTaskRow(this.resolveDb(), values);
  }

  /** Low-level update used by the scheduler, agent store, and timezone rebase. */
  updateRow(
    id: string,
    fields: Record<string, unknown>,
    options: Parameters<typeof updateTaskRow>[3] = {},
  ): void {
    updateTaskRow(this.resolveDb(), id, fields, options);
  }

  /** CalDAV journal touch: bump rev without changing content. */
  bumpRev(id: string, at: string): void {
    bumpTaskRev(this.resolveDb(), id, at);
  }

  /** Collection delete: member tasks survive as Inbox tasks. */
  unlinkList(listId: string, at: string): void {
    unlinkTasksFromList(this.resolveDb(), listId, at);
  }

  persistTask(input: TaskPersistInput): TaskPersistResult {
    const db = this.resolveDb();
    const now = nowIso();
    const taskId = input.after.id;
    let persistedAfter: TaskRow = input.after;
    const tx = db.transaction(() => {
      if (input.mode === "create") {
        const values = Object.fromEntries(
          TASK_WRITE_COLUMNS.map((column) => [
            column,
            columnValue(input.after, column, input.before),
          ]),
        );
        insertTaskRow(db, values);
      } else if (input.mode === "update") {
        const fields = Object.fromEntries(
          TASK_WRITE_COLUMNS.filter(
            (column) => column !== "id" && column !== "created_at",
          ).map((column) => [
            column,
            columnValue(input.after, column, input.before),
          ]),
        );
        updateTaskRow(db, taskId, fields, { bumpRev: false });
      } else {
        softDeleteTaskRow(db, taskId, {
          deletedAt: input.after.deleted_at ?? now,
          rev: input.after.rev,
          updatedAt: input.after.updated_at ?? now,
          updatedBy: input.actor,
        });
      }

      if (input.completion) {
        insertTaskCompletion(db, {
          id: input.completion.id,
          taskId,
          occurrenceKey: input.completion.key,
          status: input.completion.status,
          at: input.completion.at,
          source: input.completion.source,
          now,
        });
      }
      // Generated view columns are computed by SQLite; return the stored row
      // so every API response and idempotency replay has the same shape.
      persistedAfter =
        (readTaskRow(db, taskId) as unknown as TaskRow | null) ?? input.after;
      const activityAfter =
        input.activityAfter ??
        (input.completion
          ? {
              ...persistedAfter,
              completion: getTaskCompletionRow(
                db,
                taskId,
                input.completion.key,
              ),
            }
          : persistedAfter);
      if ((input.deliveryPolicy ?? "none") === "all") {
        deletePendingDeliveriesForTask(db, taskId);
      } else if (input.deliveryPolicy === "lost-access") {
        cancelPendingDeliveriesForTask(db, taskId, new Date(now));
      }
      input.txWork?.(persistedAfter);
      writeActivityTx(db, {
        batchId: input.batchId ?? `task-write-${taskId}-${now}`,
        opId: input.opId ?? null,
        actorId: input.actorId,
        actor: input.actor,
        action: input.action,
        entityType: "task",
        entityId: taskId,
        before: input.before,
        after: activityAfter,
        summary: input.summary,
      });
    });
    tx();
    return {
      before: input.before,
      after: persistedAfter,
      event: {
        type: input.eventType,
        entityKind: "task",
        entityId: taskId,
        rev: persistedAfter.rev,
      },
    };
  }

  /** Cancel queued reminders when a list loses recipients. */
  cancelLostAccessDeliveries(taskId: string): number {
    return cancelPendingDeliveriesForTask(this.resolveDb(), taskId);
  }

  cancelLostAccessDeliveriesForTaskIds(taskIds: readonly string[]): number {
    return cancelPendingDeliveriesForTaskIds(this.resolveDb(), taskIds);
  }
}
