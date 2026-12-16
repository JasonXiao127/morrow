/**
 * Restore flow (M3, plan §3 backup format + §8 backup/restore security).
 *
 * Pipeline for a live restore:
 *   1. Verify the upload (exact-byte SHA-256 + optional HMAC, 25MB cap,
 *      JSON depth/node/string caps) — backup.ts `verifyUploadBackup`.
 *   2. `dryRun` preview: diff backup vs live ({added, updated, deleted,
 *      conflicts}) without touching the DB. The shared verification layer
 *      (backup.ts `validateBackupData`) already rejects invalid settings
 *      values, non-integer/non-boolean integer columns, and unparseable
 *      RRULEs in both dry-run and live paths. FK/CHECK-grade temp-apply is
 *      enforced by `importBackup`'s scratch-DB dry-run, by the HTTP dry-run
 *      route (which scratch-applies after diffing — see backup.ts
 *      `assertDocumentAppliesToScratchDb`), and by the live temp-DB apply
 *      below.
 *   3. Typed confirm (`confirm === "RESTORE"`) + fresh step-up (route layer).
 *   4. Always write a pre-restore backup first (status `pre-restore`).
 *   5. Copy the live DB file to a temp DB, apply + migrate there,
 *      `integrity_check` + `foreign_key_check` inside the transaction,
 *      clear leases/`sending` deliveries, revoke sessions.
 *   6. Atomically swap the temp file over live, drop `-wal`/`-shm`,
 *      reopen, and re-verify integrity on the live handle.
 *
 * Attachment files orphaned by the swap are quarantined (moved to
 * `<ATTACHMENTS_DIR>/.quarantine/<timestamp>/`), never deleted: the
 * pre-restore snapshot is JSON-only and cannot restore the bytes.
 *
 * Password hashes and push keys are deliberately absent from backups, so a
 * live restore sets `login_reset_required` + `push_resubscribe_required`
 * settings flags and revokes every session (re-login everywhere).
 */

import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  closeDb,
  databaseIntegrity,
  getDb,
  openDatabase,
  setDatabaseReopenBlocked,
} from "@morrow/db";
import { newId, nowIso } from "@morrow/shared";
import {
  applyBackupDocument,
  backupActivityTruncation,
  backupActivityWarnings,
  exportBackup,
  readBackupDataSnapshot,
  resolveBackupDir,
  verifyUploadBackupAsync,
  type BackupData,
  type BackupDb,
  type BackupDocument,
  type BackupLogger,
  type BackupTableKey,
} from "./backup.js";
import { recordActivity } from "./activity.js";
import {
  ATTACHMENT_UPLOAD_GRACE_MS,
  resolveAttachmentsDir,
} from "./attachments.js";
import { invalidateCalDavSync } from "./caldavSync.js";
import { clearCalDavEtagCache } from "./caldav.js";
import { bumpWorkspaceEpoch } from "./workspaceEpoch.js";
import { ensureOwnerRole } from "./auth.js";
import { beginMaintenance, endMaintenance, waitForActiveWrites } from "./maintenance.js";
import { restartMcpServerAfterRestore, stopMcpServer } from "./mcp.js";
import {
  restartSchedulerAfterRestore,
  stopScheduler,
  waitForSchedulerIdle,
} from "./scheduler.js";
import { invalidateSseClients, pauseSseAndCloseClients } from "./sse.js";

export const RESTORE_CONFIRM_STRING = "RESTORE";

export class RestoreError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, detail: string) {
    super(detail);
    this.name = "RestoreError";
    this.status = status;
    this.code = code;
  }
}

/** Typed-confirm gate (§8): the body must carry `confirm: "RESTORE"`. */
export function assertRestoreConfirm(body: unknown): void {
  const confirm =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)["confirm"]
      : undefined;
  if (confirm !== RESTORE_CONFIRM_STRING) {
    throw new RestoreError(
      400,
      "typed_confirm_required",
      `Restore requires { "confirm": "${RESTORE_CONFIRM_STRING}" }. A pre-restore backup is written first, but this still replaces current tasks.`,
    );
  }
}

// ---------------------------------------------------------------------------
// dryRun diff
// ---------------------------------------------------------------------------

export interface TableDiff {
  added: string[];
  updated: string[];
  deleted: string[];
}

export interface SettingsDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

export interface RestoreConflict {
  table: BackupTableKey;
  id: string;
  liveUpdatedAt: string | null;
  incomingUpdatedAt: string | null;
}

export interface RestoreDiff {
  tables: Record<BackupTableKey, TableDiff>;
  settings: SettingsDiff;
  totals: { added: number; updated: number; deleted: number };
  conflicts: RestoreConflict[];
  /**
   * Attachment-file exposure for a live restore (dry-run preview). Present
   * only when the caller supplies it (see `readLiveBackupData`, which
   * annotates the live snapshot for the dry-run route; pure diff callers
   * simply omit it).
   */
  attachments?: AttachmentSweepPreview;
}

/**
 * How many live attachment rows/files a restore would sweep. JSON backups
 * exclude attachments by design and the apply step cascades the live rows
 * away, so after a swap every top-level file in the attachments directory
 * is unreferenced and gets quarantined (never deleted) by the restore.
 */
export interface AttachmentSweepPreview {
  /** Rows in the live `attachments` table (all of them are dropped by a restore). */
  rows: number;
  /** Regular files directly inside the attachments directory. */
  files: number;
  /** On-disk files referenced by a live attachment row. */
  referencedFiles: number;
  /** Live rows whose storage file is already missing from disk. */
  missingFiles: number;
  /**
   * Files the post-restore sweep would quarantine: every regular top-level
   * file except a still-recent `.upload-*` temp (the restored DB holds no
   * attachment rows by design).
   */
  wouldSweep: number;
}

