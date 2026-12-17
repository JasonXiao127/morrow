import type { ParsedCapture, Task, UpdateTaskInput } from "@/api";
import { dateKey, isDateOnlyTask, parseDateKey, todayKeyInZone } from "./format";

export interface RecurrenceOption {
  id: string;
  label: string;
  rrule: string | null;
}

export const RECURRENCE_OPTIONS: RecurrenceOption[] = [
  { id: "none", label: "Doesn’t repeat", rrule: null },
  { id: "daily", label: "Every day", rrule: "RRULE:FREQ=DAILY" },
  { id: "weekdays", label: "Every weekday", rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" },
  { id: "weekly", label: "Every week", rrule: "RRULE:FREQ=WEEKLY" },
  { id: "biweekly", label: "Every 2 weeks", rrule: "RRULE:FREQ=WEEKLY;INTERVAL=2" },
  { id: "monthly", label: "Every month", rrule: "RRULE:FREQ=MONTHLY" },
  { id: "yearly", label: "Every year", rrule: "RRULE:FREQ=YEARLY" },
];

export function recurrenceValue(rrule: string | null | undefined): string {
  if (!rrule) return "none";
  const normalized = rrule.toUpperCase().replace(/\s+/g, "");
  // Exact match only. A prefix match (FREQ=WEEKLY for BYDAY=MO,WE,FR) used to
  // collapse a custom rule to a preset and silently drop BYDAY/COUNT/UNTIL on
  // the next save. Anything with extra parts stays "custom" verbatim.
  const exact = RECURRENCE_OPTIONS.find(
    (option) => option.rrule?.toUpperCase().replace(/\s+/g, "") === normalized,
  );
  return exact?.id ?? "custom";
}

export interface RruleBounds {
  count: number | null;
  /** Raw UNTIL token (date or UTC date-time), if present. */
  until: string | null;
}

/** Read inline COUNT/UNTIL so the Ends control can own them explicitly. */
export function extractRruleBounds(
  rrule: string | null | undefined,
): RruleBounds {
  if (!rrule) return { count: null, until: null };
  const count = /(?:^|;)COUNT=(\d+)(?:;|$)/i.exec(rrule);
  const until = /(?:^|;)UNTIL=([^;]+)(?:;|$)/i.exec(rrule);
  const parsedCount = count ? Number.parseInt(count[1] as string, 10) : null;
  return {
    count:
      parsedCount !== null && Number.isSafeInteger(parsedCount)
        ? parsedCount
        : null,
    until: until?.[1] ?? null,
  };
}

/** Remove inline COUNT/UNTIL, preserving the rest of the rule (e.g. BYDAY). */
export function stripRruleBounds(rrule: string | null | undefined): string {
  if (!rrule) return "";
  return rrule
    .replace(/(^|;)COUNT=\d+(?=;|$)/gi, "$1")
    .replace(/(^|;)UNTIL=[^;]+(?=;|$)/gi, "$1")
    .replace(/^;+|;+$/g, "")
    .replace(/;;+/g, ";");
}

/** `YYYY-MM-DD` from an iCalendar/ISO UNTIL token, for `input[type=date]`. */
export function rruleUntilDate(until: string | null | undefined): string {
  if (!until) return "";
  const token = until.trim();
  let match = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(token);
  if (!match) match = /^(\d{4})(\d{2})(\d{2})(?:T|$)/.exec(token);
  if (!match) return "";
  const [, year, month, day] = match;
  const date = new Date(
    Date.UTC(Number(year), Number(month) - 1, Number(day)),
  );
  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() !== Number(month) - 1 ||
    date.getUTCDate() !== Number(day)
  ) {
    return "";
  }
  return `${year}-${month}-${day}`;
}

/**
 * Exact UTC instant for an inline UNTIL token, when it carries a time.
 * Accepts compact iCalendar UTC (`20261231T235959Z`), ISO UTC/offset
 * timestamps, and compact/ISO floating wall datetimes resolved in `timezone`.
 * Date-only or midnight-floating tokens return null so callers persist them
 * as an inclusive `recurrenceUntilDate` day instead of inventing an instant.
 */
