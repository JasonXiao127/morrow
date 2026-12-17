/**
 * Segment restarts (chunked continuation) and arithmetic seek.
 */
// rrule's published main is CommonJS. Node's ESM loader does not synthesize
// its named exports, so use the default (module.exports) object at runtime.
import rrule from "rrule";
import type { Options } from "rrule";
import {
  floatingFromWall,
  floatingStopMsForUpTo,
  isLeapYear,
  isSet,
  monthLength,
  numericOptionList,
  UPTO_FLOATING_SLACK_MS,
  strictlyIncreasing,
  wallFromFloating,
  weekdayOptionList,
} from "./recurrenceCalendar.js";
import { unwrapWeekdayValue } from "./recurrenceParse.js";
import {
  steppedCandidateMatches,
  steppedFilterPlan,
  steppedSelectedOffsets,
} from "./recurrencePlan.js";
import { resolveOccurrence } from "./recurrenceResolve.js";
import { toInstant, wallDateTimeInZone } from "./time.js";
import type { ParsedRecurrence } from "./recurrenceTypes.js";
const { Frequency } = rrule;

/**
 * Expansion defaults frozen from the ORIGINAL dtstart, for use in a
 * restarted rule whose dtstart is a segment point (a period floor).
 * Without these, rrule would re-derive
 * BYHOUR/BYMINUTE/BYSECOND (and WEEKLY BYDAY / MONTHLY BYMONTHDAY /
 * simple YEARLY BYMONTH+BYMONTHDAY) defaults from the restart point
 * and silently change the series. Returns null when a restart cannot
 * be made exact (last-day clamp MONTHLY/YEARLY, whose fill logic is
 * anchored on the original dtstart/months; YEARLY BYWEEKNO/BYYEARDAY/
 * BYEASTER expansions) — those shapes use the
 * recollect-with-growing-cap fallback in `collectOccurrences`.
 * YEARLY with an explicit BYDAY but no BYMONTH/BYMONTHDAY restarts
 * exactly: the given weekday list is preserved verbatim in the
 * restarted options, BYMONTH/BYMONTHDAY stay absent (so no
 * dtstart-derived month/day default is frozen in — the defaults
 * below are gated on BYDAY being absent), and a restart at a year
 * floor regenerates the full year's weekday expansion (rrule
 * applies BYSETPOS to the full period set before dropping
 * pre-DTSTART candidates, so the seed's drop of the consumed prefix
 * reproduces the original selection byte-identically).
 */
export function restartExpansionOptions(
  parsed: ParsedRecurrence,
): Partial<Options> | null {
  const options = parsed.options;
  const freq = options.freq;
  if (
    parsed.clampPolicy === "last-day" &&
    (freq === Frequency.MONTHLY || freq === Frequency.YEARLY)
  ) {
    return null;
  }
  if (freq === Frequency.YEARLY) {
    if (
      isSet(options.byweekno) ||
      isSet(options.byyearday) ||
      isSet(options.byeaster)
    ) {
      return null;
    }
  }
  if (
    freq === Frequency.WEEKLY &&
    (isSet(options.bymonthday) ||
      isSet(options.bynmonthday) ||
      isSet(options.byyearday) ||
      isSet(options.byweekno) ||
      isSet(options.byeaster))
  ) {
    return null;
  }
  const dtstart = floatingFromWall(parsed.dtstart);
  const out: Partial<Options> = {};
  if (!isSet(options.byminute)) out.byminute = [dtstart.getUTCMinutes()];
  if (!isSet(options.bysecond)) out.bysecond = [dtstart.getUTCSeconds()];
  if (freq !== Frequency.HOURLY && !isSet(options.byhour)) {
    out.byhour = [dtstart.getUTCHours()];
  }
  if (
    freq === Frequency.WEEKLY &&
    !isSet(options.byweekday) &&
    !isSet(options.bynweekday)
  ) {
    out.byweekday = [(dtstart.getUTCDay() + 6) % 7] as Partial<
      Options
    >["byweekday"];
  }
  if (
    freq === Frequency.MONTHLY &&
    !isSet(options.bymonthday) &&
    !isSet(options.bynmonthday) &&
    !isSet(options.byweekday) &&
    !isSet(options.bynweekday) &&
    !isSet(options.byyearday) &&
    !isSet(options.byweekno) &&
    !isSet(options.byeaster)
  ) {
    out.bymonthday = [dtstart.getUTCDate()];
  }
  if (freq === Frequency.YEARLY) {
    if (
      !isSet(options.bymonth) &&
      !isSet(options.byweekday) &&
      !isSet(options.bynweekday) &&
      !isSet(options.bymonthday) &&
      !isSet(options.bynmonthday)
    ) {
      out.bymonth = [dtstart.getUTCMonth() + 1];
    }
    if (
      !isSet(options.bymonthday) &&
      !isSet(options.bynmonthday) &&
      !isSet(options.byweekday) &&
      !isSet(options.bynweekday)
    ) {
      out.bymonthday = [dtstart.getUTCDate()];
    }
  }
  return out;
}

