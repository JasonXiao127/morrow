/**
 * Recurrence filter planning, impossibility proofs, stepped-period offsets,
 * and the Gregorian cycle exhaustion bound.
 */
// rrule's published main is CommonJS. Node's ESM loader does not synthesize
// its named exports, so use the default (module.exports) object at runtime.
import rrule from "rrule";
import {
  dayOfYearFor,
  floatingFromWall,
  gcd,
  isLeapYear,
  isSet,
  monthLength,
  numericOptionList,
  strictlyIncreasing,
  weekdayOptionList,
} from "./recurrenceCalendar.js";
import type { ParsedRecurrence } from "./recurrenceTypes.js";
const { Frequency } = rrule;

// Upper-bound month lengths (February counts leap years) for the
// impossibility check below: conservative, so a leap-only day (Feb 29)
// is never declared impossible.
const MONTH_DAYS_UPPER = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * Sound subset proofs that a rule can produce no matched date at all.
 * Only ever returns true when a filter intersection is empty for every
 * calendar date, so generation can skip the rrule iterator entirely
 * (which otherwise marches period by period toward year 9999, and for
 * HOURLY+BYHOUR parity mismatches never returns from its hour-advance
 * loop). DTSTART is still emitted by the caller path in
 * `collectBaseDates`, matching RFC 5545 first-instance semantics.
 */
export function hasImpossibleFilterIntersection(parsed: ParsedRecurrence): boolean {
  const options = parsed.options;
  // BYMONTHDAY x BYMONTH: every entry must fit in at least one selected
  // month. An absent BYMONTH uses all twelve months (a superset of any
  // frequency default), which stays conservative. Skipped for last-day
  // clamp monthly/yearly series, where a nonexistent day such as Feb 31
  // is filled by clamping instead of matching. Clamp is a no-op for
  // WEEKLY/DAILY/HOURLY, so the check still applies there.
  const monthDayEntries = [
    ...numericOptionList(options.bymonthday),
    ...numericOptionList(options.bynmonthday),
  ];
  const clampApplies =
    parsed.clampPolicy === "last-day" &&
    (options.freq === Frequency.MONTHLY || options.freq === Frequency.YEARLY);
  if (monthDayEntries.length > 0 && !clampApplies) {
    const months = isSet(options.bymonth)
      ? numericOptionList(options.bymonth)
      : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    const possible = monthDayEntries.some((entry) =>
      months.some(
        (month) =>
          MONTH_DAYS_UPPER[month] !== undefined &&
          MONTH_DAYS_UPPER[month]! >= Math.abs(entry),
      ),
    );
    if (!possible) return true;
  }
  // HOURLY stepping lands only on hours congruent to DTSTART's hour
  // modulo gcd(INTERVAL, 24). A BYHOUR set with no such hour can never
  // match (this is the parity hang: even stepped hours vs odd BYHOUR).
  if (options.freq === Frequency.HOURLY && isSet(options.byhour)) {
    const interval = Math.max(1, options.interval ?? 1);
    const step = gcd(interval, 24);
    const startHour = floatingFromWall(parsed.dtstart).getUTCHours();
    const possible = numericOptionList(options.byhour).some(
      (hour) => (((hour - startHour) % step) + step) % step === 0,
    );
    if (!possible) return true;
  }
  // BYYEARDAY x (BYMONTH and/or BYMONTHDAY): a year-day entry can land on
  // at most two calendar dates, one in a leap year and one in a non-leap
  // year (e.g. 366 is Dec 31 only in leap years, 60 is Feb 29 in leap
  // years and Mar 1 otherwise; negative entries count back from Dec 31).
  // If no such date satisfies the selected months/month-days, no date in
  // any year can match (example proven impossible: BYYEARDAY=366 with
  // BYMONTH=2). An absent BYMONTH/BYMONTHDAY imposes no constraint here,
  // which stays conservative. Last-day clamping cannot rescue this
  // intersection: `applyLastDayClamp` returns dates unchanged whenever
  // BYYEARDAY is set, so no clamped date is ever added for these rules.
  const yearDayEntries = numericOptionList(options.byyearday);
  if (
    yearDayEntries.length > 0 &&
    (isSet(options.bymonth) || monthDayEntries.length > 0)
  ) {
    const selectedMonths = isSet(options.bymonth)
      ? new Set(numericOptionList(options.bymonth))
      : null;
    const possible = yearDayEntries.some((entry) => {
      for (const leap of [false, true]) {
        const daysInYear = leap ? 366 : 365;
        const doy = entry > 0 ? entry : daysInYear + entry + 1;
        if (doy < 1 || doy > daysInYear) continue;
        let month = 1;
        let day = doy;
        while (day > monthLength(leap, month)) {
          day -= monthLength(leap, month);
          month += 1;
        }
        if (selectedMonths && !selectedMonths.has(month)) continue;
        if (monthDayEntries.length > 0) {
          const dim = monthLength(leap, month);
          const monthDayOk = monthDayEntries.some((monthDay) =>
            monthDay > 0
              ? monthDay === day
              : day === dim + monthDay + 1,
          );
          if (!monthDayOk) continue;
        }
        return true;
      }
      return false;
    });
    if (!possible) return true;
  }
  // DAILY/HOURLY with a BYSETPOS that selects nothing from the constant
  // per-period time set can never yield a candidate (rrule yields no
  // callback at all for such periods, so no stop check would ever run).
  // Period-set size is an upper bound from the raw expansion lists
  // (HOURLY+BYHOUR uses the stripped per-hour set: minutes x seconds;
  // DAILY expands hours x minutes x seconds), so a position beyond the
  // bound is beyond the actual set size too.
  if (
    (options.freq === Frequency.DAILY ||
      options.freq === Frequency.HOURLY) &&
    isSet(options.bysetpos)
  ) {
    const expansionCount = (value: unknown): number => {
      if (!isSet(value)) return 1;
      const list = numericOptionList(value);
      return list.length > 0 ? list.length : Number.POSITIVE_INFINITY;
    };
    const periodSize =
      options.freq === Frequency.HOURLY
        ? expansionCount(options.byminute) *
          expansionCount(options.bysecond)
        : expansionCount(options.byhour) *
          expansionCount(options.byminute) *
          expansionCount(options.bysecond);
    const positions = numericOptionList(options.bysetpos);
    if (
      positions.length > 0 &&
      positions.every((pos) => Math.abs(pos) > periodSize)
    ) {
      return true;
    }
  }
  return false;
}

