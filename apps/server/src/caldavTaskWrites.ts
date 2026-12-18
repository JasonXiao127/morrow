/**
 * VTODO write mapping: turns a parsed CalDAV VTODO into a domain task mutation
 * (through TaskMutationService) and normalizes vendor RRULE text.
 */
import { getDb } from "@morrow/db";
import {
  applyReminderOffset,
  assertValidRecurrence,
  deriveReminder,
  initialSortKey,
  isValidTimeZone,
  newId,
  normalizeWallTime,
  nowIso,
  planRecurrenceAdvance,
  resolveWallTime,
  taskTitleSchema,
} from "@morrow/shared";
import { taskMutationService } from "./taskWrites.js";
import type { TaskRow } from "./tasks.js";
import {
  CalDavIcsError,
  MAX_ICAL_SEQUENCE,
  applyIcsDuration,
  assertValidIcsNotes,
  parseIcsDurationParts,
  priorityFromIcal,
  type ParsedAlarm,
  type ParsedDateValue,
  type ParsedVtodo,
} from "./caldavVtodo.js";
import {
  wallFor,
  type CalendarUser,
  type CalDavCollection,
  type CalTask,
} from "./caldavCore.js";
import { applyCategories, idFromHref } from "./caldavStore.js";
import { syncExdates } from "./caldavExceptions.js";
import { utcTimezone } from "./vtimezone.js";

export interface CalDavTaskWriteResult {
  task: CalTask;
  event: {
    type: string;
    entityKind: "task";
    entityId: string;
    rev: number;
  } | null;
}

/**
 * Stable occurrence identity for a completed recurring VTODO, derived from
 * the representation the client sent rather than the already-advanced stored
 * row. A replay of the same completed resource must resolve to the same
 * completion key even after the series moved on and even when the optional
 * COMPLETED timestamp was omitted.
 */
export function completedOccurrenceKey(
  parsed: ParsedVtodo,
  existing: CalTask,
  tz: string,
  dueAt: string | null,
  dueDate: string | null,
): string | null {
  const seriesAllDay =
    existing.all_day === 1 ||
    existing.all_day === true ||
    (existing.due_date !== null && existing.due_at === null);
  if (parsed.recurrenceId) {
    const canonical = parsed.recurrenceId.date ?? parsed.recurrenceId.instant;
    if (canonical) {
      return seriesAllDay ? canonical.slice(0, 10) : canonical;
    }
  }
  if (seriesAllDay) {
    const fromRequest =
      parsed.dtstart?.date ??
      parsed.due?.date ??
      (parsed.dtstart?.instant
        ? wallFor(parsed.dtstart.instant, tz).slice(0, 10)
        : null) ??
      (parsed.due?.instant ? wallFor(parsed.due.instant, tz).slice(0, 10) : null);
    return (
      fromRequest ??
      dueDate ??
      existing.next_occurrence_local?.slice(0, 10) ??
      existing.due_date
    );
  }
  return (
    parsed.dtstart?.instant ??
    parsed.due?.instant ??
    dueAt ??
    existing.next_occurrence_at ??
    existing.due_at
  );
}

