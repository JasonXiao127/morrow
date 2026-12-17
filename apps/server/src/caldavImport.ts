/**
 * ICS file import into a CalDAV-list-backed collection: target resolution,
 * per-object conflict/fingerprint checks, and no-throw item outcomes.
 */
import { getDb } from "@morrow/db";
import { isValidTimeZone, newId, resolveWallTime } from "@morrow/shared";
import { canAccessList } from "./access.js";
import {
  canonicalFingerprintRrule,
  fingerprintInstant,
  fingerprintParts,
  importFingerprint,
  type ImportedIcsObject,
} from "./icsImport.js";
import {
  collectionPath,
  type CalendarUser,
  type CalDavCollection,
  type CalTask,
} from "./caldavCore.js";
import { INBOX_COLLECTION } from "./caldavSync.js";
import { caldavHrefFor, type ParsedVtodo } from "./caldavVtodo.js";
import { CALDAV_TASK_COLUMNS, tagsForTask } from "./caldavStore.js";
import {
  completedOccurrenceKey,
  upsertTask,
} from "./caldavTaskWrites.js";

export interface ImportTarget {
  listId: string | null;
  collection: CalDavCollection;
}

export type ImportItemStatus =
  | "imported"
  | "updated"
  | "unchanged"
  | "conflict"
  | "stale"
  | "failed";

export interface ImportItemResult {
  index: number;
  uid: string | null;
  status: ImportItemStatus;
  taskId?: string;
  detail?: string;
}

function inboxListRow(userId: string): { id: string } | null {
  const row = getDb()
    .prepare(
      `SELECT id FROM lists
        WHERE user_id = ? AND is_inbox = 1 AND deleted_at IS NULL
        LIMIT 1`,
    )
    .get(userId) as { id: string } | undefined;
  return row ?? null;
}

export function importTarget(user: CalendarUser, requested: string | null): ImportTarget | null {
  const db = getDb();
  let listId: string | null = null;
  let collectionKey: string | null = null;
  if (requested !== null) {
    const row = db
      .prepare(
        `SELECT id, caldav_slug, user_id, is_inbox FROM lists
          WHERE (id = ? OR caldav_slug = ?) AND deleted_at IS NULL
          ORDER BY CASE WHEN user_id = ? THEN 0 ELSE 1 END, id ASC
          LIMIT 1`,
      )
      .get(requested, requested, user.id) as
      | {
          id: string;
          caldav_slug: string | null;
          user_id: string;
          is_inbox: number;
        }
      | undefined;
    // A missing list and an inaccessible list both return null so a member
    // cannot probe another account's list ids.
    if (!row || !canAccessList(user.id, row.id)) return null;
    if (row.is_inbox === 1) {
      // The Inbox is represented as list_id NULL everywhere else; keep that
      // invariant so the partial unique identity index applies.
      listId = null;
      collectionKey = INBOX_COLLECTION;
    } else {
      listId = row.id;
      // A list owned by another user is addressed by its UUID; its owner's
      // slug can collide with the viewer's own collection key.
      collectionKey =
        row.user_id === user.id ? (row.caldav_slug ?? row.id) : row.id;
    }
  } else {
    listId = null;
    collectionKey = INBOX_COLLECTION;
  }
  const key = collectionKey ?? INBOX_COLLECTION;
  return {
    listId,
    collection: {
      key,
      journalKey: listId ?? INBOX_COLLECTION,
      path: collectionPath(key),
      name: "ICS import",
      color: null,
      kind: listId ? "list" : "inbox",
      listId,
      ownerId: user.id,
      shared: false,
      viewerId: user.id,
    },
  };
}

function taskForImportUid(
  userId: string,
  target: ImportTarget,
  uid: string,
): CalTask | null {
  const inboxId = inboxListRow(userId)?.id ?? null;
  const isInboxTarget = target.listId === null || target.listId === inboxId;
  const where = isInboxTarget
    ? inboxId
      ? "t.user_id = ? AND (t.list_id IS NULL OR t.list_id = ?)"
      : "t.user_id = ? AND t.list_id IS NULL"
    : "t.list_id = ?";
  const params = isInboxTarget
    ? inboxId
      ? [userId, inboxId]
      : [userId]
    : [target.listId];
  const row = getDb()
    .prepare(
      `SELECT ${CALDAV_TASK_COLUMNS}
         FROM tasks t
        WHERE ${where} AND t.deleted_at IS NULL
          AND (t.ical_uid = ? OR (t.ical_uid IS NULL AND t.id || '@morrow' = ?))
        LIMIT 1`,
    )
    .get(...params, uid, uid) as CalTask | undefined;
  return row ?? null;
}

function importFingerprintForTask(
  task: CalTask,
  tagNames: string[],
  fallbackTimezone: string,
  overrides: { status?: string; completed?: string | null } = {},
): string {
  const allDay =
    task.all_day === 1 ||
    task.all_day === true ||
    (task.due_date !== null && task.due_at === null);
  let dtstartDate: string | null = null;
  let dtstartInstant: string | null = null;
  if (task.dtstart_local) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(task.dtstart_local)) {
      dtstartDate = task.dtstart_local;
    } else if (allDay) {
      dtstartDate = task.dtstart_local.slice(0, 10);
    } else {
      const tz =
        task.timezone && isValidTimeZone(task.timezone)
          ? task.timezone
          : fallbackTimezone;
      try {
        dtstartInstant = resolveWallTime(task.dtstart_local, tz).instantIso;
      } catch {
        dtstartInstant = null;
      }
    }
  }
  return fingerprintParts({
    summary: task.title,
    description: task.notes,
    dueDate: allDay ? task.due_date : task.due_at ? null : task.due_date,
    dueInstant: allDay ? null : task.due_at,
    dtstartDate,
    dtstartInstant,
    status: overrides.status ?? task.status,
    completed:
      overrides.completed !== undefined
        ? overrides.completed
        : task.completed_at,
    priority: task.priority,
    categories: tagNames,
    rrule: canonicalFingerprintRrule(
      task.rrule,
      task.recurrence_count,
      task.recurrence_until_utc,
      task.recurrence_until_date,
    ),
    alarmRelative:
      task.remind_offset_minutes !== null
        ? task.remind_offset_minutes
        : null,
    alarmAbsolute:
      task.remind_offset_minutes === null ? task.remind_at : null,
  });
}