export function makeRestartParsed(
  parsed: ParsedRecurrence,
  startMs: number,
  frozen: Partial<Options>,
): ParsedRecurrence {
  return {
    ...parsed,
    dtstart: wallFromFloating(new Date(startMs)),
    options: { ...parsed.options, ...frozen },
  };
}

/**
 * Floating ms of the start of the period containing `ms` on the
 * rule's own grid (hour / day / WKST week / month / year). Restart
 * segments begin at a period floor, never mid-period: rrule applies
 * BYSETPOS to the first period's candidate set as filtered by
 * dtstart, so a mid-period restart would select a different set
 * (e.g. BYSETPOS=2 of a partial week). At a floor the full period
 * set is generated and the segment seed drops the already-consumed
 * prefix of that period instead.
 */
export function periodFloorFloatingMs(parsed: ParsedRecurrence, ms: number): number {
  const freq = parsed.options.freq;
  if (freq === Frequency.HOURLY) return Math.floor(ms / 3_600_000) * 3_600_000;
  if (freq === Frequency.DAILY) return Math.floor(ms / 86_400_000) * 86_400_000;
  if (freq === Frequency.WEEKLY) {
    return weekStartFloatingMs(ms, effectiveWkst(parsed));
  }
  const date = new Date(ms);
  if (freq === Frequency.MONTHLY) {
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  }
  return Date.UTC(date.getUTCFullYear(), 0, 1);
}

/** Floating ms of the WKST-week start (midnight) containing `ms`. */
function weekStartFloatingMs(ms: number, wkst: number): number {
  const dayNumber = Math.floor(ms / 86_400_000);
  // 1970-01-01 was a Thursday: Mon=0 weekday of dayNumber is (n+3) mod 7.
  const weekday = (((dayNumber + 3) % 7) + 7) % 7;
  const offset = (((weekday - wkst) % 7) + 7) % 7;
  return (dayNumber - offset) * 86_400_000;
}

function effectiveWkst(parsed: ParsedRecurrence): number {
  const raw = unwrapWeekdayValue(parsed.options.wkst);
  // rrule's default WKST is MO (0); parseInput already range-validated
  // any explicit value.
  return typeof raw === "number" && raw >= 0 && raw <= 6 ? raw : 0;
}

interface SkippedSpanCount {
  count: number;
  lastMs: number | null;
  dtstartGenerated: boolean;
}

