/**
 * Reminder arming (§2).
 *
 * A task created with only `dueAt` (timed) or `dueDate` (all-day) must still
 * enqueue a delivery. The scheduler only watches `next_occurrence_at` and
 * `remind_at`, so creation/update derives one of them:
 *
 * - Timed: `remind_at = dueAt + offset` (default 0), unless explicit remindAt.
 * - All-day: resolve `dueDate + reminder_time_local` (default 09:00) in the
 *   task/user timezone to a UTC instant, then apply the offset.
 * - Recurring: first occurrence from the shared engine; timed stores the
 *   occurrence instant, all-day persists a REAL resolved instant for the next
 *   boundary (not null) so the scheduler can select it.
 *
 * Offset semantics: `remindOffsetMinutes` is added to the due instant.
 * `-10` = ten minutes before due. `null` = 0.
 */
import {
  DEFAULT_ALL_DAY_REMINDER_TIME,
  isUtcIso,
  isValidTimeZone,
  isWallDate,
  normalizeWallTime,
  resolveAllDayReminder,
  resolveWallTime,
  toUtcIso,
} from "./time.js";
import {
  generateOccurrences,
  nextOccurrenceForMode,
  type Occurrence,
  type RecurrenceInput,
} from "./recurrence.js";

export interface ReminderDerivationInput {
  dueAt?: string | null;
  dueDate?: string | null;
  allDay?: boolean;
  timezone?: string | null;
  /** Fallback when task.timezone is null (usually the owner's timezone). */
  fallbackTimezone?: string | null;
  reminderTimeLocal?: string | null;
  remindOffsetMinutes?: number | null;
  /** undefined = caller did not supply a value; null = explicitly cleared. */
  explicitRemindAt?: string | null | undefined;
  rrule?: string | null;
  dtstartLocal?: string | null;
  recurrenceCount?: number | null;
  recurrenceUntilUtc?: string | null;
  recurrenceUntilDate?: string | null;
  wkst?: string | null;
  recurrenceMode?: string | null;
  clampPolicy?: string | null;
}

export interface DerivedReminder {
  /** UTC instant for the reminder, or null when there is no schedule. */
  remindAt: string | null;
  /** UTC instant for the next occurrence (timed + recurring all-day). */
  nextOccurrenceAt: string | null;
  /** Floating wall local for the next occurrence. */
  nextOccurrenceLocal: string | null;
  /** Sequence index for recurring series (0 when not recurring). */
  occurrenceSeq: number;
}

function effectiveTimezone(input: ReminderDerivationInput): string {
  const candidate =
    input.timezone ?? input.fallbackTimezone ?? "UTC";
  return isValidTimeZone(candidate) ? candidate : "UTC";
}

/**
 * Single sanitization rule for reminder offsets, shared by derivation and
 * re-arming so both paths agree on poisoned stored values. Mirrors the
 * original `deriveReminder`-only clamp exactly: a non-number, a non-integer
 * (`Number.isSafeInteger` also rejects NaN and ±Infinity), or a magnitude
 * beyond ±43200 minutes (30 days, the REST writability bound) becomes 0 —
 * "remind at the due instant" — rather than clamping to the bound.
 */
export function sanitizeReminderOffset(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return 0;
  if (value < -43_200 || value > 43_200) return 0;
  return value === 0 ? 0 : value;
}

/**
 * Apply `remindOffsetMinutes` to a UTC instant.
 *
 * Returns null when `instantIso` is not a strict UTC ISO storage string
 * (never the input verbatim) and never throws: the offset runs through
 * {@link sanitizeReminderOffset}, so any numeric or garbage offset maps to
 * a safe in-range value (garbage → 0, i.e. the instant itself).
 */
export function applyReminderOffset(
  instantIso: string,
  offsetMin: unknown,
): string | null {
  if (typeof instantIso !== "string" || !isUtcIso(instantIso)) return null;
  const offset = sanitizeReminderOffset(offsetMin);
  const ms = Date.parse(instantIso);
  if (Number.isNaN(ms)) return null;
  const shifted = new Date(ms + offset * 60_000);
  if (Number.isNaN(shifted.getTime())) return null;
  return toUtcIso(shifted);
}

