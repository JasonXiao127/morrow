/**
 * Representation ETag cache and per-collection ctag helpers.
 */
import crypto from "node:crypto";
import { getDb } from "@morrow/db";
import { calendarObjectForTask, type CalDavTag } from "./caldavVtodo.js";
import { maxChangeSeqForCollection, readSyncEpoch } from "./caldavSync.js";
import type { CalTask } from "./caldavCore.js";

/**
 * ETags are a hash of the full VCALENDAR representation, which is expensive to
 * build for every task on every PROPFIND (Phase 0 measured 18.2 s at 5k).
 * Cache the hash keyed by every serialization input. `rev` alone is not
 * sufficient: scheduler bookkeeping clears `remind_at` / `next_occurrence_at`
 * without bumping rev, and virtual recurrence exceptions take `max(base.rev,
 * exception.rev)` so a low-rev override edit can leave the combined rev
 * unchanged. Include updated_at/created_at too because timestamps and the
 * VTIMEZONE window depend on them.
 */
const caldavEtagCache = new Map<string, { signature: string; etag: string }>();
const CALDAV_ETAG_CACHE_MAX = 20_000;

/** Drop cached representation hashes after a restore or DB swap. */
export function clearCalDavEtagCache(): void {
  caldavEtagCache.clear();
}

function etagSignature(task: CalTask, tags: CalDavTag[]): string {
  // Keep this aligned with every field calendarObjectForTask/taskToVtodo
  // reads (directly or through VTIMEZONE window/timezone selection). JSON
  // avoids separator collisions between free-text fields.
  return JSON.stringify([
    task.id,
    task.ical_uid ?? "",
    task.caldav_href ?? "",
    task.ical_sequence,
    task.title,
    task.notes ?? "",
    task.status,
    task.priority,
    task.due_at ?? "",
    task.due_date ?? "",
    task.all_day,
    task.timezone ?? "",
    task.remind_at ?? "",
    task.reminder_time_local ?? "",
    task.remind_offset_minutes,
    task.dtstart_local ?? "",
    task.next_occurrence_at ?? "",
    task.next_occurrence_local ?? "",
    task.rrule ?? "",
    task.recurrence_until_utc ?? "",
    task.recurrence_until_date ?? "",
    task.recurrence_count,
    task.occurrence_seq,
    task.wkst ?? "",
    task.recurrence_mode ?? "",
    task.clamp_policy ?? "",
    task.series_ended_at ?? "",
    task.completed_at ?? "",
    task.attachments_json ?? "",
    task.exdates_json ?? "",
    task.recurrence_id ?? "",
    task.recurrence_range ?? "",
    Boolean(task.recurrence_timing_patched),
    task.rev,
    task.created_at,
    task.updated_at,
    tags.map((tag) => tag.name),
  ]);
}

export function etagFor(task: CalTask, tags: CalDavTag[] = []): string {
  const signature = etagSignature(task, tags);
  // Base rows and each recurrence exception share the task id but have their
  // own href and representation. Key the cache by href when present.
  const cacheKey = task.caldav_href ?? task.id;
  const cached = caldavEtagCache.get(cacheKey);
  if (cached && cached.signature === signature) return cached.etag;
  const representation = calendarObjectForTask(task, tags);
  const etag = `"${crypto.createHash("sha1").update(representation).digest("hex")}"`;
  if (caldavEtagCache.size >= CALDAV_ETAG_CACHE_MAX) caldavEtagCache.clear();
  caldavEtagCache.set(cacheKey, { signature, etag });
  return etag;
}

export function changeTokenFor(userId: string, collectionKey: string): string {
  // Per-collection ctag: only changes that can appear in this collection move
  // it. The restore epoch is part of the value so a journal reset cannot
  // reproduce a pre-restore ctag. Sync tokens use a global journal position
  // instead (see caldavSync).
  return `ctag-${readSyncEpoch(getDb())}-${maxChangeSeqForCollection(
    getDb(),
    userId,
    collectionKey,
  )}`;
}