export function rruleUntilUtc(
  until: string | null | undefined,
  timezone?: string,
): string | null {
  if (!until) return null;
  const token = until.trim();
  const date = rruleUntilDate(token);
  if (!date) return null;

  const compactUtc = /^\d{8}T(\d{2})(\d{2})(\d{2})Z$/i.exec(token);
  if (compactUtc) {
    const hour = Number(compactUtc[1]);
    const minute = Number(compactUtc[2]);
    const second = Number(compactUtc[3]);
    if (hour > 23 || minute > 59 || second > 59) return null;
    const parsed = new Date(
      `${date}T${compactUtc[1]}:${compactUtc[2]}:${compactUtc[3]}Z`,
    );
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  if (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(
      token,
    )
  ) {
    const parsed = new Date(token);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }

  const compactWall = /^\d{8}T(\d{2})(\d{2})(\d{2})$/.exec(token);
  let wall: string | null = null;
  if (compactWall) {
    const hour = Number(compactWall[1]);
    const minute = Number(compactWall[2]);
    const second = Number(compactWall[3]);
    if (hour > 23 || minute > 59 || second > 59) return null;
    wall = `${date}T${compactWall[1]}:${compactWall[2]}:${compactWall[3]}`;
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(token)) {
    wall = token.length === 16 ? `${token}:00` : token;
  }
  if (!wall || !timezone) return null;
  const base = wallDateTimeInZoneToIso(`${date}T${wall.slice(11, 16)}`, timezone);
  if (!base) return null;
  const seconds = Number(wall.slice(17, 19) || "0");
  const ms = Date.parse(base);
  if (Number.isNaN(ms) || !Number.isFinite(seconds)) return null;
  return new Date(ms + seconds * 1000).toISOString();
}

/**
 * Inline COUNT/UNTIL from a typed RRULE expressed as the editor's Ends fields.
 * When a custom rule is saved its inline bounds are stripped from the string,
 * so they must be carried into the dedicated columns or the series is saved
 * unbounded. A rule with no inline bounds reports `mode: "none"`.
 */
export function rruleEndFields(rrule: string | null | undefined): {
  mode: "none" | "date" | "count";
  untilDate: string;
  count: string;
} {
  const bounds = extractRruleBounds(rrule);
  if (bounds.count != null) {
    return { mode: "count", untilDate: "", count: String(bounds.count) };
  }
  if (bounds.until != null) {
    return { mode: "date", untilDate: rruleUntilDate(bounds.until), count: "10" };
  }
  return { mode: "none", untilDate: "", count: "10" };
}

/**
 * Ends fields to persist from the editor. Inline COUNT/UNTIL typed into a
 * custom rule win, but a rule without inline bounds must NOT reset an existing
 * bound (e.g. a CalDAV-imported `FREQ=DAILY` whose COUNT lives in the dedicated
 * column). In that case the editor's current Ends controls are authoritative.
 */
export function savedEndFields(
  recurrence: string,
  customRrule: string,
  fallback: { mode: "none" | "date" | "count"; untilDate: string; count: string },
): { mode: "none" | "date" | "count"; untilDate: string; count: string } {
  if (recurrence === "custom" && customRrule.trim()) {
    const inline = rruleEndFields(customRrule);
    if (inline.mode !== "none") return inline;
  }
  return fallback;
}

export function recurrenceLabelForValue(value: string, rrule?: string | null): string {
  if (value === "custom") return rrule ? "Custom repeat" : "Repeat";
  return RECURRENCE_OPTIONS.find((option) => option.id === value)?.label ?? "Doesn’t repeat";
}

const REMINDER_PRESETS = new Set(["0", "-10", "-60", "-1440"]);

/**
 * Map a stored reminder offset onto the TaskDetail `<select>` value. Custom
 * offsets (for example -30 from CalDAV or the API) must select "custom" so the
 * minutes stay visible and editable instead of leaving the control blank.
 */
export function reminderSelectValue(
  task: Pick<Task, "remindAt" | "remindOffsetMinutes">,
): string {
  if (task.remindAt == null && task.remindOffsetMinutes == null) return "none";
  if (task.remindOffsetMinutes == null) return "0";
  const value = String(task.remindOffsetMinutes);
  return REMINDER_PRESETS.has(value) ? value : "custom";
}

export function customReminderOffset(
  task: Pick<Task, "remindAt" | "remindOffsetMinutes">,
): string {
  return reminderSelectValue(task) === "custom"
    ? String(task.remindOffsetMinutes)
    : "";
}

/**
 * Whether the reminder fields in the task editor differ from the task's
 * current values. The `<select>` value alone is not enough: two custom
 * offsets share the "custom" option, so the minute count must be compared
 * explicitly or an edit silently keeps the old reminder time.
 */
export function reminderFormChanged(
  current: {
    selection: string;
    customOffset: string;
    allDay: boolean;
    reminderTime: string;
  },
  base: {
    selection: string;
    customOffset: string;
    allDay: boolean;
    reminderTime: string;
  },
): boolean {
  if (current.selection !== base.selection) return true;
  if (
    current.selection === "custom" &&
    current.customOffset.trim() !== base.customOffset.trim()
  ) {
    return true;
  }
  const currentTime = current.allDay
    ? current.reminderTime.trim().slice(0, 5)
    : null;
  const baseTime = base.allDay ? base.reminderTime.trim().slice(0, 5) : null;
  return currentTime !== baseTime;
}

/**
 * Resolve a recurrence picker value to an RRULE. Besides preset ids and the
 * `custom` editor value, accept a raw rule from the deterministic capture
 * parser (`RRULE:FREQ=DAILY` or a bare `FREQ=WEEKLY;BYDAY=MO`); otherwise an
 * inline capture with a Date/Remind chip silently dropped typed recurrence.
 */
export function rruleForValue(value: string, custom?: string | null): string | null {
  if (value === "custom") return custom?.trim() || null;
  const preset = RECURRENCE_OPTIONS.find((option) => option.id === value);
  if (preset) return preset.rrule;
  const raw = /^(?:RRULE:)?\s*(FREQ=.*)$/i.exec(value.trim());
  return raw ? `RRULE:${raw[1]!.trim()}` : null;
}

/** `datetime-local` value in the browser's local timezone. */
export function toDateTimeLocal(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

/** Format an ISO instant as `datetime-local` in a specific IANA zone. */
export function toDateTimeLocalInZone(
  iso: string | null | undefined,
  timezone: string,
): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date);
    const part = (type: string): string =>
      parts.find((entry) => entry.type === type)?.value ?? "";
    const year = part("year");
    const month = part("month");
    const day = part("day");
    const hour = part("hour");
    const minute = part("minute");
    if (!year || !month || !day || !hour || !minute) return toDateTimeLocal(iso);
    return `${year}-${month}-${day}T${hour}:${minute}`;
  } catch {
    return toDateTimeLocal(iso);
  }
}

