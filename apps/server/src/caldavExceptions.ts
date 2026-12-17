/**
 * Recurrence-exception write mapping, EXDATE reconciliation, and exception
 * activity journaling for CalDAV.
 */
import crypto from "node:crypto";
import { getDb } from "@morrow/db";
import {
  isValidTimeZone,
  newId,
  nowIso,
  taskTitleSchema,
} from "@morrow/shared";
import {
  cancelPendingDeliveriesForOccurrence,
  resetExceptionSkippedDeliveriesForOccurrence,
} from "./deliveries.js";
import { publishAfterCommit, writeActivityTx } from "./httpSupport.js";
import { taskMutationService } from "./taskWrites.js";
import {
  CalDavIcsError,
  MAX_ICAL_SEQUENCE,
  applyIcsDuration,
  parseIcsDurationParts,
  priorityFromIcal,
  type ParsedDateValue,
  type ParsedVtodo,
} from "./caldavVtodo.js";
import {
  wallFor,
  type CalDavCollection,
  type CalDavExceptionRow,
  type CalTask,
} from "./caldavCore.js";
import {
  exceptionResourceForHref,
  exceptionResourceForId,
  taskForCollectionHref,
} from "./caldavStore.js";
import { canonicalStoredRecurrenceKey } from "./recurrenceKeys.js";
import { utcTimezone } from "./vtimezone.js";

export { canonicalStoredRecurrenceKey };

export function canonicalRecurrenceId(
  value: ParsedDateValue | null,
  options: { allDay?: boolean; timezone?: string | null } = {},
): string | null {
  if (!value) return null;
  if (value.date) {
    // A DATE RECURRENCE-ID/EXDATE only has meaning against an all-day series.
    if (options.allDay === false) return null;
    return value.date;
  }
  if (!value.instant) return null;
  if (options.allDay) {
    // All-day series use wall-date occurrence keys; canonicalize a datetime
    // EXDATE/RECURRENCE-ID into the task's local date so it matches them.
    return wallFor(
      value.instant,
      options.timezone && isValidTimeZone(options.timezone)
        ? options.timezone
        : "UTC",
    ).slice(0, 10);
  }
  return value.instant;
}