function rowKey(table: BackupTableKey, row: Record<string, unknown>): string {
  if (table === "activity") return String(row["seq"] ?? "");
  switch (table) {
    case "listMembers":
      // Composite primary key; falling back to the row's JSON made every
      // membership look unique even when its role changed.
      return `${String(row["list_id"] ?? "")}:${String(row["user_id"] ?? "")}`;
    case "taskTags":
      return `${String(row["task_id"] ?? "")}:${String(row["tag_id"] ?? "")}`;
    case "dailyNotes":
      return `${String(row["user_id"] ?? "")}:${String(row["date"] ?? "")}`;
    case "taskRecurrenceExceptions":
      return `${String(row["task_id"] ?? "")}:${String(row["recurrence_id"] ?? "")}`;
    default: {
      const id = row["id"];
      return typeof id === "string" ? id : JSON.stringify(row);
    }
  }
}

/** Key-sorted canonical form so column order never counts as a change. */
function canonRow(row: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(row).sort()) sorted[key] = row[key];
  return JSON.stringify(sorted);
}

function updatedAtOf(row: Record<string, unknown>): string | null {
  const v = row["updated_at"];
  return typeof v === "string" ? v : null;
}

/**
 * Preview what a restore would do. `live` = current DB data, `incoming` =
 * the verified backup. `conflicts` flags rows the live DB changed *after*
 * the backup's copy (restoring would overwrite newer data).
 */
export function computeRestoreDiff(
  live: BackupData,
  incoming: BackupData,
  options: { attachments?: AttachmentSweepPreview } = {},
): RestoreDiff {
  const attachments =
    options.attachments ??
    (live as BackupData & { attachments?: AttachmentSweepPreview })
      .attachments;
  const tables = {} as Record<BackupTableKey, TableDiff>;
  const conflicts: RestoreConflict[] = [];
  let added = 0;
  let updated = 0;
  let deleted = 0;

  for (const table of [
    "lists",
    "listMembers",
    "tags",
    "dailyNotes",
    "tasks",
    "taskTags",
    "subtasks",
    "taskCompletions",
    "taskRecurrenceExceptions",
    "conversations",
    "activity",
  ] as const) {
    const liveById = new Map<string, Record<string, unknown>>();
    for (const row of (live[table] ?? []) as Array<Record<string, unknown>>) {
      liveById.set(rowKey(table, row), row);
    }
    const incomingById = new Map<string, Record<string, unknown>>();
    for (const row of (incoming[table] ?? []) as Array<Record<string, unknown>>) {
      incomingById.set(rowKey(table, row), row);
    }
    const diff: TableDiff = { added: [], updated: [], deleted: [] };
    for (const [id, row] of incomingById) {
      const current = liveById.get(id);
      if (!current) {
        diff.added.push(id);
      } else {
        // Compare only the columns the backup actually carries. An older
        // backup predates newer columns (e.g. ical_sequence); treating every
        // row as "updated" just because the live row has an extra column
        // would overstate a restore preview.
        const projected: Record<string, unknown> = {};
        for (const key of Object.keys(row)) projected[key] = current[key];
        if (canonRow(projected) !== canonRow(row)) {
          diff.updated.push(id);
          const liveAt = updatedAtOf(current);
          const incomingAt = updatedAtOf(row);
          if (liveAt && incomingAt && liveAt > incomingAt) {
            conflicts.push({
              table,
              id,
              liveUpdatedAt: liveAt,
              incomingUpdatedAt: incomingAt,
            });
          }
        }
      }
    }
    for (const id of liveById.keys()) {
      if (!incomingById.has(id)) diff.deleted.push(id);
    }
    diff.added.sort();
    diff.updated.sort();
    diff.deleted.sort();
    tables[table] = diff;
    added += diff.added.length;
    updated += diff.updated.length;
    deleted += diff.deleted.length;
  }

  const settings: SettingsDiff = { added: [], removed: [], changed: [] };
  const liveSettings = live.settings as Record<string, unknown>;
  const incomingSettings = incoming.settings as Record<string, unknown>;
  for (const key of Object.keys(incomingSettings).sort()) {
    if (!(key in liveSettings)) settings.added.push(key);
    else if (JSON.stringify(liveSettings[key]) !== JSON.stringify(incomingSettings[key])) {
      settings.changed.push(key);
    }
  }
  for (const key of Object.keys(liveSettings).sort()) {
    if (!(key in incomingSettings)) settings.removed.push(key);
  }

  conflicts.sort((a, b) =>
    a.table < b.table ? -1 : a.table > b.table ? 1 : a.id < b.id ? -1 : 1,
  );
  return {
    tables,
    settings,
    totals: { added, updated, deleted },
    conflicts,
    ...(attachments ? { attachments } : {}),
  };
}

// ---------------------------------------------------------------------------
// Attachment sweep preview + quarantine (restore never deletes files)
// ---------------------------------------------------------------------------