export function toDateInput(value: string | null | undefined): string {
  if (!value) return "";
  return value.slice(0, 10);
}

/** Local wall datetime with seconds: `YYYY-MM-DDTHH:mm:ss`. */
export function wallDateTimeFromLocal(value: string): string | null {
  if (!value) return null;
  const [datePart, timePart = "00:00"] = value.split("T");
  if (!datePart) return null;
  const time = timePart.length === 5 ? `${timePart}:00` : timePart.slice(0, 8);
  return `${datePart}T${time}`;
}

export function localDateTimeToIso(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Convert a `datetime-local` wall time in a specific IANA zone to a UTC
 * instant. `new Date("YYYY-MM-DDTHH:mm")` interprets the value in the
 * browser's zone, so a browser in UTC would shift a New York user's 09:00
 * reminder by five hours.
 */
export function wallDateTimeInZoneToIso(
  value: string,
  timezone: string,
): string | null {
  if (!value) return null;
  const valueParts = value.split("T");
  const datePart = valueParts[0];
  if (!datePart) return null;
  const timePart = valueParts[1] ?? "00:00";
  const [year, month, day] = datePart.split("-").map(Number);
  const [hour, minute] = timePart.split(":").map(Number);
  if (
    year === undefined ||
    month === undefined ||
    day === undefined ||
    hour === undefined ||
    minute === undefined ||
    ![year, month, day, hour, minute].every(Number.isFinite)
  ) {
    return null;
  }
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  const requestedWall = `${datePart}T${timePart.slice(0, 5)}`;

  const partsAt = (
    timestamp: number,
  ): { offset: number; wall: string } | null => {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      }).formatToParts(new Date(timestamp));
      const part = (type: string): string =>
        parts.find((entry) => entry.type === type)?.value ?? "";
      const y = part("year");
      const mo = part("month");
      const d = part("day");
      const h = part("hour");
      const mi = part("minute");
      const s = part("second");
      if (!y || !mo || !d || !h || !mi || !s) return null;
      const asIfUtc = Date.UTC(
        Number(y),
        Number(mo) - 1,
        Number(d),
        Number(h),
        Number(mi),
        Number(s),
      );
      if (Number.isNaN(asIfUtc)) return null;
      return {
        offset: asIfUtc - timestamp,
        wall: `${y}-${mo}-${d}T${h}:${mi}`,
      };
    } catch {
      return null;
    }
  };

  // Sample offsets on both sides of the wall time so folds produce both
  // candidates and gaps produce the pre- and post-transition offsets.
  const sampled = [
    wallAsUtc - 86_400_000,
    wallAsUtc,
    wallAsUtc + 86_400_000,
  ]
    .map(partsAt)
    .filter((value): value is { offset: number; wall: string } => value !== null);
  if (sampled.length === 0) return null;

  const offsets = new Set(sampled.map((entry) => entry.offset));
  for (const entry of sampled) {
    const resolved = partsAt(wallAsUtc - entry.offset);
    if (resolved) offsets.add(resolved.offset);
  }

  const candidates = [...offsets]
    .map((offset) => {
      const timestamp = wallAsUtc - offset;
      const parts = partsAt(timestamp);
      return parts ? { timestamp, wall: parts.wall } : null;
    })
    .filter(
      (value): value is { timestamp: number; wall: string } => value !== null,
    )
    .sort((a, b) => a.timestamp - b.timestamp);

  if (candidates.length === 0) return null;
  const exact = candidates.find((entry) => entry.wall === requestedWall);
  if (exact) return new Date(exact.timestamp).toISOString();
  // Spring-forward gap: Temporal's "compatible" policy moves forward.
  const forward = candidates.find((entry) => entry.wall > requestedWall);
  if (forward) return new Date(forward.timestamp).toISOString();
  return new Date(candidates[0]!.timestamp).toISOString();
}

