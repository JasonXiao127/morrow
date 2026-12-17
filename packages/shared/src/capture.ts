/**
 * M1 deterministic capture parser (§5 `POST /api/capture/parse`, §11 M1).
 *
 * Pure function of (text, timezone, now): no network, no model, no secrets.
 * Handles the v0.1 capture surface:
 *
 *   - dates: `today`, `tonight` (21:00 unless an explicit time is given),
 *     `tomorrow`, `next week`, weekday names (`Fri`, `Friday`, `next Mon`,
 *     `last Fri`, `last Fri of the month`), ISO `YYYY-MM-DD`, month-name
 *     dates (`Dec 25`, `25 December 2026`), relative `in 2h` / `in 1h 30m` /
 *     `in 3 days`; negations (`not tomorrow`) never set a date
 *   - end-of-day deadlines: `EOD` / `end of day` (today, all-day; an
 *     adjacent explicit date binds instead — `Friday EOD` is Friday
 *     all-day, `Friday tonight` is Friday 21:00), the
 *     generalized `end of <date>` (`end of tomorrow`, `end of Friday`,
 *     `end of Dec 25`), and deadline-prefixed fragments (`by tomorrow`,
 *     `due today`, `before Friday` — the prefix token is consumed only
 *     when directly adjacent to the fragment). `midnight` with a
 *     `by`/`before` qualifier, next to a date, or bare (not `at midnight`,
 *     which keeps the time-only roll) is end-of-day all-day on that date
 *     (today when undated), never a past/tomorrow 00:00 time
 *   - times: `9am`, `9:30pm`, `14:00`, `at 9`, `noon`, `midnight`
 *   - recurrence: `everyday` / `daily` / `every day|week|month|year`,
 *     `every Mon` (→ `FREQ=WEEKLY;BYDAY=MO`), `every weekend`,
 *     `every other week`, `every N days|weeks|months|years`,
 *     `every month on the 1st`, optional `until <date>` bound
 *   - priorities `#p1`…`#p4` (p1 = most urgent = 4), lists `@name`,
 *     reminder offsets (`remind me 15m before`, `30 minutes before`)
 *
 * Date phrases are only harvested from the START zone (an optional leading
 * date/time sequence) or the END zone (a trailing sequence of
 * time/date/reminder fragments, in any order). Mid-sentence mentions such as
 * "about Friday movie" or "from Friday to Saturday" stay in the title. When
 * several zone phrases compete, precedence is explicit ISO/month-name dates
 * over relative named days over weekdays, and every matched zone phrase is
 * stripped from the title.
 *
 * End-zone peeling is partial-tolerant: up to two trailing plain-word tokens
 * (or a signed numeric offset such as `+02:00`) after a recognized fragment
 * do not poison the zone. Daypart (`morning`/`evening`/…) trailer tokens are
 * consumed (stripped, not applied); mapped TZ abbreviations (`EST`/`UTC`/…)
 * are consumed and applied as fixed offsets to a harvested time (see
 * `TZ_ABBREV_OFFSETS_MINUTES`); other trailing words and signed offsets stay
 * in the title. A malformed or blocked fragment nearest the trailer
 * (Feb 30, `25:00`, `about Friday`) still fails safe with no harvest.
 * Duplicate reminder offsets are all stripped; the first (leftmost) wins.
 *
 * Returns camelCase fields matching the PWA `ParsedCapture` shape plus a
 * 0–1 `confidence`. The HTTP route (and the capture-token writer) call this
 * same function; there is no second parser copy.
 */
import {
  addWallDays,
  isWallDate,
  resolveWallTime,
  todayKeyInTz,
} from "./time.js";

export interface CaptureResult {
  title: string;
  dueAt: string | null;
  dueDate: string | null;
  allDay: boolean;
  remindAt: string | null;
  reminderTimeLocal: string | null;
  /**
   * Minutes added to the due instant to derive the reminder (`-15` = fifteen
   * minutes before due), matching the task-create `remindOffsetMinutes`
   * field. `null` when the text carried no reminder-offset phrase.
   */
  remindOffsetMinutes: number | null;
  rrule: string | null;
  dtstartLocal: string | null;
  priority: number;
  listName: string | null;
  confidence: number;
}

const WEEKDAY_ALIASES: Array<{ names: string[]; idx: number; byday: string }> = [
  { names: ["sun", "sunday"], idx: 0, byday: "SU" },
  { names: ["mon", "monday"], idx: 1, byday: "MO" },
  { names: ["tue", "tues", "tuesday"], idx: 2, byday: "TU" },
  { names: ["wed", "wednesday"], idx: 3, byday: "WE" },
  { names: ["thu", "thur", "thurs", "thursday"], idx: 4, byday: "TH" },
  { names: ["fri", "friday"], idx: 5, byday: "FR" },
  { names: ["sat", "saturday"], idx: 6, byday: "SA" },
];

const WEEKDAY_PATTERN = "sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r?s?(?:day)?)?|fri(?:day)?|sat(?:urday)?";

const WEEKDAYS_RRULE = "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR";

const MONTH_SRC =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const MONTH_NUMBERS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const UNIT_SRC = "minutes?|mins?|hours?|hrs?|days?|weeks?|m|h|d|w";
const DURATION_SRC = `\\d{1,7}\\s*(?:${UNIT_SRC})`;
const ISO_DT_SRC = "\\d{4}-\\d{2}-\\d{2}T(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?Z?";
const ISO_DATE_SRC = "\\d{4}-\\d{2}-\\d{2}";
const MONTH1_SRC = `(?:${MONTH_SRC})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:\\s*,?\\s*\\d{4})?`;
const MONTH2_SRC = `\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTH_SRC})\\.?(?:\\s*,?\\s*\\d{4})?`;
const REL_IN_SRC = `in\\s+${DURATION_SRC}(?:\\s+${DURATION_SRC})?`;
const WEEKDAY_PHRASE_SRC = `(?:(?:next|last)\\s+)?(?:${WEEKDAY_PATTERN})`;
const LAST_WEEKDAY_OF_MONTH_SRC = `last\\s+(?:${WEEKDAY_PATTERN})\\s+of\\s+(?:the|this)\\s+month`;
/** End-of-day phrases meaning today (all-day); composites first. */
const EOD_PHRASE_SRC =
  "end\\s+of\\s+day(?:\\s+today)?|today\\s+eod|(?<![\\w'])eod(?:\\s+today)?";
/**
 * Date cores that can carry an adjacent EOD/tonight binder
 * (`Friday EOD`, `Dec 25 tonight`): the binder's date is the core's
 * date, not today. Instant/embedded-time cores are excluded — they
 * already carry their own moment.
 */
const CORE_DATE_SRC =
  `(?:${ISO_DATE_SRC}|${MONTH1_SRC}|${MONTH2_SRC}|tomorrow|today|next\\s+week` +
  `|${LAST_WEEKDAY_OF_MONTH_SRC}|${WEEKDAY_PHRASE_SRC})`;
const DATE_WITH_EOD_TONIGHT_SRC =
  `(?:${CORE_DATE_SRC}\\s+(?:eod(?:\\s+today)?|end\\s+of\\s+day(?:\\s+today)?|tonight))`;
const DATE_PHRASE_SRC =
  `(?:${ISO_DT_SRC}|${ISO_DATE_SRC}|${MONTH1_SRC}|${MONTH2_SRC}|${REL_IN_SRC}` +
  `|${DATE_WITH_EOD_TONIGHT_SRC}` +
  `|${EOD_PHRASE_SRC}|tonight|tomorrow|today|next\\s+week|${LAST_WEEKDAY_OF_MONTH_SRC}|${WEEKDAY_PHRASE_SRC})`;
const DATE_EOD_TONIGHT_RE = new RegExp(
  `^(${CORE_DATE_SRC})\\s+(eod(?:\\s+today)?|end\\s+of\\s+day(?:\\s+today)?|tonight)$`,
  "i",
);
const TIME_PHRASE_SRC =
  `(?:(?:at\\s+)?\\d{1,2}(?::\\d{2})?(?::\\d{2})?\\s*(?:am|pm)` +
  `|(?:at\\s+)?(?:[01]?\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?` +
  `|(?:at\\s+)?(?:noon|midnight)|at\\s+(?:1[0-2]|[1-9]))`;
const REMINDER_PHRASE_SRC =
  `(?:remind\\s+me\\s+)?${DURATION_SRC}(?:\\s+${DURATION_SRC})?\\s+before`;

/** Words that turn a following date into title content, not a due date. */
const DATE_BLOCK_WORDS = new Set([
  "about",
  "between",
  "every",
  "from",
  "through",
  "to",
]);

/** Daypart qualifiers consumed (stripped) when trailing a zone fragment. */
const DAYPART_TOKENS = new Set(["morning", "afternoon", "evening", "night"]);

/**
 * Fixed UTC offsets (minutes) for the unambiguous TZ abbreviations the
 * grammar understands. When one follows a harvested time in the consumed
 * zone it is consumed and its offset applied: the wall time is read at
 * that fixed offset (`9am EST` in a UTC parse is 14:00Z; `9am PST` is
 * 17:00Z; `9am UTC` is 09:00Z). Fixed offsets only — no DST inference
 * from the abbreviation beyond the EST/EDT-style pairing already in the
 * token. Abbreviations outside this map are unknown grammar: they are
 * not consumed and stay in the title like any other trailing word.
 */
const TZ_ABBREV_OFFSETS_MINUTES: Record<string, number> = {
  utc: 0,
  gmt: 0,
  est: -300,
  edt: -240,
  cst: -360,
  cdt: -300,
  mst: -420,
  mdt: -360,
  pst: -480,
  pdt: -420,
};
const TZ_ABBREV_TOKENS = new Set(Object.keys(TZ_ABBREV_OFFSETS_MINUTES));

/** First mapped TZ offset among a peel's trailer tokens, if any. */
function tzOffsetMinutesFromTrailers(
  tokens: TrailerToken[],
): number | undefined {
  for (const token of tokens) {
    const offset = TZ_ABBREV_OFFSETS_MINUTES[token.text.toLowerCase()];
    if (offset !== undefined) return offset;
  }
  return undefined;
}

/** UTC instant for a wall date+time read at a fixed TZ offset. */
function instantFromWallWithOffset(
  dateWall: string,
  time: ClockTime,
  offsetMinutes: number,
): string {
  const [year, month, day] = dateWall.split("-").map(Number);
  const wall = new Date(0);
  wall.setUTCFullYear(year!, month! - 1, day!);
  wall.setUTCHours(time.hour, time.minute, time.second, 0);
  const ms = wall.getTime() - offsetMinutes * 60_000;
  return new Date(ms).toISOString();
}

