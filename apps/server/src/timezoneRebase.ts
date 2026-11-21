/**
 * Account timezone changes rebase derived reminder columns.
 *
 * A task with `timezone IS NULL` inherits the account zone. Changing the
 * account zone therefore changes the UTC instant of its current occurrence and
 * of an all-day reminder clock. Before this helper, `PATCH /api/me` only wrote
 * `users.timezone`: every open reminder kept firing at the old wall clock and
 * the pending deliveries still referenced the old instant.
 *
 * Timed one-off tasks store an absolute `due_at`, so they need no rebase.
 * Recurring tasks keep their floating `next_occurrence_local`; all-day one-offs
 * keep `due_date` and their reminder clock. Both are re-resolved here, and any
 * pending/retry delivery for a changed task is dropped so the scheduler can
 * enqueue the corrected instant.
 */
import { getDb } from "@morrow/db";
import {
  applyReminderOffset,
  isValidTimeZone,
  newId,
  nowIso,
  resolveWallTime,
} from "@morrow/shared";
import { publishAfterCommit, writeActivityTx } from "./httpSupport.js";

interface RebaseRow {
  id: string;
  all_day: number | boolean;
  due_date: string | null;
  reminder_time_local: string | null;
  remind_offset_minutes: number | null;
  remind_at: string | null;
  rrule: string | null;
  next_occurrence_at: string | null;
  next_occurrence_local: string | null;
  rev: number;
}

export interface TimezoneRebaseResult {
  tasks: number;
  deliveries: number;
}

/**
 * Persist the new account zone, rebase inherited-schedule tasks, and record the
 * user activity row in one transaction. Returns how many tasks and pending
 * deliveries changed.
 */
export function applyUserTimezone(
  userId: string,
  beforeTimezone: string | null,
  timezone: string,
): TimezoneRebaseResult {
  if (!isValidTimeZone(timezone)) return { tasks: 0, deliveries: 0 };
  const db = getDb();
  let changedTasks = 0;
  let clearedDeliveries = 0;
  const now = nowIso();
  const batchId = newId();

  const tx = db.transaction(() => {
    db.prepare(
      "UPDATE users SET timezone = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
    ).run(timezone, now, userId);

    const rows = db
      .prepare(
        `SELECT id, all_day, due_date, reminder_time_local,
                remind_offset_minutes, remind_at, rrule,
                next_occurrence_at, next_occurrence_local, rev
           FROM tasks
          WHERE user_id = ? AND deleted_at IS NULL AND timezone IS NULL
            AND (rrule IS NOT NULL OR (all_day = 1 AND due_date IS NOT NULL))`,
      )
      .all(userId) as RebaseRow[];

    for (const row of rows) {
      let nextAt = row.next_occurrence_at;
      let remindAt = row.remind_at;
      const hasReminderIntent =
        row.remind_at !== null ||
        row.remind_offset_minutes !== null ||
        row.reminder_time_local !== null;
      let changed = false;
      if (row.rrule && row.next_occurrence_local) {
        try {
          const wall = row.all_day
            ? `${row.next_occurrence_local.slice(0, 10)}T${row.reminder_time_local ?? "09:00:00"}`
            : row.next_occurrence_local;
          nextAt = resolveWallTime(wall, timezone).instantIso;
          remindAt = hasReminderIntent
            ? applyReminderOffset(nextAt, row.remind_offset_minutes)
            : null;
          changed = true;
        } catch {
          changed = false;
        }
      } else if (row.all_day && row.due_date) {
        try {
          remindAt = hasReminderIntent
            ? applyReminderOffset(
                resolveWallTime(
                  `${row.due_date}T${row.reminder_time_local ?? "09:00:00"}`,
                  timezone,
                ).instantIso,
                row.remind_offset_minutes,
              )
            : null;
          changed = true;
        } catch {
          changed = false;
        }
      }
      if (!changed) continue;
      if (nextAt === row.next_occurrence_at && remindAt === row.remind_at) {
        continue;
      }

      db.prepare(
        `UPDATE tasks
            SET next_occurrence_at = ?, remind_at = ?,
                rev = rev + 1, updated_at = ?
          WHERE id = ?`,
      ).run(nextAt, remindAt, now, row.id);
      const cleared = db
        .prepare(
          `DELETE FROM deliveries
            WHERE task_id = ? AND status IN ('pending', 'retry')`,
        )
        .run(row.id);
      clearedDeliveries += cleared.changes;
      changedTasks += 1;

      writeActivityTx({
        batchId,
        opId: null,
        actorId: userId,
        action: "task.timezone.rebase",
        entityType: "task",
        entityId: row.id,
        before: { nextOccurrenceAt: row.next_occurrence_at, remindAt: row.remind_at },
        after: { nextOccurrenceAt: nextAt, remindAt },
        summary: `rebased reminders to ${timezone}`,
      });
    }

    writeActivityTx({
      batchId,
      opId: null,
      actorId: userId,
      action: "user.timezone",
      entityType: "user",
      entityId: userId,
      before: { timezone: beforeTimezone },
      after: { timezone },
      summary: `changed account timezone to ${timezone}`,
    });
  });
  tx();

  publishAfterCommit({
    type: "user.timezone",
    entityKind: "user",
    entityId: userId,
    rev: 0,
  });
  return { tasks: changedTasks, deliveries: clearedDeliveries };
}