export interface SteppedFilterPlan {
  hours: Set<number> | null;
  months: Set<number> | null;
  monthDays: number[] | null;
  weekdays: Set<number> | null;
  yearDays: number[] | null;
  periodMs: number;
}

/**
 * For DAILY and HOURLY the stepped period is a single day/hour, so
 * BYMONTH/BYMONTHDAY/BYDAY/BYYEARDAY (and BYHOUR for HOURLY) are pure
 * filters on the stepped candidate, never expansions. rrule only calls
 * the `all` callback for candidates that pass those filters, so a rule
 * whose filters never pass never reaches any stop check. Stripping the
 * pure filters makes the iterator yield every stepped candidate; the
 * plan re-applies them here per candidate, letting the caller evaluate
 * the floating stop (and the Gregorian-cycle exhaustion bound below) on
 * every step.
 * BYSETPOS stays in the rule, applied per stepped period before the
 * manual filter drops whole periods. For DAILY the stripped date
 * filters do not alter the within-day time set, so this is equivalent
 * to the raw rule. For HOURLY+BYHOUR it is a deliberate deviation from
 * raw rrule, not an equivalence: stripping BYHOUR makes rrule apply
 * BYSETPOS within each stepped hour's BYMINUTE/BYSECOND set before the
 * manual BYHOUR filter — the per-hour selection RFC 5545 prescribes
 * for a HOURLY interval. Raw rrule instead yields a spurious first
 * candidate outside BYHOUR for e.g.
 * `FREQ=HOURLY;BYMINUTE=0,30;BYHOUR=9,17;BYSETPOS=-1` with DTSTART
 * 2026-01-01T08:00 (2026-01-01T19:00:00, then 09:30, 17:30, ...), where
 * the transformed path correctly yields 09:30, 17:30, ... (a pinning
 * test covers this). Positive-BYSETPOS selections, and negative
 * selections when DTSTART's hour is in BYHOUR, were verified identical
 * between the raw and transformed paths and must stay identical.
 * BYWEEKNO/BYEASTER keep the original rrule path (their masks are not
 * replicated here).
 */