/** Minimal DB surface so callers can pass a live handle or a test double. */
export interface AttachmentSweepDb {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

export interface AttachmentSweepOptions {
  /** Defaults to `resolveAttachmentsDir()`. */
  dir?: string;
  /** Clock for the upload grace window; defaults to now. */
  now?: Date;
  /** How long a `.upload-*` temp file counts as in-flight. Defaults to 1 hour. */
  uploadGraceMs?: number;
}

function listTopLevelAttachmentFiles(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  const names: string[] = [];
  for (const entry of entries) {
    // Dirent `isFile()` is lstat-based: symlinks and directories (including
    // a `.quarantine` subtree) are excluded, never followed.
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    names.push(entry.name);
  }
  names.sort();
  return names;
}

function referencedAttachmentPaths(
  db: AttachmentSweepDb,
  dir: string,
): { rows: number; referenced: Set<string>; targets: Set<string> } {
  // Every row, including soft-deleted ones: their bytes must never be swept
  // while the row still points at them.
  const rows = db
    .prepare("SELECT storage_path FROM attachments")
    .all() as Array<{ storage_path?: unknown }>;
  const referenced = new Set<string>();
  // One canonical target per row for missing-file counting: an absolute
  // storage path as-is, a relative one inside the attachments directory.
  const targets = new Set<string>();
  for (const row of rows) {
    if (typeof row.storage_path !== "string" || row.storage_path === "") continue;
    referenced.add(path.resolve(row.storage_path));
    if (!path.isAbsolute(row.storage_path)) {
      const joined = path.resolve(dir, row.storage_path);
      referenced.add(joined);
      targets.add(joined);
    } else {
      targets.add(path.resolve(row.storage_path));
    }
  }
  return { rows: rows.length, referenced, targets };
}

/**
 * Dry-run exposure count for the CURRENT live DB: how many attachment
 * rows exist, how many of their files are on disk, and how many files a
 * restore's post-swap sweep would quarantine. A database read failure
 * throws (mirroring the sweeper) so a broken handle never reads as "zero
 * exposure"; filesystem absence reads as zero files.
 */
export function previewAttachmentSweep(
  db: AttachmentSweepDb,
  options: AttachmentSweepOptions = {},
): AttachmentSweepPreview {
  const dir = path.resolve(options.dir ?? resolveAttachmentsDir());
  const nowMs = (options.now ?? new Date()).getTime();
  const uploadGraceMs = options.uploadGraceMs ?? ATTACHMENT_UPLOAD_GRACE_MS;
  const { rows, referenced, targets } = referencedAttachmentPaths(db, dir);

  let files: string[] = [];
  try {
    files = listTopLevelAttachmentFiles(dir);
  } catch {
    files = [];
  }
  const onDisk = new Set(files.map((name) => path.resolve(dir, name)));
  let referencedFiles = 0;
  for (const name of files) {
    if (referenced.has(path.resolve(dir, name))) referencedFiles += 1;
  }
  let referencedOnDisk = 0;
  for (const target of targets) {
    if (onDisk.has(target)) referencedOnDisk += 1;
  }
  let wouldSweep = 0;
  for (const name of files) {
    if (name.startsWith(".upload-")) {
      try {
        const stat = fs.lstatSync(path.join(dir, name));
        if (nowMs - stat.mtimeMs < uploadGraceMs) continue;
      } catch {
        continue;
      }
    }
    wouldSweep += 1;
  }
  return {
    rows,
    files: files.length,
    referencedFiles,
    missingFiles: Math.max(0, targets.size - referencedOnDisk),
    wouldSweep,
  };
}

export interface QuarantineOrphanAttachmentFilesOptions
  extends AttachmentSweepOptions {
  /**
   * Destination directory. Defaults to
   * `<dir>/.quarantine/<ISO timestamp>` (created lazily on the first move).
   */
  quarantineDir?: string;
  /** Count what would be moved without moving or creating anything. */
  dryRun?: boolean;
}

export interface QuarantineOrphanAttachmentFilesResult {
  /** Files moved into quarantine (or that would be, on a dry run). */
  quarantined: number;
  /** Files kept because a restored-DB `attachments` row references them. */
  kept: number;
  /** Recent `.upload-*` temp files kept as possibly in-flight. */
  skippedRecent: number;
  /** Per-file move/mkdir failures; the file stays in place. Never thrown. */
  errors: number;
  /** Directory the files were moved to; null when nothing was created. */
  quarantineDir: string | null;
  dryRun: boolean;
}

function quarantineStamp(when: Date): string {
  // ISO timestamp with the characters that are awkward in path names
  // (colons, dots) folded to `-`.
  return when.toISOString().replace(/[:.]/g, "-");
}

/**
 * Move attachment files no `attachments` row references into
 * `<attachments>/.quarantine/<timestamp>/` instead of deleting them.
 *
 * A live restore swaps in a DB that holds no attachment rows (JSON backups
 * exclude them), so every live file becomes an orphan at that point. The
 * pre-restore snapshot is JSON-only and cannot bring the bytes back, so the
 * bytes are quarantined — recoverable by moving them back — rather than
 * unlinked. Bytes are identical (same-filesystem rename; copy+unlink only
 * as an EXDEV fallback). A failure to create the quarantine directory or to
 * move one file leaves that file exactly where it was and is counted in
 * `errors`; this function never deletes a file it could not move.
 *
 * A database read failure throws before anything is moved, so a broken
 * handle can never look like "every file is an orphan".
 */
export function quarantineOrphanAttachmentFiles(
  db: AttachmentSweepDb,
  options: QuarantineOrphanAttachmentFilesOptions = {},
): QuarantineOrphanAttachmentFilesResult {
  const dir = path.resolve(options.dir ?? resolveAttachmentsDir());
  const dryRun = options.dryRun === true;
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const uploadGraceMs = options.uploadGraceMs ?? ATTACHMENT_UPLOAD_GRACE_MS;
  const result: QuarantineOrphanAttachmentFilesResult = {
    quarantined: 0,
    kept: 0,
    skippedRecent: 0,
    errors: 0,
    quarantineDir: null,
    dryRun,
  };

  const { referenced } = referencedAttachmentPaths(db, dir);

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return result;
    result.errors += 1;
    return result;
  }
  let dirReal: string;
  try {
    dirReal = fs.realpathSync(dir);
  } catch {
    // Cannot prove containment; do not move anything.
    result.errors += 1;
    return result;
  }

