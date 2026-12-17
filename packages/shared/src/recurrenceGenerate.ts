/**
 * Base-date generation: stop-aware modelling, the direct stepped scanner, and
 * the rrule/chunked fallback collector.
 */
// rrule's published main is CommonJS. Node's ESM loader does not synthesize
// its named exports, so use the default (module.exports) object at runtime.
import rrule from "rrule";
import type { Options } from "rrule";
import {
  floatingFromWall,
  isSet,
  numericOptionList,
  strictlyIncreasing,
  UPTO_FLOATING_SLACK_MS,
  weekdayOptionList,
} from "./recurrenceCalendar.js";
import {
  GREGORIAN_CYCLE_DAYS,
  hasImpossibleFilterIntersection,
  steppedCandidateMatches,
  steppedCyclePeriods,
  steppedFilterPlan,
  steppedSelectedOffsets,
  type SteppedFilterPlan,
} from "./recurrencePlan.js";
import { resolveOccurrence } from "./recurrenceResolve.js";
import { toInstant, wallDateTimeInZone } from "./time.js";
import type { ParsedRecurrence } from "./recurrenceTypes.js";
const { Frequency, RRule } = rrule;

interface SteppedGenerationResult {
  dates: Date[];
  hitLimit: boolean;
  exhausted: boolean;
}

// Stop-aware generation for the no-floating-stop case (no UNTIL, no
// `upTo`): `collectOccurrences` then stops after the COUNT-th valid
// candidate or after the `stopAt`-th output (a non-duplicate candidate
// strictly after `afterMs`), whichever comes first. Modelling that
// prefix during generation lets the scanners stop there instead of
// materialising the heuristic matched cap (`baseLimit`), which for a
// sparse rule can mean millennia of extra matches (e.g. an `after`
// estimate of ~18k matched dates for a rule matching 6 times a year).
// The model is exact for the returned prefix: DTSTART is the first
// valid entry whether it is generated or inserted at `collectBaseDates`
// return, every later generated candidate increments the valid count,
// and consecutive-duplicate/`after` decisions follow resolved instants
// in generation order, exactly as `collectOccurrences` applies them.
// It is only created when no UNTIL/`upTo` branch can intervene.
interface StopAwareState {
  count: number | null;
  stopAt: number | null;
  afterMs: number | null;
  validCount: number;
  outputs: number;
  prevInstantMs: number;
  disabled: boolean;
}

function createStopAwareState(
  parsed: ParsedRecurrence,
  dtstart: Date,
  afterMs: number | null,
  stopAt: number | null,
): StopAwareState | null {
  if (stopAt === null && parsed.count === null) return null;
  const instantMs = toInstant(
    resolveOccurrence(dtstart, 0, parsed).instantIso,
  ).epochMilliseconds;
  return {
    count: parsed.count,
    stopAt,
    afterMs,
    validCount: 1,
    outputs: afterMs === null || instantMs > afterMs ? 1 : 0,
    prevInstantMs: instantMs,
    disabled: false,
  };
}

function stopAwareInitialTrigger(state: StopAwareState | null): boolean {
  if (state === null || state.disabled) return false;
  return (
    (state.count !== null && state.validCount >= state.count) ||
    (state.stopAt !== null && state.outputs >= state.stopAt)
  );
}

function stopAwareCountReached(state: StopAwareState): boolean {
  return state.count !== null && state.validCount >= state.count;
}

/**
 * Seed for a seek/restart segment: generation resumes mid-series instead
 * of at DTSTART. `validCount`/`prevInstantMs` continue the enumeration
 * accounting exactly where the skipped span (arithmetic seek) or the
 * previous segment (chunked continuation) left off, and candidates at or
 * before `dropBeforeMs` (with the first `dropEqualAlready` candidates
 * exactly at it already consumed) are dropped by generation so no
 * candidate is processed twice or skipped.
 */
export interface SegmentSeed {
  validCount: number;
  prevInstantMs: number | null;
  dropBeforeMs: number;
  dropEqualAlready: number;
}

function createSeededStopAwareState(
  parsed: ParsedRecurrence,
  seed: SegmentSeed,
  afterMs: number | null,
  stopAt: number | null,
): StopAwareState {
  return {
    count: parsed.count,
    stopAt,
    afterMs,
    validCount: seed.validCount,
    outputs: 0,
    prevInstantMs: seed.prevInstantMs ?? Number.NEGATIVE_INFINITY,
    disabled: false,
  };
}

