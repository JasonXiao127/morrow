import type { BetterDb } from "@morrow/db";
import {
  applyReminderOffset,
  DEFAULT_ALL_DAY_REMINDER_TIME,
  generateOccurrences,
  isUtcIso,
  isWallDate,
  newId,
  normalizeWallTime,
  resolveAllDayReminder,
  resolveWallTime,
  type Occurrence,
  type RecurrenceInput,
} from "@morrow/shared";
import { canonicalStoredRecurrenceKey } from "./recurrenceKeys.js";
import { safeTimezone, type TaskRow } from "./schedulerCore.js";

// ---------------------------------------------------------------------------
// Recurrence
// ---------------------------------------------------------------------------

export function recurrenceInputFor(task: TaskRow): RecurrenceInput | null {
  if (!task.rrule || !task.dtstart_local) return null;
  const timezone = safeTimezone(task);
  try {
    return {
      rrule: task.rrule,
      dtstartLocal: task.dtstart_local,
      timezone,
      count: task.recurrence_count,
      untilUtc: isUtcIso(task.recurrence_until_utc ?? "")
        ? task.recurrence_until_utc
        : null,
      untilDate: task.recurrence_until_date,
      wkst: task.wkst,
      clampPolicy: task.clamp_policy === "last-day" ? "last-day" : "skip",
      allDay: task.all_day === 1,
      reminderTimeLocal: task.reminder_time_local,
    };
  } catch {
    return null;
  }
}

export interface DueOccurrence {
  occurrenceKey: string;
  instantIso: string;
  local: string;
}

function dueFromOccurrence(occurrence: Occurrence): DueOccurrence {
  return {
    occurrenceKey: occurrence.occurrenceKey,
    instantIso: occurrence.instantIso,
    local: occurrence.local,
  };
}

/**
 * Occurrences at or after the stored boundary that are already due. The first
 * element is normally the stored `next_occurrence_at` itself.
 *
 * `upTo` is the tick instant (inclusive), so generation stops at the window
 * end instead of materializing `catchupLimit` occurrences far beyond `now`
 * for every due task in the tick. The `<= nowIso` filter is kept as a
 * belt-and-braces guard; the stored boundary stays pinned by the caller
 * exactly as before when nothing is due in the window.
 */
export function collectDueOccurrences(
  input: RecurrenceInput,
  nextOccurrenceAt: string,
  nowIso: string,
  catchupLimit: number,
): DueOccurrence[] {
  const after = new Date(Date.parse(nextOccurrenceAt) - 1).toISOString();
  const occurrences = generateOccurrences(input, {
    after,
    upTo: nowIso,
    limit: Math.max(1, catchupLimit),
  });
  return occurrences
    .filter((occurrence) => occurrence.instantIso <= nowIso)
    .map(dueFromOccurrence);
}

export function storedOccurrenceKey(task: TaskRow): string {
  if (task.all_day === 1) {
    return (
      task.next_occurrence_local?.slice(0, 10) ??
      task.due_date ??
      task.next_occurrence_at?.slice(0, 10) ??
      "1970-01-01"
    );
  }
  return task.next_occurrence_at ?? new Date(0).toISOString();
}

