import type { BetterDb } from "@morrow/db";
import {
  sweepOrphanAttachmentFiles,
  ATTACHMENT_UPLOAD_GRACE_MS,
} from "./attachments.js";
import { runRetention } from "./retention.js";
import type { SchedulerLogger } from "./schedulerCore.js";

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
export async function maybeRunNightlyBackup(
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
