/**
 * Delivery/access reconciliation (Round 3).
 *
 * A delivery row is a queued push for a task + subscription. Access can change
 * after enqueue: a member is unshared, a list is deleted, or a task moves to a
 * different list. The scheduler must not send a reminder title/note to a
 * recipient who can no longer read the task.
 *
 * The smallest correct fix is cancellation plus a send-time re-check:
 * - pending/retry web-push deliveries for recipients without access are marked
 *   `skipped` (ledger preserved, no network call);
 * - a delivery already claimed as `sending` is re-checked in
 *   `filterClaimedForSend` and `processDelivery` before the push request.
 *
 * Only per-subscription web-push rows are reconciled: the channel has a
 * concrete recipient whose access can be re-evaluated.
 */
import type { BetterDb } from "@morrow/db";
import { toUtcIso, wallDateInZone } from "@morrow/shared";

/**
 * The `last_error` marker for deliveries skipped because the recipient lost
 * task access. It is the discriminator the scheduler uses to tell a
 * resurrectable lost-access cancellation apart from other terminal skips
 * (`occurrence completed`, `task snoozed`, `no push subscriptions`, ...).
 */
export const LOST_ACCESS_DELIVERY_ERROR =
  "recipient no longer has task access";

/**
 * Task-readability predicate for a recipient user expression in a query where
 * the task row is aliased `t` (same owner / list-owner / list-member SQL used
 * by the access layer). The caller binds the user id parameters it references.
 */
function taskAccessSql(userExpr: string): string {
  return `(
    (t.list_id IS NULL AND ${userExpr} = t.user_id)
    OR (t.list_id IS NOT NULL AND (
      EXISTS (
        SELECT 1 FROM lists lo
         WHERE lo.id = t.list_id AND lo.user_id = ${userExpr}
           AND lo.deleted_at IS NULL
      )
      OR EXISTS (
        SELECT 1
          FROM list_members lm
          JOIN lists l ON l.id = lm.list_id
         WHERE lm.list_id = t.list_id
           AND lm.user_id = ${userExpr}
           AND l.deleted_at IS NULL
      )
    ))
  )`;
}

export const DELIVERY_CHANNELS = ["webpush", "ntfy", "webhook"] as const;
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];
const RECIPIENT_CHANNELS_SQL = "('webpush','ntfy','webhook')";

/**
 * True when a delivery's recipient can no longer read the task.
 *
 * `subscription_id` is a row in `push_subscriptions` for `webpush` and a row
 * in `notification_targets` for `ntfy`/`webhook`. A missing task is already
 * lost access (the access query below finds no row), and a soft-deleted task
 * is excluded the same way, so both fail closed for direct callers. A missing
 * subscription/target alone is deliberately NOT lost access: send paths
 * dead-letter missing/disabled recipients separately, and reporting it here
 * would mislabel that ledger row as an access cancellation.
 */
export function deliveryRecipientLostAccess(
  db: BetterDb,
  delivery: { channel: string; subscription_id: string; task_id: string },
): boolean {
  if (!delivery.subscription_id) return false;
  if (
    delivery.channel !== "webpush" &&
    delivery.channel !== "ntfy" &&
    delivery.channel !== "webhook"
  ) {
    return false;
  }
  try {
    const recipient =
      delivery.channel === "webpush"
        ? (db
            .prepare(
              "SELECT user_id FROM push_subscriptions WHERE id = ? AND deleted_at IS NULL",
            )
            .get(delivery.subscription_id) as { user_id: string } | undefined)
        : (db
            .prepare(
              "SELECT user_id FROM notification_targets WHERE id = ? AND deleted_at IS NULL",
            )
            .get(delivery.subscription_id) as { user_id: string } | undefined);
    if (!recipient) return false;
    const row = db
      .prepare(
        `SELECT 1 AS allowed
           FROM tasks t
          WHERE t.id = ? AND t.deleted_at IS NULL
            AND ${taskAccessSql("?")}
          LIMIT 1`,
      )
      .get(
        delivery.task_id,
        recipient.user_id,
        recipient.user_id,
        recipient.user_id,
      );
    return !row;
  } catch {
    // If access cannot be checked, err on the side of not sending.
    return true;
  }
}

/**
 * Mark pending/retry deliveries for one task as skipped when the subscription
 * owner lost access. Returns the number of rows updated.
 */