  let quarantineDir = options.quarantineDir
    ? path.resolve(options.quarantineDir)
    : null;
  let quarantineReady = false;
  const ensureQuarantineDir = (): boolean => {
    if (quarantineReady) return true;
    try {
      quarantineDir ??= path.join(
        dir,
        ".quarantine",
        quarantineStamp(now),
      );
      fs.mkdirSync(quarantineDir, { recursive: true, mode: 0o700 });
      quarantineReady = true;
      result.quarantineDir = quarantineDir;
      return true;
    } catch {
      result.errors += 1;
      return false;
    }
  };

  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const fullPath = path.join(dir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      result.errors += 1;
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;

    if (referenced.has(path.resolve(fullPath))) {
      result.kept += 1;
      continue;
    }
    if (
      entry.name.startsWith(".upload-") &&
      nowMs - stat.mtimeMs < uploadGraceMs
    ) {
      result.skippedRecent += 1;
      continue;
    }

    let real: string;
    try {
      real = fs.realpathSync(fullPath);
    } catch {
      result.errors += 1;
      continue;
    }
    if (real !== dirReal && !real.startsWith(dirReal + path.sep)) {
      result.kept += 1;
      continue;
    }
    if (dryRun) {
      result.quarantined += 1;
      continue;
    }
    if (!ensureQuarantineDir()) {
      // Quarantine unavailable: keep the file in place, never delete it.
      return result;
    }
    const destination = path.join(quarantineDir as string, entry.name);
    try {
      fs.renameSync(fullPath, destination);
      result.quarantined += 1;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EXDEV") {
        try {
          fs.copyFileSync(fullPath, destination);
          fs.unlinkSync(fullPath);
          result.quarantined += 1;
          continue;
        } catch {
          // The copy may have created/truncated the destination before
          // failing (or the source unlink failed after a complete copy):
          // remove the destination partial/duplicate best-effort so
          // quarantine never shows a truncated orphan, while the source
          // file stays untouched in place. A cleanup failure here (e.g.
          // the destination is a directory) is ignored beyond the error
          // already being counted.
          try {
            fs.unlinkSync(destination);
          } catch {
            // best-effort partial cleanup
          }
          result.errors += 1;
          continue;
        }
      }
      result.errors += 1;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Post-apply cleanup: leases, sending deliveries, sessions, reset flags
// ---------------------------------------------------------------------------

/** Clear scheduler leases + `sending` deliveries (at-least-once §4). */
export function clearDeliveryLeases(db: BackupDb): void {
  try {
    db.prepare(
      `UPDATE deliveries SET status = 'skipped', lease_until = NULL, claim_token = NULL WHERE status = 'sending'`,
    ).run();
  } catch {
    // deliveries may not exist on very old handles; non-fatal.
  }
  try {
    db.prepare(
      `UPDATE scheduler_state SET lease_owner = NULL, lease_until = NULL WHERE id = 1`,
    ).run();
  } catch {
    // scheduler_state is a singleton seeded by migrations; ignore if absent.
  }
}

/** Revoke every session (forces re-login everywhere after restore). */
export function revokeAllSessions(db: BackupDb): number {
  try {
    const info = db.prepare("DELETE FROM sessions").run();
    return Number(info.changes);
  } catch {
    return 0;
  }
}

/**
 * Restore invalidation for credentials that are deliberately outside the
 * backup payload. Capture and CalDAV tokens are bearer credentials; MCP tokens
 * live in a secret setting; proposals/operations can point at rows the restore
 * replaced. All of them must not survive a database rollback/snapshot swap.
 *
 * MCP env-token tombstone: the `primary` row is the one token a later boot can
 * resurrect from `REMINDERS_MCP_TOKEN` (see `ensureMcpTokenFromEnv` in mcp.ts).
 * Deleting it would erase a prior revocation, so the next process restart
 * would silently re-insert the env token as active. Instead the primary row
 * is converted to a revoked tombstone (`revoked_at` set, hash retained only so
 * the revocation is remembered) and every non-primary token is deleted as
 * before — those random `tok_…` bearers have no env bootstrap path that could
 * recreate them. Auth already rejects revoked rows, and `ensureMcpTokenFromEnv`
 * deliberately refuses to clear a tombstone even for a changed env value:
 * the explicit operator reissue path is rotating/minting a fresh token in
 * Settings after login (`rotateMcpToken`), never an env restart.
 */
export function invalidateRestoredCredentials(db: BackupDb): void {
  for (const sql of [
    "DELETE FROM capture_tokens",
    "DELETE FROM proposals",
    "DELETE FROM operations",
    "DELETE FROM settings WHERE key = 'mcp.tokens.v1'",
  ]) {
    try {
      db.prepare(sql).run();
    } catch {
      // Older handles may lack a table; the rest of the invalidation continues.
    }
  }
  try {
    // Tombstone (do not delete) the env-bootstrap primary so a revoked env
    // token cannot resurrect on the next boot; an already-revoked row keeps
    // its original revocation time.
    db.prepare(
      "UPDATE mcp_tokens SET revoked_at = ? WHERE id = 'primary' AND revoked_at IS NULL",
    ).run(nowIso());
  } catch {
    // Older handles may lack mcp_tokens; nothing to tombstone.
  }
  try {
    db.prepare("DELETE FROM mcp_tokens WHERE id <> 'primary'").run();
  } catch {
    // Older handles may lack mcp_tokens; the rest of the invalidation continues.
  }
  // Sync tokens must not survive a rollback/snapshot swap: the restored DB
  // may contain older task state, and a client that reused a token would miss
  // the difference. Rotating the epoch forces a full sync.
  invalidateCalDavSync(db);
  // Browser clients also hold an offline outbox. Bump a workspace epoch so a
  // queued mutation created before the restore is discarded instead of being
  // replayed against the restored rows.
  bumpWorkspaceEpoch(db);
}

function setSettingsFlag(db: BackupDb, key: string, value: unknown): void {
  const now = nowIso();
  try {
    db.prepare("DELETE FROM settings WHERE key = ?").run(key);
    db.prepare(
      "INSERT INTO settings (key, value, rev, updated_at) VALUES (?, ?, 1, ?)",
    ).run(key, JSON.stringify(value), now);
  } catch {
    // Flags are advisory; never fail a restore on them.
  }
}

export interface RestoreIntoDbOptions {
  actor?: string;
  actorId?: string | null;
  batchId?: string | null;
  /** Live-restore path sets the password/push advisory flags. */
  markResetRequired?: boolean;
}

export interface RestoreIntoDbResult {
  counts: Record<string, number>;
  sessionsRevoked: number;
  /** `restored-…` member usernames created with unusable passwords. */
  stubbedUsers: string[];
  /** Signed metadata proves the export cap cut older activity rows. */
  activityTruncated: boolean;
  /** Operator-facing warnings (empty unless `activityTruncated`). */
  warnings: string[];
}

/**
 * Apply a verified backup document to an OPEN handle (temp DB file in the
 * live flow, `:memory:`/temp file in tests): replace allowlisted tables
 * with integrity checks, clear leases, revoke sessions, write the audit row.
 */
/**
 * Apply counts derived from the document's own tables (R12 parity): the
 * exact key set and values the dry-run route reports for the same document
 * (`Object.entries(document.data)` in routes.ts) — optional tables appear
 * only when present in the document, `conversations` included.
 */
function backupCountsForDocument(data: BackupData): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(data)) {
    counts[key] = Array.isArray(value)
      ? value.length
      : value && typeof value === "object"
        ? Object.keys(value).length
        : 0;
  }
  return counts;
}