export function exceptionForOccurrence(
  db: BetterDb,
  taskId: string,
  occurrenceKey: string,
): { status: string; completedAt: string | null } | null {
  try {
    const task = db
      .prepare("SELECT all_day, timezone FROM tasks WHERE id = ?")
      .get(taskId) as
      | { all_day: number; timezone: string | null }
      | undefined;
    const keyOptions = {
      allDay: task?.all_day === 1,
      timezone: task?.timezone,
    };
    const target = canonicalStoredRecurrenceKey(occurrenceKey, keyOptions);
    if (!keyOptions.allDay) {
      const row = db
        .prepare(
          `SELECT status, completed_at FROM task_recurrence_exceptions
            WHERE task_id = ? AND recurrence_id = ? AND deleted_at IS NULL
            LIMIT 1`,
        )
        .get(taskId, target) as
        | { status: string | null; completed_at: string | null }
        | undefined;
      return row
        ? { status: row.status ?? "open", completedAt: row.completed_at }
        : null;
    }
    const rows = db
      .prepare(
        `SELECT recurrence_id, status, completed_at
           FROM task_recurrence_exceptions
          WHERE task_id = ? AND deleted_at IS NULL
          ORDER BY created_at ASC, id ASC`,
      )
      .all(taskId) as Array<{
      recurrence_id: string;
      status: string | null;
      completed_at: string | null;
    }>;
    for (const row of rows) {
      if (
        canonicalStoredRecurrenceKey(row.recurrence_id, keyOptions) === target
      ) {
        return {
          status: row.status ?? "open",
          completedAt: row.completed_at,
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function recordExceptionResolution(
  db: BetterDb,
  task: TaskRow,
  occurrenceKey: string,
  status: "completed" | "cancelled",
  completedAt: string,
  nowIsoValue: string,
): boolean {
  try {
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO task_completions
           (id, task_id, occurrence_key, status, completed_at, source, rev, created_at)
         VALUES (?, ?, ?, ?, ?, 'user', 1, ?)`,
      )
      .run(
        newId(),
        task.id,
        occurrenceKey,
        status === "completed" ? "completed" : "skipped",
        completedAt,
        nowIsoValue,
      );
    return info.changes > 0;
  } catch {
    return false;
  }
}

export function oneOffOccurrenceKey(task: TaskRow, instantIso: string): string {
  if (task.all_day === 1) {
    return (
      task.next_occurrence_local?.slice(0, 10) ??
      task.due_date ??
      instantIso.slice(0, 10)
    );
  }
  return instantIso;
}

/**
 * Fallback instant for tasks created with only a due date (no armed
 * `remind_at` / `next_occurrence_at`, e.g. legacy rows). Timed tasks use
 * `due_at` (+ offset); all-day tasks resolve `due_date + reminder_time_local`
 * in the task timezone (+ offset). Returns null when there is no usable due
 * date or it is still in the future.
 */
export function allDayReminderInstant(
  task: TaskRow,
  timezone: string,
): string | null {
  const dueDate =
    task.due_date && isWallDate(task.due_date) ? task.due_date : null;
  if (!dueDate) return null;
  let time = DEFAULT_ALL_DAY_REMINDER_TIME;
  try {
    if (task.reminder_time_local) {
      time = normalizeWallTime(task.reminder_time_local);
    }
  } catch {
    time = DEFAULT_ALL_DAY_REMINDER_TIME;
  }
  try {
    const resolved = resolveAllDayReminder(dueDate, time, timezone);
    return applyReminderOffset(
      resolved.instantIso,
      task.remind_offset_minutes ?? 0,
    );
  } catch {
    return null;
  }
}

export function dueFallbackInstant(task: TaskRow): string | null {
  if (task.all_day === 1) {
    return allDayReminderInstant(task, safeTimezone(task));
  }
  if (!task.due_at || !isUtcIso(task.due_at)) return null;
  try {
    return applyReminderOffset(task.due_at, task.remind_offset_minutes ?? 0);
  } catch {
    return null;
  }
}

/**
 * Resolve the stored floating occurrence wall for a legacy armless series.
 * All-day rows resolve date + reminder clock (+ offset); timed rows resolve
 * their stored wall datetime at the occurrence instant (no reminder offset —
 * the scheduler handles `remind_at` separately).
 */
export function resolveStoredOccurrenceLocal(task: TaskRow): string | null {
  if (task.all_day === 1) return resolveStoredAllDayLocal(task);
  const local = task.next_occurrence_local;
  if (!local) return null;
  try {
    const wall = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)
      ? `${local}:00`
      : local;
    return resolveWallTime(wall, safeTimezone(task)).instantIso;
  } catch {
    return null;
  }
}

/**
 * Resolve a stored all-day wall local (recurring series created before the
 * armed-instant fix) to its UTC instant in the task timezone.
 */
export function resolveStoredAllDayLocal(task: TaskRow): string | null {
  const local = task.next_occurrence_local ?? task.due_date;
  if (!local) return null;
  const date = local.slice(0, 10);
  if (!isWallDate(date)) return null;
  const tz = safeTimezone(task);
  let time = DEFAULT_ALL_DAY_REMINDER_TIME;
  try {
    if (task.reminder_time_local) {
      time = normalizeWallTime(task.reminder_time_local);
    }
  } catch {
    time = DEFAULT_ALL_DAY_REMINDER_TIME;
  }
  try {
    const resolved = resolveAllDayReminder(date, time, tz);
    return applyReminderOffset(
      resolved.instantIso,
      task.remind_offset_minutes ?? 0,
    );
  } catch {
    return null;
  }
}
/**
 * Recurrence-invalid classification.
 *
 * The shared recurrence engine (`packages/shared/src/recurrence.ts`) signals
 * an unparseable/invalid series definition exclusively with `RangeError`:
 * `parseInput`/`parseRuleText` throw it for bad RRULE text, malformed
 * `dtstart_local`, WKST/COUNT/UNTIL conflicts, and unknown timezones, and
 * Temporal wall-time parsing raises `RangeError` too. `generateOccurrences`
 * and `nextOccurrenceAfter` both funnel through that parser.
 *
 * Transient infrastructure failures must NOT retire a healthy series, and
 * they never look like that: better-sqlite3 reports `database is locked`
 * (`SQLITE_BUSY`) and constraint failures as plain `Error`s carrying a
 * `SQLITE_*` `code`, not `RangeError`s. So only a `RangeError` without an
 * `SQLITE_*` code counts as recurrence-invalid; everything else is retried
 * on the next tick (with error logging deduped, below).
 */
export function isInvalidRecurrenceError(error: unknown): boolean {
  if (!(error instanceof RangeError)) return false;
  const code = (error as { code?: unknown }).code;
  return !(typeof code === "string" && code.startsWith("SQLITE_"));
}
