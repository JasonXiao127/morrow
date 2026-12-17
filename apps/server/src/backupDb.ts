/**
 * Backup DB surface: allowlisted table reads, deterministic row order, and
 * snapshot/activity-metadata helpers. Tests pass isolated handles; routes use
 * the getDb() singleton.
 */
import { getDb } from "@morrow/db";
import {
  BACKUP_ACTIVITY_LIMIT,
  BACKUP_TABLE_ALLOWLIST,
  type BackupData,
  type BackupPayload,
  type BackupRow,
  type BackupTableKey,
} from "./backupFormat.js";
import { sanitizeBackupData } from "./backupValidation.js";

/**
 * Structural better-sqlite3 surface. Tests pass isolated `openDatabase()`
 * handles; routes pass the `getDb()` singleton.
 */
export interface BackupDbStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  };
}

export interface BackupDb {
  prepare(sql: string): BackupDbStatement;
  pragma(query: string, options?: unknown): unknown;
  transaction<T>(fn: () => T): () => T;
}

/** Physical table behind each backup data key. */
export const BACKUP_PHYSICAL_TABLE: Record<BackupTableKey, string> = {
  lists: "lists",
  listMembers: "list_members",
  tags: "tags",
  dailyNotes: "daily_notes",
  tasks: "tasks",
  taskTags: "task_tags",
  subtasks: "subtasks",
  taskCompletions: "task_completions",
  taskRecurrenceExceptions: "task_recurrence_exceptions",
  conversations: "agent_conversations",
  activity: "activity",
};

const BACKUP_ROW_ORDER: Record<BackupTableKey, string> = {
  lists: "id",
  listMembers: "list_id, user_id",
  tags: "id",
  dailyNotes: "user_id, date",
  tasks: "id",
  taskTags: "task_id, tag_id",
  subtasks: "task_id, sort_key, id",
  taskCompletions: "task_id, occurrence_key",
  taskRecurrenceExceptions: "task_id, recurrence_id",
  conversations: "id",
  activity: "seq",
};

export function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`unsafe identifier: ${name}`);
  }
  return `"${name}"`;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** SELECT only the allowlisted columns, in a deterministic row order. */
export function readBackupDataFromDb(db: BackupDb): BackupData {
  const pick = (table: BackupTableKey): BackupRow[] => {
    const columns = BACKUP_TABLE_ALLOWLIST[table];
    const selected = columns.map(quoteIdent).join(", ");
    const physical = quoteIdent(BACKUP_PHYSICAL_TABLE[table]);
    const rows = (
      table === "activity"
        ? db
            .prepare(
              `SELECT ${selected} FROM ${physical}
                WHERE seq IN (
                  SELECT seq FROM activity ORDER BY seq DESC LIMIT ?
                )
                   OR (
                     action = 'list.delete'
                     AND entity_type = 'list'
                     AND entity_id IN (
                       SELECT id FROM lists WHERE deleted_at IS NOT NULL
                     )
                   )
                ORDER BY seq ASC`,
            )
            .all(BACKUP_ACTIVITY_LIMIT)
        : db
            .prepare(
              `SELECT ${selected} FROM ${physical} ORDER BY ${BACKUP_ROW_ORDER[table]}`,
            )
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const out: BackupRow = {};
      for (const column of columns) {
        const value = row[column];
        out[column] =
          value === undefined
            ? null
            : (value as string | number | boolean | null);
      }
      return out;
    });
  };

  const settingsRows = db
    .prepare("SELECT key, value FROM settings WHERE deleted_at IS NULL")
    .all() as Array<{ key: string; value: string }>;
  const rawSettings: Record<string, unknown> = {};
  // Sorted keys keep the canonical export bytes deterministic.
  for (const row of settingsRows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))) {
    try {
      rawSettings[row.key] = JSON.parse(row.value);
    } catch {
      rawSettings[row.key] = row.value;
    }
  }

  return sanitizeBackupData({
    lists: pick("lists"),
    listMembers: pick("listMembers"),
    tags: pick("tags"),
    dailyNotes: pick("dailyNotes"),
    tasks: pick("tasks"),
    taskTags: pick("taskTags"),
    subtasks: pick("subtasks"),
    taskCompletions: pick("taskCompletions"),
    taskRecurrenceExceptions: pick("taskRecurrenceExceptions"),
    settings: rawSettings,
    activity: pick("activity"),
  });
}

/**
 * Export snapshot primitive: every allowlisted table + settings is read inside
 * one SQLite read transaction. In WAL mode that pins a single snapshot, so a
 * concurrent writer cannot produce a torn export (tasks from one revision,
 * activity from another). `exportBackup` uses this for manual and nightly runs.
 */
export function readBackupDataSnapshot(db: BackupDb): BackupData {
  const run = db.transaction(() => readBackupDataFromDb(db));
  return run();
}

/**
 * Source activity total + oldest retained `seq` for the export cap, read
 * from the same tables `readBackupDataFromDb` caps. Call inside the export
 * snapshot transaction so the metadata describes the same rows the
 * document contains.
 */
export function readBackupActivityMetadata(
  db: BackupDb,
): Pick<Required<BackupPayload>, "activityTotalAtExport" | "activityOldestSeq"> {
  const totalRow = db.prepare("SELECT COUNT(*) AS n FROM activity").get() as
    | { n?: unknown }
    | undefined;
  const total =
    typeof totalRow?.n === "number" && Number.isSafeInteger(totalRow.n)
      ? totalRow.n
      : Number(totalRow?.n ?? 0);
  const oldestRow = db
    .prepare(
      `SELECT MIN(seq) AS s FROM (
         SELECT seq FROM activity
          WHERE seq IN (
            SELECT seq FROM activity ORDER BY seq DESC LIMIT ?
          )
             OR (
               action = 'list.delete'
               AND entity_type = 'list'
               AND entity_id IN (
                 SELECT id FROM lists WHERE deleted_at IS NOT NULL
               )
             )
       )`,
    )
    .get(BACKUP_ACTIVITY_LIMIT) as { s?: unknown } | undefined;
  const oldest =
    typeof oldestRow?.s === "number" && Number.isSafeInteger(oldestRow.s)
      ? oldestRow.s
      : null;
  return {
    activityTotalAtExport: total,
    activityOldestSeq: total === 0 ? null : oldest,
  };
}

/**
 * Source workspace owner account id, read inside the same export snapshot so
 * the signed marker cannot disagree with the exported rows.
 */
export function readBackupPrimaryOwnerId(db: BackupDb): string | null {
  try {
    const row = db
      .prepare(
        "SELECT id FROM users WHERE role = 'owner' AND deleted_at IS NULL ORDER BY created_at ASC, id ASC LIMIT 1",
      )
      .get() as { id?: unknown } | undefined;
    return typeof row?.id === "string" && row.id.length > 0 ? row.id : null;
  } catch {
    return null;
  }
}

/**
 * Export snapshot + truncation metadata in ONE read transaction (WAL pins a
 * single snapshot), so a concurrent writer cannot make the counted total
 * disagree with the exported rows.
 */
export function readBackupSnapshotWithActivityMetadata(db: BackupDb): {
  data: BackupData;
  activityTotalAtExport: number;
  activityOldestSeq: number | null;
  primaryOwnerId: string | null;
} {
  const run = db.transaction(() => ({
    data: readBackupDataFromDb(db),
    ...readBackupActivityMetadata(db),
    primaryOwnerId: readBackupPrimaryOwnerId(db),
  }));
  return run();
}

export function getSingletonDb(): BackupDb {
  return getDb() as unknown as BackupDb;
}
