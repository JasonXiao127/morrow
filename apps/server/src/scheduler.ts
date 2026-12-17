/**
 * Reminder scheduler (§4).
 *
 * ## Tick
 * One 15s interval per process. A process takes `scheduler_state`'s lease
 * (`lease_owner`/`lease_until`) before doing work; a second container skips
 * until the lease expires. Work is split into three phases:
 *
 *   1. ENQUEUE   one `BEGIN IMMEDIATE` transaction
 *   2. CLAIM     one `BEGIN IMMEDIATE` transaction
 *   3. SEND      outside both transactions (network never holds SQLite)
 *
 * ## Enqueue
 * - Schedule mode: a multi-boundary downtime catch-up writes each passed
 *   boundary as a `task_completions` row with status `missed`, but
 *   `next_occurrence_*` stays on the current occurrence. Only an explicit
 *   complete/skip (anchored on `max(occurrence, completed_at)`), a snooze that
 *   consumes a stale boundary, or a CalDAV recurrence exception advances the
 *   series, so an open routine stays on Today until the user handles it.
 * - Completion mode: the scheduler never writes `missed` rows and keeps the
 *   current occurrence due until the user completes or skips it; the delivery
 *   unique key prevents repeat pushes. A leading run of resolved per-occurrence
 *   exceptions (completed RECURRENCE-ID / cancelled EXDATE) is still consumed
 *   so the series cannot stay pinned on a resolved occurrence forever.
 * - Deliveries use `INSERT OR IGNORE` on
 *   `(task_id, occurrence_key, kind, channel, subscription_id)`, so a retry of
 *   the same tick (crash, duplicate process, repeated catch-up) is a no-op.
 *   The one exception: a row skipped solely because the recipient had lost
 *   task access (`LOST_ACCESS_DELIVERY_ERROR`) is reset to `pending` in place
 *   when that recipient is eligible again, instead of the dedupe key
 *   suppressing the re-created delivery forever.
 * - Pure enqueue (delivery + system activity, plus consumption of the armed
 *   `remind_at` / `next_occurrence_*` / `snoozed_until` and the `occurrence_seq`
 *   step) never bumps task `rev`/ETag: a client that queued offline ops at the
 *   pre-tick rev must not take a false 412 when it reconnects. Only
 *   field-changing scheduler updates bump `rev` — advancing the next
 *   occurrence, incrementing `missed_count`, retiring/ending a series.
 * - A series whose recurrence definition the shared engine cannot parse
 *   (legacy/imported rows predating write-time validation) is retired on
 *   first sight: one `scheduler.error`, then `next_occurrence_*` cleared
 *   and `series_ended_at` stamped (the primary path also delivers the
 *   stored boundary once). Only
 *   recurrence-engine `RangeError`s retire; transient `SQLITE_*` failures
 *   retry next tick, and every source's `scheduler.error` is deduped to
 *   one row per entity per hour.
 *
 * ## Catch-up / digest
 * A single tick with `>= 2` due boundaries is a downtime event: the missed
 * rows are recorded and ONE `digest` delivery is enqueued instead of N
 * reminder pushes. Catch-up is capped at `catchupLimit` occurrences per task
 * per tick, which bounds the work for a routine that stays open for a long
 * time. A lone overdue occurrence stays a `reminder`, not a digest: a
 * schedule-mode routine that remains open is not downtime, and a digest would
 * duplicate the reminder for the same occurrence key.
 *
 * ## Quiet hours
 * `settings.quietHours` = `{enabled, start, end}` in the user's timezone.
 * Non-urgent reminders (priority < 3) are held until the next local `end`
 * instant, resolved through Temporal so a DST gap/fold does not shift the
 * window. Urgent reminders (priority >= 3) bypass quiet hours. The tick
 * re-checks quiet hours after claiming a delivery because settings can change
 * after it was queued.
 *
 * ## Duplicate policy (at-least-once)
 * Web Push has no server-side idempotency. A crash after the push service
 * accepts a request but before `sent` commits can produce a duplicate. Every
 * payload therefore carries a deterministic `deliveryId`; the service worker
 * keeps a bounded dedupe cache and uses `Topic` to coalesce bursts. We promise
 * "delivered or visibly failed", never "exactly once". `markSent()` only
 * succeeds with `WHERE id=? AND claim_token=? AND status='sending'`, so a
 * reclaimed/stale worker can never overwrite a newer claim.
 */

export {
  DEFAULT_LEASE_MS,
  DELIVERY_SEND_CONCURRENCY,
  DIGEST_DOWNTIME_MS,
  MAX_CLAIM_PER_TICK,
  SCHEDULER_TICK_MS,
  URGENT_PRIORITY,
  WORST_CASE_SEND_WINDOW_MS,
  type ClaimedDelivery,
  type ClaimOptions,
  type EnqueueOptions,
  type EnqueueResult,
  type QuietHoursSetting,
  type SchedulerHandle,
  type SchedulerLogger,
  type TickOptions,
  type TickResult,
} from "./schedulerCore.js";
export {
  isQuietHoursAt,
  quietHoursEnd,
  readQuietHours,
} from "./schedulerQuietHours.js";
export {
  schedulerDueTasksQuery,
  type DueSelectionCursor,
  type SchedulerDueTasksQueryOptions,
} from "./schedulerDue.js";
export { enqueueDueWork } from "./schedulerEnqueue.js";
export {
  acquireSchedulerLease,
  claimDeliveries,
  markSent,
  releaseSchedulerLease,
  renewDeliveryClaims,
  renewSchedulerLease,
} from "./schedulerLease.js";
export {
  runSchedulerTick,
  waitForSchedulerIdle,
} from "./schedulerTick.js";
export {
  maybeRunAttachmentSweep,
  maybeRunRetention,
} from "./schedulerMaintenance.js";
export {
  getActiveScheduler,
  restartSchedulerAfterRestore,
  startScheduler,
  stopScheduler,
  type StartSchedulerOptions,
} from "./schedulerLoop.js";