/** Returns true when generation has produced a sufficient prefix. */
function modelStopAwareCandidate(
  state: StopAwareState,
  instantMs: number,
): boolean {
  if (state.disabled) return false;
  const duplicate = instantMs === state.prevInstantMs;
  state.prevInstantMs = instantMs;
  state.validCount += 1;
  if (
    !duplicate &&
    (state.afterMs === null || instantMs > state.afterMs)
  ) {
    state.outputs += 1;
  }
  return stopAwareInitialTrigger(state);
}

// A candidate whose floating time is at least this far behind the wall
// time of `after` provably resolves at or before `after` (the seek
// proof in `computeArithmeticSeek`, with a doubled margin): every UTC
// offset / DST / dateline shift between a floating time and its
// resolved instant is far inside two days, and the extra two days
// cover the wall-clock carrier's own offset sign. Such a candidate is
// never an output, and duplicate-or-not it consumes exactly one valid
// index, so the stop model can account for it without a Temporal
// resolution (the expensive step, ~0.1ms per candidate).
const STOP_MODEL_PREWINDOW_MARGIN_MS = 2 * UPTO_FLOATING_SLACK_MS;

function modelStopAwarePreWindowCandidate(state: StopAwareState): boolean {
  if (state.disabled) return false;
  // The exact instant is unknown, but it is provably <= afterMs: mark
  // prevInstantMs with a value no resolved instant can equal. The
  // next resolved candidate therefore cannot be miscounted as (or
  // miss counting as) a duplicate output: a duplicate of this
  // candidate would share its instant and also be <= afterMs, hence
  // not an output either way; a candidate > afterMs provably is not
  // a duplicate of this one.
  state.prevInstantMs = Number.NaN;
  state.validCount += 1;
  return stopAwareInitialTrigger(state);
}

export function isProvablyAtOrBeforeAfter(
  floatingMs: number,
  wallAfterMs: number | null,
): boolean {
  return (
    wallAfterMs !== null &&
    floatingMs <= wallAfterMs - STOP_MODEL_PREWINDOW_MARGIN_MS
  );
}

// rrule's CallbackIterResult retains every accepted candidate of an
// `.all()` run internally, so a fallback scan must chunk its runs (see
// collectBaseDates) to keep that retention bounded.
const STEP_CHUNK_CANDIDATES = 20_000;

/**
 * Fast direct stepped scanner used only when there is no floating stop
 * (no `upTo`, no UNTIL) — the case the old period cap truncated. It
 * reproduces the stripped-rrule + manual-filter semantics of
 * `collectBaseDates` (including the deliberate BYSETPOS deviation
 * documented on `steppedFilterPlan`) with plain integer stepping and
 * table calendar arithmetic, generating Date objects only for matched
 * candidates, and stops once unmatched periods exceed the L+1
 * allowance (see the cycle argument in recurrencePlan). Returns null for shapes whose rrule
 * behaviour it would not faithfully reproduce (unsorted or duplicated
 * DAILY expansion lists and duplicated HOURLY BYHOUR-list shapes rrule
 * preserves in input order there — whereas HOURLY BYMINUTE/BYSECOND are
 * mask-built sorted by rrule, duplicates preserved, and are sorted
 * here to match — undecodable expansions, or INTERVAL beyond one full
 * cycle), so the caller falls back to the rrule path with the same
 * cycle bound. Duplicate effective BYSETPOS selections are emitted
 * once per position (see `steppedSelectedOffsets`); the collect loop's
 * consecutive-duplicate collapse consumes the repeats.
 */
