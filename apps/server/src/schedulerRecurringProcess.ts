import type { BetterDb } from "@morrow/db";
import {
  applyReminderOffset,
  hasReminderIntent,
  isValidTimeZone,
  isWallDate,
  newId,
  nextOccurrenceAfter,
  rearmAfterAdvance,
  sameReminderInstant,
  type RecurrenceInput,
} from "@morrow/shared";
import { updateTaskRow } from "@morrow/domain";
import {
  activity,
  safeTimezone,
  type ProcessContext,
  type TaskProcessResult,
  type TaskRow,
} from "./schedulerCore.js";
import {
  type DueOccurrence,
  allDayReminderInstant,
  collectDueOccurrences,
  exceptionForOccurrence,
  isInvalidRecurrenceError,
  oneOffOccurrenceKey,
  recordExceptionResolution,
  recurrenceInputFor,
  storedOccurrenceKey,
} from "./schedulerRecurrence.js";
import { createDeliveries } from "./schedulerDeliveries.js";

/**
 * Retire an unresolvable recurring series exactly once: log one
 * `scheduler.error`, deliver the stored boundary once (so the user still
 * gets that occurrence), then clear `next_occurrence_*` and stamp
 * `series_ended_at` so later ticks stop selecting the poisoned series.
 */
function retireUnresolvableRecurringTask(
  db: BetterDb,
  task: TaskRow,
  ctx: ProcessContext,
  errorDetail: string,
): TaskProcessResult {
  const result: TaskProcessResult = {
    deliveries: 0,
    missed: 0,
    digests: 0,
    activities: [],
  };
  result.activities.push(
    activity(
      ctx.batchId,
      ctx.owner,
      "scheduler.error",
      task,
      ctx.nowIso,
      { error: errorDetail, nextOccurrenceAt: task.next_occurrence_at },
      `Recurrence could not be resolved for "${task.title}"`,
    ),
  );
  const occurrenceKey = storedOccurrenceKey(task);
  const created = createDeliveries(db, task, occurrenceKey, "reminder", ctx);
  result.deliveries += created.inserted;
  if (created.inserted > 0) {
    result.activities.push(
      activity(
        ctx.batchId,
        ctx.owner,
        "reminder.enqueued",
        task,
        ctx.nowIso,
        {
          occurrenceKey,
          deliveryIds: created.ids,
          skippedNoDevices: created.skippedNoDevices,
        },
        created.skippedNoDevices
          ? `Reminder due, no devices: "${task.title}"`
          : `Reminder queued: "${task.title}"`,
      ),
    );
  }
  updateTaskRow(
    db,
    task.id,
    {
      next_occurrence_at: null,
      next_occurrence_local: null,
      series_ended_at: ctx.nowIso,
    },
    { updatedAt: ctx.nowIso, requireLive: true },
  );
  return result;
}

/**
 * Consume a leading run of resolved per-occurrence exceptions: move the
 * stored boundary to the occurrence after `lastResolvedInstantIso`, re-arm
 * the reminder offset, advance the sequence, and end the series when there is
 * no next occurrence. Shared by schedule and completion modes so a CalDAV
 * complete/EXDATE cancel cannot pin either series forever.
 */
function advanceResolvedPrefix(
  db: BetterDb,
  task: TaskRow,
  input: RecurrenceInput,
  lastResolvedInstantIso: string,
  missed: number,
  ctx: ProcessContext,
): void {
  const next = nextOccurrenceAfter(input, lastResolvedInstantIso);
  const rearm = rearmAfterAdvance({
    next,
    timezone: safeTimezone(task),
    reminderTimeLocal: task.reminder_time_local,
    remindOffsetMinutes: task.remind_offset_minutes,
    hadReminderIntent: hasReminderIntent({
      remindAt: task.remind_at,
      remindOffsetMinutes: task.remind_offset_minutes,
      reminderTimeLocal: task.reminder_time_local,
    }),
  });
  updateTaskRow(
    db,
    task.id,
    {
      next_occurrence_at: rearm.nextOccurrenceAt,
      next_occurrence_local: rearm.nextOccurrenceLocal,
      remind_at: rearm.remindAt,
      occurrence_seq: rearm.occurrenceSeq ?? task.occurrence_seq,
      missed_count: task.missed_count + missed,
      series_ended_at:
        rearm.nextOccurrenceAt === null
          ? ctx.nowIso
          : task.series_ended_at,
    },
    { updatedAt: ctx.nowIso, requireLive: true },
  );
}