export function restoreIntoDb(
  db: BackupDb,
  document: BackupDocument,
  options: RestoreIntoDbOptions = {},
): RestoreIntoDbResult {
  const applied = applyBackupDocument(db, document);
  const tx = db.transaction(() => {
    clearDeliveryLeases(db);
    const sessionsRevoked = revokeAllSessions(db);
    invalidateRestoredCredentials(db);
    if (options.markResetRequired) {
      // NOTE: the key deliberately avoids the substring "password" so it
      // passes the non-secret settings filter (SECRET_KEY_PATTERN) and the
      // UI can actually read it. Value set: { login_reset_required: true }.
      setSettingsFlag(db, "login_reset_required", true);
      setSettingsFlag(db, "push_resubscribe_required", true);
    }
    try {
      recordActivity(db, {
        batchId: options.batchId ?? newId(),
        actor: options.actor ?? "system",
        actorId: options.actorId ?? null,
        userId: options.actorId ?? null,
        action: "backup.restore",
        entityType: "backup",
        entityId: document.sha256.slice(0, 16),
        before: null,
        after: {
          sha256: document.sha256,
          exportedAt: document.exportedAt,
          schemaVersion: document.schemaVersion,
        },
        summary: `Restored backup ${document.exportedAt} (${document.sha256.slice(0, 12)}…)`,
      });
    } catch {
      // Audit is best-effort; the restore already committed above.
    }
    return sessionsRevoked;
  });
  const sessionsRevoked = tx();
  return {
    counts: backupCountsForDocument(document.data),
    sessionsRevoked,
    stubbedUsers: applied.stubbedUsers,
    activityTruncated: backupActivityTruncation(document).truncated,
    warnings: backupActivityWarnings(document),
  };
}

// ---------------------------------------------------------------------------
// Live file-swap restore (temp DB → atomic replace)
// ---------------------------------------------------------------------------

export interface LiveRestoreOptions {
  /**
   * Logger for the pre-restore snapshot export diagnostics (same shape as
   * `ExportBackupOptions.logger`, e.g. `backup_not_restorable` when the
   * snapshot would fail the restore gates). Optional: when omitted, the
   * export falls back to `console.error` as before.
   */
  logger?: BackupLogger;
  backupDir?: string;
  /** Attachment bytes directory. Defaults to `resolveAttachmentsDir()`. */
  attachmentsDir?: string;
  actor?: string;
  actorId?: string | null;
  hmacKey?: string | Uint8Array;
  /**
   * Already verified by the upload route. Pass it through so a 25 MiB restore
   * is parsed once, not twice, at peak memory.
   */
  document?: Awaited<ReturnType<typeof verifyUploadBackupAsync>>;
  /**
   * Drill/test hook invoked after the maintenance gate is active and writers
   * are drained. Production does not set it; the restore-under-load test uses
   * it to prove mutating requests are refused while the swap is in progress.
   */
  onMaintenance?: () => void | Promise<void>;
}