/**
 * Words that may not serve as unrecognized trailing "junk" tokens: a date,
 * time, reminder, or recurrence keyword is grammar, not leftover title text,
 * so a fragment before it must not be harvested by partial tolerance.
 */
const TRAILING_KEYWORD_TOKENS = new Set([
  ...DATE_BLOCK_WORDS,
  "today", "tomorrow", "tonight", "eod", "midnight", "noon", "next", "last", "in", "on", "at",
  "before", "after", "remind", "me", "am", "pm", "week", "month", "year",
  "day", "minute", "hour", "daily", "everyday", "weekday", "weekdays",
  "weekend", "weekends",
  ...WEEKDAY_ALIASES.flatMap((day) => day.names),
  "jan", "january", "feb", "february", "mar", "march", "apr", "april",
  "may", "jun", "june", "jul", "july", "aug", "august", "sep", "sept",
  "september", "oct", "october", "nov", "november", "dec", "december",
]);

/**
 * Day-of-week for a local wall date (0=Sunday..6=Saturday). The calendar date
 * itself is timezone-independent once it has been resolved in the user's zone.
 */
function wallWeekday(dateWall: string): number {
  return new Date(`${dateWall}T00:00:00.000Z`).getUTCDay();
}

/** Snap a wall date forward to the next Monday-Friday date. */
function nextWeekdayWallDate(dateWall: string): string {
  let candidate = dateWall;
  for (let i = 0; i < 7; i += 1) {
    const weekday = wallWeekday(candidate);
    if (weekday !== 0 && weekday !== 6) return candidate;
    candidate = addWallDays(candidate, 1);
  }
  return candidate;
}

function weekdayIndex(name: string): { idx: number; byday: string } | null {
  const lower = name.toLowerCase();
  for (const day of WEEKDAY_ALIASES) {
    if (day.names.includes(lower)) return { idx: day.idx, byday: day.byday };
  }
  return null;
}

/** 0=Sunday..6=Saturday for the wall date in `tz`. */
function weekdayIndexInTz(now: Date, tz: string): number {
  try {
    const short = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short",
    }).format(now);
    const found = weekdayIndex(short);
    if (found) return found.idx;
  } catch {
    // fall through to UTC
  }
  return now.getUTCDay();
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

interface ClockTime {
  hour: number;
  minute: number;
  second: number;
}

function clockWall(time: ClockTime): string {
  return `${pad2(time.hour)}:${pad2(time.minute)}:${pad2(time.second)}`;
}

/** A harvested zone date phrase, with its precedence tier (1 = explicit). */
interface DateCandidate {
  tier: 1 | 2 | 3;
  dateWall: string | null;
  instantMs: number | null;
  embeddedTime: ClockTime | null;
  tonight: boolean;
  /** Position in the (mutating) haystack when peeled; smaller = further left. */
  order: number;
  sawTime: boolean;
  /**
   * Where a winning candidate came from: `anchor` = synthesized from the
   * recurrence phrase itself, `from` = the explicit `from <date>` start
   * of an until clause, undefined = a harvested zone phrase. Used only
   * to decide whether a suppressed (UNTIL-before-start) series may keep
   * its start as a one-off date.
   */
  source?: "anchor" | "from" | "zone";
}

interface ParseContext {
  now: Date;
  todayWall: string;
  todayIdx: number;
}

/**
 * Interpret a time phrase (`9am`, `14:00`, `noon`, `at 9`). Returns null for
 * malformed clocks (e.g. the one-digit minute in `9:5pm`), so the phrase is
 * left in the title untouched.
 */