/**
 * A client-supplied absolute `remind_at` on an all-day recurring series is not
 * the derived wall-clock instant for its current boundary. It must gate the
 * occurrence at that exact instant (for every recipient), not be replaced by
 * the owner's default 09:00 wall clock.
 */
function hasExplicitAllDayReminder(task: TaskRow): boolean {
  if (task.remind_at === null) return false;
  // For an all-day recurring row, `next_occurrence_at` was derived at creation
  // or rebase time from the occurrence date + reminder clock in the timezone
  // that applied then. Compare `remind_at` against that stored pair instead of
  // re-resolving with the creator's *current* account timezone: a creator who
  // lost list access is skipped by account-timezone rebase, so their account
  // zone can drift away from the stored reminder instant and would falsely
  // classify a derived wall-clock reminder as an explicit absolute trigger.
  if (task.next_occurrence_at !== null) {
    const storedDerived = applyReminderOffset(
      task.next_occurrence_at,
      task.remind_offset_minutes,
    );
    if (storedDerived !== null) {
      return !sameReminderInstant(task.remind_at, storedDerived);
    }
  }
  const storedDate =
    task.next_occurrence_local?.slice(0, 10) ??
    task.due_date?.slice(0, 10) ??
    null;
  if (!storedDate || !isWallDate(storedDate)) return true;
  const derived = allDayReminderInstant(
    { ...task, all_day: 1, due_date: storedDate, due_at: null },
    safeTimezone(task),
  );
  if (derived === null) return true;
  return !sameReminderInstant(task.remind_at, derived);
}

/**
 * All-day recurring reminders are wall-clock preferences per recipient unless
 * the task carries an explicit timezone (which pins one clock for everyone)
 * or an explicit absolute `remind_at` trigger. Return only currently-due
 * recipient subscriptions; an empty/unready result means this tick has
 * nothing to deliver for that occurrence yet.
 */
function scopedAllDaySubscriptions(
  task: TaskRow,
  occurrenceKey: string,
  ctx: ProcessContext,
): { subscriptions: ProcessContext["subscriptions"]; ready: boolean } {
  if (task.all_day !== 1) {
    return { subscriptions: ctx.subscriptions, ready: true };
  }
  if (hasExplicitAllDayReminder(task)) {
    return {
      subscriptions: ctx.subscriptions,
      ready: task.remind_at !== null && task.remind_at <= ctx.nowIso,
    };
  }
  const keyDate = occurrenceKey.slice(0, 10);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(keyDate)
    ? keyDate
    : (task.next_occurrence_local?.slice(0, 10) ?? task.due_date);
  if (!date) {
    return { subscriptions: ctx.subscriptions, ready: true };
  }
  const occurrenceTask: TaskRow = {
    ...task,
    all_day: 1,
    due_date: date,
    due_at: null,
  };
  const explicitTimezone =
    task.timezone && isValidTimeZone(task.timezone) ? task.timezone : null;
  if (explicitTimezone) {
    const instant = allDayReminderInstant(occurrenceTask, explicitTimezone);
    return {
      subscriptions: ctx.subscriptions,
      ready: instant !== null && instant <= ctx.nowIso,
    };
  }
  if (ctx.subscriptions.length === 0) {
    const ownerInstant = allDayReminderInstant(
      occurrenceTask,
      safeTimezone(task),
    );
    return {
      subscriptions: [],
      ready: ownerInstant !== null && ownerInstant <= ctx.nowIso,
    };
  }
  const eligible = ctx.subscriptions.filter((subscription) => {
    const instant = allDayReminderInstant(occurrenceTask, subscription.timezone);
    return instant !== null && instant <= ctx.nowIso;
  });
  return { subscriptions: eligible, ready: eligible.length > 0 };
}