export function steppedFilterPlan(
  parsed: ParsedRecurrence,
  allowPlain = false,
): SteppedFilterPlan | null {
  const options = parsed.options;
  const freq = options.freq;
  if (freq !== Frequency.DAILY && freq !== Frequency.HOURLY) return null;
  if (isSet(options.byweekno) || isSet(options.byeaster)) return null;
  const stripHour = freq === Frequency.HOURLY && isSet(options.byhour);
  const monthDays = [
    ...numericOptionList(options.bymonthday),
    ...numericOptionList(options.bynmonthday),
  ];
  const weekdays = [
    ...weekdayOptionList(options.byweekday),
    ...weekdayOptionList(options.bynweekday),
  ];
  const yearDays = numericOptionList(options.byyearday);
  const hasDayFilters =
    isSet(options.bymonth) ||
    monthDays.length > 0 ||
    isSet(options.byweekday) ||
    isSet(options.bynweekday) ||
    yearDays.length > 0;
  // Seeded seek/restart segments pass allowPlain so even an unfiltered
  // DAILY/HOURLY rule gets a plan: the direct scanner (with the seeded
  // stop model) is what makes fast-forwarding an old plain series cheap.
  // The unseeded path is unchanged and keeps the rrule path for plain rules.
  if (!allowPlain && !stripHour && !hasDayFilters) return null;
  // A weekday filter we cannot decode falls back to the original path
  // rather than filtering everything out.
  if (
    (isSet(options.byweekday) || isSet(options.bynweekday)) &&
    weekdays.length === 0
  ) {
    return null;
  }
  return {
    hours: stripHour ? new Set(numericOptionList(options.byhour)) : null,
    months: isSet(options.bymonth)
      ? new Set(numericOptionList(options.bymonth))
      : null,
    monthDays: monthDays.length > 0 ? monthDays : null,
    weekdays: weekdays.length > 0 ? new Set(weekdays) : null,
    yearDays: yearDays.length > 0 ? yearDays : null,
    periodMs: freq === Frequency.HOURLY ? 3_600_000 : 86_400_000,
  };
}

