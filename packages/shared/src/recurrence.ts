/**
 * Recurrence engine (§3).
 *
 * Design:
 *  - `rrule` generates FLOATING local datetimes from `dtstart_local`. It is
 *    never given a `tzid` (rrule's tzid handling is explicitly forbidden by
 *    the plan).
 *  - Every generated wall time is resolved exactly once through
 *    `resolveWallTime` (Temporal, `compatible`), which owns the DST rules.
 *  - COUNT and UNTIL are mutually exclusive. COUNT includes DTSTART and counts
 *    valid occurrences (including clamped month-end occurrences).
 *  - A nonexistent wall time can resolve onto the next real occurrence
 *    (NY gap 02:30 -> 03:30 EDT; the Apia-skipped 2011-12-30). When two
 *    *consecutive* generated candidates share an instant, only the first
 *    is emitted; the duplicate still consumes its index and COUNT.
 *    Deciding on the raw preceding candidate (before UNTIL/`upTo`/`after`
 *    filtering) keeps the window property: `upTo`-filtered equals
 *    unbounded-filtered.
 *  - Invalid dates are skipped by default. `clamp_policy = 'last-day'` fills
 *    only the months/years where the requested day does not exist, with the
 *    last day of that month. For a DTSTART on the last day of a month this is
 *    equivalent to the plan's `BYMONTHDAY=-1` formulation.
 *
 * Advancement anchors:
 *  - schedule mode: the next occurrence is strictly after the SCHEDULED
 *    occurrence. When a completion instant is supplied (completing an overdue
 *    routine) the grid is anchored on max(occurrence, completed_at) instead,
 *    so already-passed boundaries are skipped without drifting off the RRULE.
 *    The scheduler itself never advances an uncompleted boundary.
 *  - completion mode: anchor = max(completed_at, occurrence_instant); the next
 *    occurrence is the first valid occurrence strictly after that anchor.
 *    Completion mode never creates `missed` rows. Completing early therefore
 *    still advances from the scheduled instant, and completing late skips all
 *    boundaries already passed.
 *
 * All exported advancement functions below are pure; persistence and delivery
 * are the scheduler's job.
 */

import type { Temporal } from "@js-temporal/polyfill";
import { maxInstant, toInstant, type InstantInput } from "./time.js";
import { parseInput } from "./recurrenceParse.js";
import {
  DEFAULT_SCAN,
  MAX_SCAN,
  collectOccurrences,
  estimateBaseLimit,
} from "./recurrenceCollect.js";
import type {
  GenerateOptions,
  Occurrence,
  RecurrenceInput,
  RecurrenceMode,
} from "./recurrenceTypes.js";

export { assertValidRecurrence } from "./recurrenceParse.js";
export type {
  ClampPolicy,
  GenerateOptions,
  Occurrence,
  RecurrenceInput,
  RecurrenceMode,
} from "./recurrenceTypes.js";

/**
 * Generate valid occurrences, optionally only those strictly after an
 * instant and at or before `options.upTo`. Returns at most
 * `options.limit` (default 100).
 */
export function generateOccurrences(
  input: RecurrenceInput,
  options: GenerateOptions = {},
): Occurrence[] {
  const parsed = parseInput(input);
  const limit = Math.max(0, Math.floor(options.limit ?? 100));
  if (limit === 0) return [];

  let maxScan = Math.max(
    1,
    Math.min(
      MAX_SCAN,
      Math.floor(options.maxScan ?? DEFAULT_SCAN),
    ),
  );
  if (parsed.count !== null) {
    // Invalid dates are skipped/clamped; allow a few rule steps per counted
    // occurrence (yearly Feb 29 needs up to four).
    maxScan = Math.max(maxScan, Math.min(MAX_SCAN, parsed.count * 4 + 100));
  }

  const afterMs = options.after
    ? toInstant(options.after).epochMilliseconds
    : null;
  const upToMs =
    options.upTo != null ? toInstant(options.upTo).epochMilliseconds : null;
  // An empty (after, upTo] window can contain no occurrence.
  if (afterMs !== null && upToMs !== null && upToMs <= afterMs) return [];
  // `limit` is the output bound. Collecting up to COUNT as well makes a valid
  // but huge COUNT (the API accepts any positive integer) scan the full 50k
  // safety cap just to return the first occurrence.
  const stopAt = limit;

  let baseLimit: number;
  if (afterMs === null) {
    baseLimit = Math.min(maxScan, Math.max(50, stopAt * 4 + 50));
  } else {
    baseLimit = Math.min(maxScan, estimateBaseLimit(parsed, afterMs, limit));
  }

  let collected = collectOccurrences(
    parsed,
    maxScan,
    baseLimit,
    stopAt,
    afterMs,
    upToMs,
  );
  let occurrences = collected.occurrences;

  // The heuristic can undershoot for sparse rules (e.g. Feb 29). Retry once
  // with the full safety cap rather than return a false "series ended". The
  // retry is also bounded: an `upTo` cutoff still stops base generation at
  // the window end, and a window that already filled `limit` never retries.
  // A proven-exhausted generation (impossibility proof or the L+1-period
  // Gregorian-cycle bound in collectBaseDates) enumerates every match the
  // series can ever produce, so retrying it with a larger matched limit
  // could only rescan the same bound — never retry those. Likewise never
  // retry a COUNT-satisfied collect: occurrences.length < limit then only
  // means COUNT < limit, and recollecting at maxScan would rescan the same
  // COUNT prefix (the transformed DAILY/HOURLY path usually already stops
  // via its stop-aware model and reports exhausted). UNTIL series have no
  // COUNT, so countSatisfied is false and their retry logic is unchanged.
  const undershot =
    !collected.exhausted &&
    !collected.countSatisfied &&
    baseLimit < maxScan &&
    ((afterMs !== null && occurrences.length === 0) ||
      (collected.hitBaseLimit && occurrences.length < limit));
  if (undershot) {
    occurrences = collectOccurrences(
      parsed,
      maxScan,
      maxScan,
      stopAt,
      afterMs,
      upToMs,
    ).occurrences;
  }

  return occurrences.slice(0, limit);
}