function resolveAllDayInstant(
  dueDate: string,
  reminderTimeLocal: string | null | undefined,
  timezone: string,
): string | null {
  try {
    const time = reminderTimeLocal
      ? normalizeWallTime(reminderTimeLocal)
      : DEFAULT_ALL_DAY_REMINDER_TIME;
    return resolveAllDayReminder(dueDate, time, timezone).instantIso;
  } catch {
    return null;
  }
}

function recurrenceInputFor(
  input: ReminderDerivationInput,
  timezone: string,
): RecurrenceInput | null {
  if (!input.rrule || !input.dtstartLocal) return null;
  return {
    rrule: input.rrule,
    dtstartLocal: input.dtstartLocal,
    timezone,
    count: input.recurrenceCount ?? null,
    untilUtc:
      input.recurrenceUntilUtc && isUtcIso(input.recurrenceUntilUtc)
        ? input.recurrenceUntilUtc
        : null,
    untilDate: input.recurrenceUntilDate ?? null,
    wkst: input.wkst ?? null,
    clampPolicy: input.clampPolicy === "last-day" ? "last-day" : "skip",
    allDay: Boolean(input.allDay),
    reminderTimeLocal: input.reminderTimeLocal ?? null,
  };
}

/**
 * Derive `remind_at` / `next_occurrence_*` for a create or a merged update.
 * Pure — persistence and delivery cancellation stay with the caller.
 *
 * Rules:
 * - explicit `remindAt` (including null) always wins when the key was supplied.
 * - recurring series compute the first occurrence, then offset the reminder.
 * - one-off timed uses `dueAt + offset`; one-off all-day resolves the wall
 *   date in the task timezone, then applies the offset.
 * - no schedule → all nulls.
 */
export function deriveReminder(input: ReminderDerivationInput): DerivedReminder {
  const tz = effectiveTimezone(input);
  const offset = sanitizeReminderOffset(input.remindOffsetMinutes);
  const hasExplicit = input.explicitRemindAt !== undefined;
  const explicit: string | null = hasExplicit
    ? (input.explicitRemindAt ?? null)
    : null;

  // Recurring series first — the occurrence owns the schedule.
  const recur = recurrenceInputFor(input, tz);
  if (recur) {
    try {
      const first = generateOccurrences(recur, { limit: 1 })[0];
      if (first) {
        let occurrenceInstant: string;
        let occurrenceLocal: string;
        if (first.allDay) {
          // Persist a real resolved instant for the next all-day boundary so
          // the scheduler (UTC select) can fire it. The wall date stays the
          // occurrence key and the day-key source.
          occurrenceInstant = first.instantIso;
          occurrenceLocal = first.local;
        } else {
          occurrenceInstant = first.instantIso;
          occurrenceLocal = first.wall;
        }
        const remindAt = hasExplicit
          ? explicit
          : applyReminderOffset(occurrenceInstant, offset);
        return {
          remindAt,
          nextOccurrenceAt: occurrenceInstant,
          nextOccurrenceLocal: occurrenceLocal,
          occurrenceSeq: first.index,
        };
      }
    } catch {
      // Fall through to one-off fallbacks; invalid recurrence is validated
      // separately and must not block the rest of the write.
    }
  }

  const allDay = Boolean(input.allDay);
  if (allDay) {
    const dueDate =
      input.dueDate && isWallDate(input.dueDate) ? input.dueDate : null;
    if (!dueDate) {
      return {
        remindAt: hasExplicit ? explicit : null,
        nextOccurrenceAt: null,
        nextOccurrenceLocal: null,
        occurrenceSeq: 0,
      };
    }
    const instant = resolveAllDayInstant(
      dueDate,
      input.reminderTimeLocal,
      tz,
    );
    const remindAt = hasExplicit
      ? explicit
      : instant
        ? applyReminderOffset(instant, offset)
        : null;
    return {
      remindAt,
      nextOccurrenceAt: null,
      // Keep the wall date visible for day-key grouping even for one-shots.
      nextOccurrenceLocal: null,
      occurrenceSeq: 0,
    };
  }

  // Timed one-off.
  const dueAt =
    input.dueAt && isUtcIso(input.dueAt) ? input.dueAt : null;
  if (!dueAt) {
    return {
      remindAt: hasExplicit ? explicit : null,
      nextOccurrenceAt: null,
      nextOccurrenceLocal: null,
      occurrenceSeq: 0,
    };
  }
  return {
    remindAt: hasExplicit ? explicit : applyReminderOffset(dueAt, offset),
    nextOccurrenceAt: null,
    nextOccurrenceLocal: null,
    occurrenceSeq: 0,
  };
}

