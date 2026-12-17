/**
 * SQLite client (§3).
 *
 * Every connection is configured before it is handed out:
 *   journal_mode = WAL
 *   busy_timeout = 5000
 *   foreign_keys = ON
 *   synchronous  = FULL
 *
 * `getDb()` keeps the app-server skeleton's raw better-sqlite3 API and now
 * runs Drizzle migrations on first open. `openDatabase()` returns both the
 * raw connection and the typed Drizzle client (used by tests and new code).
 */
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as schema from "./schema.js";

export type BetterDb = Database.Database;
export type MorrowDb = BetterSQLite3Database<typeof schema>;

export interface OpenDatabaseOptions {
  /** Defaults to DATABASE_PATH or /data/morrow.db. */
  path?: string;
  /** Defaults to true. */
  migrate?: boolean;
  /** Defaults to packages/db/migrations next to this module. */
  migrationsFolder?: string;
  /** Create a raw SQLite snapshot before applying pending migrations. */
  backupBeforeMigrate?: boolean;
  /** Number of pre-migration snapshots to keep. Defaults to 3. */
  keepMigrationBackups?: number;
}

export interface MorrowDatabase {
  sqlite: BetterDb;
  db: MorrowDb;
  close: () => void;
}

let singleton: MorrowDatabase | null = null;

export function resolveDatabasePath(): string {
  // Production image contract: /data (matches loadConfig().databasePath in
  // apps/server/src/config.ts and the Dockerfile/compose env). Bare-metal
  // dev/tests set DATABASE_PATH explicitly (.env.example, e2e, tests).
  // Blank/whitespace-only counts as unset; ends are trimmed only, so
  // ":memory:" and paths with internal spaces are preserved.
  const raw = process.env["DATABASE_PATH"];
  const trimmed = raw?.trim();
  return trimmed ? trimmed : "/data/morrow.db";
}

/**
 * Resolves to packages/db/migrations both when running from src (tsx/vitest)
 * and when running from dist (compiled server).
 */
export function resolveMigrationsFolder(): string {
  return fileURLToPath(new URL("../migrations", import.meta.url));
}

export interface MigrationStatus {
  /** Latest applied migration timestamp (`folderMillis`), or null. */
  applied: number | null;
  /** Latest bundled migration timestamp, or null. */
  bundled: number | null;
  /** Bundled migrations not yet applied, by watermark comparison. */
  pending: number;
  /** True when the database is ahead of this app build. */
  newer: boolean;
  appliedCount: number;
  bundledCount: number;
  /**
   * Migration-history integrity failure, or null when the recorded history
   * is consistent. Set only when `pending === 0` but the applied count or
   * timestamp sequence differs from the bundled journal — e.g. a middle
   * `__drizzle_migrations` row was deleted or swapped for a dummy timestamp
   * (the watermark still reads "up to date") or rows were added. The
   * watermark-based `pending` alone cannot see those cases, so closing the
   * database on this condition is what stands between silent schema drift
   * and a loud refusal to start.
   */
  integrityError: string | null;
}

interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

function readJournal(migrationsFolder: string): JournalEntry[] {
  const file = path.join(migrationsFolder, "meta", "_journal.json");
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
    entries?: JournalEntry[];
  };
  return (parsed.entries ?? [])
    .slice()
    .sort((left, right) => left.when - right.when);
}

function tableColumns(sqlite: BetterDb, table: string): Set<string> {
  const exists = sqlite
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(table) as { present?: number } | undefined;
  if (!exists?.present) return new Set();
  const columns = sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{
    name?: string;
  }>;
  return new Set(
    columns
      .map((column) => column.name)
      .filter((name): name is string => typeof name === "string"),
  );
}

function appliedMigrationWatermark(sqlite: BetterDb): number | null {
  const exists = sqlite
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'",
    )
    .get() as { present?: number } | undefined;
  if (!exists?.present) return null;
  try {
    const rows = sqlite
      .prepare(
        "SELECT created_at FROM __drizzle_migrations ORDER BY created_at ASC",
      )
      .all() as Array<{ created_at: number }>;
    const last = rows[rows.length - 1];
    return last ? Number(last.created_at) : null;
  } catch {
    return null;
  }
}

function uniqueIdentity(base: string, used: ReadonlySet<string>): string {
  if (!used.has(base)) return base;
  let suffix = 2;
  for (;;) {
    const candidate = `${base}-${suffix}`;
    if (!used.has(candidate)) return candidate;
    suffix += 1;
  }
}