export interface LiveRestoreResult {
  preRestore: { path: string; sha256: string; bytes: number };
  counts: Record<string, number>;
  /** Signed metadata proves the export cap cut older activity rows. */
  activityTruncated: boolean;
  /** Operator-facing warnings (empty unless `activityTruncated`). */
  warnings: string[];
  sessionsRevoked: number;
  passwordResetRequired: boolean;
  pushResubscribeRequired: boolean;
  maintenance: { active: false; restarted: string[] };
  /** `restored-…` member usernames that need a CLI password reset. */
  stubbedUsers: string[];
  /**
   * Compatibility alias: attachment files quarantined after the swap
   * (formerly deleted). Kept so existing clients/logs keep working.
   */
  attachmentsRemoved: number;
  /** Attachment files moved to quarantine instead of being deleted. */
  attachmentsQuarantined: number;
  /**
   * Quarantine directory (`<attachments>/.quarantine/<timestamp>/`) holding
   * the swept files, or null when no directory was created (no attachments
   * directory, or creation failed — see `attachmentsQuarantineErrors`).
   */
  attachmentsQuarantinePath: string | null;
  /**
   * Quarantine failures (directory creation or per-file moves). A failure
   * always leaves the file in place; it never fails the restore.
   */
  attachmentsQuarantineErrors: number;
  /** Grouped view of the three fields above for API consumers. */
  attachmentsQuarantine: {
    count: number;
    path: string | null;
    errors: number;
  };
}

function fsyncFile(filePath: string): void {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Durability best-effort; the rename is still atomic.
  }
}

function fsyncDirectory(dirPath: string): void {
  try {
    const fd = fs.openSync(dirPath, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Some platforms/filesystems cannot fsync a directory; ignore.
  }
}

/**
 * Delete stale `.restore-*.db` temp copies left in the data directory by
 * a crashed/killed restore (the live flow renames its temp over the live
 * file and unlinks it on failure paths, but a process kill between the
 * copy and the rename strands the copy forever). Only regular files
 * older than `maxAgeMs` (default 1h, conservative against a restore
 * still in flight in another process) are removed, the live database
 * path itself is never touched even if it matches the pattern, and
 * `-wal`/`-shm`/`-journal` sidecars of a removed copy go with it.
 * Advisory cleanup: a missing directory or a per-file failure is
 * skipped silently. Returns the removed `.db` paths (resolved).
 *
 * Called at the start of every live restore (before the new temp file
 * is created); boot wiring can call it the same way with the live
 * database path.
 */
export function sweepStaleRestoreTempFiles(
  options: {
    dir?: string;
    liveDbPath?: string;
    nowMs?: number;
    maxAgeMs?: number;
  } = {},
): string[] {
  const maxAgeMs = options.maxAgeMs ?? 60 * 60 * 1000;
  const nowMs = options.nowMs ?? Date.now();
  const livePath = options.liveDbPath
    ? path.resolve(options.liveDbPath)
    : null;
  const dir = path.resolve(
    options.dir ??
      (livePath ? path.dirname(livePath) : path.join(process.cwd(), "data")),
  );
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.name.startsWith(".restore-") || !entry.name.endsWith(".db")) {
      continue;
    }
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const fullPath = path.resolve(path.join(dir, entry.name));
    if (livePath && fullPath === livePath) continue;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    if (nowMs - stat.mtimeMs <= maxAgeMs) continue;
    try {
      fs.unlinkSync(fullPath);
    } catch {
      continue;
    }
    removed.push(fullPath);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try {
        fs.unlinkSync(`${fullPath}${suffix}`);
      } catch {
        // Sidecar cleanup is best-effort.
      }
    }
  }
  removed.sort();
  return removed;
}

function unlinkIfPresent(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      // A stale sidecar that cannot be removed is fatal for the swap; let the
      // caller surface it rather than leaving WAL bytes next to a new DB.
      throw err;
    }
  }
}

/**
 * Full §3 drill with a process-wide maintenance window:
 * verify → gate/drain → pre-restore backup → checkpoint/close → temp-DB apply
 * (migrate + integrity/foreign-key checks) → fsync → atomic rename → reopen →
 * rebind scheduler/MCP → invalidate sessions/tokens/SSE cursors.
 *
 * The live file is never copied over in place: the already-verified temp DB is
 * renamed over it in one same-directory operation. `-wal`/`-shm` are removed
 * on both sides of the swap so SQLite cannot replay old WAL pages into the new
 * database. If anything fails before the rename the original file is intact;
 * the `finally` block reopens it and restarts long-lived consumers.
 */
