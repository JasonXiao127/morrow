/**
 * REPORT handling: sync-collection, calendar-multiget, calendar-query with
 * time-range matching, and the sync-resource/tombstone response blocks.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { getDb } from "@morrow/db";
import {
  generateOccurrences,
  isUtcIso,
  isValidTimeZone,
  resolveWallTime,
} from "@morrow/shared";
import {
  componentFilters,
  extractHrefs,
  isWellFormedXml,
  reportKind,
  scanXmlTags,
  syncLevelFromBody,
  syncTokenFromBody,
  timeRangeFromBody,
  unsupportedFilterPrecondition,
  xmlEscape,
  type CalDavTimeRange,
} from "./caldavXml.js";
import { hrefPath, normalizeHref } from "./caldavHref.js";
import {
  calendarObjectForTask,
  caldavHrefFor,
  parseDateValue,
  recurrenceBaseAllDay,
  recurrenceBaseTimezone,
  type CalDavTag,
} from "./caldavVtodo.js";
import {
  changesSinceCollection,
  isUsableSyncToken,
  parseSyncToken,
  syncTokenFor,
  type CalDavChangeRow,
} from "./caldavSync.js";
import type {
  CalendarUser,
  CalDavCollection,
  CalTask,
} from "./caldavCore.js";
import { etagFor } from "./caldavEtag.js";
import {
  canonicalStoredRecurrenceKey,
  effectiveSeriesTimezone,
} from "./caldavExceptions.js";
import {
  collectionPathAliases,
  resourceHref,
  resourceHrefFor,
} from "./caldavCollections.js";
import {
  exceptionResourceForId,
  resourceForCollectionHref,
  resourcesForCollection,
  tagsForUserTasks,
  taskForCollectionId,
} from "./caldavStore.js";
import {
  caldavError,
  calendarDataBlock,
  davError,
  multistatus,
  notFoundBlock,
} from "./caldavResponses.js";

// ---------------------------------------------------------------------------
// REPORT
// ---------------------------------------------------------------------------

const MAX_MULTIGET_HREFS = 1000;
const MAX_MULTIGET_RESPONSE_BYTES = 8 * 1024 * 1024;

function syncResourceBlock(
  collection: CalDavCollection,
  task: CalTask,
  etag: string,
  includeData: boolean,
  tags: CalDavTag[],
): string {
  const data = includeData
    ? `<cal:calendar-data>${xmlEscape(calendarObjectForTask(task, tags))}</cal:calendar-data>`
    : "";
  return `<d:response><d:href>${xmlEscape(resourceHref(collection, task))}</d:href><d:propstat><d:prop><d:getetag>${xmlEscape(etag)}</d:getetag>${data}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

function syncTombstoneBlock(
  collection: CalDavCollection,
  href: string,
): string {
  return `<d:response><d:href>${xmlEscape(resourceHrefFor(collection, href))}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;
}

function handleSyncCollection(
  req: FastifyRequest,
  reply: FastifyReply,
  user: CalendarUser,
  collection: CalDavCollection,
  body: string,
): FastifyReply {
  try {
    return handleSyncCollectionUnchecked(req, reply, user, collection, body);
  } catch (err) {
    // A failed journal read must never be disguised as a successful 207 with
    // a fresh sync token and an empty delta; that would tell clients they
    // are caught up while changes may have been missed. 503 is retryable.
    req.log.error({ err }, "caldav sync-collection failed");
    reply.header("retry-after", "5");
    return davError(
      reply,
      503,
      "unavailable",
      "The calendar change journal is temporarily unavailable.",
    );
  }
}

function handleSyncCollectionUnchecked(
  _req: FastifyRequest,
  reply: FastifyReply,
  user: CalendarUser,
  collection: CalDavCollection,
  body: string,
): FastifyReply {
  const db = getDb();
  // Journal retention runs in the scheduler tick, not on this read path:
  // REPORT must not write during a live restore, and pruning before token
  // validation made an otherwise valid sync do the cleanup itself.
  const level = syncLevelFromBody(body);
  if (level !== null && level !== "1" && level !== "infinite") {
    return davError(
      reply,
      403,
      "supported-sync-level",
      "This collection supports sync-level 1 and infinite only.",
    );
  }

  const includeData = /<(?:[A-Za-z0-9_-]+:)?calendar-data\b/i.test(body);
  const rawToken = syncTokenFromBody(body)?.trim() ?? "";

  // Empty/missing token: initial synchronization returns the full collection.
  if (rawToken === "") {
    const tasks = resourcesForCollection(collection, true);
    const tags = tagsForUserTasks(user.id);
    const blocks = tasks.map((task) => {
      const taskTags = tags.get(task.id) ?? [];
      return syncResourceBlock(
        collection,
        task,
        etagFor(task, taskTags),
        includeData,
        taskTags,
      );
    });
    return reply
      .code(207)
      .header("content-type", "application/xml; charset=utf-8")
      .send(multistatus(blocks, syncTokenFor(db, user.id, collection.journalKey)));
  }

  const token = parseSyncToken(rawToken);
  if (
    !token ||
    !isUsableSyncToken(db, user.id, token, collection.journalKey)
  ) {
    return davError(
      reply,
      403,
      "valid-sync-token",
      "The sync token is expired or unknown; perform a full sync.",
    );
  }

  const changes = changesSinceCollection(
    db,
    user.id,
    collection.journalKey,
    token.seq,
  );
  const latest = new Map<string, CalDavChangeRow>();
  const deletedHrefs = new Map<string, Set<string>>();
  for (const change of changes) {
    const key = change.exception_id ?? change.task_id;
    latest.set(key, change);
    if (change.change_type === "delete") {
      const set = deletedHrefs.get(key) ?? new Set<string>();
      set.add(change.href);
      deletedHrefs.set(key, set);
    }
  }

  const tags = tagsForUserTasks(user.id);
  const blocks: string[] = [];
  for (const [resourceKey, change] of latest) {
    const task =
      change.change_type === "delete"
        ? null
        : change.exception_id
          ? (exceptionResourceForId(collection, change.exception_id)?.task ??
            null)
          : taskForCollectionId(collection, change.task_id);
    const emitted = new Set<string>();
    const tombstone = (href: string) => {
      if (emitted.has(href)) return;
      emitted.add(href);
      blocks.push(syncTombstoneBlock(collection, href));
    };
    const previousDeletes = deletedHrefs.get(resourceKey) ?? new Set<string>();

    if (!task) {
      tombstone(change.href);
      for (const href of previousDeletes) tombstone(href);
      continue;
    }

    // A same-collection rename produces delete@old + update@new. The latest
    // row wins for the resource, but the old href still needs a tombstone so
    // the client does not keep a phantom resource.
    const currentHref = caldavHrefFor(task);
    for (const href of previousDeletes) {
      if (href !== currentHref) tombstone(href);
    }

    const taskTags = tags.get(task.id) ?? [];
    blocks.push(
      syncResourceBlock(
        collection,
        task,
        etagFor(task, taskTags),
        includeData,
        taskTags,
      ),
    );
  }

  return reply
    .code(207)
    .header("content-type", "application/xml; charset=utf-8")
    .send(multistatus(blocks, syncTokenFor(db, user.id, collection.journalKey)));
}

/**
 * The interval a `<time-range>` filter tests for one resource, in epoch ms:
 * [DTSTART, DUE). DATE values use midnight-UTC date boundaries (the DUE date
 * is the exclusive boundary), a missing DUE collapses to the point at
 * DTSTART, and a missing DTSTART falls back to DUE as a point. Returns null
 * when the resource carries neither DTSTART nor DUE (it can never match).
 */
