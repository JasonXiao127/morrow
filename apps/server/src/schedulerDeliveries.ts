import type { BetterDb } from "@morrow/db";
import {
  applyReminderOffset,
  isUtcIso,
  isWallDate,
  newId,
} from "@morrow/shared";
import { LOST_ACCESS_DELIVERY_ERROR } from "@morrow/domain";
import { deliveryRecipientLostAccess } from "./deliveries.js";
import {
  type DeliveryInsertResult,
  type ProcessContext,
  type QuietHoursSetting,
  type SubscriptionRow,
  type TaskRow,
} from "./schedulerCore.js";
import { nextAttemptFor } from "./schedulerQuietHours.js";
import { dueFallbackInstant, oneOffOccurrenceKey } from "./schedulerRecurrence.js";

// ---------------------------------------------------------------------------
// Delivery enqueue
// ---------------------------------------------------------------------------

/**
 * Reset a lost-access-skipped delivery to `pending` in place, returning its
 * id, or null when no resurrectable row exists.
 *
 * `deliveries_dedupe_unique` is not partial, so a row cancelled to `skipped`
 * when a member was unshared would otherwise suppress the re-created
 * delivery for that occurrence forever, even after the member is re-shared.
 * Only the exact lost-access marker qualifies: other terminal skips
 * (`occurrence completed`, `task snoozed`, `no push subscriptions`, ...) and
 * `dead` rows stay untouched. The caller only invokes this for a
 * subscription in the eligible set, and access is re-checked here so a
 * still-unshared recipient (e.g. a removed task creator, whom
 * `enabledSubscriptionsFor` still lists) is never resurrected. The `''`
 * no-device marker is never a candidate: it only exists when the eligible
 * set was empty, and per-subscription rows have a distinct dedupe key.
 */
type DeliveryChannel = "webpush" | "ntfy" | "webhook";

function channelOf(subscription: SubscriptionRow): DeliveryChannel {
  return subscription.channel ?? "webpush";
}

function resetLostAccessSkippedDelivery(
  db: BetterDb,
  taskId: string,
  occurrenceKey: string,
  kind: "reminder" | "digest",
  channel: DeliveryChannel,
  subscriptionId: string,
  nextAttemptAt: string | null,
  nowIso: string,
): string | null {
  if (!subscriptionId) return null;
  const existing = db
    .prepare(
      `SELECT id, status, last_error FROM deliveries
        WHERE task_id = ? AND occurrence_key = ? AND kind = ?
          AND channel = ? AND subscription_id = ?`,
    )
    .get(taskId, occurrenceKey, kind, channel, subscriptionId) as
    | { id: string; status: string; last_error: string | null }
    | undefined;
  if (
    !existing ||
    existing.status !== "skipped" ||
    existing.last_error !== LOST_ACCESS_DELIVERY_ERROR
  ) {
    return null;
  }
  if (
    deliveryRecipientLostAccess(db, {
      channel,
      subscription_id: subscriptionId,
      task_id: taskId,
    })
  ) {
    return null;
  }
  const info = db
    .prepare(
      `UPDATE deliveries
          SET status = 'pending', attempts = 0, next_attempt_at = ?,
              last_status = NULL, last_error = NULL, claim_token = NULL,
              lease_until = NULL, sent_at = NULL, deleted_at = NULL,
              updated_at = ?, rev = rev + 1
        WHERE id = ? AND status = 'skipped' AND last_error = ?`,
    )
    .run(nextAttemptAt, nowIso, existing.id, LOST_ACCESS_DELIVERY_ERROR);
  return info.changes > 0 ? existing.id : null;
}

