import { getDb, type BetterDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import {
  emptyEnqueueResult,
  SCHEDULER_TICK_MS,
  type SchedulerHandle,
  type TickOptions,
  type TickResult,
} from "./schedulerCore.js";
import { runSchedulerTick } from "./schedulerTick.js";
import { releaseSchedulerLease } from "./schedulerLease.js";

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