function exceptionPatchFromParsed(
  parsed: ParsedVtodo,
  base: CalTask,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (parsed.summary !== null) {
    const rawTitle = parsed.summary.trim() || base.title;
    const validatedTitle = taskTitleSchema.safeParse(rawTitle);
    if (!validatedTitle.success) {
      throw new CalDavIcsError(
        "invalid_title",
        `SUMMARY is not a valid task title: ${validatedTitle.error.issues[0]?.message ?? "invalid title"}.`,
      );
    }
    patch["title"] = validatedTitle.data;
  }
  if (parsed.description !== null) patch["notes"] = parsed.description;
  if (parsed.priority !== null) {
    patch["priority"] = priorityFromIcal(parsed.priority);
  }
  const clientZone = [parsed.dtstart?.tzid, parsed.due?.tzid].find(
    (value): value is string =>
      Boolean(value) &&
      isValidTimeZone(value as string) &&
      !utcTimezone(value as string),
  );
  const tz =
    clientZone ??
    (base.timezone && isValidTimeZone(base.timezone)
      ? base.timezone
      : "UTC");
  const explicitTiming = parsed.due !== null || parsed.dtstart !== null;
  let allDay = base.all_day === 1 || base.all_day === true;
  let dueAt = base.due_at;
  let dueDate = base.due_date;
  if (parsed.due?.date) {
    allDay = true;
    dueDate = parsed.due.date;
    dueAt = null;
  } else if (parsed.due?.instant) {
    allDay = false;
    dueAt = parsed.due.instant;
    dueDate = null;
  } else if (parsed.dtstart?.date) {
    allDay = true;
    dueDate = parsed.dtstart.date;
    dueAt = null;
  } else if (parsed.dtstart?.instant) {
    allDay = false;
    dueAt = parsed.dtstart.instant;
    dueDate = null;
  }
  if (!parsed.due && parsed.duration && parsed.dtstart) {
    const parts = parseIcsDurationParts(parsed.duration);
    if (!parts || parts.negative) {
      throw new CalDavIcsError(
        "invalid_duration",
        "DURATION must be a non-negative iCalendar duration within the supported calendar bound.",
      );
    }
    const durationZone =
      parsed.dtstart.tzid && isValidTimeZone(parsed.dtstart.tzid)
        ? parsed.dtstart.tzid
        : "UTC";
    const applied = applyIcsDuration(
      { date: parsed.dtstart.date, instant: parsed.dtstart.instant },
      parts,
      durationZone,
    );
    if (!applied) {
      throw new CalDavIcsError(
        "invalid_duration",
        "DURATION cannot be applied to DTSTART.",
      );
    }
    if (applied.date) {
      allDay = true;
      dueDate = applied.date;
      dueAt = null;
    } else if (applied.instant) {
      allDay = false;
      dueAt = applied.instant;
      dueDate = null;
    }
  }
  // A RECURRENCE-ID override that carries only e.g. SUMMARY/STATUS should
  // inherit the base task's timing. Persist timing keys only when the client
  // actually supplied DTSTART/DUE/DURATION, so a later base reschedule flows
  // through instead of freezing the old inherited slot. `override` marks this
  // as an explicit client override (isExdateException must not mistake an
  // empty-patch override for a bare EXDATE cancellation).
  if (explicitTiming) {
    patch["dueAt"] = dueAt;
    patch["dueDate"] = dueDate;
    patch["allDay"] = allDay ? 1 : 0;
  }
  patch["override"] = true;
  // A timezone override must not reinterpret an inherited base DTSTART wall
  // clock. Only store it when the override resource carries its own DTSTART;
  // otherwise the virtual exception inherits base fields in base timezone.
  if (clientZone && parsed.dtstart) patch["timezone"] = clientZone;
  if (parsed.dtstart?.date) {
    patch["dtstartLocal"] = parsed.dtstart.date;
  } else if (parsed.dtstart?.instant) {
    patch["dtstartLocal"] = wallFor(parsed.dtstart.instant, tz);
  }
  return patch;
}

export type StoredException = {
  id: string;
  recurrence_id: string;
  caldav_href: string;
  patch_json: string;
  status: string | null;
  ical_extra_json: string | null;
};

/**
 * An EXDATE-created cancellation is a bare cancelled exception: no client
 * patch and no extra iCalendar fields. Explicit RECURRENCE-ID overrides always
 * carry a patch (even an empty edit stores due/all-day keys), so they are
 * never removed by a client that drops an EXDATE line.
 */
export function isExdateException(row: StoredException): boolean {
  return (
    row.status === "cancelled" &&
    row.patch_json === "{}" &&
    row.ical_extra_json === null
  );
}

/**
 * The base resource emits EXDATE for EXDATE-sourced cancellations. When such
 * an exception is deleted or converted to an explicit override, the base
 * representation changes too; touch the base so the journal gives sync clients
 * an update for it (not just a tombstone for the exception).
 */
export function touchBaseForExdateChange(taskId: string, now: string): void {
  taskMutationService.bumpRev(taskId, now);
}

/**
 * Journal the old href before an exception resource is renamed in place.
 * The exception update trigger writes the new href; without this tombstone a
 * sync client keeps the old resource forever.
 */
function journalExceptionRename(
  taskId: string,
  exceptionId: string,
  oldHref: string,
  now: string,
): void {
  getDb()
    .prepare(
      `INSERT INTO caldav_changes
         (collection, user_id, task_id, href, change_type, changed_at,
          exception_id)
       SELECT
         CASE
           WHEN t.list_id IS NULL THEN 'inbox'
           WHEN EXISTS (
             SELECT 1 FROM lists l
              WHERE l.id = t.list_id AND l.is_inbox = 1
                AND l.user_id = t.user_id
           ) THEN 'inbox'
           ELSE t.list_id
         END,
         t.user_id, t.id, ?, 'delete', ?, ?
         FROM tasks t WHERE t.id = ?`,
    )
    .run(oldHref, now, exceptionId, taskId);
}

