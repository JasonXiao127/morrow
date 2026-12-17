/**
 * backup_runs ledger reads plus file retention selection and pruning (14
 * daily / 8 weekly / 6 monthly, with a protected pre-restore window).
 */
import fs from "node:fs";
import path from "node:path";
import { BackupVerificationError } from "./backupFormat.js";
import { getSingletonDb, type BackupDb } from "./backupDb.js";
import { resolveBackupDir, SAFE_BACKUP_NAME } from "./backupPaths.js";

// ---------------------------------------------------------------------------
// backup_runs ledger + retention (14 daily / 8 weekly / 6 monthly)
// ---------------------------------------------------------------------------

export interface BackupRunEntry {
  id: string;
  /** Absolute file path (never served raw; download resolves + contains). */
  path: string;
  name: string;
  sha256: string;
  bytes: number;
  schemaVersion: number;
  createdAt: string;
  status: string;
  fileExists: boolean;
}

export function listBackupRuns(
  db?: BackupDb,
  options: { limit?: number; includePruned?: boolean } = {},
): BackupRunEntry[] {
  const sqlite = db ?? getSingletonDb();
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
  const rows = sqlite
    .prepare("SELECT * FROM backup_runs ORDER BY created_at DESC LIMIT ?")
    .all(limit) as Array<{
    id: string;
    path: string;
    sha256: string;
    bytes: number;
    schema_version: number;
    created_at: string;
    status: string;
  }>;
  const out: BackupRunEntry[] = [];
  for (const row of rows) {
    if (row.status === "pruned" && !options.includePruned) continue;
    out.push({
      id: row.id,
      path: row.path,
      name: path.basename(row.path),
      sha256: row.sha256,
      bytes: row.bytes,
      schemaVersion: row.schema_version,
      createdAt: row.created_at,
      status: row.status,
      fileExists: (() => {
        try {
          return fs.existsSync(row.path);
        } catch {
          return false;
        }
      })(),
    });
  }
  return out;
}

export function getBackupRun(
  db: BackupDb | undefined,
  id: string,
): BackupRunEntry | null {
  if (!id || typeof id !== "string" || id.length > 64 || !/^[A-Za-z0-9_-]+$/.test(id)) {
    return null;
  }
  const sqlite = db ?? getSingletonDb();
  const row = sqlite.prepare("SELECT * FROM backup_runs WHERE id = ?").get(id) as {
    id: string;
    path: string;
    sha256: string;
    bytes: number;
    schema_version: number;
    created_at: string;
    status: string;
  } | undefined;
  if (!row || row.status === "pruned") return null;
  let fileExists = false;
  try {
    fileExists = fs.existsSync(row.path);
  } catch {
    fileExists = false;
  }
  return {
    id: row.id,
    path: row.path,
    name: path.basename(row.path),
    sha256: row.sha256,
    bytes: row.bytes,
    schemaVersion: row.schema_version,
    createdAt: row.created_at,
    status: row.status,
    fileExists,
  };
}

/** Read a run's file after containing it inside the backup dir. */
export function readBackupRunFile(
  db: BackupDb | undefined,
  id: string,
  backupDir?: string,
): { entry: BackupRunEntry; bytes: Buffer } {
  const entry = getBackupRun(db, id);
  if (!entry) {
    throw new BackupVerificationError([`unknown backup run: ${id}`]);
  }
  // Compare real paths: a symlinked BACKUP_DIR or backup file would otherwise
  // pass the lexical containment check while pointing outside it.
  let dir: string;
  let resolved: string;
  try {
    dir = fs.realpathSync(path.resolve(backupDir ?? resolveBackupDir()));
    resolved = fs.realpathSync(path.resolve(entry.path));
  } catch {
    throw new BackupVerificationError(["backup file is missing from disk"]);
  }
  if (resolved !== dir && !resolved.startsWith(dir + path.sep)) {
    throw new BackupVerificationError(["backup run path escapes BACKUP_DIR"]);
  }
  if (!SAFE_BACKUP_NAME.test(path.basename(resolved))) {
    throw new BackupVerificationError(["backup run has an unsafe filename"]);
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(resolved);
  } catch {
    throw new BackupVerificationError(["backup file is missing from disk"]);
  }
  return { entry, bytes };
}

export interface RetentionEntry {
  id: string;
  createdAt: string;
  /**
   * File mtime (ms epoch) used only as the effective timestamp when
   * `createdAt` is unparseable. `pruneBackups` supplies it from disk;
   * pure selector callers may omit it.
   */
  mtimeMs?: number;
}