interface LegacyIdentityRow {
  id: string;
  user_id: string;
  list_id: string | null;
  ical_uid: string | null;
  caldav_href: string | null;
  created_at: string;
}

/**
 * Pre-flight repair for databases still waiting on migration 0010.
 *
 * The applied 0010 SQL appends `~<id>` to duplicate per-collection identities;
 * on a legacy database the old per-user unique index is still present when it
 * runs, so a crafted/existing `uid~id` value can make that UPDATE abort the
 * whole migration transaction. Rename colliding duplicates to a fresh value
 * before the migration runs; 0010 then sees no duplicates and is a no-op.
 */
function repairDuplicateCollectionIdentities(sqlite: BetterDb): void {
  const rows = sqlite
    .prepare(
      `SELECT id, user_id, list_id, ical_uid, caldav_href, created_at
         FROM tasks
        WHERE deleted_at IS NULL
          AND (ical_uid IS NOT NULL OR caldav_href IS NOT NULL)
        ORDER BY created_at ASC, id ASC`,
    )
    .all() as LegacyIdentityRow[];
  if (rows.length === 0) return;

  for (const field of ["ical_uid", "caldav_href"] as const) {
    const used = new Set<string>();
    for (const row of rows) {
      const value = row[field];
      if (typeof value === "string") used.add(value);
    }
    const groups = new Map<string, LegacyIdentityRow[]>();
    for (const row of rows) {
      const value = row[field];
      if (typeof value !== "string") continue;
      const scope = row.list_id ?? row.user_id;
      const key = `${scope.length}:${scope}${value}`;
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      for (const row of group.slice(1)) {
        const value = row[field] as string;
        const replacement = uniqueIdentity(`${value}~${row.id}`, used);
        used.add(replacement);
        sqlite
          .prepare(`UPDATE tasks SET "${field}" = ? WHERE id = ?`)
          .run(replacement, row.id);
      }
    }
  }
}

/**
 * Pre-flight repair for databases still waiting on migration 0020.
 *
 * 0020 reparents tasks from duplicate active Inboxes into the keeper Inbox
 * with `UPDATE OR IGNORE`, then unlinks the leftovers to `list_id = NULL`.
 * Tasks that collide with a keeper identity are ignored by the first update
 * and then unlinked, where they can collide with a virtual-Inbox task (or
 * another duplicate Inbox's task) and abort the migration. Rename live moving
 * tasks that would collide so 0020 can reparent every one of them cleanly.
 */
function repairDuplicateInboxTaskCollisions(sqlite: BetterDb): void {
  const inboxes = sqlite
    .prepare(
      `SELECT id, user_id, created_at
         FROM lists
        WHERE is_inbox = 1 AND deleted_at IS NULL
        ORDER BY created_at ASC, id ASC`,
    )
    .all() as Array<{ id: string; user_id: string; created_at: string }>;
  const keeperByUser = new Map<string, string>();
  const keeperForDuplicate = new Map<string, string>();
  for (const inbox of inboxes) {
    const keeper = keeperByUser.get(inbox.user_id);
    if (!keeper) {
      keeperByUser.set(inbox.user_id, inbox.id);
    } else {
      keeperForDuplicate.set(inbox.id, keeper);
    }
  }
  if (keeperForDuplicate.size === 0) return;
  const keeperIds = new Set(keeperByUser.values());

  const rows = sqlite
    .prepare(
      `SELECT id, user_id, list_id, ical_uid, caldav_href, created_at
         FROM tasks
        WHERE deleted_at IS NULL
        ORDER BY created_at ASC, id ASC`,
    )
    .all() as LegacyIdentityRow[];
  const globalUsed: Record<"ical_uid" | "caldav_href", Set<string>> = {
    ical_uid: new Set(),
    caldav_href: new Set(),
  };
  for (const row of rows) {
    for (const field of ["ical_uid", "caldav_href"] as const) {
      const value = row[field];
      if (typeof value === "string") globalUsed[field].add(value);
    }
  }
  const keeperUsed = new Map<
    string,
    Record<"ical_uid" | "caldav_href", Set<string>>
  >();
  for (const row of rows) {
    if (typeof row.list_id !== "string" || !keeperIds.has(row.list_id)) continue;
    let used = keeperUsed.get(row.list_id);
    if (!used) {
      used = { ical_uid: new Set(), caldav_href: new Set() };
      keeperUsed.set(row.list_id, used);
    }
    for (const field of ["ical_uid", "caldav_href"] as const) {
      const value = row[field];
      if (typeof value === "string") used[field].add(value);
    }
  }
  for (const row of rows) {
    if (typeof row.list_id !== "string") continue;
    const keeperId = keeperForDuplicate.get(row.list_id);
    if (!keeperId) continue;
    let used = keeperUsed.get(keeperId);
    if (!used) {
      used = { ical_uid: new Set(), caldav_href: new Set() };
      keeperUsed.set(keeperId, used);
    }
    for (const field of ["ical_uid", "caldav_href"] as const) {
      const value = row[field];
      if (typeof value !== "string") continue;
      if (!used[field].has(value)) {
        used[field].add(value);
        continue;
      }
      const replacement = uniqueIdentity(
        `${value}~${row.id}`,
        globalUsed[field],
      );
      globalUsed[field].add(replacement);
      used[field].add(replacement);
      row[field] = replacement;
      sqlite
        .prepare(`UPDATE tasks SET "${field}" = ? WHERE id = ?`)
        .run(replacement, row.id);
    }
  }
}

