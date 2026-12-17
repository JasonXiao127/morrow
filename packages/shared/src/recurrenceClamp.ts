/**
 * `clamp_policy = "last-day"` fill logic for invalid month-end dates.
 */
// rrule's published main is CommonJS. Node's ESM loader does not synthesize
// its named exports, so use the default (module.exports) object at runtime.
import rrule from "rrule";
import { floatingFromWall, isSet } from "./recurrenceCalendar.js";
import type { ParsedRecurrence } from "./recurrenceTypes.js";
const { Frequency } = rrule;

export type ClampStreamItem =
  | Date
  | { bulkSkipped: number; last: Date };

export interface LastDayClampOptions {
  /**
   * Return true when every generated time on this clamped day is provably
   * before the query's pre-window bounds (after/UNTIL), so the day can be
   * collapsed to one bulk-count marker instead of yielding every expansion.
   */
  canBulkSkipDay?: (
    year: number,
    month: number,
    lastDay: number,
    maxHour: number,
    maxMinute: number,
    maxSecond: number,
  ) => boolean;
}

// rrule itself stops at the end of year 9999, so synthetic clamp fills must
// not walk past the representable domain either.
const MAX_CLAMP_YEAR = 9999;

function numberList(value: unknown): number[] | null {
  if (value === undefined || value === null) return null;
  const values = Array.isArray(value) ? value : [value];
  return values.map((entry) => Number(entry));
}

function dateTimeKey(date: Date): string {
  return `${date.getUTCFullYear()}-${date.getUTCMonth() + 1}-${date.getUTCDate()}T${date.getUTCHours()}:${date.getUTCMinutes()}:${date.getUTCSeconds()}`;
}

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
 *
 * Multi-value BYMONTH/BYMONTHDAY and time expansions (BYHOUR/BYMINUTE/
 * BYSECOND) are supported: every selected month/day/time combination is
 * considered, and existing occurrences are matched by exact date+time key
 * (not by month/year presence, which skipped a clamped date whenever DTSTART
 * or another occurrence landed in the same month/year).
 *
 * Returns a lazy sorted stream: huge time expansions are only synthesized as
 * the collector consumes candidates and stops at its output/window bound,
 * instead of materializing a full cross-product of Dates per invalid month.
 */
