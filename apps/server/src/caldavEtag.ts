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
 * Cache the hash keyed by the exact inputs that feed it: task rev, tag names,
 * and live attachment metadata. Task/tag/attachment writes change one of those
 * and the next read recomputes.
 */
const caldavEtagCache = new Map<string, { signature: string; etag: string }>();
const CALDAV_ETAG_CACHE_MAX = 20_000;

/** Drop cached representation hashes after a restore or DB swap. */
export function clearCalDavEtagCache(): void {
  caldavEtagCache.clear();
}

function etagSignature(task: CalTask, tags: CalDavTag[]): string {
  return [
    task.id,
    task.caldav_href ?? "",
    task.recurrence_id ?? "",
    task.recurrence_range ?? "",
    String(task.rev),
    task.status,
    task.completed_at ?? "",
    tags.map((tag) => tag.name).join("\u0000"),
    task.attachments_json ?? "",
  ].join("\u0001");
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
