/**
 * Occurrence collection across segments and retries, plus the base-limit
 * estimate for `after` queries.
 */
// rrule's published main is CommonJS. Node's ESM loader does not synthesize
// its named exports, so use the default (module.exports) object at runtime.
import rrule from "rrule";
import {
  floatingFromWall,
  floatingStopMsForUpTo,
  isSet,
} from "./recurrenceCalendar.js";
import {
  applyLastDayClamp,
  type ClampStreamItem,
  type LastDayClampOptions,
} from "./recurrenceClamp.js";
import {
  collectBaseDates,
  isProvablyAtOrBeforeAfter,
  stopModelGenerationOrderSafe,
  type SegmentSeed,
} from "./recurrenceGenerate.js";
import { isAfterUntil, resolveOccurrence } from "./recurrenceResolve.js";
import {
  computeArithmeticSeek,
  makeRestartParsed,
  periodFloorFloatingMs,
  restartExpansionOptions,
} from "./recurrenceSeek.js";
import {
  addWallDays,
  resolveWallTime,
  toInstant,
  wallDateTimeInZone,
} from "./time.js";
import type { Occurrence, ParsedRecurrence } from "./recurrenceTypes.js";
const { Frequency } = rrule;

export const MAX_SCAN = 50_000;
export const DEFAULT_SCAN = 20_000;

const MAX_HORIZON_YEAR = 9999;

function maxHorizonKey(monthly: boolean): number {
  return monthly
    ? MAX_HORIZON_YEAR * 12 + 11
    : MAX_HORIZON_YEAR;
}

/** Period key (year for YEARLY, year*12+monthIndex for MONTHLY) of a
 * floating wall-clock carrier date. */
function floatingPeriodKey(date: Date, monthly: boolean): number {
  const year = date.getUTCFullYear();
  return monthly ? year * 12 + date.getUTCMonth() : year;
}

/** Period key of an instant in the task timezone, derived from its wall
 * datetime (after is an instant, unlike floatingStopMs). */
function instantWallPeriodKey(
  ms: number,
  timezone: string,
  monthly: boolean,
): number {
  const wall = wallDateTimeInZone(ms, timezone);
  const match = /^([+-]?\d+)-(\d{2})-/.exec(wall);
  if (!match) return maxHorizonKey(monthly);
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  if (!Number.isFinite(year) || !Number.isFinite(monthIndex)) {
    return maxHorizonKey(monthly);
  }
  return monthly ? year * 12 + monthIndex : year;
}

/**
 * Floating wall-clock horizon for `applyLastDayClamp` synthetic fills.
 * Derived from the same bounds generation respects: requested output limit
 * (`stopAt`), COUNT, and the tighter of UNTIL/`upTo` floating stops. Rules
 * where rrule yields no valid future candidates still need a future period to
 * fill; existing generated dates can only extend the window, not provide one.
 */