/**
 * Count generated candidates in stepped periods [0, k) of a
 * DAILY/HOURLY rule, using the same selected offsets and filter plan
 * as generation. Returns null for shapes excluded from arithmetic
 * seek: BYWEEKNO/BYEASTER/BYYEARDAY (date masks not reproduced here),
 * or offsets the direct scanner cannot reproduce. BYSETPOS of either
 * sign is counted exactly: negative positions resolve against the
 * full (constant-size) per-period offset set in
 * `steppedSelectedOffsets` — the same full-set-then-drop-before-
 * DTSTART semantics the direct scanner and rrule both use — and
 * duplicate effective selections count once per position, matching
 * the collect loop's duplicate consumption. Periods in months
 * excluded by BYMONTH contribute zero and are skipped arithmetically
 * (mirroring the direct scanner), so a sparse BYMONTH rule's skipped
 * span is proportional to allowed months, not to all hours/days.
 */
function countSteppedBefore(
  parsed: ParsedRecurrence,
  k: number,
): SkippedSpanCount | null {
  const options = parsed.options;
  if (
    isSet(options.byweekno) ||
    isSet(options.byeaster) ||
    isSet(options.byyearday)
  ) {
    return null;
  }
  const offsets = steppedSelectedOffsets(parsed);
  if (offsets === null) return null;

  const dtstart = floatingFromWall(parsed.dtstart);
  const dtstartMs = dtstart.getTime();
  const isHourly = options.freq === Frequency.HOURLY;
  const interval = Math.max(1, options.interval ?? 1);
  const periodMs = isHourly ? 3_600_000 : 86_400_000;
  const stepMs = interval * periodMs;
  const dtMinute = dtstart.getUTCMinutes();
  const dtSecond = dtstart.getUTCSeconds();
  const dtHour = dtstart.getUTCHours();
  const floorOffsetMs = isHourly
    ? (dtMinute * 60 + dtSecond) * 1000
    : ((dtHour * 60 + dtMinute) * 60 + dtSecond) * 1000;
  const floor0Ms = dtstartMs - floorOffsetMs;

  const plan = steppedFilterPlan(parsed);
  if (plan === null) {
    // No date filters: every period yields the same selected offsets.
    if (offsets.length === 0) {
      return { count: 0, lastMs: null, dtstartGenerated: false };
    }
    let firstKept = 0;
    let firstLastMs: number | null = null;
    for (const offset of offsets) {
      const candidateMs = floor0Ms + offset;
      if (candidateMs < dtstartMs) continue;
      firstKept += 1;
      firstLastMs = candidateMs;
    }
    const count = firstKept + (k - 1) * offsets.length;
    const lastMs =
      k >= 2
        ? floor0Ms + (k - 1) * stepMs + offsets[offsets.length - 1]!
        : firstLastMs;
    return {
      count,
      lastMs,
      dtstartGenerated: offsets.includes(floorOffsetMs),
    };
  }

  let count = 0;
  let lastMs: number | null = null;
  let dtstartGenerated = false;
  let cursorMs = dtstartMs;
  let i = 0;
  // With BYMONTH as the only filter, every period in an allowed month
  // matches, so a whole month's run of periods counts arithmetically
  // (the first period is still handled per-offset below, for its
  // before-DTSTART drops). Without this, the Feb-hours of a
  // BYMONTH=2 HOURLY seek to year 9999 are still millions of loop
  // iterations even though the excluded months are skipped.
  const onlyMonthsPlan =
    plan.months !== null &&
    !plan.monthDays &&
    !plan.weekdays &&
    !plan.yearDays &&
    !plan.hours;
  while (i < k) {
    const cursor = new Date(cursorMs);
    if (plan.months && !plan.months.has(cursor.getUTCMonth() + 1)) {
      // Every period before the next allowed month starts is in a
      // disallowed month and contributes zero candidates (mirrors
      // the direct scanner's month skip): jump arithmetically to
      // the first stepped period in that month instead of iterating
      // each excluded hour/day. BYMONTHDAY/BYDAY/BYYEARDAY/BYHOUR
      // filters within allowed months are still evaluated per
      // period below, exactly as before.
      const nowTotalMonths =
        cursor.getUTCFullYear() * 12 + cursor.getUTCMonth();
      let targetMs = Number.POSITIVE_INFINITY;
      for (let ahead = 1; ahead <= 12; ahead += 1) {
        const total = nowTotalMonths + ahead;
        const month = (total % 12) + 1;
        if (plan.months.has(month)) {
          targetMs = Date.UTC(Math.floor(total / 12), month - 1, 1);
          break;
        }
      }
      const skipPeriods = Math.ceil((targetMs - cursorMs) / stepMs);
      if (Number.isFinite(skipPeriods) && skipPeriods > 0) {
        const advance = Math.min(skipPeriods, k - i);
        cursorMs += advance * stepMs;
        i += advance;
        continue;
      }
    }
    if (onlyMonthsPlan && i > 0) {
      const monthEndMs = Date.UTC(
        cursor.getUTCFullYear(),
        cursor.getUTCMonth() + 1,
        1,
      );
      const runPeriods = Math.min(
        Math.ceil((monthEndMs - cursorMs) / stepMs),
        k - i,
      );
      if (runPeriods > 0) {
        if (offsets.length > 0) {
          count += runPeriods * offsets.length;
          lastMs =
            cursorMs +
            (runPeriods - 1) * stepMs -
            floorOffsetMs +
            offsets[offsets.length - 1]!;
        }
        cursorMs += runPeriods * stepMs;
        i += runPeriods;
        continue;
      }
    }
    if (steppedCandidateMatches(cursor, plan)) {
      const floorMs = cursorMs - floorOffsetMs;
      for (const offset of offsets) {
        const candidateMs = floorMs + offset;
        if (candidateMs < dtstartMs) continue;
        count += 1;
        lastMs = candidateMs;
        if (candidateMs === dtstartMs) dtstartGenerated = true;
      }
    }
    cursorMs += stepMs;
    i += 1;
  }
  return { count, lastMs, dtstartGenerated };
}