/**
 * Fields that decide whether a task wants reminders at all.
 *
 * There is no `reminders_enabled` column: a cleared `remind_at` means both
 * "already delivered" and "turned off". The offset and wall time survive a
 * cleared `remind_at`, so they keep intent alive across an advance. A row with
 * none of the three genuinely has no reminder configured.
 */
export interface ReminderIntentFields {
  remindAt?: string | null;
  remindOffsetMinutes?: number | null;
  reminderTimeLocal?: string | null;
}

/**
 * True when two stored reminder instants agree within the derivation
 * tolerance (~1s). Used by timezone/task rebase writers to distinguish a
 * derived `remind_at` (safe to recompute from the new wall clock) from a
 * client-supplied absolute trigger (must be preserved verbatim).
 */
export function sameReminderInstant(
  left: string | null | undefined,
  right: string | null | undefined,
  toleranceMs = 1_000,
): boolean {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (!Number.isFinite(leftMs) || !Number.isFinite(rightMs)) return false;
  return Math.abs(leftMs - rightMs) < toleranceMs;
}

/** True when a row carries reminder intent; see {@link ReminderIntentFields}. */
export function hasReminderIntent(fields: ReminderIntentFields): boolean {
  return (
    Boolean(fields.remindAt) ||
    fields.remindOffsetMinutes != null ||
    fields.reminderTimeLocal != null
  );
}

export interface AdvanceRearm {
  nextOccurrenceAt: string | null;
  nextOccurrenceLocal: string | null;
  remindAt: string | null;
  occurrenceSeq: number | null;
}

export interface AdvanceRearmInput {
  /** The occurrence the series just advanced to, or null when it ended. */
  next: Occurrence | null;
  timezone?: string | null;
  reminderTimeLocal?: string | null;
  remindOffsetMinutes?: number | null;
  /** `hasReminderIntent(row)` evaluated on the row before the advance. */
  hadReminderIntent: boolean;
}

/**
 * Recompute the armed columns after a series advances.
 *
 * Single source of truth for REST complete/skip, the scheduler's catch-up path
 * and `TaskStore`. Callers previously disagreed: two wrote
 * `next_occurrence_at = null` for all-day series while the scheduler wrote the
 * resolved instant, and an early completion left `remind_at` pointing at the
 * occurrence that had already gone.
 */
export function rearmAfterAdvance(input: AdvanceRearmInput): AdvanceRearm {
  const { next } = input;
  if (!next) {
    return {
      nextOccurrenceAt: null,
      nextOccurrenceLocal: null,
      remindAt: null,
      occurrenceSeq: null,
    };
  }

  return {
    nextOccurrenceAt: next.instantIso,
    // All-day keeps the wall date; timed keeps the resolved wall datetime so a
    // DST gap (02:30 -> 03:30) does not shift the day key. Matches
    // `deriveReminder`.
    nextOccurrenceLocal: next.allDay ? next.local : next.wall,
    remindAt: input.hadReminderIntent ? rearmRemindAt(next, input) : null,
    occurrenceSeq: next.index,
  };
}