function taskTimeRangeInterval(
  task: CalTask,
): { startMs: number; endMs: number } | null {
  const allDay =
    task.all_day === 1 ||
    task.all_day === true ||
    (task.due_date !== null && task.due_at === null);
  if (allDay) {
    const startDate = task.dtstart_local?.slice(0, 10) ?? task.due_date?.slice(0, 10) ?? null;
    if (!startDate) return null;
    const startMs = Date.parse(`${startDate}T00:00:00.000Z`);
    if (Number.isNaN(startMs)) return null;
    const endMs = task.due_date
      ? Date.parse(`${task.due_date.slice(0, 10)}T00:00:00.000Z`)
      : startMs;
    return { startMs, endMs: Number.isNaN(endMs) ? startMs : endMs };
  }
  let startMs: number | null = null;
  if (task.dtstart_local) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(task.dtstart_local)) {
      const ms = Date.parse(`${task.dtstart_local}T00:00:00.000Z`);
      startMs = Number.isNaN(ms) ? null : ms;
    } else {
      const wall =
        task.dtstart_local.length === 16
          ? `${task.dtstart_local}:00`
          : task.dtstart_local;
      const tz = effectiveSeriesTimezone(task.timezone, task.user_id);
      try {
        startMs = Date.parse(resolveWallTime(wall, tz).instantIso);
      } catch {
        const ms = Date.parse(`${wall}Z`);
        startMs = Number.isNaN(ms) ? null : ms;
      }
    }
  }
  const dueMs = task.due_at
    ? Date.parse(task.due_at)
    : task.due_date
      ? Date.parse(`${task.due_date.slice(0, 10)}T00:00:00.000Z`)
      : null;
  if (startMs === null) startMs = dueMs;
  if (startMs === null || Number.isNaN(startMs)) return null;
  const endMs = dueMs !== null && !Number.isNaN(dueMs) ? dueMs : startMs;
  return { startMs, endMs };
}