function collectSteppedDirectDates(
  parsed: ParsedRecurrence,
  plan: SteppedFilterPlan,
  limit: number,
  stopState: StopAwareState | null,
  seed: SegmentSeed | null = null,
): SteppedGenerationResult | null {
  const options = parsed.options;
  const isHourly = options.freq === Frequency.HOURLY;
  const interval = options.interval ?? 1;
  if (!Number.isInteger(interval) || interval < 1) return null;
  const cycleUnits = isHourly
    ? GREGORIAN_CYCLE_DAYS * 24
    : GREGORIAN_CYCLE_DAYS;
  if (interval > cycleUnits) return null;

  const dtstart = floatingFromWall(parsed.dtstart);
  const dtMinute = dtstart.getUTCMinutes();
  const dtSecond = dtstart.getUTCSeconds();
  const dtHour = dtstart.getUTCHours();

  const selectedOffsets = steppedSelectedOffsets(parsed);
  if (selectedOffsets === null) return null;
  if (selectedOffsets.length === 0) {
    // Defensive: the BYSETPOS-empty proof in
    // `hasImpossibleFilterIntersection` normally returns first.
    return { dates: [], hitLimit: false, exhausted: true };
  }

  const gapCap = steppedCyclePeriods(parsed, plan) + 1;
  const stepMs = interval * plan.periodMs;
  // Offset of the period floor (hour / day start) from the period start
  // tracked by the cursor, which starts exactly at DTSTART.
  const floorOffsetMs = isHourly
    ? (dtMinute * 60 + dtSecond) * 1000
    : ((dtHour * 60 + dtMinute) * 60 + dtSecond) * 1000;
  const dtstartMs = dtstart.getTime();

  const dates: Date[] = [];
  let matchedCount = 0;
  let unmatchedPeriods = 0;
  let seedEqualSeen = 0;
  // Lazily computed wall-clock carrier of `after` for the stop model's
  // pre-window fast path (see modelStopAwarePreWindowCandidate).
  let wallAfterMs: number | null = null;
  const cursor = new Date(dtstartMs);
  for (;;) {
    if (matchedCount >= limit) {
      return { dates, hitLimit: true, exhausted: false };
    }
    const periodStartMs = cursor.getTime();
    if (!Number.isFinite(periodStartMs)) {
      // Beyond the JS Date range no candidate can be materialised;
      // treat as exhausted rather than looping on an invalid date.
      return { dates, hitLimit: false, exhausted: true };
    }
    if (cursor.getUTCFullYear() > 9999) {
      // Wall times are YYYY-formatted and the rrule iterator stops at
      // year 9999; periods beyond it are outside the representable
      // domain (resolving one would throw), so the series ends there
      // exactly as on the rrule path.
      return { dates, hitLimit: false, exhausted: true };
    }
    if (plan.months && !plan.months.has(cursor.getUTCMonth() + 1)) {
      // Every period before the next allowed month starts is in a
      // disallowed month and cannot match: skip them arithmetically
      // (crediting them to the unmatched gap) and land exactly on the
      // first stepped period in that month, which is then processed
      // normally below. This keeps sparse BYMONTH scans (e.g. a
      // February-only HOURLY rule) proportional to allowed months
      // instead of all 3.5M cycle hours.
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
      const skipPeriods = Math.ceil((targetMs - periodStartMs) / stepMs);
      if (Number.isFinite(skipPeriods) && skipPeriods > 0) {
        unmatchedPeriods += skipPeriods;
        cursor.setTime(periodStartMs + skipPeriods * stepMs);
        continue;
      }
    }
    let matchedThisPeriod = false;
    if (steppedCandidateMatches(cursor, plan)) {
      const floorMs = periodStartMs - floorOffsetMs;
      for (const offset of selectedOffsets) {
        const candidateMs = floorMs + offset;
        // rrule drops selected candidates before DTSTART (only
        // possible in the first period); they consume no index.
        if (candidateMs < dtstartMs) continue;
        if (seed) {
          // Seek/restart segment: candidates already consumed by the
          // skipped span or a previous segment are dropped here. The
          // restart period did match (it produced the drop point), so
          // credit it as matched rather than counting it unmatched.
          if (candidateMs < seed.dropBeforeMs) {
            matchedThisPeriod = true;
            continue;
          }
          if (candidateMs === seed.dropBeforeMs) {
            seedEqualSeen += 1;
            if (seedEqualSeen <= seed.dropEqualAlready) {
              matchedThisPeriod = true;
              continue;
            }
          }
        }
        if (matchedCount >= limit) {
          return { dates, hitLimit: true, exhausted: false };
        }
        const candidateDate = new Date(candidateMs);
        const firstPushed = matchedCount === 0;
        dates.push(candidateDate);
        matchedCount += 1;
        matchedThisPeriod = true;
        if (
          stopState &&
          (seed !== null || !(firstPushed && candidateMs === dtstartMs))
        ) {
          if (stopState.afterMs !== null) {
            if (wallAfterMs === null) {
              wallAfterMs = floatingFromWall(
                wallDateTimeInZone(stopState.afterMs, parsed.timezone),
              ).getTime();
            }
            if (isProvablyAtOrBeforeAfter(candidateMs, wallAfterMs)) {
              if (modelStopAwarePreWindowCandidate(stopState)) {
                return {
                  dates,
                  hitLimit: false,
                  exhausted: stopAwareCountReached(stopState),
                };
              }
              continue;
            }
          }
          const instantMs = toInstant(
            resolveOccurrence(candidateDate, 0, parsed).instantIso,
          ).epochMilliseconds;
          if (modelStopAwareCandidate(stopState, instantMs)) {
            return {
              dates,
              hitLimit: false,
              exhausted: stopAwareCountReached(stopState),
            };
          }
        }
      }
    }
    if (matchedThisPeriod) {
      unmatchedPeriods = 0;
    } else {
      unmatchedPeriods += 1;
      if (unmatchedPeriods > gapCap) {
        return { dates, hitLimit: false, exhausted: true };
      }
    }
    cursor.setTime(periodStartMs + stepMs);
  }
}

