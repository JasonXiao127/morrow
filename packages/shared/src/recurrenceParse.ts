/**
 * Recurrence rule parsing and validation.
 */
// rrule's published main is CommonJS. Node's ESM loader does not synthesize
// its named exports, so use the default (module.exports) object at runtime.
import rrule from "rrule";
import type { Options } from "rrule";
import { Temporal } from "@js-temporal/polyfill";
import {
  DEFAULT_ALL_DAY_REMINDER_TIME,
  isUtcIso,
  isWallDate,
  isWallDateTime,
  isValidTimeZone,
  normalizeWallDate,
  normalizeWallDateTime,
  normalizeWallTime,
  resolveWallTime,
  toInstant,
  toUtcIso,
} from "./time.js";
import type {
  ParsedRecurrence,
  ParsedUntil,
  RecurrenceInput,
} from "./recurrenceTypes.js";
const { Frequency, RRule } = rrule;

// ---------------------------------------------------------------------------
// Parsing / validation
// ---------------------------------------------------------------------------

function requireCount(value: number | string): number {
  const count = typeof value === "string" ? Number(value) : value;
  if (!Number.isInteger(count) || count < 1) {
    throw new RangeError("COUNT must be a positive integer");
  }
  return count;
}

const WEEKDAY_TOKEN = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/i;
const WEEKDAY_NAMES = new Set(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);

/**
 * rrule accepts an unknown BYDAY token and stores `null`, and an ordinal
 * prefix on an unknown token throws a raw TypeError. Either way an armed
 * series is persisted without a next occurrence. Validate the token before
 * the parser sees it so the API returns a real domain error.
 */
function validateBydayToken(value: string): void {
  const tokens = value.split(",").map((token) => token.trim());
  if (tokens.length === 0 || tokens.some((token) => token === "")) {
    throw new RangeError(
      "BYDAY must use weekday tokens such as MO,TU,WE,TH,FR,SA,SU",
    );
  }
  for (const token of tokens) {
    const match = WEEKDAY_TOKEN.exec(token);
    if (!match) {
      throw new RangeError(
        "BYDAY must use weekday tokens such as MO,TU,WE,TH,FR,SA,SU",
      );
    }
    const ordinal = match[1];
    if (ordinal !== undefined) {
      const n = Number(ordinal);
      if (!Number.isInteger(n) || n === 0 || Math.abs(n) > 53) {
        throw new RangeError("BYDAY ordinal must be between -53 and 53");
      }
    }
  }
}

function validateNumericOption(
  value: unknown,
  label: string,
  min: number,
  max: number,
  allowZero: boolean,
): void {
  if (value === undefined || value === null) return;
  const values = Array.isArray(value) ? value : [value];
  for (const entry of values) {
    if (
      typeof entry !== "number" ||
      !Number.isInteger(entry) ||
      entry < min ||
      entry > max ||
      (!allowZero && entry === 0)
    ) {
      const range = allowZero
        ? `${min} and ${max}`
        : `${min} and ${max}, and not 0`;
      throw new RangeError(`${label} must be between ${range}`);
    }
  }
}

/**
 * `RRule.parseString` represents WKST as a `Weekday` object
 * (`{ weekday: 6, n: undefined }`), not the numeric weekday the numeric
 * validator (and rrule's own Options type) expect. Unwrap Weekday-like
 * objects to their numeric weekday before validation so inline `WKST=MO`
 * rules validate; a weekday outside 0..6 still fails validation below.
 */
export function unwrapWeekdayValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unwrapWeekdayValue);
  if (value !== null && typeof value === "object") {
    const weekday = (value as { weekday?: unknown }).weekday;
    if (typeof weekday === "number") return weekday;
  }
  return value;
}

function normalizeWkstOption(options: Partial<Options>): void {
  if (options.wkst === undefined || options.wkst === null) return;
  options.wkst = unwrapWeekdayValue(options.wkst) as Partial<Options>["wkst"];
}

/**
 * Post-parse guard for anything the library tolerated but cannot schedule.
 * The raw token checks catch the common cases with a precise message; this
 * catches unusual spellings and future parser changes.
 */