export function* applyLastDayClamp(
  dates: Date[],
  parsed: ParsedRecurrence,
  fillHorizonMs: number | null = null,
  clampOptions: LastDayClampOptions = {},
): Generator<ClampStreamItem, void, void> {
  if (parsed.clampPolicy !== "last-day" || dates.length === 0) {
    yield* dates;
    return;
  }
  const options = parsed.options;
  const freq = options.freq;
  if (freq !== Frequency.MONTHLY && freq !== Frequency.YEARLY) {
    yield* dates;
    return;
  }
  const interval = Math.max(1, Math.floor(options.interval ?? 1));

  // Rules that select by weekday/position never produce an invalid date.
  if (
    isSet(options.byweekday) ||
    isSet(options.bynweekday) ||
    isSet(options.bysetpos) ||
    isSet(options.byyearday) ||
    isSet(options.byweekno)
  ) {
    yield* dates;
    return;
  }

  const dtstart = floatingFromWall(parsed.dtstart);
  const dtstartDay = dtstart.getUTCDate();
  const dtstartMonth = dtstart.getUTCMonth() + 1;

  // Requested positive month-days > 28 can be invalid depending on month.
  const candidateDays: number[] = [];
  if (isSet(options.bymonthday)) {
    const days = numberList(options.bymonthday);
    if (!days) {
      yield* dates;
      return;
    }
    for (const day of days) {
      if (!Number.isInteger(day)) {
        yield* dates;
        return;
      }
      // Negative BYMONTHDAY means "from the end" and is always valid;
      // 1..28 always exist. Only 29..31 can need clamping.
      if (day >= 29 && day <= 31) candidateDays.push(day);
      else if (day > 31) {
        yield* dates;
        return;
      }
    }
  } else if (dtstartDay > 28) {
    candidateDays.push(dtstartDay);
  }
  const targetDays = [...new Set(candidateDays)].sort((a, b) => a - b);
  if (targetDays.length === 0) {
    yield* dates;
    return;
  }

  let targetMonths: number[] | null = null;
  if (isSet(options.bymonth)) {
    const months = numberList(options.bymonth);
    if (!months) {
      yield* dates;
      return;
    }
    for (const month of months) {
      if (!Number.isInteger(month) || month < 1 || month > 12) {
        yield* dates;
        return;
      }
    }
    targetMonths = [...new Set(months)].sort((a, b) => a - b);
    if (targetMonths.length === 0) {
      yield* dates;
      return;
    }
  }

  const baseHour = dtstart.getUTCHours();
  const baseMinute = dtstart.getUTCMinutes();
  const baseSecond = dtstart.getUTCSeconds();
  const expandTime = (
    raw: unknown,
    fallback: number,
    min: number,
    max: number,
  ): number[] | null => {
    const values = numberList(raw);
    if (values === null) return [fallback];
    const valid = [...new Set(values)].sort((a, b) => a - b);
    if (
      valid.length === 0 ||
      valid.some((value) => !Number.isInteger(value) || value < min || value > max)
    ) {
      return null;
    }
    return valid;
  };
  const hours = expandTime(options.byhour, baseHour, 0, 23);
  const minutes = expandTime(options.byminute, baseMinute, 0, 59);
  const seconds = expandTime(options.bysecond, baseSecond, 0, 59);
  if (!hours || !minutes || !seconds) {
    yield* dates;
    return;
  }

  const sorted = [...dates].sort((a, b) => a.getTime() - b.getTime());
  const existingKeys = new Set(sorted.map(dateTimeKey));
  const baseDateKeys = new Set(
    sorted.map(
      (date) =>
        `${date.getUTCFullYear()}-${date.getUTCMonth() + 1}-${date.getUTCDate()}`,
    ),
  );
  const maxHour = hours[hours.length - 1]!;
  const maxMinute = minutes[minutes.length - 1]!;
  const maxSecond = seconds[seconds.length - 1]!;
  const last = sorted[sorted.length - 1];
  if (!last) {
    yield* dates;
    return;
  }
  const lastDate = last;
  const horizon =
    fillHorizonMs !== null && Number.isFinite(fillHorizonMs)
      ? new Date(fillHorizonMs)
      : null;

  function* syntheticCandidates(): Generator<ClampStreamItem, void, void> {
    function* emitClamped(
      year: number,
      month: number,
    ): Generator<ClampStreamItem, void, void> {
      const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      if (!targetDays.some((day) => day > lastDay)) return;
      const dayKey = `${year}-${month}-${lastDay}`;
      if (
        !baseDateKeys.has(dayKey) &&
        clampOptions.canBulkSkipDay?.(
          year,
          month,
          lastDay,
          maxHour,
          maxMinute,
          maxSecond,
        )
      ) {
        yield {
          bulkSkipped: hours!.length * minutes!.length * seconds!.length,
          last: new Date(
            Date.UTC(
              year,
              month - 1,
              lastDay,
              maxHour,
              maxMinute,
              maxSecond,
            ),
          ),
        };
        return;
      }
      for (const hour of hours!) {
        for (const minute of minutes!) {
          for (const second of seconds!) {
            const candidate = new Date(
              Date.UTC(year, month - 1, lastDay, hour, minute, second),
            );
            const key = dateTimeKey(candidate);
            if (!existingKeys.has(key)) {
              yield candidate;
            }
          }
        }
      }
    }

    if (freq === Frequency.MONTHLY) {
      const startYear = dtstart.getUTCFullYear();
      const startMonth = dtstart.getUTCMonth() + 1;
      let lastKey = lastDate.getUTCFullYear() * 12 + lastDate.getUTCMonth();
      if (horizon !== null) {
        const horizonKey =
          horizon.getUTCFullYear() * 12 + horizon.getUTCMonth();
        if (horizonKey > lastKey) lastKey = horizonKey;
      }
      const maxKey = MAX_CLAMP_YEAR * 12 + 11;
      if (lastKey > maxKey) lastKey = maxKey;
      let keyNumber = startYear * 12 + (startMonth - 1);
      while (keyNumber <= lastKey) {
        const year = Math.floor(keyNumber / 12);
        const month = (keyNumber % 12) + 1;
        if (targetMonths === null || targetMonths.includes(month)) {
          yield* emitClamped(year, month);
        }
        keyNumber += interval;
      }
      return;
    }

    let lastYear = lastDate.getUTCFullYear();
    if (horizon !== null && horizon.getUTCFullYear() > lastYear) {
      lastYear = horizon.getUTCFullYear();
    }
    if (lastYear > MAX_CLAMP_YEAR) lastYear = MAX_CLAMP_YEAR;
    const months = targetMonths ?? [dtstartMonth];
    for (
      let year = dtstart.getUTCFullYear();
      year <= lastYear;
      year += interval
    ) {
      for (const month of months) {
        yield* emitClamped(year, month);
      }
    }
  }

  const synthetic = syntheticCandidates();
  const firstSynth = synthetic.next();
  if (firstSynth.done) {
    // Match the eager implementation: with no clamp additions the sorted
    // base list is returned as-is (no extra base-duplicate pass).
    yield* sorted;
    return;
  }

  // Merge the sorted base dates with lazily generated synthetic dates,
  // deduping equal instants exactly as the eager sorted-union did.
  const itemMs = (item: ClampStreamItem): number =>
    item instanceof Date ? item.getTime() : item.last.getTime();
  const syntheticOnce = [firstSynth.value];
  let baseIndex = 0;
  let lastYieldedMs: number | null = null;
  for (;;) {
    const baseDate =
      baseIndex < sorted.length ? sorted[baseIndex] : undefined;
    const synthItem =
      syntheticOnce.length > 0 ? syntheticOnce[0] : undefined;
    let next: ClampStreamItem;
    if (
      baseDate !== undefined &&
      (synthItem === undefined ||
        baseDate.getTime() <= itemMs(synthItem))
    ) {
      baseIndex += 1;
      next = baseDate;
    } else if (synthItem !== undefined) {
      syntheticOnce.pop();
      next = synthItem;
    } else {
      break;
    }
    if (next instanceof Date) {
      const nextMs = next.getTime();
      if (lastYieldedMs !== null && nextMs === lastYieldedMs) continue;
      lastYieldedMs = nextMs;
      yield next;
    } else {
      lastYieldedMs = next.last.getTime();
      yield next;
    }
    // Only pull another synthetic item after the consumer asks for the next
    // candidate, so an early stop never materializes further expansions.
    if (syntheticOnce.length === 0) {
      const pulled = synthetic.next();
      if (!pulled.done) syntheticOnce.push(pulled.value);
    }
  }
}