export function cancelPendingDeliveriesForTask(
  db: BetterDb,
  taskId: string,
  now: Date = new Date(),
): number {
  try {
    const info = db
      .prepare(
        `UPDATE deliveries
            SET status = 'skipped',
                next_attempt_at = NULL,
                claim_token = NULL,
                lease_until = NULL,
                last_error = ?,
                updated_at = ?,
                rev = rev + 1
          WHERE task_id = ?
            AND status IN ('pending', 'retry')
            AND channel IN ${RECIPIENT_CHANNELS_SQL}
            AND subscription_id <> ''
            AND NOT (
              (channel = 'webpush' AND EXISTS (
                SELECT 1
                  FROM tasks t
                  JOIN push_subscriptions s ON s.id = deliveries.subscription_id
                 WHERE t.id = deliveries.task_id
                   AND ${taskAccessSql("s.user_id")}
              ))
              OR (channel IN ('ntfy','webhook') AND EXISTS (
                SELECT 1
                  FROM tasks t
                  JOIN notification_targets nt
                    ON nt.id = deliveries.subscription_id
                   AND nt.deleted_at IS NULL
                 WHERE t.id = deliveries.task_id
                   AND ${taskAccessSql("nt.user_id")}
              ))
            )`,
      )
      .run(LOST_ACCESS_DELIVERY_ERROR, toUtcIso(now), taskId);
    return Number(info.changes);
  } catch {
    return 0;
  }
}

/**
 * Mark queued reminders for one recurrence occurrence as skipped. A
 * cancelled/completed `RECURRENCE-ID` exception must not leave an already
 * enqueued push in the ledger for that occurrence; the row is kept as a
 * cancellation record rather than deleted. Returns the number of rows updated.
 */
export function cancelPendingDeliveriesForOccurrence(
  db: BetterDb,
  taskId: string,
  occurrenceKey: string,
  reason: string,
  now: Date = new Date(),
): number {
  try {
    const info = db
      .prepare(
        `UPDATE deliveries
            SET status = 'skipped',
                next_attempt_at = NULL,
                claim_token = NULL,
                lease_until = NULL,
                last_error = ?,
                updated_at = ?,
                rev = rev + 1
          WHERE task_id = ?
            AND occurrence_key = ?
            AND status IN ('pending', 'retry')`,
      )
      .run(reason, toUtcIso(now), taskId, occurrenceKey);
    return Number(info.changes);
  } catch {
    // Delivery lifecycle is best-effort; the scheduler rechecks the exception.
    return 0;
  }
}

/**
 * Revive queued reminders skipped solely because an exception cancelled or
 * completed their occurrence. When that EXDATE / terminal RECURRENCE-ID is
 * removed or changed back to open, the unique dedupe key would otherwise
 * suppress any new delivery forever. Only the two exception markers qualify;
 * attempts reset so the reopened reminder has the normal retry budget, and
 * the scheduler re-checks quiet hours/access/state at send time.
 */
export function resetExceptionSkippedDeliveriesForOccurrence(
  db: BetterDb,
  taskId: string,
  occurrenceKey: string,
  now: Date = new Date(),
): number {
  try {
    // Reopening a past occurrence after the series advanced must not revive
    // and immediately send a stale reminder. The task's current boundary is
    // the source of truth: occurrences before it are already historical
    // (existing tests/rows may still have future exception keys after it).
    const task = db
      .prepare(
        `SELECT rrule, next_occurrence_at, next_occurrence_local, timezone,
                series_ended_at, deleted_at
           FROM tasks WHERE id = ?`,
      )
      .get(taskId) as
      | {
          rrule: string | null;
          next_occurrence_at: string | null;
          next_occurrence_local: string | null;
          timezone: string | null;
          series_ended_at: string | null;
          deleted_at: string | null;
        }
      | undefined;
    if (!task || task.deleted_at !== null) return 0;
    if (task.rrule) {
      const tz = task.timezone ?? "UTC";
      const isWallKey = /^\d{4}-\d{2}-\d{2}$/.test(occurrenceKey);
      const hasBoundary =
        task.next_occurrence_at !== null ||
        task.next_occurrence_local !== null;
      if (hasBoundary) {
        if (isWallKey) {
          const boundaryDate = task.next_occurrence_local
            ? task.next_occurrence_local.slice(0, 10)
            : wallDateInZone(task.next_occurrence_at as string, tz);
          if (occurrenceKey < boundaryDate) return 0;
        } else if (task.next_occurrence_at) {
          if (occurrenceKey < task.next_occurrence_at) return 0;
        } else if (task.next_occurrence_local) {
          const keyDate = wallDateInZone(occurrenceKey, tz);
          if (keyDate < task.next_occurrence_local.slice(0, 10)) return 0;
        }
      } else if (task.series_ended_at !== null) {
        return 0;
      }
    }
    const nowIso = toUtcIso(now);
    const info = db
      .prepare(
        `UPDATE deliveries
            SET status = 'pending',
                attempts = 0,
                next_attempt_at = ?,
                last_status = NULL,
                last_error = NULL,
                claim_token = NULL,
                lease_until = NULL,
                sent_at = NULL,
                deleted_at = NULL,
                updated_at = ?,
                rev = rev + 1
          WHERE task_id = ?
            AND occurrence_key = ?
            AND status = 'skipped'
            AND last_error IN ('occurrence cancelled', 'occurrence completed')`,
      )
      .run(nowIso, nowIso, taskId, occurrenceKey);
    return Number(info.changes);
  } catch {
    // Delivery lifecycle is best-effort; the scheduler rechecks at send time.
    return 0;
  }
}