function validateParsedOptions(options: Partial<Options>): void {
  const byweekday = options.byweekday as unknown;
  if (byweekday !== undefined && byweekday !== null) {
    const entries = Array.isArray(byweekday) ? byweekday : [byweekday];
    if (entries.length === 0) {
      throw new RangeError(
        "BYDAY must use weekday tokens such as MO,TU,WE,TH,FR,SA,SU",
      );
    }
    for (const entry of entries) {
      const record = entry as { weekday?: unknown; n?: unknown } | null;
      const weekday =
        typeof entry === "number" ? entry : (record?.weekday ?? null);
      if (
        typeof weekday !== "number" ||
        !Number.isInteger(weekday) ||
        weekday < 0 ||
        weekday > 6
      ) {
        throw new RangeError(
          "BYDAY must use weekday tokens such as MO,TU,WE,TH,FR,SA,SU",
        );
      }
      const ordinal = record?.n;
      if (
        ordinal !== undefined &&
        (typeof ordinal !== "number" ||
          !Number.isInteger(ordinal) ||
          ordinal === 0 ||
          Math.abs(ordinal) > 53)
      ) {
        throw new RangeError("BYDAY ordinal must be between -53 and 53");
      }
    }
  }
  validateNumericOption(options.bymonth, "BYMONTH", 1, 12, true);
  validateNumericOption(options.bymonthday, "BYMONTHDAY", -31, 31, false);
  validateNumericOption(options.byyearday, "BYYEARDAY", -366, 366, false);
  validateNumericOption(options.byweekno, "BYWEEKNO", -53, 53, false);
  validateNumericOption(options.byhour, "BYHOUR", 0, 23, true);
  validateNumericOption(options.byminute, "BYMINUTE", 0, 59, true);
  validateNumericOption(options.bysecond, "BYSECOND", 0, 59, true);
  validateNumericOption(options.bysetpos, "BYSETPOS", -366, 366, false);
  validateNumericOption(options.wkst, "WKST", 0, 6, true);
}

