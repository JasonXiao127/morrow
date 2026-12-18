/**
 * CalDAV task/exception/tag reads plus the shared select column list.
 * Virtual tasks represent recurrence exceptions in the same shape as base
 * task rows so serializers and collection queries handle both uniformly.
 */
import { getDb } from "@morrow/db";
import { newId, tagNameSchema, uuidSchema } from "@morrow/shared";
import { TASK_ACCESS_SQL } from "./access.js";
import { CalDavIcsError, type CalDavTag } from "./caldavVtodo.js";
import type {
  CalDavCollection,
  CalDavExceptionRow,
  CalTask,
} from "./caldavCore.js";

export const CALDAV_TASK_COLUMNS = `t.id, t.user_id, t.list_id, t.ical_uid,
  t.caldav_href, t.ical_sequence, t.title, t.notes, t.status, t.priority, t.due_at,
  t.due_date, t.all_day, t.timezone, t.remind_at, t.reminder_time_local,
  t.remind_offset_minutes, t.dtstart_local, t.next_occurrence_at,
  t.next_occurrence_local, t.rrule, t.recurrence_until_utc, t.recurrence_until_date,
  t.recurrence_count, t.occurrence_seq, t.wkst, t.recurrence_mode,
  t.clamp_policy, t.series_ended_at, t.completed_at,
  t.rev, t.created_at, t.updated_at,
  (SELECT json_group_array(
            json_object('id', a.id, 'filename', a.filename,
                        'mimeType', a.mime_type, 'bytes', a.bytes))
     FROM attachments a
    WHERE a.task_id = t.id AND a.deleted_at IS NULL) AS attachments_json,
  (SELECT json_group_array(e.recurrence_id)
     FROM task_recurrence_exceptions e
    WHERE e.task_id = t.id AND e.deleted_at IS NULL
      AND COALESCE(e.status, 'open') = 'cancelled'
      AND e.patch_json = '{}'
      AND e.ical_extra_json IS NULL) AS exdates_json`;

function collectionScope(collection: CalDavCollection): {
  where: string;
  params: unknown[];
} {
  if (collection.kind === "all") {
    return {
      where: TASK_ACCESS_SQL,
      params: [collection.viewerId, collection.viewerId, collection.viewerId],
    };
  }
  if (collection.kind === "inbox") {
    return {
      where:
        "t.user_id = ? AND (t.list_id IS NULL OR t.list_id = (SELECT id FROM lists WHERE user_id = ? AND is_inbox = 1 AND deleted_at IS NULL LIMIT 1))",
      params: [collection.viewerId, collection.viewerId],
    };
  }
  return { where: "t.list_id = ?", params: [collection.listId] };
}

function tasksForCollection(
  collection: CalDavCollection,
  includeCancelled: boolean,
): CalTask[] {
  const scope = collectionScope(collection);
  return getDb()
    .prepare(
      `SELECT ${CALDAV_TASK_COLUMNS}
         FROM tasks t
        WHERE ${scope.where} AND t.deleted_at IS NULL
          ${includeCancelled ? "" : "AND t.status != 'cancelled'"}
        ORDER BY t.updated_at DESC, t.id DESC`,
    )
    .all(...scope.params) as CalTask[];
}

export function tasksOwnedByUser(
  userId: string,
  includeCancelled: boolean,
): CalTask[] {
  return getDb()
    .prepare(
      `SELECT ${CALDAV_TASK_COLUMNS}
         FROM tasks t
        WHERE (${TASK_ACCESS_SQL}) AND t.deleted_at IS NULL
          ${includeCancelled ? "" : "AND t.status != 'cancelled'"}
        ORDER BY t.updated_at DESC, t.id DESC`,
    )
    .all(userId, userId, userId) as CalTask[];
}

export function taskForCollectionHref(
  collection: CalDavCollection,
  href: string,
): CalTask | null {
  const scope = collectionScope(collection);
  const row = getDb()
    .prepare(
      `SELECT ${CALDAV_TASK_COLUMNS}
         FROM tasks t
        WHERE ${scope.where} AND t.deleted_at IS NULL
          AND (t.caldav_href = ? OR (t.caldav_href IS NULL AND t.id || '.ics' = ?))`,
    )
    .get(...scope.params, href, href) as CalTask | undefined;
  return row ?? null;
}

export function taskForCollectionId(
  collection: CalDavCollection,
  id: string,
): CalTask | null {
  const scope = collectionScope(collection);
  const row = getDb()
    .prepare(
      `SELECT ${CALDAV_TASK_COLUMNS}
         FROM tasks t
        WHERE ${scope.where} AND t.deleted_at IS NULL AND t.id = ?`,
    )
    .get(...scope.params, id) as CalTask | undefined;
  return row ?? null;
}

