/**
 * `clamp_policy = "last-day"` fill logic for invalid month-end dates.
 */
// rrule's published main is CommonJS. Node's ESM loader does not synthesize
// its named exports, so use the default (module.exports) object at runtime.
import rrule from "rrule";
import { floatingFromWall, isSet } from "./recurrenceCalendar.js";
import type { ParsedRecurrence } from "./recurrenceTypes.js";
const { Frequency } = rrule;

// rrule itself stops at the end of year 9999, so synthetic clamp fills must
// not walk past the representable domain either.
const MAX_CLAMP_YEAR = 9999;

/**
 * For `last-day`, fill only months/years where the requested calendar day
 * does not exist. Existing rrule occurrences are untouched. This is more
 * precise than a blanket BYMONTHDAY=-1: Jan 30 monthly becomes
 * Jan 30, Feb 28, Mar 30 (not Mar 31).
 *
 * `fillHorizonMs` (floating wall-clock milliseconds) bounds synthetic fills
 * when rrule produces no valid future candidates at all (for example
 * `FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30`, where every occurrence comes from
 * clamping). Without a future bound the loop would only inspect the DTSTART
 * period and never synthesize later members. Existing generated dates still
 * extend the fill window (the first date past a window acts as the sentinel
 * that lets the preceding month/year be filled).
 */
export function applyLastDayClamp(
  dates: Date[],
  parsed: ParsedRecurrence,
  fillHorizonMs: number | null = null,
): Date[] {
  if (parsed.clampPolicy !== "last-day" || dates.length === 0) return dates;
  const options = parsed.options;
  const freq = options.freq;
  if (freq !== Frequency.MONTHLY && freq !== Frequency.YEARLY) return dates;
  const interval = Math.max(1, options.interval ?? 1);

  // Rules that select by weekday/position never produce an invalid date.
  if (
    isSet(options.byweekday) ||
    isSet(options.bynweekday) ||
    isSet(options.bysetpos) ||
    isSet(options.byyearday) ||
    isSet(options.byweekno) ||
    isSet(options.byhour)
  ) {
    return dates;
  }

  const dtstart = floatingFromWall(parsed.dtstart);
  const dtstartDay = dtstart.getUTCDate();
  const dtstartMonth = dtstart.getUTCMonth() + 1;

  let targetDay = dtstartDay;
  if (isSet(options.bymonthday)) {
    const days = Array.isArray(options.bymonthday)
      ? options.bymonthday
      : [options.bymonthday as number];
    const onlyDay = days[0];
    if (
      days.length !== 1 ||
      onlyDay === undefined ||
      !Number.isInteger(onlyDay) ||
      onlyDay < 1
    ) {
      return dates;
    }
    targetDay = onlyDay;
  }

  if (targetDay <= 28) return dates;

  const byMonth = isSet(options.bymonth)
    ? Array.isArray(options.bymonth)
      ? options.bymonth
      : [options.bymonth as number]
    : null;
  const onlyMonth = byMonth?.[0];
  if (
    byMonth &&
    (byMonth.length !== 1 ||
      onlyMonth === undefined ||
      onlyMonth < 1 ||
      onlyMonth > 12)
  ) {
    return dates;
  }
  const targetMonth = onlyMonth ?? dtstartMonth;

  const hour = dtstart.getUTCHours();
  const minute = dtstart.getUTCMinutes();
  const second = dtstart.getUTCSeconds();
  const sorted = [...dates].sort((a, b) => a.getTime() - b.getTime());
  const existingMonths = new Set(
    sorted.map((d) => `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`),
  );
  const existingYears = new Set(sorted.map((d) => d.getUTCFullYear()));
  const additions: Date[] = [];
  const last = sorted[sorted.length - 1];
  if (!last) return dates;
  const horizon =
    fillHorizonMs !== null && Number.isFinite(fillHorizonMs)
      ? new Date(fillHorizonMs)
      : null;

  if (freq === Frequency.MONTHLY) {
    let year = dtstart.getUTCFullYear();
    let month = dtstart.getUTCMonth() + 1;
    let lastKey = last.getUTCFullYear() * 12 + last.getUTCMonth();
    if (horizon !== null) {
      const horizonKey =
        horizon.getUTCFullYear() * 12 + horizon.getUTCMonth();
      if (horizonKey > lastKey) lastKey = horizonKey;
    }
    const maxKey = MAX_CLAMP_YEAR * 12 + 11;
    if (lastKey > maxKey) lastKey = maxKey;
    let keyNumber = year * 12 + (month - 1);
    while (keyNumber <= lastKey) {
      // A monthly rule with BYMONTH only targets those months; synthesize a
      // clamped date there rather than filling unrelated months.
      if (onlyMonth === undefined || month === onlyMonth) {
        const key = `${year}-${month}`;
        if (!existingMonths.has(key)) {
          const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
          if (targetDay > lastDay) {
            additions.push(
              new Date(Date.UTC(year, month - 1, lastDay, hour, minute, second)),
            );
          }
        }
      }
      // Advance by the rule's interval in months.
      keyNumber += interval;
      year = Math.floor(keyNumber / 12);
      month = (keyNumber % 12) + 1;
    }
  } else {
    let lastYear = last.getUTCFullYear();
    if (horizon !== null && horizon.getUTCFullYear() > lastYear) {
      lastYear = horizon.getUTCFullYear();
    }
    if (lastYear > MAX_CLAMP_YEAR) lastYear = MAX_CLAMP_YEAR;
    for (
      let year = dtstart.getUTCFullYear();
      year <= lastYear;
      year += interval
    ) {
      if (existingYears.has(year)) continue;
      const lastDay = new Date(Date.UTC(year, targetMonth, 0)).getUTCDate();
      if (targetDay > lastDay) {
        additions.push(
          new Date(
            Date.UTC(year, targetMonth - 1, lastDay, hour, minute, second),
          ),
        );
      }
    }
  }

  if (additions.length === 0) return sorted;
  const all = [...sorted, ...additions].sort((a, b) => a.getTime() - b.getTime());
  const deduped: Date[] = [];
  for (const date of all) {
    const previous = deduped[deduped.length - 1];
    if (previous === undefined || previous.getTime() !== date.getTime()) {
      deduped.push(date);
    }
  }
  return deduped;
}
