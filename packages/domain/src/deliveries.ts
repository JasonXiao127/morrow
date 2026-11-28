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
 * ntfy is a workspace-global channel (not a per-member destination), so it is
 * deliberately not part of the per-subscription cancellation query.
 */
import type { BetterDb } from "@morrow/db";
import { toUtcIso } from "@morrow/shared";

/** True when a web-push delivery's subscription owner can still read the task. */
export function deliveryRecipientLostAccess(
  db: BetterDb,
  delivery: { channel: string; subscription_id: string; task_id: string },
): boolean {
  if (delivery.channel !== "webpush" || !delivery.subscription_id) return false;
  try {
    const subscription = db
      .prepare(
        "SELECT id FROM push_subscriptions WHERE id = ? AND deleted_at IS NULL",
      )
      .get(delivery.subscription_id) as { id: string } | undefined;
    if (!subscription) return false;
    const row = db
      .prepare(
        `SELECT 1 AS allowed
           FROM tasks t
           JOIN push_subscriptions s ON s.id = ?
          WHERE t.id = ?
            AND (
              (t.list_id IS NULL AND s.user_id = t.user_id)
              OR (t.list_id IS NOT NULL AND (
                EXISTS (
                  SELECT 1 FROM lists lo
                   WHERE lo.id = t.list_id AND lo.user_id = s.user_id
                     AND lo.deleted_at IS NULL
                )
                OR EXISTS (
                  SELECT 1
                    FROM list_members lm
                    JOIN lists l ON l.id = lm.list_id
                   WHERE lm.list_id = t.list_id
                     AND lm.user_id = s.user_id
                     AND l.deleted_at IS NULL
                )
              ))
            )
          LIMIT 1`,
      )
      .get(delivery.subscription_id, delivery.task_id);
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
                last_error = 'recipient no longer has task access',
                updated_at = ?,
                rev = rev + 1
          WHERE task_id = ?
            AND status IN ('pending', 'retry')
            AND channel = 'webpush'
            AND subscription_id <> ''
            AND subscription_id NOT IN (
              SELECT s.id
                FROM tasks t
                JOIN push_subscriptions s
                  ON (t.list_id IS NULL AND s.user_id = t.user_id)
                  OR (t.list_id IS NOT NULL AND (
                    EXISTS (
                      SELECT 1 FROM lists lo
                       WHERE lo.id = t.list_id AND lo.user_id = s.user_id
                         AND lo.deleted_at IS NULL
                    )
                    OR EXISTS (
                      SELECT 1
                        FROM list_members lm
                        JOIN lists l ON l.id = lm.list_id
                       WHERE lm.list_id = t.list_id
                         AND lm.user_id = s.user_id
                         AND l.deleted_at IS NULL
                    )
                  ))
               WHERE t.id = ?
            )`,
      )
      .run(toUtcIso(now), taskId, taskId);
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
              last_error = 'recipient no longer has task access',
              updated_at = ?,
              rev = rev + 1
        WHERE task_id IN (${placeholders})
          AND status IN ('pending', 'retry')
          AND channel = 'webpush'
          AND subscription_id <> ''
          AND NOT EXISTS (
            SELECT 1
              FROM tasks t
              JOIN push_subscriptions s ON s.id = deliveries.subscription_id
             WHERE t.id = deliveries.task_id
               AND (
                 (t.list_id IS NULL AND s.user_id = t.user_id)
                 OR (t.list_id IS NOT NULL AND (
                   EXISTS (
                     SELECT 1 FROM lists lo
                      WHERE lo.id = t.list_id AND lo.user_id = s.user_id
                        AND lo.deleted_at IS NULL
                   )
                   OR EXISTS (
                     SELECT 1
                       FROM list_members lm
                       JOIN lists l ON l.id = lm.list_id
                      WHERE lm.list_id = t.list_id
                        AND lm.user_id = s.user_id
                        AND l.deleted_at IS NULL
                   )
                 ))
               )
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
        .run(toUtcIso(now), ...chunk);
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