/** A repeat needs a DTSTART; the form must not silently drop the rule. */
export function recurrenceNeedsStart(schedule: {
  rrule?: string | null;
  dueAt?: string | null;
  dueDate?: string | null;
}): boolean {
  return Boolean(schedule.rrule && !schedule.dueAt && !schedule.dueDate);
}

export function localDateKey(value: string): string {
  return value.slice(0, 10);
}

export function addDaysToDateKey(key: string, days: number): string {
  const date = parseDateKey(key);
  if (!date) return key;
  date.setDate(date.getDate() + days);
  return dateKey(date);
}

export function todayDateInput(now = new Date()): string {
  return dateKey(now);
}

export function tomorrowAtNine(
  now = new Date(),
  timezone?: string,
): Date {
  const zone =
    timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  try {
    const tomorrow = addDaysToDateKey(todayKeyInZone(zone, now), 1);
    const iso = wallDateTimeInZoneToIso(`${tomorrow}T09:00`, zone);
    if (iso) return new Date(iso);
  } catch {
    // Fall through to the browser-local calculation.
  }
  const date = new Date(now);
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date;
}

export function inMinutes(minutes: number, now = Date.now()): Date {
  return new Date(now + minutes * 60_000);
}

export interface ScheduleInput {
  /** `datetime-local` for a timed task. */
  dateTimeLocal?: string;
  /** `YYYY-MM-DD` for an all-day task. */
  dateLocal?: string;
  allDay?: boolean;
  rrule?: string | null;
  customRrule?: string | null;
  timezone?: string;
}

/**
 * Build the schedule half of a create/update payload. Clearing the date also
 * clears recurrence, because an occurrence needs a DTSTART.
 */
export function scheduleFields(input: ScheduleInput): UpdateTaskInput {
  const timezone = input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const recurrenceValue = input.rrule ?? "none";
  const rrule = rruleForValue(recurrenceValue, input.customRrule);
  const allDay = Boolean(input.allDay || (!input.dateTimeLocal && input.dateLocal));

  if (allDay && input.dateLocal) {
    // Deliberately omit `timezone` for all-day creates: the server stores
    // null and derives the zone from the account timezone, so an account
    // timezone change rebases the wall date. Stamping the creation-zone
    // timezone here pinned UI all-day tasks to that zone forever (timezone
    // rebase only touches null-tz tasks), splitting them from API null-tz
    // all-day tasks. Timed creates below keep an explicit timezone because
    // their wall time is the user's intent. Existing explicitly-stamped
    // all-day rows are unchanged (legacy pinned).
    return {
      dueAt: null,
      dueDate: input.dateLocal,
      allDay: true,
      rrule,
      dtstartLocal: rrule ? input.dateLocal : null,
    };
  }

  if (input.dateTimeLocal) {
    const dueAt = wallDateTimeInZoneToIso(input.dateTimeLocal, timezone);
    return {
      dueAt,
      dueDate: null,
      allDay: false,
      timezone,
      rrule,
      dtstartLocal: rrule ? wallDateTimeFromLocal(input.dateTimeLocal) : null,
    };
  }

  return {
    dueAt: null,
    dueDate: null,
    allDay: false,
    timezone,
    rrule: null,
    dtstartLocal: null,
  };
}

export interface CaptureSchedule {
  dateTimeLocal: string;
  dateLocal: string;
  allDay: boolean;
  recurrence: string;
  customRrule: string;
  repeatEndMode?: "none" | "date" | "count";
  repeatUntilDate?: string;
  repeatCount?: string;
}