/**
 * Forward-only compatibility repair for legacy databases about to run the
 * applied 0010/0020 migrations. Applied migration files are never edited;
 * their data-repair steps are made collision-safe by resolving the specific
 * legacy collisions first when the DB has not applied the migration yet.
 */
function repairLegacyMigrationCollisions(
  sqlite: BetterDb,
  migrationsFolder: string,
): void {
  const entries = readJournal(migrationsFolder);
  const applied = appliedMigrationWatermark(sqlite);
  const pending = (prefix: string): boolean => {
    const entry = entries.find((candidate) => candidate.tag.startsWith(prefix));
    if (!entry) return false;
    return applied === null || Number(entry.when) > applied;
  };
  const taskColumns = tableColumns(sqlite, "tasks");
  const needs0010 =
    pending("0010_") &&
    ["id", "user_id", "list_id", "ical_uid", "caldav_href", "created_at", "deleted_at"].every(
      (column) => taskColumns.has(column),
    );
  const listColumns = tableColumns(sqlite, "lists");
  const needs0020 =
    pending("0020_") &&
    ["id", "user_id", "is_inbox", "deleted_at"].every((column) =>
      listColumns.has(column),
    ) &&
    ["id", "list_id", "ical_uid", "caldav_href", "created_at", "deleted_at"].every(
      (column) => taskColumns.has(column),
    );
  if (!needs0010 && !needs0020) return;
  sqlite.transaction(() => {
    if (needs0010) repairDuplicateCollectionIdentities(sqlite);
    if (needs0020) repairDuplicateInboxTaskCollisions(sqlite);
  })();
}

function readAppliedMigrations(
  sqlite: BetterDb,
): Array<{ created_at: number }> {
  try {
    return sqlite
      .prepare(
        "SELECT created_at FROM __drizzle_migrations ORDER BY created_at ASC",
      )
      .all() as Array<{ created_at: number }>;
  } catch (err) {
    // A fresh/unmigrated database legitimately has no journal table yet, but
    // the same failure on a populated database means the migration history
    // is unreadable. Never swallow this silently as "nothing applied", and
    // keep the empty-return contract either way. Distinguish the expected
    // first-boot case (warn, not error; normal boot reads the journal once
    // before migrating, so this still logs only about once) from a genuine
    // read failure on a database that should have a journal (error).
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("no such table")) {
      console.warn(
        `[morrow-db] no __drizzle_migrations table yet (fresh database); treating the database as unmigrated: ${message}`,
      );
    } else {
      console.error(
        `[morrow-db] failed to read applied migrations from __drizzle_migrations; treating the database as unmigrated: ${message}`,
      );
    }
    return [];
  }
}

/**
 * The consistency rule behind `MigrationStatus.integrityError`: once the
 * watermark says nothing is pending, the recorded migrations must match the
 * bundled journal in count AND in sequence (ordered `created_at` list vs
 * journal `when` list, entries sorted by `idx`). A count mismatch means a
 * history row was deleted or added; a sequence mismatch at the same count
 * means a row was swapped for a dummy timestamp. Hash comparison is
 * deliberately NOT done (brick risk on legacy databases whose stored hashes
 * legitimately differ).
 */