function clampFillHorizonMs(
  parsed: ParsedRecurrence,
  stopAt: number | null,
  afterMs: number | null,
  floatingStopMs: number | null,
): number | null {
  if (parsed.clampPolicy !== "last-day") return null;
  const freq = parsed.options.freq;
  const monthly = freq === Frequency.MONTHLY;
  const yearly = freq === Frequency.YEARLY;
  if (!monthly && !yearly) return null;

  const interval = Math.max(1, Math.floor(parsed.options.interval ?? 1));
  const dtstart = floatingFromWall(parsed.dtstart);
  const year = dtstart.getUTCFullYear();
  const baseKey = monthly ? year * 12 + dtstart.getUTCMonth() : year;
  const maxKey = maxHorizonKey(monthly);
  const stopCount =
    stopAt !== null && stopAt > 0 ? Math.floor(stopAt) : null;
  // Each clamp period can synthesize multiple occurrences when BYHOUR/
  // BYMINUTE/BYSECOND expand the time (and YEARLY BYMONTH expands months).
  // Divide the requested output count by that expansion so a limit-500 query
  // does not materialize hundreds of thousands of Dates across periods it
  // will never consume.
  const listCount = (raw: unknown): number => {
    if (raw === undefined || raw === null) return 1;
    const values = Array.isArray(raw) ? raw : [raw];
    const unique = new Set(
      values.map((entry) => Number(entry)).filter((value) => Number.isInteger(value)),
    );
    return Math.max(1, unique.size);
  };
  const expansion = Math.max(
    1,
    listCount(parsed.options.byhour) *
      listCount(parsed.options.byminute) *
      listCount(parsed.options.bysecond) *
      (yearly && isSet(parsed.options.bymonth)
        ? listCount(parsed.options.bymonth)
        : 1),
  );
  const periodsFor = (occurrences: number): number =>
    Math.max(1, Math.ceil(occurrences / expansion));
  // A monthly rule with BYMONTH only lands in the filtered month(s); its
  // occurrences can be up to lcm(12, interval) months apart (e.g. monthly
  // BYMONTH=2 is yearly, while interval=5 can be five-yearly). Use that
  // spacing for the fill horizon so synthetic clamp dates are not cut off
  // after the first period.
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const stepSpan =
    monthly && isSet(parsed.options.bymonth)
      ? (12 * interval) / gcd(12, interval)
      : interval;

  // Enough periods from DTSTART for the output limit (with slack for a
  // window/after skip), and enough after the `after` wall period for `limit`
  // more occurrences. COUNT caps the whole series, so taking the minimum with
  // its bound avoids synthesizing past the counted end; a floating stop
  // (UNTIL/upTo) caps how late any qualifying occurrence can be.
  let outputKey: number | null =
    stopCount !== null
      ? baseKey + stepSpan * periodsFor(stopCount)
      : null;
  if (afterMs !== null) {
    const afterKey = instantWallPeriodKey(afterMs, parsed.timezone, monthly);
    const afterHorizon =
      afterKey + stepSpan * (periodsFor(stopCount ?? 1) + 1);
    outputKey =
      outputKey === null ? afterHorizon : Math.max(outputKey, afterHorizon);
  }

  let finalKey = outputKey;
  if (floatingStopMs !== null) {
    const stopKey = floatingPeriodKey(new Date(floatingStopMs), monthly);
    finalKey = finalKey === null ? stopKey : Math.min(finalKey, stopKey);
  }
  if (parsed.count !== null) {
    const countKey = baseKey + stepSpan * periodsFor(parsed.count);
    finalKey = finalKey === null ? countKey : Math.min(finalKey, countKey);
  }
  if (finalKey === null) return null;
  const boundedKey = Number.isFinite(finalKey)
    ? Math.min(Math.floor(finalKey), maxKey)
    : maxKey;

  if (monthly) {
    const horizonYear = Math.floor(boundedKey / 12);
    const monthIndex = ((boundedKey % 12) + 12) % 12;
    // Day 0 of the next month is the last day of the target month.
    return Date.UTC(horizonYear, monthIndex + 1, 0, 23, 59, 59);
  }
  return Date.UTC(boundedKey, 11, 31, 23, 59, 59);
}