export function processRecurringTask(
  db: BetterDb,
  task: TaskRow,
  ctx: ProcessContext,
): TaskProcessResult {
  const input = recurrenceInputFor(task);
  const result: TaskProcessResult = {
    deliveries: 0,
    missed: 0,
    digests: 0,
    activities: [],
  };
  if (task.reminder_disabled === 1) return result;
  // Positive reminder offsets arm `remind_at` after the occurrence boundary
  // (all-day series are handled per-recipient in scopedAllDaySubscriptions).
  // Defer the delivery until the armed instant instead of firing at the
  // earlier `next_occurrence_at`.
  if (
    task.all_day !== 1 &&
    task.remind_at !== null &&
    task.remind_at > ctx.nowIso
  ) {
    return result;
  }
  if (!input) {
    // A task with `next_occurrence_at` but no usable rule cannot be advanced
    // by the recurrence engine. Deliver the stored boundary once, then clear
    // it so the next tick does not loop forever.
    return retireUnresolvableRecurringTask(db, task, ctx, "invalid recurrence");
  }

  const storedAt = task.next_occurrence_at;
  if (!storedAt) return result;

  let rawDue: DueOccurrence[];
  try {
    rawDue = collectDueOccurrences(
      input,
      storedAt,
      ctx.nowIso,
      ctx.catchupLimit,
    );
  } catch (error) {
    // Only the shared recurrence parser's invalid-definition signal
    // (RangeError from generateOccurrences/parseInput) retires the series.
    // Anything else (e.g. a transient DB error raised while resolving
    // occurrences) propagates to enqueueDueWork, which retries next tick.
    if (!isInvalidRecurrenceError(error)) throw error;
    return retireUnresolvableRecurringTask(
      db,
      task,
      ctx,
      error instanceof Error ? error.message.slice(0, 300) : "invalid recurrence",
    );
  }
  if (rawDue.length === 0) {
    // The stored boundary is not a valid occurrence (e.g. a timezone change
    // left an old instant behind). Deliver that boundary once rather than
    // losing the reminder; it is not a normal scheduled routine.
    rawDue = [
      {
        occurrenceKey: storedOccurrenceKey(task),
        instantIso: storedAt,
        local: task.next_occurrence_local ?? storedAt,
      },
    ];
  }
  // A timed series with a positive reminder offset arms each occurrence's
  // reminder at occurrence + offset, not at the occurrence boundary itself.
  // During catch-up, an occurrence whose reminder instant is still in the
  // future must not enter the due list, digest, or missed rows yet.
  if (task.all_day !== 1) {
    rawDue = rawDue.filter((occurrence) => {
      const reminderInstant =
        applyReminderOffset(occurrence.instantIso, task.remind_offset_minutes) ??
        occurrence.instantIso;
      return reminderInstant <= ctx.nowIso;
    });
    if (rawDue.length === 0) return result;
  }

  // A completed or cancelled per-occurrence exception suppresses the base
  // reminder for that occurrence. The exception's own completion row keeps
  // the series history honest; open overridden occurrences still use the base
  // reminder timing in this MVP.
  // Only a leading run of resolved occurrences may be consumed below: an
  // unresolved earlier occurrence keeps its own boundary.
  let resolvedPrefix = 0;
  let stillPrefix = true;
  const due = rawDue.filter((occurrence) => {
    const exception = exceptionForOccurrence(
      db,
      task.id,
      occurrence.occurrenceKey,
    );
    if (!exception || exception.status === "open") {
      stillPrefix = false;
      return true;
    }
    if (exception.status === "done" || exception.status === "cancelled") {
      recordExceptionResolution(
        db,
        task,
        occurrence.occurrenceKey,
        exception.status === "done" ? "completed" : "cancelled",
        exception.completedAt ?? ctx.nowIso,
        ctx.nowIso,
      );
      if (stillPrefix) resolvedPrefix += 1;
      return false;
    }
    stillPrefix = false;
    return true;
  });

  const completionMode = task.recurrence_mode === "completion";
  if (completionMode) {
    // Consume a leading run of completed/cancelled exceptions before the
    // early return. Otherwise the series stays pinned on the resolved
    // occurrence forever and never reaches a deliverable one.
    if (resolvedPrefix > 0) {
      const lastResolved = rawDue[resolvedPrefix - 1]!;
      advanceResolvedPrefix(
        db,
        task,
        input,
        lastResolved.instantIso,
        0,
        ctx,
      );
    }
    if (due.length === 0) return result;
    const current = due[0]!;
    const scope = scopedAllDaySubscriptions(task, current.occurrenceKey, ctx);
    if (!scope.ready) return result;
    const created = createDeliveries(
      db,
      task,
      current.occurrenceKey,
      "reminder",
      ctx,
      scope.subscriptions,
    );
    result.deliveries += created.inserted;
    if (created.inserted > 0) {
      result.activities.push(
        activity(
          ctx.batchId,
          ctx.owner,
          "reminder.enqueued",
          task,
          ctx.nowIso,
          {
            occurrenceKey: current.occurrenceKey,
            deliveryIds: created.ids,
            recurrenceMode: "completion",
            skippedNoDevices: created.skippedNoDevices,
          },
          created.skippedNoDevices
            ? `Reminder due, no devices: "${task.title}"`
            : `Reminder queued: "${task.title}"`,
          // Pure enqueue unless the resolved-prefix advance above bumped rev.
          { rev: task.rev + (resolvedPrefix > 0 ? 1 : 0) },
        ),
      );
    }
    return result;
  }

  if (due.length > 0) {
    const digest = due.length >= 2;
    const insertion = digest ? due[due.length - 1]! : due[0]!;
    const scope = scopedAllDaySubscriptions(task, insertion.occurrenceKey, ctx);
    if (scope.ready) {
      // With schedule-mode routines kept on their boundary until completion,
      // lateness alone cannot distinguish downtime from an open routine (and
      // would enqueue a second `digest` push for an occurrence that already got
      // a `reminder`). Only a real multi-occurrence catch-up is a digest.
      const digest = due.length >= 2;
      const insertion = digest ? due[due.length - 1]! : due[0]!;

      if (digest) {
        const insertMissed = db.prepare(
          `INSERT OR IGNORE INTO task_completions
             (id, task_id, occurrence_key, status, completed_at, source, rev, created_at)
           VALUES (?, ?, ?, 'missed', ?, 'scheduler', 1, ?)`,
        );
        for (const occurrence of due) {
          const info = insertMissed.run(
            newId(),
            task.id,
            occurrence.occurrenceKey,
            occurrence.instantIso,
            ctx.nowIso,
          );
          if (info.changes > 0) {
            result.missed += 1;
            result.activities.push(
              activity(
                ctx.batchId,
                ctx.owner,
                "task.missed",
                task,
                ctx.nowIso,
                {
                  occurrenceKey: occurrence.occurrenceKey,
                  status: "missed",
                  missedAt: occurrence.instantIso,
                },
                `Missed: "${task.title}" (${occurrence.occurrenceKey})`,
              ),
            );
          }
        }
      }

      const created = createDeliveries(
        db,
        task,
        insertion.occurrenceKey,
        digest ? "digest" : "reminder",
        ctx,
        scope.subscriptions,
      );
      result.deliveries += created.inserted;
      if (digest) result.digests += created.inserted;
      if (created.inserted > 0) {
        // A lone reminder is pure enqueue (no task update below). The digest
        // and exception-prefix paths bump rev exactly once via the
        // missed_count / occurrence-advance updates below.
        const willBump = resolvedPrefix > 0 || result.missed > 0;
        result.activities.push(
          activity(
            ctx.batchId,
            ctx.owner,
            digest ? "reminder.digest" : "reminder.enqueued",
            task,
            ctx.nowIso,
            {
              occurrenceKey: insertion.occurrenceKey,
              deliveryIds: created.ids,
              kind: digest ? "digest" : "reminder",
              missedOccurrences: digest ? due.length : 0,
              skippedNoDevices: created.skippedNoDevices,
            },
            created.skippedNoDevices
              ? `Reminder due, no devices: "${task.title}"`
              : digest
                ? `Digest queued: "${task.title}" (${due.length} missed)`
                : `Reminder queued: "${task.title}"`,
            { rev: task.rev + (willBump ? 1 : 0) },
          ),
        );
      }
    }
  }
  // An uncompleted schedule-mode routine keeps its occurrence boundary and
  // sequence. Only a leading run of exception-resolved occurrences may be
  // consumed, so a CalDAV complete/cancel does not pin the series forever.
  if (resolvedPrefix > 0) {
    const lastResolved = rawDue[resolvedPrefix - 1]!;
    advanceResolvedPrefix(
      db,
      task,
      input,
      lastResolved.instantIso,
      result.missed,
      ctx,
    );
  } else if (result.missed > 0) {
    // Keep the boundary pinned, but the digest payload derives its
    // "N reminders while you were away" title from missed_count.
    updateTaskRow(
      db,
      task.id,
      { missed_count: task.missed_count + result.missed },
      { updatedAt: ctx.nowIso, requireLive: true },
    );
  }

  return result;
}
/**
 * A recurring task's `remind_at` is an alert for the upcoming occurrence
 * (for example due time minus an offset). Deliver it under the SAME
 * occurrence key as the scheduled occurrence so the unique key prevents a
 * second push when `next_occurrence_at` catches up. It never advances the
 * recurrence on its own.
 */