function uniqueExdateHref(
  collection: CalDavCollection,
  taskId: string,
  baseHref: string,
  recurrenceId: string,
): string {
  const segments = baseHref.split("/");
  const filename = segments[segments.length - 1] ?? baseHref;
  const prefixSegments = segments.slice(0, -1);
  const stem = filename.replace(/\.ics$/i, "");
  const hash = crypto
    .createHash("sha1")
    .update(recurrenceId)
    .digest("hex")
    .slice(0, 10);
  const sameTask = getDb().prepare(
    `SELECT 1 AS found FROM task_recurrence_exceptions
      WHERE task_id = ? AND caldav_href = ? AND deleted_at IS NULL`,
  );
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix =
      attempt === 0 ? `~ex-${hash}.ics` : `~ex-${hash}-${attempt}.ics`;
    // normalizeHref caps each path segment at 128 characters. Keep the
    // generated exception href within that limit by trimming the base stem
    // and preserving the directory prefix (total path stays <= 512 too).
    const maxStemLength = Math.max(1, 128 - suffix.length);
    const trimmedStem = stem.length > maxStemLength
      ? stem.slice(0, maxStemLength)
      : stem;
    let candidate = [...prefixSegments, `${trimmedStem}${suffix}`].join("/");
    if (candidate.length > 512) {
      const excess = candidate.length - 512;
      const shortened = trimmedStem.slice(0, Math.max(1, trimmedStem.length - excess));
      candidate = [...prefixSegments, `${shortened}${suffix}`].join("/");
    }
    if (candidate === baseHref) continue;
    if (sameTask.get(taskId, candidate)) continue;
    // The exception and base namespaces share one collection. Refuse names
    // that would shadow another task or another series' exception.
    if (taskForCollectionHref(collection, candidate)) continue;
    if (exceptionResourceForHref(collection, candidate)) continue;
    return candidate;
  }
  throw new CalDavIcsError(
    "exdate_href_conflict",
    "Could not allocate a unique href for the excluded occurrence.",
    409,
    "valid-calendar-data",
  );
}

/**
 * Reconcile the base series' EXDATE set. Runs inside the caller's transaction
 * so a failed exception write cannot leave a committed base with half-applied
 * exclusions. Removing an EXDATE reopens the occurrence by soft-deleting only
 * the EXDATE-sourced exception.
 */
export function syncExdates(
  collection: CalDavCollection,
  base: {
    id: string;
    user_id: string;
    all_day?: number | boolean;
    timezone?: string | null;
  },
  exdates: ParsedDateValue[],
  baseHref: string,
): void {
  const db = getDb();
  const now = nowIso();
  const allDay =
    base.all_day === 1 || base.all_day === true;
  const desired = new Map<string, ParsedDateValue>();
  for (const value of exdates) {
    if (value.date && !allDay) {
      throw new CalDavIcsError(
        "invalid_calendar_data",
        "EXDATE;VALUE=DATE requires an all-day series.",
      );
    }
    const recurrenceId = canonicalRecurrenceId(value, {
      allDay,
      timezone: base.timezone,
    });
    if (recurrenceId) desired.set(recurrenceId, value);
  }
  const existing = db
    .prepare(
      `SELECT id, recurrence_id, caldav_href, patch_json, status,
              ical_extra_json
         FROM task_recurrence_exceptions
        WHERE task_id = ? AND deleted_at IS NULL`,
    )
    .all(base.id) as StoredException[];
  const byRecurrence = new Map(
    existing.map((row) => [
      canonicalStoredRecurrenceKey(row.recurrence_id, {
        allDay,
        timezone: base.timezone,
      }),
      row,
    ]),
  );

  const remove = db.prepare(
    `UPDATE task_recurrence_exceptions
        SET deleted_at = ?, rev = rev + 1, updated_at = ?
      WHERE id = ?`,
  );
  for (const row of existing) {
    const rowKey = canonicalStoredRecurrenceKey(row.recurrence_id, {
      allDay,
      timezone: base.timezone,
    });
    if (isExdateException(row) && !desired.has(rowKey)) {
      remove.run(now, now, row.id);
      resetExceptionSkippedDeliveriesForOccurrence(
        db,
        base.id,
        rowKey,
        new Date(now),
      );
    }
  }

  const insert = db.prepare(
    `INSERT INTO task_recurrence_exceptions
       (id, task_id, user_id, recurrence_id, caldav_href, patch_json,
        status, completed_at, ical_extra_json, rev, created_at,
        updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, '{}', 'cancelled', NULL, NULL, 1, ?, ?, NULL)`,
  );
  for (const recurrenceId of desired.keys()) {
    const row = byRecurrence.get(recurrenceId);
    if (row) {
      // An explicit client override always wins over EXDATE cancellation.
      continue;
    }
    insert.run(
      newId(),
      base.id,
      base.user_id,
      recurrenceId,
      uniqueExdateHref(collection, base.id, baseHref, recurrenceId),
      now,
      now,
    );
    // EXDATE is a cancellation exception too; a delivery enqueued before the
    // base PUT must not send for the excluded occurrence.
    cancelPendingDeliveriesForOccurrence(
      db,
      base.id,
      recurrenceId,
      "occurrence cancelled",
      new Date(now),
    );
  }
}