function padDatePart(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

/**
 * Resolve a local calendar date whose UTC offset is constant for the whole
 * day (no DST/dateline transition), returning the offset in milliseconds, or
 * null on transition/skip days. Cached per query so a huge synthetic time
 * expansion can filter/count its candidates without resolving each one
 * through Temporal.
 */
function createFixedOffsetDayResolver(
  timezone: string,
): (year: number, month: number, day: number) => number | null {
  const cache = new Map<string, number | null>();
  return (year, month, day) => {
    const date = `${padDatePart(year, 4)}-${padDatePart(month, 2)}-${padDatePart(day, 2)}`;
    if (cache.has(date)) return cache.get(date) ?? null;
    let offsetMs: number | null = null;
    try {
      const startWall = `${date}T00:00:00`;
      const start = resolveWallTime(startWall, timezone);
      if (start.wall === startWall) {
        const nextDate = addWallDays(date, 1);
        const endWall = `${nextDate}T00:00:00`;
        const end = resolveWallTime(endWall, timezone);
        if (end.wall === endWall) {
          const startOffset = Number(start.zoned.offsetNanoseconds);
          const endOffset = Number(end.zoned.offsetNanoseconds);
          const transition = start.zoned.getTimeZoneTransition("next");
          const transitionMs = transition
            ? Number(transition.epochMilliseconds)
            : null;
          const endMs = Number(end.instant.epochMilliseconds);
          if (
            startOffset === endOffset &&
            (transitionMs === null || transitionMs >= endMs)
          ) {
            offsetMs = startOffset / 1_000_000;
          }
        }
      }
    } catch {
      offsetMs = null;
    }
    cache.set(date, offsetMs);
    return offsetMs;
  };
}

/**
 * Unsorted time-expansion shapes (e.g. DAILY;BYHOUR=17,9) can emit a
 * candidate past UNTIL before an earlier same-period candidate that still
 * satisfies it. Widen only the generation stop by one period so the
 * collector sees the whole containing period before terminating.
 */
function unsortedGenerationSlackMs(parsed: ParsedRecurrence): number {
  switch (parsed.options.freq) {
    case Frequency.YEARLY:
      return 366 * 86_400_000;
    case Frequency.MONTHLY:
      return 31 * 86_400_000;
    case Frequency.WEEKLY:
      return 7 * 86_400_000;
    case Frequency.DAILY:
      return 86_400_000;
    case Frequency.HOURLY:
      return 3_600_000;
    case Frequency.MINUTELY:
      return 60_000;
    case Frequency.SECONDLY:
      return 1_000;
    default:
      return 0;
  }
}

export function collectOccurrences(
  parsed: ParsedRecurrence,
  maxScan: number,
  baseLimit: number,
  stopAt: number | null,
  afterMs: number | null = null,
  upToMs: number | null = null,
): {
  occurrences: Occurrence[];
  hitBaseLimit: boolean;
  exhausted: boolean;
  countSatisfied: boolean;
} {
  const generationOrderSafe = stopModelGenerationOrderSafe(parsed);
  const unsortedSlackMs = generationOrderSafe
    ? 0
    : unsortedGenerationSlackMs(parsed);
  // Floating-time bound for a UTC UNTIL, mirroring the `upTo` slack in recurrenceCalendar:
  // floating times past wall(until)+2d cannot resolve to an instant at or
  // before UNTIL in any zone, so scanning may stop there. Local UNTIL
  // bounds floating times directly because they are monotonic.
  const untilUtcFloatingStopMs =
    parsed.until?.kind === "utc"
      ? floatingStopMsForUpTo(
          parsed,
          toInstant(parsed.until.value).epochMilliseconds,
        )
      : null;
  // Effective generation stop: the tighter of the `upTo` window stop and
  // the UNTIL stop. Base generation keeps the first matched date past
  // the stop as the clamp sentinel (see collectBaseDates), so deriving
  // timing bounds from UNTIL here does not lose clamp fills at or
  // before UNTIL; occurrences past UNTIL are filtered below as before.
  // With neither bound present, generation falls back to the matched
  // limit and, for stepped-filter plans, the stepped-period cap.
  const untilFloatingStopMs =
    parsed.until === null
      ? null
      : parsed.until.kind === "local"
        ? floatingFromWall(parsed.until.value).getTime()
        : untilUtcFloatingStopMs;
  const upToFloatingStopMs =
    upToMs === null ? null : floatingStopMsForUpTo(parsed, upToMs);
  const floatingStops = [untilFloatingStopMs, upToFloatingStopMs].filter(
    (stop): stop is number => stop !== null,
  );
  const floatingStopMs =
    floatingStops.length > 0 ? Math.min(...floatingStops) : null;
  const generationFloatingStopMs =
    floatingStopMs === null ? null : floatingStopMs + unsortedSlackMs;
  const untilUtcTerminalStopMs =
    untilUtcFloatingStopMs === null
      ? null
      : untilUtcFloatingStopMs + unsortedSlackMs;
  const fillHorizonMs = clampFillHorizonMs(
    parsed,
    stopAt,
    afterMs,
    generationFloatingStopMs,
  );
  const out: Occurrence[] = [];
  let validCount = 0;
  // Consecutive-duplicate suppression (see the design header in
  // recurrence.ts). Tracked on the raw
  // preceding generated candidate, updated for every candidate before any
  // UNTIL/`upTo`/`after` decision below, so filtering can never change
  // whether a pair dedupes — that is what keeps
  // `generate({upTo}) == generate().filter(<= upTo)`. Only equality with
  // the immediately preceding candidate counts: a distinct intermediate
  // instant (the non-monotonic Apia sub-daily sequences, whose instants
  // fall back after the dateline jump) breaks consecutiveness even when
  // that intermediate is itself filtered out by the window or UNTIL, and
  // such later occurrences are kept exactly as before.
  let prevCandidateMs: number | null = null;
  // Last raw candidate processed, and whether its instant is still
  // unresolved because it was fast-counted below (its Date is kept so
  // the instant can be resolved on demand if a later candidate needs
  // the duplicate comparison, or when seeding the next segment).
  let prevCandidateDate: Date | null = null;
  let prevCandidateStale = false;
  // Lazily computed floating carriers for the fast pre-window count
  // in processDates (see below).
  let fastWallAfterMs: number | null = null;
  let fastWallUntilMs: number | null = null;
  const localUntilFloatingMs =
    parsed.until?.kind === "local"
      ? floatingFromWall(parsed.until.value).getTime()
      : null;
  const utcUntilMs =
    parsed.until?.kind === "utc"
      ? toInstant(parsed.until.value).epochMilliseconds
      : null;
  const fixedOffsetForDay = parsed.allDay
    ? null
    : createFixedOffsetDayResolver(parsed.timezone);
  // Whole-day clamp expansions can collapse to one valid-index count when
  // every candidate on the day provably resolves at or before `after` and
  // is not past UNTIL. This keeps pre-window `after` queries from walking
  // years of huge time expansions to reach the first output.
  const clampOptions: LastDayClampOptions = {
    canBulkSkipDay: (
      year,
      month,
      lastDay,
      maxHour,
      maxMinute,
      maxSecond,
    ) => {
      if (afterMs === null || fixedOffsetForDay === null) return false;
      const offsetMs = fixedOffsetForDay(year, month, lastDay);
      if (offsetMs === null) return false;
      const dayMaxWallMs = Date.UTC(
        year,
        month - 1,
        lastDay,
        maxHour,
        maxMinute,
        maxSecond,
      );
      const maxInstantMs = dayMaxWallMs - offsetMs;
      if (maxInstantMs > afterMs) return false;
      if (parsed.until !== null) {
        if (parsed.until.kind === "local") {
          return (
            localUntilFloatingMs !== null &&
            dayMaxWallMs <= localUntilFloatingMs
          );
        }
        return utcUntilMs !== null && maxInstantMs <= utcUntilMs;
      }
      return true;
    },
  };
  let fastOffsetDayKey: number | null = null;
  let fastOffsetMsForDay: number | null = null;

  // Process one segment's candidates through the exact per-candidate
  // semantics below. Returns true when processing is terminal (COUNT
  // consumed, local UNTIL passed, UTC floating bound passed, or the
  // requested output count filled) and no later segment may produce
  // more occurrences for this query.
  const processDates = (dates: Iterable<ClampStreamItem>): boolean => {
    if (parsed.count !== null && validCount >= parsed.count) return true;
    for (const item of dates) {
    if (!(item instanceof Date)) {
      // The clamp generator only emits this for a complete synthetic day
      // whose candidates are all pre-after and not past UNTIL; each consumes
      // one valid index exactly like the per-candidate fast path.
      validCount += item.bulkSkipped;
      prevCandidateDate = item.last;
      prevCandidateStale = true;
      if (parsed.count !== null && validCount >= parsed.count) {
        validCount = parsed.count;
        return true;
      }
      continue;
    }
    const date = item;
    // Fast pre-window counting: a candidate provably resolving at or
    // before `after` (floating time at least the doubled slack behind
    // wall(after) — see modelStopAwarePreWindowCandidate) and
    // provably not after UNTIL (local: exact floating comparison;
    // UTC: the same doubled-slack proof against wall(UNTIL)) is
    // never an output, and duplicate-or-not it consumes exactly one
    // valid index — the `upTo` branch cannot intervene either, as
    // its instant is at or before `after`. Counting it without a
    // Temporal resolution is therefore byte-identical, and avoids
    // resolving every pre-window candidate of a long chunked series
    // (the previous behaviour). Its instant is left stale; it is
    // resolved on demand below if the next resolved candidate needs
    // the duplicate comparison, and at segment boundaries before
    // seeding. Candidates inside the slack window around `after` or
    // UNTIL always take the exact resolved path.
    if (afterMs !== null) {
      fastWallAfterMs ??= floatingFromWall(
        wallDateTimeInZone(afterMs, parsed.timezone),
      ).getTime();
      if (isProvablyAtOrBeforeAfter(date.getTime(), fastWallAfterMs)) {
        const untilOk =
          parsed.until === null
            ? true
            : parsed.until.kind === "local"
              ? localUntilFloatingMs !== null &&
                date.getTime() <= localUntilFloatingMs
              : utcUntilMs !== null &&
                isProvablyAtOrBeforeAfter(
                  date.getTime(),
                  (fastWallUntilMs ??= floatingFromWall(
                    wallDateTimeInZone(utcUntilMs, parsed.timezone),
                  ).getTime()),
                );
        if (untilOk) {
          prevCandidateDate = date;
          prevCandidateStale = true;
          validCount += 1;
          if (parsed.count !== null && validCount >= parsed.count) return true;
          continue;
        }
      }
    }
    // Same pre-window count for candidates inside the conservative slack
    // band when the task timezone has a constant offset on that local day.
    if (afterMs !== null && fixedOffsetForDay !== null) {
      const year = date.getUTCFullYear();
      const month = date.getUTCMonth() + 1;
      const day = date.getUTCDate();
      const dayKey = year * 10000 + month * 100 + day;
      if (fastOffsetDayKey !== dayKey) {
        fastOffsetDayKey = dayKey;
        fastOffsetMsForDay = fixedOffsetForDay(year, month, day);
      }
      if (fastOffsetMsForDay !== null) {
        const candidateMs = date.getTime() - fastOffsetMsForDay;
        const untilOk =
          parsed.until === null
            ? true
            : parsed.until.kind === "local"
              ? localUntilFloatingMs !== null &&
                date.getTime() <= localUntilFloatingMs
              : utcUntilMs !== null && candidateMs <= utcUntilMs;
        if (untilOk && candidateMs <= afterMs) {
          prevCandidateDate = date;
          prevCandidateStale = true;
          validCount += 1;
          if (parsed.count !== null && validCount >= parsed.count) return true;
          continue;
        }
      }
    }
    const occurrence = resolveOccurrence(date, validCount, parsed);
    const occurrenceMs = toInstant(occurrence.instantIso).epochMilliseconds;
    if (prevCandidateStale && prevCandidateDate !== null) {
      prevCandidateMs = toInstant(
        resolveOccurrence(prevCandidateDate, 0, parsed).instantIso,
      ).epochMilliseconds;
      prevCandidateStale = false;
    }
    const isConsecutiveDuplicate =
      prevCandidateMs !== null && occurrenceMs === prevCandidateMs;
    prevCandidateMs = occurrenceMs;
    prevCandidateDate = date;
    prevCandidateStale = false;
    if (parsed.until && isAfterUntil(occurrence, parsed.until)) {
      if (parsed.until.kind === "local") {
        if (generationOrderSafe) return true;
        // Unsorted expansions can emit a past-UNTIL candidate before an
        // earlier same-period candidate that still qualifies; keep scanning
        // through the one-period slack window.
        if (
          localUntilFloatingMs !== null &&
          date.getTime() > localUntilFloatingMs + unsortedSlackMs
        ) {
          return true;
        }
        continue;
      }
      // UTC UNTIL compares instants, which are NOT monotonic in floating
      // order: skipped wall times (e.g. Pacific/Apia skipping 2011-12-30)
      // resolve a day later, so instants rise past UNTIL and then drop back
      // at the first real post-jump local times. Keep scanning (without
      // consuming an index) until the floating bound above, past which no
      // later occurrence can qualify. The clamped list is already finite:
      // base generation is capped by `baseLimit`/`maxScan` (and by the
      // `upTo` floating sentinel when `upTo` is present).
      if (
        untilUtcTerminalStopMs !== null &&
        date.getTime() > untilUtcTerminalStopMs
      ) {
        return true;
      }
      continue;
    }
    if (isConsecutiveDuplicate) {
      // The preceding candidate resolved to this same instant (a
      // nonexistent wall time shifted onto a real occurrence). One
      // delivery at that instant is correct, so emit nothing here. The
      // duplicate is still a generated series member, so it consumes its
      // index and COUNT exactly once — the same single consumption the
      // `upTo`/`after` paths below would have applied — keeping later
      // indexes stable and ending a COUNT series after COUNT members.
      validCount += 1;
      if (parsed.count !== null && validCount >= parsed.count) return true;
      continue;
    }
    // Inclusive window end: an occurrence exactly at `upTo` is returned.
    // Instants are not monotonic in floating order (dateline skip above),
    // so the first instant past `upTo` does not end the series: later
    // post-jump occurrences can fall back at or before `upTo`. Continue
    // filtering instead of breaking. These occurrences are still valid
    // series members, so they consume an index and COUNT. Scanning stays
    // bounded because `collectBaseDates` already stopped base generation
    // shortly past wall(upTo)+2d (plus its sentinel), so `clamped` holds
    // only the window, that slack, and clamp additions derived from it.
    if (upToMs !== null && occurrenceMs > upToMs) {
      validCount += 1;
      if (parsed.count !== null && validCount >= parsed.count) return true;
      continue;
    }
    validCount += 1;

    if (afterMs !== null && occurrenceMs <= afterMs) {
      // Still respect COUNT: if the series ended before the anchor, stop.
      if (parsed.count !== null && validCount >= parsed.count) return true;
      continue;
    }

    out.push(occurrence);
    if (parsed.count !== null && validCount >= parsed.count) return true;
    if (stopAt !== null && out.length >= stopAt) return true;
    }
    return false;
  };

  // Segment machinery. A scan-cap hit must never masquerade as
  // end-of-series (an old HOURLY series falsely ended at the 20k cap
  // before reaching `after`), so generation continues until a
  // terminal condition, proven exhaustion, or the floating-stop
  // sentinel — never merely because a segment limit was reached.
  // Seek-eligible shapes jump straight to the segment containing
  // `after` with exact skipped-span accounting; other restartable
  // shapes enumerate in chunks, restarting each chunk at the last
  // consumed candidate with frozen expansion defaults and seeded
  // COUNT/duplicate accounting. Shapes that cannot restart exactly
  // (restartExpansionOptions null: last-day clamp MONTHLY/YEARLY and
  // the excluded YEARLY forms) recollect from DTSTART with a doubling
  // cap instead, which terminates because generation to year 9999 is
  // finite.
  // Unsorted-expansion shapes (see stopModelGenerationOrderSafe)
  // skip the arithmetic seek and the seeded segment restarts
  // entirely: a segment seed drops candidates before its
  // `dropBeforeMs` (the segment's last generated candidate),
  // assuming generation order is chronological, so an unsorted
  // expansion would re-emit (or drop) same-period candidates
  // across a restart. Both gates below therefore fail closed to
  // the recollect-with-growing-cap path, which re-enumerates from
  // DTSTART in plain rrule order and is always correct.
  const frozen = generationOrderSafe ? restartExpansionOptions(parsed) : null;
  const seek =
    generationOrderSafe && afterMs !== null
      ? computeArithmeticSeek(parsed, afterMs)
      : null;
  let hitBaseLimit = false;
  let exhausted = false;
  if (frozen === null && seek === null) {
    let tryMax = maxScan;
    let firstTry = true;
    for (;;) {
      const base = firstTry
        ? collectBaseDates(
            parsed,
            maxScan,
            baseLimit,
            generationFloatingStopMs,
            stopAt,
            afterMs,
            null,
          )
        : collectBaseDates(
            parsed,
            tryMax,
            tryMax,
            generationFloatingStopMs,
            stopAt,
            afterMs,
            null,
          );
      firstTry = false;
      hitBaseLimit = base.hitLimit;
      exhausted = base.exhausted;
      out.length = 0;
      validCount = 0;
      prevCandidateMs = null;
      prevCandidateDate = null;
      prevCandidateStale = false;
      const terminal = processDates(
        applyLastDayClamp(base.dates, parsed, fillHorizonMs, clampOptions),
      );
      if (
        terminal ||
        base.exhausted ||
        !base.hitLimit ||
        (parsed.count !== null && validCount >= parsed.count) ||
        (stopAt !== null && out.length >= stopAt)
      ) {
        break;
      }
      tryMax *= 2;
    }
  } else {
    // frozen is non-null whenever seek is non-null (seek freqs are
    // DAILY/HOURLY/WEEKLY, which restartExpansionOptions always
    // accepts), so the assertions below cannot fire.
    let segParsed = parsed;
    let segSeed: SegmentSeed | null = null;
    let segStartMs = floatingFromWall(parsed.dtstart).getTime();
    let segMaxScan = maxScan;
    let segBaseLimit = baseLimit;
    if (seek) {
      segParsed = makeRestartParsed(parsed, seek.seekStartMs, frozen!);
      segSeed = {
        validCount: seek.skippedValidCount,
        prevInstantMs: seek.lastSkippedInstantMs,
        dropBeforeMs: seek.seekStartMs,
        dropEqualAlready: 0,
      };
      segStartMs = seek.seekStartMs;
      validCount = seek.skippedValidCount;
      prevCandidateMs = seek.lastSkippedInstantMs;
    }
    const segChunkLimit = Math.min(MAX_SCAN, Math.max(1000, maxScan));
    let segments = 0;
    for (;;) {
      if (
        segSeed !== null &&
        generationFloatingStopMs !== null &&
        segStartMs > generationFloatingStopMs
      ) {
        break;
      }
      const base = collectBaseDates(
        segParsed,
        segMaxScan,
        segBaseLimit,
        generationFloatingStopMs,
        stopAt,
        afterMs,
        segSeed,
      );
      hitBaseLimit = base.hitLimit;
      exhausted = base.exhausted;
      const terminal = processDates(
        applyLastDayClamp(base.dates, parsed, fillHorizonMs, clampOptions),
      );
      if (terminal || base.exhausted || !base.hitLimit) break;
      if (parsed.count !== null && validCount >= parsed.count) break;
      if (stopAt !== null && out.length >= stopAt) break;
      if (base.dates.length === 0) break;
      segments += 1;
      if (segments > 1_000_000) break;
      const lastGenMs = base.dates[base.dates.length - 1]!.getTime();
      if (new Date(lastGenMs).getUTCFullYear() > 9999) break;
      let trailing = 0;
      for (let i = base.dates.length - 1; i >= 0; i -= 1) {
        if (base.dates[i]!.getTime() !== lastGenMs) break;
        trailing += 1;
      }
      const restartStartMs = periodFloorFloatingMs(parsed, lastGenMs);
      // The next segment's seed prevInstant must be exact: resolve a
      // fast-counted last candidate on demand (one resolution per
      // segment boundary, not per candidate).
      if (prevCandidateStale && prevCandidateDate !== null) {
        prevCandidateMs = toInstant(
          resolveOccurrence(prevCandidateDate, 0, parsed).instantIso,
        ).epochMilliseconds;
        prevCandidateStale = false;
      }
      segParsed = makeRestartParsed(parsed, restartStartMs, frozen!);
      segSeed = {
        validCount,
        prevInstantMs: prevCandidateMs,
        dropBeforeMs: lastGenMs,
        dropEqualAlready: trailing,
      };
      segStartMs = restartStartMs;
      segMaxScan = segChunkLimit;
      segBaseLimit = segChunkLimit;
    }
  }
  return {
    occurrences: out,
    hitBaseLimit,
    exhausted,
    // True when the COUNT-th valid candidate was consumed (validCount
    // counts duplicates and window/`after`-filtered members too, and
    // every COUNT break above follows such an increment). Generation
    // ignores COUNT, so hitBaseLimit can be set even though the series
    // has already ended; a retry could never yield more occurrences.
    countSatisfied: parsed.count !== null && validCount >= parsed.count,
  };
}

const FREQUENCY_APPROX_MS: Record<number, number> = {
  [Frequency.YEARLY]: 365.25 * 24 * 60 * 60 * 1000,
  [Frequency.MONTHLY]: 30.44 * 24 * 60 * 60 * 1000,
  [Frequency.WEEKLY]: 7 * 24 * 60 * 60 * 1000,
  [Frequency.DAILY]: 24 * 60 * 60 * 1000,
  [Frequency.HOURLY]: 60 * 60 * 1000,
  [Frequency.MINUTELY]: 60 * 1000,
  [Frequency.SECONDLY]: 1000,
};

/**
 * Bound rrule work for an "after" query. The estimate is deliberately
 * generous (missing/leap dates can skip steps); generateOccurrences retries
 * with the full cap when it finds nothing.
 */
export function estimateBaseLimit(
  parsed: ParsedRecurrence,
  afterMs: number,
  limit: number,
): number {
  const freq = parsed.options.freq;
  if (freq === undefined) return 50;
  const unit = FREQUENCY_APPROX_MS[freq] ?? FREQUENCY_APPROX_MS[Frequency.DAILY]!;
  const interval = Math.max(1, parsed.options.interval ?? 1);
  const startMs = toInstant(
    resolveWallTime(parsed.dtstart, parsed.timezone).instantIso,
  ).epochMilliseconds;
  const periods = Math.max(0, Math.ceil((afterMs - startMs) / (unit * interval)));
  return Math.max(50, periods * 5 + limit * 4 + 50);
}