export function processRecurringRemindAt(
  db: BetterDb,
  task: TaskRow,
  ctx: ProcessContext,
): TaskProcessResult {
  const result: TaskProcessResult = {
    deliveries: 0,
    missed: 0,
    digests: 0,
    activities: [],
  };
  if (task.reminder_disabled === 1) return result;
  if (!task.remind_at || task.remind_at > ctx.nowIso) return result;

  const occurrenceKey = task.next_occurrence_at
    ? storedOccurrenceKey(task)
    : oneOffOccurrenceKey(task, task.remind_at);
  // A pre-due reminder fires before `next_occurrence_at` reaches the
  // scheduler's recurring path. Honour the same EXDATE/overridden
  // RECURRENCE-ID suppression here, or a cancelled/completed occurrence still
  // gets a push at the offset time.
  const exception = exceptionForOccurrence(db, task.id, occurrenceKey);
  if (exception && (exception.status === "done" || exception.status === "cancelled")) {
    recordExceptionResolution(
      db,
      task,
      occurrenceKey,
      exception.status === "done" ? "completed" : "cancelled",
      exception.completedAt ?? ctx.nowIso,
      ctx.nowIso,
    );
    return result;
  }
  const created = createDeliveries(
    db,
    task,
    occurrenceKey,
    "reminder",
    ctx,
  );
  result.deliveries += created.inserted;
  if (created.inserted > 0) {
    result.activities.push(
      activity(
        ctx.batchId,
        ctx.owner,
        "reminder.enqueued",
        task,
        ctx.nowIso,
        {
          occurrenceKey,
          deliveryIds: created.ids,
          source: "remind_at",
          skippedNoDevices: created.skippedNoDevices,
        },
        created.skippedNoDevices
          ? `Reminder due, no devices: "${task.title}"`
          : `Reminder queued: "${task.title}"`,
        // Pure enqueue: clearing the fired remind_at below is consumption,
        // not a revision.
        { rev: task.rev },
      ),
    );
  }

  // Keep the intent armed for a recurring series: the advance re-arms remind_at
  // for the next occurrence, and clearing it here would silently drop the
  // offset after the first fire. The delivery unique key already prevents a
  // second push for this occurrence.
  if (!task.rrule || !task.next_occurrence_at) {
    updateTaskRow(
      db,
      task.id,
      { remind_at: null },
      { updatedAt: ctx.nowIso, requireLive: true, bumpRev: false },
    );
  }

  return result;
}