const EXCEPTION_SELECT = `e.id AS exception_id, e.task_id AS exception_task_id,
  e.user_id AS exception_user_id, e.recurrence_id AS exception_recurrence_id,
  e.caldav_href AS exception_caldav_href, e.ical_sequence AS exception_ical_sequence,
  e.patch_json AS exception_patch_json,
  e.status AS exception_status, e.completed_at AS exception_completed_at,
  e.ical_extra_json AS exception_ical_extra_json, e.rev AS exception_rev,
  e.created_at AS exception_created_at, e.updated_at AS exception_updated_at`;

function exceptionFromRow(row: Record<string, unknown>): CalDavExceptionRow {
  return {
    id: String(row["exception_id"]),
    task_id: String(row["exception_task_id"]),
    user_id: String(row["exception_user_id"]),
    recurrence_id: String(row["exception_recurrence_id"]),
    caldav_href: String(row["exception_caldav_href"]),
    ical_sequence: Number(row["exception_ical_sequence"] ?? 0),
    patch_json: String(row["exception_patch_json"] ?? "{}"),
    status:
      row["exception_status"] === null ||
      row["exception_status"] === undefined
        ? null
        : String(row["exception_status"]),
    completed_at:
      row["exception_completed_at"] === null ||
      row["exception_completed_at"] === undefined
        ? null
        : String(row["exception_completed_at"]),
    ical_extra_json:
      row["exception_ical_extra_json"] === null ||
      row["exception_ical_extra_json"] === undefined
        ? null
        : String(row["exception_ical_extra_json"]),
    rev: Number(row["exception_rev"] ?? 1),
    created_at: String(row["exception_created_at"]),
    updated_at: String(row["exception_updated_at"]),
    deleted_at: null,
  };
}