/**
 * Count generated candidates in weekly periods [0, k). The week start
 * is computed from the effective WKST (rrule default MO), so
 * WKST-sensitive interval alignment is handled rather than excluded.
 * Excluded (chunked restart handles them): any BYSETPOS (per-week
 * selection count varies with filters), BYWEEKNO/BYEASTER/BYYEARDAY,
 * ordinal BYDAY (bynweekday), duplicated weekdays, and unsorted or
 * duplicated BYHOUR/BYMINUTE/BYSECOND lists (rrule order/multiplicity
 * there is not reproduced). Plain BYDAY weekdays, BYMONTH and
 * BYMONTHDAY filters, and strictly-increasing time expansions are
 * counted exactly per week.
 */
function countWeeklyBefore(
  parsed: ParsedRecurrence,
  k: number,
  week0Ms: number,
): SkippedSpanCount | null {
  const options = parsed.options;
  if (
    isSet(options.bysetpos) ||
    isSet(options.byweekno) ||
    isSet(options.byeaster) ||
    isSet(options.byyearday) ||
    isSet(options.bynweekday) ||
    isSet(options.bymonthday) ||
    isSet(options.bynmonthday)
  ) {
    return null;
  }
  const dtstart = floatingFromWall(parsed.dtstart);
  const dtstartMs = dtstart.getTime();

  let weekdays: number[];
  if (isSet(options.byweekday)) {
    weekdays = weekdayOptionList(options.byweekday);
    if (weekdays.length === 0) return null;
    if (new Set(weekdays).size !== weekdays.length) return null;
  } else {
    weekdays = [(dtstart.getUTCDay() + 6) % 7];
  }
  const strictList = (value: unknown, fallback: number): number[] | null => {
    if (!isSet(value)) return [fallback];
    const list = numericOptionList(value);
    if (list.length === 0 || !strictlyIncreasing(list)) return null;
    return list;
  };
  const hours = strictList(options.byhour, dtstart.getUTCHours());
  const minutes = strictList(options.byminute, dtstart.getUTCMinutes());
  const seconds = strictList(options.bysecond, dtstart.getUTCSeconds());
  if (!hours || !minutes || !seconds) return null;
  const timeOffsets: number[] = [];
  for (const hour of hours)
    for (const minute of minutes)
      for (const second of seconds)
        timeOffsets.push(((hour * 60 + minute) * 60 + second) * 1000);

  const months = isSet(options.bymonth)
    ? new Set(numericOptionList(options.bymonth))
    : null;
  if (months !== null && months.size === 0) return null;
  const monthDays = [
    ...numericOptionList(options.bymonthday),
    ...numericOptionList(options.bynmonthday),
  ];

  const wkst = effectiveWkst(parsed);
  const stepMs = Math.max(1, options.interval ?? 1) * 604_800_000;
  let count = 0;
  let lastMs: number | null = null;
  let dtstartGenerated = false;
  for (let i = 0; i < k; i += 1) {
    const weekStartMs = week0Ms + i * stepMs;
    for (const weekday of weekdays) {
      const dayOffset = (((weekday - wkst) % 7) + 7) % 7;
      const dayMs = weekStartMs + dayOffset * 86_400_000;
      const dayDate = new Date(dayMs);
      if (months && !months.has(dayDate.getUTCMonth() + 1)) continue;
      if (monthDays.length > 0) {
        const year = dayDate.getUTCFullYear();
        const month = dayDate.getUTCMonth() + 1;
        const dayOfMonth = dayDate.getUTCDate();
        const daysInMonth = monthLength(isLeapYear(year), month);
        const matched = monthDays.some((entry) =>
          entry > 0
            ? entry === dayOfMonth
            : dayOfMonth === daysInMonth + entry + 1,
        );
        if (!matched) continue;
      }
      for (const offset of timeOffsets) {
        const candidateMs = dayMs + offset;
        if (candidateMs < dtstartMs) continue;
        count += 1;
        if (lastMs === null || candidateMs > lastMs) lastMs = candidateMs;
        if (candidateMs === dtstartMs) dtstartGenerated = true;
      }
    }
  }
  return { count, lastMs, dtstartGenerated };
}

