/**
 * Recurrence-exception write mapping, EXDATE reconciliation, and exception
 * activity journaling for CalDAV.
 */
import crypto from "node:crypto";
import { getDb } from "@morrow/db";
import { isValidTimeZone, newId, nowIso } from "@morrow/shared";
import {
  cancelPendingDeliveriesForOccurrence,
  resetExceptionSkippedDeliveriesForOccurrence,
} from "./deliveries.js";
import { publishAfterCommit, writeActivityTx } from "./httpSupport.js";
import { taskMutationService } from "./taskWrites.js";
import {
  CalDavIcsError,
  MAX_ICAL_SEQUENCE,
  parseDurationMinutes,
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
import { utcTimezone } from "./vtimezone.js";

export function canonicalRecurrenceId(
  value: ParsedDateValue | null,
  options: { allDay?: boolean; timezone?: string | null } = {},
): string | null {
  if (!value) return null;
  if (value.date) return value.date;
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

/**
 * Canonical occurrence key for an already-stored exception recurrence_id.
 * Pre-upgrade all-day rows may hold a UTC instant instead of the date key;
 * reads/lookups compare via this helper so legacy rows still match.
 */
export function canonicalStoredRecurrenceKey(
  key: string,
  options: { allDay?: boolean; timezone?: string | null } = {},
): string {
  if (
    options.allDay &&
    /^\d{4}-\d{2}-\d{2}T/.test(key) &&
    /Z$/i.test(key)
  ) {
    return wallFor(
      key,
      options.timezone && isValidTimeZone(options.timezone)
        ? options.timezone
        : "UTC",
    ).slice(0, 10);
  }
  return key;
}

function exceptionPatchFromParsed(
  parsed: ParsedVtodo,
  base: CalTask,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (parsed.summary !== null) {
    patch["title"] = parsed.summary.trim() || base.title;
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
    const minutes = parseDurationMinutes(parsed.duration);
    if (
      minutes === null ||
      minutes < 0 ||
      Object.is(minutes, -0) ||
      parsed.duration.trim().startsWith("-")
    ) {
      throw new CalDavIcsError(
        "invalid_duration",
        "DURATION must be a non-negative iCalendar duration within the supported calendar bound.",
      );
    }
    try {
      const addDuration = (baseMs: number): string => {
        const result = new Date(baseMs + minutes * 60_000);
        if (
          !Number.isFinite(baseMs) ||
          Number.isNaN(result.getTime()) ||
          result.getUTCFullYear() > 9999
        ) {
          throw new RangeError("DURATION result out of calendar range");
        }
        return result.toISOString();
      };
      if (parsed.dtstart.instant) {
        allDay = false;
        dueAt = addDuration(Date.parse(parsed.dtstart.instant));
        dueDate = null;
      } else if (parsed.dtstart.date) {
        allDay = true;
        dueDate = addDuration(
          Date.parse(`${parsed.dtstart.date}T00:00:00.000Z`),
        ).slice(0, 10);
        dueAt = null;
      }
    } catch {
      throw new CalDavIcsError(
        "invalid_duration",
        "DURATION cannot be applied to DTSTART.",
      );
    }
  }
  patch["dueAt"] = dueAt;
  patch["dueDate"] = dueDate;
  patch["allDay"] = allDay ? 1 : 0;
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
  const stem = baseHref.replace(/\.ics$/i, "");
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
    const candidate =
      attempt === 0
        ? `${stem}~ex-${hash}.ics`
        : `${stem}~ex-${hash}-${attempt}.ics`;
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