function importedAsParsedVtodo(
  object: ImportedIcsObject,
  uid: string,
): ParsedVtodo {
  return {
    component: "VTODO",
    method: null,
    uid,
    summary: object.summary,
    description: object.description,
    due: object.due,
    dtstart: object.dtstart,
    duration: null,
    status: object.status,
    completed: object.completed,
    priority: object.priority,
    categories: object.categories,
    sequence: object.sequence,
    rrule: object.rrule,
    recurrenceId: null,
    recurrenceRange: null,
    exdates: [],
    alarms: object.alarms,
  };
}

function safeTagNames(userId: string, taskId: string): string[] {
  return tagsForTask(userId, taskId).map((tag) => tag.name);
}

/**
 * Import one parsed object into a target list. Returns no-throw outcomes so
 * one bad/conflicting object never stops the rest of the file.
 */
function importOneObject(
  user: CalendarUser,
  target: ImportTarget,
  object: ImportedIcsObject,
): ImportItemResult {
  const uid = object.uid?.trim() || null;
  const existing = uid ? taskForImportUid(user.id, target, uid) : null;
  if (existing) {
    if (object.sequence < existing.ical_sequence) {
      return {
        index: object.index,
        uid,
        status: "stale",
        taskId: existing.id,
        detail: `SEQUENCE ${object.sequence} is older than the stored ${existing.ical_sequence}; left unchanged.`,
      };
    }
    if (object.sequence === existing.ical_sequence) {
      const tagNames = safeTagNames(user.id, existing.id);
      const fallbackTimezone = isValidTimeZone(user.timezone)
        ? user.timezone
        : "UTC";
      const targetFingerprint = importFingerprintForTask(
        existing,
        tagNames,
        fallbackTimezone,
      );
      let same = importFingerprint(object) === targetFingerprint;
      if (!same && existing.rrule && object.status === "COMPLETED" && uid) {
        // A recurring series stays status=open after each completed
        // occurrence (the completion is a task_completions row and the
        // series anchor advances). Re-importing the same completed VTODO at
        // equal SEQUENCE must be idempotent rather than a conflict.
        const parsedForKey = importedAsParsedVtodo(object, uid);
        const tz =
          existing.timezone && isValidTimeZone(existing.timezone)
            ? existing.timezone
            : fallbackTimezone;
        const key = completedOccurrenceKey(
          parsedForKey,
          existing,
          tz,
          existing.due_at,
          existing.due_date,
        );
        if (key) {
          const completion = getDb()
            .prepare(
              `SELECT completed_at FROM task_completions
                WHERE task_id = ? AND occurrence_key = ?
                  AND deleted_at IS NULL
                  AND status IN ('completed','skipped')
                ORDER BY rowid DESC LIMIT 1`,
            )
            .get(existing.id, key) as
            | { completed_at: string | null }
            | undefined;
          if (
            completion &&
            (object.completed === null ||
              fingerprintInstant(completion.completed_at) ===
                fingerprintInstant(object.completed))
          ) {
            const completedFingerprint = importFingerprintForTask(
              existing,
              tagNames,
              fallbackTimezone,
              {
                status: "done",
                completed: object.completed ?? completion.completed_at,
              },
            );
            same = importFingerprint(object) === completedFingerprint;
          }
        }
      }
      if (same) {
        return {
          index: object.index,
          uid,
          status: "unchanged",
          taskId: existing.id,
        };
      }
      return {
        index: object.index,
        uid,
        status: "conflict",
        taskId: existing.id,
        detail: `Equal SEQUENCE ${object.sequence} but different content; resolve the conflict before importing again.`,
      };
    }
  }

  const id = existing?.id ?? newId();
  const href = existing ? caldavHrefFor(existing) : `${id}.ics`;
  const finalUid = uid ?? `${id}@morrow`;
  const parsed = importedAsParsedVtodo(object, finalUid);
  try {
    const written = upsertTask(
      user,
      target.collection,
      parsed,
      existing,
      href,
      finalUid,
      false,
      { audit: false },
    );
    return {
      index: object.index,
      uid: finalUid,
      status: existing ? "updated" : "imported",
      taskId: written.task.id,
    };
  } catch (err) {
    return {
      index: object.index,
      uid: finalUid,
      status: "failed",
      detail: err instanceof Error ? err.message : "Import failed.",
    };
  }
}

export function importIcsInto(
  user: CalendarUser,
  target: ImportTarget,
  objects: ImportedIcsObject[],
): { results: ImportItemResult[]; counts: Record<ImportItemStatus, number> } {
  const results: ImportItemResult[] = [];
  const counts: Record<ImportItemStatus, number> = {
    imported: 0,
    updated: 0,
    unchanged: 0,
    conflict: 0,
    stale: 0,
    failed: 0,
  };
  for (const object of objects) {
    const result = importOneObject(user, target, object);
    counts[result.status] += 1;
    results.push(result);
  }
  return { results, counts };
}