/** Dedicated recurrence-bound columns matching a task/editor schedule. */
export function recurrenceBoundsPatch(
  schedule: Pick<
    CaptureSchedule,
    "recurrence" | "repeatEndMode" | "repeatUntilDate" | "repeatCount"
  >,
): {
  recurrenceCount: number | null;
  recurrenceUntilDate: string | null;
  recurrenceUntilUtc: string | null;
} {
  const mode =
    schedule.recurrence === "none" ? "none" : (schedule.repeatEndMode ?? "none");
  if (mode === "count") {
    const count = Number.parseInt(schedule.repeatCount ?? "", 10);
    return {
      recurrenceCount:
        Number.isSafeInteger(count) && count > 0 ? count : null,
      recurrenceUntilDate: null,
      recurrenceUntilUtc: null,
    };
  }
  if (mode === "date") {
    return {
      recurrenceCount: null,
      recurrenceUntilDate: schedule.repeatUntilDate || null,
      recurrenceUntilUtc: null,
    };
  }
  return {
    recurrenceCount: null,
    recurrenceUntilDate: null,
    recurrenceUntilUtc: null,
  };
}

function dateTimePart(parsed: ParsedCapture, timezone?: string): string {
  if (parsed.dueAt) {
    return timezone
      ? toDateTimeLocalInZone(parsed.dueAt, timezone)
      : toDateTimeLocal(parsed.dueAt);
  }
  if (parsed.dtstartLocal && parsed.dtstartLocal.includes("T")) {
    return parsed.dtstartLocal.slice(0, 16);
  }
  return "";
}

export function captureScheduleFromParsed(
  parsed: ParsedCapture | null,
  timezone?: string,
): CaptureSchedule {
  if (!parsed) return { dateTimeLocal: "", dateLocal: "", allDay: false, recurrence: "none", customRrule: "" };
  const recurrence = recurrenceValue(parsed.rrule);
  return {
    dateTimeLocal: parsed.allDay ? "" : dateTimePart(parsed, timezone),
    dateLocal: parsed.allDay
      ? toDateInput(parsed.dueDate ?? parsed.dtstartLocal)
      : "",
    allDay: Boolean(parsed.allDay || (parsed.dueDate && !parsed.dueAt)),
    recurrence,
    customRrule: recurrence === "custom" ? parsed.rrule ?? "" : "",
  };
}

export function scheduleForTask(
  task: Task,
  timezone?: string,
): CaptureSchedule {
  const bounds = extractRruleBounds(task.rrule);
  const baseRule = stripRruleBounds(task.rrule);
  const recurrence = recurrenceValue(baseRule);
  const untilFromUtc = task.recurrenceUntilUtc
    ? (timezone
        ? toDateTimeLocalInZone(task.recurrenceUntilUtc, timezone)
        : toDateTimeLocal(task.recurrenceUntilUtc)
      ).slice(0, 10)
    : "";
  const storedUntilDate = (task.recurrenceUntilDate ?? "").slice(0, 10);
  const repeatEndMode: "none" | "date" | "count" =
    bounds.count != null
      ? "count"
      : bounds.until != null
        ? "date"
        : task.recurrenceCount != null
          ? "count"
          : storedUntilDate || untilFromUtc
            ? "date"
            : "none";
  const common = {
    recurrence,
    customRrule: recurrence === "custom" ? baseRule : "",
    repeatEndMode,
    repeatUntilDate:
      bounds.until != null
        ? rruleUntilDate(bounds.until)
        : storedUntilDate || untilFromUtc,
    repeatCount:
      bounds.count != null
        ? String(bounds.count)
        : task.recurrenceCount != null
          ? String(task.recurrenceCount)
          : "10",
  };
  // Date-only rows created with only `{ dueDate }` have `allDay: false`
  // (server default) but must open in the editor as all-day with the date
  // populated, not as a timed task with an empty datetime-local. Reuse
  // `isDateOnlyTask` so editor derivation matches display derivation.
  if (isDateOnlyTask(task)) {
    return {
      dateTimeLocal: "",
      dateLocal: toDateInput(task.nextOccurrenceLocal ?? task.dueDate),
      allDay: true,
      ...common,
    };
  }
  const instant = task.nextOccurrenceAt ?? task.dueAt;
  return {
    dateTimeLocal: timezone
      ? toDateTimeLocalInZone(instant, timezone)
      : toDateTimeLocal(instant),
    dateLocal: "",
    allDay: false,
    ...common,
  };
}

export function snoozeLabel(until: Date, timezone?: string): string {
  const formatter = new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
    ...(timezone ? { timeZone: timezone } : {}),
  });
  return formatter.format(until);
}