/**
 * Overlap of [startMs, endMs) with the query range [start, end): the range
 * start is inclusive and its end exclusive, so an interval ending exactly at
 * the range start and one starting exactly at the range end do not match. A
 * point interval (missing/empty DUE) matches when the point lies in
 * [start, end).
 */
function intervalOverlapsTimeRange(
  startMs: number,
  endMs: number,
  range: CalDavTimeRange,
): boolean {
  if (endMs <= startMs) {
    return (
      (range.startMs === null || startMs >= range.startMs) &&
      (range.endMs === null || startMs < range.endMs)
    );
  }
  return (
    (range.endMs === null || startMs < range.endMs) &&
    (range.startMs === null || endMs > range.startMs)
  );
}

// All-day occurrence instants are reminder times in the task timezone, not
// UTC midnights, so the generator's after/upTo instant bounds get two days
// of slack for all-day series (offset + reminder time) and the caller
// re-tests each occurrence against [date, date+duration) at UTC midnight,
// matching taskTimeRangeInterval. Timed series need no slack.
const TIME_RANGE_ALL_DAY_SLACK_MS = 2 * 24 * 60 * 60 * 1000;
// Bounded expansion work per recurring task per query. The floor covers
// slack/straddler occurrences before the first overlap; excluded series
// members in the window raise it up to the cap. A run of more exclusions
// (or sub-daily all-day slack occurrences) beyond the cap can therefore
// still be missed — a conscious bound, not unbounded generation.
const TIME_RANGE_OCCURRENCE_FLOOR = 100;
const TIME_RANGE_OCCURRENCE_CAP = 1000;

/**
 * Occurrence keys excluded from a series' expansion: EXDATE-sourced
 * cancellations already loaded on the base row (`exdates_json`, see
 * CALDAV_TASK_COLUMNS) plus, when the caller supplies them, the
 * RECURRENCE-ID override keys collected from the collection's exception
 * resources. An overridden instance is replaced by its own resource, which
 * the non-recurring path matches on its patched DTSTART/DUE, so the base
 * series must not also claim that instance at its original time.
 */