function migrationIntegrityError(
  appliedWhens: number[],
  bundledWhens: number[],
  pending: number,
): string | null {
  if (pending !== 0) return null;
  const appliedCount = appliedWhens.length;
  const bundledCount = bundledWhens.length;
  const heading =
    `migration history integrity check failed: ${appliedCount} applied migration(s) recorded ` +
    `in __drizzle_migrations but ${bundledCount} bundled (expected ${bundledCount} applied, ` +
    `bundled ${bundledCount}) with 0 pending by watermark.`;
  if (appliedCount !== bundledCount) {
    return (
      `${heading} A migration journal row may have ` +
      `been deleted or added. Restore __drizzle_migrations from a backup or restore the database ` +
      `before starting; refusing to start on an inconsistent migration history.`
    );
  }
  const sequenceMatches =
    appliedWhens.length === bundledWhens.length &&
    appliedWhens.every((when, i) => when === bundledWhens[i]);
  if (!sequenceMatches) {
    return (
      `${heading} Applied migration timestamps [${appliedWhens.join(", ")}] do not match ` +
      `the bundled journal sequence [${bundledWhens.join(", ")}] (expected ${bundledCount} applied, ` +
      `bundled ${bundledCount}; actual ${appliedCount} applied). A migration journal row may have ` +
      `been replaced. Restore __drizzle_migrations from a backup or restore the database ` +
      `before starting; refusing to start on an inconsistent migration history.`
    );
  }
  return null;
}

/**
 * Compare the database's applied migration watermark with the bundled
 * migrations. A database ahead of the app means the app was rolled back after
 * a newer version migrated it; starting silently would be unsafe.
 */
export function migrationStatus(
  sqlite: BetterDb,
  migrationsFolder = resolveMigrationsFolder(),
): MigrationStatus {
  const journal = readJournal(migrationsFolder);
  const appliedRows = readAppliedMigrations(sqlite);
  const applied =
    appliedRows.length > 0
      ? Number(appliedRows[appliedRows.length - 1]?.created_at)
      : null;
  const bundled =
    journal.length > 0 ? Number(journal[journal.length - 1]?.when) : null;
  const pending = journal.filter(
    (entry) => applied === null || entry.when > applied,
  ).length;
  return {
    applied,
    bundled,
    pending,
    newer:
      applied !== null &&
      bundled !== null &&
      Number.isFinite(applied) &&
      Number.isFinite(bundled) &&
      applied > bundled,
    appliedCount: appliedRows.length,
    bundledCount: journal.length,
    integrityError: migrationIntegrityError(
      appliedRows.map((row) => Number(row.created_at)),
      [...journal]
        .sort((left, right) => left.idx - right.idx)
        .map((entry) => Number(entry.when)),
      pending,
    ),
  };
}

/**
 * Fail closed when the recorded migration history is inconsistent with the
 * bundled journal (see `MigrationStatus.integrityError`). Call after
 * migrate/status resolution, when `pending` must be 0.
 */
export function assertMigrationIntegrity(
  sqlite: BetterDb,
  migrationsFolder = resolveMigrationsFolder(),
): MigrationStatus {
  const status = migrationStatus(sqlite, migrationsFolder);
  if (status.integrityError) {
    throw new Error(status.integrityError);
  }
  return status;
}

/** Fail closed when the database schema is newer than this app build. */
export function assertDatabaseNotNewer(
  sqlite: BetterDb,
  migrationsFolder = resolveMigrationsFolder(),
): MigrationStatus {
  const status = migrationStatus(sqlite, migrationsFolder);
  if (status.newer) {
    throw new Error(
      `Database schema is newer than this app build (applied migration ${status.applied}, bundled ${status.bundled}). Upgrade the app or restore a pre-upgrade backup.`,
    );
  }
  return status;
}

function hasUserTables(sqlite: BetterDb): boolean {
  const row = sqlite
    .prepare(
      `SELECT 1 AS present FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1`,
    )
    .get() as { present?: number } | undefined;
  return row?.present === 1;
}

function quoteSqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function pruneMigrationBackups(databasePath: string, keep: number): void {
  const dir = path.dirname(databasePath);
  const prefix = `${path.basename(databasePath)}.pre-migration-`;
  let entries: Array<{ name: string; full: string; mtime: number }>;
  try {
    entries = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(prefix))
      .map((name) => {
        const full = path.join(dir, name);
        let mtime = 0;
        try {
          mtime = fs.statSync(full).mtimeMs;
        } catch {
          // Keep the entry; it may disappear between readdir and stat.
        }
        return { name, full, mtime };
      })
      .sort(
        (left, right) =>
          left.mtime - right.mtime || left.name.localeCompare(right.name),
      );
  } catch {
    return;
  }
  const remove = entries.slice(0, Math.max(0, entries.length - keep));
  for (const entry of remove) {
    try {
      fs.unlinkSync(entry.full);
    } catch {
      // Best-effort cleanup; the new snapshot is already durable.
    }
  }
}

export interface MigrationBackupOptions {
  /** Number of pre-migration snapshots to keep. Defaults to 3. */
  keep?: number | undefined;
}

/**
 * Snapshot the live DB before pending migrations. `VACUUM INTO` writes a
 * consistent standalone SQLite file even in WAL mode. This is the recovery
 * point for a failed upgrade or a later rollback; migrations themselves run in
 * Drizzle's transaction, so a failed migration also rolls back cleanly.
 */
export function backupBeforeMigration(
  sqlite: BetterDb,
  databasePath: string,
  options: MigrationBackupOptions = {},
): string | null {
  if (databasePath === ":memory:" || !hasUserTables(sqlite)) return null;
  const keep = Math.max(1, options.keep ?? 3);
  const stamp = new Date()
    .toISOString()
    .replaceAll(":", "-")
    .replaceAll(".", "-");
  const target = `${databasePath}.pre-migration-${stamp}-${randomUUID().slice(0, 8)}.bak`;
  sqlite.exec(`VACUUM INTO ${quoteSqlString(target)}`);
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // The snapshot exists; mode tightening is best-effort.
  }
  pruneMigrationBackups(databasePath, keep);
  return target;
}

function verifyForeignKeys(sqlite: BetterDb): void {
  const violations = sqlite.pragma("foreign_key_check") as unknown[];
  if (violations.length > 0) {
    throw new Error(
      `Database foreign-key check failed after migration (${violations.length} violation(s)); refusing to start on a corrupt foreign-key graph. ` +
        `Restore from a backup, or repair the database with sqlite3 (run foreign_key_check to list the violations, then fix or remove the offending rows), then restart.`,
    );
  }
}

function applyPragmas(sqlite: BetterDb, databasePath?: string): void {
  const journalMode = sqlite.pragma("journal_mode = WAL") as Array<{
    journal_mode?: string;
  }>;
  const actualMode = journalMode[0]?.journal_mode;
  sqlite.pragma("busy_timeout = 5000");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("synchronous = FULL");

  const foreignKeys = sqlite.pragma("foreign_keys", { simple: true });
  if (foreignKeys !== 1) {
    throw new Error("SQLite foreign_keys pragma could not be enabled");
  }

  // Verify WAL actually took effect on file databases. Some filesystems
  // (network mounts, exotic containers) silently stay in rollback/memory
  // journal mode; that must be loud, naming the path, rather than a silent
  // durability/concurrency downgrade. In-memory databases always report
  // "memory" and test databases must not fail boot for this — warn only,
  // never throw, and never warn for `:memory:`.
  const resolvedPath = databasePath ?? sqlite.name;
  const isMemoryDatabase =
    !resolvedPath || resolvedPath === ":memory:" || actualMode === "memory";
  if (!isMemoryDatabase && actualMode !== "wal") {
    console.error(
      `[morrow-db] WARNING: requested journal_mode=WAL for database ${resolvedPath} but SQLite reported '${actualMode ?? "unknown"}'; ` +
        `continuing without WAL. The underlying filesystem may not support WAL (for example a network mount); ` +
        `durability and concurrency guarantees are reduced until the database lives on a WAL-capable filesystem.`,
    );
  }
}

/** Run migrations on an existing connection (idempotent). */
export function migrateDatabase(
  sqlite: BetterDb,
  migrationsFolder = resolveMigrationsFolder(),
): void {
  applyPragmas(sqlite);
  assertDatabaseNotNewer(sqlite, migrationsFolder);
  repairLegacyMigrationCollisions(sqlite, migrationsFolder);
  migrate(drizzle(sqlite, { schema }), { migrationsFolder });
  assertMigrationIntegrity(sqlite, migrationsFolder);
  verifyForeignKeys(sqlite);
}

/**
 * Open a connection, configure pragmas, and migrate. Caller owns `close()`.
 */