export interface ArithmeticSeek {
  seekStartMs: number;
  skippedValidCount: number;
  lastSkippedInstantMs: number;
}

/**
 * Arithmetic fast-forward for an `after` query far ahead of DTSTART.
 * The seek target is the wall time of `after` minus the existing
 * 2-day floating/instant slack (which covers every UTC offset and
 * DST/dateline shift between a floating time and its instant — see
 * UPTO_FLOATING_SLACK_MS) minus two further base periods (so BY
 * expansions earlier in the anchor's own period — a Monday of the
 * anchor week, an earlier BYHOUR of the anchor day — are generated,
 * not skipped). The starting period index is that target floored to
 * the rule's period grid; every candidate before the seek start then
 * has floating time at least the slack+2 periods behind the anchor
 * wall time and resolves at or before `after`. Valid candidates in
 * the skipped span are counted exactly (including the DTSTART-insert
 * member and duplicate-instant consumption, which are ordinary
 * generated candidates for this accounting), and the last skipped
 * candidate's instant seeds consecutive-duplicate suppression.
 *
 * Eligibility is deliberately narrow; ineligible shapes fall back to
 * chunked enumeration from DTSTART in `collectOccurrences`:
 *  - FREQ must be DAILY, HOURLY or WEEKLY (MONTHLY/YEARLY counting
 *    would need per-period candidate-set simulation incl. clamp
 *    fills; their candidate counts are far smaller and the chunked
 *    restart path bounds them).
 *  - UTC UNTIL is admitted only in the two provable cases (see the
 *    seek-start check below): UNTIL at/after `after` (every skipped
 *    candidate resolves at or before `after`, hence at or before
 *    UNTIL, and counts exactly), or UNTIL's floating stop before the
 *    seek start (no segment candidate can satisfy UNTIL, so the
 *    seeded segment is provably empty). The boundary case in between
 *    — UNTIL inside the slack window around the skipped span — stays
 *    excluded, because there a skipped candidate's UNTIL inclusion
 *    depends on its resolved instant (non-monotonic across a
 *    dateline jump), which cheap counting cannot decide. Local UNTIL
 *    is counted exactly (floating comparison) and only when it is
 *    not inside the skipped span.
 *  - Per-freq exclusions in countSteppedBefore/countWeeklyBefore
 *    (BYWEEKNO, BYYEARDAY, BYEASTER, weekly BYSETPOS/ordinal BYDAY,
 *    undecodable expansions).
 */
