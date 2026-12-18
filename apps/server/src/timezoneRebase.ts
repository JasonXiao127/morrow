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
  normalizeWallTime,
  nowIso,
  resolveWallTime,
  sameReminderInstant,
} from "@morrow/shared";
import { TASK_ACCESS_SQL } from "./access.js";
import { publishAfterCommit, writeActivityTx } from "./httpSupport.js";
import { deletePendingDeliveriesForTask } from "./deliveries.js";
import { taskMutationService } from "./taskWrites.js";

interface RebaseRow {
  id: string;
  all_day: number | boolean;
  due_date: string | null;
  reminder_time_local: string | null;
  reminder_disabled: number | boolean | null;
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

    // Only rebase tasks the caller currently has access to. A removed list
    // member still created tasks whose row.user_id points at them; without
    // the access predicate PATCH /api/me could rewrite the owner's schedule
    // and cancel their queued deliveries after an unshare.
    const rows = db
      .prepare(
        `SELECT t.id, t.all_day, t.due_date, t.reminder_time_local,
                t.reminder_disabled, t.remind_offset_minutes, t.remind_at,
                t.rrule, t.next_occurrence_at, t.next_occurrence_local, t.rev
           FROM tasks t
          WHERE (${TASK_ACCESS_SQL})
            AND t.user_id = ? AND t.deleted_at IS NULL AND t.timezone IS NULL
            AND (t.rrule IS NOT NULL OR (t.all_day = 1 AND t.due_date IS NOT NULL))`,
      )
      .all(userId, userId, userId, userId) as RebaseRow[];

    const oldTimezone =
      beforeTimezone && isValidTimeZone(beforeTimezone)
        ? beforeTimezone
        : "UTC";
    for (const row of rows) {
      let nextAt = row.next_occurrence_at;
      let remindAt = row.remind_at;
      const reminderDisabled =
        row.reminder_disabled === 1 || row.reminder_disabled === true;
      // A "No reminder" row keeps its occurrence fields rebased, but must not
      // have `remind_at` re-derived: re-arming it here would resurrect a
      // disabled reminder (and a later snooze would produce an extra one).
      const hasReminderIntent =
        !reminderDisabled &&
        (row.remind_at !== null ||
          row.remind_offset_minutes !== null ||
          row.reminder_time_local !== null);
      // Detect whether the stored reminder is the derived wall-clock instant
      // (safe to recompute in the new zone) or a client-supplied absolute
      // trigger (must survive the rebase verbatim). Compare against the
      // old-zone derived instant with the same ~1s tolerance the scheduler
      // uses for one-off explicit triggers.
      let oldDerivedRemind: string | null = null;
      if (hasReminderIntent) {
        try {
          if (row.rrule && row.next_occurrence_local) {
            const wall = row.all_day
              ? `${row.next_occurrence_local.slice(0, 10)}T${normalizeWallTime(row.reminder_time_local ?? "09:00:00")}`
              : row.next_occurrence_local;
            const oldNext =
              row.next_occurrence_at ??
              resolveWallTime(wall, oldTimezone).instantIso;
            oldDerivedRemind = applyReminderOffset(
              oldNext,
              row.remind_offset_minutes,
            );
          } else if (row.all_day && row.due_date) {
            oldDerivedRemind = applyReminderOffset(
              resolveWallTime(
                `${row.due_date}T${normalizeWallTime(row.reminder_time_local ?? "09:00:00")}`,
                oldTimezone,
              ).instantIso,
              row.remind_offset_minutes,
            );
          }
        } catch {
          oldDerivedRemind = null;
        }
      }
      const explicitRemindAt =
        !reminderDisabled &&
        row.remind_at !== null &&
        !sameReminderInstant(row.remind_at, oldDerivedRemind);
      let changed = false;
      if (row.rrule && row.next_occurrence_local) {
        try {
          const wall = row.all_day
            ? `${row.next_occurrence_local.slice(0, 10)}T${normalizeWallTime(row.reminder_time_local ?? "09:00:00")}`
            : row.next_occurrence_local;
          nextAt = resolveWallTime(wall, timezone).instantIso;
          remindAt = explicitRemindAt
            ? row.remind_at
            : hasReminderIntent
              ? applyReminderOffset(nextAt, row.remind_offset_minutes)
              : null;
          changed = true;
        } catch {
          changed = false;
        }
      } else if (row.all_day && row.due_date) {
        try {
          const derived = resolveWallTime(
            `${row.due_date}T${normalizeWallTime(row.reminder_time_local ?? "09:00:00")}`,
            timezone,
          ).instantIso;
          remindAt = explicitRemindAt
            ? row.remind_at
            : hasReminderIntent
              ? applyReminderOffset(derived, row.remind_offset_minutes)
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

      taskMutationService.updateRow(
        row.id,
        {
          next_occurrence_at: nextAt,
          remind_at: remindAt,
        },
        { updatedAt: now },
      );
      const cleared = deletePendingDeliveriesForTask(getDb(), row.id);
      clearedDeliveries += cleared;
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