export function liveExceptionByRecurrence(
  taskId: string,
  recurrenceId: string,
): CalDavExceptionRow | null {
  const db = getDb();
  const task = db
    .prepare("SELECT all_day, timezone FROM tasks WHERE id = ?")
    .get(taskId) as
    | { all_day: number; timezone: string | null }
    | undefined;
  const allDay = task?.all_day === 1;
  const canonicalInput = canonicalStoredRecurrenceKey(recurrenceId, {
    allDay,
    timezone: task?.timezone,
  });
  const rows = db
    .prepare(
      `SELECT * FROM task_recurrence_exceptions
        WHERE task_id = ? AND deleted_at IS NULL
        ORDER BY created_at ASC, id ASC`,
    )
    .all(taskId) as CalDavExceptionRow[];
  for (const row of rows) {
    if (
      canonicalStoredRecurrenceKey(row.recurrence_id, {
        allDay,
        timezone: task?.timezone,
      }) === canonicalInput
    ) {
      return row;
    }
  }
  return null;
}

export function upsertException(
  collection: CalDavCollection,
  parsed: ParsedVtodo,
  base: CalTask,
  existing: { task: CalTask; exception: CalDavExceptionRow } | null,
  href: string,
  recurrenceId: string,
): CalTask {
  const now = nowIso();
  const patch = exceptionPatchFromParsed(parsed, base);
  const status =
    parsed.status === "COMPLETED"
      ? "done"
      : parsed.status === "CANCELLED"
        ? "cancelled"
        : "open";
  const completedAt =
    status === "done"
      ? (parsed.completed ??
        (existing?.exception.completed_at ?? now))
      : null;
  const nextRev = existing ? existing.exception.rev + 1 : 1;
  const nextSequence = Math.max(
    existing?.exception.ical_sequence ?? 0,
    Math.min(parsed.sequence ?? 0, MAX_ICAL_SEQUENCE),
  );

  const db = getDb();
  // Journal scheme (see domain undo): `task.recurrence_exception.upsert`
  // carries full exception-row snapshots — before = prior row (null when
  // this PUT creates the exception), after = the row as written. The delete
  // path below journals `task.recurrence_exception.delete` with
  // before = deleted row, after = null. Legacy `task.recurrence_exception`
  // rows (partial {recurrenceId, status, href} after) remain non-undoable.
  const write = db.transaction(() => {
    const priorRow = existing
      ? (db
          .prepare(
            "SELECT * FROM task_recurrence_exceptions WHERE id = ?",
          )
          .get(existing.exception.id) as CalDavExceptionRow | undefined) ??
        existing.exception
      : null;
    const priorSnapshot = priorRow ? { ...priorRow } : null;
    let writtenId = existing?.exception.id ?? null;
    if (existing) {
      if (existing.exception.caldav_href !== href) {
        journalExceptionRename(
          existing.exception.task_id,
          existing.exception.id,
          existing.exception.caldav_href,
          now,
        );
      }
      db.prepare(
        `UPDATE task_recurrence_exceptions
            SET recurrence_id = ?, caldav_href = ?, ical_sequence = ?,
                patch_json = ?, status = ?, completed_at = ?, rev = ?,
                updated_at = ?
          WHERE id = ?`,
      ).run(
        recurrenceId,
        href,
        nextSequence,
        JSON.stringify(patch),
        status,
        completedAt,
        nextRev,
        now,
        existing.exception.id,
      );
      if (isExdateException(existing.exception)) {
        touchBaseForExdateChange(base.id, now);
      }
    } else {
      const id = newId();
      writtenId = id;
      db.prepare(
        `INSERT INTO task_recurrence_exceptions
           (id, task_id, user_id, recurrence_id, caldav_href, ical_sequence,
            patch_json, status, completed_at, ical_extra_json, rev, created_at,
            updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)`,
      ).run(
        id,
        base.id,
        base.user_id,
        recurrenceId,
        href,
        nextSequence,
        JSON.stringify(patch),
        status,
        completedAt,
        nextRev,
        now,
        now,
      );
    }

    // A terminal occurrence must cancel reminders already queued for exactly
    // this occurrence. The delivery ledger keeps a skipped row so the
    // cancellation is visible; reopening the exception (or updating an open
    // exception to terminal) reverses only those marker rows below. If a
    // terminal resource moves to a different RECURRENCE-ID, the old occurrence
    // reopens even when the new target is also terminal.
    const priorRecurrenceId = existing
      ? canonicalStoredRecurrenceKey(existing.exception.recurrence_id, {
          allDay: base.all_day === 1 || base.all_day === true,
          timezone: base.timezone,
        })
      : null;
    const priorTerminal =
      existing !== null &&
      (existing.exception.status === "done" ||
        existing.exception.status === "cancelled");
    if (status === "done" || status === "cancelled") {
      cancelPendingDeliveriesForOccurrence(
        db,
        base.id,
        recurrenceId,
        status === "done" ? "occurrence completed" : "occurrence cancelled",
        new Date(now),
      );
    }
    if (priorTerminal) {
      if (priorRecurrenceId !== recurrenceId) {
        resetExceptionSkippedDeliveriesForOccurrence(
          db,
          base.id,
          priorRecurrenceId!,
          new Date(now),
        );
      } else if (status === "open") {
        resetExceptionSkippedDeliveriesForOccurrence(
          db,
          base.id,
          recurrenceId,
          new Date(now),
        );
      }
    }

    const afterRow = writtenId
      ? (db
          .prepare(
            "SELECT * FROM task_recurrence_exceptions WHERE id = ?",
          )
          .get(writtenId) as CalDavExceptionRow | undefined)
      : undefined;
    writeActivityTx({
      batchId: newId(),
      opId: null,
      actorId: collection.viewerId,
      action: "task.recurrence_exception.upsert",
      entityType: "task",
      entityId: base.id,
      before: priorSnapshot,
      after: afterRow ? { ...afterRow } : { recurrenceId, status, href },
      summary: `Updated recurrence exception for "${base.title}"`,
    });
  });
  write();

  try {
    publishAfterCommit({
      type: "task.recurrence_exception",
      entityKind: "task",
      entityId: base.id,
      rev: nextRev,
    });
  } catch {
    // SSE is best-effort; the CalDAV write already committed.
  }

  const fresh = exceptionResourceForHref(collection, href);
  if (fresh) return fresh.task;
  const byId = existing
    ? exceptionResourceForId(collection, existing.exception.id)
    : null;
  if (byId) return byId.task;
  throw new CalDavIcsError(
    "write_failed",
    "The recurrence exception was not persisted.",
    500,
    "valid-calendar-data",
  );
}