/** Cancel by explicit task ids (list delete unlinks tasks first). */
export function cancelPendingDeliveriesForTaskIds(
  db: BetterDb,
  taskIds: readonly string[],
  now: Date = new Date(),
): number {
  const ids = [...new Set(taskIds.filter((id) => id !== ""))];
  if (ids.length === 0) return 0;
  let cancelled = 0;
  const sqlFor = (placeholders: string): string => `UPDATE deliveries
          SET status = 'skipped',
              next_attempt_at = NULL,
              claim_token = NULL,
              lease_until = NULL,
              last_error = ?,
              updated_at = ?,
              rev = rev + 1
        WHERE task_id IN (${placeholders})
          AND status IN ('pending', 'retry')
          AND channel IN ${RECIPIENT_CHANNELS_SQL}
          AND subscription_id <> ''
          AND NOT (
            (channel = 'webpush' AND EXISTS (
              SELECT 1
                FROM tasks t
                JOIN push_subscriptions s ON s.id = deliveries.subscription_id
               WHERE t.id = deliveries.task_id
                 AND ${taskAccessSql("s.user_id")}
            ))
            OR (channel IN ('ntfy','webhook') AND EXISTS (
              SELECT 1
                FROM tasks t
                JOIN notification_targets nt
                  ON nt.id = deliveries.subscription_id
                 AND nt.deleted_at IS NULL
               WHERE t.id = deliveries.task_id
                 AND ${taskAccessSql("nt.user_id")}
            ))
          )`;
  try {
    // Chunk to stay well below SQLite's variable limit; the NOT EXISTS is
    // correlated on (deliveries.task_id, deliveries.subscription_id), so a
    // shared-list recipient is judged per row rather than for the whole batch.
    for (let start = 0; start < ids.length; start += 200) {
      const chunk = ids.slice(start, start + 200);
      const placeholders = chunk.map(() => "?").join(", ");
      const info = db
        .prepare(sqlFor(placeholders))
        .run(LOST_ACCESS_DELIVERY_ERROR, toUtcIso(now), ...chunk);
      cancelled += Number(info.changes);
    }
  } catch {
    // Access reconciliation is best-effort; the send-time recheck still runs.
    return cancelled;
  }
  return cancelled;
}

/** Cancel for every task currently in a list (unshare path). */
export function cancelPendingDeliveriesForList(
  db: BetterDb,
  listId: string,
  now: Date = new Date(),
): number {
  try {
    const ids = (
      db
        .prepare("SELECT id FROM tasks WHERE list_id = ?")
        .all(listId) as Array<{ id: string }>
    ).map((row) => row.id);
    return cancelPendingDeliveriesForTaskIds(db, ids, now);
  } catch {
    return 0;
  }
}

/**
 * Delete queued deliveries for a task when the task itself changed in a way
 * that invalidates every pending reminder (complete/snooze/skip/delete or a
 * schedule edit). The ledger keeps no row for these; the scheduler re-arms
 * from the new schedule.
 */
export function deletePendingDeliveriesForTask(
  db: BetterDb,
  taskId: string,
): number {
  try {
    const info = db
      .prepare(
        "DELETE FROM deliveries WHERE task_id = ? AND status IN ('pending','retry')",
      )
      .run(taskId);
    return Number(info.changes);
  } catch {
    // Delivery lifecycle is best-effort; send-time access is rechecked.
    return 0;
  }
}