function excludedOccurrenceKeys(
  task: CalTask,
  overrideKeys: ReadonlySet<string> | undefined,
): Set<string> {
  const allDay =
    task.all_day === 1 ||
    task.all_day === true ||
    (task.due_date !== null && task.due_at === null);
  const options = {
    allDay,
    timezone: effectiveSeriesTimezone(task.timezone, task.user_id),
  };
  const excluded = new Set<string>(
    [...(overrideKeys ?? [])].map((value) =>
      canonicalStoredRecurrenceKey(value, options),
    ),
  );
  if (task.exdates_json) {
    try {
      const parsed: unknown = JSON.parse(task.exdates_json);
      if (Array.isArray(parsed)) {
        for (const value of parsed) {
          if (typeof value === "string" && value !== "") {
            excluded.add(canonicalStoredRecurrenceKey(value, options));
          }
        }
      }
    } catch {
      // Malformed stored JSON: treat as no EXDATE exclusions.
    }
  }
  return excluded;
}

function recurringTaskMatchesTimeRange(
  task: CalTask,
  range: CalDavTimeRange,
  baseInterval: { startMs: number; endMs: number },
  overrideKeys: ReadonlySet<string> | undefined,
): boolean {
  const allDay =
    task.all_day === 1 ||
    task.all_day === true ||
    (task.due_date !== null && task.due_at === null);
  // Per-occurrence duration preserves the non-recurring semantics: DUE minus
  // DTSTART when a distinct DUE exists, otherwise a point. A DATE occurrence
  // with no distinct DUE spans its day (end = next day), as RFC 5545 gives a
  // DATE DTSTART a one-day duration.
  const nominalDurationMs = Math.max(
    0,
    baseInterval.endMs - baseInterval.startMs,
  );
  const durationMs =
    allDay && nominalDurationMs === 0 ? 86_400_000 : nominalDurationMs;
  const excluded = excludedOccurrenceKeys(task, overrideKeys);
  const timezone = effectiveSeriesTimezone(task.timezone, task.user_id);
  const storedStart = task.dtstart_local as string;
  const dtstartLocal = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(storedStart)
    ? `${storedStart}:00`
    : storedStart;
  const slackMs = allDay ? TIME_RANGE_ALL_DAY_SLACK_MS : 0;
  // `after` is tuned back by the duration (minus 1ms for its strictness) so
  // an occurrence starting before the window but ending inside it is still
  // generated; `upTo` is the exclusive range end (timed) or that end plus
  // slack (all-day). Generation is capped, and the loop stops at the first
  // non-excluded overlapping occurrence.
  const occurrences = generateOccurrences(
    {
      rrule: task.rrule as string,
      dtstartLocal,
      timezone,
      count: task.recurrence_count,
      untilUtc:
        task.recurrence_until_utc && isUtcIso(task.recurrence_until_utc)
          ? task.recurrence_until_utc
          : null,
      untilDate: task.recurrence_until_date,
      wkst: task.wkst,
      clampPolicy: task.clamp_policy === "last-day" ? "last-day" : "skip",
      allDay,
      reminderTimeLocal: task.reminder_time_local,
    },
    {
      ...(range.startMs !== null
        ? { after: range.startMs - durationMs - slackMs - 1 }
        : {}),
      ...(range.endMs !== null
        ? { upTo: range.endMs + slackMs - (allDay ? 0 : 1) }
        : {}),
      limit: Math.min(
        TIME_RANGE_OCCURRENCE_CAP,
        Math.max(
          TIME_RANGE_OCCURRENCE_FLOOR,
          excluded.size + TIME_RANGE_OCCURRENCE_FLOOR,
        ),
      ),
    },
  );
  for (const occurrence of occurrences) {
    if (excluded.has(occurrence.occurrenceKey)) continue;
    const startMs = allDay
      ? Date.parse(`${occurrence.occurrenceKey}T00:00:00.000Z`)
      : Date.parse(occurrence.instantIso);
    if (!Number.isFinite(startMs)) continue;
    if (intervalOverlapsTimeRange(startMs, startMs + durationMs, range)) {
      return true;
    }
    // Occurrences are chronological; nothing later can overlap either.
    if (range.endMs !== null && startMs >= range.endMs) break;
  }
  return false;
}