export async function restoreDatabaseFromBackup(
  liveDbPath: string,
  input: string | Uint8Array,
  options: LiveRestoreOptions = {},
): Promise<LiveRestoreResult> {
  if (!liveDbPath || liveDbPath === ":memory:") {
    throw new RestoreError(
      500,
      "restore_unsupported",
      "Live file-swap restore needs a file-backed DATABASE_PATH.",
    );
  }
  const document =
    options.document ??
    (await verifyUploadBackupAsync(input, {
      hmacKey: options.hmacKey,
    }));
  const backupDir = path.resolve(options.backupDir ?? resolveBackupDir());
  const attachmentsDir = path.resolve(
    options.attachmentsDir ?? resolveAttachmentsDir(),
  );
  const livePath = path.resolve(liveDbPath);
  const liveDir = path.dirname(livePath);
  // Sweep temp copies stranded by a crashed earlier restore BEFORE
  // creating this restore's temp file. Advisory only: never fail a
  // restore over cleanup, and the 1h floor keeps any in-flight temp
  // from another process safe.
  try {
    sweepStaleRestoreTempFiles({ dir: liveDir, liveDbPath: livePath });
  } catch {
    // Cleanup is best-effort; the restore below is authoritative.
  }
  const tempPath = path.join(
    liveDir,
    `.restore-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}.db`,
  );

  if (!beginMaintenance("restore")) {
    throw new RestoreError(
      503,
      "restore_in_progress",
      "Another restore/maintenance operation is already active.",
    );
  }

  let swapped = false;
  let liveClosed = false;
  let reopened = false;
  let pre: Awaited<ReturnType<typeof exportBackup>> | null = null;
  let sessionsRevoked = 0;
  let stubbedUsers: string[] = [];
  let appliedCounts: Record<string, number> | null = null;
  let appliedActivityTruncated = false;
  let appliedWarnings: string[] = [];
  let attachmentsQuarantined = 0;
  let attachmentsQuarantinePath: string | null = null;
  let attachmentsQuarantineErrors = 0;
  let quarantineDir: string | null = null;
  let quarantineUnavailable = false;
  let thrown: unknown = null;
  const restarted: string[] = [];

  try {
    // 1. Drain writers that entered before the gate. New mutating requests are
    //    already answered with 503 by index.ts.
    const writesDrained = await waitForActiveWrites();
    if (!writesDrained) {
      throw new RestoreError(
        503,
        "restore_busy",
        "Timed out waiting for in-flight writes; retry the restore.",
      );
    }
    const ticksIdle = await waitForSchedulerIdle();
    if (!ticksIdle) {
      throw new RestoreError(
        503,
        "restore_busy",
        "Timed out waiting for the scheduler tick; retry the restore.",
      );
    }
    stopScheduler();
    await stopMcpServer();
    restarted.length = 0;

    // 2. Close long-lived streams and pause the SSE poller before the handle
    //    goes away. A poller tick or a hijacked stream must never touch a
    //    closed connection; clients reconnect after the swap.
    pauseSseAndCloseClients();

    await options.onMaintenance?.();

    // 3. Always snapshot first — the restore is reversible via this file.
    pre = await exportBackup(getDb() as unknown as BackupDb, {
      backupDir,
      status: "pre-restore",
      logger: options.logger,
    });

    // 4. Checkpoint and close the live handle, then copy to the temp DB. The
    //    copy is the base schema/data for applying the verified document; the
    //    live file is untouched until the rename below.
    const liveMode = fs.statSync(livePath).mode & 0o777;
    try {
      getDb().pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // A checkpoint failure is not fatal; closing still flushes the handle.
    }
    setDatabaseReopenBlocked(true);
    closeDb();
    liveClosed = true;
    fs.copyFileSync(livePath, tempPath);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      unlinkIfPresent(`${tempPath}${suffix}`);
    }

    // 5. Apply into the temp DB (openDatabase migrates first), with the
    //    integrity + foreign-key checks enforced inside the transaction.
    let applied: RestoreIntoDbResult | null = null;
    const temp = openDatabase({ path: tempPath });
    try {
      applied = restoreIntoDb(temp.sqlite as unknown as BackupDb, document, {
        actor: options.actor ?? "system",
        actorId: options.actorId ?? null,
        markResetRequired: true,
      });
      temp.sqlite.pragma("wal_checkpoint(TRUNCATE)");
    } finally {
      temp.close();
    }
    if (!applied) {
      throw new RestoreError(500, "restore_failed", "Temp-DB restore produced no result.");
    }
    sessionsRevoked = applied.sessionsRevoked;
    stubbedUsers = applied.stubbedUsers;
    appliedCounts = applied.counts;
    appliedActivityTruncated = applied.activityTruncated;
    appliedWarnings = applied.warnings;
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      unlinkIfPresent(`${tempPath}${suffix}`);
    }
    fs.chmodSync(tempPath, liveMode);
    fsyncFile(tempPath);

    // 5b. Prepare the attachment quarantine directory BEFORE the swap so a
    //     creation failure is known while the files are still in place: it
    //     downgrades to "keep every file" (counted in the result) instead of
    //     aborting a restore whose temp DB already applied cleanly. The
    //     moves themselves happen after the swap (step 6d, in `finally`),
    //     gated on `swapped`, so a failed restore never touches the files
    //     the still-live DB references. A missing attachments directory
    //     needs no quarantine at all.
    try {
      if (fs.existsSync(attachmentsDir)) {
        quarantineDir = path.join(
          attachmentsDir,
          ".quarantine",
          quarantineStamp(new Date()),
        );
        fs.mkdirSync(quarantineDir, { recursive: true, mode: 0o700 });
        attachmentsQuarantinePath = quarantineDir;
      }
    } catch {
      quarantineUnavailable = true;
      quarantineDir = null;
      attachmentsQuarantinePath = null;
      attachmentsQuarantineErrors += 1;
    }

    // 6. Drop old sidecars, then rename the fsynced temp over live in one
    //    atomic same-directory operation. A stale `-wal` must never survive.
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      unlinkIfPresent(`${livePath}${suffix}`);
    }
    fs.renameSync(tempPath, livePath);
    swapped = true;
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      unlinkIfPresent(`${livePath}${suffix}`);
    }
    fsyncDirectory(liveDir);
  } catch (error) {
    thrown = error;
  } finally {
    if (!swapped) {
      try {
        unlinkIfPresent(tempPath);
      } catch {
        // temp cleanup is best-effort
      }
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        try {
          unlinkIfPresent(`${tempPath}${suffix}`);
        } catch {
          // best-effort
        }
      }
    }

    // Reopen the live handle whether the swap succeeded or not. If it fails we
    // keep the gate ON: serving requests against a missing/closed DB would be
    // worse than a visible maintenance window.
    setDatabaseReopenBlocked(false);
    try {
      getDb();
      reopened = true;
    } catch (reopenError) {
      setDatabaseReopenBlocked(true);
      if (!thrown) {
        thrown = new RestoreError(
          500,
          "restore_reopen_failed",
          `Restore ${swapped ? "swapped the DB file" : "closed the DB"} but the live database could not be reopened. ${liveClosed ? "The pre-restore backup is intact." : ""}`,
        );
      }
      void reopenError;
    }

    if (reopened) {
      const health = databaseIntegrity(getDb());
      const integrityOk =
        health.integrity.length === 1 && health.integrity[0] === "ok";
      if (!integrityOk || health.foreignKeyViolations.length > 0) {
        // Keep the maintenance gate ON and do not rebind consumers onto a
        // corrupt restored database; a restart/re-restore is required.
        thrown = new RestoreError(
          500,
          "restore_integrity_failed",
          "Restored database failed post-swap integrity checks. The maintenance gate remains active.",
        );
      } else {
        // The swap replaced task rows, cascading attachment metadata while the
        // bytes stayed on disk. Quarantine unreferenced files (and stale
        // `.upload-*` temp files) now that the restored DB passed integrity
        // checks, before the maintenance gate opens to new uploads. Files are
        // MOVED to `<attachments>/.quarantine/<timestamp>/`, never deleted:
        // the pre-restore snapshot is JSON-only, so a quarantined file is the
        // only recoverable copy of its bytes. Gated on `swapped` — a failed
        // restore leaves both the live DB and its files untouched. Any
        // quarantine failure keeps the file in place and is reported in the
        // result; it never fails the (already committed) restore.
        try {
          if (swapped && quarantineDir) {
            const quarantined = quarantineOrphanAttachmentFiles(
              getDb() as unknown as AttachmentSweepDb,
              { dir: attachmentsDir, quarantineDir },
            );
            attachmentsQuarantined = quarantined.quarantined;
            attachmentsQuarantineErrors += quarantined.errors;
          } else if (swapped && quarantineUnavailable) {
            // Directory creation failed before the swap (already counted):
            // every file stays in place rather than being deleted.
          }
        } catch {
          attachmentsQuarantineErrors += 1;
          // Cleanup is advisory; the restored database is already committed.
        }
        try {
          ensureOwnerRole();
        } catch {
          // Startup/readiness will retry role repair on the next boot.
        }
        try {
          invalidateSseClients();
        } catch {
          // SSE invalidation is best-effort; clients also fail over/reconnect.
        }
        try {
          clearCalDavEtagCache();
        } catch {
          // The cache is an optimization; a stale entry is corrected by rev.
        }
         try {
          if (restartSchedulerAfterRestore()) restarted.push("scheduler");
        } catch {
          // Report-only.
        }
        try {
          if (await restartMcpServerAfterRestore()) restarted.push("mcp");
        } catch {
          // MCP is optional; the reminder core must still come back.
        }
        endMaintenance();
      }
    }
  }

  if (thrown) {
    // On a failed reopen/integrity check the gate stays active so /readyz
    // cannot be green against a closed or corrupt DB; only a process restart
    // or another restore can recover.
    throw thrown;
  }

  // Same counts restoreIntoDb derived from the document (R12 parity with
  // dry-run); fall back to the document derivation if no apply ran.
  const counts = appliedCounts ?? backupCountsForDocument(document.data);
  return {
    preRestore: {
      path: pre?.path ?? "",
      sha256: pre?.sha256 ?? "",
      bytes: pre?.bytesWritten ?? 0,
    },
    counts,
    activityTruncated: appliedActivityTruncated,
    warnings: appliedWarnings,
    sessionsRevoked,
    passwordResetRequired: true,
    pushResubscribeRequired: true,
    maintenance: { active: false, restarted },
    stubbedUsers,
    // Compat name: this count used to be files deleted by the sweep; the
    // files are now quarantined (moved, recoverable) instead.
    attachmentsRemoved: attachmentsQuarantined,
    attachmentsQuarantined,
    attachmentsQuarantinePath,
    attachmentsQuarantineErrors,
    attachmentsQuarantine: {
      count: attachmentsQuarantined,
      path: attachmentsQuarantinePath,
      errors: attachmentsQuarantineErrors,
    },
  };
}

/**
 * Live-DB snapshot of allowlisted data (used for dryRun diffs).
 *
 * Also annotates the snapshot with the attachment sweep preview so
 * `computeRestoreDiff` can surface `diff.attachments` in the dry-run
 * response without the route opening the DB a second time. The annotation
 * is never serialized into a backup document (`sanitizeBackupData` picks
 * allowlisted tables only). A preview failure (e.g. an older DB without an
 * `attachments` table) leaves the diff without the field rather than
 * failing the dry run.
 */
export function readLiveBackupData(): BackupData {
  const data = readBackupDataSnapshot(getDb() as unknown as BackupDb);
  try {
    const preview = previewAttachmentSweep(
      getDb() as unknown as AttachmentSweepDb,
    );
    (data as BackupData & { attachments?: AttachmentSweepPreview }).attachments =
      preview;
  } catch {
    // Preview is advisory; the table/settings diff above is authoritative.
  }
  return data;
}
