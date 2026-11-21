/**
 * Task mutation persistence (G2).
 *
 * REST and CalDAV still parse their own inputs, but both must persist the same
 * row shape and then produce the same effects: one activity row, one SSE
 * event, and the correct delivery-cancellation policy. This service owns that
 * final write so the two paths cannot drift again.
 *
 * It deliberately does not know about Fastify, If-Match, ETags, or
 * Idempotency-Key. Routes keep their HTTP contracts; the service accepts a
 * complete before/after row and an explicit policy.
 */
import { getDb } from "@morrow/db";
import { nowIso } from "@morrow/shared";
import { cancelPendingDeliveriesForTaskIds } from "./deliveries.js";
import { writeActivityTx } from "./httpSupport.js";
import type { TaskRow } from "./tasks.js";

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
  actor: "user" | "caldav" | "capture-token" | "agent";
  actorId: string;
  action: string;
  summary: string;
  eventType: string;
  /** Activity-only view (e.g. include the completion row); never persisted. */
  activityAfter?: unknown;
  deliveryPolicy?: TaskDeliveryPolicy;
  completion?: TaskCompletionInput | null;
  opId?: string | null;
  /** Extra statements that must commit/rollback with the task row. */
  txWork?: () => void;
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

const TASK_WRITE_COLUMNS = [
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

function cancelDeliveries(
  db: ReturnType<typeof getDb>,
  taskId: string,
  policy: TaskDeliveryPolicy,
): void {
  if (policy === "none") return;
  if (policy === "lost-access") {
    cancelPendingDeliveriesForTaskIds(db, [taskId], new Date(nowIso()));
    return;
  }
  try {
    db.prepare(
      `DELETE FROM deliveries
        WHERE task_id = ? AND status IN ('pending', 'retry')`,
    ).run(taskId);
  } catch {
    // Delivery lifecycle is best-effort here; send-time access is rechecked.
  }
}

function writeCompletion(
  db: ReturnType<typeof getDb>,
  taskId: string,
  completion: TaskCompletionInput,
  now: string,
): void {
  db.prepare(
    `INSERT OR IGNORE INTO task_completions
       (id, task_id, occurrence_key, status, completed_at, source, rev, created_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL)`,
  ).run(
    // A deterministic key keeps a repeated CalDAV completed PUT idempotent.
    completion.id ?? `tc_${taskId}_${completion.key}`.slice(0, 200),
    taskId,
    completion.key,
    completion.status,
    completion.at,
    completion.source,
    now,
  );
}

export class TaskMutationService {
  persistTask(input: TaskPersistInput): TaskPersistResult {
    const db = getDb();
    const now = nowIso();
    const taskId = input.after.id;
    const tx = db.transaction(() => {
      if (input.mode === "create") {
        const columns = TASK_WRITE_COLUMNS.join(", ");
        const placeholders = TASK_WRITE_COLUMNS.map((column) => `@${column}`).join(", ");
        db.prepare(
          `INSERT INTO tasks (${columns}) VALUES (${placeholders})`,
        ).run(
          Object.fromEntries(
            TASK_WRITE_COLUMNS.map((column) => [
              column,
              columnValue(input.after, column, input.before),
            ]),
          ),
        );
      } else if (input.mode === "update") {
        const assignments = TASK_WRITE_COLUMNS.filter(
          (column) => column !== "id" && column !== "created_at",
        )
          .map((column) => `${column} = @${column}`)
          .join(", ");
        db.prepare(`UPDATE tasks SET ${assignments} WHERE id = @id`).run(
          Object.fromEntries(
            TASK_WRITE_COLUMNS.map((column) => [
              column,
              columnValue(input.after, column, input.before),
            ]),
          ),
        );
      } else {
        db.prepare(
          `UPDATE tasks SET deleted_at = @deleted_at, rev = @rev,
             updated_at = @updated_at, updated_by = @updated_by
           WHERE id = @id`,
        ).run({
          id: taskId,
          deleted_at: input.after.deleted_at ?? now,
          rev: input.after.rev,
          updated_at: input.after.updated_at ?? now,
          updated_by: input.actor,
        });
      }

      if (input.completion) {
        writeCompletion(db, taskId, input.completion, now);
      }
      cancelDeliveries(db, taskId, input.deliveryPolicy ?? "none");
      input.txWork?.();
      writeActivityTx({
        batchId: `task-write-${taskId}-${now}`,
        opId: input.opId ?? null,
        actorId: input.actorId,
        actor: input.actor,
        action: input.action,
        entityType: "task",
        entityId: taskId,
        before: input.before,
        after: input.activityAfter ?? input.after,
        summary: input.summary,
      });
    });
    tx();
    return {
      before: input.before,
      after: input.after,
      event:
        input.mode === "delete"
          ? {
              type: input.eventType,
              entityKind: "task",
              entityId: taskId,
              rev: input.after.rev,
            }
          : {
              type: input.eventType,
              entityKind: "task",
              entityId: taskId,
              rev: input.after.rev,
            },
    };
  }
}

export const taskMutationService = new TaskMutationService();