/** SQLite creates sidecars with the process umask; tighten them best-effort. */
function hardenDatabaseFiles(databasePath: string): void {
  if (databasePath === ":memory:") return;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.chmodSync(`${databasePath}${suffix}`, 0o600);
    } catch {
      // Sidecar may not exist yet; the DB file is the important one.
    }
  }
}

export function openDatabase(
  options: OpenDatabaseOptions = {},
): MorrowDatabase {
  const databasePath = options.path ?? resolveDatabasePath();
  if (databasePath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(databasePath)), {
      recursive: true,
      mode: 0o700,
    });
  }

  const sqlite = new Database(databasePath);
  hardenDatabaseFiles(databasePath);
  try {
    applyPragmas(sqlite, databasePath);
    hardenDatabaseFiles(databasePath);
    const db = drizzle(sqlite, { schema });
    if (options.migrate !== false) {
      const migrationsFolder =
        options.migrationsFolder ?? resolveMigrationsFolder();
      const status = assertDatabaseNotNewer(sqlite, migrationsFolder);
      if (options.backupBeforeMigrate && status.pending > 0) {
        backupBeforeMigration(sqlite, databasePath, {
          keep: options.keepMigrationBackups,
        });
      }
      repairLegacyMigrationCollisions(sqlite, migrationsFolder);
      migrate(db, { migrationsFolder });
      // With the watermark at the bundled head, the recorded history must
      // contain exactly the bundled migrations. A deleted middle row (or
      // an added one) leaves pending=0 forever and is otherwise invisible.
      assertMigrationIntegrity(sqlite, migrationsFolder);
      verifyForeignKeys(sqlite);
      hardenDatabaseFiles(databasePath);
    }
    return {
      sqlite,
      db,
      close: () => {
        if (sqlite.open) sqlite.close();
      },
    };
  } catch (err) {
    try {
      sqlite.close();
    } catch {
      // Keep the original error.
    }
    throw err;
  }
}

/**
 * Backwards-compatible singleton used by the app-server skeleton.
 * First call configures pragmas and runs migrations.
 */
export function getDb(): BetterDb {
  if (singleton) return singleton.sqlite;
  if (reopenBlocked) {
    throw new Error("database is being restored; retry after maintenance");
  }
  singleton = openDatabase({ backupBeforeMigrate: true });
  return singleton.sqlite;
}

let reopenBlocked = false;

/**
 * Live restore hook: while the database file is being swapped, a read must
 * not transparently reopen the singleton and race the atomic rename.
 */
export function setDatabaseReopenBlocked(blocked: boolean): void {
  reopenBlocked = blocked;
}

/** Typed Drizzle client for the singleton connection. */
export function getMorrowDb(): MorrowDb {
  if (!singleton) {
    if (reopenBlocked) {
      throw new Error("database is being restored; retry after maintenance");
    }
    singleton = openDatabase({ backupBeforeMigrate: true });
  }
  return singleton.db;
}

export function closeDb(): void {
  if (!singleton) return;
  try {
    singleton.close();
  } catch {
    // ignore close errors during shutdown
  } finally {
    singleton = null;
  }
}

/**
 * Compatibility shim from the first app-server skeleton. New code should let
 * `getDb()`/`openDatabase()` migrate automatically.
 */
export function initSchema(database?: BetterDb): void {
  if (database) {
    migrateDatabase(database);
    return;
  }
  getDb();
}

/** Liveness probe for /readyz: SELECT 1. Throws on failure. */
export function pingDb(database?: BetterDb): void {
  const d = database ?? getDb();
  const row = d.prepare("SELECT 1 AS ok").get() as { ok: number } | undefined;
  if (!row || row.ok !== 1) throw new Error("db ping failed");
}

export interface IntegrityReport {
  integrity: string[];
  foreignKeyViolations: unknown[];
}

/** Used before/after backup restore (§3). */
export function databaseIntegrity(sqlite: BetterDb): IntegrityReport {
  const integrity = (sqlite.pragma("integrity_check") as Array<{
    integrity_check: string;
  }>).map((row) => row.integrity_check);
  const foreignKeyViolations = sqlite.pragma("foreign_key_check") as unknown[];
  return { integrity, foreignKeyViolations };
}

/** Test helper: list user tables, excluding SQLite internals. */
export function listTables(sqlite: BetterDb): string[] {
  const rows = sqlite
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
       ORDER BY name`,
    )
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

export { schema };