/**
 * Expansion lists with rrule's DTSTART-derived defaults made explicit.
 * Chunked fallback rules start at period floors (midnight / top of the
 * hour), where those defaults would otherwise silently change.
 */
function resolvedExpansionOptions(
  parsed: ParsedRecurrence,
): Partial<Options> | null {
  const options = parsed.options;
  const dtstart = floatingFromWall(parsed.dtstart);
  const resolve = (value: unknown, fallback: number): number[] | null => {
    if (!isSet(value)) return [fallback];
    const list = numericOptionList(value);
    return list.length > 0 ? list : null;
  };
  const minutes = resolve(options.byminute, dtstart.getUTCMinutes());
  const seconds = resolve(options.bysecond, dtstart.getUTCSeconds());
  if (!minutes || !seconds) return null;
  if (options.freq === Frequency.HOURLY) {
    return { byminute: minutes, bysecond: seconds };
  }
  const hours = resolve(options.byhour, dtstart.getUTCHours());
  if (!hours) return null;
  return { byhour: hours, byminute: minutes, bysecond: seconds };
}

/**
 * Whether rrule's generation order for this rule is chronological
 * within each period. The unseeded stop-aware model requires this
 * (it assumes DTSTART — generated or inserted — is the first valid
 * candidate; a DTSTART-equal candidate generated after others is
 * detected at runtime, but a model trigger on an earlier candidate
 * could stop generation before that detection), and so do the
 * arithmetic seek and the seeded segment restarts, whose
 * `dropBeforeMs` seed assumes the last generated candidate of a
 * segment is its chronological maximum. rrule preserves input
 * order for the within-day time expansions, so unsorted or
 * duplicated BYHOUR/BYMINUTE/BYSECOND lists are unsafe here; day
 * masks (BYDAY/BYMONTH/BYMONTHDAY/BYYEARDAY/BYWEEKNO) are applied by
 * calendar position and stay chronological. Duplicated WEEKLY
 * weekdays are excluded conservatively (mask order for those is not
 * relied on). One exemption: HOURLY BYMINUTE/BYSECOND lists are
 * mask-built and sorted by rrule (duplicates preserved adjacently),
 * so their generation order is chronological regardless of input
 * order — the direct scanner already sorts them to match. HOURLY
 * BYHOUR stays checked (conservatively) like every BYHOUR list.
 * Shapes failing this check skip the seek, the seeded segment
 * restarts, the plan-branch stop model, and the initial DTSTART
 * trigger, falling through to plain rrule-order enumeration (the
 * recollect-with-growing-cap path), which is always correct.
 */
export function stopModelGenerationOrderSafe(parsed: ParsedRecurrence): boolean {
  const options = parsed.options;
  const isHourly = options.freq === Frequency.HOURLY;
  const timeExpansions: Array<[unknown, boolean]> = [
    [options.byhour, false],
    [options.byminute, isHourly],
    [options.bysecond, isHourly],
  ];
  for (const [value, maskSorted] of timeExpansions) {
    if (maskSorted) continue;
    if (!isSet(value)) continue;
    const list = numericOptionList(value);
    if (list.length === 0 || !strictlyIncreasing(list)) return false;
  }
  if (options.freq === Frequency.WEEKLY) {
    const weekdays = [
      ...weekdayOptionList(options.byweekday),
      ...weekdayOptionList(options.bynweekday),
    ];
    if (new Set(weekdays).size !== weekdays.length) return false;
  }
  return true;
}

