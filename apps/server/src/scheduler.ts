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
 * - Completion mode: the scheduler never advances `next_occurrence_*` and
 *   never writes `missed` rows. The occurrence stays due until the user
 *   completes or skips it; the delivery unique key prevents repeat pushes.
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
import type { BetterDb } from "@morrow/db";
import { getDb } from "@morrow/db";
import {
  addWallDays,
  applyReminderOffset,
  DEFAULT_ALL_DAY_REMINDER_TIME,
  generateOccurrences,
  hasReminderIntent,
  isUtcIso,
  isValidTimeZone,
  isWallDate,
  newId,
  nextOccurrenceAfter,
  normalizeWallTime,
  rearmAfterAdvance,
  resolveAllDayReminder,
  resolveWallTime,
  toUtcIso,
  wallDateTimeInZone,
  wallDateInZone,
  type Occurrence,
  type RecurrenceInput,
} from "@morrow/shared";
import { publishActivity, type ActivityEventRow } from "./sse.js";
import {
  sweepOrphanAttachmentFiles,
  ATTACHMENT_UPLOAD_GRACE_MS,
} from "./attachments.js";
import { runRetention } from "./retention.js";
import { maybeSendDigests } from "./digests.js";
import { deliveryRecipientLostAccess } from "./deliveries.js";
import { LOST_ACCESS_DELIVERY_ERROR, updateTaskRow } from "@morrow/domain";
import { isMaintenanceActive } from "./maintenance.js";
import { pruneChanges } from "./caldavSync.js";
import {
  sendClaimedDeliveries,
  type PushSendOptions,
  type PushDeliveryResult,
} from "./push.js";

export const SCHEDULER_TICK_MS = 15_000;
export const MAX_CLAIM_PER_TICK = 50;
export const DEFAULT_LEASE_MS = 60_000;
/**
 * Legacy single-occurrence lateness threshold. Schedule-mode digests now
 * require `>= 2` due occurrences; kept because it documents the old contract.
 */
export const DIGEST_DOWNTIME_MS = 30 * 60 * 1000;
export const URGENT_PRIORITY = 3;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface SchedulerLogger {
  info: (obj: Record<string, unknown>, msg?: string) => void;
  warn: (obj: Record<string, unknown>, msg?: string) => void;
  error: (obj: Record<string, unknown>, msg?: string) => void;
}

export interface QuietHoursSetting {
  enabled: boolean;
  /** Local wall time, HH:mm:ss. */
  start: string;
  /** Local wall time, HH:mm:ss. */
  end: string;
}

export interface EnqueueOptions {
  now?: Date | (() => Date);
  owner?: string;
  taskLimit?: number;
  catchupLimit?: number;
  batchId?: string;
}

export interface EnqueueResult {
  tasksProcessed: number;
  deliveriesInserted: number;
  missedInserted: number;
  digests: number;
  activities: number;
  errors: number;
}

export interface ClaimOptions {
  now?: Date | (() => Date);
  limit?: number;
  leaseMs?: number;
}

