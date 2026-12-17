/**
 * Daily retention for append-only operational tables.
 *
 * Core reminder data (tasks, lists, completions, tags, subtasks, recurrence
 * exceptions, settings) is never pruned here. These tables are logs/history:
 *
 * - activity: undo/audit ledger, configurable via ACTIVITY_RETENTION_DAYS.
 * - deliveries: terminal delivery attempts (sent/failed/dead/skipped).
 * - operations: idempotency results; only recent retries need them.
 * - agent_messages: legacy assistant table (not part of the JSON backup).
 * - proposals: expired/dismissed/applied proposal records.
 * - sessions: expired or revoked login sessions.
 *
 * Each delete is bounded by an indexed timestamp and runs once per day from
 * the scheduler. The scheduler catches failures; a failed prune must never
 * fail a reminder tick.
 */
import type { BetterDb } from "@morrow/db";
import { pruneActivity } from "./activity.js";

export const DELIVERY_RETENTION_DAYS = 90;
export const OPERATION_RETENTION_DAYS = 7;
export const AGENT_MESSAGE_RETENTION_DAYS = 90;
export const PROPOSAL_RETENTION_DAYS = 30;
export const SESSION_RETENTION_DAYS = 30;
export const DEFAULT_ACTIVITY_RETENTION_DAYS = 90;

export interface RetentionResult {
  activity: number;
  deliveries: number;
  operations: number;
  agentMessages: number;
  proposals: number;
  sessions: number;
}

export interface RetentionOptions {
  now?: Date;
  /** Activity/audit history; 0 disables only the activity prune. */
  activityRetentionDays?: number;
  /** Deliveries prune chunk size (default {@link DELIVERY_PRUNE_BATCH_SIZE}). */
  deliveryBatchSize?: number;
}

/** Deliveries are pruned in chunks of this many rows (like `pruneActivity`). */
export const DELIVERY_PRUNE_BATCH_SIZE = 1_000;

/**
 * Delete terminal deliveries older than `before` in bounded batches, so a
 * large backlog cannot turn the daily retention pass into one unbounded
 * DELETE (and one long write lock). Same predicate as the previous single
 * statement: only terminal statuses, strictly older than the cutoff.
 */
export function pruneTerminalDeliveries(
  db: BetterDb,
  options: { before: string; batchSize?: number },
): number {
  const batchSize = Math.min(
    Math.max(options.batchSize ?? DELIVERY_PRUNE_BATCH_SIZE, 1),
    5_000,
  );
  let total = 0;
  for (;;) {
    const info = db
      .prepare(
        `DELETE FROM deliveries WHERE id IN (
           SELECT d.id FROM deliveries d
            WHERE d.status IN ('sent','failed','dead','skipped')
              AND d.updated_at < ?
              AND NOT EXISTS (
                SELECT 1 FROM tasks t
                 WHERE t.id = d.task_id
                   AND t.deleted_at IS NULL
                   AND t.status = 'open'
                   AND (
                     (t.snoozed_until IS NOT NULL
                       AND d.occurrence_key = 'snooze:' || t.snoozed_until)
                     OR (t.rrule IS NOT NULL AND (
                       (t.all_day = 0 AND t.next_occurrence_at IS NOT NULL
                         AND d.occurrence_key >= t.next_occurrence_at)
                       OR (t.all_day = 1
                         AND COALESCE(t.next_occurrence_local, t.due_date) IS NOT NULL
                         AND d.occurrence_key >= substr(COALESCE(t.next_occurrence_local, t.due_date), 1, 10))
                     ))
                     OR (t.rrule IS NULL AND (
                       (t.next_occurrence_at IS NOT NULL AND (
                         d.occurrence_key = t.next_occurrence_at
                         OR (t.all_day = 1 AND d.occurrence_key = COALESCE(substr(t.next_occurrence_local, 1, 10), t.due_date))
                       ))
                       OR (t.remind_at IS NOT NULL AND (
                         d.occurrence_key = t.remind_at
                         OR (t.all_day = 1 AND d.occurrence_key = COALESCE(substr(t.next_occurrence_local, 1, 10), t.due_date, substr(t.remind_at, 1, 10)))
                       ))
                       OR (t.due_at IS NOT NULL AND d.occurrence_key =
                         strftime('%Y-%m-%dT%H:%M:%fZ', t.due_at,
                           printf('%+d minutes', COALESCE(t.remind_offset_minutes, 0))))
                       OR (t.all_day = 1 AND t.due_date IS NOT NULL
                         AND d.occurrence_key = substr(t.due_date, 1, 10))
                     ))
                   )
              )
            ORDER BY d.updated_at ASC, d.id ASC LIMIT ?
         )`,
      )
      .run(options.before, batchSize);
    const changes = Number(info.changes);
    total += changes;
    if (changes < batchSize) break;
  }
  return total;
}

function cutoff(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

function deleteOlder(
  db: BetterDb,
  sql: string,
  ...params: string[]
): number {
  const info = db.prepare(sql).run(...params);
  return Number(info.changes);
}

/** Run all retention prunes. Returns the number of deleted rows per table. */
export function runRetention(
  db: BetterDb,
  options: RetentionOptions = {},
): RetentionResult {
  const now = options.now ?? new Date();
  const activityDays =
    options.activityRetentionDays === undefined
      ? DEFAULT_ACTIVITY_RETENTION_DAYS
      : options.activityRetentionDays;
  const sessionCutoff = cutoff(now, SESSION_RETENTION_DAYS);
  return {
    activity:
      activityDays > 0
        ? pruneActivity(db, { before: cutoff(now, activityDays) })
        : 0,
    deliveries: pruneTerminalDeliveries(db, {
      before: cutoff(now, DELIVERY_RETENTION_DAYS),
      batchSize: options.deliveryBatchSize,
    }),
    operations: deleteOlder(
      db,
      "DELETE FROM operations WHERE created_at < ?",
      cutoff(now, OPERATION_RETENTION_DAYS),
    ),
    agentMessages: deleteOlder(
      db,
      "DELETE FROM agent_messages WHERE created_at < ?",
      cutoff(now, AGENT_MESSAGE_RETENTION_DAYS),
    ),
    proposals: deleteOlder(
      db,
      `DELETE FROM proposals
        WHERE status IN ('expired','dismissed','applied')
          AND updated_at < ?`,
      cutoff(now, PROPOSAL_RETENTION_DAYS),
    ),
    sessions: deleteOlder(
      db,
      `DELETE FROM sessions
        WHERE expires_at < ? OR absolute_expires_at < ? OR revoked_at IS NOT NULL`,
      sessionCutoff,
      sessionCutoff,
    ),
  };
}