export function collectBaseDates(
  parsed: ParsedRecurrence,
  maxScan: number,
  baseLimit: number,
  floatingStopMs: number | null = null,
  stopAt: number | null = null,
  afterMs: number | null = null,
  seed: SegmentSeed | null = null,
): { dates: Date[]; hitLimit: boolean; exhausted: boolean } {
  const dtstart = floatingFromWall(parsed.dtstart);
  if (hasImpossibleFilterIntersection(parsed)) {
    // A seeded segment has already accounted for DTSTART itself (the
    // impossible proof means it is the only enumeration member), so it
    // must not be emitted again here.
    return seed
      ? { dates: [], hitLimit: false, exhausted: true }
      : { dates: [dtstart], hitLimit: false, exhausted: true };
  }

  const plan = steppedFilterPlan(parsed, seed !== null);
  const limit = Math.min(maxScan, Math.max(1, baseLimit));
  // Unsorted-expansion shapes (see stopModelGenerationOrderSafe) get
  // no stop-aware model at all: neither the initial DTSTART trigger
  // below nor the plan/non-plan branch stop checks may fire, because
  // both assume DTSTART is the first valid candidate and generation
  // is chronological. Seeded calls for such shapes should not occur
  // (collectOccurrences gates the segment machinery on the same
  // check); disabling the model here too keeps any seeded call on
  // the plain enumerate-to-limit behaviour.
  const generationOrderSafe = stopModelGenerationOrderSafe(parsed);
  const stopState =
    floatingStopMs === null && generationOrderSafe
      ? seed
        ? createSeededStopAwareState(parsed, seed, afterMs, stopAt)
        : createStopAwareState(parsed, dtstart, afterMs, stopAt)
      : null;
  if (stopAwareInitialTrigger(stopState)) {
    // DTSTART alone already reaches COUNT or the requested output
    // count (`collectOccurrences` breaks on it); no generation needed.
    // A seeded segment whose COUNT was consumed by the skipped span
    // likewise needs no generation (and must not emit its restart
    // floor as a candidate).
    return {
      dates: seed ? [] : [dtstart],
      hitLimit: false,
      exhausted: stopState !== null && stopAwareCountReached(stopState),
    };
  }

  // No floating stop: prefer the direct arithmetic scanner, which can
  // walk a full Gregorian cycle of stepped periods cheaply and prove
  // exhaustion (see collectSteppedDirectDates). With a floating stop
  // (upTo/UNTIL) generation is already bounded by the window, so the
  // original rrule path below is kept exactly as before.
  if (plan !== null && floatingStopMs === null) {
    const direct = collectSteppedDirectDates(
      parsed,
      plan,
      limit,
      stopState,
      seed,
    );
    if (direct !== null) {
      if (
        seed === null &&
        !direct.dates.some((d) => d.getTime() === dtstart.getTime())
      ) {
        direct.dates.unshift(dtstart);
      }
      return direct;
    }
  }

  const ruleOptions: Partial<Options> = { ...parsed.options };
  if (plan !== null) {
    const stripped = ruleOptions as Record<string, unknown>;
    delete stripped.bymonth;
    delete stripped.bymonthday;
    delete stripped.bynmonthday;
    delete stripped.byweekday;
    delete stripped.bynweekday;
    delete stripped.byyearday;
    if (parsed.options.freq === Frequency.HOURLY) delete stripped.byhour;
  }
  const rule = new RRule({
    ...ruleOptions,
    dtstart,
    // COUNT/UNTIL are applied after valid-occurrence generation.
    count: null,
    until: null,
    tzid: null,
  });

  const dates: Date[] = [];
  const gapCapPeriods =
    plan !== null && floatingStopMs === null
      ? steppedCyclePeriods(parsed, plan) + 1
      : null;
  let hitLimit = false;
  let exhausted = false;
  let stoppedEarly = false;
  let matchedCount = 0;
  let unmatchedPeriods = 0;
  let lastPeriodId: number | null = null;
  let currentPeriodMatched = false;
  let currentPeriodCountedUnmatched = false;
  let generatedSeen = 0;
  let seedEqualSeen = 0;
  // Lazily computed wall-clock carrier of `after` for the stop model's
  // pre-window fast path, plus the model application shared by the
  // plan and non-plan branches below.
  let wallAfterMs: number | null = null;
  const unseededStopModelSafe = generationOrderSafe;
  const modelStopCandidate = (date: Date): boolean => {
    if (!stopState) return false;
    if (stopState.afterMs !== null) {
      if (wallAfterMs === null) {
        wallAfterMs = floatingFromWall(
          wallDateTimeInZone(stopState.afterMs, parsed.timezone),
        ).getTime();
      }
      if (isProvablyAtOrBeforeAfter(date.getTime(), wallAfterMs)) {
        return modelStopAwarePreWindowCandidate(stopState);
      }
    }
    const instantMs = toInstant(
      resolveOccurrence(date, 0, parsed).instantIso,
    ).epochMilliseconds;
    return modelStopAwareCandidate(stopState, instantMs);
  };
  const stepCandidate = (date: Date, index: number): boolean => {
    if (seed) {
      // Candidates already consumed before this segment (skipped span
      // or previous segment) are dropped without counting toward the
      // segment limit, the stop model, or the emitted list. Returning
      // before period tracking is safe: the drop point's period was
      // already matched by the earlier enumeration, so at worst the
      // cycle-exhaustion allowance is spent one period later.
      const candidateMs = date.getTime();
      if (candidateMs < seed.dropBeforeMs) return true;
      if (candidateMs === seed.dropBeforeMs) {
        seedEqualSeen += 1;
        if (seedEqualSeen <= seed.dropEqualAlready) return true;
      }
    }
    if (plan !== null) {
      // The stripped rule yields every stepped candidate (a superset of
      // the matched set). Apply the plan's filters here, and evaluate
      // the floating stop and the cycle exhaustion bound on every
      // stepped candidate, matched or not, so periods whose filters
      // never pass cannot walk the iterator toward year 9999.
      if (matchedCount >= limit) {
        hitLimit = true;
        stoppedEarly = true;
        return false;
      }
      const periodId = Math.floor(date.getTime() / plan.periodMs);
      if (periodId !== lastPeriodId) {
        lastPeriodId = periodId;
        currentPeriodMatched = false;
        currentPeriodCountedUnmatched = false;
      }
      const candidateMs = date.getTime();
      const isDtstartCandidate = candidateMs === dtstart.getTime();
      // A DTSTART-equal candidate generated after other candidates
      // (unsorted-expansion quirks) invalidates the stop-aware model's
      // DTSTART-first assumption; disable it rather than approximate.
      if (
        stopState &&
        seed === null &&
        isDtstartCandidate &&
        generatedSeen > 0
      ) {
        stopState.disabled = true;
      }
      const firstGenerated = generatedSeen === 0;
      generatedSeen += 1;
      let stopTriggered = false;
      if (steppedCandidateMatches(date, plan)) {
        dates.push(date);
        matchedCount += 1;
        currentPeriodMatched = true;
        unmatchedPeriods = 0;
        if (
          stopState &&
          (seed !== null || !(isDtstartCandidate && firstGenerated))
        ) {
          stopTriggered = modelStopCandidate(date);
        }
      } else if (!currentPeriodMatched && !currentPeriodCountedUnmatched) {
        currentPeriodCountedUnmatched = true;
        unmatchedPeriods += 1;
      }
      // Stop after pushing this candidate: a matched candidate past the
      // cutoff is kept as the clamp sentinel described in recurrenceCalendar.
      if (floatingStopMs !== null && date.getTime() > floatingStopMs) {
        stoppedEarly = true;
        return false;
      }
      if (stopTriggered) {
        stoppedEarly = true;
        exhausted =
          stopState !== null && stopAwareCountReached(stopState);
        return false;
      }
      if (gapCapPeriods !== null && unmatchedPeriods > gapCapPeriods) {
        // Exceeding the L+1 unmatched-period allowance proves no later
        // period can match (see the cycle argument in recurrencePlan) — exhaustion,
        // not truncation, so `hitLimit` stays false and no retry follows.
        exhausted = true;
        stoppedEarly = true;
        return false;
      }
      return true;
    }
    if (seed) {
      // Seeded segments limit by kept candidates, not by the rrule
      // callback index (which also counts seed-dropped candidates at
      // the segment head).
      if (matchedCount >= limit) {
        hitLimit = true;
        stoppedEarly = true;
        return false;
      }
    } else if (index >= limit) {
      hitLimit = true;
      stoppedEarly = true;
      return false;
    }
    dates.push(date);
    matchedCount += 1;
    // Stop shortly past the window end (keeping this first date past the
    // cutoff as the clamp sentinel described in recurrenceCalendar) rather than walking
    // `limit` occurrences into the future.
    if (floatingStopMs !== null && date.getTime() > floatingStopMs) {
      stoppedEarly = true;
      return false;
    }
    // Stop-aware model for the non-plan branch. Seeded segments have
    // always modelled every kept candidate (their seed accounting
    // already placed DTSTART/skipped candidates correctly). Unseeded
    // generation now models too — gated on chronological generation
    // order (see stopModelGenerationOrderSafe) and on the same
    // runtime DTSTART-late detection as the plan branch — so a sparse
    // plan-null rule (e.g. DAILY;BYWEEKNO=20;BYDAY=MO, whose plan is
    // null) stops as soon as the requested COUNT/output prefix is
    // generated instead of enumerating to the matched limit (which
    // for an `after` query meant walking rrule through thousands of
    // years of periods to fill a heuristic cap, then resolving every
    // candidate in the collect loop).
    if (stopState && (seed !== null || unseededStopModelSafe)) {
      const candidateMs = date.getTime();
      const isDtstartCandidate = candidateMs === dtstart.getTime();
      if (
        seed === null &&
        isDtstartCandidate &&
        generatedSeen > 0
      ) {
        stopState.disabled = true;
      }
      const firstGenerated = generatedSeen === 0;
      generatedSeen += 1;
      if (
        !stopState.disabled &&
        (seed !== null || !(isDtstartCandidate && firstGenerated))
      ) {
        if (modelStopCandidate(date)) {
          stoppedEarly = true;
          exhausted = stopAwareCountReached(stopState);
          return false;
        }
      }
    } else {
      generatedSeen += 1;
    }
    return true;
  };

  const explicitExpansions =
    plan !== null && floatingStopMs === null
      ? resolvedExpansionOptions(parsed)
      : null;
  if (plan !== null && floatingStopMs === null && explicitExpansions !== null) {
    // Segmented fallback: rrule's `.all()` retains every yielded
    // candidate internally for the whole run, so a long no-stop scan
    // would accumulate millions of Dates. Run the stripped rule in
    // chunks of at most STEP_CHUNK_CANDIDATES accepted candidates,
    // restarting each chunk at the floor of the first unprocessed
    // period (a stepped-grid boundary, so later chunks generate the
    // same periods in the same order) with expansion defaults made
    // explicit. Chunk boundaries are only taken between periods, so
    // no period is split or skipped.
    const planPeriodMs = plan.periodMs;
    let chunkStartMs = dtstart.getTime();
    for (;;) {
      const chunkRule = new RRule({
        ...ruleOptions,
        ...explicitExpansions,
        dtstart: new Date(chunkStartMs),
        count: null,
        until: null,
        tzid: null,
      });
      let chunkCandidates = 0;
      let boundary = false;
      let nextChunkStartMs = chunkStartMs;
      chunkRule.all((date, index) => {
        if (lastPeriodId !== null && chunkCandidates >= STEP_CHUNK_CANDIDATES) {
          const periodId = Math.floor(date.getTime() / planPeriodMs);
          if (periodId !== lastPeriodId) {
            boundary = true;
            nextChunkStartMs = periodId * planPeriodMs;
            return false;
          }
        }
        const cont = stepCandidate(date, index);
        if (cont) chunkCandidates += 1;
        return cont;
      });
      if (!boundary) break;
      chunkStartMs = nextChunkStartMs;
    }
  } else {
    rule.all(stepCandidate);
  }
  // The iterator ran to its natural end without a limit/stop
  // intervention: no further base dates exist.
  if (!stoppedEarly) exhausted = true;

  // RFC 5545: DTSTART is the first instance even when it does not match the
  // BY* filters. COUNT includes it. Seeded segments already accounted
  // for the original DTSTART in their seed, and their own dtstart is a
  // restart point, not a series member to insert.
  if (
    seed === null &&
    !dates.some((d) => d.getTime() === dtstart.getTime())
  ) {
    dates.unshift(dtstart);
  }
  return { dates, hitLimit, exhausted };
}