/** Anchor instant used to order relative/absolute VALARM triggers. */
export function alarmAnchorMs(
  dueAt: string | null,
  dueDate: string | null,
  dtstart: ParsedDateValue | null,
): number | null {
  if (dueAt) {
    const ms = Date.parse(dueAt);
    return Number.isNaN(ms) ? null : ms;
  }
  if (dueDate) {
    const ms = Date.parse(`${dueDate}T00:00:00.000Z`);
    return Number.isNaN(ms) ? null : ms;
  }
  if (dtstart?.instant) {
    const ms = Date.parse(dtstart.instant);
    return Number.isNaN(ms) ? null : ms;
  }
  if (dtstart?.date) {
    const ms = Date.parse(`${dtstart.date}T00:00:00.000Z`);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

export interface SelectedAlarm {
  alarm: ParsedAlarm;
  instant: number | null;
}

/**
 * Deterministic VALARM selection shared by VTODO writes and ICS import
 * fingerprinting: the earliest trigger instant wins (relative offsets compare
 * against the due/DTSTART anchor; without an anchor the smallest relative
 * offset wins). Mixed known/unknown instants keep the first alarm.
 */
export function selectEarliestAlarm(
  alarms: readonly ParsedAlarm[],
  alarmBaseMs: number | null,
): SelectedAlarm | null {
  const alarmInstant = (alarm: ParsedAlarm): number | null => {
    if (alarm.triggerAt !== null) {
      const ms = Date.parse(alarm.triggerAt);
      return Number.isNaN(ms) ? null : ms;
    }
    if (alarm.triggerMinutes !== null && alarmBaseMs !== null) {
      return alarmBaseMs + alarm.triggerMinutes * 60_000;
    }
    return null;
  };
  let chosenAlarm: ParsedAlarm | null = null;
  let chosenInstant: number | null = null;
  for (const alarm of alarms) {
    if (alarm.triggerMinutes === null && alarm.triggerAt === null) continue;
    const instant = alarmInstant(alarm);
    if (!chosenAlarm) {
      chosenAlarm = alarm;
      chosenInstant = instant;
      continue;
    }
    if (instant !== null && chosenInstant !== null) {
      if (instant < chosenInstant) {
        chosenAlarm = alarm;
        chosenInstant = instant;
      }
    } else if (instant === null && chosenInstant === null) {
      const candidate = alarm.triggerMinutes;
      const current = chosenAlarm.triggerMinutes;
      if (
        candidate !== null &&
        (current === null || candidate < current)
      ) {
        chosenAlarm = alarm;
        chosenInstant = instant;
      }
    }
    // Mixed known/unknown instants (a relative trigger with no due anchor vs
    // an absolute one) cannot be ordered; keep the first alarm.
  }
  return chosenAlarm ? { alarm: chosenAlarm, instant: chosenInstant } : null;
}

export function upsertTask(
  user: CalendarUser,
  collection: CalDavCollection,
  parsed: ParsedVtodo,
  existing: CalTask | null,
  href: string,
  uid: string,
  reconcileExdates = true,
  options: { audit?: boolean } = {},
): CalDavTaskWriteResult {
  const db = getDb();
  // Preserve a real client TZID so the next representation keeps the same
  // wall-clock series. UTC/floating inputs retain the previous user-zone
  // fallback behaviour.
  const clientZone = [parsed.dtstart?.tzid, parsed.due?.tzid].find(
    (value): value is string =>
      Boolean(value) &&
      isValidTimeZone(value as string) &&
      !utcTimezone(value as string),
  );
  const hasTimedValue = Boolean(parsed.dtstart?.instant || parsed.due?.instant);
  const timedZoneValue = [parsed.dtstart, parsed.due].some(
    (value) => Boolean(value?.instant),
  );
  const dateOnlyAllDay =
    !hasTimedValue &&
    !timedZoneValue &&
    Boolean(parsed.due?.date || parsed.dtstart?.date);
  const existingAllDay =
    existing?.all_day === 1 || existing?.all_day === true;
  // Converting a timed row to a DATE-valued VTODO without a client TZID
  // clears any legacy pinned zone (matching REST PATCH): only an existing
  // all-day row or a same-type timed replacement keeps its stored zone.
  const convertingToDateOnly = !existingAllDay && dateOnlyAllDay;
  const storedExistingZone =
    !convertingToDateOnly &&
    existing?.timezone &&
    isValidTimeZone(existing.timezone)
      ? existing.timezone
      : null;
  const inheritedZone =
    hasTimedValue || timedZoneValue
      ? "UTC"
      : isValidTimeZone(user.timezone)
        ? user.timezone
        : "UTC";
  // A DATE-valued VTODO without a client TZID inherits the account timezone:
  // persist NULL so account-timezone rebases keep working, while still using
  // the resolved account zone for derivation/serialization here.
  const persistedTimezone =
    clientZone ?? storedExistingZone ?? (dateOnlyAllDay ? null : inheritedZone);
  const tz = persistedTimezone ?? inheritedZone;
  const now = nowIso();
  const id = existing?.id ?? idFromHref(href) ?? newId();
  const existingFull = existing
    ? (db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined) ??
      null
    : null;

  let allDay = false;
  let dueDate: string | null = null;
  let dueAt: string | null = null;
  if (parsed.due?.date) {
    allDay = true;
    dueDate = parsed.due.date;
  } else if (parsed.due?.instant) {
    dueAt = parsed.due.instant;
  } else if (parsed.dtstart?.date) {
    allDay = true;
    dueDate = parsed.dtstart.date;
  } else if (parsed.dtstart?.instant) {
    dueAt = parsed.dtstart.instant;
  }
  // RFC 5545 allows DTSTART + DURATION instead of DUE. Compute the deadline
  // rather than storing the start instant as the due time. Weeks/days are
  // nominal calendar units so a P1D task keeps its wall clock across DST.
  if (!parsed.due && parsed.duration && parsed.dtstart) {
    const parts = parseIcsDurationParts(parsed.duration);
    if (!parts || parts.negative) {
      throw new CalDavIcsError(
        "invalid_duration",
        "DURATION must be a non-negative iCalendar duration within the supported calendar bound.",
      );
    }
    const durationZone =
      parsed.dtstart.tzid && isValidTimeZone(parsed.dtstart.tzid)
        ? parsed.dtstart.tzid
        : "UTC";
    const applied = applyIcsDuration(
      { date: parsed.dtstart.date, instant: parsed.dtstart.instant },
      parts,
      durationZone,
    );
    if (!applied) {
      throw new CalDavIcsError(
        "invalid_duration",
        "DURATION cannot be applied to DTSTART.",
      );
    }
    if (applied.instant) dueAt = applied.instant;
    else if (applied.date) dueDate = applied.date;
  }
  if (!allDay && parsed.exdates.some((value) => value.date !== null)) {
    throw new CalDavIcsError(
      "invalid_calendar_data",
      "EXDATE;VALUE=DATE requires an all-day series.",
    );
  }

  const normalizedRule = normalizeCalDavRrule(parsed.rrule);
  const rrule = normalizedRule.rrule;
  // Preserve a client DTSTART even for a one-off task (round-trip), and use
  // the 09:00 wall anchor required by the recurrence engine when recurring.
  let dtstartLocal: string | null = null;
  if (parsed.dtstart?.date) {
    dtstartLocal = rrule
      ? `${parsed.dtstart.date}T09:00:00`
      : parsed.dtstart.date;
  } else if (parsed.dtstart?.instant) {
    dtstartLocal = wallFor(parsed.dtstart.instant, tz);
  }
  if (rrule && !dtstartLocal) {
    if (dueDate) dtstartLocal = `${dueDate}T09:00:00`;
    else if (dueAt) dtstartLocal = wallFor(dueAt, tz);
  }
  if (parsed.rrule && !rrule) {
    // RRULE must carry a recurrence pattern; COUNT/UNTIL alone are limits,
    // not a rule, and must not silently degrade into a one-off task.
    throw new CalDavIcsError(
      "invalid_recurrence",
      "RRULE must include a valid recurrence rule (FREQ).",
    );
  }
  if (rrule) {
    if (!dtstartLocal) {
      throw new CalDavIcsError(
        "missing_recurrence_start",
        "A recurring VTODO requires DTSTART.",
      );
    }
    try {
      assertValidRecurrence({
        rrule,
        dtstartLocal,
        timezone: tz,
        count: normalizedRule.count,
        untilUtc: normalizedRule.untilUtc,
        untilDate: normalizedRule.untilDate,
        wkst: null,
        clampPolicy: "skip",
        allDay,
        reminderTimeLocal: allDay ? "09:00:00" : null,
      });
    } catch {
      throw new CalDavIcsError(
        "invalid_recurrence",
        "RRULE is not a supported recurrence rule.",
      );
    }
  }

  // PUT is a full replacement of the client-owned VALARM set: when the new
  // VTODO carries no VALARM, any stored reminder is cleared (explicitRemindAt
  // null below), and when it carries several, the earliest trigger wins —
  // absolute triggers by instant, relative triggers by due+offset — so a
  // client cannot leave a later alarm shadowing an earlier one (or vice
  // versa) merely by reordering VALARM blocks. The other alarms are dropped:
  // Morrow stores one reminder per task.
  const alarmBaseMs = alarmAnchorMs(dueAt, dueDate, parsed.dtstart);
  const chosenAlarm =
    selectEarliestAlarm(parsed.alarms, alarmBaseMs)?.alarm ?? null;
  const absoluteAlarm =
    chosenAlarm && chosenAlarm.triggerAt !== null ? chosenAlarm : null;
  const relativeAlarm =
    chosenAlarm !== null && chosenAlarm.triggerMinutes !== null;
  const offset = chosenAlarm?.triggerMinutes ?? null;
  // Relative alarm: leave explicitRemindAt undefined so deriveReminder
  // computes due+offset. Absolute alarm or no alarm at all: supply the value
  // explicitly (null clears any stored absolute reminder).
  const explicitRemindAt =
    chosenAlarm && chosenAlarm.triggerMinutes !== null
      ? undefined
      : (chosenAlarm?.triggerAt ?? null);
  const existingReminderTime = existing?.reminder_time_local ?? null;
  let reminderTimeLocal: string | null;
  if (existingReminderTime !== null) {
    try {
      reminderTimeLocal = normalizeWallTime(existingReminderTime);
    } catch {
      reminderTimeLocal = existingReminderTime;
    }
  } else {
    reminderTimeLocal = allDay ? "09:00:00" : null;
  }
  // A VTODO PUT is a full replacement of the client-owned VALARM set: no
  // selectable alarm means "No reminder" (otherwise the scheduler's due-date
  // fallback fires), and any valid alarm re-arms a previously disabled row.
  const reminderDisabled =
    absoluteAlarm !== null || relativeAlarm ? 0 : 1;
  const derived = deriveReminder({
    dueAt,
    dueDate,
    allDay,
    timezone: tz,
    fallbackTimezone: tz,
    reminderTimeLocal,
    remindOffsetMinutes: offset,
    explicitRemindAt,
    rrule,
    dtstartLocal,
    recurrenceCount: normalizedRule.count,
    recurrenceUntilUtc: normalizedRule.untilUtc,
    recurrenceUntilDate: normalizedRule.untilDate,
    wkst: existingFull?.wkst ?? null,
    recurrenceMode:
      existingFull?.recurrence_mode === "completion"
        ? "completion"
        : "schedule",
    clampPolicy: existingFull?.clamp_policy === "last-day" ? "last-day" : "skip",
  });
  const remindAt = absoluteAlarm
    ? absoluteAlarm.triggerAt
    : derived.remindAt;

  // Full replacement follows the same status mapping as a create: an omitted
  // STATUS means NEEDS-ACTION/open, so a PUT that drops STATUS intentionally
  // reopens a completed task. Clients that manage a completed item must keep
  // sending STATUS:COMPLETED (DAV clients do).
  let status =
    parsed.status === "COMPLETED"
      ? "done"
      : parsed.status === "CANCELLED"
        ? "cancelled"
        : "open";
  let completedAt =
    status === "done"
      ? (parsed.completed ??
        (existing?.status === "done" ? existing.completed_at : null) ??
        now)
      : null;
  let seriesEndedAt = existing?.series_ended_at ?? null;
  let nextAt = derived.nextOccurrenceAt;
  let nextLocal = derived.nextOccurrenceLocal;
  let occurrenceSeq = derived.occurrenceSeq;
  let effectiveRemindAt = remindAt;
  const existingRuleNormalized = normalizeCalDavRrule(
    existingFull?.rrule ?? null,
  );
  const existingRrule = existingRuleNormalized.rrule;
  const existingUntilUtc =
    existingFull?.recurrence_until_utc ?? existingRuleNormalized.untilUtc;
  const existingUntilDate =
    existingFull?.recurrence_until_date ?? existingRuleNormalized.untilDate;
  const existingCount =
    existingFull?.recurrence_count ?? existingRuleNormalized.count;
  const existingDtstart = (() => {
    const raw = existingFull?.dtstart_local ?? null;
    if (!raw) return null;
    if (
      (existingFull?.all_day === 1 || existingFull?.all_day === true) &&
      /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ) {
      return `${raw}T09:00:00`;
    }
    return raw;
  })();
  const seriesAnchorChanged =
    !existingFull ||
    existingRrule !== rrule ||
    existingFull.due_at !== dueAt ||
    existingFull.due_date !== dueDate ||
    Number(existingFull.all_day) !== (allDay ? 1 : 0) ||
    existingDtstart !== dtstartLocal ||
    existingUntilUtc !== normalizedRule.untilUtc ||
    existingUntilDate !== normalizedRule.untilDate ||
    existingCount !== normalizedRule.count;
  if (
    existingFull?.rrule &&
    rrule &&
    !seriesAnchorChanged
  ) {
    // A non-schedule edit (SUMMARY/DESCRIPTION/STATUS/PRIORITY/CATEGORIES)
    // must not restart the series from DTSTART and rewind occurrence
    // progress. Mirror REST PATCH: preserve the current boundary/sequence,
    // re-resolving its instant only when the timezone or all-day reminder
    // clock changed, then recompute a relative VALARM from that boundary.
    let preservedNextAt = existingFull.next_occurrence_at;
    const preservedNextLocal = existingFull.next_occurrence_local;
    occurrenceSeq = existingFull.occurrence_seq;
    const tzChanged = (existingFull.timezone ?? null) !== persistedTimezone;
    const reminderClockChanged =
      allDay && existingFull.reminder_time_local !== reminderTimeLocal;
    if (
      preservedNextLocal &&
      (tzChanged || reminderClockChanged)
    ) {
      try {
        preservedNextAt = allDay
          ? resolveWallTime(
              `${preservedNextLocal.slice(0, 10)}T${normalizeWallTime(
                reminderTimeLocal ?? "09:00:00",
              )}`,
              tz,
            ).instantIso
          : resolveWallTime(preservedNextLocal, tz).instantIso;
      } catch {
        // Keep the stored instant when the wall clock cannot be resolved.
      }
    }
    nextAt = preservedNextAt;
    nextLocal = preservedNextLocal;
    if (relativeAlarm) {
      effectiveRemindAt = nextAt
        ? applyReminderOffset(nextAt, offset ?? 0)
        : null;
    } else if (absoluteAlarm) {
      effectiveRemindAt = absoluteAlarm.triggerAt;
    } else {
      effectiveRemindAt = null;
    }
  }
  let completion: { key: string; at: string } | null = null;
  if (status === "done" && existing?.rrule && existing.dtstart_local) {
    let key = completedOccurrenceKey(parsed, existing, tz, dueAt, dueDate);
    // A master recurring PUT always serializes the fixed series anchor, so a
    // later completion through the same resource carries the anchor DUE but a
    // newer COMPLETED timestamp. Distinguish it from an identical replay by
    // advancing to the stored next occurrence when the prior completion at the
    // anchor has a different timestamp.
    if (key && !parsed.recurrenceId && existing.next_occurrence_at) {
      const anchorCompletion = db
        .prepare(
          `SELECT completed_at FROM task_completions
            WHERE task_id = ? AND occurrence_key = ?
              AND deleted_at IS NULL
              AND status IN ('completed','skipped')
            ORDER BY rowid DESC LIMIT 1`,
        )
        .get(existing.id, key) as { completed_at: string | null } | undefined;
      const nextKey =
        existing.all_day === 1
          ? (existing.next_occurrence_local?.slice(0, 10) ?? null)
          : existing.next_occurrence_at;
      if (
        anchorCompletion &&
        nextKey &&
        nextKey !== key &&
        parsed.completed !== null &&
        parsed.completed !== undefined &&
        anchorCompletion.completed_at !== parsed.completed
      ) {
        key = nextKey;
      }
    }
    if (key) {
      const prior = db
        .prepare(
          `SELECT 1 AS done FROM task_completions
            WHERE task_id = ? AND occurrence_key = ?
              AND deleted_at IS NULL
              AND status IN ('completed','skipped') LIMIT 1`,
        )
        .get(existing.id, key);
      // Clients resend the same completed VTODO; the completed timestamp is
      // the stable idempotency signal after the series advanced.
      const priorAt = completedAt
        ? db
            .prepare(
              `SELECT 1 AS done FROM task_completions
                WHERE task_id = ? AND completed_at = ? AND status = 'completed'
                  AND deleted_at IS NULL
                LIMIT 1`,
            )
            .get(existing.id, completedAt)
        : undefined;
      if (prior || priorAt) {
        // A repeated completed PUT for the same occurrence must not advance
        // the series again.
        status = existing.status;
        completedAt = existing.status === "done" ? existing.completed_at : null;
        nextAt = existing.next_occurrence_at;
        nextLocal = existing.next_occurrence_local;
        occurrenceSeq = existing.occurrence_seq;
        effectiveRemindAt = existing.remind_at;
        seriesEndedAt = existing.series_ended_at;
      } else {
        const plan = planRecurrenceAdvance({
          rrule: existing.rrule,
          dtstartLocal: existing.dtstart_local,
          timezone: existing.timezone ?? tz,
          count: existing.recurrence_count,
          untilUtc: existing.recurrence_until_utc,
          untilDate: existing.recurrence_until_date,
          wkst: existing.wkst,
          clampPolicy:
            existing.clamp_policy === "last-day" ? "last-day" : "skip",
          allDay: existing.all_day === 1,
          reminderTimeLocal: existing.reminder_time_local,
          remindOffsetMinutes: existing.remind_offset_minutes,
          remindAt: existing.remind_at,
          recurrenceMode:
            existing.recurrence_mode === "completion"
              ? "completion"
              : "schedule",
          occurrenceKey: key,
          completedAtIso: completedAt ?? now,
        }, existing.occurrence_seq);
        if (plan) {
          completion = { key, at: completedAt ?? now };
          if (plan.ended || !plan.nextAt) {
            status = "done";
            completedAt = completedAt ?? now;
            seriesEndedAt = now;
            nextAt = null;
            nextLocal = null;
            effectiveRemindAt = null;
            occurrenceSeq = plan.seq;
          } else {
            status = "open";
            completedAt = null;
            nextAt = plan.nextAt;
            nextLocal = plan.nextLocal;
            effectiveRemindAt = plan.remindAt;
            occurrenceSeq = plan.seq;
          }
        }
      }
    }
  }
  // Full replacement: an omitted PRIORITY resets to the no-priority default
  // (Morrow 0), it does not resurrect the stored value.
  const priority =
    parsed.priority !== null ? priorityFromIcal(parsed.priority) : 0;
  // `rev` is the server revision (bumped on every write); SEQUENCE belongs to
  // the client and only moves forward. They must not stand in for each other:
  // an in-app edit bumps rev without a client SEQUENCE bump.
  const nextRev = existing ? existing.rev + 1 : 1;
  const nextSequence = Math.max(
    existing?.ical_sequence ?? 0,
    Math.min(parsed.sequence ?? 0, MAX_ICAL_SEQUENCE),
  );

  const rawTitle =
    parsed.summary?.trim() || existing?.title || "Untitled reminder";
  const validatedTitle = taskTitleSchema.safeParse(rawTitle);
  if (!validatedTitle.success) {
    throw new CalDavIcsError(
      "invalid_title",
      `SUMMARY is not a valid task title: ${validatedTitle.error.issues[0]?.message ?? "invalid title"}.`,
    );
  }
  assertValidIcsNotes(parsed.description);
  const values = {
    id,
    user_id: existing?.user_id ?? user.id,
    list_id: existing?.list_id ??
      (collection.kind === "list" ? collection.listId : null),
    title: validatedTitle.data,
    // Full replacement: an omitted DESCRIPTION clears the stored notes
    // instead of resurrecting them on every subsequent PUT.
    notes: parsed.description ?? null,
    ical_uid: uid,
    caldav_href: href,
    ical_sequence: nextSequence,
    status,
    priority,
    due_at: dueAt,
    due_date: dueDate,
    all_day: allDay ? 1 : 0,
    timezone: persistedTimezone,
    remind_at: effectiveRemindAt,
    reminder_disabled: reminderDisabled,
    reminder_time_local: reminderTimeLocal,
    remind_offset_minutes: absoluteAlarm ? null : offset,
    dtstart_local: dtstartLocal,
    next_occurrence_at: nextAt,
    next_occurrence_local: nextLocal,
    occurrence_seq: occurrenceSeq,
    series_ended_at: seriesEndedAt,
    rrule,
    recurrence_until_utc: normalizedRule.untilUtc,
    recurrence_until_date: normalizedRule.untilDate,
    recurrence_count: normalizedRule.count,
    completed_at: completedAt,
    rev: nextRev,
    updated_at: now,
  };

  const after: TaskRow = {
    id,
    user_id: existingFull?.user_id ?? values.user_id,
    list_id: existingFull?.list_id ?? values.list_id ?? null,
    title: values.title,
    notes: values.notes,
    ical_uid: values.ical_uid,
    caldav_href: values.caldav_href,
    ical_sequence: values.ical_sequence,
    status: values.status,
    priority: values.priority,
    due_at: values.due_at,
    due_date: values.due_date,
    all_day: values.all_day,
    timezone: values.timezone,
    remind_at: values.remind_at,
    reminder_disabled: values.reminder_disabled,
    reminder_time_local: values.reminder_time_local,
    remind_offset_minutes: values.remind_offset_minutes,
    snoozed_until: existingFull?.snoozed_until ?? null,
    dtstart_local: values.dtstart_local,
    next_occurrence_at: values.next_occurrence_at,
    next_occurrence_local: values.next_occurrence_local,
    occurrence_seq: values.occurrence_seq,
    rrule: values.rrule,
    recurrence_until_utc: values.recurrence_until_utc,
    recurrence_until_date: values.recurrence_until_date,
    recurrence_count: values.recurrence_count,
    wkst: existingFull?.wkst ?? null,
    recurrence_mode: existingFull?.recurrence_mode ?? "schedule",
    clamp_policy: existingFull?.clamp_policy ?? "skip",
    series_ended_at: values.series_ended_at,
    missed_count: existingFull?.missed_count ?? 0,
    completed_at: values.completed_at,
    sort_key: existingFull?.sort_key ?? initialSortKey(),
    created_by: existingFull?.created_by ?? "caldav",
    updated_by: "caldav",
    rev: values.rev,
    created_at: existingFull?.created_at ?? now,
    updated_at: values.updated_at,
    deleted_at: null,
  };
  const scheduleChanged =
    !existingFull ||
    existingFull.due_at !== after.due_at ||
    existingFull.due_date !== after.due_date ||
    existingFull.all_day !== after.all_day ||
    existingFull.timezone !== after.timezone ||
    existingFull.remind_at !== after.remind_at ||
    Number(existingFull.reminder_disabled ?? 0) !== after.reminder_disabled ||
    existingFull.reminder_time_local !== after.reminder_time_local ||
    existingFull.remind_offset_minutes !== after.remind_offset_minutes ||
    existingFull.rrule !== after.rrule ||
    existingFull.dtstart_local !== after.dtstart_local ||
    existingFull.next_occurrence_at !== after.next_occurrence_at;
  const written = taskMutationService.persistTask({
    mode: existingFull ? "update" : "create",
    before: existingFull,
    after,
    actor: "caldav",
    actorId: user.id,
    action: existingFull ? "task.update" : "task.create",
    eventType: existingFull ? "task.update" : "task.create",
    summary: existingFull
      ? `updated task "${after.title}" via CalDAV`
      : `created task "${after.title}" via CalDAV`,
    deliveryPolicy: scheduleChanged ? "all" : "none",
    completion: completion
      ? {
          key: completion.key,
          status: "completed",
          at: completion.at,
          source: "user",
        }
      : null,
    // persistTask diffs task_tags + live exceptions around this callback and
    // stores the inverse in the activity `after.__txWork` sidecar, so undoing
    // this PUT reverts category/EXDATE changes alongside the task row.
    txWork: () => {
      // Always reconcile exception validity against the new series shape
      // (even when this write does not manage EXDATEs, e.g. ICS import), so
      // removing/changing a rule never leaves orphan RECURRENCE-ID rows.
      syncExdates(
        collection,
        {
          id,
          user_id: after.user_id,
          all_day: after.all_day,
          timezone: after.timezone,
          rrule: after.rrule,
          dtstart_local: after.dtstart_local,
          recurrence_count: after.recurrence_count,
          recurrence_until_utc: after.recurrence_until_utc,
          recurrence_until_date: after.recurrence_until_date,
          wkst: after.wkst,
          clamp_policy: after.clamp_policy,
          reminder_time_local: after.reminder_time_local,
        },
        parsed.exdates,
        href,
        { reconcile: reconcileExdates },
      );
      // Full replacement: apply even when CATEGORIES is absent (null) so the
      // stored set is cleared rather than retained. Only the authenticated
      // user's own tag links are replaced (see applyCategories).
      applyCategories(user.id, id, parsed.categories ?? [], now);
    },
  });
  return {
    task: written.after as unknown as CalTask,
    event: options.audit === false ? null : written.event,
  };
}

/**
 * CalDAV RRULE text may embed COUNT/UNTIL. Morrow stores those as first-class
 * columns so a later REST edit can enforce "COUNT and UNTIL are exclusive";
 * leaving them in `tasks.rrule` made the next PATCH fail with duplicate COUNT.
 */
export function normalizeCalDavRrule(raw: string | null): {
  rrule: string | null;
  count: number | null;
  untilUtc: string | null;
  untilDate: string | null;
} {
  if (!raw) return { rrule: null, count: null, untilUtc: null, untilDate: null };
  const body = raw.replace(/^RRULE:/i, "").trim();
  const kept: string[] = [];
  let count: number | null = null;
  let untilUtc: string | null = null;
  let untilDate: string | null = null;
  for (const part of body.split(";")) {
    const value = part.trim();
    if (!value) continue;
    const countMatch = /^COUNT=(\d+)$/i.exec(value);
    if (countMatch) {
      const parsed = Number.parseInt(countMatch[1] as string, 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        count = parsed;
      } else {
        // Keep invalid/overflowing COUNT in the rule text so recurrence
        // validation rejects it instead of silently turning it into an
        // infinite series.
        kept.push(value);
      }
      continue;
    }
    const untilMatch = /^UNTIL=([^;]+)$/i.exec(value);
    if (untilMatch) {
      const until = (untilMatch[1] as string).trim().toUpperCase();
      const instant = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(
        until,
      );
      const date = /^(\d{4})(\d{2})(\d{2})$/.exec(until);
      if (instant) {
        untilUtc = `${instant[1]}-${instant[2]}-${instant[3]}T${instant[4]}:${instant[5]}:${instant[6]}.000Z`;
      } else if (date) {
        untilDate = `${date[1]}-${date[2]}-${date[3]}`;
      } else {
        // Unknown UNTIL shape: leave it for assertValidRecurrence to reject.
        kept.push(value);
      }
      continue;
    }
    kept.push(value);
  }
  return {
    rrule: kept.length > 0 ? kept.join(";") : null,
    count,
    untilUtc,
    untilDate,
  };
}