function rearmRemindAt(
  next: Occurrence,
  input: AdvanceRearmInput,
): string | null {
  if (!next.allDay) {
    return applyReminderOffset(
      next.instantIso,
      sanitizeReminderOffset(input.remindOffsetMinutes),
    );
  }
  // All-day reminders are a wall-clock preference (default 09:00 local), not an
  // offset from the raw occurrence instant.
  try {
    const tz =
      input.timezone && isValidTimeZone(input.timezone) ? input.timezone : "UTC";
    const time = input.reminderTimeLocal
      ? normalizeWallTime(input.reminderTimeLocal)
      : DEFAULT_ALL_DAY_REMINDER_TIME;
    const resolved = resolveAllDayReminder(next.local.slice(0, 10), time, tz);
    return applyReminderOffset(
      resolved.instantIso,
      sanitizeReminderOffset(input.remindOffsetMinutes),
    );
  } catch {
    // A bad wall time or date must not abort the advance; the series keeps
    // moving and the reminder stays unarmed.
    return null;
  }
}

/** Keys that require reminder recomputation on PATCH/update. */
export const REMINDER_RECOMPUTE_KEYS = new Set([
  "dueAt",
  "dueDate",
  "allDay",
  "timezone",
  "reminderTimeLocal",
  "remindOffsetMinutes",
  "rrule",
  "dtstartLocal",
  "recurrenceUntilUtc",
  "recurrenceUntilDate",
  "recurrenceCount",
  "wkst",
  "recurrenceMode",
  "clampPolicy",
]);

/** True when the patch touches any schedule field. */
export function needsReminderRecompute(patch: Record<string, unknown>): boolean {
  for (const key of Object.keys(patch)) {
    if (REMINDER_RECOMPUTE_KEYS.has(key)) return true;
  }
  return false;
}

/**
 * Re-resolve a stored floating wall time in a new timezone (for timezone
 * changes). Past occurrence keys are untouched by the caller.
 */