export function steppedCandidateMatches(
  date: Date,
  plan: SteppedFilterPlan,
): boolean {
  // Extracted lazily in filter order (months first: most sparse HOURLY
  // scans are rejected there) and computed with table arithmetic rather
  // than Date allocations, because the no-floating-stop scan can visit
  // up to a full 400-year cycle of periods (see below).
  let month = 0;
  if (plan.months) {
    month = date.getUTCMonth() + 1;
    if (!plan.months.has(month)) return false;
  }
  if (plan.monthDays) {
    if (month === 0) month = date.getUTCMonth() + 1;
    const year = date.getUTCFullYear();
    const daysInMonth = monthLength(isLeapYear(year), month);
    const dayOfMonth = date.getUTCDate();
    const matched = plan.monthDays.some((entry) =>
      entry > 0 ? entry === dayOfMonth : dayOfMonth === daysInMonth + entry + 1,
    );
    if (!matched) return false;
  }
  // rrule treats ordinal BYDAY as a plain weekday filter above MONTHLY.
  if (plan.weekdays) {
    const weekday = (date.getUTCDay() + 6) % 7;
    if (!plan.weekdays.has(weekday)) return false;
  }
  if (plan.yearDays) {
    if (month === 0) month = date.getUTCMonth() + 1;
    const year = date.getUTCFullYear();
    const dayOfYear = dayOfYearFor(year, month, date.getUTCDate());
    const daysInYear = isLeapYear(year) ? 366 : 365;
    const matched = plan.yearDays.some((entry) =>
      entry > 0 ? entry === dayOfYear : dayOfYear === daysInYear + entry + 1,
    );
    if (!matched) return false;
  }
  if (plan.hours && !plan.hours.has(date.getUTCHours())) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Stepped-period exhaustion bound (no-floating-stop generation only)
// ---------------------------------------------------------------------------

// The proleptic Gregorian calendar, weekdays included, repeats every 400
// years = 146,097 days. Stepped DAILY/HOURLY candidate datetimes therefore
// repeat their exact calendar datetime every
// L = cyclePeriods / gcd(INTERVAL, cyclePeriods) periods (cyclePeriods is
// 146,097 days or 3,506,328 hours), because L * INTERVAL is a multiple of
// the cycle. Allowing L+1 consecutive unmatched periods (generation
// stops only once that allowance is exceeded) proves no later period
// can match either; the extra period covers a first period whose
// candidates were partly dropped as before-DTSTART (its surviving
// repeat one cycle later is then still observed). Stopping
// on this bound is therefore series *exhaustion* (`exhausted: true`),
// never silent truncation masquerading as end-of-series: callers must not
// retry it with a larger matched limit expecting more matches. The old
// fixed 200k total-period cap violated this (HOURLY Feb-29-Sunday needs
// ~245k hourly periods before its second match) and its retry reused the
// same ceiling, so a reachable sparse series was reported as ended.
//
// Residual worst case, honestly: the rrule fallback in recurrenceGenerate
// (used when the direct scanner is ineligible — unsorted/duplicated DAILY
// expansion lists or INTERVAL beyond one cycle) walks the same L-period bound
// through rrule, measured at
// ~13s for a full 400-year HOURLY cycle per match gap on the reference
// machine, with memory bounded by chunked runs (see collectBaseDates).
// Stop-aware generation in recurrenceGenerate normally stops fallback scans at the
// COUNT/`after` prefix `collectOccurrences` needs, so that full-cycle
// time is only paid when no such prefix exists within the matched cap
// (or stop-aware modelling had to disable itself for an exotic
// generation order). The direct arithmetic scanner exists precisely to
// keep the common (well-formed) lists far below 1s. A floating stop
// (upTo/UNTIL) always bounds generation first and never reaches either
// bound; a very wide floating window is bounded by the window itself.
export const GREGORIAN_CYCLE_DAYS = 146_097;

export function steppedCyclePeriods(
  parsed: ParsedRecurrence,
  plan: SteppedFilterPlan,
): number {
  const interval = Math.max(1, parsed.options.interval ?? 1);
  const cycle =
    plan.periodMs === 3_600_000
      ? GREGORIAN_CYCLE_DAYS * 24
      : GREGORIAN_CYCLE_DAYS;
  return cycle / gcd(interval, cycle);
}

/**
 * Selected within-period candidate offsets (ms from the period floor)
 * for a DAILY/HOURLY rule, in generation order. Returns null for shapes
 * whose rrule order this cannot reproduce (unsorted or duplicated DAILY
 * expansion lists, undecodable expansions); returns [] when BYSETPOS
 * selects nothing. Duplicate effective BYSETPOS selections are kept
 * (one entry per BYSETPOS position, duplicates adjacently after the
 * sort): rrule emits the candidate once per selecting position, and
 * the collect loop's consecutive-duplicate collapse consumes the
 * repeat's index/COUNT without emitting it. Shared by the direct
 * scanner and the arithmetic seek counter so both agree on the
 * per-period candidate set by construction.
 */
export function steppedSelectedOffsets(parsed: ParsedRecurrence): number[] | null {
  const options = parsed.options;
  const isHourly = options.freq === Frequency.HOURLY;
  const dtstart = floatingFromWall(parsed.dtstart);
  const expansionList = (
    value: unknown,
    fallback: number,
    sortUnsorted: boolean,
  ): number[] | null => {
    if (!isSet(value)) return [fallback];
    const list = numericOptionList(value);
    if (list.length === 0) return null;
    // HOURLY BYMINUTE/BYSECOND: rrule builds sorted masks (preserving
    // duplicate entries adjacently), so sorting reproduces its order.
    if (sortUnsorted) return [...list].sort((a, b) => a - b);
    return strictlyIncreasing(list) ? list : null;
  };
  const minutes = expansionList(
    options.byminute,
    dtstart.getUTCMinutes(),
    isHourly,
  );
  const seconds = expansionList(
    options.bysecond,
    dtstart.getUTCSeconds(),
    isHourly,
  );
  const hours = isHourly
    ? null
    : expansionList(options.byhour, dtstart.getUTCHours(), false);
  if (!minutes || !seconds || (!isHourly && !hours)) return null;

  // Candidate offsets within one period, non-decreasing (strictly
  // increasing except for preserved HOURLY duplicate entries), so the
  // nested loops are chronological.
  const offsets: number[] = [];
  if (isHourly) {
    for (const minute of minutes)
      for (const second of seconds)
        offsets.push((minute * 60 + second) * 1000);
    // Duplicate BYMINUTE values combined with multiple BYSECOND values
    // cross-product in non-adjacent order otherwise; rrule emits a sorted
    // mask (duplicates preserved adjacently), which also keeps duplicate
    // instants consecutive for the collector's window/count collapse.
    offsets.sort((a, b) => a - b);
  } else {
    for (const hour of hours!)
      for (const minute of minutes)
        for (const second of seconds)
          offsets.push(((hour * 60 + minute) * 60 + second) * 1000);
  }

  if (!isSet(options.bysetpos)) return offsets;
  const positions = numericOptionList(options.bysetpos);
  if (positions.length === 0) return null;
  const indices: number[] = [];
  for (const pos of positions) {
    const idx = pos > 0 ? pos - 1 : offsets.length + pos;
    if (idx < 0 || idx >= offsets.length) continue;
    // Duplicate effective selections (e.g. BYSETPOS=1,1 or 1,-2 over a
    // two-candidate set) duplicate the candidate in rrule: emit one
    // entry per position here, exactly as generated. The collect
    // loop's consecutive-duplicate collapse then emits the first and
    // consumes index/COUNT for each repeat, byte-identical to the
    // rrule fallback this replaces (which quadratically recollected
    // for `after` queries because this function used to bail to null).
    indices.push(idx);
  }
  indices.sort((a, b) => a - b);
  return indices.map((idx) => offsets[idx]!);
}
