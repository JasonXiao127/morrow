import type { BetterDb } from "@morrow/db";
import {
  hasReminderIntent,
  isValidTimeZone,
  nextOccurrenceAfter,
  rearmAfterAdvance,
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
  allDayReminderInstant,
  dueFallbackInstant,
  oneOffOccurrenceKey,
  recurrenceInputFor,
  resolveStoredOccurrenceLocal,
} from "./schedulerRecurrence.js";
import {
  createDeliveries,
  deliveryExistsForOccurrence,
  hasArmedReminderHistory,
  isDischargedFallback,
  reviveLostAccessDeliveries,
} from "./schedulerDeliveries.js";
import {
  processRecurringRemindAt,
  processRecurringTask,
} from "./schedulerRecurringProcess.js";

function processOneOffTask(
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
  // A recipient who lost list access while the armed reminder (or snooze) was
  // queued had their delivery row skipped. Once re-shared, revive that exact
  // occurrence row even though the armed field was already consumed (the
  // fallback history check below would otherwise hide it forever).
  const revived = reviveLostAccessDeliveries(
    db,
    task,
    ctx.now,
    ctx.nowIso,
    ctx.quiet,
    ctx.subscriptions,
  );
  result.deliveries += revived.length;
  // Discharged fallback (see isDischargedFallback): the due_at / due_date
  // fields are never consumed, so a delivered fallback task is re-selected
  // every tick inside its lookback window. Skip before the Temporal
  // all-day resolutions and the deduped insert attempts below.
  if (isDischargedFallback(db, task, ctx.nowIso, ctx.subscriptions)) {
    return result;
  }
  const dueKeys: Array<{
    key: string;
    source: "next" | "remind" | "due_at" | "due_date";
  }> = [];

  if (task.next_occurrence_at && task.next_occurrence_at <= ctx.nowIso) {
    dueKeys.push({
      key: oneOffOccurrenceKey(task, task.next_occurrence_at),
      source: "next",
    });
  }
  if (task.remind_at && task.remind_at <= ctx.nowIso) {
    const key = oneOffOccurrenceKey(task, task.remind_at);
    if (!dueKeys.some((entry) => entry.key === key)) {
      dueKeys.push({ key, source: "remind" });
    }
  }
  // Due-date fallback for tasks created with only dueAt/dueDate (legacy rows
  // or clients that bypass derivation). Never synthesize this fallback while
  // any armed field exists (even a future remind_at/next_occurrence_at: the
  // armed instant is authoritative), nor after an armed delivery was already
  // consumed. The unique delivery key keeps a repeat tick a no-op; the armed
  // fields are backfilled below.
  if (
    dueKeys.length === 0 &&
    task.next_occurrence_at === null &&
    task.remind_at === null &&
    !hasArmedReminderHistory(db, task)
  ) {
    const fallbackInstant = dueFallbackInstant(task);
    if (fallbackInstant && fallbackInstant <= ctx.nowIso) {
      const key =
        task.all_day === 1
          ? (task.due_date?.slice(0, 10) ??
            task.next_occurrence_local?.slice(0, 10) ??
            fallbackInstant.slice(0, 10))
          : fallbackInstant;
      dueKeys.push({
        key,
        source: task.all_day === 1 ? "due_date" : "due_at",
      });
    }
  }
  // All-day reminders are wall-clock preferences: a shared-list member in
  // another zone gets their own 09:00, not the owner's. An explicit task
  // timezone still pins the wall clock for everyone.
  let scopedSubscriptions = ctx.subscriptions;
  if (task.all_day === 1 && task.due_date) {
    const explicitTimezone =
      task.timezone && isValidTimeZone(task.timezone) ? task.timezone : null;
    const instantFor = (timezone: string): string | null =>
      allDayReminderInstant(task, explicitTimezone ?? timezone);
    const ownerTimezone =
      task.user_timezone && isValidTimeZone(task.user_timezone)
        ? task.user_timezone
        : (task.timezone ?? "UTC");
    // Only redistribute timing when the reminder was derived from the
    // all-day wall-clock preference. A client-supplied absolute TRIGGER wins
    // and must fire at its stored instant for every recipient.
    const derivedOwner = instantFor(ownerTimezone);
    const derivedTiming =
      task.remind_at === null ||
      (derivedOwner !== null &&
        Math.abs(Date.parse(task.remind_at) - Date.parse(derivedOwner)) <
          1_000);
    // A future next_occurrence_at is an explicit armed boundary; do not
    // distribute the due-date fallback before that occurrence is due.
    const futureNextOccurrence =
      task.next_occurrence_at !== null &&
      task.next_occurrence_at > ctx.nowIso;
    if (derivedTiming && !futureNextOccurrence) {
      const ownerDue = derivedOwner !== null && derivedOwner <= ctx.nowIso;
      scopedSubscriptions = ctx.subscriptions.filter((subscription) => {
        const instant = instantFor(subscription.timezone);
        return instant !== null && instant <= ctx.nowIso;
      });
      if (scopedSubscriptions.length === 0 && !ownerDue) return result;
      const key = task.due_date.slice(0, 10);
      if (!dueKeys.some((entry) => entry.key === key)) {
        dueKeys.push({ key, source: "due_date" });
      }
    }
  }

  if (dueKeys.length === 0) return result;
  const clearRemind =
    Boolean(task.remind_at) && task.remind_at! <= ctx.nowIso;

  // Snapshot, before this tick's inserts, whether a delivery already
  // existed for each occurrence key. A shared all-day occurrence inserts
  // one recipient's row per tick as each recipient's local reminder time
  // arrives; only the first such tick may step `occurrence_seq` (below),
  // otherwise seq would advance once per recipient tick for a single
  // occurrence. Neither tick bumps `rev`.
  const existedBeforeTick = new Map(
    dueKeys.map((entry) => [
      entry.key,
      deliveryExistsForOccurrence(db, task.id, entry.key),
    ]),
  );
  let firstDeliveryForOccurrence = false;

  for (const entry of dueKeys) {
    const created = createDeliveries(
      db,
      task,
      entry.key,
      "reminder",
      ctx,
      scopedSubscriptions,
    );
    if (created.inserted > 0 && !existedBeforeTick.get(entry.key)) {
      firstDeliveryForOccurrence = true;
    }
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
            occurrenceKey: entry.key,
            deliveryIds: created.ids,
            source: entry.source,
            dueAt: task.due_at,
            dueDate: task.due_date,
            allDay: task.all_day === 1,
            skippedNoDevices: created.skippedNoDevices,
          },
          created.skippedNoDevices
            ? `Reminder due, no devices: "${task.title}"`
            : `Reminder queued: "${task.title}"`,
          // Pure enqueue (see the scheduler header in scheduler.ts).
          { rev: task.rev },
        ),
      );
    }
  }

  // Avoid rev churn on repeat ticks: fallback due_at/due_date rows stay
  // selectable (due instant <= now) after the first enqueue, but the unique
  // delivery key makes repeats a no-op. Only touch the task when we actually
  // enqueued something or cleared an armed field.
  const hasNextSource = dueKeys.some((entry) => entry.source === "next");
  if (result.deliveries === 0 && !clearRemind && !hasNextSource) {
    return result;
  }
  // A later recipient tick for an occurrence an earlier tick already
  // delivered: new rows were inserted above, but seq must not bump again.
  // Skip the task update entirely when no armed field needs clearing.
  const laterRecipientTick =
    result.deliveries > 0 && !firstDeliveryForOccurrence;
  if (laterRecipientTick && !clearRemind && !hasNextSource) {
    return result;
  }

  updateTaskRow(
    db,
    task.id,
    {
      next_occurrence_at: hasNextSource ? null : task.next_occurrence_at,
      next_occurrence_local: hasNextSource
        ? null
        : task.next_occurrence_local,
      remind_at: clearRemind ? null : task.remind_at,
      // One occurrence, regardless of how many recipient rows it produced,
      // and stepped only on the first tick that inserted a row for it.
      occurrence_seq:
        task.occurrence_seq + (firstDeliveryForOccurrence ? 1 : 0),
    },
    {
      updatedAt: ctx.nowIso,
      requireLive: true,
      // Consumption of the armed reminder is system bookkeeping, not a user
      // revision: never bump rev here (first tick included), or a client
      // that queued offline ops at the pre-tick rev takes a false 412.
      bumpRev: false,
    },
  );

  return result;
}
function mergeResults(
  target: TaskProcessResult,
  source: TaskProcessResult,
): TaskProcessResult {
  target.deliveries += source.deliveries;
  target.missed += source.missed;
  target.digests += source.digests;
  target.activities.push(...source.activities);
  return target;
}