function parseUntilToken(raw: string): ParsedUntil {
  const token = raw.trim();
  let m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(token);
  if (m) {
    const [, y, mo, d, h, mi, s] = m;
    return {
      kind: "utc",
      value: toUtcIso(Temporal.Instant.from(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`)),
    };
  }
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(token);
  if (m) {
    const [, y, mo, d, h, mi, s] = m;
    const wall = `${y}-${mo}-${d}T${h}:${mi}:${s}`;
    if (!isWallDateTime(wall)) throw new RangeError(`invalid UNTIL: ${raw}`);
    return { kind: "local", value: wall };
  }
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(token);
  if (m) {
    const [, y, mo, d] = m;
    const date = `${y}-${mo}-${d}`;
    if (!isWallDate(date)) throw new RangeError(`invalid UNTIL: ${raw}`);
    // Date-only UNTIL is inclusive of the whole local day.
    return { kind: "local", value: `${date}T23:59:59` };
  }
  if (isUtcIso(token)) return { kind: "utc", value: toUtcIso(token) };
  if (isWallDateTime(token)) {
    return { kind: "local", value: normalizeWallDateTime(token) };
  }
  if (isWallDate(token)) {
    return { kind: "local", value: `${normalizeWallDate(token)}T23:59:59` };
  }
  throw new RangeError(`invalid UNTIL value: ${raw}`);
}

function normalizeLocalUntil(value: string): ParsedUntil {
  if (isWallDate(value)) {
    return { kind: "local", value: `${normalizeWallDate(value)}T23:59:59` };
  }
  if (isWallDateTime(value)) {
    return { kind: "local", value: normalizeWallDateTime(value) };
  }
  // Be forgiving when a caller puts a UTC instant in a local until field.
  if (isUtcIso(value)) return { kind: "utc", value: toUtcIso(value) };
  throw new RangeError("untilLocal must be a wall date/datetime or UTC ISO");
}

function parseRuleText(text: string): {
  options: Partial<Options>;
  count: number | null;
  until: ParsedUntil | null;
} {
  const normalized = text.trim().replace(/^RRULE:/i, "");
  if (!normalized) throw new RangeError("rrule is required");
  if (/[\r\n]/.test(normalized)) {
    throw new RangeError("rrule must be a single line");
  }
  if (/\b(DTSTART|EXDATE|RDATE|TZID)\b/i.test(normalized)) {
    throw new RangeError(
      "rrule must not contain DTSTART/EXDATE/RDATE/TZID; pass dtstartLocal and timezone separately",
    );
  }

  let count: number | null = null;
  let until: ParsedUntil | null = null;
  const kept: string[] = [];

  for (const part of normalized.split(";")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq <= 0) throw new RangeError(`invalid rrule part: ${part}`);
    const key = part.slice(0, eq).trim().toUpperCase();
    const value = part.slice(eq + 1).trim();
    if (key === "COUNT") {
      if (count !== null) throw new RangeError("duplicate COUNT");
      count = requireCount(value);
    } else if (key === "UNTIL") {
      if (until !== null) throw new RangeError("duplicate UNTIL");
      until = parseUntilToken(value);
    } else {
      if (key === "BYDAY") validateBydayToken(value);
      if (key === "WKST" && !WEEKDAY_NAMES.has(value.toUpperCase())) {
        throw new RangeError(
          "WKST must use a weekday token such as MO,TU,WE,TH,FR,SA,SU",
        );
      }
      kept.push(`${key}=${value}`);
    }
  }

  if (count !== null && until !== null) {
    throw new RangeError("COUNT and UNTIL are mutually exclusive");
  }

  let options: Partial<Options>;
  try {
    options = RRule.parseString(kept.join(";")) as Partial<Options>;
  } catch (err) {
    throw new RangeError(
      `invalid rrule: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (options.freq === undefined || options.freq === null) {
    throw new RangeError("rrule must include FREQ");
  }
  // Sub-minute rules turn a single task into an unbounded catch-up/ delivery
  // workload. Hourly is the finest supported cadence.
  if (
    options.freq === Frequency.SECONDLY ||
    options.freq === Frequency.MINUTELY
  ) {
    throw new RangeError(
      "FREQ=SECONDLY and FREQ=MINUTELY are not supported; use HOURLY or coarser",
    );
  }
  normalizeWkstOption(options);
  validateParsedOptions(options);
  if (
    options.interval !== undefined &&
    (!Number.isInteger(options.interval) || options.interval < 1)
  ) {
    // rrule accepts INTERVAL=0 and then produces no occurrences, which would
    // persist an armed series that can never advance.
    throw new RangeError("INTERVAL must be a positive integer");
  }
  return { options, count, until };
}

export function parseInput(input: RecurrenceInput): ParsedRecurrence {
  if (!isValidTimeZone(input.timezone)) {
    throw new RangeError(`unknown timezone: ${input.timezone}`);
  }
  const parsed = parseRuleText(input.rrule);
  const options = { ...parsed.options };

  if (input.wkst != null && input.wkst !== "") {
    const wkst = input.wkst.trim().toUpperCase();
    const wkstOptions = RRule.parseString(`WKST=${wkst}`) as Partial<Options>;
    if (wkstOptions.wkst === undefined || wkstOptions.wkst === null) {
      throw new RangeError(`invalid WKST: ${input.wkst}`);
    }
    // Same Weekday-object unwrapping as the inline path, then range-check
    // so a parser change yielding an out-of-range weekday still rejects.
    const wkstValue = unwrapWeekdayValue(wkstOptions.wkst);
    validateNumericOption(wkstValue, "WKST", 0, 6, true);
    options.wkst = wkstValue as Partial<Options>["wkst"];
  }

  const allDay = input.allDay === true;
  let dtstart = normalizeWallDateTime(input.dtstartLocal);
  if (allDay && isWallDate(input.dtstartLocal)) {
    dtstart = `${normalizeWallDate(input.dtstartLocal)}T00:00:00`;
  }
  const reminderTime = normalizeWallTime(
    input.reminderTimeLocal ?? DEFAULT_ALL_DAY_REMINDER_TIME,
  );

  let count = parsed.count;
  if (input.count != null) count = requireCount(input.count);

  let until = parsed.until;
  const explicitUntil = [
    input.untilUtc ?? null,
    input.untilLocal ?? null,
    input.untilDate ?? null,
  ].filter((v): v is string => v !== null);
  if (explicitUntil.length > 1) {
    throw new RangeError(
      "untilUtc, untilLocal and untilDate are mutually exclusive",
    );
  }
  if (input.untilUtc != null) {
    if (!isUtcIso(input.untilUtc)) {
      throw new RangeError("untilUtc must be UTC ISO with fixed milliseconds");
    }
    until = { kind: "utc", value: toUtcIso(input.untilUtc) };
  } else if (input.untilLocal != null) {
    until = normalizeLocalUntil(input.untilLocal);
  } else if (input.untilDate != null) {
    if (!isWallDate(input.untilDate)) {
      throw new RangeError("untilDate must be YYYY-MM-DD");
    }
    until = { kind: "local", value: `${normalizeWallDate(input.untilDate)}T23:59:59` };
  }

  if (count !== null && until !== null) {
    throw new RangeError("COUNT and UNTIL are mutually exclusive");
  }

  if (until?.kind === "local" && until.value < dtstart) {
    throw new RangeError("UNTIL must not be before DTSTART");
  }
  if (until?.kind === "utc") {
    const startInstant = resolveWallTime(dtstart, input.timezone).instantIso;
    if (toInstant(until.value).epochMilliseconds < toInstant(startInstant).epochMilliseconds) {
      throw new RangeError("UNTIL must not be before DTSTART");
    }
  }

  return {
    options,
    dtstart,
    timezone: input.timezone,
    count,
    until,
    clampPolicy: input.clampPolicy ?? "skip",
    allDay,
    reminderTime,
  };
}

/**
 * Validate a recurrence definition without generating occurrences.
 * Useful at API boundaries and in zod refinements.
 */
export function assertValidRecurrence(input: RecurrenceInput): void {
  const parsed = parseInput(input);
  // The tasks.recurrence_count column and the REST schema cap at 100000. An
  // inline COUNT above that would pass the RFC parser but cannot be stored.
  if (parsed.count !== null && parsed.count > 100_000) {
    throw new RangeError("COUNT must be no greater than 100000");
  }
}