export interface ClaimedDelivery {
  id: string;
  task_id: string;
  occurrence_key: string;
  kind: "reminder" | "digest" | "test";
  /**
   * Historical rows may carry a channel this build no longer sends. Senders
   * reject anything other than `webpush` as unsupported rather than retrying.
   */
  channel: string;
  subscription_id: string;
  status: string;
  attempts: number;
  next_attempt_at: string | null;
  lease_until: string | null;
  claim_token: string | null;
  last_status: string | null;
  last_error: string | null;
  sent_at: string | null;
  rev: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface TickResult {
  skipped?: "lease" | "maintenance";
  enqueued: EnqueueResult;
  claimed: number;
  sent: number;
  retried: number;
  dead: number;
  skippedDeliveries: number;
}

export interface TickOptions extends EnqueueOptions, ClaimOptions {
  skipLease?: boolean;
  send?: boolean;
  pushOptions?: PushSendOptions;
  logger?: SchedulerLogger;
  /** Enable app-scheduled nightly JSON backups (prod). Tests leave this off. */
  nightlyBackup?: boolean;
  /** Hours between automatic nightly backups (default 24). */
  nightlyBackupHours?: number;
  /** Days of activity/audit history to keep (default 90; 0 disables). */
  activityRetentionDays?: number;
  /** Run morning/weekly brief checks in this tick (default on when sending). */
  digests?: boolean;
  /** Run the hourly orphan-attachment sweep in this tick (default on). */
  attachmentSweep?: boolean;
}

export interface SchedulerHandle {
  owner: string;
  tick: () => Promise<TickResult>;
  stop: () => void;
}

// ---------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------

function resolveNow(now?: Date | (() => Date)): Date {
  const value = typeof now === "function" ? now() : (now ?? new Date());
  return value instanceof Date ? value : new Date(value);
}

function asIso(now: Date): string {
  return toUtcIso(now);
}

function safeTimezone(task: TaskRow): string {
  const candidate = task.timezone || task.user_timezone || "UTC";
  return isValidTimeZone(candidate) ? candidate : "UTC";
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface TaskRow {
  id: string;
  user_id: string;
  list_id: string | null;
  title: string;
  notes: string | null;
  status: string;
  priority: number;
  all_day: number;
  timezone: string | null;
  user_timezone: string | null;
  remind_at: string | null;
  reminder_time_local: string | null;
  remind_offset_minutes: number | null;
  snoozed_until: string | null;
  due_at: string | null;
  due_date: string | null;
  dtstart_local: string | null;
  next_occurrence_at: string | null;
  next_occurrence_local: string | null;
  occurrence_seq: number;
  rrule: string | null;
  recurrence_until_utc: string | null;
  recurrence_until_date: string | null;
  recurrence_count: number | null;
  wkst: string | null;
  recurrence_mode: string;
  clamp_policy: string;
  series_ended_at: string | null;
  missed_count: number;
  rev: number;
  updated_at: string;
}

interface SubscriptionRow {
  id: string;
  user_id: string;
  timezone: string;
}

interface ActivityInput {
  batch_id: string;
  actor: string;
  action: string;
  entity_type: string;
  entity_id: string;
  before_json: string | null;
  after_json: string | null;
  summary: string;
  created_at: string;
}

interface DeliveryInsertResult {
  inserted: number;
  ids: string[];
  skippedNoDevices: boolean;
  nextAttemptAt: string | null;
}

interface TaskProcessResult {
  deliveries: number;
  missed: number;
  digests: number;
  activities: ActivityInput[];
  error?: string;
}

// ---------------------------------------------------------------------------
// Settings / quiet hours
// ---------------------------------------------------------------------------

function parseSettingValue(value: string): unknown {
  try {
    const once: unknown = JSON.parse(value);
    return typeof once === "string" ? JSON.parse(once) : once;
  } catch {
    return value;
  }
}

function normalizeClock(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (/^\d{2}:\d{2}$/.test(trimmed)) return `${trimmed}:00`;
  if (/^\d{2}:\d{2}:\d{2}$/.test(trimmed)) return trimmed;
  return null;
}

/** Read `settings.quietHours` / `settings.quiet_hours`. Returns null when off. */
export function readQuietHours(
  db: BetterDb,
  _userId?: string,
): QuietHoursSetting | null {
  let rows: Array<{ key: string; value: string }>;
  try {
    rows = db
      .prepare(
        `SELECT key, value FROM settings
         WHERE key IN ('quietHours', 'quiet_hours') AND deleted_at IS NULL`,
      )
      .all() as Array<{ key: string; value: string }>;
  } catch {
    return null;
  }
  for (const row of rows) {
    const parsed = parseSettingValue(row.value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    if (obj["enabled"] === false) continue;
    const start = normalizeClock(obj["start"]);
    const end = normalizeClock(obj["end"]);
    if (!start || !end || start === end) continue;
    return { enabled: true, start, end };
  }
  return null;
}

/** True when the local wall clock is inside the quiet window. */
export function isQuietHoursAt(
  now: Date,
  timezone: string,
  quiet: QuietHoursSetting | null,
): boolean {
  if (!quiet?.enabled || quiet.start === quiet.end) return false;
  const tz = isValidTimeZone(timezone) ? timezone : "UTC";
  let wallTime: string;
  try {
    wallTime = wallDateTimeInZone(now, tz).slice(11);
  } catch {
    return false;
  }
  // Compare normalized HH:mm:ss strings; both sides include seconds.
  if (quiet.start < quiet.end) {
    return wallTime >= quiet.start && wallTime < quiet.end;
  }
  return wallTime >= quiet.start || wallTime < quiet.end;
}

/**
 * Next local `end` instant strictly after `now`, resolved with Temporal
 * (`compatible`), so spring-forward 02:30 -> 03:30 and fold-first semantics
 * match the rest of the recurrence engine.
 */
export function quietHoursEnd(
  now: Date,
  timezone: string,
  quiet: QuietHoursSetting,
): Date {
  const tz = isValidTimeZone(timezone) ? timezone : "UTC";
  let date: string;
  try {
    date = wallDateTimeInZone(now, tz).slice(0, 10);
  } catch {
    date = now.toISOString().slice(0, 10);
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const resolved = resolveWallTime(`${date}T${quiet.end}`, tz);
      if (resolved.instant.epochMilliseconds > now.getTime()) {
        return new Date(Number(resolved.instant.epochMilliseconds));
      }
    } catch {
      // Fall through to tomorrow / UTC fallback.
    }
    date = addWallDays(date, 1);
  }
  return new Date(now.getTime() + 60 * 60 * 1000);
}

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

function insertActivity(
  db: BetterDb,
  input: ActivityInput,
): ActivityEventRow {
  const info = db
    .prepare(
      `INSERT INTO activity
        (batch_id, actor, action, entity_type, entity_id, before_json, after_json, summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.batch_id,
      input.actor,
      input.action,
      input.entity_type,
      input.entity_id,
      input.before_json,
      input.after_json,
      input.summary,
      input.created_at,
    );
  return {
    seq: Number(info.lastInsertRowid),
    batch_id: input.batch_id,
    actor: input.actor,
    action: input.action,
    entity_type: input.entity_type,
    entity_id: input.entity_id,
    before_json: input.before_json,
    after_json: input.after_json,
    summary: input.summary,
    created_at: input.created_at,
  };
}

function activity(
  batchId: string,
  owner: string,
  action: string,
  task: TaskRow,
  nowIso: string,
  after: Record<string, unknown>,
  summary: string,
  // Rev the task row will carry after this tick. Defaults to `task.rev + 1`,
  // which is right for the field-changing paths (occurrence advance,
  // missed_count, series end) whose `updateTaskRow` below bumps once.
  // Pure-enqueue callers pass `task.rev`: no task column meaningfully changes,
  // so the activity (and the SSE envelope derived from it) must not claim a
  // revision the row never took.
  options: { rev?: number } = {},
): ActivityInput {
  return {
    batch_id: batchId,
    actor: "scheduler",
    action,
    entity_type: "task",
    entity_id: task.id,
    before_json: null,
    after_json: JSON.stringify({ ...after, rev: options.rev ?? task.rev + 1 }),
    summary,
    created_at: nowIso,
  };
}

// ---------------------------------------------------------------------------
// Recurrence
// ---------------------------------------------------------------------------

function recurrenceInputFor(task: TaskRow): RecurrenceInput | null {
  if (!task.rrule || !task.dtstart_local) return null;
  const timezone = safeTimezone(task);
  try {
    return {
      rrule: task.rrule,
      dtstartLocal: task.dtstart_local,
      timezone,
      count: task.recurrence_count,
      untilUtc: isUtcIso(task.recurrence_until_utc ?? "")
        ? task.recurrence_until_utc
        : null,
      untilDate: task.recurrence_until_date,
      wkst: task.wkst,
      clampPolicy: task.clamp_policy === "last-day" ? "last-day" : "skip",
      allDay: task.all_day === 1,
      reminderTimeLocal: task.reminder_time_local,
    };
  } catch {
    return null;
  }
}

interface DueOccurrence {
  occurrenceKey: string;
  instantIso: string;
  local: string;
}

function dueFromOccurrence(occurrence: Occurrence): DueOccurrence {
  return {
    occurrenceKey: occurrence.occurrenceKey,
    instantIso: occurrence.instantIso,
    local: occurrence.local,
  };
}

/**
 * Occurrences at or after the stored boundary that are already due. The first
 * element is normally the stored `next_occurrence_at` itself.
 *
 * `upTo` is the tick instant (inclusive), so generation stops at the window
 * end instead of materializing `catchupLimit` occurrences far beyond `now`
 * for every due task in the tick. The `<= nowIso` filter is kept as a
 * belt-and-braces guard; the stored boundary stays pinned by the caller
 * exactly as before when nothing is due in the window.
 */
function collectDueOccurrences(
  input: RecurrenceInput,
  nextOccurrenceAt: string,
  nowIso: string,
  catchupLimit: number,
): DueOccurrence[] {
  const after = new Date(Date.parse(nextOccurrenceAt) - 1).toISOString();
  const occurrences = generateOccurrences(input, {
    after,
    upTo: nowIso,
    limit: Math.max(1, catchupLimit),
  });
  return occurrences
    .filter((occurrence) => occurrence.instantIso <= nowIso)
    .map(dueFromOccurrence);
}

function storedOccurrenceKey(task: TaskRow): string {
  if (task.all_day === 1) {
    return (
      task.next_occurrence_local?.slice(0, 10) ??
      task.due_date ??
      task.next_occurrence_at?.slice(0, 10) ??
      "1970-01-01"
    );
  }
  return task.next_occurrence_at ?? new Date(0).toISOString();
}

function exceptionForOccurrence(
  db: BetterDb,
  taskId: string,
  occurrenceKey: string,
): { status: string; completedAt: string | null } | null {
  try {
    const row = db
      .prepare(
        `SELECT status, completed_at FROM task_recurrence_exceptions
          WHERE task_id = ? AND recurrence_id = ? AND deleted_at IS NULL
          LIMIT 1`,
      )
      .get(taskId, occurrenceKey) as
      | { status: string | null; completed_at: string | null }
      | undefined;
    return row ? { status: row.status ?? "open", completedAt: row.completed_at } : null;
  } catch {
    return null;
  }
}

function recordExceptionResolution(
  db: BetterDb,
  task: TaskRow,
  occurrenceKey: string,
  status: "completed" | "cancelled",
  completedAt: string,
  nowIsoValue: string,
): boolean {
  try {
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO task_completions
           (id, task_id, occurrence_key, status, completed_at, source, rev, created_at)
         VALUES (?, ?, ?, ?, ?, 'user', 1, ?)`,
      )
      .run(
        newId(),
        task.id,
        occurrenceKey,
        status === "completed" ? "completed" : "skipped",
        completedAt,
        nowIsoValue,
      );
    return info.changes > 0;
  } catch {
    return false;
  }
}

function oneOffOccurrenceKey(task: TaskRow, instantIso: string): string {
  if (task.all_day === 1) {
    return (
      task.next_occurrence_local?.slice(0, 10) ??
      task.due_date ??
      instantIso.slice(0, 10)
    );
  }
  return instantIso;
}

/**
 * Fallback instant for tasks created with only a due date (no armed
 * `remind_at` / `next_occurrence_at`, e.g. legacy rows). Timed tasks use
 * `due_at` (+ offset); all-day tasks resolve `due_date + reminder_time_local`
 * in the task timezone (+ offset). Returns null when there is no usable due
 * date or it is still in the future.
 */
function allDayReminderInstant(
  task: TaskRow,
  timezone: string,
): string | null {
  const dueDate =
    task.due_date && isWallDate(task.due_date) ? task.due_date : null;
  if (!dueDate) return null;
  let time = DEFAULT_ALL_DAY_REMINDER_TIME;
  try {
    if (task.reminder_time_local) {
      time = normalizeWallTime(task.reminder_time_local);
    }
  } catch {
    time = DEFAULT_ALL_DAY_REMINDER_TIME;
  }
  try {
    const resolved = resolveAllDayReminder(dueDate, time, timezone);
    return applyReminderOffset(
      resolved.instantIso,
      task.remind_offset_minutes ?? 0,
    );
  } catch {
    return null;
  }
}

function dueFallbackInstant(task: TaskRow): string | null {
  if (task.all_day === 1) {
    return allDayReminderInstant(task, safeTimezone(task));
  }
  if (!task.due_at || !isUtcIso(task.due_at)) return null;
  try {
    return applyReminderOffset(task.due_at, task.remind_offset_minutes ?? 0);
  } catch {
    return null;
  }
}

/**
 * Resolve a stored all-day wall local (recurring series created before the
 * armed-instant fix) to its UTC instant in the task timezone.
 */
function resolveStoredAllDayLocal(task: TaskRow): string | null {
  const local = task.next_occurrence_local ?? task.due_date;
  if (!local) return null;
  const date = local.slice(0, 10);
  if (!isWallDate(date)) return null;
  const tz = safeTimezone(task);
  let time = DEFAULT_ALL_DAY_REMINDER_TIME;
  try {
    if (task.reminder_time_local) {
      time = normalizeWallTime(task.reminder_time_local);
    }
  } catch {
    time = DEFAULT_ALL_DAY_REMINDER_TIME;
  }
  try {
    const resolved = resolveAllDayReminder(date, time, tz);
    return applyReminderOffset(
      resolved.instantIso,
      task.remind_offset_minutes ?? 0,
    );
  } catch {
    return null;
  }
}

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
function resetLostAccessSkippedDelivery(
  db: BetterDb,
  taskId: string,
  occurrenceKey: string,
  kind: "reminder" | "digest",
  subscriptionId: string,
  nextAttemptAt: string | null,
  nowIso: string,
): string | null {
  if (!subscriptionId) return null;
  const existing = db
    .prepare(
      `SELECT id, status, last_error FROM deliveries
        WHERE task_id = ? AND occurrence_key = ? AND kind = ?
          AND channel = 'webpush' AND subscription_id = ?`,
    )
    .get(taskId, occurrenceKey, kind, subscriptionId) as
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
      channel: "webpush",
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

function createDeliveries(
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
    const id = newId();
    const info = insert.run(
      id,
      task.id,
      occurrenceKey,
      kind,
      "webpush",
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

function enabledSubscriptionsFor(
  db: BetterDb,
  task: TaskRow,
): SubscriptionRow[] {
  // Shared lists notify every member's devices; private tasks stay owner-only.
  if (task.list_id) {
    return db
      .prepare(
        `SELECT DISTINCT s.id, s.user_id, COALESCE(u.timezone, 'UTC') AS timezone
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
  }
  return db
    .prepare(
      `SELECT s.id, s.user_id, COALESCE(u.timezone, 'UTC') AS timezone
         FROM push_subscriptions s
         JOIN users u ON u.id = s.user_id AND u.deleted_at IS NULL
        WHERE s.user_id = ? AND s.enabled = 1 AND s.deleted_at IS NULL
        ORDER BY s.created_at ASC`,
    )
    .all(task.user_id) as SubscriptionRow[];
}

// ---------------------------------------------------------------------------
// Enqueue
// ---------------------------------------------------------------------------

/**
 * Rotating due-selection cursor (starvation fairness).
 *
 * Pinned-due recurring tasks stay due by design until the user handles
 * them, and a due one-off's `remind_at` is consumed on first fire — but a
 * recurring series whose boundary never advances re-occupies the head of
 * the tier-ordered LIMIT on every tick. With >= LIMIT such tasks, later
 * tiers (and pinned tasks past the LIMIT) would never be selected at all.
 * The rotatable tiers (1+) therefore rotate: each tick continues the
 * canonical (tier, sort-instant, id) order just past the previous tick's
 * last selected row and wraps to the beginning to fill the window. Every
 * tier keeps its priority order *within* a tick's window; consecutive
 * ticks cover different slices, so every due task is reached within one
 * full cycle of `ceil(due / limit)` ticks.
 *
 * Tier 0 (due snoozes) is exempt: a snooze is a deliberate user re-arm, so
 * due snoozes are always selected first, ahead of the rotating window,
 * and never wait for the cursor to come around. When the whole due set
 * fits in the window the cursor is a no-op — the wrap pass selects
 * everything and the result is re-sorted into canonical order, identical
 * to the pre-rotation selection. Pinned-task semantics are untouched:
 * missed accrual is derived from boundary dates in `processRecurringTask`,
 * never from tick counts, so a pinned task first processed a cycle late
 * accrues exactly the same missed rows as one processed immediately.
 *
 * Persistence: `scheduler_state` (singleton id=1) has no cursor column and
 * adding one needs a migration, so the cursor lives in `settings` under an
 * `internal.*` key — the same bookkeeping pattern as the retention
 * watermark (`internal.retentionLastRunAt`). `readSettings` filters
 * `internal.*`, so the cursor never reaches the settings JSON or a backup;
 * on restore it simply restarts from the beginning of the order. An
 * in-memory copy keyed by DB handle covers hosts where the settings write
 * is unavailable. The write happens inside the enqueue transaction, so a
 * rolled-back tick also rolls the cursor back.
 */
export interface DueSelectionCursor {
  tier: number;
  /** COALESCE(snoozed, next, remind, due_at) sort instant; null sorts last in its tier. */
  instant: string | null;
  id: string;
}

export interface SchedulerDueTasksQueryOptions {
  /**
   * Tier window: "all" is the legacy unfiltered scan (default, used by the
   * exported-query tests); "snoozed" is tier 0 only; "rotatable" is tiers
   * 1+ (everything the rotating cursor may slice).
   */
  scope?: "all" | "snoozed" | "rotatable";
  /** Exclusive lower bound in canonical (tier, instant, id) order. */
  after?: DueSelectionCursor | null;
  /** Inclusive upper bound in canonical order (the wrap-around pass). */
  upTo?: DueSelectionCursor | null;
}

const DUE_CURSOR_SETTING_KEY = "internal.schedulerDueCursor";
const dueCursorMemory = new WeakMap<BetterDb, DueSelectionCursor>();

/** Mirror of the tier CASE in `schedulerDueTasksQuery`, for cursor/sort keys. */
function dueTierOf(task: TaskRow, nowIso: string): number {
  if (task.snoozed_until !== null && task.snoozed_until <= nowIso) return 0;
  if (task.next_occurrence_at !== null && task.next_occurrence_at <= nowIso)
    return 1;
  if (task.remind_at !== null && task.remind_at <= nowIso) return 2;
  if (task.all_day === 1 && task.due_date !== null) return 3;
  if (task.due_at !== null) return 4;
  return 5;
}

function dueSortInstantOf(task: TaskRow): string | null {
  return (
    task.snoozed_until ??
    task.next_occurrence_at ??
    task.remind_at ??
    task.due_at
  );
}

function dueCursorOf(task: TaskRow, nowIso: string): DueSelectionCursor {
  return {
    tier: dueTierOf(task, nowIso),
    instant: dueSortInstantOf(task),
    id: task.id,
  };
}

/** Canonical due order: tier, NULL instants last, instant, then id (the SQL tiebreak). */
function compareDueRows(a: TaskRow, b: TaskRow, nowIso: string): number {
  const tierA = dueTierOf(a, nowIso);
  const tierB = dueTierOf(b, nowIso);
  if (tierA !== tierB) return tierA - tierB;
  const instantA = dueSortInstantOf(a);
  const instantB = dueSortInstantOf(b);
  if ((instantA === null) !== (instantB === null))
    return instantA === null ? 1 : -1;
  if (instantA !== null && instantB !== null && instantA !== instantB)
    return instantA < instantB ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

function isDueSelectionCursor(value: unknown): value is DueSelectionCursor {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return false;
  const cursor = value as Record<string, unknown>;
  return (
    typeof cursor["tier"] === "number" &&
    Number.isInteger(cursor["tier"]) &&
    (cursor["tier"] as number) >= 1 &&
    (cursor["tier"] as number) <= 5 &&
    (cursor["instant"] === null || typeof cursor["instant"] === "string") &&
    typeof cursor["id"] === "string" &&
    (cursor["id"] as string).length > 0
  );
}

function readDueCursor(db: BetterDb): DueSelectionCursor | null {
  try {
    const row = db
      .prepare(
        "SELECT value FROM settings WHERE key = ? AND deleted_at IS NULL",
      )
      .get(DUE_CURSOR_SETTING_KEY) as { value: string } | undefined;
    if (row) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        parsed = null;
      }
      if (isDueSelectionCursor(parsed)) {
        dueCursorMemory.set(db, parsed);
        return parsed;
      }
    }
  } catch {
    // No readable settings table: fall through to the in-memory copy.
  }
  return dueCursorMemory.get(db) ?? null;
}

function writeDueCursor(
  db: BetterDb,
  cursor: DueSelectionCursor,
  nowIso: string,
): void {
  dueCursorMemory.set(db, cursor);
  try {
    db.prepare(
      `INSERT INTO settings (key, value, rev, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(key) DO UPDATE
         SET value = excluded.value,
             rev = settings.rev + 1,
             updated_at = excluded.updated_at`,
    ).run(DUE_CURSOR_SETTING_KEY, JSON.stringify(cursor), nowIso);
  } catch {
    // Best effort: the in-memory copy above still advances this process.
  }
}

function runDueQuery(
  db: BetterDb,
  nowIso: string,
  limit: number,
  options: SchedulerDueTasksQueryOptions,
): TaskRow[] {
  const query = schedulerDueTasksQuery(nowIso, limit, options);
  return db.prepare(query.sql).all(...query.params) as TaskRow[];
}

function selectDueTasks(
  db: BetterDb,
  nowIso: string,
  limit: number,
): TaskRow[] {
  // Tier 0 (due snoozes) first, every tick, never rotated behind the cursor.
  const snoozed = runDueQuery(db, nowIso, limit, { scope: "snoozed" });
  if (snoozed.length >= limit) return snoozed;
  const remaining = limit - snoozed.length;

  const cursor = readDueCursor(db);
  let rotatable: TaskRow[];
  let rotatableExhausted: boolean;
  if (cursor) {
    const after = runDueQuery(db, nowIso, remaining, {
      scope: "rotatable",
      after: cursor,
    });
    rotatable = after;
    // A full first pass may still have truncated (or be exactly exhausted);
    // only a short first pass proves the wrap pass can see every row.
    rotatableExhausted = after.length < remaining;
    if (rotatableExhausted) {
      const wrapLimit = remaining - after.length;
      const wrap = runDueQuery(db, nowIso, wrapLimit, {
        scope: "rotatable",
        upTo: cursor,
      });
      rotatable = [...after, ...wrap];
      rotatableExhausted = wrap.length < wrapLimit;
    }
  } else {
    rotatable = runDueQuery(db, nowIso, remaining, { scope: "rotatable" });
    rotatableExhausted = rotatable.length < remaining;
  }

  if (rotatable.length > 0) {
    writeDueCursor(
      db,
      dueCursorOf(rotatable[rotatable.length - 1]!, nowIso),
      nowIso,
    );
  }
  const selected = [...snoozed, ...rotatable];
  // Whole due set fits: the cursor must be a no-op (identical selection and
  // processing order to the un-rotated scan). The first pass exhausting the
  // rotatable tiers proves nothing was truncated.
  if (rotatableExhausted) {
    selected.sort((a, b) => compareDueRows(a, b, nowIso));
  }
  return selected;
}

// Bounded history for the one-off fallback arms. Old open rows stay visible in
// the UI, but a workspace cannot fill the every-15s LIMIT with years of
// overdue fallbacks and starve newly due work. These apply only to the legacy
// `due_at` / all-day `due_date` arms; armed snooze, recurrence, and `remind_at`
// sources are real pending work and stay unbounded.
const ONE_OFF_DUE_LOOKBACK_DAYS = 7;
// UTC lookback for the armless all-day fallback arm. Three days (not two)
// covers the maximum account-timezone skew around UTC today (UTC-12…+14):
// with two days, a western-hemisphere task whose UTC due_date is already
// three days back aged out of the fallback ~1 day early and never fired.
// Armed tasks are unaffected — they select via `remind_at`/`next_occurrence_at`.
const ALL_DAY_DUE_LOOKBACK_DAYS = 3;

/**
 * The exact due-scan SQL + bound parameters. Exported for tests that assert
 * index coverage; both callers share it so a test cannot drift from the real
 * query.
 *
 * Guards keep the every-15s scan bounded:
 * - the one-off `due_at` fallback only looks back seven days, so a backlog of
 *   old overdue rows cannot occupy the LIMIT;
 * - the all-day fallback only considers wall dates inside the UTC+14 horizon
 *   and three days back (see ALL_DAY_DUE_LOOKBACK_DAYS), so neither future
 *   all-day tasks nor last year's backlog can flood the LIMIT;
 * - the legacy recurring arm is only for rows without a resolved
 *   `next_occurrence_at`, and compares the wall column directly (not
 *   `substr(...)`) so the partial index is usable.
 * `NULL` sort keys go last: SQLite orders NULL first by default, which would
 * otherwise let fired all-day reminders starve genuinely due timed tasks.
 * Armed sources (snooze/recurrence/remind_at) also sort ahead of the legacy
 * `due_at`/`due_date` fallback so 500 permanently-due fallback rows cannot
 * occupy the LIMIT and starve a newly armed reminder. Fallbacks stay
 * selectable across recipient timezones: an all-day reminder may need a
 * second tick for a member whose local 09:00 has not arrived yet.
 * `t.id` is the final tiebreak so the canonical order is total — the
 * rotating cursor in `selectDueTasks` compares (tier, sort instant, id)
 * tuples against it.
 */
export function schedulerDueTasksQuery(
  nowIso: string,
  limit: number,
  options: SchedulerDueTasksQueryOptions = {},
): { sql: string; params: Array<string | number | null> } {
  const todayUtc = wallDateInZone(nowIso, "UTC");
  // Inclusive wall-date horizon covers UTC+14 recipients (their local date is
  // one day ahead of UTC). The legacy arm uses an exclusive ISO upper bound so
  // `next_occurrence_local` remains a range scan.
  const allDayHorizon = addWallDays(todayUtc, 2);
  const allDayLookback = addWallDays(todayUtc, -ALL_DAY_DUE_LOOKBACK_DAYS);
  const legacyHorizonExclusive = addWallDays(todayUtc, 3);
  const dueAtLookback = new Date(
    Date.parse(nowIso) - ONE_OFF_DUE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const tierExpr = `CASE
                   WHEN t.snoozed_until IS NOT NULL AND t.snoozed_until <= ? THEN 0
                   WHEN t.next_occurrence_at IS NOT NULL AND t.next_occurrence_at <= ? THEN 1
                   WHEN t.remind_at IS NOT NULL AND t.remind_at <= ? THEN 2
                   WHEN t.all_day = 1 AND t.due_date IS NOT NULL THEN 3
                   WHEN t.due_at IS NOT NULL THEN 4
                   ELSE 5
                 END`;
  const instantExpr =
    "COALESCE(t.snoozed_until, t.next_occurrence_at, t.remind_at, t.due_at)";
  // Params are appended in exact textual placeholder order as the SQL is
  // assembled: outer WHERE + IN arms first, then the scope/cursor
  // predicates and ORDER BY below, then LIMIT in the return statement.
  const params: Array<string | number | null> = [
    nowIso,
    nowIso,
    nowIso,
    nowIso,
    dueAtLookback,
    nowIso,
    allDayLookback,
    allDayHorizon,
    legacyHorizonExclusive,
  ];
  const tierSql = (): string => {
    params.push(nowIso, nowIso, nowIso);
    return tierExpr;
  };
  // Lexicographic (tier, NULL-flag, instant, id) comparison against the
  // cursor. `IS` (not `=`) for the instant equality branch so NULL sort
  // instants (all-day fallbacks) compare correctly; the definite id
  // branch resolves the NULL produced by `instant > NULL` in SQLite's
  // three-valued logic.
  const tuplePredicate = (
    cursor: DueSelectionCursor,
    inclusive: boolean,
  ): string => {
    const nullFlag = cursor.instant === null ? 1 : 0;
    const cmp = inclusive ? "<" : ">";
    const idCmp = inclusive ? "<=" : ">";
    const instantNull = `(${instantExpr} IS NULL)`;
    let predicate = `(${tierSql()} ${cmp} ?`;
    params.push(cursor.tier);
    predicate += ` OR (${tierSql()} = ? AND ${instantNull} ${cmp} ?)`;
    params.push(cursor.tier, nullFlag);
    predicate += ` OR (${tierSql()} = ? AND ${instantNull} = ? AND ${instantExpr} ${cmp} ?)`;
    params.push(cursor.tier, nullFlag, cursor.instant);
    predicate += ` OR (${tierSql()} = ? AND ${instantNull} = ? AND ${instantExpr} IS ? AND t.id ${idCmp} ?))`;
    params.push(cursor.tier, nullFlag, cursor.instant, cursor.id);
    return predicate;
  };
  let extra = "";
  if (options.scope === "snoozed")
    extra += ` AND (${tierSql()} = 0)`;
  else if (options.scope === "rotatable")
    extra += ` AND (${tierSql()} >= 1)`;
  if (options.after) extra += ` AND ${tuplePredicate(options.after, false)}`;
  if (options.upTo) extra += ` AND ${tuplePredicate(options.upTo, true)}`;

  const sql = `SELECT t.*, u.timezone AS user_timezone
       FROM tasks t
       JOIN users u ON u.id = t.user_id
       WHERE t.deleted_at IS NULL
         AND t.status = 'open'
         AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?)
         AND t.id IN (
           SELECT id FROM tasks
            WHERE deleted_at IS NULL AND status = 'open'
              AND snoozed_until IS NOT NULL AND snoozed_until <= ?
           UNION
           SELECT id FROM tasks
            WHERE deleted_at IS NULL AND status = 'open'
              AND next_occurrence_at IS NOT NULL AND next_occurrence_at <= ?
           UNION
           SELECT id FROM tasks
            WHERE deleted_at IS NULL AND status = 'open'
              AND remind_at IS NOT NULL AND remind_at <= ?
           UNION
           SELECT id FROM tasks
            WHERE deleted_at IS NULL AND status = 'open'
              AND due_at IS NOT NULL AND due_at >= ? AND due_at <= ?
           UNION
           SELECT id FROM tasks
            WHERE deleted_at IS NULL AND status = 'open'
              AND all_day = 1 AND due_date IS NOT NULL
              AND due_date >= ? AND due_date <= ?
           UNION
           SELECT id FROM tasks
            WHERE deleted_at IS NULL AND status = 'open'
              AND rrule IS NOT NULL AND next_occurrence_at IS NULL
              AND next_occurrence_local IS NOT NULL
              AND next_occurrence_local < ?
         )
       ${extra}
       ORDER BY ${tierSql()} ASC,
                (${instantExpr} IS NULL) ASC,
                ${instantExpr} ASC,
                t.id ASC
       LIMIT ?`;
  return {
    sql,
    params: [...params, limit],
  };
}

function nextAttemptFor(
  task: TaskRow,
  now: Date,
  nowIso: string,
  quiet: QuietHoursSetting | null,
  recipientTimezone?: string | null,
): string {
  if (!quiet || task.priority >= URGENT_PRIORITY) return nowIso;
  // Quiet hours belong to the person being notified, not the task owner.
  const tz =
    recipientTimezone && isValidTimeZone(recipientTimezone)
      ? recipientTimezone
      : safeTimezone(task);
  if (!isQuietHoursAt(now, tz, quiet)) return nowIso;
  return toUtcIso(quietHoursEnd(now, tz, quiet));
}

interface ProcessContext {
  batchId: string;
  owner: string;
  now: Date;
  nowIso: string;
  catchupLimit: number;
  quiet: QuietHoursSetting | null;
  subscriptions: SubscriptionRow[];
}

/**
 * Recurrence-invalid classification.
 *
 * The shared recurrence engine (`packages/shared/src/recurrence.ts`) signals
 * an unparseable/invalid series definition exclusively with `RangeError`:
 * `parseInput`/`parseRuleText` throw it for bad RRULE text, malformed
 * `dtstart_local`, WKST/COUNT/UNTIL conflicts, and unknown timezones, and
 * Temporal wall-time parsing raises `RangeError` too. `generateOccurrences`
 * and `nextOccurrenceAfter` both funnel through that parser.
 *
 * Transient infrastructure failures must NOT retire a healthy series, and
 * they never look like that: better-sqlite3 reports `database is locked`
 * (`SQLITE_BUSY`) and constraint failures as plain `Error`s carrying a
 * `SQLITE_*` `code`, not `RangeError`s. So only a `RangeError` without an
 * `SQLITE_*` code counts as recurrence-invalid; everything else is retried
 * on the next tick (with error logging deduped, below).
 */
function isInvalidRecurrenceError(error: unknown): boolean {
  if (!(error instanceof RangeError)) return false;
  const code = (error as { code?: unknown }).code;
  return !(typeof code === "string" && code.startsWith("SQLITE_"));
}

/**
 * One `scheduler.error` per entity per hour is enough signal. Identical
 * errors (same action + entity type/id) inside the window are skipped at
 * insert time; the processing failure itself is still counted in
 * `EnqueueResult.errors` by the caller.
 */
const SCHEDULER_ERROR_DEDUPE_MS = 60 * 60 * 1_000;

function schedulerErrorLoggedRecently(
  db: BetterDb,
  entityType: string,
  entityId: string,
  nowIso: string,
): boolean {
  const since = new Date(Date.parse(nowIso) - SCHEDULER_ERROR_DEDUPE_MS).toISOString();
  try {
    const row = db
      .prepare(
        `SELECT 1 AS found FROM activity
          WHERE action = 'scheduler.error' AND entity_type = ? AND entity_id = ?
            AND created_at >= ?
          LIMIT 1`,
      )
      .get(entityType, entityId, since) as { found: number } | undefined;
    return row !== undefined;
  } catch {
    // An unreadable activity table must not suppress the only error signal
    // entirely; the insert attempt below reports its own failure.
    return false;
  }
}

/**
 * Retire an unresolvable recurring series exactly once: log one
 * `scheduler.error`, deliver the stored boundary once (so the user still
 * gets that occurrence), then clear `next_occurrence_*` and stamp
 * `series_ended_at` so later ticks stop selecting the poisoned series.
 */
function retireUnresolvableRecurringTask(
  db: BetterDb,
  task: TaskRow,
  ctx: ProcessContext,
  errorDetail: string,
): TaskProcessResult {
  const result: TaskProcessResult = {
    deliveries: 0,
    missed: 0,
    digests: 0,
    activities: [],
  };
  result.activities.push(
    activity(
      ctx.batchId,
      ctx.owner,
      "scheduler.error",
      task,
      ctx.nowIso,
      { error: errorDetail, nextOccurrenceAt: task.next_occurrence_at },
      `Recurrence could not be resolved for "${task.title}"`,
    ),
  );
  const occurrenceKey = storedOccurrenceKey(task);
  const created = createDeliveries(db, task, occurrenceKey, "reminder", ctx);
  result.deliveries += created.inserted;
  if (created.inserted > 0) {
    result.activities.push(
      activity(
        ctx.batchId,
        ctx.owner,
        "reminder.enqueued",
        task,
        ctx.nowIso,
        {
          occurrenceKey,
          deliveryIds: created.ids,
          skippedNoDevices: created.skippedNoDevices,
        },
        created.skippedNoDevices
          ? `Reminder due, no devices: "${task.title}"`
          : `Reminder queued: "${task.title}"`,
      ),
    );
  }
  updateTaskRow(
    db,
    task.id,
    {
      next_occurrence_at: null,
      next_occurrence_local: null,
      series_ended_at: ctx.nowIso,
    },
    { updatedAt: ctx.nowIso, requireLive: true },
  );
  return result;
}

function processRecurringTask(
  db: BetterDb,
  task: TaskRow,
  ctx: ProcessContext,
): TaskProcessResult {
  const input = recurrenceInputFor(task);
  const result: TaskProcessResult = {
    deliveries: 0,
    missed: 0,
    digests: 0,
    activities: [],
  };
  if (!input) {
    // A task with `next_occurrence_at` but no usable rule cannot be advanced
    // by the recurrence engine. Deliver the stored boundary once, then clear
    // it so the next tick does not loop forever.
    return retireUnresolvableRecurringTask(db, task, ctx, "invalid recurrence");
  }

  const storedAt = task.next_occurrence_at;
  if (!storedAt) return result;

  let rawDue: DueOccurrence[];
  try {
    rawDue = collectDueOccurrences(
      input,
      storedAt,
      ctx.nowIso,
      ctx.catchupLimit,
    );
  } catch (error) {
    // Only the shared recurrence parser's invalid-definition signal
    // (RangeError from generateOccurrences/parseInput) retires the series.
    // Anything else (e.g. a transient DB error raised while resolving
    // occurrences) propagates to enqueueDueWork, which retries next tick.
    if (!isInvalidRecurrenceError(error)) throw error;
    return retireUnresolvableRecurringTask(
      db,
      task,
      ctx,
      error instanceof Error ? error.message.slice(0, 300) : "invalid recurrence",
    );
  }
  if (rawDue.length === 0) {
    // The stored boundary is not a valid occurrence (e.g. a timezone change
    // left an old instant behind). Deliver that boundary once rather than
    // losing the reminder; it is not a normal scheduled routine.
    rawDue = [
      {
        occurrenceKey: storedOccurrenceKey(task),
        instantIso: storedAt,
        local: task.next_occurrence_local ?? storedAt,
      },
    ];
  }

  // A completed or cancelled per-occurrence exception suppresses the base
  // reminder for that occurrence. The exception's own completion row keeps
  // the series history honest; open overridden occurrences still use the base
  // reminder timing in this MVP.
  // Only a leading run of resolved occurrences may be consumed below: an
  // unresolved earlier occurrence keeps its own boundary.
  let resolvedPrefix = 0;
  let stillPrefix = true;
  const due = rawDue.filter((occurrence) => {
    const exception = exceptionForOccurrence(
      db,
      task.id,
      occurrence.occurrenceKey,
    );
    if (!exception || exception.status === "open") {
      stillPrefix = false;
      return true;
    }
    if (exception.status === "done" || exception.status === "cancelled") {
      recordExceptionResolution(
        db,
        task,
        occurrence.occurrenceKey,
        exception.status === "done" ? "completed" : "cancelled",
        exception.completedAt ?? ctx.nowIso,
        ctx.nowIso,
      );
      if (stillPrefix) resolvedPrefix += 1;
      return false;
    }
    stillPrefix = false;
    return true;
  });

  const completionMode = task.recurrence_mode === "completion";
  if (completionMode) {
    if (due.length === 0) return result;
    const current = due[0]!;
    const created = createDeliveries(
      db,
      task,
      current.occurrenceKey,
      "reminder",
      ctx,
    );
    result.deliveries += created.inserted;
    if (created.inserted > 0) {
      result.activities.push(
        activity(
          ctx.batchId,
          ctx.owner,
          "reminder.enqueued",
          task,
          ctx.nowIso,
          {
            occurrenceKey: current.occurrenceKey,
            deliveryIds: created.ids,
            recurrenceMode: "completion",
            skippedNoDevices: created.skippedNoDevices,
          },
          created.skippedNoDevices
            ? `Reminder due, no devices: "${task.title}"`
            : `Reminder queued: "${task.title}"`,
          // Pure enqueue: completion mode never touches the task row.
          { rev: task.rev },
        ),
      );
    }
    return result;
  }

  if (due.length > 0) {
    // With schedule-mode routines kept on their boundary until completion,
    // lateness alone cannot distinguish downtime from an open routine (and
    // would enqueue a second `digest` push for an occurrence that already got
    // a `reminder`). Only a real multi-occurrence catch-up is a digest.
    const digest = due.length >= 2;
    const insertion = digest ? due[due.length - 1]! : due[0]!;

    if (digest) {
      const insertMissed = db.prepare(
        `INSERT OR IGNORE INTO task_completions
           (id, task_id, occurrence_key, status, completed_at, source, rev, created_at)
         VALUES (?, ?, ?, 'missed', ?, 'scheduler', 1, ?)`,
      );
      for (const occurrence of due) {
        const info = insertMissed.run(
          newId(),
          task.id,
          occurrence.occurrenceKey,
          occurrence.instantIso,
          ctx.nowIso,
        );
        if (info.changes > 0) {
          result.missed += 1;
          result.activities.push(
            activity(
              ctx.batchId,
              ctx.owner,
              "task.missed",
              task,
              ctx.nowIso,
              {
                occurrenceKey: occurrence.occurrenceKey,
                status: "missed",
                missedAt: occurrence.instantIso,
              },
              `Missed: "${task.title}" (${occurrence.occurrenceKey})`,
            ),
          );
        }
      }
    }

    const created = createDeliveries(
      db,
      task,
      insertion.occurrenceKey,
      digest ? "digest" : "reminder",
      ctx,
    );
    result.deliveries += created.inserted;
    if (digest) result.digests += created.inserted;
    if (created.inserted > 0) {
      // A lone reminder is pure enqueue (no task update below). The digest
      // and exception-prefix paths bump rev exactly once via the
      // missed_count / occurrence-advance updates below.
      const willBump = resolvedPrefix > 0 || result.missed > 0;
      result.activities.push(
        activity(
          ctx.batchId,
          ctx.owner,
          digest ? "reminder.digest" : "reminder.enqueued",
          task,
          ctx.nowIso,
          {
            occurrenceKey: insertion.occurrenceKey,
            deliveryIds: created.ids,
            kind: digest ? "digest" : "reminder",
            missedOccurrences: digest ? due.length : 0,
            skippedNoDevices: created.skippedNoDevices,
          },
          created.skippedNoDevices
            ? `Reminder due, no devices: "${task.title}"`
            : digest
              ? `Digest queued: "${task.title}" (${due.length} missed)`
              : `Reminder queued: "${task.title}"`,
          { rev: task.rev + (willBump ? 1 : 0) },
        ),
      );
    }
  }

  // An uncompleted schedule-mode routine keeps its occurrence boundary and
  // sequence. Only a leading run of exception-resolved occurrences may be
  // consumed, so a CalDAV complete/cancel does not pin the series forever.
  if (resolvedPrefix > 0) {
    const lastResolved = rawDue[resolvedPrefix - 1]!;
    const next = nextOccurrenceAfter(input, lastResolved.instantIso);
    const rearm = rearmAfterAdvance({
      next,
      timezone: safeTimezone(task),
      reminderTimeLocal: task.reminder_time_local,
      remindOffsetMinutes: task.remind_offset_minutes,
      hadReminderIntent: hasReminderIntent({
        remindAt: task.remind_at,
        remindOffsetMinutes: task.remind_offset_minutes,
        reminderTimeLocal: task.reminder_time_local,
      }),
    });
    updateTaskRow(
      db,
      task.id,
      {
        next_occurrence_at: rearm.nextOccurrenceAt,
        next_occurrence_local: rearm.nextOccurrenceLocal,
        remind_at: rearm.remindAt,
        occurrence_seq: rearm.occurrenceSeq ?? task.occurrence_seq,
        missed_count: task.missed_count + result.missed,
        series_ended_at:
          rearm.nextOccurrenceAt === null
            ? ctx.nowIso
            : task.series_ended_at,
      },
      { updatedAt: ctx.nowIso, requireLive: true },
    );
  } else if (result.missed > 0) {
    // Keep the boundary pinned, but the digest payload derives its
    // "N reminders while you were away" title from missed_count.
    updateTaskRow(
      db,
      task.id,
      { missed_count: task.missed_count + result.missed },
      { updatedAt: ctx.nowIso, requireLive: true },
    );
  }

  return result;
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
function deliveryExistsForOccurrence(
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
 * True when a fallback-only one-off task has already been discharged for
 * its current occurrence: no armed source is due (an armed `next_*` /
 * `remind_at` still has to be consumed by the full path, which clears it),
 * and every currently eligible subscription already carries the
 * reminder/webpush row `createDeliveries` would insert for the fallback
 * key — or, with no subscriptions, the `''` skipped row it would insert.
 * The lookup rides the `(task_id, occurrence_key)` prefix of
 * `deliveries_dedupe_unique`.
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
function isDischargedFallback(
  db: BetterDb,
  task: TaskRow,
  nowIso: string,
  subscriptions: SubscriptionRow[],
): boolean {
  if (
    (task.next_occurrence_at !== null && task.next_occurrence_at <= nowIso) ||
    (task.remind_at !== null && task.remind_at <= nowIso)
  ) {
    return false;
  }
  const key = fallbackOccurrenceKey(task);
  if (!key) return false;
  const rows = db
    .prepare(
      `SELECT subscription_id, status, last_error FROM deliveries
        WHERE task_id = ? AND occurrence_key = ?
          AND kind = 'reminder' AND channel = 'webpush'`,
    )
    .all(task.id, key) as Array<{
    subscription_id: string;
    status: string;
    last_error: string | null;
  }>;
  if (subscriptions.length === 0) {
    return rows.some((row) => row.subscription_id === "");
  }
  const bySubscription = new Map(
    rows.map((row) => [row.subscription_id, row]),
  );
  return subscriptions.every((subscription) => {
    const row = bySubscription.get(subscription.id);
    if (!row) return false;
    if (
      row.status === "skipped" &&
      row.last_error === LOST_ACCESS_DELIVERY_ERROR
    ) {
      // Uncovered only when the recipient can receive again; a recipient
      // who is still locked out stays discharged (row remains skipped).
      return deliveryRecipientLostAccess(db, {
        channel: "webpush",
        subscription_id: subscription.id,
        task_id: task.id,
      });
    }
    return true;
  });
}

function processOneOffTask(
  db: BetterDb,
  task: TaskRow,
  ctx: ProcessContext,
): TaskProcessResult {
  const result: TaskProcessResult = {
    deliveries: 0,
    missed: 0,
    digests: 0,
    activities: [],
  };
  // Discharged fallback (see isDischargedFallback): the due_at / due_date
  // fields are never consumed, so a delivered fallback task is re-selected
  // every tick inside its lookback window. Skip before the Temporal
  // all-day resolutions and the deduped insert attempts below.
  if (isDischargedFallback(db, task, ctx.nowIso, ctx.subscriptions)) {
    return result;
  }
  const dueKeys: Array<{
    key: string;
    source: "next" | "remind" | "due_at" | "due_date";
  }> = [];

  if (task.next_occurrence_at && task.next_occurrence_at <= ctx.nowIso) {
    dueKeys.push({
      key: oneOffOccurrenceKey(task, task.next_occurrence_at),
      source: "next",
    });
  }
  if (task.remind_at && task.remind_at <= ctx.nowIso) {
    const key = oneOffOccurrenceKey(task, task.remind_at);
    if (!dueKeys.some((entry) => entry.key === key)) {
      dueKeys.push({ key, source: "remind" });
    }
  }
  // Due-date fallback for tasks created with only dueAt/dueDate (legacy rows
  // or clients that bypass derivation). The unique delivery key keeps a
  // repeat tick a no-op; the armed fields are backfilled below.
  if (dueKeys.length === 0) {
    const fallbackInstant = dueFallbackInstant(task);
    if (fallbackInstant && fallbackInstant <= ctx.nowIso) {
      const key =
        task.all_day === 1
          ? (task.due_date?.slice(0, 10) ??
            task.next_occurrence_local?.slice(0, 10) ??
            fallbackInstant.slice(0, 10))
          : fallbackInstant;
      dueKeys.push({
        key,
        source: task.all_day === 1 ? "due_date" : "due_at",
      });
    }
  }
  // All-day reminders are wall-clock preferences: a shared-list member in
  // another zone gets their own 09:00, not the owner's. An explicit task
  // timezone still pins the wall clock for everyone.
  let scopedSubscriptions = ctx.subscriptions;
  if (task.all_day === 1 && task.due_date) {
    const explicitTimezone =
      task.timezone && isValidTimeZone(task.timezone) ? task.timezone : null;
    const instantFor = (timezone: string): string | null =>
      allDayReminderInstant(task, explicitTimezone ?? timezone);
    const ownerTimezone =
      task.user_timezone && isValidTimeZone(task.user_timezone)
        ? task.user_timezone
        : (task.timezone ?? "UTC");
    // Only redistribute timing when the reminder was derived from the
    // all-day wall-clock preference. A client-supplied absolute TRIGGER wins
    // and must fire at its stored instant for every recipient.
    const derivedOwner = instantFor(ownerTimezone);
    const derivedTiming =
      task.remind_at === null ||
      (derivedOwner !== null &&
        Math.abs(Date.parse(task.remind_at) - Date.parse(derivedOwner)) <
          1_000);
    if (derivedTiming) {
      const ownerDue = derivedOwner !== null && derivedOwner <= ctx.nowIso;
      scopedSubscriptions = ctx.subscriptions.filter((subscription) => {
        const instant = instantFor(subscription.timezone);
        return instant !== null && instant <= ctx.nowIso;
      });
      if (scopedSubscriptions.length === 0 && !ownerDue) return result;
      const key = task.due_date.slice(0, 10);
      if (!dueKeys.some((entry) => entry.key === key)) {
        dueKeys.push({ key, source: "due_date" });
      }
    }
  }

  if (dueKeys.length === 0) return result;
  const clearRemind =
    Boolean(task.remind_at) && task.remind_at! <= ctx.nowIso;

  // Snapshot, before this tick's inserts, whether a delivery already
  // existed for each occurrence key. A shared all-day occurrence inserts
  // one recipient's row per tick as each recipient's local reminder time
  // arrives; only the first such tick may step `occurrence_seq` (below),
  // otherwise seq would advance once per recipient tick for a single
  // occurrence. Neither tick bumps `rev`.
  const existedBeforeTick = new Map(
    dueKeys.map((entry) => [
      entry.key,
      deliveryExistsForOccurrence(db, task.id, entry.key),
    ]),
  );
  let firstDeliveryForOccurrence = false;

  for (const entry of dueKeys) {
    const created = createDeliveries(
      db,
      task,
      entry.key,
      "reminder",
      ctx,
      scopedSubscriptions,
    );
    if (created.inserted > 0 && !existedBeforeTick.get(entry.key)) {
      firstDeliveryForOccurrence = true;
    }
    result.deliveries += created.inserted;
    if (created.inserted > 0) {
      result.activities.push(
        activity(
          ctx.batchId,
          ctx.owner,
          "reminder.enqueued",
          task,
          ctx.nowIso,
          {
            occurrenceKey: entry.key,
            deliveryIds: created.ids,
            source: entry.source,
            skippedNoDevices: created.skippedNoDevices,
          },
          created.skippedNoDevices
            ? `Reminder due, no devices: "${task.title}"`
            : `Reminder queued: "${task.title}"`,
          // Pure enqueue (see rev policy at the top of this file).
          { rev: task.rev },
        ),
      );
    }
  }

  // Avoid rev churn on repeat ticks: fallback due_at/due_date rows stay
  // selectable (due instant <= now) after the first enqueue, but the unique
  // delivery key makes repeats a no-op. Only touch the task when we actually
  // enqueued something or cleared an armed field.
  const hasNextSource = dueKeys.some((entry) => entry.source === "next");
  if (result.deliveries === 0 && !clearRemind && !hasNextSource) {
    return result;
  }
  // A later recipient tick for an occurrence an earlier tick already
  // delivered: new rows were inserted above, but seq must not bump again.
  // Skip the task update entirely when no armed field needs clearing.
  const laterRecipientTick =
    result.deliveries > 0 && !firstDeliveryForOccurrence;
  if (laterRecipientTick && !clearRemind && !hasNextSource) {
    return result;
  }

  updateTaskRow(
      db,
    task.id,
    {
      next_occurrence_at: hasNextSource ? null : task.next_occurrence_at,
      next_occurrence_local: hasNextSource
        ? null
        : task.next_occurrence_local,
      remind_at: clearRemind ? null : task.remind_at,
      // One occurrence, regardless of how many recipient rows it produced,
      // and stepped only on the first tick that inserted a row for it.
      occurrence_seq:
        task.occurrence_seq + (firstDeliveryForOccurrence ? 1 : 0),
    },
    {
      updatedAt: ctx.nowIso,
      requireLive: true,
      // Consumption of the armed reminder is system bookkeeping, not a user
      // revision: never bump rev here (first tick included), or a client
      // that queued offline ops at the pre-tick rev takes a false 412.
      bumpRev: false,
    },
  );

  return result;
}

/**
 * A recurring task's `remind_at` is an alert for the upcoming occurrence
 * (for example due time minus an offset). Deliver it under the SAME
 * occurrence key as the scheduled occurrence so the unique key prevents a
 * second push when `next_occurrence_at` catches up. It never advances the
 * recurrence on its own.
 */
function processRecurringRemindAt(
  db: BetterDb,
  task: TaskRow,
  ctx: ProcessContext,
): TaskProcessResult {
  const result: TaskProcessResult = {
    deliveries: 0,
    missed: 0,
    digests: 0,
    activities: [],
  };
  if (!task.remind_at || task.remind_at > ctx.nowIso) return result;

  const occurrenceKey = task.next_occurrence_at
    ? storedOccurrenceKey(task)
    : oneOffOccurrenceKey(task, task.remind_at);
  // A pre-due reminder fires before `next_occurrence_at` reaches the
  // scheduler's recurring path. Honour the same EXDATE/overridden
  // RECURRENCE-ID suppression here, or a cancelled/completed occurrence still
  // gets a push at the offset time.
  const exception = exceptionForOccurrence(db, task.id, occurrenceKey);
  if (exception && (exception.status === "done" || exception.status === "cancelled")) {
    recordExceptionResolution(
      db,
      task,
      occurrenceKey,
      exception.status === "done" ? "completed" : "cancelled",
      exception.completedAt ?? ctx.nowIso,
      ctx.nowIso,
    );
    return result;
  }
  const created = createDeliveries(
    db,
    task,
    occurrenceKey,
    "reminder",
    ctx,
  );
  result.deliveries += created.inserted;
  if (created.inserted > 0) {
    result.activities.push(
      activity(
        ctx.batchId,
        ctx.owner,
        "reminder.enqueued",
        task,
        ctx.nowIso,
        {
          occurrenceKey,
          deliveryIds: created.ids,
          source: "remind_at",
          skippedNoDevices: created.skippedNoDevices,
        },
        created.skippedNoDevices
          ? `Reminder due, no devices: "${task.title}"`
          : `Reminder queued: "${task.title}"`,
        // Pure enqueue: clearing the fired remind_at below is consumption,
        // not a revision.
        { rev: task.rev },
      ),
    );
  }

  // Keep the intent armed for a recurring series: the advance re-arms remind_at
  // for the next occurrence, and clearing it here would silently drop the
  // offset after the first fire. The delivery unique key already prevents a
  // second push for this occurrence.
  if (!task.rrule || !task.next_occurrence_at) {
    updateTaskRow(
      db,
      task.id,
      { remind_at: null },
      { updatedAt: ctx.nowIso, requireLive: true, bumpRev: false },
    );
  }

  return result;
}

function mergeResults(
  target: TaskProcessResult,
  source: TaskProcessResult,
): TaskProcessResult {
  target.deliveries += source.deliveries;
  target.missed += source.missed;
  target.digests += source.digests;
  target.activities.push(...source.activities);
  return target;
}

/**
 * A snooze is a deliberate re-arm, not a silence.
 *
 * The user asks to be reminded again at `snoozed_until`, so it must produce its
 * own delivery row. The original reminder key stays occupied even though
 * snoozing cancels the pending delivery (`deliveries_dedupe_unique` is not a
 * partial index), which is why this uses a distinct `snooze:<instant>` key.
 *
 * The update clears `snoozed_until` *before* enqueueing: `claimDueDeliveries`
 * skips any delivery it claims while a snooze is still set.
 */
function processSnooze(
  db: BetterDb,
  task: TaskRow,
  ctx: ProcessContext,
): TaskProcessResult {
  const result: TaskProcessResult = {
    deliveries: 0,
    missed: 0,
    digests: 0,
    activities: [],
  };
  const until = task.snoozed_until;
  if (!until || until > ctx.nowIso) return result;

  const input = task.rrule ? recurrenceInputFor(task) : null;
  const staleBoundary =
    task.next_occurrence_at !== null && task.next_occurrence_at <= ctx.nowIso;
  // Schedule mode consumes a boundary that passed while the user was snoozed,
  // so the next tick does not treat it as a fresh miss. Completion mode keeps
  // the occurrence open: the user still has to finish it.
  const advance =
    Boolean(input) &&
    task.recurrence_mode !== "completion" &&
    staleBoundary;

  let nextAt: string | null = null;
  let nextLocal: string | null = null;
  let nextSeq: number | null = null;
  let ended = false;
  let remindAt: string | null =
    task.remind_at !== null && task.remind_at <= ctx.nowIso
      ? null
      : task.remind_at;

  if (advance && input) {
    const next = nextOccurrenceAfter(input, ctx.nowIso);
    const rearm = rearmAfterAdvance({
      next,
      timezone: safeTimezone(task),
      reminderTimeLocal: task.reminder_time_local,
      remindOffsetMinutes: task.remind_offset_minutes,
      hadReminderIntent: hasReminderIntent({
        remindAt: task.remind_at,
        remindOffsetMinutes: task.remind_offset_minutes,
        reminderTimeLocal: task.reminder_time_local,
      }),
    });
    nextAt = rearm.nextOccurrenceAt;
    nextLocal = rearm.nextOccurrenceLocal;
    nextSeq = rearm.occurrenceSeq;
    remindAt = rearm.remindAt;
    ended = rearm.nextOccurrenceAt === null;
  }

  updateTaskRow(
      db,
    task.id,
    {
      snoozed_until: null,
      remind_at: remindAt,
      next_occurrence_at: advance ? nextAt : task.next_occurrence_at,
      next_occurrence_local: advance ? nextLocal : task.next_occurrence_local,
      occurrence_seq:
        advance && !ended
          ? (nextSeq ?? task.occurrence_seq)
          : task.occurrence_seq,
      series_ended_at: ended ? ctx.nowIso : task.series_ended_at,
    },
    {
      updatedAt: ctx.nowIso,
      requireLive: true,
      // Expiry alone (clearing snoozed_until) is pure enqueue and must not
      // move rev/ETag. Consuming a stale boundary advances the series (or
      // ends it), which is a real schedule change and keeps the bump.
      ...(advance ? {} : { bumpRev: false }),
    },
  );

  const occurrenceKey = `snooze:${until}`;
  const created = createDeliveries(db, task, occurrenceKey, "reminder", ctx);
  result.deliveries += created.inserted;
  if (created.inserted > 0) {
    result.activities.push(
      activity(
        ctx.batchId,
        ctx.owner,
        "reminder.enqueued",
        task,
        ctx.nowIso,
        {
          occurrenceKey,
          deliveryIds: created.ids,
          source: "snooze",
          snoozedUntil: until,
          skippedNoDevices: created.skippedNoDevices,
        },
        created.skippedNoDevices
          ? `Snooze due, no devices: "${task.title}"`
          : `Snooze reminder queued: "${task.title}"`,
        { rev: task.rev + (advance ? 1 : 0) },
      ),
    );
  }

  return result;
}

function processTask(
  db: BetterDb,
  task: TaskRow,
  ctx: ProcessContext,
): TaskProcessResult {
  // A due snooze outranks every other source on the row: it is the reminder the
  // user explicitly asked for.
  if (task.snoozed_until && task.snoozed_until <= ctx.nowIso) {
    return processSnooze(db, task, ctx);
  }
  if (task.rrule) {
    if (task.next_occurrence_at) {
      const result: TaskProcessResult = {
        deliveries: 0,
        missed: 0,
        digests: 0,
        activities: [],
      };
      // Only advance the recurrence when the occurrence itself is due. A future
      // occurrence selected because `remind_at` fired must not be consumed
      // early.
      if (task.next_occurrence_at <= ctx.nowIso) {
        mergeResults(result, processRecurringTask(db, task, ctx));
      } else {
        mergeResults(result, processRecurringRemindAt(db, task, ctx));
      }
      return result;
    }
    // Armless recurring series (legacy rows without next_occurrence_at).
    // Prefer the stored wall local (all-day series) resolved in the task
    // timezone; otherwise fall through to the due-date fallback so at least
    // one reminder fires instead of none.
    if (task.remind_at && task.remind_at <= ctx.nowIso) {
      return processRecurringRemindAt(db, task, ctx);
    }
    const storedInstant = resolveStoredAllDayLocal(task);
    if (storedInstant && storedInstant <= ctx.nowIso) {
      // Backfill the real resolved instant so the next tick uses the fast
      // UTC path, then process as a due recurring boundary.
      try {
        updateTaskRow(
      db,
          task.id,
          { next_occurrence_at: storedInstant },
          { updatedAt: ctx.nowIso, requireLive: true },
        );
        const armed: TaskRow = {
          ...task,
          next_occurrence_at: storedInstant,
          // The backfill above is a field-changing update and bumped rev;
          // carry that into the snapshot so activity revs stay truthful.
          rev: task.rev + 1,
        };
        return processRecurringTask(db, armed, ctx);
      } catch {
        // Fall through to one-off fallback.
      }
    }
    // Last resort: due-date fallback (one-off path) guarantees a delivery
    // row rather than silence for legacy series.
    return processOneOffTask(db, task, ctx);
  }
  return processOneOffTask(db, task, ctx);
}

/**
 * Phase 1: enqueue due work in one `BEGIN IMMEDIATE` transaction.
 *
 * Activity rows are returned through the transaction and published only
 * after commit, so a rolled-back tick can never leak SSE events.
 */
export function enqueueDueWork(
  db: BetterDb,
  options: EnqueueOptions = {},
): EnqueueResult {
  const now = resolveNow(options.now);
  const nowIso = asIso(now);
  const owner = options.owner ?? "scheduler";
  const taskLimit = Math.max(1, options.taskLimit ?? 500);
  const catchupLimit = Math.max(1, Math.min(2_000, options.catchupLimit ?? 500));
  const batchId = options.batchId ?? newId();
  const quiet = readQuietHours(db);

  const summary: EnqueueResult = {
    tasksProcessed: 0,
    deliveriesInserted: 0,
    missedInserted: 0,
    digests: 0,
    activities: 0,
    errors: 0,
  };
  const published: ActivityEventRow[] = [];
  const subscriptionCache = new Map<string, SubscriptionRow[]>();

  const run = db.transaction(() => {
    const tasks = selectDueTasks(db, nowIso, taskLimit);
    for (const task of tasks) {
      const cacheKey = `${task.user_id}|${task.list_id ?? ""}`;
      let subscriptions = subscriptionCache.get(cacheKey);
      if (!subscriptions) {
        subscriptions = enabledSubscriptionsFor(db, task);
        subscriptionCache.set(cacheKey, subscriptions);
      }
      const ctx: ProcessContext = {
        batchId,
        owner,
        now,
        nowIso,
        catchupLimit,
        quiet,
        subscriptions,
      };

      // Discharged fallback-only one-offs are not processed at all: no
      // per-task savepoint, no Temporal resolutions (see
      // isDischargedFallback). Snooze and recurrence routing keep their
      // own paths; the same check inside processOneOffTask covers
      // armless recurring rows that fall through to it.
      if (
        !task.rrule &&
        !(task.snoozed_until && task.snoozed_until <= nowIso) &&
        isDischargedFallback(db, task, nowIso, subscriptions)
      ) {
        continue;
      }
      summary.tasksProcessed += 1;

      let localActivities: ActivityInput[] = [];
      try {
        // A savepoint per task keeps one broken recurrence from rolling back
        // the other reminders in the same tick.
        const taskTx = db.transaction(() => processTask(db, task, ctx));
        const processed = taskTx();
        summary.deliveriesInserted += processed.deliveries;
        summary.missedInserted += processed.missed;
        summary.digests += processed.digests;
        localActivities = processed.activities;
      } catch (error) {
        summary.errors += 1;
        // Belt-and-braces retirement for recurrence generation outside
        // processRecurringTask's collect path (snooze advance, the
        // resolved-prefix nextOccurrenceAfter). The per-task savepoint has
        // rolled back, so only the series fields are cleared here — no
        // delivery is synthesized (a snoozed task delivers its snooze on
        // the next tick once the stale boundary is gone). Classification
        // is the same isInvalidRecurrenceError gate: SQLITE_BUSY /
        // constraint / generic errors never retire a healthy series.
        let retiredSeries = false;
        if (task.rrule && isInvalidRecurrenceError(error)) {
          try {
            updateTaskRow(
              db,
              task.id,
              {
                next_occurrence_at: null,
                next_occurrence_local: null,
                series_ended_at: nowIso,
              },
              { updatedAt: nowIso, requireLive: true },
            );
            retiredSeries = true;
          } catch {
            // Best effort: the deduped scheduler.error below still records
            // the failure, and the next tick retries the retirement once
            // the transient fault clears.
          }
        }
        localActivities = [
          activity(
            batchId,
            owner,
            "scheduler.error",
            task,
            nowIso,
            {
              error: error instanceof Error ? error.message.slice(0, 300) : "unknown",
            },
            `Scheduler could not process "${task.title}"`,
            // A transient failure with no retirement bumped nothing.
            { rev: task.rev + (retiredSeries ? 1 : 0) },
          ),
        ];
      }

      for (const input of localActivities) {
        // Dedupe identical scheduler.error rows per entity within the
        // hour (covers both this catch and errors returned by a process
        // path), so a not-yet-retired poisoned or transiently failing
        // task cannot write an activity row every 15s tick.
        if (
          input.action === "scheduler.error" &&
          schedulerErrorLoggedRecently(db, input.entity_type, input.entity_id, nowIso)
        ) {
          continue;
        }
        try {
          published.push(insertActivity(db, input));
          summary.activities += 1;
        } catch {
          summary.errors += 1;
        }
      }
    }

    try {
      db.prepare(
        `INSERT INTO scheduler_state (id, last_tick_at)
         VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET last_tick_at = excluded.last_tick_at`,
      ).run(nowIso);
      if (summary.missedInserted > 0 || summary.digests > 0) {
        db.prepare(
          `UPDATE scheduler_state SET last_catchup_at = ? WHERE id = 1`,
        ).run(nowIso);
      }
    } catch {
      // scheduler_state is best-effort bookkeeping.
    }
  });

  run.immediate();
  publishActivity(published);
  return summary;
}

// ---------------------------------------------------------------------------
// Lease / claim
// ---------------------------------------------------------------------------

/** Take or renew the single-writer scheduler lease. */
export function acquireSchedulerLease(
  db: BetterDb,
  owner: string,
  now: Date = new Date(),
  leaseMs = DEFAULT_LEASE_MS,
): boolean {
  const nowIso = asIso(now);
  const until = asIso(new Date(now.getTime() + leaseMs));
  const info = db
    .prepare(
      `INSERT INTO scheduler_state (id, lease_owner, lease_until, last_tick_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         lease_owner = excluded.lease_owner,
         lease_until = excluded.lease_until,
         last_tick_at = excluded.last_tick_at
       WHERE scheduler_state.lease_until IS NULL
          OR scheduler_state.lease_until <= ?
          OR scheduler_state.lease_owner = ?`,
    )
    .run(owner, until, nowIso, nowIso, owner);
  return info.changes > 0;
}

export function releaseSchedulerLease(
  db: BetterDb,
  owner: string,
): void {
  try {
    db.prepare(
      `UPDATE scheduler_state
       SET lease_owner = NULL, lease_until = NULL
       WHERE id = 1 AND lease_owner = ?`,
    ).run(owner);
  } catch {
    // best effort during shutdown
  }
}

/**
 * Phase 2: reclaim stale `sending` rows, then claim up to 50 due rows.
 * `attempts` is incremented at claim time, so a crash still counts as a try
 * and cannot loop forever.
 */
export function claimDeliveries(
  db: BetterDb,
  options: ClaimOptions = {},
): ClaimedDelivery[] {
  const now = resolveNow(options.now);
  const nowIso = asIso(now);
  const limit = Math.max(1, Math.min(500, options.limit ?? MAX_CLAIM_PER_TICK));
  const leaseMs = Math.max(1_000, options.leaseMs ?? DEFAULT_LEASE_MS);
  const leaseUntil = asIso(new Date(now.getTime() + leaseMs));

  const run = db.transaction(() => {
    // Reclaim expired leases. The old claim_token is cleared, so the previous
    // worker's markSent() guard fails even if it is still alive.
    db.prepare(
      `UPDATE deliveries
       SET status = 'retry',
           claim_token = NULL,
           lease_until = NULL,
           last_error = COALESCE(last_error, 'stale sending lease reclaimed'),
           updated_at = ?
       WHERE status = 'sending'
         AND (lease_until IS NULL OR lease_until < ?)`,
    ).run(nowIso, nowIso);

    // Dead-letter anything that already exhausted its attempts instead of
    // handing it to a sender forever.
    db.prepare(
      `UPDATE deliveries
       SET status = 'dead',
           claim_token = NULL,
           lease_until = NULL,
           last_error = COALESCE(last_error, 'five failed attempts'),
           updated_at = ?
       WHERE status IN ('pending', 'retry')
         AND attempts >= 5`,
    ).run(nowIso);

    const due = db
      .prepare(
        `SELECT id FROM deliveries
         WHERE status IN ('pending', 'retry')
           AND deleted_at IS NULL
           AND attempts < 5
           AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY COALESCE(next_attempt_at, created_at) ASC
         LIMIT ?`,
      )
      .all(nowIso, limit) as Array<{ id: string }>;

    const update = db.prepare(
      `UPDATE deliveries
       SET status = 'sending',
           claim_token = ?,
           lease_until = ?,
           attempts = attempts + 1,
           updated_at = ?
       WHERE id = ?
         AND status IN ('pending', 'retry')
         AND attempts < 5`,
    );

    const claimed: ClaimedDelivery[] = [];
    for (const row of due) {
      const token = newId();
      const info = update.run(token, leaseUntil, nowIso, row.id);
      if (info.changes === 0) continue;
      const claimedRow = db
        .prepare("SELECT * FROM deliveries WHERE id = ?")
        .get(row.id) as ClaimedDelivery | undefined;
      if (claimedRow) claimed.push(claimedRow);
    }
    return claimed;
  });

  return run.immediate();
}

/**
 * Mark a delivery sent ONLY while this worker still owns the claim. Returns
 * false for a stale/reclaimed token — the losing worker must not flip state.
 */
export function markSent(
  db: BetterDb,
  deliveryId: string,
  claimToken: string,
  now: Date = new Date(),
): boolean {
  const info = db
    .prepare(
      `UPDATE deliveries
       SET status = 'sent',
           sent_at = ?,
           lease_until = NULL,
           claim_token = NULL,
           last_status = COALESCE(last_status, 'sent'),
           last_error = NULL,
           updated_at = ?,
           rev = rev + 1
       WHERE id = ? AND claim_token = ? AND status = 'sending'`,
    )
    .run(asIso(now), asIso(now), deliveryId, claimToken);
  return info.changes === 1;
}

// ---------------------------------------------------------------------------
// Tick / process lifecycle
// ---------------------------------------------------------------------------

function emptyEnqueueResult(): EnqueueResult {
  return {
    tasksProcessed: 0,
    deliveriesInserted: 0,
    missedInserted: 0,
    digests: 0,
    activities: 0,
    errors: 0,
  };
}

/**
 * Re-check quiet hours and task state after claim, before touching the
 * network. Settings can change between enqueue and send, and M1 may complete
 * or delete a task while its delivery is queued. Held rows go back to
 * `pending` with `next_attempt_at = quiet end`; the claim attempt is undone
 * so quiet hours never consume one of the five failures.
 */
function filterClaimedForSend(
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
    if (delivery.channel !== "webpush") {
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
             LEFT JOIN push_subscriptions s
               ON s.id = ? AND s.deleted_at IS NULL
             LEFT JOIN users ru
               ON ru.id = s.user_id AND ru.deleted_at IS NULL
            WHERE t.id = ?`,
        )
        .get(delivery.subscription_id, delivery.task_id) as typeof row;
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

function summarizeResults(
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

/** One full tick: lease, enqueue, claim, send, ledger activity. */
export async function runSchedulerTick(
  db: BetterDb,
  options: TickOptions = {},
): Promise<TickResult> {
  const emptySkipped = (reason: "lease" | "maintenance"): TickResult => ({
    skipped: reason,
    enqueued: emptyEnqueueResult(),
    claimed: 0,
    sent: 0,
    retried: 0,
    dead: 0,
    skippedDeliveries: 0,
  });
  if (isMaintenanceActive()) return emptySkipped("maintenance");
  // The check and increment happen in one synchronous turn: restore's gate
  // cannot slip between them, so it either sees this tick or this tick sees
  // the gate.
  activeTicks += 1;
  try {
    return await runSchedulerTickInner(db, options, emptySkipped);
  } finally {
    activeTicks = Math.max(0, activeTicks - 1);
    resolveTickWaiters();
  }
}

let activeTicks = 0;
const tickWaiters = new Set<() => void>();

function resolveTickWaiters(): void {
  if (activeTicks !== 0) return;
  for (const resolve of [...tickWaiters]) {
    tickWaiters.delete(resolve);
    resolve();
  }
}

/** Restore calls this after taking the gate so no tick can touch the handle. */
export async function waitForSchedulerIdle(
  timeoutMs = 30_000,
): Promise<boolean> {
  if (activeTicks === 0) return true;
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      tickWaiters.delete(done);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    const done = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    tickWaiters.add(done);
  });
}

async function runSchedulerTickInner(
  db: BetterDb,
  options: TickOptions,
  emptySkipped: (reason: "lease" | "maintenance") => TickResult,
): Promise<TickResult> {
  const now = resolveNow(options.now);
  const nowIso = asIso(now);
  const owner = options.owner ?? "scheduler";
  const logger = options.logger;

  if (
    !options.skipLease &&
    !acquireSchedulerLease(db, owner, now, options.leaseMs)
  ) {
    return emptySkipped("lease");
  }

  // Bound the CalDAV sync journal under the scheduler lease and maintenance
  // gate. Hysteresis keeps a burst from evicting the whole retained window:
  // prune to 40k only once the 50k cap is crossed.
  try {
    const { n } = db
      .prepare("SELECT COUNT(*) AS n FROM caldav_changes")
      .get() as { n: number };
    if (n > 50_000) {
      pruneChanges(db, 40_000);
      logger?.info(
        { before: n, retained: 40_000 },
        "pruned the CalDAV change journal",
      );
    }
  } catch (error) {
    logger?.warn(
      { err: error instanceof Error ? error.message : String(error) },
      "CalDAV journal prune failed",
    );
  }

  const batchId = options.batchId ?? newId();
  const enqueued = enqueueDueWork(db, {
    now,
    owner,
    taskLimit: options.taskLimit,
    catchupLimit: options.catchupLimit,
    batchId,
  });

  const claimed = claimDeliveries(db, {
    now,
    limit: options.limit,
    leaseMs: options.leaseMs,
  });

  const quiet = readQuietHours(db);
  const sendable =
    options.send === false
      ? []
      : filterClaimedForSend(db, claimed, now, quiet, logger);

  let results: PushDeliveryResult[] = [];
  if (options.send !== false && sendable.length > 0) {
    results = await sendClaimedDeliveries(db, sendable, {
      now,
      ...options.pushOptions,
    });
  }

  // Delivery ledger activity is written after the network call, in a short
  // transaction. The sender never holds SQLite while talking to a push
  // service. Failure here never changes the delivery outcome.
  if (results.length > 0) {
    const rows: ActivityEventRow[] = [];
    try {
      const record = db.transaction(() => {
        for (const result of results) {
          const action =
            result.status === "sent"
              ? "delivery.sent"
              : result.status === "dead"
                ? "delivery.dead"
                : result.status === "retry"
                  ? "delivery.retry"
                  : "delivery.skipped";
          const info = db
            .prepare(
              `INSERT INTO activity
                 (batch_id, actor, action, entity_type, entity_id, before_json, after_json, summary, created_at)
               VALUES (?, 'scheduler', ?, 'delivery', ?, NULL, ?, ?, ?)`,
            )
            .run(
              batchId,
              action,
              result.id,
              JSON.stringify({
                status: result.status,
                statusCode: result.statusCode ?? null,
                error: result.error ?? null,
              }),
              result.error
                ? `Delivery ${result.id}: ${result.status} (${result.error})`
                : `Delivery ${result.id}: ${result.status}`,
              nowIso,
            );
          rows.push({
            seq: Number(info.lastInsertRowid),
            batch_id: batchId,
            actor: "scheduler",
            action,
            entity_type: "delivery",
            entity_id: result.id,
            before_json: null,
            after_json: JSON.stringify({
              status: result.status,
              statusCode: result.statusCode ?? null,
              error: result.error ?? null,
            }),
            summary: result.error
              ? `Delivery ${result.id}: ${result.status} (${result.error})`
              : `Delivery ${result.id}: ${result.status}`,
            created_at: nowIso,
          });
        }
      });
      record.immediate();
      publishActivity(rows);
    } catch (error) {
      logger?.warn(
        { err: error instanceof Error ? error.message : String(error) },
        "could not write delivery activity",
      );
    }
  }

  const counts = summarizeResults(results);
  if (options.nightlyBackup) {
    try {
      await maybeRunNightlyBackup(db, now, {
        hours: options.nightlyBackupHours ?? 24,
        logger,
      });
    } catch (error) {
      logger?.warn(
        { err: error instanceof Error ? error.message : String(error) },
        "nightly backup failed",
      );
    }
  }
  maybeRunRetention(
    db,
    now,
    options.activityRetentionDays ?? 90,
    logger,
  );
  if (options.attachmentSweep !== false) {
    maybeRunAttachmentSweep(db, now, logger);
  }
  // Briefs are user-level notifications and share the scheduler lease.
  // Tests and `send:false` calls do not touch the network.
  if (options.send !== false && options.digests !== false) {
    try {
      await maybeSendDigests(db, now, { ...options.pushOptions, now });
    } catch (error) {
      logger?.warn(
        { err: error instanceof Error ? error.message : String(error) },
        "digest send failed",
      );
    }
  }
  return {
    enqueued,
    claimed: claimed.length,
    ...counts,
  };
}

let lastRetentionAt = 0;
const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETENTION_WATERMARK_KEY = "internal.retentionLastRunAt";

/**
 * Read the persisted daily-retention watermark. Falls back to the in-process
 * value when the settings row is missing or unreadable, so an old database
 * still rate-limits within one process.
 */
function readRetentionWatermark(db: BetterDb): number {
  let stored = 0;
  try {
    const row = db
      .prepare(
        "SELECT value FROM settings WHERE key = ? AND deleted_at IS NULL",
      )
      .get(RETENTION_WATERMARK_KEY) as { value: string } | undefined;
    if (row) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        parsed = row.value;
      }
      const ms =
        typeof parsed === "number" ? parsed : Date.parse(String(parsed));
      if (Number.isFinite(ms)) stored = ms;
    }
  } catch {
    // A missing settings table or a read-only DB must not break the tick.
  }
  return Math.max(stored, lastRetentionAt);
}

function writeRetentionWatermark(db: BetterDb, now: Date): void {
  try {
    db.prepare(
      `INSERT INTO settings (key, value, rev, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(key) DO UPDATE
         SET value = excluded.value,
             rev = settings.rev + 1,
             updated_at = excluded.updated_at`,
    ).run(
      RETENTION_WATERMARK_KEY,
      JSON.stringify(now.toISOString()),
      now.toISOString(),
    );
  } catch {
    // Persistence is an optimization; a failed write still rate-limits
    // in-process through lastRetentionAt.
  }
}

/**
 * Daily operational retention. Activity is the fastest-growing table; the
 * other logs (deliveries, operations, agent messages, proposals, sessions)
 * are bounded too. Core reminder data is never pruned.
 *
 * The watermark lives in `settings` so a container restart does not trigger a
 * redundant prune; `readSettings` filters `internal.*` so it never reaches the
 * bootstrap/settings JSON or a backup.
 */
export function maybeRunRetention(
  db: BetterDb,
  now: Date,
  activityRetentionDays: number,
  logger?: SchedulerLogger,
): void {
  if (!Number.isFinite(activityRetentionDays)) return;
  const lastRun = readRetentionWatermark(db);
  if (now.getTime() - lastRun < RETENTION_INTERVAL_MS) return;
  lastRetentionAt = now.getTime();
  writeRetentionWatermark(db, now);
  try {
    const counts = runRetention(db, { now, activityRetentionDays });
    const total = Object.values(counts).reduce(
      (sum, count) => sum + count,
      0,
    );
    if (total > 0) {
      logger?.info({ counts }, "pruned old operational rows");
    }
  } catch (error) {
    logger?.warn(
      { err: error instanceof Error ? error.message : String(error) },
      "operational retention failed",
    );
  }
}

let lastAttachmentSweepAt = 0;
const ATTACHMENT_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const ATTACHMENT_SWEEP_WATERMARK_KEY = "internal.attachmentSweepLastRunAt";

/**
 * Hourly orphan-attachment sweep (same watermark pattern as retention:
 * persisted in `settings` under an `internal.*` key so a container restart
 * does not re-sweep immediately, with the in-process timestamp as fallback).
 * The sweeper itself owns the grace window for in-flight `.upload-*` temp
 * files (`ATTACHMENT_UPLOAD_GRACE_MS`); failures are logged and never fail
 * the tick.
 */
export function maybeRunAttachmentSweep(
  db: BetterDb,
  now: Date,
  logger?: SchedulerLogger,
): void {
  let stored = 0;
  try {
    const row = db
      .prepare(
        "SELECT value FROM settings WHERE key = ? AND deleted_at IS NULL",
      )
      .get(ATTACHMENT_SWEEP_WATERMARK_KEY) as { value: string } | undefined;
    if (row) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        parsed = row.value;
      }
      const ms =
        typeof parsed === "number" ? parsed : Date.parse(String(parsed));
      if (Number.isFinite(ms)) stored = ms;
    }
  } catch {
    // A missing/unreadable settings table must not break the tick.
  }
  const lastRun = Math.max(stored, lastAttachmentSweepAt);
  if (now.getTime() - lastRun < ATTACHMENT_SWEEP_INTERVAL_MS) return;
  lastAttachmentSweepAt = now.getTime();
  try {
    db.prepare(
      `INSERT INTO settings (key, value, rev, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(key) DO UPDATE
         SET value = excluded.value,
             rev = settings.rev + 1,
             updated_at = excluded.updated_at`,
    ).run(
      ATTACHMENT_SWEEP_WATERMARK_KEY,
      JSON.stringify(now.toISOString()),
      now.toISOString(),
    );
  } catch {
    // Persistence is an optimization; the in-process timestamp still
    // rate-limits this process.
  }
  try {
    const result = sweepOrphanAttachmentFiles(db, {
      now,
      uploadGraceMs: ATTACHMENT_UPLOAD_GRACE_MS,
    });
    if (result.removed > 0 || result.errors > 0) {
      logger?.info({ result }, "swept orphan attachment files");
    }
  } catch (error) {
    logger?.warn(
      { err: error instanceof Error ? error.message : String(error) },
      "attachment sweep failed",
    );
  }
}

/**
 * App-scheduled nightly JSON backup (supported path §6). Runs under the
 * scheduler lease so only one process backs up. Skips when a nightly run
 * exists within `hours`. Failures are logged by the caller and never fail
 * the reminder tick. The volume-level `deploy/backup-cron.sh` remains only
 * as a secondary SQLite snapshot (stopgap).
 */
async function maybeRunNightlyBackup(
  db: BetterDb,
  now: Date,
  opts: { hours: number; logger?: SchedulerLogger },
): Promise<void> {
  let last: string | null = null;
  try {
    const row = db
      .prepare(
        `SELECT created_at FROM backup_runs WHERE status = 'nightly'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get() as { created_at: string } | undefined;
    last = row?.created_at ?? null;
  } catch (error) {
    opts.logger?.warn(
      { err: error instanceof Error ? error.message : String(error) },
      "nightly backup skipped: could not read the last nightly backup run",
    );
    return;
  }
  if (last) {
    const ageMs = now.getTime() - Date.parse(last);
    if (Number.isFinite(ageMs) && ageMs < opts.hours * 3_600_000) {
      return;
    }
  }
  // Lazy import keeps the scheduler testable without pulling backup I/O
  // into every tick; the module has no scheduler dependency.
  const { runBackupNow } = await import("./backup.js");
  const { run, restorability } = await runBackupNow(db as never, {
    status: "nightly",
    logger: opts.logger,
  });
  if (restorability?.restorable === false) {
    // Written but unrestorable: the snapshot would fail the restore
    // byte/node gates, so log at error (never throw — the tick continues,
    // matching the failure path above) with the caps in restorability.
    opts.logger?.error(
      {
        backupId: run.id,
        name: run.name,
        bytes: run.bytes,
        restorability,
        hint: "raise BACKUP_MAX_MB and/or BACKUP_MAX_NODES so the nightly backup passes the restore caps",
      },
      "nightly backup completed but is not restorable: exceeds restore caps (BACKUP_MAX_MB/BACKUP_MAX_NODES)",
    );
    return;
  }
  opts.logger?.info(
    { backupId: run.id, bytes: run.bytes },
    "nightly backup completed",
  );
}

export interface StartSchedulerOptions extends TickOptions {
  intervalMs?: number;
  tickOnStart?: boolean;
}

let active: SchedulerHandle | null = null;
let lastStartOptions: StartSchedulerOptions | null = null;

/** Start the single scheduler loop. Safe to call once per process. */
export function startScheduler(
  db: BetterDb,
  options: StartSchedulerOptions = {},
): SchedulerHandle {
  if (active) return active;
  lastStartOptions = { ...options };

  const intervalMs = Math.max(1_000, options.intervalMs ?? SCHEDULER_TICK_MS);
  const owner = options.owner ?? `scheduler:${process.pid}:${newId()}`;
  let running = false;
  let stopped = false;

  const tick = async (): Promise<TickResult> => {
    if (stopped) {
      return {
        skipped: "lease",
        enqueued: emptyEnqueueResult(),
        claimed: 0,
        sent: 0,
        retried: 0,
        dead: 0,
        skippedDeliveries: 0,
      };
    }
    if (running) {
      return {
        skipped: "lease",
        enqueued: emptyEnqueueResult(),
        claimed: 0,
        sent: 0,
        retried: 0,
        dead: 0,
        skippedDeliveries: 0,
      };
    }
    running = true;
    try {
      const result = await runSchedulerTick(db, { ...options, owner });
      if (result.enqueued.deliveriesInserted > 0 || result.claimed > 0) {
        options.logger?.info(
          {
            deliveries: result.enqueued.deliveriesInserted,
            missed: result.enqueued.missedInserted,
            claimed: result.claimed,
            sent: result.sent,
            retried: result.retried,
            dead: result.dead,
          },
          "scheduler tick",
        );
      }
      return result;
    } catch (error) {
      options.logger?.error(
        { err: error instanceof Error ? error.message : String(error) },
        "scheduler tick failed",
      );
      return {
        enqueued: emptyEnqueueResult(),
        claimed: 0,
        sent: 0,
        retried: 0,
        dead: 0,
        skippedDeliveries: 0,
      };
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref?.();

  active = {
    owner,
    tick,
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      releaseSchedulerLease(db, owner);
      if (active?.owner === owner) active = null;
    },
  };

  if (options.tickOnStart !== false) {
    void tick();
  }
  return active;
}

export function getActiveScheduler(): SchedulerHandle | null {
  return active;
}

/** Stop the process-wide scheduler (test hook and graceful shutdown). */
export function stopScheduler(): void {
  active?.stop();
  active = null;
}

/**
 * Rebuild the scheduler after a live restore reopened the DB singleton.
 * `startScheduler` captured the old handle; this restart binds the new one.
 * No-op when the scheduler was never started (tests / API-only builds).
 */
export function restartSchedulerAfterRestore(): boolean {
  const options = lastStartOptions;
  if (!options) return false;
  stopScheduler();
  startScheduler(getDb(), options);
  return true;
}

