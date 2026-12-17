import type { BetterDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { updateTaskRow } from "@morrow/domain";
import { publishActivity, type ActivityEventRow } from "./sse.js";
import {
  activity,
  asIso,
  insertActivity,
  resolveNow,
  type ActivityInput,
  type EnqueueOptions,
  type EnqueueResult,
  type ProcessContext,
  type SubscriptionRow,
} from "./schedulerCore.js";
import { readQuietHours } from "./schedulerQuietHours.js";
import {
  rememberCommittedDueCursor,
  selectDueTasksWithCursor,
  selectLostAccessRevivalTasks,
} from "./schedulerDue.js";
import {
  enabledSubscriptionsFor,
  hasRevivableLostAccessDelivery,
  isDischargedFallback,
} from "./schedulerDeliveries.js";
import { isInvalidRecurrenceError } from "./schedulerRecurrence.js";
import { processTask } from "./schedulerOneOffProcess.js";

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
    const selection = selectDueTasksWithCursor(db, nowIso, taskLimit);
    let tasks = selection.tasks;
    // Always give consumed armed/snoozed one-offs a bounded revival pass,
    // even when the normal due window is full of discharged fallbacks; the
    // total loop work stays bounded at 2 * taskLimit.
    const revival = selectLostAccessRevivalTasks(
      db,
      nowIso,
      taskLimit,
      new Set(tasks.map((task) => task.id)),
    );
    if (revival.length > 0) tasks = [...tasks, ...revival];
    for (const task of tasks) {
      const dueSnooze =
        task.snoozed_until !== null && task.snoozed_until <= nowIso;
      if (task.reminder_disabled === 1 && !dueSnooze) continue;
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
        isDischargedFallback(db, task, nowIso, subscriptions) &&
        !hasRevivableLostAccessDelivery(
          db,
          task,
          nowIso,
          subscriptions,
        )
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
    return {
      cursor: selection.cursor,
      cursorPersisted: selection.cursorPersisted,
      stalePersistedRow: selection.stalePersistedRow,
    };
  });

  const committedCursor = run.immediate();
  // Publish the in-memory cursor only after commit: a rolled-back tick must
  // not leave memory ahead of DB state, and a committed tick whose settings
  // write failed records the stale persisted row captured inside the
  // transaction so its newer fallback wins until another writer updates it.
  rememberCommittedDueCursor(
    db,
    committedCursor.cursor,
    committedCursor.cursorPersisted,
    committedCursor.stalePersistedRow,
  );
  publishActivity(published);
  return summary;
}
