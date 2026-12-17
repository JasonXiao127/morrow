/**
 * Floating-time, option-list, and proleptic Gregorian calendar helpers shared
 * by the recurrence engine modules.
 */
import { Temporal } from "@js-temporal/polyfill";
import { normalizeWallDateTime, wallDateTimeInZone } from "./time.js";
import type { WallDate, WallDateTime } from "./time.js";
import type { ParsedRecurrence } from "./recurrenceTypes.js";

// ---------------------------------------------------------------------------
// Floating-time helpers (Date.UTC is used as a wall-clock carrier only)
// ---------------------------------------------------------------------------

export function floatingFromWall(wall: string): Date {
  const dt = Temporal.PlainDateTime.from(normalizeWallDateTime(wall));
  // Date.UTC maps years 0..99 onto 1900..1999; setUTCFullYear preserves
  // proleptic calendar years in the full Temporal range.
  const out = new Date(0);
  out.setUTCFullYear(dt.year, dt.month - 1, dt.day);
  out.setUTCHours(dt.hour, dt.minute, dt.second, 0);
  return out;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

export function wallFromFloating(date: Date): WallDateTime {
  return (
    `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
  );
}

export function dateFromFloating(date: Date): WallDate {
  return wallFromFloating(date).slice(0, 10);
}

export function isSet(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}
/**
 * Floating (wall-clock carrier) cutoff for an `upTo` instant. The wall time
 * of `upTo` in the task timezone plus two days of slack covers every UTC
 * offset and DST shift (including a skipped day) between a floating local
 * time and its resolved instant, so no occurrence at or before `upTo` can
 * have a floating time beyond this cutoff. `collectBaseDates` still pushes
 * the first base date past the cutoff as a sentinel: `applyLastDayClamp`
 * needs a base date in the following month/year to fill a clamped
 * occurrence inside the window, and the caller filters the sentinel and
 * any clamp additions back out by instant.
 */
export const UPTO_FLOATING_SLACK_MS = 2 * 24 * 60 * 60 * 1000;

export function floatingStopMsForUpTo(parsed: ParsedRecurrence, upToMs: number): number {
  const wall = wallDateTimeInZone(upToMs, parsed.timezone);
  return floatingFromWall(wall).getTime() + UPTO_FLOATING_SLACK_MS;
}
export function numericOptionList(value: unknown): number[] {
  if (value === null || value === undefined) return [];
  const entries = Array.isArray(value) ? value : [value];
  return entries.filter(
    (entry): entry is number =>
      typeof entry === "number" && Number.isFinite(entry),
  );
}

export function weekdayOptionList(value: unknown): number[] {
  if (value === null || value === undefined) return [];
  const entries = Array.isArray(value) ? value : [value];
  const out: number[] = [];
  for (const entry of entries) {
    if (typeof entry === "number") {
      out.push(entry);
    } else if (Array.isArray(entry)) {
      // Internal bynweekday tuples are `[weekday, ordinal]`.
      if (typeof entry[0] === "number") out.push(entry[0]);
    } else if (entry !== null && typeof entry === "object") {
      const weekday = (entry as { weekday?: unknown }).weekday;
      if (typeof weekday === "number") out.push(weekday);
    } else if (typeof entry === "string") {
      const weekday = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"].indexOf(
        entry.toUpperCase(),
      );
      if (weekday >= 0) out.push(weekday);
    }
  }
  return out;
}

export function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const remainder = x % y;
    x = y;
    y = remainder;
  }
  return x;
}
// Proleptic Gregorian calendar arithmetic (no Date allocation per stepped
// period; the direct stepped scanner in recurrenceGenerate and the cycle proof
// in recurrencePlan iterate up to a full 400-year cycle).
export function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

const MONTH_DAYS_NONLEAP = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DAYS_BEFORE_MONTH_NONLEAP = [
  0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334,
];

export function monthLength(leap: boolean, month: number): number {
  return MONTH_DAYS_NONLEAP[month - 1]! + (leap && month === 2 ? 1 : 0);
}

export function dayOfYearFor(year: number, month: number, day: number): number {
  return (
    DAYS_BEFORE_MONTH_NONLEAP[month - 1]! +
    (isLeapYear(year) && month > 2 ? 1 : 0) +
    day
  );
}
export function strictlyIncreasing(values: number[]): boolean {
  for (let i = 1; i < values.length; i += 1) {
    if (!(values[i]! > values[i - 1]!)) return false;
  }
  return true;
}