export function createDeliveries(
  db: BetterDb,
  task: TaskRow,
  occurrenceKey: string,
  kind: "reminder" | "digest",
  ctx: ProcessContext,
  subscriptions: SubscriptionRow[] = ctx.subscriptions,
): DeliveryInsertResult {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO deliveries
       (id, task_id, occurrence_key, kind, channel, subscription_id, status,
        attempts, next_attempt_at, last_status, last_error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?, ?)`,
  );
  const nowIso = ctx.nowIso;
  const attemptForSubscription = (subscription: SubscriptionRow): string =>
    nextAttemptFor(
      task,
      ctx.now,
      ctx.nowIso,
      ctx.quiet,
      subscription.timezone,
    );

  const ids: string[] = [];
  let inserted = 0;

  if (subscriptions.length === 0) {
    // Honest ledger state: the reminder was due but no channel could receive
    // it. A skipped row never enters the send queue and records why.
    const id = newId();
    const info = insert.run(
      id,
      task.id,
      occurrenceKey,
      kind,
      "webpush",
      "",
      "skipped",
      null,
      "no push subscriptions",
      nowIso,
      nowIso,
    );
    if (info.changes > 0) {
      inserted += 1;
      ids.push(id);
    }
    return { inserted, ids, skippedNoDevices: true, nextAttemptAt: null };
  }

  let firstAttempt: string | null = null;
  for (const subscription of subscriptions) {
    const nextAttemptAt = attemptForSubscription(subscription);
    firstAttempt ??= nextAttemptAt;
    const channel = channelOf(subscription);
    const id = newId();
    const info = insert.run(
      id,
      task.id,
      occurrenceKey,
      kind,
      channel,
      subscription.id,
      "pending",
      nextAttemptAt,
      null,
      nowIso,
      nowIso,
    );
    if (info.changes > 0) {
      inserted += 1;
      ids.push(id);
    } else {
      // Dedupe hit: the only resurrectable occupant is a row skipped solely
      // for lost access whose recipient is eligible again (see helper).
      const resetId = resetLostAccessSkippedDelivery(
        db,
        task.id,
        occurrenceKey,
        kind,
        channel,
        subscription.id,
        nextAttemptAt,
        nowIso,
      );
      if (resetId) {
        inserted += 1;
        ids.push(resetId);
      }
    }
  }
  return {
    inserted,
    ids,
    skippedNoDevices: false,
    nextAttemptAt: firstAttempt ?? nowIso,
  };
}

export function enabledSubscriptionsFor(
  db: BetterDb,
  task: TaskRow,
): SubscriptionRow[] {
  // Shared lists notify every member's devices and external channels;
  // private tasks stay owner-only. Every row is tagged with its delivery
  // channel so createDeliveries, quiet hours and all-day scoping treat both
  // recipient kinds uniformly.
  if (task.list_id) {
    const push = db
      .prepare(
        `SELECT DISTINCT s.id, s.user_id, COALESCE(u.timezone, 'UTC') AS timezone,
                'webpush' AS channel
           FROM push_subscriptions s
           JOIN users u ON u.id = s.user_id AND u.deleted_at IS NULL
          WHERE s.enabled = 1 AND s.deleted_at IS NULL
            AND (
              s.user_id = ?
              OR s.user_id = (
                SELECT l.user_id FROM lists l WHERE l.id = ?
              )
              OR s.user_id IN (
                SELECT lm.user_id FROM list_members lm WHERE lm.list_id = ?
              )
            )
          ORDER BY s.created_at ASC`,
      )
      .all(task.user_id, task.list_id, task.list_id) as SubscriptionRow[];
    const targets = db
      .prepare(
        `SELECT DISTINCT t.id, t.user_id, COALESCE(u.timezone, 'UTC') AS timezone,
                t.kind AS channel
           FROM notification_targets t
           JOIN users u ON u.id = t.user_id AND u.deleted_at IS NULL
          WHERE t.enabled = 1 AND t.deleted_at IS NULL
            AND (
              t.user_id = ?
              OR t.user_id = (
                SELECT l.user_id FROM lists l WHERE l.id = ?
              )
              OR t.user_id IN (
                SELECT lm.user_id FROM list_members lm WHERE lm.list_id = ?
              )
            )
          ORDER BY t.created_at ASC`,
      )
      .all(task.user_id, task.list_id, task.list_id) as SubscriptionRow[];
    return [...push, ...targets];
  }
  const push = db
    .prepare(
      `SELECT s.id, s.user_id, COALESCE(u.timezone, 'UTC') AS timezone,
              'webpush' AS channel
         FROM push_subscriptions s
         JOIN users u ON u.id = s.user_id AND u.deleted_at IS NULL
        WHERE s.user_id = ? AND s.enabled = 1 AND s.deleted_at IS NULL
        ORDER BY s.created_at ASC`,
    )
    .all(task.user_id) as SubscriptionRow[];
  const targets = db
    .prepare(
      `SELECT t.id, t.user_id, COALESCE(u.timezone, 'UTC') AS timezone,
              t.kind AS channel
         FROM notification_targets t
         JOIN users u ON u.id = t.user_id AND u.deleted_at IS NULL
        WHERE t.user_id = ? AND t.enabled = 1 AND t.deleted_at IS NULL
        ORDER BY t.created_at ASC`,
    )
    .all(task.user_id) as SubscriptionRow[];
  return [...push, ...targets];
}
/**
 * Whether any earlier tick has already inserted a delivery row for this
 * occurrence. Mirrors the `INSERT OR IGNORE` dedupe in `createDeliveries`:
 * the unique key is `(task_id, occurrence_key, kind, channel,
 * subscription_id)` and is not a partial index, so existence is any row
 * for the task + occurrence key (reminder for one-offs; digest included
 * for legacy recurring-fallback rows sharing the key), regardless of
 * subscription, status, or soft deletion.
 */
export function deliveryExistsForOccurrence(
  db: BetterDb,
  taskId: string,
  occurrenceKey: string,
): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS found FROM deliveries
        WHERE task_id = ? AND occurrence_key = ?
          AND kind IN ('reminder', 'digest')
        LIMIT 1`,
    )
    .get(taskId, occurrenceKey) as { found: number } | undefined;
  return row !== undefined;
}