export function listOccurrences(
  input: RecurrenceInput,
  limit = 100,
): Occurrence[] {
  return generateOccurrences(input, { limit });
}

/** First valid occurrence strictly after `afterInstant`, or null. */
export function nextOccurrenceAfter(
  input: RecurrenceInput,
  afterInstant: InstantInput,
  maxScan = DEFAULT_SCAN,
): Occurrence | null {
  return (
    generateOccurrences(input, {
      after: afterInstant,
      limit: 1,
      maxScan,
    })[0] ?? null
  );
}

// ---------------------------------------------------------------------------
// Schedule vs completion anchors (pure)
// ---------------------------------------------------------------------------

/** completion anchor = max(completed_at, scheduled occurrence instant). */
export function completionAnchor(
  completedAt: InstantInput,
  occurrenceInstant: InstantInput,
): Temporal.Instant {
  return maxInstant(completedAt, occurrenceInstant);
}

/**
 * Schedule mode: advance from the scheduled occurrence. When `completedAt` is
 * supplied (completing an overdue routine), anchor on
 * `max(occurrence, completedAt)` instead, so the next occurrence is the first
 * one after the completion while the RRULE grid stays fixed (daily 09:00 ->
 * tomorrow 09:00, weekly Thursday -> next Thursday). Callers that consume an
 * uncompleted boundary (snooze, exception resolution) omit it.
 */
export function nextScheduledOccurrence(
  input: RecurrenceInput,
  occurrenceInstant: InstantInput,
  completedAt?: InstantInput | null,
): Occurrence | null {
  const anchor =
    completedAt == null
      ? occurrenceInstant
      : completionAnchor(completedAt, occurrenceInstant);
  return nextOccurrenceAfter(input, anchor);
}

/**
 * Completion mode: advance from max(completed_at, occurrence_instant).
 * No missed rows are ever produced in this mode.
 */
export function nextCompletionOccurrence(
  input: RecurrenceInput,
  occurrenceInstant: InstantInput,
  completedAt: InstantInput,
): Occurrence | null {
  return nextOccurrenceAfter(
    input,
    completionAnchor(completedAt, occurrenceInstant),
  );
}

export interface AdvanceParams {
  mode: RecurrenceMode;
  occurrenceInstant: InstantInput;
  /**
   * Required for completion mode. Optional schedule-mode anchor when
   * completing an overdue occurrence; omitted when consuming a boundary.
   */
  completedAt?: InstantInput | null;
}

/**
 * Pure mode-aware advance used by the scheduler and completion endpoint.
 * Returns null when the series has ended (UNTIL/COUNT exhausted).
 */
export function nextOccurrenceForMode(
  input: RecurrenceInput,
  params: AdvanceParams,
): Occurrence | null {
  if (params.mode === "schedule") {
    return nextScheduledOccurrence(
      input,
      params.occurrenceInstant,
      params.completedAt ?? null,
    );
  }
  if (params.completedAt == null) {
    throw new RangeError("completedAt is required for completion mode");
  }
  return nextCompletionOccurrence(
    input,
    params.occurrenceInstant,
    params.completedAt,
  );
}
