import type { BetterDb } from "@morrow/db";
import { isValidTimeZone, toUtcIso } from "@morrow/shared";
import { LOST_ACCESS_DELIVERY_ERROR } from "@morrow/domain";
import { deliveryRecipientLostAccess } from "./deliveries.js";
import {
  asIso,
  URGENT_PRIORITY,
  type ClaimedDelivery,
  type QuietHoursSetting,
  type SchedulerLogger,
  type TickResult,
} from "./schedulerCore.js";
import {
  isQuietHoursAt,
  quietHoursEnd,
} from "./schedulerQuietHours.js";
import { exceptionForOccurrence } from "./schedulerRecurrence.js";
import type { PushDeliveryResult } from "./push.js";

/** Channels this build can deliver; historical/unknown rows are skipped. */
export const SUPPORTED_DELIVERY_CHANNELS = new Set([
  "webpush",
  "ntfy",
  "webhook",
]);

/**
 * Re-check quiet hours and task state after claim, before touching the
 * network. Settings can change between enqueue and send, and M1 may complete
 * or delete a task while its delivery is queued. Held rows go back to
 * `pending` with `next_attempt_at = quiet end`; the claim attempt is undone
 * so quiet hours never consume one of the five failures.
 */
export function filterClaimedForSend(
  db: BetterDb,
  claimed: ClaimedDelivery[],
  now: Date,
  quiet: QuietHoursSetting | null,
  logger?: SchedulerLogger,
): ClaimedDelivery[] {
  if (claimed.length === 0) return claimed;
  const nowIso = asIso(now);
  const out: ClaimedDelivery[] = [];

  for (const delivery of claimed) {
    // Historical rows may use a channel this build no longer sends. Skip them
    // without a network call or retry loop.
    if (!SUPPORTED_DELIVERY_CHANNELS.has(delivery.channel)) {
      db.prepare(
        `UPDATE deliveries
         SET status = 'skipped', next_attempt_at = NULL, claim_token = NULL,
             lease_until = NULL, last_error = 'unsupported delivery channel',
             updated_at = ?, rev = rev + 1
         WHERE id = ? AND claim_token = ? AND status = 'sending'`,
      ).run(nowIso, delivery.id, delivery.claim_token);
      continue;
    }

    let row:
      | {
          priority: number;
          timezone: string | null;
          user_timezone: string | null;
          recipient_timezone: string | null;
          status: string;
          snoozed_until: string | null;
          deleted_at: string | null;
        }
      | undefined;
    try {
      row = db
        .prepare(
          `SELECT t.priority, t.timezone, u.timezone AS user_timezone,
                  ru.timezone AS recipient_timezone,
                  t.status, t.snoozed_until, t.deleted_at
             FROM tasks t
             JOIN users u ON u.id = t.user_id
             LEFT JOIN push_subscriptions ps
               ON ? = 'webpush' AND ps.id = ? AND ps.deleted_at IS NULL
             LEFT JOIN notification_targets nt
               ON ? IN ('ntfy','webhook') AND nt.id = ? AND nt.deleted_at IS NULL
             LEFT JOIN users ru
               ON ru.id = COALESCE(ps.user_id, nt.user_id)
              AND ru.deleted_at IS NULL
            WHERE t.id = ?`,
        )
        .get(
          delivery.channel,
          delivery.subscription_id,
          delivery.channel,
          delivery.subscription_id,
          delivery.task_id,
        ) as typeof row;
    } catch (err) {
      // A thrown SELECT is transient (lock, IO), not "task gone": marking
      // the delivery skipped here would permanently drop a reminder for a
      // database hiccup. Leave it for retry with the normal push retry
      // marking (status 'retry', next_attempt_at = now + 30s * 2^(attempts-1)
      // capped at 1h, claim released) and record the lookup failure in
      // last_error. Only a successfully-executed SELECT that finds no
      // open task falls through to the permanent skip below.
      const message =
        err instanceof Error ? err.message : String(err);
      const backoffMs = Math.min(
        60 * 60 * 1000,
        30_000 * 2 ** Math.max(0, delivery.attempts - 1),
      );
      const retryAt = toUtcIso(new Date(now.getTime() + backoffMs));
      try {
        db.prepare(
          `UPDATE deliveries
           SET status = 'retry', next_attempt_at = ?, claim_token = NULL,
               lease_until = NULL, last_error = ?, updated_at = ?, rev = rev + 1
           WHERE id = ? AND claim_token = ? AND status = 'sending'`,
        ).run(
          retryAt,
          `task lookup failed: ${message}`.slice(0, 500),
          nowIso,
          delivery.id,
          delivery.claim_token,
        );
      } catch (retryError) {
        // Even the retry marking failed (same transient fault): leave the
        // row in 'sending' so lease reclaim returns it to 'retry' on a
        // later tick, and log rather than silently swallowing it.
        if (logger?.error) {
          logger.error(
            {
              deliveryId: delivery.id,
              taskId: delivery.task_id,
              err: retryError instanceof Error ? retryError.message : String(retryError),
            },
            "scheduler: task lookup and retry marking failed for claimed delivery",
          );
        } else {
          console.error(
            "scheduler: task lookup and retry marking failed for claimed delivery",
            {
              deliveryId: delivery.id,
              taskId: delivery.task_id,
              err: retryError instanceof Error ? retryError.message : String(retryError),
            },
          );
        }
      }
      continue;
    }

    if (!row || row.deleted_at || row.status !== "open") {
      db.prepare(
        `UPDATE deliveries
         SET status = 'skipped', next_attempt_at = NULL, claim_token = NULL,
             lease_until = NULL, last_error = 'task no longer open',
             updated_at = ?, rev = rev + 1
         WHERE id = ? AND claim_token = ? AND status = 'sending'`,
      ).run(nowIso, delivery.id, delivery.claim_token);
      continue;
    }

    if (row.snoozed_until && Date.parse(row.snoozed_until) > now.getTime()) {
      db.prepare(
        `UPDATE deliveries
         SET status = 'skipped', next_attempt_at = NULL, claim_token = NULL,
             lease_until = NULL, last_error = 'task snoozed',
             updated_at = ?, rev = rev + 1
         WHERE id = ? AND claim_token = ? AND status = 'sending'`,
      ).run(nowIso, delivery.id, delivery.claim_token);
      continue;
    }

    // A completed/cancelled RECURRENCE-ID exception suppresses only its own
    // reminder. Re-check after claim: the exception may have been written
    // while this row was already queued. Digests and test pushes are not
    // occurrence-scoped and stay unaffected.
    if (delivery.kind === "reminder") {
      const exception = exceptionForOccurrence(
        db,
        delivery.task_id,
        delivery.occurrence_key,
      );
      if (
        exception &&
        (exception.status === "done" || exception.status === "cancelled")
      ) {
        db.prepare(
          `UPDATE deliveries
           SET status = 'skipped', next_attempt_at = NULL, claim_token = NULL,
               lease_until = NULL, last_error = ?,
               updated_at = ?, rev = rev + 1
           WHERE id = ? AND claim_token = ? AND status = 'sending'`,
        ).run(
          exception.status === "done"
            ? "occurrence completed"
            : "occurrence cancelled",
          nowIso,
          delivery.id,
          delivery.claim_token,
        );
        continue;
      }
    }

    if (deliveryRecipientLostAccess(db, delivery)) {
      db.prepare(
        `UPDATE deliveries
         SET status = 'skipped', next_attempt_at = NULL, claim_token = NULL,
             lease_until = NULL,
             last_error = ?,
             updated_at = ?, rev = rev + 1
         WHERE id = ? AND claim_token = ? AND status = 'sending'`,
      ).run(
        LOST_ACCESS_DELIVERY_ERROR,
        nowIso,
        delivery.id,
        delivery.claim_token,
      );
      continue;
    }

    // Quiet hours are evaluated for the delivery's recipient.
    const timezone =
      row.recipient_timezone && isValidTimeZone(row.recipient_timezone)
        ? row.recipient_timezone
        : row.timezone && isValidTimeZone(row.timezone)
          ? row.timezone
          : row.user_timezone && isValidTimeZone(row.user_timezone)
            ? row.user_timezone
            : "UTC";

    if (
      quiet &&
      row.priority < URGENT_PRIORITY &&
      isQuietHoursAt(now, timezone, quiet)
    ) {
      const until = toUtcIso(quietHoursEnd(now, timezone, quiet));
      db.prepare(
        `UPDATE deliveries
         SET status = 'pending', next_attempt_at = ?, claim_token = NULL,
             lease_until = NULL, attempts = MAX(attempts - 1, 0),
             last_error = 'held for quiet hours', updated_at = ?, rev = rev + 1
         WHERE id = ? AND claim_token = ? AND status = 'sending'`,
      ).run(until, nowIso, delivery.id, delivery.claim_token);
      continue;
    }

    out.push(delivery);
  }
  return out;
}

export function summarizeResults(
  results: PushDeliveryResult[],
): Pick<TickResult, "sent" | "retried" | "dead" | "skippedDeliveries"> {
  return {
    sent: results.filter((result) => result.status === "sent").length,
    retried: results.filter((result) => result.status === "retry").length,
    dead: results.filter((result) => result.status === "dead").length,
    skippedDeliveries: results.filter(
      (result) => result.status === "skipped" || result.status === "stale",
    ).length,
  };
}