/**
 * Interval of the original occurrence slot named by a base-inherited
 * RECURRENCE-ID exception: [RECURRENCE-ID, RECURRENCE-ID + duration), where
 * the duration is the base DTSTART→DUE span (`baseInterval`, which for an
 * unpatched exception is exactly its inherited interval), reusing the
 * expansion conventions — clamped at zero (a point) and, for all-day DATE
 * occurrences with no distinct DUE, one day. RECURRENCE-ID canonical forms
 * are a DATE (`YYYY-MM-DD`), a UTC ISO instant, or a local wall datetime
 * (legacy/restored rows); compact iCalendar forms are normalized the same
 * way. Wall datetimes resolve in the task timezone like task DTSTARTs.
 * Returns null when the recurrence-id cannot be parsed at all.
 */
function recurrenceIdSlotStartMs(task: CalTask): number | null {
  // The RECURRENCE-ID slot belongs to the base series, not the override's
  // patched date type/timezone.
  const allDay = recurrenceBaseAllDay(task);
  const timezone = effectiveSeriesTimezone(
    recurrenceBaseTimezone(task),
    task.user_id,
  );
  const rawCanonical = task.recurrence_id;
  if (!rawCanonical) return null;
  // Legacy all-day exceptions may store a UTC instant instead of a DATE key;
  // canonicalize against the base series so the slot matches.
  const canonical = canonicalStoredRecurrenceKey(rawCanonical, {
    allDay,
    timezone,
  });
  let startMs: number | null = null;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(canonical);
  const compactDate = /^(\d{4})(\d{2})(\d{2})$/.exec(canonical);
  const compactDateTime =
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i.exec(canonical);
  if (dateOnly || compactDate) {
    const [, y, mo, d] = (dateOnly ?? compactDate) as RegExpExecArray;
    const ms = Date.parse(`${y}-${mo}-${d}T00:00:00.000Z`);
    startMs = Number.isNaN(ms) ? null : ms;
  } else if (compactDateTime) {
    const [, y, mo, d, h, mi, s, z] = compactDateTime;
    startMs = recurrenceWallTimeMs(
      timezone,
      `${y}-${mo}-${d}T${h}:${mi}:${s}`,
      Boolean(z),
    );
  } else if (/Z$/i.test(canonical)) {
    const ms = Date.parse(canonical);
    startMs = Number.isNaN(ms) ? null : ms;
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?$/.test(canonical)) {
    const wall =
      canonical.length === 16 ? `${canonical}:00` : canonical;
    startMs = recurrenceWallTimeMs(timezone, wall, false);
  }
  if (startMs === null || Number.isNaN(startMs)) return null;
  return startMs;
}

function recurrenceIdTimeRangeInterval(
  task: CalTask,
  baseInterval: { startMs: number; endMs: number } | null,
): { startMs: number; endMs: number } | null {
  const startMs = recurrenceIdSlotStartMs(task);
  if (startMs === null) return null;
  const allDay = recurrenceBaseAllDay(task);
  const nominalDurationMs = baseInterval
    ? Math.max(0, baseInterval.endMs - baseInterval.startMs)
    : 0;
  const durationMs =
    allDay && nominalDurationMs === 0 ? 86_400_000 : nominalDurationMs;
  return { startMs, endMs: startMs + durationMs };
}

/**
 * Interval for a timing-patched override. An explicit DTSTART anchors its own
 * [DTSTART, DUE) interval. A DUE-only override inherits the base anchor
 * DTSTART only for round-trip serialization; matching it from that anchor
 * would span from the first occurrence to the patched DUE and cause
 * false positives in every window in between. For same-type DUE-only edits
 * use [RECURRENCE-ID, patched DUE), or [patched DUE - base duration, patched
 * DUE) when the DUE moved earlier than its slot; a date-type-changing
 * override carries its own DUE-only interval (the inherited DTSTART is
 * cleared).
 */