export function computeArithmeticSeek(
  parsed: ParsedRecurrence,
  afterMs: number,
): ArithmeticSeek | null {
  const options = parsed.options;
  const freq = options.freq;
  if (
    freq !== Frequency.DAILY &&
    freq !== Frequency.HOURLY &&
    freq !== Frequency.WEEKLY
  ) {
    return null;
  }
  const dtstart = floatingFromWall(parsed.dtstart);
  const dtstartMs = dtstart.getTime();
  const wallAfterMs = floatingFromWall(
    wallDateTimeInZone(afterMs, parsed.timezone),
  ).getTime();
  const periodBaseMs =
    freq === Frequency.HOURLY
      ? 3_600_000
      : freq === Frequency.DAILY
        ? 86_400_000
        : 604_800_000;
  const stepMs = Math.max(1, options.interval ?? 1) * periodBaseMs;
  const targetMs = wallAfterMs - UPTO_FLOATING_SLACK_MS - 2 * periodBaseMs;
  if (targetMs <= dtstartMs) return null;

  let floor0Ms: number;
  if (freq === Frequency.HOURLY) {
    floor0Ms =
      dtstartMs -
      (dtstart.getUTCMinutes() * 60 + dtstart.getUTCSeconds()) * 1000;
  } else if (freq === Frequency.DAILY) {
    floor0Ms =
      dtstartMs -
      ((dtstart.getUTCHours() * 60 + dtstart.getUTCMinutes()) * 60 +
        dtstart.getUTCSeconds()) *
        1000;
  } else {
    floor0Ms = weekStartFloatingMs(dtstartMs, effectiveWkst(parsed));
  }
  const k = Math.floor((targetMs - floor0Ms) / stepMs);
  if (k <= 0) return null;
  const seekStartMs = floor0Ms + k * stepMs;
  if (
    parsed.until?.kind === "local" &&
    floatingFromWall(parsed.until.value).getTime() < seekStartMs
  ) {
    return null;
  }
  if (parsed.until?.kind === "utc") {
    const untilMs = toInstant(parsed.until.value).epochMilliseconds;
    // Admitted only where the skipped span's UNTIL accounting is
    // provable without resolving candidates (see the eligibility
    // note above): UNTIL at/after `after` means every skipped
    // candidate (resolved at or before `after`) counts; a floating
    // stop before the seek start means the seeded segment can
    // contain no UNTIL-satisfying candidate, so the skipped count
    // cannot affect the (empty) result. Note the seeded segment
    // itself resolves candidates near the UNTIL boundary normally
    // through `collectOccurrences`.
    if (
      untilMs < afterMs &&
      floatingStopMsForUpTo(parsed, untilMs) >= seekStartMs
    ) {
      return null;
    }
  }

  const skipped =
    freq === Frequency.WEEKLY
      ? countWeeklyBefore(parsed, k, floor0Ms)
      : countSteppedBefore(parsed, k);
  if (skipped === null) return null;

  const skippedValidCount = skipped.count + (skipped.dtstartGenerated ? 0 : 1);
  const lastSkippedMs = skipped.count > 0 ? skipped.lastMs! : dtstartMs;
  const lastSkippedInstantMs = toInstant(
    resolveOccurrence(new Date(lastSkippedMs), 0, parsed).instantIso,
  ).epochMilliseconds;
  return { seekStartMs, skippedValidCount, lastSkippedInstantMs };
}