export function reResolveReminderForTimezone(
  wallLocal: string,
  newTimezone: string,
  offsetMin: number | null | undefined,
): string | null {
  try {
    const tz = isValidTimeZone(newTimezone) ? newTimezone : "UTC";
    // Wall may be a date (all-day) — resolve at 09:00 is handled by the
    // caller via resolveAllDayReminder; here we handle full datetimes.
    const resolved = resolveWallTime(wallLocal, tz);
    return applyReminderOffset(
      resolved.instantIso,
      sanitizeReminderOffset(offsetMin),
    );
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Schedule merge / advance (pure)
// ---------------------------------------------------------------------------

/** The schedule-defining subset of a task row. */
export interface ScheduleState {
  recurrenceCount: number | null;
  recurrenceUntilUtc: string | null;
  recurrenceUntilDate: string | null;
  allDay: boolean;
  dueDate: string | null;
  dueAt: string | null;
  rrule: string | null;
  dtstartLocal: string | null;
}

export type SchedulePatch = Partial<ScheduleState>;

/** Merge a PATCH into the current schedule without touching persistence. */
export function mergeSchedulePatch(
  current: ScheduleState,
  patch: SchedulePatch,
): ScheduleState {
  return {
    recurrenceCount:
      patch.recurrenceCount !== undefined
        ? patch.recurrenceCount
        : current.recurrenceCount,
    recurrenceUntilUtc:
      patch.recurrenceUntilUtc !== undefined
        ? patch.recurrenceUntilUtc
        : current.recurrenceUntilUtc,
    recurrenceUntilDate:
      patch.recurrenceUntilDate !== undefined
        ? patch.recurrenceUntilDate
        : current.recurrenceUntilDate,
    allDay: patch.allDay !== undefined ? patch.allDay : current.allDay,
    dueDate: patch.dueDate !== undefined ? patch.dueDate : current.dueDate,
    dueAt: patch.dueAt !== undefined ? patch.dueAt : current.dueAt,
    rrule: patch.rrule !== undefined ? patch.rrule : current.rrule,
    dtstartLocal:
      patch.dtstartLocal !== undefined
        ? patch.dtstartLocal
        : current.dtstartLocal,
  };
}

/** Cross-field schedule invariants, shared by REST, CalDAV and the agent. */
export function validateMergedSchedule(state: ScheduleState): string | null {
  const hasUntil =
    state.recurrenceUntilUtc != null || state.recurrenceUntilDate != null;
  if (state.recurrenceCount != null && hasUntil) {
    return "recurrence COUNT and UNTIL are mutually exclusive";
  }
  if (
    state.recurrenceUntilUtc != null &&
    state.recurrenceUntilDate != null
  ) {
    return "recurrenceUntilUtc and recurrenceUntilDate are mutually exclusive";
  }
  if (state.allDay && state.dueAt != null && state.dueDate == null) {
    return "all-day tasks require dueDate (no UTC-midnight dueAt)";
  }
  if (state.rrule != null && state.dtstartLocal == null) {
    return "recurring tasks require dtstartLocal";
  }
  return null;
}

export interface RecurrenceAdvanceInput {
  rrule: string;
  dtstartLocal: string;
  timezone: string;
  count: number | null;
  untilUtc: string | null;
  untilDate: string | null;
  wkst: string | null;
  clampPolicy: "skip" | "last-day";
  allDay: boolean;
  reminderTimeLocal: string | null;
  remindOffsetMinutes: number | null;
  remindAt: string | null;
  recurrenceMode: "schedule" | "completion";
  occurrenceKey: string;
  completedAtIso: string;
}

export interface RecurrenceAdvancePlan {
  ended: boolean;
  nextAt: string | null;
  nextLocal: string | null;
  remindAt: string | null;
  seq: number;
}

/**
 * Resolve one occurrence key, ask the recurrence engine for the next one, and
 * re-arm its reminder. Returns null when the key/rule cannot be resolved so
 * callers can keep the task open for repair.
 *
 * `completedAtIso` always anchors completion mode; schedule mode uses it too
 * when the caller is completing an overdue routine, so the next occurrence is
 * the first RRULE grid slot after the completion rather than after the stale
 * boundary. Callers that consume an uncompleted boundary pass the occurrence
 * instant only (see scheduler exception handling).
 */
export function planRecurrenceAdvance(
  input: RecurrenceAdvanceInput,
  fallbackSeq = 0,
): RecurrenceAdvancePlan | null {
  const recurrence: RecurrenceInput = {
    rrule: input.rrule,
    dtstartLocal: input.dtstartLocal,
    timezone: input.timezone,
    count: input.count,
    untilUtc: input.untilUtc,
    untilDate: input.untilDate,
    wkst: input.wkst,
    clampPolicy: input.clampPolicy,
    allDay: input.allDay,
    reminderTimeLocal: input.reminderTimeLocal,
  };
  let occurrenceInstant: string;
  if (isUtcIso(input.occurrenceKey)) {
    occurrenceInstant = input.occurrenceKey;
  } else {
    try {
      const time = normalizeWallTime(input.reminderTimeLocal ?? "09:00:00");
      occurrenceInstant = resolveWallTime(
        `${input.occurrenceKey}T${time}`,
        input.timezone,
      ).instantIso;
    } catch {
      return null;
    }
  }
  try {
    const next = nextOccurrenceForMode(recurrence, {
      mode: input.recurrenceMode,
      occurrenceInstant,
      completedAt: input.completedAtIso,
    });
    const rearm = rearmAfterAdvance({
      next,
      timezone: input.timezone,
      reminderTimeLocal: input.reminderTimeLocal,
      remindOffsetMinutes: input.remindOffsetMinutes,
      hadReminderIntent: hasReminderIntent({
        remindAt: input.remindAt,
        remindOffsetMinutes: input.remindOffsetMinutes,
        reminderTimeLocal: input.reminderTimeLocal,
      }),
    });
    return {
      ended: rearm.nextOccurrenceAt === null,
      nextAt: rearm.nextOccurrenceAt,
      nextLocal: rearm.nextOccurrenceLocal,
      remindAt: rearm.remindAt,
      seq: rearm.occurrenceSeq ?? fallbackSeq,
    };
  } catch {
    return null;
  }
}