function timingPatchedOverrideInterval(
  task: CalTask,
  interval: { startMs: number; endMs: number } | null,
  baseInterval: { startMs: number; endMs: number } | null,
): { startMs: number; endMs: number } | null {
  if (!interval) return null;
  if (task.recurrence_dtstart_patched) return interval;
  const baseAllDay = recurrenceBaseAllDay(task);
  const currentAllDay =
    task.all_day === 1 ||
    task.all_day === true ||
    (task.due_date !== null && task.due_at === null);
  if (baseAllDay !== currentAllDay) return interval;
  const slotStartMs = recurrenceIdSlotStartMs(task);
  if (slotStartMs === null) return interval;
  let dueEndMs: number | null = null;
  if (!currentAllDay && task.due_at) {
    const ms = Date.parse(task.due_at);
    dueEndMs = Number.isNaN(ms) ? null : ms;
  } else if (task.due_date) {
    const ms = Date.parse(`${task.due_date.slice(0, 10)}T00:00:00.000Z`);
    dueEndMs = Number.isNaN(ms) ? null : ms;
  }
  if (dueEndMs === null) return interval;
  if (dueEndMs < slotStartMs) {
    // A DUE-only override can move the occurrence earlier than its original
    // RECURRENCE-ID slot (the serialized inherited DTSTART still precedes the
    // patched DUE). Match around the patched DUE instead of collapsing to a
    // point at the future slot. A date-only series with no distinct DUE has a
    // zero-width base interval; like the sibling all-day helpers, give the
    // moved occurrence a full day instead of a midnight point.
    const nominalDurationMs = baseInterval
      ? Math.max(0, baseInterval.endMs - baseInterval.startMs)
      : 0;
    const durationMs =
      baseAllDay && nominalDurationMs === 0 ? 86_400_000 : nominalDurationMs;
    return { startMs: dueEndMs - durationMs, endMs: dueEndMs };
  }
  return { startMs: slotStartMs, endMs: Math.max(slotStartMs, dueEndMs) };
}

/** Resolve a RECURRENCE-ID wall datetime (or a `Z`-suffixed compact one). */
function recurrenceWallTimeMs(
  timezone: string | null | undefined,
  wall: string,
  utc: boolean,
): number | null {
  if (utc) {
    const ms = Date.parse(`${wall}Z`);
    return Number.isNaN(ms) ? null : ms;
  }
  const tz =
    timezone && isValidTimeZone(timezone) ? timezone : "UTC";
  try {
    const ms = Date.parse(resolveWallTime(wall, tz).instantIso);
    return Number.isNaN(ms) ? null : ms;
  } catch {
    const ms = Date.parse(`${wall}Z`);
    return Number.isNaN(ms) ? null : ms;
  }
}