function exceptionPatch(exception: CalDavExceptionRow): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(exception.patch_json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function virtualExceptionTask(
  row: Record<string, unknown>,
  exception: CalDavExceptionRow,
): CalTask {
  const base = row as unknown as CalTask;
  const patch = exceptionPatch(exception);
  const pick = <T>(key: string, fallback: T): T => {
    const value = patch[key];
    return value === undefined ? fallback : (value as T);
  };
  // Patched-vs-inherited timing discriminator (see CalDavTask): a bare
  // EXDATE patch is `{}`; explicit overrides always carry dueAt/dueDate/
  // allDay keys (exceptionPatchFromParsed fills them from the base when the
  // client sent no DUE), so key presence alone is meaningless for DUE.
  // An explicit DTSTART, however, is only stored when the client sent one,
  // and a DUE/all-day value differing from the base row is a real move.
  // Anything else inherits the base DTSTART/DUE verbatim.
  const baseAllDay =
    base.all_day === 1 ||
    base.all_day === true ||
    (base.due_date !== null && base.due_at === null);
  const dtstartPatched = "dtstartLocal" in patch;
  const timingPatched =
    dtstartPatched ||
    (patch["dueAt"] !== undefined && patch["dueAt"] !== base.due_at) ||
    (patch["dueDate"] !== undefined && patch["dueDate"] !== base.due_date) ||
    ("allDay" in patch && Boolean(patch["allDay"]) !== baseAllDay);
  const patchedAllDayValue = pick("allDay", base.all_day);
  const patchedAllDay =
    patchedAllDayValue === 1 || patchedAllDayValue === true;
  // RECURRENCE-ID belongs to the base series' date type/timezone; carrying
  // the base shape lets the serializer, reports, and delivery reset keep the
  // occurrence key timed even when the override moves to an all-day date.
  const typeChanged = "allDay" in patch && patchedAllDay !== baseAllDay;
  // An override that changes date type without supplying its own DTSTART
  // must not inherit the base's incompatible DTSTART (e.g. slicing a timed
  // base anchor down to a bogus DATE). Inherited timing is only valid while
  // both resources share the same date type.
  const dtstartLocal =
    "dtstartLocal" in patch
      ? ((patch["dtstartLocal"] as string | null | undefined) ?? null)
      : typeChanged
        ? null
        : base.dtstart_local;
  return {
    ...base,
    caldav_href: exception.caldav_href,
    title: pick("title", base.title),
    notes: pick("notes", base.notes),
    due_at: pick("dueAt", base.due_at),
    due_date: pick("dueDate", base.due_date),
    all_day: pick("allDay", base.all_day),
    timezone: pick("timezone", base.timezone),
    priority: pick("priority", base.priority),
    dtstart_local: dtstartLocal,
    status: exception.status ?? "open",
    completed_at: exception.completed_at,
    recurrence_id: exception.recurrence_id,
    recurrence_range: null,
    recurrence_timing_patched: timingPatched,
    recurrence_dtstart_patched: dtstartPatched,
    recurrence_base_all_day: baseAllDay,
    recurrence_base_timezone: base.timezone,
    rrule: null,
    recurrence_until_date: null,
    recurrence_count: null,
    rev: Math.max(base.rev, exception.rev),
    ical_sequence: Math.max(base.ical_sequence, exception.ical_sequence),
    created_at: exception.created_at,
    updated_at: exception.updated_at,
  };
}

function exceptionsForCollection(
  collection: CalDavCollection,
  includeCancelled: boolean,
): CalTask[] {
  const scope = collectionScope(collection);
  const rows = getDb()
    .prepare(
      `SELECT ${CALDAV_TASK_COLUMNS}, ${EXCEPTION_SELECT}
         FROM task_recurrence_exceptions e
         JOIN tasks t ON t.id = e.task_id
        WHERE ${scope.where} AND t.deleted_at IS NULL AND e.deleted_at IS NULL
          ${includeCancelled ? "" : "AND COALESCE(e.status, 'open') != 'cancelled'"}
        ORDER BY t.updated_at DESC, e.updated_at DESC`,
    )
    .all(...scope.params) as Array<Record<string, unknown>>;
  return rows.map((row) => virtualExceptionTask(row, exceptionFromRow(row)));
}

export function exceptionResourceForHref(
  collection: CalDavCollection,
  href: string,
): { task: CalTask; exception: CalDavExceptionRow } | null {
  const scope = collectionScope(collection);
  const row = getDb()
    .prepare(
      `SELECT ${CALDAV_TASK_COLUMNS}, ${EXCEPTION_SELECT}
         FROM task_recurrence_exceptions e
         JOIN tasks t ON t.id = e.task_id
        WHERE ${scope.where} AND t.deleted_at IS NULL AND e.deleted_at IS NULL
          AND e.caldav_href = ?
        LIMIT 1`,
    )
    .get(...scope.params, href) as Record<string, unknown> | undefined;
  if (!row) return null;
  const exception = exceptionFromRow(row);
  return { task: virtualExceptionTask(row, exception), exception };
}

export function exceptionResourceForId(
  collection: CalDavCollection,
  id: string,
): { task: CalTask; exception: CalDavExceptionRow } | null {
  const scope = collectionScope(collection);
  const row = getDb()
    .prepare(
      `SELECT ${CALDAV_TASK_COLUMNS}, ${EXCEPTION_SELECT}
         FROM task_recurrence_exceptions e
         JOIN tasks t ON t.id = e.task_id
        WHERE ${scope.where} AND t.deleted_at IS NULL AND e.deleted_at IS NULL
          AND e.id = ?
        LIMIT 1`,
    )
    .get(...scope.params, id) as Record<string, unknown> | undefined;
  if (!row) return null;
  const exception = exceptionFromRow(row);
  return { task: virtualExceptionTask(row, exception), exception };
}

/** Recurrence-exception virtual resources for every task the user can read. */
export function exceptionsAccessibleByUser(
  userId: string,
  includeCancelled: boolean,
): CalTask[] {
  const rows = getDb()
    .prepare(
      `SELECT ${CALDAV_TASK_COLUMNS}, ${EXCEPTION_SELECT}
         FROM task_recurrence_exceptions e
         JOIN tasks t ON t.id = e.task_id
        WHERE (${TASK_ACCESS_SQL}) AND t.deleted_at IS NULL
          AND e.deleted_at IS NULL
          ${includeCancelled ? "" : "AND COALESCE(e.status, 'open') != 'cancelled'"}
        ORDER BY t.updated_at DESC, e.updated_at DESC`,
    )
    .all(userId, userId, userId) as Array<Record<string, unknown>>;
  return rows.map((row) => virtualExceptionTask(row, exceptionFromRow(row)));
}

export function resourcesForCollection(
  collection: CalDavCollection,
  includeCancelled: boolean,
): CalTask[] {
  return [
    ...tasksForCollection(collection, includeCancelled),
    ...exceptionsForCollection(collection, includeCancelled),
  ];
}

export function resourceForCollectionHref(
  collection: CalDavCollection,
  href: string,
): { task: CalTask; exception: CalDavExceptionRow | null } | null {
  const base = taskForCollectionHref(collection, href);
  if (base) return { task: base, exception: null };
  const virtual = exceptionResourceForHref(collection, href);
  return virtual
    ? { task: virtual.task, exception: virtual.exception }
    : null;
}

export function taskForCollectionUid(
  collection: CalDavCollection,
  uid: string,
): CalTask | null {
  const scope = collectionScope(collection);
  const row = getDb()
    .prepare(
      `SELECT ${CALDAV_TASK_COLUMNS}
         FROM tasks t
        WHERE ${scope.where} AND t.deleted_at IS NULL
          AND (t.ical_uid = ? OR (t.ical_uid IS NULL AND t.id || '@morrow' = ?))`,
    )
    .get(...scope.params, uid, uid) as CalTask | undefined;
  return row ?? null;
}

export function tagsForUserTasks(userId: string): Map<string, CalDavTag[]> {
  const rows = getDb()
    .prepare(
      `SELECT tt.task_id, tg.name
         FROM task_tags tt
         JOIN tags tg ON tg.id = tt.tag_id
        WHERE tg.user_id = ? AND tg.deleted_at IS NULL
        ORDER BY lower(tg.name) ASC, tg.id ASC`,
    )
    .all(userId) as Array<{ task_id: string; name: string }>;
  const map = new Map<string, CalDavTag[]>();
  for (const row of rows) {
    const list = map.get(row.task_id) ?? [];
    list.push({ name: row.name });
    map.set(row.task_id, list);
  }
  return map;
}

export function tagsForTask(userId: string, taskId: string): CalDavTag[] {
  const rows = getDb()
    .prepare(
      `SELECT tg.name
         FROM tags tg
         JOIN task_tags tt ON tt.tag_id = tg.id
        WHERE tt.task_id = ? AND tg.user_id = ? AND tg.deleted_at IS NULL
        ORDER BY lower(tg.name) ASC, tg.id ASC`,
    )
    .all(taskId, userId) as Array<{ name: string }>;
  return rows;
}

export function applyCategories(
  userId: string,
  taskId: string,
  names: string[],
  now: string,
): void {
  const db = getDb();
  // Clients may send more categories than a task can carry. Rather than
  // rejecting the whole PUT, keep the first 20 after the usual trim +
  // case-insensitive dedupe (output order is sorted by the serializer).
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const rawName of names) {
    const name = rawName.trim();
    if (name === "") continue;
    const validated = tagNameSchema.safeParse(name);
    if (!validated.success) {
      throw new CalDavIcsError(
        "invalid_calendar_data",
        `CATEGORIES contains an invalid tag name: ${validated.error.issues[0]?.message ?? "invalid tag name"}.`,
      );
    }
    const cleanName = validated.data;
    const key = cleanName.toLocaleLowerCase("en-US");
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(cleanName);
  }
  const ids: string[] = [];
  for (const name of unique.slice(0, 20)) {
    const existing = db
      .prepare(
        `SELECT id FROM tags
          WHERE user_id = ? AND lower(name) = lower(?) AND deleted_at IS NULL
          LIMIT 1`,
      )
      .get(userId, name) as { id: string } | undefined;
    if (existing) {
      ids.push(existing.id);
    } else {
      const id = newId();
      db.prepare(
        `INSERT INTO tags (id, user_id, name, color, rev, created_at, updated_at)
         VALUES (?, ?, ?, NULL, 1, ?, ?)`,
      ).run(id, userId, name, now, now);
      ids.push(id);
    }
  }
  // Only this user's task_tags membership is replaced; shared-list co-owners
  // keep their own labels.
  db.prepare(
    `DELETE FROM task_tags
      WHERE task_id = ?
        AND tag_id IN (SELECT id FROM tags WHERE user_id = ?)`,
  ).run(taskId, userId);
  const insert = db.prepare(
    "INSERT OR IGNORE INTO task_tags (task_id, tag_id, created_at) VALUES (?, ?, ?)",
  );
  for (const tagId of ids) insert.run(taskId, tagId, now);
}

/**
 * Legacy compatibility: a top-level `<uuid>.ics` href still becomes that UUID
 * task id, matching the pre-Round-4 endpoint. Custom/non-UUID paths use a
 * generated id and are addressed by `caldav_href`.
 */
export function idFromHref(href: string): string | null {
  if (href.includes("/")) return null;
  const base = href.replace(/\.ics$/i, "");
  if (!uuidSchema.safeParse(base).success) return null;
  const taken = getDb().prepare("SELECT 1 AS taken FROM tasks WHERE id = ?").get(base);
  return taken ? null : base;
}