function interpretTime(text: string): ClockTime | null {
  const phrase = text.trim().toLowerCase();
  const ampm =
    /^(?:at\s+)?(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(am|pm)$/.exec(phrase);
  if (ampm) {
    let hour = Number.parseInt(ampm[1] as string, 10);
    const minute = ampm[2] !== undefined ? Number.parseInt(ampm[2], 10) : 0;
    const second = ampm[3] !== undefined ? Number.parseInt(ampm[3], 10) : 0;
    if (hour < 1 || hour > 12 || minute > 59 || second > 59) return null;
    if ((ampm[4] as string) === "am") {
      if (hour === 12) hour = 0;
    } else if (hour !== 12) {
      hour += 12;
    }
    return { hour, minute, second };
  }
  const h24 =
    /^(?:at\s+)?([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(phrase);
  if (h24) {
    return {
      hour: Number.parseInt(h24[1] as string, 10),
      minute: Number.parseInt(h24[2] as string, 10),
      second: h24[3] !== undefined ? Number.parseInt(h24[3], 10) : 0,
    };
  }
  if (/^(?:at\s+)?noon$/.test(phrase)) return { hour: 12, minute: 0, second: 0 };
  if (/^(?:at\s+)?midnight$/.test(phrase)) {
    return { hour: 0, minute: 0, second: 0 };
  }
  // Bare `at <1-12>` with no meridiem: the hour as written, rolled
  // today/tomorrow by the time-only compose logic like any other clock.
  const bare = /^at\s+(1[0-2]|[1-9])$/.exec(phrase);
  if (bare) {
    return {
      hour: Number.parseInt(bare[1] as string, 10),
      minute: 0,
      second: 0,
    };
  }
  return null;
}

function unitKind(unit: string): "m" | "h" | "d" | "w" {
  if (unit === "m" || unit.startsWith("mi")) return "m";
  return unit[0] as "m" | "h" | "d" | "w";
}

interface DurationPart {
  n: number;
  kind: "m" | "h" | "d" | "w";
}

/** Parse a duration body (`1h 30m`, `3 days`) or return null if it has junk. */
function parseDurationParts(text: string): DurationPart[] | null {
  const partRe = new RegExp(`(\\d{1,7})\\s*(${UNIT_SRC})`, "gi");
  const parts: DurationPart[] = [];
  for (const match of text.matchAll(partRe)) {
    parts.push({
      n: Number.parseInt(match[1] as string, 10),
      kind: unitKind((match[2] as string).toLowerCase()),
    });
  }
  if (parts.length === 0 || parts.length > 2) return null;
  if (text.replace(partRe, " ").trim() !== "") return null;
  return parts;
}

/**
 * Interpret a reminder-offset phrase (`remind me 15m before`, `30 minutes
 * before`, `1h 30m before`). Returns positive minutes-before-due, or null
 * when malformed or beyond the 30-day `remindOffsetMinutes` schema cap.
 */
function interpretReminder(text: string): number | null {
  const body = text
    .trim()
    .replace(/^remind\s+me\s+/i, "")
    .replace(/\s+before$/i, "");
  const parts = parseDurationParts(body);
  if (!parts) return null;
  const factor: Record<DurationPart["kind"], number> = {
    m: 1, h: 60, d: 1440, w: 10080,
  };
  if (parts.length === 2 && !(parts[0]?.kind === "h" && parts[1]?.kind === "m")) {
    return null;
  }
  const total = parts.reduce((sum, part) => sum + part.n * factor[part.kind], 0);
  if (!Number.isSafeInteger(total) || total < 1 || total > 43_200) return null;
  return total;
}

function resolveMonthDate(
  monthName: string,
  day: number,
  yearStr: string | undefined,
  todayWall: string,
): string | null {
  const month = MONTH_NUMBERS[monthName.slice(0, 3).toLowerCase()];
  if (month === undefined || day < 1 || day > 31) return null;
  const body = `${pad2(month)}-${pad2(day)}`;
  if (yearStr !== undefined) {
    const candidate = `${yearStr}-${body}`;
    return isWallDate(candidate) ? candidate : null;
  }
  const year = Number.parseInt(todayWall.slice(0, 4), 10);
  // No explicit year: scan forward to the next year in which the date exists
  // and is not past (Feb 29 lands on the next leap year). Bounded like
  // `firstMonthlyOnOrAfter`; dates that exist in no year (Feb 30, Apr 31)
  // still return null. An explicit year above never rolls.
  for (let offset = 0; offset < 12; offset += 1) {
    const candidate = `${year + offset}-${body}`;
    if (isWallDate(candidate) && candidate >= todayWall) return candidate;
  }
  return null;
}

/**
 * Interpret one matched date phrase. Returns null for syntactically matched
 * but invalid values (Feb 30, over-limit relative durations), which the
 * caller treats as "leave in the title, set no date".
 */
function interpretDatePhrase(
  text: string,
  ctx: ParseContext,
): Omit<DateCandidate, "order"> | null {
  const phrase = text.trim();
  const base: Omit<DateCandidate, "order"> = {
    tier: 2,
    dateWall: null,
    instantMs: null,
    embeddedTime: null,
    tonight: false,
    sawTime: false,
  };

  const isoDt =
    /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(Z)?$/i.exec(phrase);
  if (isoDt) {
    const candidate = `${isoDt[1]}-${isoDt[2]}-${isoDt[3]}`;
    if (!isWallDate(candidate)) return null;
    if (isoDt[7]) {
      const ms = Date.parse(
        `${candidate}T${isoDt[4]}:${isoDt[5]}:${isoDt[6] ?? "00"}Z`,
      );
      if (Number.isNaN(ms)) return null;
      return { ...base, tier: 1, instantMs: ms, sawTime: true };
    }
    return {
      ...base,
      tier: 1,
      dateWall: candidate,
      embeddedTime: {
        hour: Number.parseInt(isoDt[4] as string, 10),
        minute: Number.parseInt(isoDt[5] as string, 10),
        second: isoDt[6] !== undefined ? Number.parseInt(isoDt[6], 10) : 0,
      },
      sawTime: true,
    };
  }

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(phrase);
  if (iso) {
    const candidate = `${iso[1]}-${iso[2]}-${iso[3]}`;
    return isWallDate(candidate) ? { ...base, tier: 1, dateWall: candidate } : null;
  }

  const month1 = new RegExp(
    `^(${MONTH_SRC})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*,?\\s*(\\d{4}))?$`,
    "i",
  ).exec(phrase);
  if (month1) {
    const resolved = resolveMonthDate(
      month1[1] as string,
      Number.parseInt(month1[2] as string, 10),
      month1[3],
      ctx.todayWall,
    );
    return resolved ? { ...base, tier: 1, dateWall: resolved } : null;
  }

  const month2 = new RegExp(
    `^(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_SRC})\\.?(?:\\s*,?\\s*(\\d{4}))?$`,
    "i",
  ).exec(phrase);
  if (month2) {
    const resolved = resolveMonthDate(
      month2[2] as string,
      Number.parseInt(month2[1] as string, 10),
      month2[3],
      ctx.todayWall,
    );
    return resolved ? { ...base, tier: 1, dateWall: resolved } : null;
  }

  // Adjacent EOD/tonight binder on an explicit core date (`Friday
  // EOD`, `Friday tonight`, `Dec 25 EOD`): bind to the core's date
  // (tonight keeps its 21:00 default on that date), mirroring the
  // preceding-date binding `midnight` already uses. Bare EOD/tonight
  // below keeps meaning today.
  const composite = DATE_EOD_TONIGHT_RE.exec(phrase);
  if (composite) {
    const core = interpretDatePhrase(composite[1] as string, ctx);
    if (!core) return null;
    if (core.instantMs != null || core.embeddedTime) return core;
    return (composite[2] as string).toLowerCase().startsWith("tonight")
      ? { ...core, tonight: true }
      : { ...core, tonight: false };
  }

  const lower = phrase.toLowerCase().replace(/\s+/g, " ");
  if (/^(?:eod|end of day|today eod|eod today|end of day today)$/.test(lower)) {
    return { ...base, tier: 2, dateWall: ctx.todayWall };
  }
  if (lower === "tonight") {
    return { ...base, tier: 2, dateWall: ctx.todayWall, tonight: true };
  }
  if (lower === "tomorrow") {
    return { ...base, tier: 2, dateWall: addWallDays(ctx.todayWall, 1) };
  }
  if (lower === "today") {
    return { ...base, tier: 2, dateWall: ctx.todayWall };
  }
  if (lower === "next week") {
    return { ...base, tier: 2, dateWall: addWallDays(ctx.todayWall, 7) };
  }

  if (/^in\s+/i.test(phrase)) {
    const parts = parseDurationParts(phrase.replace(/^in\s+/i, ""));
    if (!parts) return null;
    const withinLimit = (part: DurationPart): boolean =>
      (part.kind === "m" && part.n <= 525_600) ||
      (part.kind === "h" && part.n <= 8_760) ||
      (part.kind === "d" && part.n <= 3_650) ||
      (part.kind === "w" && part.n <= 520);
    if (parts.length === 2) {
      // Compound relative durations are hour+minute only (`in 1h 30m`).
      if (!(parts[0]?.kind === "h" && parts[1]?.kind === "m")) return null;
      if (!parts.every(withinLimit)) return null;
      const ms =
        ctx.now.getTime() +
        ((parts[0] as DurationPart).n * 60 +
          (parts[1] as DurationPart).n) *
          60_000;
      return { ...base, tier: 2, instantMs: ms };
    }
    const part = parts[0] as DurationPart;
    if (part.n < 1 || !withinLimit(part)) return null;
    if (part.kind === "m" || part.kind === "h") {
      const ms =
        ctx.now.getTime() +
        (part.kind === "m" ? part.n * 60_000 : part.n * 3_600_000);
      return { ...base, tier: 2, instantMs: ms };
    }
    const days = part.kind === "d" ? part.n : part.n * 7;
    return { ...base, tier: 2, dateWall: addWallDays(ctx.todayWall, days) };
  }

  const lastOfMonth = new RegExp(
    `^last\\s+(${WEEKDAY_PATTERN})\\s+of\\s+(?:the|this)\\s+month$`,
    "i",
  ).exec(phrase);
  if (lastOfMonth) {
    const day = weekdayIndex(lastOfMonth[1] as string);
    if (!day) return null;
    return {
      ...base,
      tier: 3,
      dateWall: lastWeekdayOfMonthWall(ctx.todayWall, day.idx),
    };
  }

  const weekday = new RegExp(
    `^(?:(next|last)\\s+)?(${WEEKDAY_PATTERN})$`,
    "i",
  ).exec(phrase);
  if (weekday) {
    const day = weekdayIndex(weekday[2] as string);
    if (!day) return null;
    const modifier = (weekday[1] as string | undefined)?.toLowerCase();
    let delta: number;
    if (modifier === "last") {
      // Most recent past such weekday; the same weekday is a week ago.
      delta = -((ctx.todayIdx - day.idx + 7) % 7);
      if (delta === 0) delta = -7;
    } else if (modifier === "next") {
      // Days until that weekday (1–6), or a week when today is that weekday.
      delta = (day.idx - ctx.todayIdx + 7) % 7;
      if (delta === 0) delta = 7;
    } else {
      delta = (day.idx - ctx.todayIdx + 7) % 7;
    }
    return { ...base, tier: 3, dateWall: addWallDays(ctx.todayWall, delta) };
  }

  return null;
}

interface Span {
  index: number;
  length: number;
  text: string;
}

function findDateAtStart(haystack: string): Span | null {
  const re = new RegExp(`^[\\s,;]*(${DATE_PHRASE_SRC})(?![\\w'])`, "i");
  const m = re.exec(haystack);
  if (!m) return null;
  const text = m[1] as string;
  return { index: m[0].length - text.length, length: text.length, text };
}

function findDateAtEnd(haystack: string): Span | null {
  const re = new RegExp(`(?<![\\w])(${DATE_PHRASE_SRC})[\\s,;]*$`, "i");
  const m = re.exec(haystack);
  if (!m) return null;
  const text = m[1] as string;
  return { index: m.index, length: text.length, text };
}

function findTimeAtStart(haystack: string): Span | null {
  const re = new RegExp(`^[\\s,;]*(${TIME_PHRASE_SRC})(?![\\w'])`, "i");
  const m = re.exec(haystack);
  if (!m) return null;
  const text = m[1] as string;
  return { index: m[0].length - text.length, length: text.length, text };
}

function findTimeAtEnd(haystack: string): Span | null {
  // The `+`/`-`/word lookbehind keeps the tail of a signed numeric offset
  // (`+02:00`), `afternoon` (`noon`), or `Chat 9` (`at 9`) from being
  // misread as a clock time.
  const re = new RegExp(`(?<![\\w:+\\-])(${TIME_PHRASE_SRC})[\\s,;]*$`, "i");
  const m = re.exec(haystack);
  if (!m) return null;
  const text = m[1] as string;
  return { index: m.index, length: text.length, text };
}

function findReminderAtEnd(haystack: string): Span | null {
  const re = new RegExp(`(?<![\\w])(${REMINDER_PHRASE_SRC})[\\s,;]*$`, "i");
  const m = re.exec(haystack);
  if (!m) return null;
  const text = m[1] as string;
  return { index: m.index, length: text.length, text };
}

/** Leading reminder phrases must carry the explicit `remind me` prefix. */
function findReminderAtStart(haystack: string): Span | null {
  const re = new RegExp(
    `^[\\s,;]*((?:remind\\s+me\\s+)${DURATION_SRC}(?:\\s+${DURATION_SRC})?\\s+before)(?![\\w'])`,
    "i",
  );
  const m = re.exec(haystack);
  if (!m) return null;
  const text = m[1] as string;
  return { index: m[0].length - text.length, length: text.length, text };
}

/** A trailing word/offset token left over after an end-zone fragment. */
interface TrailerToken {
  text: string;
  index: number;
  /** Daypart/TZ-abbrev tokens are stripped with the fragment; others stay. */
  consumed: boolean;
}

function isConsumedTrailerToken(text: string): boolean {
  const lower = text.toLowerCase();
  return DAYPART_TOKENS.has(lower) || TZ_ABBREV_TOKENS.has(lower);
}

function isTrailingKeywordToken(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    TRAILING_KEYWORD_TOKENS.has(lower) ||
    (lower.endsWith("s") && TRAILING_KEYWORD_TOKENS.has(lower.slice(0, -1)))
  );
}

/** Signed numeric offset suffix (`+02:00`, `-05:00`), never a clock time. */
function isSignedOffsetToken(text: string): boolean {
  return /^[+-]\d{2}:\d{2}$/.test(text);
}

/**
 * Collect up to two trailing tokens after a would-be end-zone fragment.
 * Only plain words and signed offsets qualify — digit tokens (`25:00`,
 * `9:5pm`, `30`) and date/time/reminder keywords stop collection, so a
 * malformed time or a neighbouring fragment can never be skipped over.
 * Returns tokens in left-to-right order, or null when there is no trailer.
 */
function findTrailingJunkTokens(haystack: string): TrailerToken[] | null {
  const tokens: TrailerToken[] = [];
  let end = haystack.length;
  for (let i = 0; i < 2; i += 1) {
    const m = /([^\s,;]+)[\s,;]*$/.exec(haystack.slice(0, end));
    if (!m) break;
    const text = m[1] as string;
    const isWord = /^[A-Za-z][A-Za-z'-]*$/.test(text);
    if (!isWord && !isSignedOffsetToken(text)) break;
    if (isWord && isTrailingKeywordToken(text)) break;
    tokens.unshift({
      text,
      index: m.index,
      consumed: isWord && isConsumedTrailerToken(text),
    });
    end = m.index;
  }
  return tokens.length > 0 ? tokens : null;
}

interface EndFragmentPeel {
  kind: "reminder" | "date" | "time";
  span: Span;
  trailerTokens: TrailerToken[];
}

/**
 * Partial-tolerant end-zone fallback: the fragment immediately before a
 * trailing-junk segment (e.g. `tomorrow` in `… tomorrow morning`, `9am` in
 * `… 9am EST`). Validation (block words, interpretability) is left to the
 * caller, which breaks with no mutation when the fragment is unusable.
 */
function findEndFragmentBeforeTrailing(haystack: string): EndFragmentPeel | null {
  const trailerTokens = findTrailingJunkTokens(haystack);
  if (!trailerTokens) return null;
  const before = haystack.slice(0, trailerTokens[0]?.index);
  const reminder = findReminderAtEnd(before);
  if (reminder) return { kind: "reminder", span: reminder, trailerTokens };
  const date = findDateAtEnd(before);
  if (date) return { kind: "date", span: date, trailerTokens };
  const time = findTimeAtEnd(before);
  if (time) return { kind: "time", span: time, trailerTokens };
  return null;
}

const CONSUMED_TOKEN_SRC = [...DAYPART_TOKENS, ...TZ_ABBREV_TOKENS]
  .sort((a, b) => b.length - a.length)
  .join("|");

/** Leading daypart/TZ qualifier token, consumed only before a zone fragment. */
function findConsumedTokenAtStart(haystack: string): Span | null {
  const re = new RegExp(`^[\\s,;]*(${CONSUMED_TOKEN_SRC})(?![\\w'])`, "i");
  const m = re.exec(haystack);
  if (!m) return null;
  const text = m[1] as string;
  return { index: m[0].length - text.length, length: text.length, text };
}

/**
 * True when the word right before `index` makes the date title content.
 * The separator class includes `:` so a block word with a colon still
 * blocks (`about: Friday` sets no date), while a non-block word with a
 * colon does not (`call: Friday` still harvests).
 */
function precededByBlockWord(haystack: string, index: number): boolean {
  const m = /([A-Za-z]+)[\s,;:]*$/.exec(haystack.slice(0, index));
  if (!m) return false;
  return DATE_BLOCK_WORDS.has((m[1] as string).toLowerCase());
}

/** True when the phrase at `endIndex` opens a `X to Y` date range. */
function followedByRange(haystack: string, endIndex: number): boolean {
  const re = new RegExp(
    `^[\\s,;-]*(?:to|through)\\s+(?:${DATE_PHRASE_SRC})(?![\\w'])`,
    "i",
  );
  return re.test(haystack.slice(endIndex));
}

/** Deadline prefixes consumed with the zone fragment they qualify. */
const DEADLINE_TOKENS = new Set(["by", "due", "before"]);

/** The word token immediately before `index` (`by` in `… by tomorrow`). */
function tokenBeforeIndex(
  haystack: string,
  index: number,
): { text: string; index: number } | null {
  const m = /([A-Za-z]+)[\s,;]*$/.exec(haystack.slice(0, index));
  if (!m) return null;
  return { text: m[1] as string, index: m.index };
}

/** True when a trailing `before` belongs to a reminder (`15m before`). */
function isReminderBeforeToken(haystack: string, tokenIndex: number): boolean {
  const before = haystack.slice(0, tokenIndex);
  return (
    /\bme[\s,;]*$/i.test(before) ||
    /\d{1,7}\s*(?:minutes?|mins?|hours?|hrs?|days?|weeks?|m|h|d|w)[\s,;]*$/i.test(
      before,
    )
  );
}

function isDeadlineToken(
  haystack: string,
  token: { text: string; index: number },
): boolean {
  const lower = token.text.toLowerCase();
  if (!DEADLINE_TOKENS.has(lower)) return false;
  return lower !== "before" || !isReminderBeforeToken(haystack, token.index);
}

/**
 * Expand a trailing fragment span leftwards over an immediately adjacent
 * deadline prefix (`by tomorrow`, `due today`) and, for dates, an `end of`
 * prefix (`end of Friday`, `by end of Dec 25`). Adjacency is strict — only
 * whitespace/commas may intervene — so `Stand by me tomorrow` and
 * `due diligence tomorrow` keep their prefixes in the title.
 */
function expandTrailingPrefix(
  haystack: string,
  span: Span,
  includeEndOf: boolean,
): Span {
  let start = span.index;
  if (includeEndOf) {
    const endOf = /\bend\s+of[\s,;]*$/i.exec(haystack.slice(0, span.index));
    if (endOf) {
      start = endOf.index;
      const tok = tokenBeforeIndex(haystack, start);
      if (tok && isDeadlineToken(haystack, tok)) start = tok.index;
      return {
        index: start,
        length: span.index + span.length - start,
        text: haystack.slice(start, span.index + span.length),
      };
    }
  }
  const tok = tokenBeforeIndex(haystack, span.index);
  if (tok && isDeadlineToken(haystack, tok)) start = tok.index;
  return {
    index: start,
    length: span.index + span.length - start,
    text: haystack.slice(start, span.index + span.length),
  };
}

/** Leading deadline token (`by` / `due` / `before`). */
function findDeadlineTokenAtStart(haystack: string): Span | null {
  const re = new RegExp(`^[\\s,;]*(by|due|before)(?![\\w'])`, "i");
  const m = re.exec(haystack);
  if (!m) return null;
  const text = m[1] as string;
  return { index: m[0].length - text.length, length: text.length, text };
}

/** Leading `end of` token (generalized `end of <date>`). */
function findEndOfAtStart(haystack: string): Span | null {
  const re = new RegExp(`^[\\s,;]*(end\\s+of)(?![\\w'])`, "i");
  const m = re.exec(haystack);
  if (!m) return null;
  const text = m[1] as string;
  return { index: m[0].length - text.length, length: text.length, text };
}

/**
 * True when a zone fragment starts `haystack`, seeing through leading
 * deadline / `end of` prefix layers (`by end of tomorrow …`).
 */
function hasZoneFragmentAtStart(haystack: string): boolean {
  if (
    findReminderAtStart(haystack) ||
    findDateAtStart(haystack) ||
    findTimeAtStart(haystack)
  ) {
    return true;
  }
  const endOf = findEndOfAtStart(haystack);
  if (endOf && findDateAtStart(haystack.slice(endOf.index + endOf.length))) {
    return true;
  }
  const deadline = findDeadlineTokenAtStart(haystack);
  if (deadline) {
    return hasZoneFragmentAtStart(
      haystack.slice(deadline.index + deadline.length),
    );
  }
  return false;
}

interface MidnightDeadlinePeel {
  /** Removal span (includes any consumed deadline/date prefix). */
  span: Span;
  candidate: Omit<DateCandidate, "order">;
}

/**
 * Interpret a trailing `midnight` as an end-of-day deadline: all-day on
 * its adjacent date (today when undated), consuming a `by`/`before`
 * qualifier or an immediately preceding date phrase (`today midnight`,
 * `end of Friday midnight`). Returns null to keep the time-only behavior:
 * `at midnight` (documented time-only roll), a date carrying its own
 * instant/time, an unparseable adjacent date, or a date already harvested
 * to the right (`midnight tomorrow`).
 */
function midnightDeadlineTrailing(
  haystack: string,
  span: Span,
  ctx: ParseContext,
  harvestedCandidates: readonly DateCandidate[],
): MidnightDeadlinePeel | null {
  const tok = tokenBeforeIndex(haystack, span.index);
  const tokLower = tok?.text.toLowerCase() ?? "";
  if (tokLower === "at") return null;
  const end = span.index + span.length;
  if (tok && (tokLower === "by" || tokLower === "before") && isDeadlineToken(haystack, tok)) {
    return {
      span: {
        index: tok.index,
        length: end - tok.index,
        text: haystack.slice(tok.index, end),
      },
      candidate: {
        tier: 2,
        dateWall: ctx.todayWall,
        instantMs: null,
        embeddedTime: null,
        tonight: false,
        sawTime: false,
      },
    };
  }
  const dateSpan = findDateAtEnd(haystack.slice(0, span.index));
  if (dateSpan) {
    const interpreted = interpretDatePhrase(dateSpan.text, ctx);
    if (
      interpreted &&
      interpreted.dateWall &&
      !interpreted.embeddedTime &&
      (interpreted.instantMs === null || interpreted.instantMs === undefined)
    ) {
      const removal: Span = {
        index: dateSpan.index,
        length: end - dateSpan.index,
        text: haystack.slice(dateSpan.index, end),
      };
      return {
        span: expandTrailingPrefix(haystack, removal, true),
        candidate: { ...interpreted, tonight: false },
      };
    }
    return null;
  }
  // `midnight` immediately left of a date already peeled from the trailing
  // end (`Call midnight tomorrow`): bind to that date instead of emitting a
  // tomorrow 00:00 timed instant.
  const rightDate = [...harvestedCandidates]
    .filter(
      (candidate) =>
        candidate.order > span.index &&
        candidate.dateWall !== null &&
        candidate.embeddedTime === null &&
        candidate.instantMs === null,
    )
    .sort((a, b) => a.order - b.order)[0];
  if (rightDate) {
    return {
      span,
      candidate: { ...rightDate, tonight: false },
    };
  }
  if (harvestedCandidates.some((candidate) => candidate.dateWall !== null || candidate.instantMs !== null)) {
    return null;
  }
  return {
    span,
    candidate: {
      tier: 2,
      dateWall: ctx.todayWall,
      instantMs: null,
      embeddedTime: null,
      tonight: false,
      sawTime: false,
    },
  };
}

function removeSpan(haystack: string, index: number, length: number): string {
  if (index < 0 || length <= 0) return haystack;
  return haystack.slice(0, index) + " " + haystack.slice(index + length);
}

function removeMatch(haystack: string, match: RegExpExecArray): string {
  return removeSpan(haystack, match.index, match[0].length);
}

/**
 * Remove a peeled fragment plus any consumed (daypart/TZ) trailer tokens.
 * Unconsumed trailer tokens (generic words, signed offsets) stay in place.
 */
function removeSpanAndTrailerTokens(
  haystack: string,
  span: Span,
  trailerTokens: TrailerToken[],
): string {
  const spans: Span[] = [
    span,
    ...trailerTokens
      .filter((token) => token.consumed)
      .map((token) => ({ index: token.index, length: token.text.length, text: token.text })),
  ].sort((a, b) => a.index - b.index);
  let out = "";
  let cursor = 0;
  for (const part of spans) {
    out += haystack.slice(cursor, part.index) + " ";
    cursor = part.index + part.length;
  }
  return out + haystack.slice(cursor);
}

/**
 * Title from the residue `rest`, which is the original text minus every
 * harvested span (date/time/recurrence phrases and consumed `@list`/`#p1`
 * tokens) — i.e. the "stripped remainder". Chosen semantics when that
 * remainder is punctuation-only or empty:
 *   - non-empty punctuation-only remainder (`tomorrow !!!` → `!!!`) is
 *     used verbatim as the title, even though it is only punctuation;
 *   - empty remainder (bare-date input `tomorrow`, or `@home #p1` alone
 *     after its tokens were consumed) falls back to the verbatim
 *     original, so a bare fragment never yields an empty title.
 */
function cleanTitle(rest: string, fallback: string): string {
  const collapsed = rest.replace(/[\s,;]+/g, " ").trim();
  if (collapsed === "") return fallback;
  if (collapsed.replace(/[\s,;:.!\-]+/g, "") === "") return collapsed;
  // `:` is a zone separator (`EOD: submit report`, `Today: buy milk`).
  return collapsed.replace(/^[,;:\s]+|[,;:\s]+$/g, "");
}

/**
 * Last occurrence of weekday `idx` (0=Sunday) in today's wall month,
 * rolling forward month by month until the result is not in the past
 * (mirroring `resolveMonthDate`): on Dec 26, `last Friday of the month`
 * is Jan 2027's last Friday, not Dec 25. Plain `last Friday` keeps its
 * relative past semantics and does not use this helper.
 */
function lastWeekdayOfMonthWall(todayWall: string, idx: number): string {
  let year = Number.parseInt(todayWall.slice(0, 4), 10);
  let month = Number.parseInt(todayWall.slice(5, 7), 10);
  for (let i = 0; i < 24; i += 1) {
    const firstOfNextMonth =
      month === 12 ? `${year + 1}-01-01` : `${year}-${pad2(month + 1)}-01`;
    const lastDayWall = addWallDays(firstOfNextMonth, -1);
    const deltaBack = (wallWeekday(lastDayWall) - idx + 7) % 7;
    const candidate = addWallDays(lastDayWall, -deltaBack);
    if (candidate >= todayWall) return candidate;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  // Unreachable: next month's last weekday is always >= today.
  return todayWall;
}

/** First month (from today's month) whose `day` exists and is >= today. */
function firstMonthlyOnOrAfter(todayWall: string, day: number): string | null {
  let year = Number.parseInt(todayWall.slice(0, 4), 10);
  let month = Number.parseInt(todayWall.slice(5, 7), 10);
  for (let i = 0; i < 24; i += 1) {
    const candidate = `${year}-${pad2(month)}-${pad2(day)}`;
    if (isWallDate(candidate) && candidate >= todayWall) return candidate;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return null;
}

/**
 * True when `haystack` (the text before a negation match) consists
 * solely of leading-zone fragments — the negation sits inside the
 * consumed leading zone, not in arbitrary title text.
 */
function prefixIsLeadingZone(haystack: string): boolean {
  let rest = haystack;
  for (let i = 0; i < 12; i += 1) {
    rest = rest.replace(/^[\s,;]+/, "");
    if (rest === "") return true;
    const consumed = findConsumedTokenAtStart(rest);
    if (consumed) {
      const after = rest.slice(consumed.index + consumed.length);
      if (
        findReminderAtStart(after) ||
        findDateAtStart(after) ||
        findTimeAtStart(after)
      ) {
        rest = after;
        continue;
      }
    }
    const deadline = findDeadlineTokenAtStart(rest);
    if (deadline) {
      const after = rest.slice(deadline.index + deadline.length);
      if (hasZoneFragmentAtStart(after)) {
        rest = after;
        continue;
      }
    }
    const endOf = findEndOfAtStart(rest);
    if (endOf) {
      const after = rest.slice(endOf.index + endOf.length);
      if (findDateAtStart(after)) {
        rest = after;
        continue;
      }
    }
    const reminder = findReminderAtStart(rest);
    if (reminder) {
      rest = rest.slice(reminder.index + reminder.length);
      continue;
    }
    const date = findDateAtStart(rest);
    if (date) {
      if (followedByRange(rest, date.index + date.length)) return false;
      rest = rest.slice(date.index + date.length);
      continue;
    }
    const time = findTimeAtStart(rest);
    if (time) {
      rest = rest.slice(time.index + time.length);
      continue;
    }
    return false;
  }
  return rest.replace(/^[\s,;]+/, "") === "";
}

/**
 * True when `haystack` (the text after a negation match) consists
 * solely of trailing-zone fragments (anchored, or peeled before
 * trailing junk exactly as the trailing peel below does) — the
 * negation sits inside the consumed trailing zone, not in
 * arbitrary title text. Attached deadline/`end of`/negation layers
 * and consumed/unconsumed trailer tokens are cut with their
 * fragment, mirroring the real peel.
 */
function suffixIsTrailingZone(haystack: string): boolean {
  let work = haystack;
  for (let i = 0; i < 12; i += 1) {
    work = work.replace(/[\s,;]+$/, "");
    if (work === "") return true;
    let peel: EndFragmentPeel | null = null;
    const reminder = findReminderAtEnd(work);
    if (reminder) {
      peel = { kind: "reminder", span: reminder, trailerTokens: [] };
    } else {
      const date = findDateAtEnd(work);
      if (date) {
        peel = { kind: "date", span: date, trailerTokens: [] };
      } else {
        const time = findTimeAtEnd(work);
        peel = time
          ? { kind: "time", span: time, trailerTokens: [] }
          : findEndFragmentBeforeTrailing(work);
      }
    }
    if (!peel) return false;
    let start = peel.span.index;
    for (let layer = 0; layer < 4; layer += 1) {
      const before = work.slice(0, start);
      const endOf = /\bend\s+of[\s,;]*$/i.exec(before);
      if (endOf && peel.kind === "date") {
        start = endOf.index;
        continue;
      }
      const tok = tokenBeforeIndex(work, start);
      if (
        tok &&
        (isDeadlineToken(work, tok) ||
          /^(?:not|don['’]t|dont)$/i.test(tok.text))
      ) {
        start = tok.index;
        continue;
      }
      break;
    }
    work = work.slice(0, start);
  }
  return work.replace(/[\s,;]+$/, "") === "";
}

/**
 * True when expanding a trailing fragment span leftwards consumed a
 * deadline token (`by`/`due`/`before`, possibly before an `end of`
 * layer). `expandTrailingPrefix` only extends over an `end of`
 * layer and/or one deadline token (via `isDeadlineToken`, which
 * excludes a reminder's `before`), so a deadline token inside the
 * consumed prefix is exactly that expansion.
 */
function expansionConsumesDeadline(
  haystack: string,
  bareSpan: Span,
  expandedSpan: Span,
): boolean {
  if (expandedSpan.index >= bareSpan.index) return false;
  const prefixText = haystack.slice(expandedSpan.index, bareSpan.index);
  return /(?:^|[\s,;])(by|due|before)(?![\w'])/i.test(prefixText);
}

export function parseCapture(
  text: string,
  timezone: string,
  now: Date = new Date(),
): CaptureResult {
  if (text.includes("\u0000")) {
    throw new RangeError("capture text must not contain NUL");
  }
  const ctx: ParseContext = {
    now,
    todayWall: todayKeyInTz(timezone, now),
    todayIdx: weekdayIndexInTz(now, timezone),
  };
  let rest = ` ${text.trim()} `;
  let priority = 0;
  let listName: string | null = null;
  let rrule: string | null = null;
  let anchorDateWall: string | null = null;
  let sawRecurrence = false;
  // Verbatim recurrence phrase, retained only so an UNTIL-before-start
  // suppression can put the phrase back in the title (see below).
  let recurrenceText: string | null = null;

  // Priority + list first (orthogonal tokens).
  const pri = /(?:^|\s)#p([1-4])\b/i.exec(rest);
  if (pri) {
    const level = Number.parseInt(pri[1] as string, 10);
    priority = 5 - level; // #p1 (most urgent) → 4 … #p4 → 1
    rest = removeMatch(rest, pri);
  }
  const quotedList = /(?:^|\s)@"([^"]{1,80})"/.exec(rest);
  if (quotedList && quotedList[1]?.trim()) {
    listName = quotedList[1].trim();
    rest = removeMatch(rest, quotedList);
  } else {
    const list = /(?:^|\s)@([\p{L}\p{N}][\p{L}\p{N}_-]*)/u.exec(rest);
    if (list) {
      listName = list[1] as string;
      rest = removeMatch(rest, list);
    }
  }

  // Negations: `not <date phrase>` (also `don't <date phrase>`) never set a
  // date and are stripped from the title. Any positive phrase elsewhere in a
  // zone still applies.
  // Optional deadline/`end of` layers bind under the negation too, so
  // `not by EOD`, `not end of tomorrow`, and `not by midnight` set no date.
  // Time negation shares the grammar: `tomorrow not 9am` adjacent to a
  // harvested date suppresses the time (all-day), because this stripping
  // runs before zone harvesting and removes `not 9am` from the title too.
  // Documented limitation: verb-gap negation is NOT attempted —
  // `don't run every day` still harvests a daily series, because allowing
  // a verb between `don't` and the phrase would break the idiomatic
  // positive `don't forget … tomorrow`, which must keep harvesting.
  const negationRe = new RegExp(
    `\\b(?:not|don['’]t|dont)\\s+(?:(?:by|due|before)\\s+){0,2}(?:end\\s+of\\s+)?(?:` +
      `(?:every\\s+(?:day|weekday|week|month|year|(?:${WEEKDAY_PATTERN})s?)|everyday)` +
      `|${DATE_PHRASE_SRC}|${TIME_PHRASE_SRC}|midnight)(?![\\w'])`,
    "gi",
  );
  // Zone scope: a negation is only peeled when it sits inside a
  // consumed zone — everything before it is leading-zone fragments,
  // or everything after it is trailing-zone fragments (the intended
  // `not by EOD` / `not Friday` deadline contexts). Arbitrary title
  // text (`Why not Friday?`, where the `?` also keeps Friday out of
  // the trailing zone) is preserved verbatim and sets no date. A
  // later in-zone negation still peels when an earlier match is
  // out-of-zone title text.
  for (let i = 0; i < 10; i += 1) {
    let negated: RegExpExecArray | null = null;
    negationRe.lastIndex = 0;
    let candidate: RegExpExecArray | null;
    while ((candidate = negationRe.exec(rest)) !== null) {
      if (
        prefixIsLeadingZone(rest.slice(0, candidate.index)) ||
        suffixIsTrailingZone(rest.slice(candidate.index + candidate[0].length))
      ) {
        negated = candidate;
        break;
      }
      if (candidate[0].length === 0) break;
    }
    if (!negated) break;
    rest = removeMatch(rest, negated);
  }

  // Recurrence (anywhere in the string, as before zone harvesting).
  const monthlyOn = /\bevery\s+month\s+on\s+(?:the\s+)?(\d{1,4})(?:st|nd|rd|th)?\b/i.exec(rest);
  const monthlyOnDay = monthlyOn
    ? Number.parseInt(monthlyOn[1] as string, 10)
    : Number.NaN;
  if (monthlyOn && monthlyOnDay >= 1 && monthlyOnDay <= 31) {
    rrule = `RRULE:FREQ=MONTHLY;BYMONTHDAY=${monthlyOnDay}`;
    sawRecurrence = true;
    recurrenceText = monthlyOn[0];
    anchorDateWall = firstMonthlyOnOrAfter(ctx.todayWall, monthlyOnDay);
    rest = removeMatch(rest, monthlyOn);
  } else if (monthlyOn) {
    // Invalid Nth (`0th`, `32nd`–`99th`, `100th`…): fail safe like Feb 30.
    // Harvest no recurrence at all — in particular do not degrade to a
    // plain MONTHLY rule — and leave the phrase in the title. A date
    // from another fragment may still harvest as a one-off per the
    // ordinary zone rules below. (Valid 31st above is unchanged.)
  } else if (/\bevery\s+weekdays?\b/i.test(rest)) {
    rrule = WEEKDAYS_RRULE;
    sawRecurrence = true;
    recurrenceText = /\bevery\s+weekdays?\b/i.exec(rest)?.[0] ?? "every weekday";
    rest = rest.replace(/\bevery\s+weekdays?\b/i, " ");
  } else if (/\bevery\s+weekends?\b/i.test(rest)) {
    rrule = "RRULE:FREQ=WEEKLY;BYDAY=SA,SU";
    sawRecurrence = true;
    recurrenceText = /\bevery\s+weekends?\b/i.exec(rest)?.[0] ?? "every weekend";
    // Include today when today is Saturday or Sunday: DTSTART is today
    // (a BYDAY=SA,SU occurrence), not the *next* Saturday a week later
    // when today is Sunday. Other days anchor on the coming Saturday.
    const weekendDelta =
      ctx.todayIdx === 0 || ctx.todayIdx === 6
        ? 0
        : (6 - ctx.todayIdx + 7) % 7;
    anchorDateWall = addWallDays(ctx.todayWall, weekendDelta);
    rest = rest.replace(/\bevery\s+weekends?\b/i, " ");
  } else if (/\bevery\s+other\s+week\b/i.test(rest)) {
    rrule = "RRULE:FREQ=WEEKLY;INTERVAL=2";
    sawRecurrence = true;
    recurrenceText =
      /\bevery\s+other\s+week\b/i.exec(rest)?.[0] ?? "every other week";
    rest = rest.replace(/\bevery\s+other\s+week\b/i, " ");
  } else if (
    (() => {
      const everyN = /\bevery\s+(\d{1,4})\s+(days?|weeks?|months?|years?)\b/i.exec(rest);
      if (!everyN) return false;
      const n = Number.parseInt(everyN[1] as string, 10);
      if (n < 1) return false;
      const unit = (everyN[2] as string).toLowerCase();
      const freq =
        unit[0] === "d"
          ? "DAILY"
          : unit[0] === "w"
            ? "WEEKLY"
            : unit[0] === "m"
              ? "MONTHLY"
              : "YEARLY";
      rrule = `RRULE:FREQ=${freq}${n > 1 ? `;INTERVAL=${n}` : ""}`;
      sawRecurrence = true;
      recurrenceText = everyN[0];
      rest = removeMatch(rest, everyN);
      return true;
    })()
  ) {
    // `every N <unit>` handled above.
  } else if (/\bevery\s*day\b|\beveryday\b|\bdaily\b/i.test(rest)) {
    rrule = "RRULE:FREQ=DAILY";
    sawRecurrence = true;
    recurrenceText =
      /\bevery\s*day\b|\beveryday\b|\bdaily\b/i.exec(rest)?.[0] ?? "every day";
    rest = rest.replace(/\bevery\s*day\b|\beveryday\b|\bdaily\b/i, " ");
  } else {
    const everyWeekday = new RegExp(
      `\\bevery\\s+(${WEEKDAY_PATTERN})s?\\b`,
      "i",
    ).exec(rest);
    if (everyWeekday) {
      const day = weekdayIndex(everyWeekday[1] as string);
      if (day) {
        rrule = `RRULE:FREQ=WEEKLY;BYDAY=${day.byday}`;
        sawRecurrence = true;
        recurrenceText = everyWeekday[0];
        // Anchor the first occurrence on the named weekday, not today. The
        // recurrence engine treats DTSTART as the first instance.
        const delta = (day.idx - ctx.todayIdx + 7) % 7;
        anchorDateWall = addWallDays(ctx.todayWall, delta);
        rest = removeMatch(rest, everyWeekday);
      }
    } else if (/\bevery\s+week\b/i.test(rest)) {
      rrule = "RRULE:FREQ=WEEKLY";
      sawRecurrence = true;
      recurrenceText = /\bevery\s+week\b/i.exec(rest)?.[0] ?? "every week";
      rest = rest.replace(/\bevery\s+week\b/i, " ");
    } else if (/\bevery\s+month\b/i.test(rest)) {
      rrule = "RRULE:FREQ=MONTHLY";
      sawRecurrence = true;
      recurrenceText = /\bevery\s+month\b/i.exec(rest)?.[0] ?? "every month";
      rest = rest.replace(/\bevery\s+month\b/i, " ");
    } else if (/\bevery\s+year\b/i.test(rest)) {
      rrule = "RRULE:FREQ=YEARLY";
      sawRecurrence = true;
      recurrenceText = /\bevery\s+year\b/i.exec(rest)?.[0] ?? "every year";
      rest = rest.replace(/\bevery\s+year\b/i, " ");
    }
  }

  // `until <date>` bounds a recurring series; its date must never be
  // harvested as the series start. An optional `from <date>` right before
  // the clause is the explicit series start.
  const candidates: DateCandidate[] = [];
  if (anchorDateWall) {
    candidates.push({
      tier: 3,
      dateWall: anchorDateWall,
      instantMs: null,
      embeddedTime: null,
      tonight: false,
      order: -1,
      sawTime: false,
      source: "anchor",
    });
  }
  // UNTIL source kind, kept distinct all the way to the RRULE suffix:
  //   - `untilDateWall`   date-only phrase → inclusive end-of-day UNTIL
  //     (`20261231T235959`, unchanged pin);
  //   - `untilWallDateTime` ISO wall datetime phrase → local UNTIL at
  //     that wall time (no Z, no end-of-day truncation);
  //   - `untilInstantMs`  instant-relative phrase (`until in 2h`, ISO
  //     `…Z`) → UTC UNTIL at that instant (`…T120000Z`). Truncating an
  //     instant bound to its wall-date end-of-day would silently extend
  //     the series by hours.
  let untilDateWall: string | null = null;
  let untilWallDateTime: string | null = null;
  let untilInstantMs: number | null = null;
  let untilMatchText: string | null = null;
  let invalidUntil = false;
  if (rrule) {
    const untilRe = new RegExp(
      `\\buntil\\s+(${DATE_PHRASE_SRC})(?![\\w'])`,
      "i",
    );
    const untilMatch = untilRe.exec(rest);
    if (untilMatch) {
      const interpreted = interpretDatePhrase(untilMatch[1] as string, ctx);
      let untilKindSeen = false;
      if (
        interpreted?.instantMs !== null &&
        interpreted?.instantMs !== undefined
      ) {
        untilInstantMs = interpreted.instantMs;
        untilKindSeen = true;
      } else if (interpreted?.embeddedTime && interpreted?.dateWall) {
        untilWallDateTime = `${interpreted.dateWall}T${clockWall(interpreted.embeddedTime)}`;
        untilKindSeen = true;
      } else if (interpreted?.dateWall) {
        untilDateWall = interpreted.dateWall;
        untilKindSeen = true;
      }
      if (!untilKindSeen) {
        // Explicit but unparseable UNTIL (Feb 30 etc.) fails safe below
        // instead of silently dropping the bound and creating an unbounded
        // recurrence. Detach it like a valid UNTIL so the suppression
        // branch can restore the original phrase order in the title.
        invalidUntil = true;
        untilMatchText = (untilMatch[0] as string).trim();
        rest = removeSpan(rest, untilMatch.index, untilMatch[0].length);
      } else {
        untilMatchText = (untilMatch[0] as string).trim();
        let removeIndex = untilMatch.index;
        let removeLength = untilMatch[0].length;
        const fromRe = new RegExp(
          `\\bfrom\\s+(${DATE_PHRASE_SRC})(?![\\w'])`,
          "i",
        );
        const fromMatch = fromRe.exec(rest.slice(0, untilMatch.index));
        const fromEnd = fromMatch
          ? fromMatch.index + fromMatch[0].length
          : -1;
        const fromAdjacent =
          fromMatch !== null &&
          /^[\s,;]*$/.test(rest.slice(fromEnd, untilMatch.index));
        if (fromMatch && fromAdjacent) {
          const startInterpreted = interpretDatePhrase(
            fromMatch[1] as string,
            ctx,
          );
          if (startInterpreted) {
            candidates.push({ ...startInterpreted, order: -1, source: "from" });
            removeIndex = fromMatch.index;
            removeLength =
              untilMatch.index + untilMatch[0].length - fromMatch.index;
          }
        }
        rest = removeSpan(rest, removeIndex, removeLength);
      }
    }
  }

  // Zone harvesting. Leading zone: optional date/time/reminder sequence at
  // the very start. Trailing zone: fragments peeled from the end in any
  // order. Mid-sentence phrases are never reached by either peel.
  // `text`/`atStart` remember each peeled time span so a losing explicit
  // time (an instant/embedded winner took precedence) can be put back
  // in the title instead of being silently stripped — see below.
  const timeCandidates: Array<{
    time: ClockTime;
    order: number;
    text: string;
    atStart: boolean;
    /** Fixed TZ offset (minutes) from an adjacent consumed abbrev. */
    tzOffsetMinutes?: number;
  }> = [];
  // Fixed offset from a leading consumed TZ token (`EST 9am …`),
  // attached to the next leading-zone time harvested.
  let pendingLeadingTzOffsetMinutes: number | undefined;
  let remindOffsetMinutes: number | null = null;
  // True once an end-zone reminder supplied the offset: end peeling moves
  // right-to-left, so a later (leftward) duplicate is the earlier phrase in
  // the text and must win. A leading-zone offset (leftmost overall) is
  // never overwritten by end-zone duplicates.
  let remindAdoptedFromEnd = false;

  for (let i = 0; i < 8; i += 1) {
    // A leading daypart/TZ qualifier is consumed only when a zone fragment
    // immediately follows it (`morning 9am …`, `tomorrow morning 9am …` is
    // handled after the date peel); otherwise it stays title text.
    const consumedLead = findConsumedTokenAtStart(rest);
    if (consumedLead) {
      const afterLead = rest.slice(consumedLead.index + consumedLead.length);
      if (
        findReminderAtStart(afterLead) ||
        findDateAtStart(afterLead) ||
        findTimeAtStart(afterLead)
      ) {
        pendingLeadingTzOffsetMinutes =
          TZ_ABBREV_OFFSETS_MINUTES[consumedLead.text.trim().toLowerCase()];
        rest = removeSpan(rest, consumedLead.index, consumedLead.length);
        continue;
      }
    }
    // Leading deadline / `end of` prefixes are consumed only when a zone
    // fragment immediately follows (`by end of day …`, `end of tomorrow …`);
    // otherwise they stay title text (`by the sea …`).
    const deadlineLead = findDeadlineTokenAtStart(rest);
    if (deadlineLead) {
      const afterLead = rest.slice(
        deadlineLead.index + deadlineLead.length,
      );
      if (hasZoneFragmentAtStart(afterLead)) {
        rest = removeSpan(rest, deadlineLead.index, deadlineLead.length);
        continue;
      }
    }
    const endOfLead = findEndOfAtStart(rest);
    if (endOfLead) {
      const afterLead = rest.slice(endOfLead.index + endOfLead.length);
      if (findDateAtStart(afterLead)) {
        rest = removeSpan(rest, endOfLead.index, endOfLead.length);
        continue;
      }
    }
    const reminder = findReminderAtStart(rest);
    if (reminder) {
      const minutes = interpretReminder(reminder.text);
      if (minutes === null) break;
      // Duplicate offsets: first (leftmost) wins; still strip the duplicate
      // and keep harvesting instead of poisoning the rest of the zone.
      if (remindOffsetMinutes === null) remindOffsetMinutes = -minutes;
      rest = removeSpan(rest, reminder.index, reminder.length);
      continue;
    }
    const date = findDateAtStart(rest);
    if (date) {
      if (followedByRange(rest, date.index + date.length)) break;
      const candidate = interpretDatePhrase(date.text, ctx);
      if (!candidate) break;
      candidates.push({ ...candidate, order: date.index });
      rest = removeSpan(rest, date.index, date.length);
      continue;
    }
    const time = findTimeAtStart(rest);
    if (time) {
      if (time.text.trim().toLowerCase() === "midnight") {
        // Leading `midnight` is an end-of-day deadline: attach to a date
        // already peeled in this leading zone (`today midnight …`) or an
        // immediately following date (`midnight tomorrow`) — the date wins
        // and no 00:00 time candidate is emitted — otherwise today all-day.
        const afterMidnight = rest.slice(time.index + time.length);
        if (findDateAtStart(afterMidnight)) {
          pendingLeadingTzOffsetMinutes = undefined;
          rest = removeSpan(rest, time.index, time.length);
          continue;
        }
        if (candidates.length > 0) {
          for (const candidate of candidates) candidate.tonight = false;
        } else {
          candidates.push({
            tier: 2,
            dateWall: ctx.todayWall,
            instantMs: null,
            embeddedTime: null,
            tonight: false,
            sawTime: false,
            order: time.index,
          });
        }
        pendingLeadingTzOffsetMinutes = undefined;
        rest = removeSpan(rest, time.index, time.length);
        continue;
      }
      const clock = interpretTime(time.text);
      if (!clock) break;
      const candidate = {
        time: clock,
        order: time.index,
        text: time.text.trim(),
        atStart: true,
        tzOffsetMinutes: pendingLeadingTzOffsetMinutes,
      };
      timeCandidates.push(candidate);
      pendingLeadingTzOffsetMinutes = undefined;
      rest = removeSpan(rest, time.index, time.length);
      // A mapped TZ abbreviation immediately following the leading
      // time (`9am EST tomorrow …`) is consumed and applied to it,
      // mirroring the trailing-zone trailer handling.
      const following = findConsumedTokenAtStart(rest);
      if (following) {
        const offset =
          TZ_ABBREV_OFFSETS_MINUTES[
            following.text.trim().toLowerCase()
          ];
        if (offset !== undefined) {
          candidate.tzOffsetMinutes = offset;
          rest = removeSpan(rest, following.index, following.length);
        }
      }
      continue;
    }
    break;
  }

  for (let i = 0; i < 12; i += 1) {
    // Anchored-at-end fragments first; when trailing junk blocks every
    // anchored finder, fall back to the fragment immediately before the
    // junk (partial tolerance). An anchored-but-invalid/blocked fragment
    // still breaks the peel with no mutation — fallback never skips it.
    let peel: EndFragmentPeel | null = null;
    const anchoredReminder = findReminderAtEnd(rest);
    if (anchoredReminder) {
      peel = { kind: "reminder", span: anchoredReminder, trailerTokens: [] };
    } else {
      const anchoredDate = findDateAtEnd(rest);
      if (anchoredDate) {
        peel = { kind: "date", span: anchoredDate, trailerTokens: [] };
      } else {
        const anchoredTime = findTimeAtEnd(rest);
        peel = anchoredTime
          ? { kind: "time", span: anchoredTime, trailerTokens: [] }
          : findEndFragmentBeforeTrailing(rest);
      }
    }
    if (!peel) break;

    if (peel.kind === "reminder") {
      const minutes = interpretReminder(peel.span.text);
      if (minutes === null) break;
      // Duplicate offsets: first (leftmost) wins. End peeling reaches the
      // rightmost offset first, so an end-zone duplicate found later in
      // the peel (leftward in the text) replaces it; a leading-zone
      // offset is leftmost overall and is never replaced. Either way the
      // duplicate phrase is stripped and peeling continues.
      if (remindOffsetMinutes === null) {
        remindOffsetMinutes = -minutes;
        remindAdoptedFromEnd = true;
      } else if (remindAdoptedFromEnd) {
        remindOffsetMinutes = -minutes;
      }
      rest = removeSpanAndTrailerTokens(rest, peel.span, peel.trailerTokens);
      continue;
    }
    if (peel.kind === "date") {
      // Consume an adjacent deadline/`end of` prefix with the fragment;
      // the block-word check then governs the expanded span, so
      // `about end of Friday` still fails safe with no mutation.
      const span = expandTrailingPrefix(rest, peel.span, true);
      // Partial-tolerance deadline scope: a deadline prefix consumed
      // before a fragment that is only reachable before trailing junk
      // is harvested only when that junk is consumed grammar
      // (daypart/TZ tokens). Before arbitrary title words the
      // `by <date>` reading is not zone-adjacent (`inspired by Friday
      // painting`), so fail safe with no harvest and the full title.
      // Anchored fragments (end of input) and daypart/TZ trailers
      // keep the existing harvest (`by Friday`, `by Friday evening`,
      // `by Friday EOD`).
      if (
        peel.trailerTokens.length > 0 &&
        expansionConsumesDeadline(rest, peel.span, span) &&
        peel.trailerTokens.some((token) => !token.consumed)
      ) {
        break;
      }
      if (precededByBlockWord(rest, span.index)) break;
      if (followedByRange(rest, peel.span.index + peel.span.length)) break;
      const candidate = interpretDatePhrase(peel.span.text, ctx);
      if (!candidate) break;
      let finalSpan = span;
      let finalCandidate: Omit<DateCandidate, "order"> = candidate;
      if (
        candidate.dateWall &&
        candidate.embeddedTime === null &&
        (candidate.instantMs === null || candidate.instantMs === undefined)
      ) {
        // `midnight` immediately left of a date (`Call midnight tomorrow`)
        // binds as an end-of-day deadline on that date, matching the
        // trailing `today midnight` form and the documented midnight rule.
        const beforeDate = rest.slice(0, span.index);
        const midMatch = /\bmidnight\b[\s,;]*$/i.exec(beforeDate);
        if (midMatch) {
          const midIndex = midMatch.index;
          const tokBeforeMidnight = tokenBeforeIndex(rest, midIndex);
          if (tokBeforeMidnight?.text.toLowerCase() !== "at") {
            const removal: Span = {
              index: midIndex,
              length: span.index + span.length - midIndex,
              text: rest.slice(midIndex, span.index + span.length),
            };
            finalSpan = expandTrailingPrefix(rest, removal, false);
            if (precededByBlockWord(rest, finalSpan.index)) break;
            finalCandidate = { ...candidate, tonight: false };
          }
        }
      }
      candidates.push({ ...finalCandidate, order: finalSpan.index });
      rest = removeSpanAndTrailerTokens(rest, finalSpan, peel.trailerTokens);
      continue;
    }
    if (peel.span.text.trim().toLowerCase() === "midnight") {
      const converted = midnightDeadlineTrailing(
        rest,
        peel.span,
        ctx,
        candidates,
      );
      if (converted) {
        if (precededByBlockWord(rest, converted.span.index)) break;
        candidates.push({
          ...converted.candidate,
          order: converted.span.index,
        });
        rest = removeSpanAndTrailerTokens(
          rest,
          converted.span,
          peel.trailerTokens,
        );
        continue;
      }
    }
    const clock = interpretTime(peel.span.text);
    if (!clock) break;
    const removalSpan = expandTrailingPrefix(rest, peel.span, false);
    // Same partial-tolerance deadline scope as the date peel above:
    // a consumed `by` before a time that only precedes arbitrary
    // trailing title words is not a zone deadline.
    if (
      peel.trailerTokens.length > 0 &&
      expansionConsumesDeadline(rest, peel.span, removalSpan) &&
      peel.trailerTokens.some((token) => !token.consumed)
    ) {
      break;
    }
    timeCandidates.push({
      time: clock,
      order: peel.span.index,
      text: peel.span.text.trim(),
      atStart: false,
      tzOffsetMinutes: tzOffsetMinutesFromTrailers(peel.trailerTokens),
    });
    rest = removeSpanAndTrailerTokens(rest, removalSpan, peel.trailerTokens);
  }

  // Precedence: explicit (1) > relative named (2) > weekday (3); within a
  // tier the leftmost harvested phrase wins. All zone phrases were stripped
  // from the title regardless of which one won.
  const winner = [...candidates].sort(
    (a, b) => a.tier - b.tier || a.order - b.order,
  )[0];
  const sawDate = candidates.length > 0;
  timeCandidates.sort((a, b) => a.order - b.order);
  let time: ClockTime | null =
    winner?.embeddedTime ?? timeCandidates[0]?.time ?? null;
  // Fixed-offset reading for the winning explicit time (an embedded
  // ISO time carries its own wall reading and never takes an offset).
  const tzOffsetMinutes =
    winner?.embeddedTime || winner?.instantMs != null
      ? undefined
      : timeCandidates[0]?.tzOffsetMinutes;
  // `tonight` contributes its 21:00 default only when no explicit time was
  // given; an explicit time overrides it (tonight still sets today's date).
  if (winner?.tonight && !time) {
    time = { hour: 21, minute: 0, second: 0 };
  }
  const sawTime =
    timeCandidates.length > 0 || winner?.sawTime === true || time !== null;

  // Compose timed vs all-day.
  let dueAt: string | null = null;
  let dueDate: string | null = null;
  let allDay = false;
  let remindAt: string | null = null;
  let reminderTimeLocal: string | null = null;
  let dtstartLocal: string | null = null;

  if (winner?.instantMs !== null && winner?.instantMs !== undefined) {
    dueAt = new Date(winner.instantMs).toISOString();
    remindAt = dueAt;
  } else {
    const baseDate = winner?.dateWall ?? null;
    if (baseDate && time && tzOffsetMinutes !== undefined) {
      // Fixed-offset abbreviation (`9am EST`): read the wall time at
      // the abbrev's offset instead of the parse timezone.
      dueAt = instantFromWallWithOffset(baseDate, time, tzOffsetMinutes);
      remindAt = dueAt;
    } else if (baseDate && time) {
      const wall = `${baseDate}T${clockWall(time)}`;
      try {
        const resolved = resolveWallTime(wall, timezone);
        dueAt = resolved.instantIso;
        remindAt = dueAt;
      } catch {
        dueDate = baseDate;
        allDay = true;
      }
    } else if (baseDate) {
      dueDate = baseDate;
      allDay = true;
      reminderTimeLocal = "09:00:00";
    } else if (time && tzOffsetMinutes !== undefined) {
      // Time without a date at a fixed TZ offset: roll today/tomorrow on
      // the calendar date at that offset, not the parse-timezone date.
      const offsetTodayWall = new Date(
        now.getTime() + tzOffsetMinutes * 60_000,
      )
        .toISOString()
        .slice(0, 10);
      let startWall =
        Date.parse(
          instantFromWallWithOffset(offsetTodayWall, time, tzOffsetMinutes),
        ) > now.getTime()
          ? offsetTodayWall
          : addWallDays(offsetTodayWall, 1);
      if (rrule === WEEKDAYS_RRULE) {
        startWall = nextWeekdayWallDate(startWall);
      }
      dueAt = instantFromWallWithOffset(startWall, time, tzOffsetMinutes);
      remindAt = dueAt;
    } else if (time) {
      // Time without a date: today if still ahead, else tomorrow. A
      // weekdays-only series must start on a weekday, so a Saturday/Sunday
      // result snaps forward to Monday at the same wall time.
      const todayWall = ctx.todayWall;
      const wallToday = `${todayWall}T${clockWall(time)}`;
      try {
        const resolvedToday = resolveWallTime(wallToday, timezone);
        let startWall =
          Date.parse(resolvedToday.instantIso) > now.getTime()
            ? todayWall
            : addWallDays(todayWall, 1);
        if (rrule === WEEKDAYS_RRULE) {
          startWall = nextWeekdayWallDate(startWall);
        }
        dueAt = resolveWallTime(
          `${startWall}T${clockWall(time)}`,
          timezone,
        ).instantIso;
        remindAt = dueAt;
      } catch {
        // Unresolvable wall time: leave undated rather than guessing.
      }
    }
  }

  // Recurring series anchor on the resolved (date, time).
  if (rrule) {
    const anchorDate =
      dueDate ?? (dueAt ? todayKeyInTz(timezone, new Date(dueAt)) : null);
    if (dueAt || dueDate) {
      if (dueAt) {
        const wall = resolveWallTimeToLocal(dueAt, timezone);
        dtstartLocal = wall ?? `${anchorDate}T${time ? clockWall(time) : "09:00:00"}`;
      } else {
        dtstartLocal = `${anchorDate}T${time ? clockWall(time) : "09:00:00"}`;
      }
    } else {
      const todayWall = ctx.todayWall;
      const clock = time ? clockWall(time) : "09:00:00";
      dtstartLocal = `${todayWall}T${clock}`;
      try {
        const resolved = resolveWallTime(dtstartLocal, timezone);
        if (time) {
          dueAt = resolved.instantIso;
          remindAt = dueAt;
        } else {
          dueDate = todayWall;
          allDay = true;
          reminderTimeLocal = "09:00:00";
        }
      } catch {
        // leave undated
      }
    }
    // Weekdays-only series with no explicit time must not start on a
    // weekend DTSTART (the engine would insert a Saturday/Sunday first
    // occurrence that BYDAY=MO..FR does not describe): snap the start
    // forward to Monday at the same wall time, mirroring the timed
    // snap in else-if(time) above. With-time behavior is unchanged.
    if (
      rrule === WEEKDAYS_RRULE &&
      !time &&
      winner?.instantMs == null &&
      dtstartLocal
    ) {
      const snapped = nextWeekdayWallDate(dtstartLocal.slice(0, 10));
      if (snapped !== dtstartLocal.slice(0, 10)) {
        dtstartLocal = `${snapped}T${dtstartLocal.slice(11)}`;
        if (dueDate) dueDate = snapped;
      }
    }
    // UNTIL suffix by source kind (see the until block above): date-only
    // is inclusive end-of-day, wall-datetime is that local wall time,
    // instant-relative is that UTC instant (basic `…T120000Z` format).
    let untilSuffix: string | null = null;
    let untilBeforeStart = false;
    if (dtstartLocal && untilInstantMs !== null) {
      const iso = new Date(untilInstantMs).toISOString();
      untilSuffix = `${iso.slice(0, 10).replaceAll("-", "")}T${iso.slice(11, 19).replaceAll(":", "")}Z`;
      try {
        const dtstartMs = Date.parse(
          resolveWallTime(dtstartLocal, timezone).instantIso,
        );
        untilBeforeStart = untilInstantMs < dtstartMs;
      } catch {
        untilBeforeStart =
          `${iso.slice(0, 10)}T${iso.slice(11, 19)}` <
          dtstartLocal;
      }
    } else if (dtstartLocal && untilWallDateTime) {
      untilSuffix = `${untilWallDateTime.slice(0, 10).replaceAll("-", "")}T${untilWallDateTime.slice(11).replaceAll(":", "")}`;
      untilBeforeStart = untilWallDateTime < dtstartLocal;
    } else if (dtstartLocal && untilDateWall) {
      untilSuffix = `${untilDateWall.replaceAll("-", "")}T235959`;
      untilBeforeStart = untilDateWall < dtstartLocal.slice(0, 10);
    }
    if (rrule && invalidUntil) {
      // Explicit but invalid UNTIL: fail safe like UNTIL-before-start.
      // Keep the invalid until text (still in `rest`) plus the recurrence
      // phrase visible in the title and harvest no unbounded series.
      rrule = null;
      dtstartLocal = null;
      sawRecurrence = false;
      const retained = [recurrenceText, untilMatchText]
        .filter((part): part is string => Boolean(part))
        .join(" ");
      if (retained) rest = `${rest} ${retained} `;
      const explicitStart =
        winner !== undefined && winner.source !== "anchor";
      if (!explicitStart) {
        dueAt = null;
        dueDate = null;
        allDay = false;
        remindAt = null;
        reminderTimeLocal = null;
        remindOffsetMinutes = null;
      }
    } else if (rrule && untilSuffix && !untilBeforeStart) {
      rrule = `${rrule};UNTIL=${untilSuffix}`;
    } else if (rrule && untilSuffix && untilBeforeStart) {
      // Fail safe, NOT fail open: an UNTIL before the series start used
      // to be silently dropped, leaving an *unbounded* series the user
      // never asked for. Instead suppress the recurrence harvest
      // entirely (no RRULE, no DTSTART) and retain the recurrence +
      // until text in the title so the conflict stays visible. A
      // single explicit start date — the `from <date>` fragment or a
      // harvested zone date — may still apply as a one-off due date;
      // a purely synthetic start (today default, or the recurrence's
      // own anchor candidate) creates no due date on suppression.
      rrule = null;
      dtstartLocal = null;
      sawRecurrence = false;
      const retained = [recurrenceText, untilMatchText]
        .filter((part): part is string => Boolean(part))
        .join(" ");
      if (retained) rest = `${rest} ${retained} `;
      const explicitStart =
        winner !== undefined && winner.source !== "anchor";
      if (!explicitStart) {
        dueAt = null;
        dueDate = null;
        allDay = false;
        remindAt = null;
        reminderTimeLocal = null;
        remindOffsetMinutes = null;
      }
    }
  }

  // A parsed reminder offset shifts the derived first reminder instant; the
  // offset itself is also exposed for per-occurrence derivation.
  if (remindOffsetMinutes !== null && dueAt && remindAt) {
    remindAt = new Date(
      Date.parse(dueAt) + remindOffsetMinutes * 60_000,
    ).toISOString();
  }

  // Instant/embedded-time winner precedence is pinned (`in 2h` beats an
  // explicit `at 5pm`; an ISO instant beats it too), but the losing
  // explicit time phrase must not be silently stripped: its span is put
  // back into the title (leading-zone spans at the front, trailing-zone
  // spans at the back, each in original order) so the conflict is
  // visible to the user instead of disappearing.
  if (
    (winner?.instantMs !== null && winner?.instantMs !== undefined) ||
    winner?.embeddedTime
  ) {
    const losing = [...timeCandidates].sort((a, b) => a.order - b.order);
    const leadingText = losing
      .filter((candidate) => candidate.atStart)
      .map((candidate) => candidate.text)
      .join(" ");
    const trailingText = losing
      .filter((candidate) => !candidate.atStart)
      .map((candidate) => candidate.text)
      .join(" ");
    if (leadingText) rest = ` ${leadingText} ${rest}`;
    if (trailingText) rest = `${rest} ${trailingText} `;
  }

  const title = cleanTitle(rest, text.trim());

  let confidence = 0.45;
  if (sawDate) confidence += 0.15;
  if (sawTime) confidence += 0.1;
  if (sawRecurrence) confidence += 0.1;
  if (priority > 0) confidence += 0.05;
  if (listName) confidence += 0.05;
  confidence = Math.min(0.95, Math.round(confidence * 100) / 100);

  return {
    title,
    dueAt,
    dueDate,
    allDay,
    remindAt,
    reminderTimeLocal,
    remindOffsetMinutes,
    rrule,
    dtstartLocal,
    priority,
    listName,
    confidence,
  };
}

/** Best-effort wall representation of a UTC instant in `tz` (YYYY-MM-DDTHH:mm:ss). */
function resolveWallTimeToLocal(instantIso: string, tz: string): string | null {
  try {
    const ms = Date.parse(instantIso);
    if (Number.isNaN(ms)) return null;
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(ms));
    const get = (type: string): string =>
      parts.find((p) => p.type === type)?.value ?? "";
    return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
  } catch {
    return null;
  }
}