function taskMatchesTimeRange(
  task: CalTask,
  range: CalDavTimeRange,
  overrideKeys?: ReadonlySet<string>,
  baseInterval: { startMs: number; endMs: number } | null = null,
): boolean {
  const interval = taskTimeRangeInterval(task);
  if (task.recurrence_id) {
    if (!task.recurrence_timing_patched) {
      // Base-inherited timing matches by the RECURRENCE-ID occurrence slot,
      // not the base series interval — otherwise it shadows the base
      // instance in the base window and broad windows.
      const recurrenceInterval = recurrenceIdTimeRangeInterval(task, interval);
      if (recurrenceInterval) {
        return intervalOverlapsTimeRange(
          recurrenceInterval.startMs,
          recurrenceInterval.endMs,
          range,
        );
      }
      // Unparseable recurrence-id: fall through to the DTSTART/DUE interval.
    } else {
      const overrideInterval = timingPatchedOverrideInterval(
        task,
        interval,
        baseInterval,
      );
      if (overrideInterval) {
        return intervalOverlapsTimeRange(
          overrideInterval.startMs,
          overrideInterval.endMs,
          range,
        );
      }
    }
  }
  if (!interval) return false;
  // Non-recurring resources — including timing-patched RECURRENCE-ID
  // override virtual tasks (rrule null, recurrence_id set) — keep the exact
  // pre-expansion semantics against their own DTSTART/DUE interval.
  if (!task.rrule || !task.dtstart_local || task.recurrence_id) {
    return intervalOverlapsTimeRange(interval.startMs, interval.endMs, range);
  }
  try {
    return recurringTaskMatchesTimeRange(task, range, interval, overrideKeys);
  } catch {
    // An un-generatable stored rule (bad timezone/DTSTART shape) falls back
    // to the base interval rather than failing the whole query.
    return intervalOverlapsTimeRange(interval.startMs, interval.endMs, range);
  }
}

/**
 * RFC 4791 `valid-calendar-query` validation for a calendar-query
 * `<time-range>`: a present start/end attribute that does not parse as a
 * DATE/DATE-TIME (including impossible calendar dates the lenient range
 * parser would roll over), or an inverted/empty range, is a 400. Absent
 * attributes remain open bounds. Must run in this file because
 * timeRangeFromBody folds absent and unparseable attributes to the same
 * null; the raw attributes are re-read from the same scanner it uses.
 */
function invalidTimeRangeDetail(
  body: string,
  range: CalDavTimeRange,
): string | null {
  const tag = scanXmlTags(body).tags.find(
    (candidate) => !candidate.closing && candidate.local === "time-range",
  );
  if (!tag) return null;
  const bounds: Array<[string, number | null]> = [
    ["start", range.startMs],
    ["end", range.endMs],
  ];
  for (const [attr, ms] of bounds) {
    const raw = tag.attrs[attr];
    if (raw === undefined) continue;
    if (ms === null || !Number.isFinite(ms)) {
      return `time-range ${attr} is not a valid date or date-time.`;
    }
    try {
      parseDateValue(raw, "", `time-range ${attr}`);
    } catch {
      return `time-range ${attr} is not a valid date or date-time.`;
    }
  }
  if (
    range.startMs !== null &&
    range.endMs !== null &&
    range.endMs <= range.startMs
  ) {
    return "time-range end must be after start.";
  }
  return null;
}