/**
 * A snooze is a deliberate re-arm, not a silence.
 *
 * The user asks to be reminded again at `snoozed_until`, so it must produce its
 * own delivery row. The original reminder key stays occupied even though
 * snoozing cancels the pending delivery (`deliveries_dedupe_unique` is not a
 * partial index), which is why this uses a distinct `snooze:<instant>` key.
 *
 * The update clears `snoozed_until` *before* enqueueing: `claimDueDeliveries`
 * skips any delivery it claims while a snooze is still set.
 */
function processSnooze(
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
  const until = task.snoozed_until;
  if (!until || until > ctx.nowIso) return result;

  const input = task.rrule ? recurrenceInputFor(task) : null;
  const staleBoundary =
    task.next_occurrence_at !== null && task.next_occurrence_at <= ctx.nowIso;
  // Schedule mode consumes a boundary that passed while the user was snoozed,
  // so the next tick does not treat it as a fresh miss. Completion mode keeps
  // the occurrence open: the user still has to finish it.
  const advance =
    Boolean(input) &&
    task.recurrence_mode !== "completion" &&
    staleBoundary;

  let nextAt: string | null = null;
  let nextLocal: string | null = null;
  let nextSeq: number | null = null;
  let ended = false;
  let remindAt: string | null =
    task.remind_at !== null && task.remind_at <= ctx.nowIso
      ? null
      : task.remind_at;

  if (advance && input) {
    const next = nextOccurrenceAfter(input, ctx.nowIso);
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
    nextAt = rearm.nextOccurrenceAt;
    nextLocal = rearm.nextOccurrenceLocal;
    nextSeq = rearm.occurrenceSeq;
    remindAt = rearm.remindAt;
    ended = rearm.nextOccurrenceAt === null;
  }

  updateTaskRow(
    db,
    task.id,
    {
      snoozed_until: null,
      remind_at: remindAt,
      next_occurrence_at: advance ? nextAt : task.next_occurrence_at,
      next_occurrence_local: advance ? nextLocal : task.next_occurrence_local,
      occurrence_seq:
        advance && !ended
          ? (nextSeq ?? task.occurrence_seq)
          : task.occurrence_seq,
      series_ended_at: ended ? ctx.nowIso : task.series_ended_at,
    },
    {
      updatedAt: ctx.nowIso,
      requireLive: true,
      // Expiry alone (clearing snoozed_until) is pure enqueue and must not
      // move rev/ETag. Consuming a stale boundary advances the series (or
      // ends it), which is a real schedule change and keeps the bump.
      ...(advance ? {} : { bumpRev: false }),
    },
  );

  const occurrenceKey = `snooze:${until}`;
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
          source: "snooze",
          snoozedUntil: until,
          dueAt: task.due_at,
          dueDate: task.due_date,
          allDay: task.all_day === 1,
          skippedNoDevices: created.skippedNoDevices,
        },
        created.skippedNoDevices
          ? `Snooze due, no devices: "${task.title}"`
          : `Snooze reminder queued: "${task.title}"`,
        { rev: task.rev + (advance ? 1 : 0) },
      ),
    );
  }

  return result;
}

