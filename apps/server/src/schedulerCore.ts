import type { BetterDb } from "@morrow/db";
import { isValidTimeZone, toUtcIso } from "@morrow/shared";
import type { ActivityEventRow } from "./sse.js";
import type { NotificationSendOptions } from "./notifications.js";
import { PUSH_TIMEOUT_MS, type PushSendOptions } from "./push.js";

export const SCHEDULER_TICK_MS = 15_000;
export const MAX_CLAIM_PER_TICK = 50;
/**
 * Worker cap in `sendClaimedDeliveries` (`push.ts`). Keep this in sync: the
 * claim lease calculation below assumes at most this many sends in flight.
 */
export const DELIVERY_SEND_CONCURRENCY = 5;
/**
 * Worst-case network window for one default claim batch:
 *   ceil(MAX_CLAIM_PER_TICK / DELIVERY_SEND_CONCURRENCY) waves
 *     = ceil(50 / 5) = 10 waves
 *   * PUSH_TIMEOUT_MS (5s per send) = 50s.
 */
export const WORST_CASE_SEND_WINDOW_MS =
  Math.ceil(MAX_CLAIM_PER_TICK / DELIVERY_SEND_CONCURRENCY) * PUSH_TIMEOUT_MS;
/**
 * Claim / scheduler lease horizon. Must comfortably exceed the worst-case
 * send window so a second worker cannot reclaim active `sending` rows (and
 * duplicate pushes) while the first worker is still draining its batch. 2x
 * the 50s network window plus 20s headroom for enqueue/claim work, send-time
 * DNS guards and ledger bookkeeping = 120s. Long ticks additionally renew
 * both leases via the tick heartbeat (`schedulerTick.ts`).
 */
export const DEFAULT_LEASE_MS = Math.max(
  60_000,
  WORST_CASE_SEND_WINDOW_MS * 2 + 20_000,
);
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
  /** Test/operator DI for external ntfy/webhook sends in this tick. */
  notificationOptions?: NotificationSendOptions;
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
export function resolveNow(now?: Date | (() => Date)): Date {
  const value = typeof now === "function" ? now() : (now ?? new Date());
  return value instanceof Date ? value : new Date(value);
}

export function asIso(now: Date): string {
  return toUtcIso(now);
}

export function safeTimezone(task: TaskRow): string {
  const candidate = task.timezone || task.user_timezone || "UTC";
  return isValidTimeZone(candidate) ? candidate : "UTC";
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export interface TaskRow {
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
  reminder_disabled?: number | boolean;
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

export interface SubscriptionRow {
  id: string;
  user_id: string;
  timezone: string;
  /** Delivery channel for this recipient (legacy callers default webpush). */
  channel?: "webpush" | "ntfy" | "webhook";
}

export interface ActivityInput {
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

export interface DeliveryInsertResult {
  inserted: number;
  ids: string[];
  skippedNoDevices: boolean;
  nextAttemptAt: string | null;
}

export interface TaskProcessResult {
  deliveries: number;
  missed: number;
  digests: number;
  activities: ActivityInput[];
  error?: string;
}
// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

export function insertActivity(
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

export function activity(
  batchId: string,
  _owner: string,
  action: string,
  task: TaskRow,
  nowIso: string,
  after: Record<string, unknown>,
  summary: string,
  // Rev the task row will carry after this tick. Defaults to `task.rev + 1`,
  // which is right for the field-changing paths (occurrence advance,
  // missed_count, series end) whose `updateTaskRow` write bumps rev once.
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
export interface ProcessContext {
  batchId: string;
  owner: string;
  now: Date;
  nowIso: string;
  catchupLimit: number;
  quiet: QuietHoursSetting | null;
  subscriptions: SubscriptionRow[];
}
export function emptyEnqueueResult(): EnqueueResult {
  return {
    tasksProcessed: 0,
    deliveriesInserted: 0,
    missedInserted: 0,
    digests: 0,
    activities: 0,
    errors: 0,
  };
}