export function handleReport(
  req: FastifyRequest,
  reply: FastifyReply,
  user: CalendarUser,
  collection: CalDavCollection,
  body: string,
): FastifyReply {
  // A body that is not even well-formed XML is a plain 400; the 403
  // supported-report/supported-filter preconditions below are reserved for
  // well-formed requests this server cannot service.
  if (!isWellFormedXml(body)) {
    return reply.code(400).send();
  }
  const kind = reportKind(body);
  if (!kind.multiget && !kind.query && !kind.sync) {
    return caldavError(reply, 403, "supported-report", "Unsupported REPORT.");
  }

  if (kind.sync) {
    return handleSyncCollection(req, reply, user, collection, body);
  }

  if (kind.multiget) {
    const requestedHrefs = extractHrefs(body);
    if (requestedHrefs.length > MAX_MULTIGET_HREFS) {
      return caldavError(
        reply,
        413,
        "valid-calendar-query",
        `calendar-multiget supports at most ${MAX_MULTIGET_HREFS} hrefs.`,
      );
    }
    const tags = tagsForUserTasks(user.id);
    const blocks: string[] = [];
    let responseBytes = 0;
    const pushBlock = (block: string): boolean => {
      responseBytes += Buffer.byteLength(block, "utf8");
      if (responseBytes > MAX_MULTIGET_RESPONSE_BYTES) return false;
      blocks.push(block);
      return true;
    };
    for (const rawHref of requestedHrefs) {
      const path = hrefPath(rawHref);
      const requestedHref = path || rawHref;
      const alias = collectionPathAliases(collection).find((prefix) =>
        path.startsWith(prefix),
      );
      const href = alias
        ? normalizeHref(path.slice(alias.length))
        : null;
      const resource = href ? resourceForCollectionHref(collection, href) : null;
      const task = resource?.task ?? null;
      if (!task) {
        if (!pushBlock(notFoundBlock(requestedHref))) {
          return caldavError(
            reply,
            413,
            "valid-calendar-query",
            "calendar-multiget response exceeds the size limit.",
          );
        }
        continue;
      }
      const taskTags = tags.get(task.id) ?? [];
      if (
        !pushBlock(
          calendarDataBlock(
            resourceHref(collection, task),
            etagFor(task, taskTags),
            calendarObjectForTask(task, taskTags),
          ),
        )
      ) {
        return caldavError(
          reply,
          413,
          "valid-calendar-query",
          "calendar-multiget response exceeds the size limit.",
        );
      }
    }
    return reply
      .code(207)
      .header("content-type", "application/xml; charset=utf-8")
      .send(multistatus(blocks));
  }

  const unsupported = unsupportedFilterPrecondition(body);
  if (unsupported) {
    return caldavError(
      reply,
      403,
      unsupported,
      "This release supports comp-filter VCALENDAR/VTODO only.",
    );
  }
  const components = componentFilters(body);
  if (components.includes("VEVENT")) {
    return caldavError(
      reply,
      403,
      "supported-calendar-component",
      "The CalDAV collection exposes VTODO only; use /api/calendar.ics for events.",
    );
  }
  if (
    components.some(
      (name) => name !== "VCALENDAR" && name !== "VTODO",
    )
  ) {
    return caldavError(
      reply,
      403,
      "supported-filter",
      "Unsupported component filter.",
    );
  }

  let tasks = resourcesForCollection(collection, true);
  const timeRange = timeRangeFromBody(body);
  if (timeRange) {
    const invalidRange = invalidTimeRangeDetail(body, timeRange);
    if (invalidRange) {
      return caldavError(reply, 400, "valid-calendar-query", invalidRange);
    }
    // RECURRENCE-ID exception resources already in this collection exclude
    // their instance from the base series' expansion (EXDATE-sourced ones
    // are also on the base row as exdates_json); the exception resources
    // themselves match below on their patched DTSTART/DUE, or — when their
    // timing is base-inherited — on their RECURRENCE-ID occurrence slot.
    const overridesByTask = new Map<string, Set<string>>();
    const baseIntervalsByTask = new Map<
      string,
      { startMs: number; endMs: number }
    >();
    for (const task of tasks) {
      if (!task.recurrence_id) {
        const interval = taskTimeRangeInterval(task);
        if (interval) baseIntervalsByTask.set(task.id, interval);
        continue;
      }
      const keys = overridesByTask.get(task.id) ?? new Set<string>();
      keys.add(
        canonicalStoredRecurrenceKey(task.recurrence_id, {
          allDay: recurrenceBaseAllDay(task),
          timezone: effectiveSeriesTimezone(
            recurrenceBaseTimezone(task),
            task.user_id,
          ),
        }),
      );
      overridesByTask.set(task.id, keys);
    }
    tasks = tasks.filter((task) =>
      taskMatchesTimeRange(
        task,
        timeRange,
        overridesByTask.get(task.id),
        baseIntervalsByTask.get(task.id) ?? null,
      ),
    );
  }
  const tags = tagsForUserTasks(user.id);
  return reply
    .code(207)
    .header("content-type", "application/xml; charset=utf-8")
    .send(
      multistatus(
        tasks.map((task) => {
          const taskTags = tags.get(task.id) ?? [];
          return calendarDataBlock(
            resourceHref(collection, task),
            etagFor(task, taskTags),
            calendarObjectForTask(task, taskTags),
          );
        }),
      ),
    );
}
