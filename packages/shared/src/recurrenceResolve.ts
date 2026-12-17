/**
 * Resolve generated floating dates into occurrences and compare them to UNTIL.
 */
import { dateFromFloating, wallFromFloating } from "./recurrenceCalendar.js";
import { resolveAllDayReminder, resolveWallTime, toInstant } from "./time.js";
import type {
  Occurrence,
  ParsedRecurrence,
  ParsedUntil,
} from "./recurrenceTypes.js";

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export function resolveOccurrence(
  date: Date,
  index: number,
  parsed: ParsedRecurrence,
): Occurrence {
  if (parsed.allDay) {
    const local = dateFromFloating(date);
    const resolved = resolveAllDayReminder(
      local,
      parsed.reminderTime,
      parsed.timezone,
    );
    return {
      index,
      local,
      wall: resolved.wall,
      instant: resolved.instant,
      instantIso: resolved.instantIso,
      occurrenceKey: local,
      allDay: true,
    };
  }

  const local = wallFromFloating(date);
  const resolved = resolveWallTime(local, parsed.timezone);
  return {
    index,
    local,
    wall: resolved.wall,
    instant: resolved.instant,
    instantIso: resolved.instantIso,
    occurrenceKey: resolved.instantIso,
    allDay: false,
  };
}

export function isAfterUntil(occurrence: Occurrence, until: ParsedUntil): boolean {
  if (until.kind === "utc") {
    return (
      toInstant(occurrence.instantIso).epochMilliseconds >
      toInstant(until.value).epochMilliseconds
    );
  }
  // All-day local is a date; date < dateT23:59:59, so the final day is
  // included. Timed local is already YYYY-MM-DDTHH:mm:ss.
  return occurrence.local > until.value;
}
