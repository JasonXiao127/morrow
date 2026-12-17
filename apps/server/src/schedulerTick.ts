import type { BetterDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { publishActivity, type ActivityEventRow } from "./sse.js";
import { pruneChanges } from "./caldavSync.js";
import { isMaintenanceActive } from "./maintenance.js";
import { maybeSendDigests } from "./digests.js";
import {
  sendClaimedDeliveries,
  type PushDeliveryResult,
} from "./push.js";
import {
  asIso,
  emptyEnqueueResult,
  resolveNow,
  type TickOptions,
  type TickResult,
} from "./schedulerCore.js";
import { readQuietHours } from "./schedulerQuietHours.js";
import { enqueueDueWork } from "./schedulerEnqueue.js";
import {
  acquireSchedulerLease,
  claimDeliveries,
} from "./schedulerLease.js";
import {
  filterClaimedForSend,
  summarizeResults,
} from "./schedulerSend.js";
import {
  maybeRunAttachmentSweep,
  maybeRunNightlyBackup,
  maybeRunRetention,
} from "./schedulerMaintenance.js";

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