/**
 * Occurrence key of the legacy due-date fallback, derived without the
 * all-day Temporal resolution `dueFallbackInstant` needs to prove the
 * instant is due: timed keys are `due_at` plus the reminder offset, all-day
 * keys are the wall date. Returns null when there is no usable fallback
 * date (the caller then falls through to the full processing path).
 */
function fallbackOccurrenceKey(task: TaskRow): string | null {
  if (task.all_day === 1) {
    const raw = task.due_date ?? task.next_occurrence_local;
    if (!raw) return null;
    const key = raw.slice(0, 10);
    return isWallDate(key) ? key : null;
  }
  if (!task.due_at || !isUtcIso(task.due_at)) return null;
  try {
    return applyReminderOffset(task.due_at, task.remind_offset_minutes ?? 0);
  } catch {
    return null;
  }
}

/**
 * Occurrence keys that are still live for this one-off task at `nowIso`.
 * Armed fields are authoritative while present: only a due armed instant (or
 * a due snooze) qualifies. Once the armed field was consumed, the latest
 * reminder.enqueued activity for the unchanged due date identifies the
 * occurrence whose delivery ledger row must be revived after a re-share; a
 * due-date fallback key stays eligible for legacy armless rows.
 */
function activeOneOffOccurrenceKeys(
  db: BetterDb,
  task: TaskRow,
  nowIso: string,
): Set<string> {
  const keys = new Set<string>();
  if (task.snoozed_until && task.snoozed_until <= nowIso) {
    keys.add(`snooze:${task.snoozed_until}`);
  }
  const hasArmedFields =
    task.next_occurrence_at !== null || task.remind_at !== null;
  if (task.next_occurrence_at && task.next_occurrence_at <= nowIso) {
    keys.add(oneOffOccurrenceKey(task, task.next_occurrence_at));
  }
  if (task.remind_at && task.remind_at <= nowIso) {
    keys.add(oneOffOccurrenceKey(task, task.remind_at));
  }
  if (hasArmedFields) return keys;
  try {
    const fallbackInstant = dueFallbackInstant(task);
    const fallbackKey = fallbackOccurrenceKey(task);
    if (
      fallbackKey &&
      fallbackInstant !== null &&
      fallbackInstant <= nowIso &&
      // A consumed armed/snooze source is authoritative; only fallback-only
      // tasks (no armed history for this occurrence) may revive the fallback
      // key, matching processOneOffTask's fallback eligibility.
      !hasArmedReminderHistory(db, task)
    ) {
      keys.add(fallbackKey);
    }
  } catch {
    // A malformed timezone/date must not revive an unrelated ledger row.
  }
  try {
    const remembered = db
      .prepare(
        `SELECT json_extract(after_json, '$.occurrenceKey') AS occurrenceKey,
                json_extract(after_json, '$.dueAt') AS dueAt,
                json_extract(after_json, '$.dueDate') AS dueDate
           FROM activity
          WHERE entity_type = 'task' AND entity_id = ?
            AND action = 'reminder.enqueued'
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(task.id) as
      | {
          occurrenceKey?: unknown;
          dueAt?: unknown;
          dueDate?: unknown;
        }
      | undefined;
    if (
      remembered &&
      typeof remembered.occurrenceKey === "string" &&
      remembered.occurrenceKey.length > 0
    ) {
      const sameDue =
        task.all_day === 1
          ? (remembered.dueDate ?? null) === (task.due_date ?? null)
          : (remembered.dueAt ?? null) === (task.due_at ?? null);
      if (sameDue) keys.add(remembered.occurrenceKey);
    }
  } catch {
    // Activity is best-effort history; a missing table cannot authorize a
    // stale revival.
  }
  return keys;
}

interface LostAccessCandidateRow {
  id: string;
  occurrence_key: string;
  subscription_id: string;
  channel: string;
}

function lostAccessCandidateRows(
  db: BetterDb,
  task: TaskRow,
  subscriptions: SubscriptionRow[],
  nowIso: string,
): Array<{ row: LostAccessCandidateRow; timezone: string }> {
  if (subscriptions.length === 0) return [];
  let rows: LostAccessCandidateRow[];
  try {
    rows = db
      .prepare(
        `SELECT id, occurrence_key, subscription_id, channel FROM deliveries
          WHERE task_id = ? AND status = 'skipped'
            AND last_error = ?
            AND channel IN ('webpush','ntfy','webhook')
            AND subscription_id <> ''
          ORDER BY id ASC`,
      )
      .all(task.id, LOST_ACCESS_DELIVERY_ERROR) as LostAccessCandidateRow[];
  } catch {
    return [];
  }
  if (rows.length === 0) return [];
  const activeKeys = activeOneOffOccurrenceKeys(db, task, nowIso);
  if (activeKeys.size === 0) return [];
  const byId = new Map(
    subscriptions.map((sub) => [`${channelOf(sub)}:${sub.id}`, sub]),
  );
  const result: Array<{ row: LostAccessCandidateRow; timezone: string }> = [];
  for (const row of rows) {
    const subscription = byId.get(`${row.channel}:${row.subscription_id}`);
    if (!subscription) continue;
    if (!activeKeys.has(row.occurrence_key)) continue;
    if (
      deliveryRecipientLostAccess(db, {
        channel: row.channel,
        subscription_id: row.subscription_id,
        task_id: task.id,
      })
    ) {
      continue;
    }
    result.push({ row, timezone: subscription.timezone });
  }
  return result;
}

/**
 * True when a task has a lost-access-skipped delivery whose recipient can see
 * the task again and whose occurrence is still the live one. `createDeliveries`
 * already revives fallback rows it re-enqueues; consumed armed and snooze
 * one-offs never re-enter that path, so `isDischargedFallback` must not retire
 * them before `processOneOffTask` can revive the ledger row.
 */
export function hasRevivableLostAccessDelivery(
  db: BetterDb,
  task: TaskRow,
  nowIso: string,
  subscriptions: SubscriptionRow[],
): boolean {
  return lostAccessCandidateRows(db, task, subscriptions, nowIso).length > 0;
}

/**
 * Reset eligible lost-access-skipped rows for still-live one-off occurrence
 * keys back to pending, honoring each recipient's quiet hours. Returns the
 * revived delivery ids.
 */
export function reviveLostAccessDeliveries(
  db: BetterDb,
  task: TaskRow,
  now: Date,
  nowIso: string,
  quiet: QuietHoursSetting | null,
  subscriptions: SubscriptionRow[],
): string[] {
  const candidates = lostAccessCandidateRows(db, task, subscriptions, nowIso);
  if (candidates.length === 0) return [];
  const revived: string[] = [];
  const reset = db.prepare(
    `UPDATE deliveries
        SET status = 'pending', attempts = 0, next_attempt_at = ?,
            last_status = NULL, last_error = NULL, claim_token = NULL,
            lease_until = NULL, sent_at = NULL, deleted_at = NULL,
            updated_at = ?, rev = rev + 1
      WHERE id = ? AND status = 'skipped' AND last_error = ?`,
  );
  for (const { row, timezone } of candidates) {
    const nextAttemptAt = nextAttemptFor(task, now, nowIso, quiet, timezone);
    const info = reset.run(
      nextAttemptAt,
      nowIso,
      row.id,
      LOST_ACCESS_DELIVERY_ERROR,
    );
    if (Number(info.changes) > 0) revived.push(row.id);
  }
  return revived;
}

/**
 * True when this task has already delivered a reminder from an armed source
 * (`remind_at`, `next_occurrence_at`, or a snooze). A legacy due-date
 * fallback must never fire for such a row after the armed fields are
 * consumed: e.g. an explicit remind_at 20:00 on a 09:00-due timed task clears
 * remind_at at 20:00, and the next tick must not synthesize a second fallback
 * keyed 09:00. Activity retains the delivery source in `after_json`; the
 * fallback lookback (<= 7 days) is well inside activity retention.
 */
export function hasArmedReminderHistory(
  db: BetterDb,
  task: TaskRow,
): boolean {
  // All-day one-off occurrences use one fallback key per due date, so the
  // eligibility/coverage check in `isDischargedFallback` retires an armed
  // remind/next occurrence without blocking the next recipient's local 09:00
  // tick. Snoozes are the exception: their distinct `snooze:<instant>` key is
  // not covered by the due-date row, so an all-day snooze history must still
  // suppress a duplicate fallback after expiry (scoped to the current date so
  // a new due date remains eligible).
  if (task.all_day === 1) {
    if (!task.due_date) return false;
    try {
      const row = db
        .prepare(
          `SELECT 1 AS found FROM activity
            WHERE entity_type = 'task' AND entity_id = ?
              AND action = 'reminder.enqueued'
              AND json_extract(after_json, '$.source') = 'snooze'
              AND json_extract(after_json, '$.dueDate') = ?
            LIMIT 1`,
        )
        .get(task.id, task.due_date) as { found: number } | undefined;
      return row !== undefined;
    } catch {
      return false;
    }
  }
  if (!task.due_at) return false;
  try {
    const row = db
      .prepare(
        `SELECT 1 AS found FROM activity
          WHERE entity_type = 'task' AND entity_id = ?
            AND action = 'reminder.enqueued'
            AND json_extract(after_json, '$.source') IN
                ('remind', 'remind_at', 'next', 'snooze')
            AND json_extract(after_json, '$.dueAt') = ?
          LIMIT 1`,
      )
      .get(task.id, task.due_at) as { found: number } | undefined;
    return row !== undefined;
  } catch {
    return false;
  }
}

/**
 * True when a fallback-only one-off task has already been discharged for
 * its current occurrence: no armed source is armed or due (an armed
 * `next_*` / `remind_at` still has to be consumed by the full path, which
 * clears it; any prior armed delivery retires the legacy fallback), and every
 * currently eligible subscription already carries the reminder/webpush row
 * `createDeliveries` would insert for the fallback key — or, with no
 * subscriptions, the `''` skipped row it would insert. The lookup rides the
 * `(task_id, occurrence_key)` prefix of `deliveries_dedupe_unique`.
 *
 * Coverage, not mere existence, is the discharge condition: a shared
 * all-day occurrence delivers one recipient per tick as each local
 * reminder time arrives, and a subscription added after the first tick
 * still gets its row on the next one. Both shapes keep at least one
 * eligible subscription uncovered and fall through to full processing,
 * so only the repeat-tick work is skipped — the all-day Temporal
 * resolutions, the per-subscription `INSERT OR IGNORE` attempts, and
 * (in the enqueue loop) the per-task savepoint. Retry/dead-letter state
 * lives on the existing delivery rows and is untouched.
 *
 * One existence shape is not coverage: a row skipped solely for lost
 * access whose recipient has since regained access. It falls through so
 * `createDeliveries` can reset it to `pending`; while the recipient is
 * still locked out it counts as discharged, so the row stays skipped
 * without repeat-tick work.
 */
export function isDischargedFallback(
  db: BetterDb,
  task: TaskRow,
  nowIso: string,
  subscriptions: SubscriptionRow[],
): boolean {
  if (task.next_occurrence_at !== null || task.remind_at !== null) {
    return false;
  }
  const key = fallbackOccurrenceKey(task);
  if (!key) return false;
  if (hasArmedReminderHistory(db, task)) return true;
  const rows = db
    .prepare(
      `SELECT channel, subscription_id, status, last_error FROM deliveries
        WHERE task_id = ? AND occurrence_key = ?
          AND kind = 'reminder'
          AND channel IN ('webpush','ntfy','webhook')`,
    )
    .all(task.id, key) as Array<{
    channel: string;
    subscription_id: string;
    status: string;
    last_error: string | null;
  }>;
  if (subscriptions.length === 0) {
    return rows.some((row) => row.subscription_id === "");
  }
  const bySubscription = new Map(
    rows.map((row) => [`${row.channel}:${row.subscription_id}`, row]),
  );
  return subscriptions.every((subscription) => {
    const channel = channelOf(subscription);
    const row = bySubscription.get(`${channel}:${subscription.id}`);
    if (!row) return false;
    if (
      row.status === "skipped" &&
      row.last_error === LOST_ACCESS_DELIVERY_ERROR
    ) {
      // Uncovered only when the recipient can receive again; a recipient
      // who is still locked out stays discharged (row remains skipped).
      return deliveryRecipientLostAccess(db, {
        channel,
        subscription_id: subscription.id,
        task_id: task.id,
      });
    }
    return true;
  });
}