export const RETENTION_DAILY_DAYS = 14;
export const RETENTION_WEEKLY_WEEKS = 8;
export const RETENTION_MONTHLY_MONTHS = 6;

const DAY_MS = 86_400_000;

function isoWeekKey(when: Date): string {
  const t = new Date(Date.UTC(when.getUTCFullYear(), when.getUTCMonth(), when.getUTCDate()));
  const day = (t.getUTCDay() + 6) % 7;
  t.setUTCDate(t.getUTCDate() - day + 3);
  const first = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
  const firstDay = (first.getUTCDay() + 6) % 7;
  first.setUTCDate(first.getUTCDate() - firstDay + 3);
  const week = 1 + Math.round((t.getTime() - first.getTime()) / (7 * DAY_MS));
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/**
 * Pure retention selector (14 daily + 8 weekly + 6 monthly): newest backup
 * per day inside 14d, per ISO week inside the next 8w, per month inside the
 * next 6mo; everything older or redundant is pruned.
 *
 * Floor: the newest backup overall is never pruned, even when it is
 * unparseable-dated or past every window. Its effective timestamp is
 * `createdAt` where parseable, otherwise the file mtime (`mtimeMs`).
 * Without any parseable timestamp the first entry in newest-first order
 * is kept, so a simultaneous all-garbage prune cannot delete everything.
 */
export function selectBackupsToRetain(
  entries: RetentionEntry[],
  nowMs: number = Date.now(),
): { keep: string[]; prune: string[] } {
  const sorted = [...entries].sort((a, b) =>
    a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
  );
  const effectiveMs = (entry: RetentionEntry): number => {
    const parsedMs = Date.parse(entry.createdAt);
    if (Number.isFinite(parsedMs)) return parsedMs;
    return entry.mtimeMs !== undefined && Number.isFinite(entry.mtimeMs)
      ? entry.mtimeMs
      : Number.NaN;
  };
  let newestId: string | null = null;
  let newestMs = Number.NEGATIVE_INFINITY;
  for (const entry of sorted) {
    const ms = effectiveMs(entry);
    if (Number.isFinite(ms) && ms > newestMs) {
      newestMs = ms;
      newestId = entry.id;
    }
  }
  newestId ??= sorted[0]?.id ?? null;
  const dailyWindowMs = RETENTION_DAILY_DAYS * DAY_MS;
  const weeklyWindowMs = dailyWindowMs + RETENTION_WEEKLY_WEEKS * 7 * DAY_MS;
  const monthlyWindowMs = weeklyWindowMs + RETENTION_MONTHLY_MONTHS * 30 * DAY_MS;
  const seenDaily = new Set<string>();
  const seenWeekly = new Set<string>();
  const seenMonthly = new Set<string>();
  const keep: string[] = [];
  const prune: string[] = [];
  for (const entry of sorted) {
    const ms = Date.parse(entry.createdAt);
    if (entry.id === newestId) {
      keep.push(entry.id);
      // The floor entry still occupies its retention bucket so a
      // same-day/week/month older backup prunes normally instead of
      // being kept as that bucket's newest.
      if (Number.isFinite(ms)) {
        const age = nowMs - ms;
        if (age >= 0 && age <= dailyWindowMs) {
          seenDaily.add(`d:${entry.createdAt.slice(0, 10)}`);
        } else if (age > dailyWindowMs && age <= weeklyWindowMs) {
          seenWeekly.add(`w:${isoWeekKey(new Date(ms))}`);
        } else if (age > weeklyWindowMs && age <= monthlyWindowMs) {
          seenMonthly.add(`m:${entry.createdAt.slice(0, 7)}`);
        }
      }
      continue;
    }
    if (!Number.isFinite(ms)) {
      prune.push(entry.id);
      continue;
    }
    const age = nowMs - ms;
    if (age < 0) {
      keep.push(entry.id); // future-dated: keep, never prune blindly
      continue;
    }
    const when = new Date(ms);
    if (age <= dailyWindowMs) {
      const key = `d:${entry.createdAt.slice(0, 10)}`;
      if (seenDaily.has(key)) prune.push(entry.id);
      else {
        seenDaily.add(key);
        keep.push(entry.id);
      }
    } else if (age <= weeklyWindowMs) {
      const key = `w:${isoWeekKey(when)}`;
      if (seenWeekly.has(key)) prune.push(entry.id);
      else {
        seenWeekly.add(key);
        keep.push(entry.id);
      }
    } else if (age <= monthlyWindowMs) {
      const key = `m:${entry.createdAt.slice(0, 7)}`;
      if (seenMonthly.has(key)) prune.push(entry.id);
      else {
        seenMonthly.add(key);
        keep.push(entry.id);
      }
    } else {
      prune.push(entry.id);
    }
  }
  return { keep, prune };
}

export interface PruneResult {
  kept: string[];
  pruned: Array<{ id: string; path: string }>;
}

/** Delete pruned files + their `backup_runs` rows. Returns both lists. */
export function pruneBackups(
  db?: BackupDb,
  backupDir?: string,
  nowMs: number = Date.now(),
): PruneResult {
  const sqlite = db ?? getSingletonDb();
  const dir = path.resolve(backupDir ?? resolveBackupDir());
  // Resolve the directory once. A symlinked BACKUP_DIR is intentional, but a
  // symlinked parent *inside* it must not let a ledger row delete an outside
  // file. This mirrors readBackupRunFile's containment check.
  let dirReal: string;
  try {
    dirReal = fs.realpathSync(dir);
  } catch {
    dirReal = dir;
  }
  let rows: Array<{ id: string; path: string; created_at: string; status: string }> = [];
  try {
    rows = sqlite
      .prepare("SELECT id, path, created_at, status FROM backup_runs WHERE status != 'pruned'")
      .all() as Array<{ id: string; path: string; created_at: string; status: string }>;
  } catch {
    return { kept: [], pruned: [] };
  }
  // Safety net: a pre-restore snapshot is the undo button for a restore.
  // Never prune one inside its first 7 days, even on a crowded same-day.
  const protectedIds = new Set(
    rows
      .filter((r) => r.status === "pre-restore" && nowMs - Date.parse(r.created_at) < 7 * DAY_MS)
      .map((r) => r.id),
  );
  const { keep, prune } = selectBackupsToRetain(
    rows.map((r) => {
      // File mtime is the retention floor's fallback timestamp for rows
      // whose created_at does not parse.
      let mtimeMs: number | undefined;
      try {
        mtimeMs = fs.statSync(r.path).mtimeMs;
      } catch {
        try {
          mtimeMs = fs.lstatSync(r.path).mtimeMs;
        } catch {
          mtimeMs = undefined;
        }
      }
      return { id: r.id, createdAt: r.created_at, mtimeMs };
    }),
    nowMs,
  );
  const kept = [...keep, ...[...protectedIds].filter((id) => !keep.includes(id))];
  const pruneFinal = prune.filter((id) => !protectedIds.has(id));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const pruned: Array<{ id: string; path: string }> = [];
  // Files are only COLLECTED inside the transaction; they are unlinked
  // after a successful commit. A rollback (e.g. a failing DELETE) then
  // leaves every file — and its ledger row — untouched instead of
  // orphaning rows whose bytes are already gone.
  const filesToUnlink: string[] = [];
  const tx = sqlite.transaction(() => {
    for (const id of pruneFinal) {
      const row = byId.get(id);
      if (!row) continue;
      const resolved = path.resolve(row.path);
      let parentReal: string;
      try {
        parentReal = fs.realpathSync(path.dirname(resolved));
      } catch {
        // Cannot prove containment: keep both the file and its ledger row.
        kept.push(id);
        continue;
      }
      if (
        parentReal !== dirReal &&
        !parentReal.startsWith(dirReal + path.sep)
      ) {
        kept.push(id);
        continue;
      }
      try {
        // lstat, not stat: a symlinked file must not be followed out of the
        // directory even when its lexical parent is contained.
        const stat = fs.lstatSync(resolved);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          kept.push(id);
          continue;
        }
        filesToUnlink.push(resolved);
      } catch (error) {
        // A genuinely missing file inside a contained directory still drops
        // its ledger row. Any other error is a containment/IO failure.
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          kept.push(id);
          continue;
        }
      }
      sqlite.prepare("DELETE FROM backup_runs WHERE id = ?").run(id);
      pruned.push({ id, path: row.path });
    }
  });
  tx();
  for (const file of filesToUnlink) {
    try {
      fs.unlinkSync(file);
    } catch {
      // Best-effort after commit: the ledger row is already gone, so a
      // failed unlink leaves an untracked orphan file rather than a
      // dangling row pointing at a missing backup.
    }
  }
  return { kept, pruned };
}