export function processTask(
  db: BetterDb,
  task: TaskRow,
  ctx: ProcessContext,
): TaskProcessResult {
  // A due snooze outranks every other source on the row: it is the reminder the
  // user explicitly asked for.
  if (task.snoozed_until && task.snoozed_until <= ctx.nowIso) {
    return processSnooze(db, task, ctx);
  }
  if (task.rrule) {
    if (task.next_occurrence_at) {
      const result: TaskProcessResult = {
        deliveries: 0,
        missed: 0,
        digests: 0,
        activities: [],
      };
      // Only advance the recurrence when the occurrence itself is due. A
      // future boundary selected because a shared all-day recipient's local
      // reminder time arrived early is distributed per recipient without
      // advancing the stored boundary; any other future reminder_at uses the
      // pre-due path.
      const earlyAllDayRecurring =
        task.all_day === 1 &&
        task.next_occurrence_local !== null &&
        !(task.timezone && isValidTimeZone(task.timezone));
      if (task.next_occurrence_at <= ctx.nowIso || earlyAllDayRecurring) {
        mergeResults(result, processRecurringTask(db, task, ctx));
      } else {
        mergeResults(result, processRecurringRemindAt(db, task, ctx));
      }
      return result;
    }
    // Armless recurring series (legacy rows without next_occurrence_at).
    // Prefer the stored wall local (all-day series) resolved in the task
    // timezone; otherwise fall through to the due-date fallback so at least
    // one reminder fires instead of none.
    if (task.remind_at && task.remind_at <= ctx.nowIso) {
      return processRecurringRemindAt(db, task, ctx);
    }
    const storedInstant = resolveStoredOccurrenceLocal(task);
    if (storedInstant && storedInstant <= ctx.nowIso) {
      // Backfill the real resolved instant so the next tick uses the fast
      // UTC path, then process as a due recurring boundary.
      try {
        updateTaskRow(
          db,
          task.id,
          { next_occurrence_at: storedInstant },
          { updatedAt: ctx.nowIso, requireLive: true },
        );
        const armed: TaskRow = {
          ...task,
          next_occurrence_at: storedInstant,
          // The backfill above is a field-changing update and bumped rev;
          // carry that into the snapshot so activity revs stay truthful.
          rev: task.rev + 1,
        };
        return processRecurringTask(db, armed, ctx);
      } catch {
        // Fall through to one-off fallback.
      }
    }
    // Last resort: due-date fallback (one-off path) guarantees a delivery
    // row rather than silence for legacy series.
    return processOneOffTask(db, task, ctx);
  }
  return processOneOffTask(db, task, ctx);
}
