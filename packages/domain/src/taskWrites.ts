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
import { ActivityError, writeActivityTx } from "./activity.js";
import type { TaskCompletionRow, TaskRow } from "./types.js";

/**
 * Typed persist failure (409). Carries `statusCode` as well as the domain
 * `status` so the HTTP layer's generic error handler maps it to a problem
 * response instead of a 500.
 */
export class TaskWriteError extends ActivityError {
  readonly statusCode: number;
  constructor(code: string, detail: string, status = 409) {
    super(status, code, detail);
    this.name = "TaskWriteError";
    this.statusCode = status;
  }
}

export type TaskWriteMode = "create" | "update" | "delete";
export type TaskDeliveryPolicy = "none" | "all" | "lost-access";

export interface TaskCompletionInput {
  /** Explicit id when the caller already built a completion snapshot. */
  id?: string | undefined;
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

/**
 * Namespaced sidecar key stored in the activity `after` snapshot when a
 * `txWork` callback changed tag links or recurrence exceptions (CalDAV PUT
 * categories/EXDATEs). The task-row snapshot alone cannot revert those rows,
 * so persistTask records the id diff here and domain undo applies its inverse.
 * It is never a task column: row-restore helpers skip it explicitly, and the
 * undo engine is the only reader. Absent entirely when the diff is empty, so
 * legacy activity bytes stay identical for txWork writes that touch neither.
 */
export const TXWORK_SIDECAR_KEY = "__txWork";

export interface TxWorkSidecar {
  v: 1;
  addedTagIds: string[];
  removedTagIds: string[];
  /** Recurrence keys of exceptions txWork created (informational mirror). */
  exdateAdded: string[];
  /** Recurrence keys of exceptions txWork removed (informational mirror). */
  exdateRemoved: string[];
  /** Full exception rows created by txWork (undo soft-deletes them by id). */
  addedExceptions: Record<string, unknown>[];
  /** Full exception rows soft-deleted by txWork (undo revives them by id). */
  removedExceptions: Record<string, unknown>[];
  /** Full completion rows retired by txWork (undo revives them by id). */
  removedCompletions?: Record<string, unknown>[];
  /** Full pending delivery rows removed by this write (undo re-inserts them). */
  removedDeliveries?: Record<string, unknown>[];
}

function readTaskTagIds(db: BetterDb, taskId: string): string[] {
  const rows = db
    .prepare("SELECT tag_id FROM task_tags WHERE task_id = ? ORDER BY tag_id ASC")
    .all(taskId) as Array<{ tag_id: string }>;
  return rows.map((row) => row.tag_id);
}

function readLiveExceptionRows(
  db: BetterDb,
  taskId: string,
): Record<string, unknown>[] {
  return db
    .prepare(
      `SELECT * FROM task_recurrence_exceptions
        WHERE task_id = ? AND deleted_at IS NULL
        ORDER BY recurrence_id ASC, id ASC`,
    )
    .all(taskId) as Record<string, unknown>[];
}

function readLiveCompletionRows(
  db: BetterDb,
  taskId: string,
): Record<string, unknown>[] {
  return db
    .prepare(
      `SELECT * FROM task_completions
        WHERE task_id = ? AND deleted_at IS NULL
        ORDER BY id ASC`,
    )
    .all(taskId) as Record<string, unknown>[];
}

function readPendingDeliveryRows(
  db: BetterDb,
  taskId: string,
): Record<string, unknown>[] {
  return db
    .prepare(
      `SELECT * FROM deliveries
        WHERE task_id = ? AND status IN ('pending', 'retry')
        ORDER BY id ASC`,
    )
    .all(taskId) as Record<string, unknown>[];
}

function txWorkDiff(
  preTags: readonly string[],
  preExceptions: readonly Record<string, unknown>[],
  postTags: readonly string[],
  postExceptions: readonly Record<string, unknown>[],
  preCompletions: readonly Record<string, unknown>[],
  postCompletions: readonly Record<string, unknown>[],
  prePendingDeliveries: readonly Record<string, unknown>[],
  postPendingDeliveries: readonly Record<string, unknown>[],
): TxWorkSidecar | null {
  const preTagSet = new Set(preTags);
  const postTagSet = new Set(postTags);
  const addedTagIds = postTags.filter((id) => !preTagSet.has(id)).sort();
  const removedTagIds = preTags.filter((id) => !postTagSet.has(id)).sort();
  const preIds = new Set(preExceptions.map((row) => String(row["id"])));
  const postIds = new Set(postExceptions.map((row) => String(row["id"])));
  const addedExceptions = postExceptions.filter(
    (row) => !preIds.has(String(row["id"])),
  );
  const removedExceptions = preExceptions.filter(
    (row) => !postIds.has(String(row["id"])),
  );
  const postCompletionIds = new Set(
    postCompletions.map((row) => String(row["id"])),
  );
  const removedCompletions = preCompletions.filter(
    (row) => !postCompletionIds.has(String(row["id"])),
  );
  const postDeliveryIds = new Set(
    postPendingDeliveries.map((row) => String(row["id"])),
  );
  const removedDeliveries = prePendingDeliveries.filter(
    (row) => !postDeliveryIds.has(String(row["id"])),
  );
  if (
    addedTagIds.length === 0 &&
    removedTagIds.length === 0 &&
    addedExceptions.length === 0 &&
    removedExceptions.length === 0 &&
    removedCompletions.length === 0 &&
    removedDeliveries.length === 0
  ) {
    return null;
  }
  return {
    v: 1,
    addedTagIds,
    removedTagIds,
    exdateAdded: addedExceptions.map((row) => String(row["recurrence_id"])),
    exdateRemoved: removedExceptions.map((row) =>
      String(row["recurrence_id"]),
    ),
    addedExceptions: addedExceptions.map((row) => ({ ...row })),
    removedExceptions: removedExceptions.map((row) => ({ ...row })),
    ...(removedCompletions.length > 0
      ? { removedCompletions: removedCompletions.map((row) => ({ ...row })) }
      : {}),
    ...(removedDeliveries.length > 0
      ? { removedDeliveries: removedDeliveries.map((row) => ({ ...row })) }
      : {}),
  };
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
  "reminder_disabled",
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
  "reminder_disabled",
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
  if (column === "reminder_disabled") {
    const value = (row as { reminder_disabled?: unknown }).reminder_disabled;
    if (value === 1 || value === true) return 1;
    if (value === 0 || value === false) return 0;
    const previous = (
      fallback as { reminder_disabled?: unknown } | null
    )?.reminder_disabled;
    return previous === 1 || previous === true ? 1 : 0;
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
): number {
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
  if (assignments.length === 0) return 0;
  args.push(id);
  const info = db
    .prepare(
      `UPDATE tasks SET ${assignments.join(", ")} WHERE id = ?${
        options.requireLive ? " AND deleted_at IS NULL" : ""
      }`,
    )
    .run(...args);
  return Number(info.changes);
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
  const row = db
    .prepare(
      `SELECT t.id, t.user_id, t.list_id, t.caldav_href,
              CASE WHEN t.list_id IS NULL THEN 1
                   WHEN EXISTS (SELECT 1 FROM lists l
                                 WHERE l.id = t.list_id AND l.is_inbox = 1
                                   AND l.user_id = t.user_id) THEN 1
                   ELSE 0 END AS inbox_task
         FROM tasks t WHERE t.id = ?`,
    )
    .get(id) as
    | {
        id: string;
        user_id: string;
        caldav_href: string | null;
        inbox_task: number;
      }
    | undefined;
  if (row && row.inbox_task === 1) {
    // The hard-delete trigger journals only the per-collection `inbox`
    // resource; legacy `morrow` sync excludes that collection once the task
    // row is gone. Journal explicit tombstones for the base and every live
    // exception resource before the cascade removes them.
    const now = nowIso();
    const insert = db.prepare(
      `INSERT INTO caldav_changes
         (collection, user_id, task_id, href, change_type, changed_at,
          exception_id)
       VALUES ('morrow', ?, ?, ?, 'delete', ?, ?)`,
    );
    insert.run(
      row.user_id,
      row.id,
      row.caldav_href?.trim() || `${row.id}.ics`,
      now,
      null,
    );
    const exceptions = db
      .prepare(
        `SELECT id, caldav_href FROM task_recurrence_exceptions
          WHERE task_id = ? AND deleted_at IS NULL`,
      )
      .all(id) as Array<{ id: string; caldav_href: string }>;
    for (const exception of exceptions) {
      insert.run(
        row.user_id,
        row.id,
        exception.caldav_href,
        now,
        exception.id,
      );
    }
  }
  return Number(db.prepare("DELETE FROM tasks WHERE id = ?").run(id).changes);
}

/** Reattach tasks that fell back to Inbox when their list was trashed. */
export function reattachTasksToList(
  db: BetterDb,
  listId: string,
  taskIds: readonly string[],
  at: string,
  ownerId?: string,
): number {
  const ids = [...new Set(taskIds.filter((id) => id !== ""))];
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => "?").join(", ");
  const ownerClause =
    ownerId === undefined
      ? ""
      : ` AND (user_id = ? OR EXISTS (
            SELECT 1 FROM list_members lm
             WHERE lm.list_id = ? AND lm.user_id = tasks.user_id
          ))`;
  const params: Array<string> = [listId, at, ...ids];
  if (ownerId !== undefined) params.push(ownerId, listId);
  return Number(
    db
      .prepare(
        `UPDATE tasks
            SET list_id = ?, rev = rev + 1, updated_at = ?
          WHERE id IN (${placeholders}) AND list_id IS NULL AND deleted_at IS NULL${ownerClause}`,
      )
      .run(...params).changes,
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
    // The txWork sidecar is activity metadata, not a task column. The undo
    // engine consumes (and validates) it separately; never interpolate it.
    if (column === TXWORK_SIDECAR_KEY) continue;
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
    if (column === TXWORK_SIDECAR_KEY) continue;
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
  // `user_id` is protected from the update-diff above (restore must never
  // reassign ownership of a live row), but a re-inserted row needs the
  // snapshot's owner: the column is NOT NULL with no default.
  const insertColumns = [...columns];
  const insertValues: unknown[] = columns.map(
    (column) => snapshot[column] ?? null,
  );
  if (!insertColumns.includes("user_id") && snapshot["user_id"] !== undefined) {
    insertColumns.push("user_id");
    insertValues.push(snapshot["user_id"] ?? null);
  }
  insertColumns.push("created_at", "rev", "updated_at", "deleted_at");
  insertValues.push(
    createdAt,
    nextRev,
    now,
    (snapshot["deleted_at"] ?? null) as string | null,
  );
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
  ).run(id, ...insertValues);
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
    id?: string | undefined;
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
    // A live completed/skipped row disagrees with the incoming resolution
    // (e.g. PATCH done after a skip). Align the row to the caller's status
    // instead of silently swallowing the completion; the partial unique
    // index keeps one live row per occurrence either way.
    db.prepare(
      `UPDATE task_completions
          SET status = ?, completed_at = ?, source = ?, rev = rev + 1
        WHERE id = ? AND deleted_at IS NULL`,
    ).run(input.status, input.at, input.source, live.id);
    return getTaskCompletionRow(db, input.taskId, input.occurrenceKey);
  }
  const existing = db
    .prepare("SELECT * FROM task_completions WHERE id = ?")
    .get(id) as TaskCompletionRow | undefined;
  if (existing && existing.deleted_at == null) return existing;
  if (existing) {
    // Undo soft-deletes the completion row. Completing the same occurrence
    // again revives that row instead of silently ignoring the insert; the
    // live-row partial unique index still prevents a duplicate. The revived
    // row must take the new resolution's status (complete → undo → skip
    // revives as skipped, not the stale completed).
    db.prepare(
      `UPDATE task_completions
          SET deleted_at = NULL, status = ?, completed_at = ?, source = ?, rev = rev + 1
        WHERE id = ?`,
    ).run(input.status, input.at, input.source, id);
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
    let completionRow: TaskCompletionRow | null = null;
    const tx = db.transaction(() => {
      // Capture the tag/exception state txWork is about to replace (CalDAV
      // PUT categories/EXDATEs) so the activity row can carry an undoable
      // sidecar diff. Reads happen inside this transaction, before any row
      // write, so a txWork failure rolls the diff (and the task) back together.
      const captureTxWork =
        input.txWork !== undefined || input.deliveryPolicy === "all";
      const captureDeliveryDiff = input.deliveryPolicy === "all";
      const preTagIds = captureTxWork ? readTaskTagIds(db, taskId) : [];
      const preExceptions = captureTxWork
        ? readLiveExceptionRows(db, taskId)
        : [];
      if (input.mode === "create") {
        const values = Object.fromEntries(
          TASK_WRITE_COLUMNS.map((column) => [
            column,
            columnValue(input.after, column, input.before),
          ]),
        );
        insertTaskRow(db, values);
      } else if (input.mode === "update") {
        const current = readTaskRow(db, taskId);
        if (!current) {
          throw new TaskWriteError(
            "task_not_found",
            `Task ${taskId} no longer exists; the update was not persisted.`,
          );
        }
        if (current["deleted_at"] != null) {
          throw new TaskWriteError(
            "already_deleted",
            `Task ${taskId} is deleted; restore it before updating.`,
          );
        }
        const fields = Object.fromEntries(
          TASK_WRITE_COLUMNS.filter(
            (column) => column !== "id" && column !== "created_at",
          ).map((column) => [
            column,
            columnValue(input.after, column, input.before),
          ]),
        );
        const changes = updateTaskRow(db, taskId, fields, {
          bumpRev: false,
          requireLive: true,
        });
        if (changes === 0) {
          throw new TaskWriteError(
            "task_not_found",
            `Task ${taskId} no longer exists; the update was not persisted.`,
          );
        }
      } else {
        if (!readTaskRow(db, taskId)) {
          throw new TaskWriteError(
            "task_not_found",
            `Task ${taskId} no longer exists; the delete was not persisted.`,
          );
        }
        softDeleteTaskRow(db, taskId, {
          deletedAt: input.after.deleted_at ?? now,
          rev: input.after.rev,
          updatedAt: input.after.updated_at ?? now,
          updatedBy: input.actor,
        });
      }

      if (input.completion) {
        completionRow = insertTaskCompletion(db, {
          id: input.completion.id,
          taskId,
          occurrenceKey: input.completion.key,
          status: input.completion.status,
          at: input.completion.at,
          source: input.completion.source,
          now,
        });
      }
      // Snapshot the live completion rows and pending deliveries after any
      // completion this write records but before delivery deletion / txWork
      // can retire them. Undo uses these diffs to revive retired completions
      // and queued reminders instead of losing them permanently.
      const preCompletions = captureTxWork
        ? readLiveCompletionRows(db, taskId)
        : [];
      const prePendingDeliveries = captureDeliveryDiff
        ? readPendingDeliveryRows(db, taskId)
        : [];
      // Generated view columns are computed by SQLite; return the stored row
      // so every API response and idempotency replay has the same shape.
      // Never fabricate `after` from the caller's row: a missing stored row
      // means the write did not land and the transaction must roll back.
      const stored = readTaskRow(db, taskId) as unknown as TaskRow | null;
      if (!stored) {
        throw new TaskWriteError(
          "task_not_found",
          `Task ${taskId} no longer exists; the write was not persisted.`,
        );
      }
      persistedAfter = stored;
      let activityAfter: unknown =
        input.activityAfter ??
        (input.completion
          ? {
              ...persistedAfter,
              completion:
                completionRow ??
                getTaskCompletionRow(db, taskId, input.completion.key),
            }
          : persistedAfter);
      if ((input.deliveryPolicy ?? "none") === "all") {
        deletePendingDeliveriesForTask(db, taskId);
      } else if (input.deliveryPolicy === "lost-access") {
        cancelPendingDeliveriesForTask(db, taskId, new Date(now));
      }
      input.txWork?.(persistedAfter);
      if (captureTxWork && activityAfter !== null && typeof activityAfter === "object" && !Array.isArray(activityAfter)) {
        const diff = txWorkDiff(
          preTagIds,
          preExceptions,
          readTaskTagIds(db, taskId),
          readLiveExceptionRows(db, taskId),
          preCompletions,
          readLiveCompletionRows(db, taskId),
          prePendingDeliveries,
          captureDeliveryDiff ? readPendingDeliveryRows(db, taskId) : [],
        );
        if (diff) {
          activityAfter = {
            ...(activityAfter as Record<string, unknown>),
            [TXWORK_SIDECAR_KEY]: diff,
          };
        }
      }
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
