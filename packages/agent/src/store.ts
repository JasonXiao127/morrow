/**
 * Narrow SQLite store used by the shim.
 *
 * It intentionally does not replace the M1 task service: MCP tools need a
 * transactional boundary that works even when the app is deployed with only
 * the deterministic core. The column names follow §3 and every write is
 * recorded in `activity` with a before/after snapshot so it can be undone.
 */
import type { BetterDb } from "@morrow/db";
import {
  insertTaskRow,
  updateTaskRow,
  softDeleteTaskRow,
  restoreTaskRowFields,
  insertTaskCompletion,
  softDeleteTaskCompletion,
  deletePendingDeliveriesForTask,
  cancelPendingDeliveriesForTask,
  recordActivity,
} from "@morrow/domain";
import {
  assertValidRecurrence,
  defaultTaskOccurrenceKey,
  deriveReminder,
  hasReminderIntent,
  initialSortKey,
  isSortKey,
  isWallDate,
  newId,
  nextOccurrenceForMode,
  normalizeWallTime,
  nowIso,
  rearmAfterAdvance,
  resolveWallTime,
  sameReminderInstant,
  sortKeyAfter,
  TASK_SORT_TS_MAX,
  validateMergedSchedule,
  startOfWallDate,
  endOfWallDateExclusive,
  generateOccurrences,
  applyReminderOffset,
  isUtcIso,
  wallDateInZone,
  wallTimeInZone,
  type RecurrenceInput,
  type ScheduleState,
} from "@morrow/shared";
import {
  AgentError,
  type ProposalOperation,
  type ProposalRecord,
  type TaskCreateInput,
  type TaskListRecord,
  type TaskUpdateInput,
  type TaskView,
} from "./types.js";
import {
  hashPayload,
  MAX_NOTE_CHARS,
  toTaskView,
} from "./util.js";

interface UserRow {
  id: string;
  username: string;
  timezone: string;
}

interface TaskRow extends Record<string, unknown> {
  id: string;
  user_id: string;
  title: string;
  rev: number;
  all_day?: number | boolean | null;
  next_occurrence_at?: string | null;
  next_occurrence_local?: string | null;
  due_at?: string | null;
  due_date?: string | null;
}

interface ListRow extends Record<string, unknown> {
  id: string;
  user_id: string;
  name: string;
  rev: number;
}

/** One per-account scratchpad row, keyed by wall date. */
export interface DailyNoteRecord {
  date: string;
  content: string;
  rev: number;
  createdAt: string;
  updatedAt: string;
}

export interface TaskFilters {
  status?: "open" | "done" | "cancelled" | "all";
  view?: "today" | "upcoming" | "inbox" | "all";
  listId?: string | null;
  query?: string;
  limit?: number;
  today?: string;
  todayStart?: string;
  todayEnd?: string;
  /** Only completed rows at/after this UTC instant, ordered newest first. */
  completedAfter?: string;
}

export interface ActivityWrite {
  action: string;
  entityType: string;
  entityId: string;
  before: unknown;
  after: unknown;
  summary: string;
  batchId?: string | null;
  opId?: string | null;
}

const TASK_COLUMNS: Record<keyof TaskCreateInput, string> = {
  id: "id",
  title: "title",
  notes: "notes",
  listId: "list_id",
  priority: "priority",
  dueAt: "due_at",
  dueDate: "due_date",
  allDay: "all_day",
  timezone: "timezone",
  remindAt: "remind_at",
  reminderTimeLocal: "reminder_time_local",
  remindOffsetMinutes: "remind_offset_minutes",
  rrule: "rrule",
  dtstartLocal: "dtstart_local",
  recurrenceUntilUtc: "recurrence_until_utc",
  recurrenceUntilDate: "recurrence_until_date",
  recurrenceCount: "recurrence_count",
  wkst: "wkst",
  recurrenceMode: "recurrence_mode",
  clampPolicy: "clamp_policy",
};

// Only user/model-patchable columns belong here. Internal bookkeeping
// columns (sort_key, occurrence_seq, series_ended_at, snoozed_until,
// missed_count, next_occurrence_*) are intentionally absent: they are
// written only by dedicated store paths (create/complete/skip/snooze and
// the schedule recomputation in updateTask), so a proposal patch carrying
// them — at any layer below normalize — cannot persist them.
const UPDATE_COLUMN_MAP: Record<keyof TaskUpdateInput, string> = {
  title: "title",
  notes: "notes",
  listId: "list_id",
  priority: "priority",
  status: "status",
  dueAt: "due_at",
  dueDate: "due_date",
  allDay: "all_day",
  timezone: "timezone",
  remindAt: "remind_at",
  reminderTimeLocal: "reminder_time_local",
  remindOffsetMinutes: "remind_offset_minutes",
  rrule: "rrule",
  dtstartLocal: "dtstart_local",
  recurrenceUntilUtc: "recurrence_until_utc",
  recurrenceUntilDate: "recurrence_until_date",
  recurrenceCount: "recurrence_count",
  wkst: "wkst",
  recurrenceMode: "recurrence_mode",
  clampPolicy: "clamp_policy",
  completedAt: "completed_at",
};

/**
 * Exact writable columns for an undo restore (mirrors the tasks table except
 * the identity/revision/clock columns, which undo owns). Snapshots are
 * attacker-influenced data (they can arrive through sync/restore), so unknown
 * keys fail closed instead of becoming SQL identifiers.
 */
const TASK_UNDO_WRITABLE_COLUMNS = new Set([
  "list_id",
  "title",
  "notes",
  "ical_uid",
  "caldav_href",
  "ical_sequence",
  "status",
  "priority",
  "due_at",
  "due_date",
  "all_day",
  "timezone",
  "remind_at",
  "reminder_disabled",
  "reminder_time_local",
  "remind_offset_minutes",
  "snoozed_until",
  "dtstart_local",
  "next_occurrence_at",
  "next_occurrence_local",
  "occurrence_seq",
  "rrule",
  "recurrence_until_utc",
  "recurrence_until_date",
  "recurrence_count",
  "wkst",
  "recurrence_mode",
  "clamp_policy",
  "series_ended_at",
  "missed_count",
  "completed_at",
  "sort_key",
  "created_by",
  "updated_by",
  "deleted_at",
]);

const SAFE_COLUMN_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Present in full row snapshots but never restored from them: identity,
 * ownership and clock columns. Undo keeps the live identity and bumps rev /
 * updated_at itself.
 */
const TASK_PROTECTED_UNDO_COLUMNS = new Set([
  "id",
  "user_id",
  "rev",
  "created_at",
  "updated_at",
]);

function bool(value: boolean | undefined): number {
  return value ? 1 : 0;
}

/** Normalize a wall time (HH:mm -> HH:mm:ss) without breaking legacy invalid values. */
function normalizeReminderTime(
  value: string | null | undefined,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  try {
    return normalizeWallTime(value);
  } catch {
    return value;
  }
}

function assertTaskNotesCap(notes: unknown): void {
  if (notes === undefined || notes === null) return;
  if (typeof notes !== "string" || notes.length > MAX_NOTE_CHARS) {
    throw new AgentError(
      "invalid_note",
      `Task notes must be a string of at most ${MAX_NOTE_CHARS} characters.`,
      400,
    );
  }
}

const REOPEN_SCHEDULE_FIELDS = [
  "remind_at",
  "next_occurrence_at",
  "next_occurrence_local",
  "occurrence_seq",
  "series_ended_at",
  "missed_count",
  "snoozed_until",
] as const;

function snapshotTaskRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const nested = record["task"];
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return nested as Record<string, unknown>;
  }
  return record;
}

/** Derived reminder instant for an existing row in its current timezone. */
function derivedRemindAtForRow(
  row: Record<string, unknown>,
  timezone: string,
): string | null {
  try {
    const allDay = row["all_day"] === 1 || row["all_day"] === true;
    const reminderTime =
      normalizeReminderTime(
        (row["reminder_time_local"] as string | null | undefined) ?? null,
      ) ?? "09:00:00";
    const offset = (row["remind_offset_minutes"] as number | null) ?? null;
    if (row["rrule"]) {
      if (typeof row["next_occurrence_at"] === "string" && row["next_occurrence_at"]) {
        return applyReminderOffset(row["next_occurrence_at"], offset);
      }
      if (
        typeof row["next_occurrence_local"] === "string" &&
        row["next_occurrence_local"]
      ) {
        const local = row["next_occurrence_local"];
        const wall = allDay
          ? `${local.slice(0, 10)}T${reminderTime}`
          : local;
        return applyReminderOffset(
          resolveWallTime(wall, timezone).instantIso,
          offset,
        );
      }
    }
    if (allDay && typeof row["due_date"] === "string" && row["due_date"]) {
      return applyReminderOffset(
        resolveWallTime(
          `${row["due_date"]}T${reminderTime}`,
          timezone,
        ).instantIso,
        offset,
      );
    }
    if (typeof row["due_at"] === "string" && row["due_at"]) {
      return applyReminderOffset(row["due_at"], offset);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The MCP and proposal surfaces are owner-only. Resolve the explicit owner
 * rather than whichever account happened to be created first. A legacy
 * single-user database with no role backfill is still accepted because there
 * is only one possible identity; multi-user ambiguity fails closed.
 */
export function ownerUserId(db: BetterDb): string | null {
  try {
    const owner = db
      .prepare(
        "SELECT id FROM users WHERE deleted_at IS NULL AND role = 'owner' ORDER BY created_at ASC, id ASC LIMIT 1",
      )
      .get() as { id: string } | undefined;
    if (owner) return owner.id;
    const rows = db
      .prepare(
        "SELECT id FROM users WHERE deleted_at IS NULL ORDER BY created_at ASC, id ASC LIMIT 2",
      )
      .all() as Array<{ id: string }>;
    return rows.length === 1 ? (rows[0]?.id ?? null) : null;
  } catch {
    return null;
  }
}

export class TaskStore {
  readonly db: BetterDb;
  private readonly userId: string | undefined;

  private readonly actor: "agent" | "user";

  constructor(
    db: BetterDb,
    userId?: string,
    options: { actor?: "agent" | "user" } = {},
  ) {
    this.db = db;
    this.userId = userId;
    this.actor = options.actor ?? "agent";
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /** A view of the same store whose writes are attributed to a different actor. */
  withActor(actor: "agent" | "user"): TaskStore {
    return new TaskStore(this.db, this.userId ?? undefined, { actor });
  }

  getUser(): UserRow {
    const row = this.userId
      ? (this.db
          .prepare(
            "SELECT id, username, timezone FROM users WHERE id = ? AND deleted_at IS NULL",
          )
          .get(this.userId) as UserRow | undefined)
      : (() => {
          const id = ownerUserId(this.db);
          return id
            ? (this.db
                .prepare(
                  "SELECT id, username, timezone FROM users WHERE id = ? AND deleted_at IS NULL",
                )
                .get(id) as UserRow | undefined)
            : undefined;
        })();
    if (!row) {
      throw new AgentError(
        "not_setup",
        "Morrow has no unambiguous owner account. Complete setup before using the agent.",
        409,
      );
    }
    return row;
  }

  /**
   * Task visibility follows the same rule as the REST surface: the creator,
   * the list owner, or an explicit list member. A task with no list is
   * private to its creator. Callers pass the viewer id three times because
   * the SQL predicate references the same id in three places.
   */
  private accessClause(alias = "t"): { sql: string; args: string[] } {
    const userId = this.getUser().id;
    return {
      sql: `((${alias}.list_id IS NULL AND ${alias}.user_id = ?) OR (${alias}.list_id IS NOT NULL AND (EXISTS (SELECT 1 FROM lists l WHERE l.id = ${alias}.list_id AND l.user_id = ? AND l.deleted_at IS NULL) OR EXISTS (SELECT 1 FROM list_members lm JOIN lists l ON l.id = lm.list_id WHERE lm.list_id = ${alias}.list_id AND lm.user_id = ? AND l.deleted_at IS NULL))))`,
      args: [userId, userId, userId],
    };
  }

  private taskIdExists(id: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM tasks WHERE id = ? LIMIT 1")
      .get(id) as { ok: number } | undefined;
    return Boolean(row);
  }

  getSetting(key: string): unknown {
    try {
      const row = this.db
        .prepare("SELECT value FROM settings WHERE key = ? AND deleted_at IS NULL")
        .get(key) as { value: string } | undefined;
      if (!row) return undefined;
      try {
        return JSON.parse(row.value);
      } catch {
        return row.value;
      }
    } catch {
      return undefined;
    }
  }

  setSetting(key: string, value: unknown): void {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO settings (key, value, rev, updated_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value,
           rev = settings.rev + 1, updated_at = excluded.updated_at, deleted_at = NULL`,
      )
      .run(key, JSON.stringify(value), now);
  }

  timezone(): string {
    const user = this.getUser();
    // The account timezone is the source of truth for this owner's reminders.
    // `settings.timezone` is a workspace default used when seeding accounts.
    if (user.timezone && user.timezone.trim()) return user.timezone;
    const configured = this.getSetting("timezone");
    return typeof configured === "string" && configured.trim()
      ? configured
      : "UTC";
  }

  /**
   * Revision watermark for proposals created/applied through this store.
   * Scoped to the store's user (the same principal `getProposal` scopes
   * by): a global scan would leak another account's max rev into this
   * user's proposal `baseRev`/`appliedRev`. The value is only an echo
   * token compared against the stored proposal row, so per-user scoping
   * keeps create/apply consistent without exposing cross-user revisions.
   */
  currentMaxRev(): number {
    const userId = this.getUser().id;
    const lists = this.db
      .prepare(
        "SELECT MAX(rev) AS m FROM lists WHERE deleted_at IS NULL AND user_id = ?",
      )
      .get(userId) as { m: number | null };
    const tasks = this.db
      .prepare(
        "SELECT MAX(rev) AS m FROM tasks WHERE deleted_at IS NULL AND user_id = ?",
      )
      .get(userId) as { m: number | null };
    return Math.max(lists.m ?? 0, tasks.m ?? 0, 0);
  }

  listLists(): TaskListRecord[] {
    const userId = this.getUser().id;
    const rows = this.db
      .prepare(
        `SELECT l.* FROM lists l
          WHERE l.deleted_at IS NULL
            AND (l.user_id = ? OR EXISTS (
              SELECT 1 FROM list_members lm
               WHERE lm.list_id = l.id AND lm.user_id = ?
            ))
          ORDER BY CASE WHEN l.user_id = ? THEN 0 ELSE 1 END,
                   l.sort_key ASC, l.created_at ASC`,
      )
      .all(userId, userId, userId) as ListRow[];
    return rows.map((row) => {
      const open = this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM tasks WHERE list_id = ? AND status = 'open' AND deleted_at IS NULL",
        )
        .get(row.id) as { n: number } | undefined;
      return {
        id: row.id,
        name: row.name,
        color: (row["color"] as string | null) ?? null,
        isInbox: row["is_inbox"] === 1 || row["is_inbox"] === true,
        mode:
          row["mode"] === "checklist"
            ? ("checklist" as const)
            : ("tasks" as const),
        pinned: row["pinned"] === 1 || row["pinned"] === true,
        openCount: Number(open?.n ?? 0),
        rev: Number(row.rev),
        createdAt: String(row["created_at"]),
        updatedAt: String(row["updated_at"]),
      };
    });
  }

  /** Resolve a list name case-insensitively within the actor's access scope. */
  findListByName(name: string): TaskListRecord | null {
    const needle = name.trim().toLocaleLowerCase();
    if (!needle) return null;
    return (
      this.listLists().find(
        (list) => list.name.trim().toLocaleLowerCase() === needle,
      ) ?? null
    );
  }

  createList(input: {
    name: string;
    mode?: "tasks" | "checklist";
    color?: string | null;
    id?: string;
  }): TaskListRecord {
    const userId = this.getUser().id;
    const now = nowIso();
    const id = input.id ?? newId();
    const existing = this.db
      .prepare("SELECT 1 AS ok FROM lists WHERE id = ? LIMIT 1")
      .get(id) as { ok: number } | undefined;
    if (existing) {
      throw new AgentError(
        "list_exists",
        "A list with that id already exists.",
        409,
      );
    }
    const sortRow = this.db
      .prepare(
        "SELECT sort_key FROM lists WHERE user_id = ? AND deleted_at IS NULL ORDER BY sort_key DESC, created_at DESC LIMIT 1",
      )
      .get(userId) as { sort_key: string } | undefined;
    let sortKey = initialSortKey();
    if (sortRow?.sort_key && isSortKey(sortRow.sort_key)) {
      try {
        sortKey = sortKeyAfter(sortRow.sort_key);
      } catch {
        sortKey = initialSortKey();
      }
    }
    try {
      this.db
        .prepare(
          `INSERT INTO lists
             (id, user_id, name, color, icon, sort_key, is_inbox, mode, pinned,
              caldav_slug, created_by, updated_by, rev, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, NULL, ?, 0, ?, 0, NULL, 'agent', 'agent', 1, ?, ?, NULL)`,
        )
        .run(
          id,
          userId,
          input.name.slice(0, 200),
          input.color ?? null,
          sortKey,
          input.mode ?? "tasks",
          now,
          now,
        );
    } catch (error) {
      if (
        error instanceof Error &&
        /UNIQUE constraint failed/.test(error.message)
      ) {
        throw new AgentError(
          "list_exists",
          "A list with that id already exists.",
          409,
        );
      }
      throw error;
    }
    const list = this.getList(id);
    if (!list) {
      throw new AgentError("write_failed", "List was not persisted.", 500);
    }
    return {
      id,
      name: String(list["name"]),
      color: (list["color"] as string | null) ?? null,
      isInbox: false,
      mode: list["mode"] === "checklist" ? "checklist" : "tasks",
      pinned: false,
      openCount: 0,
      rev: Number(list["rev"]),
      createdAt: String(list["created_at"]),
      updatedAt: String(list["updated_at"]),
    };
  }

  /** Undo helper: soft-delete a list created by an approved proposal. */
  softDeleteList(id: string): void {
    const userId = this.getUser().id;
    const list = this.getList(id);
    if (!list) {
      throw new AgentError("not_found", "List was not found.", 404);
    }
    if (list["is_inbox"] === 1 || list["is_inbox"] === true) {
      throw new AgentError(
        "protected_list",
        "The Inbox is virtual and cannot be deleted.",
        409,
      );
    }
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE lists SET deleted_at = ?, updated_at = ?, updated_by = 'agent',
           rev = rev + 1 WHERE id = ? AND user_id = ?`,
      )
      .run(now, now, id, userId);
  }

  getList(id: string | null | undefined): ListRow | null {
    if (!id) return null;
    const userId = this.getUser().id;
    const row = this.db
      .prepare(
        `SELECT l.* FROM lists l
          WHERE l.id = ? AND l.deleted_at IS NULL
            AND (l.user_id = ? OR EXISTS (
              SELECT 1 FROM list_members lm
               WHERE lm.list_id = l.id AND lm.user_id = ?
            ))`,
      )
      .get(id, userId, userId) as ListRow | undefined;
    return row ?? null;
  }

  private assertWallDate(date: unknown): asserts date is string {
    if (typeof date !== "string" || !isWallDate(date)) {
      throw new AgentError("invalid_date", "date must be YYYY-MM-DD.", 400);
    }
  }

  /** Raw daily note row for activity snapshots and optimistic checks. */
  getDailyNoteRow(date: string): Record<string, unknown> | null {
    this.assertWallDate(date);
    const userId = this.getUser().id;
    return (
      (this.db
        .prepare("SELECT * FROM daily_notes WHERE user_id = ? AND date = ?")
        .get(userId, date) as Record<string, unknown> | undefined) ?? null
    );
  }

  getDailyNote(date: string): DailyNoteRecord | null {
    const row = this.getDailyNoteRow(date);
    if (!row) return null;
    return {
      date: String(row["date"]),
      content: String(row["content"] ?? ""),
      rev: Number(row["rev"] ?? 1),
      createdAt: String(row["created_at"] ?? ""),
      updatedAt: String(row["updated_at"] ?? ""),
    };
  }

  /**
   * Upsert one wall-date scratchpad. Empty content deletes the row, matching
   * the REST autosave. Returns the raw rows for activity snapshots.
   */
  writeDailyNote(
    date: string,
    content: string,
  ): {
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
  } {
    this.assertWallDate(date);
    if (typeof content !== "string" || content.length > 100_000) {
      throw new AgentError(
        "invalid_note",
        "Daily note content must be a string of at most 100000 characters.",
        400,
      );
    }
    const userId = this.getUser().id;
    const before = this.getDailyNoteRow(date);
    const now = nowIso();
    if (!content.trim()) {
      this.db
        .prepare("DELETE FROM daily_notes WHERE user_id = ? AND date = ?")
        .run(userId, date);
      return { before, after: null };
    }
    this.db
      .prepare(
        `INSERT INTO daily_notes
           (user_id, date, content, rev, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT (user_id, date) DO UPDATE SET
           content = excluded.content,
           rev = daily_notes.rev + 1,
           updated_at = excluded.updated_at`,
      )
      .run(userId, date, content, now, now);
    return { before, after: this.getDailyNoteRow(date) };
  }

  /**
   * Undo helper for a daily note. The snapshot's revision must not collide
   * with a later live write: take the larger of the two and bump past live.
   */
  restoreDailyNote(
    row: Record<string, unknown> | null,
    date: string,
  ): void {
    this.assertWallDate(date);
    const userId = this.getUser().id;
    if (row === null) {
      this.db
        .prepare("DELETE FROM daily_notes WHERE user_id = ? AND date = ?")
        .run(userId, date);
      return;
    }
    const content = row["content"];
    const givenRev = Number(row["rev"]);
    if (
      typeof content !== "string" ||
      !content.trim() ||
      content.length > 100_000
    ) {
      throw new AgentError(
        "invalid_snapshot",
        "Daily note snapshot is malformed.",
        400,
      );
    }
    if (!Number.isInteger(givenRev) || givenRev < 1) {
      throw new AgentError(
        "invalid_snapshot",
        "Daily note snapshot has an invalid revision.",
        400,
      );
    }
    const live = this.getDailyNoteRow(date);
    const liveRev = live ? Number(live["rev"]) : 0;
    const rev = Math.max(
      givenRev,
      (Number.isFinite(liveRev) ? liveRev : 0) + 1,
    );
    const createdAt =
      typeof row["created_at"] === "string" && row["created_at"]
        ? row["created_at"]
        : nowIso();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO daily_notes
           (user_id, date, content, rev, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, date) DO UPDATE SET
           content = excluded.content,
           rev = excluded.rev,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at`,
      )
      .run(userId, date, content, rev, createdAt, now);
  }

  /**
   * Update only the list header note. Name, mode, pinned, ordering, and the
   * collapsed flag stay untouched. Returns raw rows for activity snapshots.
   */
  writeListHeaderNote(
    listId: string,
    headerNote: string | null,
  ): {
    before: Record<string, unknown>;
    after: Record<string, unknown>;
  } {
    if (typeof headerNote !== "string" && headerNote !== null) {
      throw new AgentError("invalid_note", "List note must be a string or null.", 400);
    }
    if (typeof headerNote === "string" && headerNote.length > 100_000) {
      throw new AgentError("invalid_note", "List note is too long.", 400);
    }
    const before = this.getList(listId);
    if (!before) {
      throw new AgentError("not_found", "List was not found.", 404);
    }
    if (before["is_inbox"] === 1 || before["is_inbox"] === true) {
      throw new AgentError(
        "protected_list",
        "The Inbox is virtual and has no list note.",
        409,
      );
    }
    // getList above already enforced owner-or-member access (a private list
    // of another account returns null -> 404 before we get here). Scope the
    // UPDATE by the owner's id taken from that row, not the acting user, so
    // a shared-list member can write the header note.
    const ownerId = String(before["user_id"]);
    const now = nowIso();
    const result = this.db
      .prepare(
        `UPDATE lists SET header_note = ?, rev = rev + 1, updated_at = ?,
           updated_by = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      )
      .run(headerNote, now, this.actor, listId, ownerId);
    if (result.changes === 0) {
      throw new AgentError("not_found", "List was not found.", 404);
    }
    const after = this.getList(listId);
    if (!after) throw new AgentError("write_failed", "List was not persisted.", 500);
    return { before, after };
  }

  /** Undo helper for a list header note; touches no other list columns. */
  restoreListHeaderNote(listId: string, headerNote: string | null): void {
    if (typeof listId !== "string" || !listId || listId.length > 64) {
      throw new AgentError(
        "invalid_snapshot",
        "List note snapshot is missing a valid list id.",
        400,
      );
    }
    if (headerNote !== null && typeof headerNote !== "string") {
      throw new AgentError(
        "invalid_snapshot",
        "List note snapshot is malformed.",
        400,
      );
    }
    if (typeof headerNote === "string" && headerNote.length > 100_000) {
      throw new AgentError(
        "invalid_snapshot",
        "List note snapshot is too long.",
        400,
      );
    }
    // Same access rule as writeListHeaderNote: require owner-or-member
    // access via getList, then scope the UPDATE by the list owner from that
    // row so a member's undo on a shared list works without opening private
    // lists to non-members.
    const existing = this.getList(listId);
    if (!existing) {
      throw new AgentError("not_found", "List was not found.", 404);
    }
    const ownerId = String(existing["user_id"]);
    const now = nowIso();
    const result = this.db
      .prepare(
        `UPDATE lists SET header_note = ?, rev = rev + 1, updated_at = ?,
           updated_by = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      )
      .run(headerNote, now, this.actor, listId, ownerId);
    if (result.changes === 0) {
      throw new AgentError("not_found", "List was not found.", 404);
    }
  }

  private canonicalListId(listId: string | null | undefined): string | null {
    if (listId === undefined || listId === null) return null;
    const list = this.getList(listId);
    if (!list) return listId;
    return list["is_inbox"] === 1 || list["is_inbox"] === true ? null : listId;
  }

  /**
   * A live UID/href already in the target collection would violate the
   * per-collection unique indexes. Surface a typed 409 instead of an opaque
   * SQLite 500 (parity with the REST/CalDAV move paths).
   */
  private targetIdentityConflict(
    row: TaskRow,
    targetListId: string | null,
  ): { field: "ical_uid" | "caldav_href"; existingHref: string } | null {
    const userId = String(row["user_id"]);
    const scope =
      targetListId === null
        ? `t.user_id = ? AND (t.list_id IS NULL OR t.list_id = (
             SELECT il.id FROM lists il
              WHERE il.user_id = t.user_id AND il.is_inbox = 1
                AND il.deleted_at IS NULL LIMIT 1
           ))`
        : "t.list_id = ?";
    const scopeParam = targetListId ?? userId;
    const match = this.db
      .prepare(
        `SELECT COALESCE(t.caldav_href, t.id || '.ics') AS href,
                (? IS NOT NULL AND t.ical_uid = ?) AS uid_match
           FROM tasks t
          WHERE t.id <> ? AND t.deleted_at IS NULL AND ${scope}
            AND ((? IS NOT NULL AND t.ical_uid = ?)
              OR (? IS NOT NULL AND t.caldav_href = ?))
          LIMIT 1`,
      )
      .get(
        row["ical_uid"] as string | null,
        row["ical_uid"] as string | null,
        String(row["id"]),
        scopeParam,
        row["ical_uid"] as string | null,
        row["ical_uid"] as string | null,
        row["caldav_href"] as string | null,
        row["caldav_href"] as string | null,
      ) as { href: string; uid_match: number } | undefined;
    if (!match) return null;
    return {
      field: match.uid_match ? "ical_uid" : "caldav_href",
      existingHref: match.href,
    };
  }

  listTasks(filters: TaskFilters = {}): TaskView[] {
    const access = this.accessClause("t");
    const where: string[] = [access.sql, "t.deleted_at IS NULL"];
    const args: unknown[] = [...access.args];
    const status = filters.status ?? "open";
    if (status !== "all") {
      where.push("t.status = ?");
      args.push(status);
    }
    if (filters.listId !== undefined) {
      if (filters.listId === null) where.push("t.list_id IS NULL");
      else {
        where.push("t.list_id = ?");
        args.push(filters.listId);
      }
    }
    if (filters.query) {
      const escaped = filters.query
        .replace(/\\/g, "\\\\")
        .replace(/[%_]/g, "\\$&");
      where.push(
        "(t.title LIKE ? ESCAPE '\\' OR COALESCE(t.notes, '') LIKE ? ESCAPE '\\')",
      );
      const like = `%${escaped}%`;
      args.push(like, like);
    }
    if (filters.completedAfter) {
      where.push("t.completed_at IS NOT NULL AND t.completed_at >= ?");
      args.push(filters.completedAfter);
    }
    const today = filters.today;
    if (filters.view === "today" && today) {
      if (filters.todayStart && filters.todayEnd) {
        where.push(
          "((t.due_date IS NOT NULL AND t.due_date <= ?) OR (COALESCE(t.next_occurrence_at, t.due_at) IS NOT NULL AND COALESCE(t.next_occurrence_at, t.due_at) < ?))",
        );
        args.push(today, filters.todayEnd);
      } else {
        where.push(
          "((t.due_date IS NOT NULL AND t.due_date <= ?) OR (t.due_at IS NOT NULL AND date(t.due_at) <= ?))",
        );
        args.push(today, today);
      }
    } else if (filters.view === "upcoming" && today) {
      if (filters.todayEnd) {
        where.push(
          "((t.due_date IS NOT NULL AND t.due_date > ?) OR (COALESCE(t.next_occurrence_at, t.due_at) IS NOT NULL AND COALESCE(t.next_occurrence_at, t.due_at) >= ?))",
        );
        args.push(today, filters.todayEnd);
      } else {
        where.push(
          "((t.due_date IS NOT NULL AND t.due_date > ?) OR (t.due_at IS NOT NULL AND date(t.due_at) > ?))",
        );
        args.push(today, today);
      }
    } else if (filters.view === "inbox") {
      // REST/PWA semantics (v1.1): the Inbox is open work that is both
      // unfiled (`list_id IS NULL`) and undated. A list-assigned task without
      // a date belongs to its list, not the virtual Inbox.
      where.push("t.status = 'open'");
      where.push("t.list_id IS NULL");
      where.push("t.sort_day_key IS NULL AND t.sort_ts = ?");
      args.push(TASK_SORT_TS_MAX);
    }
    const limit = Math.max(1, Math.min(300, filters.limit ?? 50));
    const orderBy = filters.completedAfter
      ? "t.completed_at DESC, t.due_at ASC, t.due_date ASC, t.created_at DESC"
      : "CASE WHEN t.due_at IS NULL THEN 1 ELSE 0 END, t.due_at ASC, t.due_date ASC, t.created_at ASC";
    const rows = this.db
      .prepare(
        `SELECT t.* FROM tasks t WHERE ${where.join(" AND ")}
         ORDER BY ${orderBy} LIMIT ?`,
      )
      .all(...args, limit) as TaskRow[];
    return rows.map(toTaskView);
  }

  /**
   * Workspace-wide open counts for the snapshot, independent of the 300-item
   * page limit. Mirrors the REST view predicates (generated sort columns).
   */
  workspaceCounts(today: string, timezone: string): {
    overdue: number;
    today: number;
    upcoming: number;
    inbox: number;
  } {
    const access = this.accessClause("t");
    const startMs = Date.parse(
      startOfWallDate(today, timezone).instantIso,
    );
    const endMs = Date.parse(
      endOfWallDateExclusive(today, timezone).instantIso,
    );
    const row = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN t.list_id IS NULL AND t.sort_day_key IS NULL
                     AND t.sort_ts = ? THEN 1 ELSE 0 END) AS inbox,
           SUM(CASE WHEN (t.sort_day_key IS NOT NULL AND t.sort_day_key < ?)
                      OR (t.sort_day_key IS NULL AND t.sort_ts < ?
                          AND t.sort_ts <> ?) THEN 1 ELSE 0 END) AS overdue,
           SUM(CASE WHEN (t.sort_day_key = ?)
                      OR (t.sort_day_key IS NULL AND t.sort_ts >= ?
                          AND t.sort_ts < ?) THEN 1 ELSE 0 END) AS today,
           SUM(CASE WHEN (t.sort_day_key IS NOT NULL AND t.sort_day_key > ?)
                      OR (t.sort_day_key IS NULL AND t.sort_ts >= ?
                          AND t.sort_ts < ?) THEN 1 ELSE 0 END) AS upcoming
         FROM tasks t
        WHERE ${access.sql} AND t.deleted_at IS NULL AND t.status = 'open'`,
      )
      .get(
        TASK_SORT_TS_MAX,
        today,
        startMs,
        TASK_SORT_TS_MAX,
        today,
        startMs,
        endMs,
        today,
        endMs,
        TASK_SORT_TS_MAX,
        ...access.args,
      ) as
      | { inbox: number | null; overdue: number | null; today: number | null; upcoming: number | null }
      | undefined;
    return {
      overdue: Number(row?.overdue ?? 0),
      today: Number(row?.today ?? 0),
      upcoming: Number(row?.upcoming ?? 0),
      inbox: Number(row?.inbox ?? 0),
    };
  }

  getTask(id: string): TaskView | null {
    const access = this.accessClause("t");
    const row = this.db
      .prepare(
        `SELECT t.* FROM tasks t
          WHERE t.id = ? AND t.deleted_at IS NULL AND ${access.sql}`,
      )
      .get(id, ...access.args) as TaskRow | undefined;
    return row ? toTaskView(row) : null;
  }

  getTaskRow(id: string): TaskRow | null {
    const access = this.accessClause("t");
    const row = this.db
      .prepare(`SELECT t.* FROM tasks t WHERE t.id = ? AND ${access.sql}`)
      .get(id, ...access.args) as TaskRow | undefined;
    return row ?? null;
  }

  getTasksByIds(ids: string[]): TaskView[] {
    if (ids.length === 0) return [];
    const access = this.accessClause("t");
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT t.* FROM tasks t
          WHERE t.id IN (${placeholders}) AND t.deleted_at IS NULL AND ${access.sql}`,
      )
      .all(...ids, ...access.args) as TaskRow[];
    return rows.map(toTaskView);
  }

  searchTasks(
    query: string,
    limit = 50,
    options: { includeCompleted?: boolean } = {},
  ): TaskView[] {
    return this.listTasks({
      query,
      status: options.includeCompleted ? "all" : "open",
      limit,
    });
  }

  tasksForDay(date: string, timezone = this.timezone()): TaskView[] {
    const access = this.accessClause("t");
    let start: string;
    let end: string;
    try {
      start = startOfWallDate(date, timezone).instantIso;
      end = endOfWallDateExclusive(date, timezone).instantIso;
    } catch {
      start = `${date}T00:00:00.000Z`;
      end = `${date}T23:59:59.999Z`;
    }
    const rows = this.db
      .prepare(
        `SELECT t.* FROM tasks t
          WHERE ${access.sql} AND t.deleted_at IS NULL AND t.status = 'open'
            AND ((t.all_day = 1 AND t.due_date = ?)
              OR (t.all_day = 0 AND COALESCE(t.next_occurrence_at, t.due_at) >= ?
                  AND COALESCE(t.next_occurrence_at, t.due_at) < ?))
          ORDER BY COALESCE(t.next_occurrence_at, t.due_at) ASC, t.created_at ASC LIMIT 200`,
      )
      .all(...access.args, date, start, end) as TaskRow[];
    return rows.map(toTaskView);
  }

  nextSortKey(): string {
    const access = this.accessClause("t");
    const row = this.db
      .prepare(
        `SELECT MAX(t.sort_key) AS k FROM tasks t
          WHERE ${access.sql} AND t.deleted_at IS NULL`,
      )
      .get(...access.args) as { k: string | null };
    if (!row?.k) return initialSortKey();
    try {
      return sortKeyAfter(row.k);
    } catch {
      // A malformed key (client-supplied `sortKey`, a restored snapshot) must
      // not break every later create. Fall back to a fresh midpoint; the
      // affected rows keep their own order.
      return initialSortKey();
    }
  }

  createTask(input: TaskCreateInput): TaskView {
    assertTaskNotesCap(input.notes);
    const userId = this.getUser().id;
    const id = input.id ?? newId();
    if (this.taskIdExists(id)) {
      throw new AgentError("duplicate_id", `Task ${id} already exists.`, 409);
    }
    const listId = this.canonicalListId(input.listId ?? null);
    if (listId && !this.getList(listId)) {
      throw new AgentError("unknown_list", "The target list does not exist.", 400);
    }
    this.validateTaskFields({
      allDay: input.allDay ?? false,
      dueAt: input.dueAt ?? null,
      dueDate: input.dueDate ?? null,
      rrule: input.rrule ?? null,
      dtstartLocal: input.dtstartLocal ?? null,
    });
    const now = nowIso();
    const allDay = input.allDay ?? false;
    const userTz = this.timezone();
    const taskTz = input.timezone ?? null;
    const reminderTimeLocal =
      normalizeReminderTime(input.reminderTimeLocal) ?? null;
    const derived = deriveReminder({
      dueAt: input.dueAt ?? null,
      dueDate: input.dueDate ?? null,
      allDay,
      timezone: taskTz,
      fallbackTimezone: userTz,
      reminderTimeLocal,
      remindOffsetMinutes: input.remindOffsetMinutes ?? null,
      explicitRemindAt:
        Object.prototype.hasOwnProperty.call(input, "remindAt")
          ? (input.remindAt ?? null)
          : undefined,
      rrule: input.rrule ?? null,
      dtstartLocal: input.dtstartLocal ?? null,
      recurrenceCount: input.recurrenceCount ?? null,
      recurrenceUntilUtc: input.recurrenceUntilUtc ?? null,
      recurrenceUntilDate: input.recurrenceUntilDate ?? null,
      wkst: input.wkst ?? null,
      recurrenceMode: input.recurrenceMode ?? null,
      clampPolicy: input.clampPolicy ?? null,
    });
    const values: Record<string, unknown> = {
      id,
      user_id: userId,
      list_id: listId,
      title: input.title,
      notes: input.notes ?? null,
      // Match the REST/CalDAV fallback identity explicitly so uniqueness is
      // enforced at insert time rather than only in the serializer.
      ical_uid: `${id}@morrow`,
      caldav_href: `${id}.ics`,
      status: "open",
      priority: input.priority ?? 0,
      due_at: input.dueAt ?? null,
      due_date: input.dueDate ?? null,
      all_day: bool(allDay),
      timezone: taskTz,
      remind_at: Object.prototype.hasOwnProperty.call(input, "remindAt")
        ? (input.remindAt ?? null)
        : derived.remindAt,
      reminder_disabled:
        Object.prototype.hasOwnProperty.call(input, "remindAt") &&
        input.remindAt === null
          ? 1
          : 0,
      reminder_time_local: reminderTimeLocal,
      remind_offset_minutes: input.remindOffsetMinutes ?? null,
      snoozed_until: null,
      dtstart_local: input.dtstartLocal ?? null,
      next_occurrence_at: derived.nextOccurrenceAt,
      next_occurrence_local: derived.nextOccurrenceLocal,
      occurrence_seq: derived.occurrenceSeq,
      rrule: input.rrule ?? null,
      recurrence_until_utc: input.recurrenceUntilUtc ?? null,
      recurrence_until_date: input.recurrenceUntilDate ?? null,
      recurrence_count: input.recurrenceCount ?? null,
      wkst: input.wkst ?? null,
      recurrence_mode: input.recurrenceMode ?? "schedule",
      clamp_policy: input.clampPolicy ?? "skip",
      series_ended_at: null,
      missed_count: 0,
      completed_at: null,
      sort_key: this.nextSortKey(),
      created_by: this.actor,
      updated_by: this.actor,
      rev: 1,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };
    if (values["rrule"] && values["dtstart_local"] && !derived.nextOccurrenceAt && !derived.nextOccurrenceLocal) {
      // deriveReminder found no valid first occurrence; keep the explicit
      // validation error path instead of persisting an armless series.
      const first = this.firstOccurrenceFromValues(
        values,
        input.timezone ?? this.timezone(),
      );
      if (!first) {
        throw new AgentError(
          "invalid_recurrence",
          "That recurrence could not be parsed. Check the rule and start date.",
          400,
        );
      }
      values["next_occurrence_at"] = first.nextAt;
      values["next_occurrence_local"] = first.nextLocal;
      values["occurrence_seq"] = first.seq;
    }
    insertTaskRow(this.db, values);
    const row = this.getTaskRow(id);
    if (!row) throw new AgentError("write_failed", "Task was not persisted.", 500);
    return toTaskView(row);
  }

  updateTask(
    id: string,
    patch: TaskUpdateInput,
    expectedRev?: number,
  ): { before: TaskView; after: TaskView } {
    const row = this.getTaskRow(id);
    if (!row || row["deleted_at"] != null) {
      throw new AgentError("not_found", `Task ${id} was not found.`, 404);
    }
    if (expectedRev !== undefined && Number(row.rev) !== expectedRev) {
      throw new AgentError(
        "stale_revision",
        `Task ${id} changed (rev ${row.rev}, expected ${expectedRev}). Re-read it and try again.`,
        412,
      );
    }
    assertTaskNotesCap(patch.notes);
    const targetListId =
      patch.listId !== undefined
        ? this.canonicalListId(patch.listId)
        : undefined;
    if (targetListId && !this.getList(targetListId)) {
      throw new AgentError("unknown_list", "The target list does not exist.", 400);
    }
    if (patch.listId !== undefined) {
      // Canonicalize even when the task is already in the Inbox: leaving the
      // raw Inbox list id in the patch would write it on a no-op "move".
      patch.listId = targetListId ?? null;
    }
    const listChanged =
      targetListId !== undefined &&
      (targetListId ?? null) !== (row["list_id"] ?? null);
    if (listChanged) {
      if (String(row["user_id"]) !== this.getUser().id) {
        throw new AgentError(
          "creator_only",
          "Only the task creator can move a shared-list task.",
          403,
        );
      }
      const conflict = this.targetIdentityConflict(row, targetListId ?? null);
      if (conflict) {
        throw new AgentError(
          "collection_identity_conflict",
          `Cannot move the task: its ${conflict.field} is already used in the target collection (${conflict.existingHref}).`,
          409,
        );
      }
    }
    const mergedSchedule: ScheduleState = {
      recurrenceCount:
        patch.recurrenceCount !== undefined
          ? patch.recurrenceCount
          : ((row["recurrence_count"] as number | null) ?? null),
      recurrenceUntilUtc:
        patch.recurrenceUntilUtc !== undefined
          ? patch.recurrenceUntilUtc
          : ((row["recurrence_until_utc"] as string | null) ?? null),
      recurrenceUntilDate:
        patch.recurrenceUntilDate !== undefined
          ? patch.recurrenceUntilDate
          : ((row["recurrence_until_date"] as string | null) ?? null),
      allDay:
        patch.allDay !== undefined
          ? patch.allDay
          : row["all_day"] === 1 || row["all_day"] === true,
      dueDate:
        patch.dueDate !== undefined
          ? patch.dueDate
          : ((row["due_date"] as string | null) ?? null),
      dueAt:
        patch.dueAt !== undefined
          ? patch.dueAt
          : ((row["due_at"] as string | null) ?? null),
      rrule:
        patch.rrule !== undefined
          ? patch.rrule
          : ((row["rrule"] as string | null) ?? null),
      dtstartLocal:
        patch.dtstartLocal !== undefined
          ? patch.dtstartLocal
          : ((row["dtstart_local"] as string | null) ?? null),
    };
    this.validateTaskFields(mergedSchedule);
    const existingAllDay =
      row["all_day"] === 1 || row["all_day"] === true;
    const existingTimezone = (row["timezone"] as string | null) ?? null;
    // Parity with PATCH /api/tasks/:id: converting a timed task to all-day
    // without an explicit timezone clears a legacy pinned zone so the row
    // inherits/flows with the account timezone. Echoing allDay on an already
    // all-day row keeps its pinned zone.
    const convertingToAllDay =
      !existingAllDay && mergedSchedule.allDay === true;
    const nextTimezone =
      patch.timezone !== undefined
        ? patch.timezone
        : convertingToAllDay
          ? null
          : existingTimezone;
    const mergedWkst =
      patch.wkst !== undefined
        ? patch.wkst
        : ((row["wkst"] as string | null) ?? null);
    const mergedRecurrenceMode =
      patch.recurrenceMode !== undefined
        ? patch.recurrenceMode
        : ((row["recurrence_mode"] as string | null) ?? null);
    const mergedClampPolicy =
      patch.clampPolicy !== undefined
        ? patch.clampPolicy
        : ((row["clamp_policy"] as string | null) ?? null);
    // Parity with PATCH /api/tasks/:id: reject COUNT+UNTIL and invalid RRULEs
    // before the UPDATE instead of persisting a broken series or surfacing a
    // raw CHECK constraint as a 500.
    const scheduleError = validateMergedSchedule(mergedSchedule);
    if (scheduleError) {
      throw new AgentError("invalid_task", scheduleError, 400);
    }
    const normalizedPatchReminderTimeLocal =
      patch.reminderTimeLocal !== undefined
        ? normalizeReminderTime(patch.reminderTimeLocal)
        : undefined;
    if (mergedSchedule.rrule && mergedSchedule.dtstartLocal) {
      const timezone = nextTimezone ?? this.timezone();
      try {
        assertValidRecurrence({
          rrule: mergedSchedule.rrule,
          dtstartLocal: mergedSchedule.dtstartLocal,
          timezone,
          count: mergedSchedule.recurrenceCount,
          untilUtc: mergedSchedule.recurrenceUntilUtc,
          untilDate: mergedSchedule.recurrenceUntilDate,
          wkst: mergedWkst,
          clampPolicy:
            mergedClampPolicy === "last-day" ? "last-day" : "skip",
          allDay: mergedSchedule.allDay,
          reminderTimeLocal:
            normalizedPatchReminderTimeLocal !== undefined
              ? normalizedPatchReminderTimeLocal
              : normalizeReminderTime(
                  (row["reminder_time_local"] as string | null) ?? null,
                ) ?? null,
        });
      } catch (error) {
        throw new AgentError(
          "invalid_recurrence",
          error instanceof Error ? error.message : "Invalid recurrence rule.",
          400,
        );
      }
    }
    const fields: Record<string, unknown> = {};
    for (const [key, column] of Object.entries(UPDATE_COLUMN_MAP) as Array<
      [keyof TaskUpdateInput, string]
    >) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      // remindAt is recomputed below; skip it here so a stale explicit
      // value cannot survive a reschedule. (Occurrence bookkeeping keys
      // are not in this map at all — see UPDATE_COLUMN_MAP.)
      if (key === "remindAt") {
        continue;
      }
      const value = patch[key];
      fields[column] =
        key === "allDay"
          ? bool(value as boolean)
          : key === "reminderTimeLocal"
            ? normalizedPatchReminderTimeLocal ?? null
            : value ?? null;
    }
    if (patch.timezone === undefined && convertingToAllDay) {
      fields["timezone"] = null;
    }
    // Always bump rev even when only reminder fields change.
    const now = nowIso();
    updateTaskRow(this.db, id, fields, {
      bumpRev: true,
      updatedAt: now,
      updatedBy: this.actor,
    });

    const hasExplicitRemindPatch = patch.remindAt !== undefined;
    const reminderConfigEdited =
      patch.reminderTimeLocal !== undefined ||
      patch.remindOffsetMinutes !== undefined;
    // Compare merged schedule values instead of field presence, mirroring
    // PATCH /api/tasks/:id: full-object updates commonly echo unchanged
    // schedule keys (allDay/dueDate/rrule/...) and must not re-anchor a live
    // series back to DTSTART/seq 0. Preserve the legacy explicit timed-anchor
    // reset when only dueAt + dtstartLocal are sent.
    const explicitScheduleReset =
      patch.dueAt !== undefined &&
      patch.dtstartLocal !== undefined &&
      Object.entries(patch).every(
        ([key, value]) =>
          value === undefined ||
          key === "baseRev" ||
          key === "dueAt" ||
          key === "dtstartLocal",
      );
    const seriesAnchorChanged =
      explicitScheduleReset ||
      (mergedSchedule.dueAt ?? null) !==
        ((row["due_at"] as string | null) ?? null) ||
      (mergedSchedule.dueDate ?? null) !==
        ((row["due_date"] as string | null) ?? null) ||
      mergedSchedule.allDay !== existingAllDay ||
      (mergedSchedule.rrule ?? null) !==
        ((row["rrule"] as string | null) ?? null) ||
      (mergedSchedule.dtstartLocal ?? null) !==
        ((row["dtstart_local"] as string | null) ?? null) ||
      (mergedSchedule.recurrenceUntilUtc ?? null) !==
        ((row["recurrence_until_utc"] as string | null) ?? null) ||
      (mergedSchedule.recurrenceUntilDate ?? null) !==
        ((row["recurrence_until_date"] as string | null) ?? null) ||
      (mergedSchedule.recurrenceCount ?? null) !==
        ((row["recurrence_count"] as number | null) ?? null) ||
      mergedWkst !== ((row["wkst"] as string | null) ?? null) ||
      mergedRecurrenceMode !==
        ((row["recurrence_mode"] as string | null) ?? null) ||
      mergedClampPolicy !==
        ((row["clamp_policy"] as string | null) ?? null);
    const existingRemindExplicit =
      row["remind_at"] != null &&
      !sameReminderInstant(
        String(row["remind_at"]),
        derivedRemindAtForRow(
          row,
          (row["timezone"] as string | null) ?? this.timezone(),
        ),
      );
    const preserveExplicitRemind =
      !hasExplicitRemindPatch &&
      !reminderConfigEdited &&
      !seriesAnchorChanged &&
      existingRemindExplicit;

    // Recompute armed reminders when the schedule changes. Explicit remindAt
    // (including null) wins; otherwise due instant + offset. Timezone changes
    // re-resolve; past completion keys stay untouched.
    const scheduleTouched =
      patch.dueAt !== undefined ||
      patch.dueDate !== undefined ||
      patch.allDay !== undefined ||
      patch.timezone !== undefined ||
      patch.reminderTimeLocal !== undefined ||
      patch.remindOffsetMinutes !== undefined ||
      patch.rrule !== undefined ||
      patch.dtstartLocal !== undefined ||
      patch.recurrenceUntilUtc !== undefined ||
      patch.recurrenceUntilDate !== undefined ||
      patch.recurrenceCount !== undefined ||
      patch.wkst !== undefined ||
      patch.recurrenceMode !== undefined ||
      patch.clampPolicy !== undefined ||
      patch.remindAt !== undefined;
    if (scheduleTouched) {
      const current = this.getTaskRow(id);
      if (current) {
        const mergedAllDay =
          patch.allDay !== undefined
            ? Boolean(patch.allDay)
            : current["all_day"] === 1 || current["all_day"] === true;
        const existingReminderTimeLocal =
          normalizeReminderTime(
            (current["reminder_time_local"] as string | null) ?? null,
          ) ?? null;
        const mergedReminderTimeLocal =
          normalizedPatchReminderTimeLocal !== undefined
            ? normalizedPatchReminderTimeLocal
            : existingReminderTimeLocal;
        let nextReminderDisabled =
          Number(current["reminder_disabled"] ?? 0) === 1 ? 1 : 0;
        if (hasExplicitRemindPatch) {
          nextReminderDisabled = patch.remindAt === null ? 1 : 0;
        } else if (
          nextReminderDisabled === 1 &&
          (patch.remindOffsetMinutes != null ||
            patch.reminderTimeLocal != null)
        ) {
          nextReminderDisabled = 0;
        }
        const derived = deriveReminder({
          dueAt:
            patch.dueAt !== undefined
              ? patch.dueAt
              : (current["due_at"] as string | null),
          dueDate:
            patch.dueDate !== undefined
              ? patch.dueDate
              : (current["due_date"] as string | null),
          allDay: mergedAllDay,
          timezone:
            patch.timezone !== undefined
              ? patch.timezone
              : (current["timezone"] as string | null),
          fallbackTimezone: this.timezone(),
          reminderTimeLocal: mergedReminderTimeLocal,
          remindOffsetMinutes:
            patch.remindOffsetMinutes !== undefined
              ? patch.remindOffsetMinutes
              : (current["remind_offset_minutes"] as number | null),
          explicitRemindAt: Object.prototype.hasOwnProperty.call(patch, "remindAt")
            ? (patch.remindAt ?? null)
            : undefined,
          rrule:
            patch.rrule !== undefined
              ? patch.rrule
              : (current["rrule"] as string | null),
          dtstartLocal:
            patch.dtstartLocal !== undefined
              ? patch.dtstartLocal
              : (current["dtstart_local"] as string | null),
          recurrenceCount:
            patch.recurrenceCount !== undefined
              ? patch.recurrenceCount
              : (current["recurrence_count"] as number | null),
          recurrenceUntilUtc:
            patch.recurrenceUntilUtc !== undefined
              ? patch.recurrenceUntilUtc
              : (current["recurrence_until_utc"] as string | null),
          recurrenceUntilDate:
            patch.recurrenceUntilDate !== undefined
              ? patch.recurrenceUntilDate
              : (current["recurrence_until_date"] as string | null),
          wkst:
            patch.wkst !== undefined
              ? patch.wkst
              : (current["wkst"] as string | null),
          recurrenceMode:
            patch.recurrenceMode !== undefined
              ? patch.recurrenceMode
              : (current["recurrence_mode"] as string | null),
          clampPolicy:
            patch.clampPolicy !== undefined
              ? patch.clampPolicy
              : (current["clamp_policy"] as string | null),
        });
        const mergedRrule =
          patch.rrule !== undefined
            ? patch.rrule
            : (current["rrule"] as string | null);
        let finalRemind = hasExplicitRemindPatch
          ? (patch.remindAt ?? null)
          : preserveExplicitRemind
            ? (current["remind_at"] as string | null)
            : derived.remindAt;
        let finalNextAt = derived.nextOccurrenceAt;
        let finalNextLocal = derived.nextOccurrenceLocal;
        let finalSeq = derived.occurrenceSeq;
        // Occurrence arming is always derived here; a patch-supplied
        // nextOccurrence*/occurrenceSeq value is never honored.
        if (!mergedRrule) {
          finalNextAt = null;
          finalNextLocal = null;
          finalSeq = 0;
        }
        if (mergedRrule && !seriesAnchorChanged) {
          finalNextAt = current["next_occurrence_at"] as string | null;
          finalNextLocal = current["next_occurrence_local"] as string | null;
          finalSeq = Number(current["occurrence_seq"] ?? 0);
          if (
            !hasExplicitRemindPatch &&
            (hasReminderIntent({
              remindAt: current["remind_at"] as string | null,
              remindOffsetMinutes: current["remind_offset_minutes"] as
                | number
                | null,
              reminderTimeLocal: existingReminderTimeLocal,
            }) ||
              patch.reminderTimeLocal !== undefined ||
              patch.remindOffsetMinutes !== undefined)
          ) {
            // Re-resolve the reminder against the stored occurrence, not the
            // first one. A reminder-only edit opts a previously unarmed
            // series into a reminder without rewinding it to DTSTART.
            const mergedReminderTime = mergedReminderTimeLocal;
            const mergedOffset =
              patch.remindOffsetMinutes !== undefined
                ? patch.remindOffsetMinutes
                : (current["remind_offset_minutes"] as number | null);
            if (!preserveExplicitRemind) {
              try {
                if (mergedAllDay && finalNextLocal) {
                  const date = finalNextLocal.slice(0, 10);
                  const time = normalizeWallTime(
                    mergedReminderTime ?? "09:00:00",
                  );
                  const tz =
                    patch.timezone !== undefined
                      ? (patch.timezone ?? this.timezone())
                      : ((current["timezone"] as string | null) ??
                        this.timezone());
                  const resolved = resolveWallTime(`${date}T${time}`, tz);
                  if (patch.reminderTimeLocal !== undefined) {
                    // Mirror REST: an all-day series stores its occurrence
                    // boundary at the reminder wall clock.
                    finalNextAt = resolved.instantIso;
                  }
                  finalRemind = applyReminderOffset(
                    resolved.instantIso,
                    mergedOffset,
                  );
                } else if (finalNextAt) {
                  finalRemind = applyReminderOffset(
                    finalNextAt,
                    mergedOffset,
                  );
                }
              } catch {
                finalRemind = current["remind_at"] as string | null;
              }
            }
          }
        }
        if (!hasExplicitRemindPatch && nextReminderDisabled === 1) {
          finalRemind = null;
        }
        updateTaskRow(
          this.db,
          id,
          {
            remind_at: finalRemind,
            reminder_disabled: nextReminderDisabled,
            reminder_time_local: mergedReminderTimeLocal,
            next_occurrence_at: finalNextAt,
            next_occurrence_local: finalNextLocal,
            occurrence_seq: finalSeq,
          },
          { bumpRev: false, updatedAt: nowIso() },
        );
      }
    }
    if (scheduleTouched) this.cancelPendingDeliveries(id);
    else if (listChanged) this.cancelLostAccessDeliveries(id);
    const after = this.getTaskRow(id);
    if (!after) throw new AgentError("write_failed", "Task was not persisted.", 500);
    return { before: toTaskView(row), after: toTaskView(after) };
  }

  /**
   * Restore the schedule fields a completion advanced from the matching
   * completion/skip activity snapshot. The snapshot is only honored when its
   * after-state `completed_at` still matches the live row, so a stale/older
   * completion cannot rewind a newer one.
   */
  private reopenScheduleFromActivity(
    id: string,
    completedAt: string | null,
    actions: readonly string[],
  ): Record<string, unknown> | null {
    if (!completedAt || actions.length === 0) return null;
    const placeholders = actions.map(() => "?").join(", ");
    const activity = this.db
      .prepare(
        `SELECT before_json, after_json FROM activity
          WHERE entity_type = 'task' AND entity_id = ? AND user_id = ?
            AND action IN (${placeholders})
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(id, this.getUser().id, ...actions) as
      | { before_json: string | null; after_json: string | null }
      | undefined;
    if (!activity?.before_json || !activity.after_json) return null;
    try {
      const beforeRec = snapshotTaskRecord(JSON.parse(activity.before_json) as unknown);
      const afterRec = snapshotTaskRecord(JSON.parse(activity.after_json) as unknown);
      if (!beforeRec || !afterRec || afterRec["completed_at"] !== completedAt) {
        return null;
      }
      const restored: Record<string, unknown> = {};
      for (const key of REOPEN_SCHEDULE_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(beforeRec, key)) {
          restored[key] = beforeRec[key] ?? null;
        }
      }
      return restored;
    } catch {
      return null;
    }
  }

  /**
   * Fallback schedule restoration for a recurring completion with no usable
   * activity snapshot (legacy rows or direct store writes): the live
   * completion row still names the occurrence that was completed.
   */
  private restoredOccurrenceFromCompletionKey(
    row: TaskRow,
    occurrenceKey: string,
    timezone: string,
  ): {
    next_occurrence_at: string | null;
    next_occurrence_local: string | null;
    occurrence_seq: number;
  } | null {
    const allDay = row["all_day"] === 1 || row["all_day"] === true;
    const currentSeq = Math.max(
      0,
      Math.floor(Number(row["occurrence_seq"] ?? 0)) || 0,
    );
    try {
      const input = this.recurrenceInput(row, timezone);
      if (input) {
        const limit = Math.min(1000, Math.max(2, currentSeq + 2));
        const match = generateOccurrences(input, { limit }).find(
          (occurrence) => occurrence.occurrenceKey === occurrenceKey,
        );
        if (match) {
          return {
            next_occurrence_at: match.instantIso,
            next_occurrence_local: match.allDay ? match.local : match.wall,
            occurrence_seq: match.index,
          };
        }
      }
    } catch {
      // Fall through to the direct occurrence-key interpretation.
    }
    try {
      if (allDay) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(occurrenceKey)) return null;
        const reminderTime = normalizeReminderTime(
          (row["reminder_time_local"] as string | null) ?? null,
        );
        const time = typeof reminderTime === "string" ? reminderTime : "09:00:00";
        return {
          next_occurrence_at: resolveWallTime(
            `${occurrenceKey}T${time}`,
            timezone,
          ).instantIso,
          next_occurrence_local: occurrenceKey,
          occurrence_seq:
            row["status"] === "done" ? currentSeq : Math.max(0, currentSeq - 1),
        };
      }
      if (!isUtcIso(occurrenceKey)) return null;
      return {
        next_occurrence_at: occurrenceKey,
        next_occurrence_local: `${wallDateInZone(
          occurrenceKey,
          timezone,
        )}T${wallTimeInZone(occurrenceKey, timezone)}`,
        occurrence_seq:
          row["status"] === "done" ? currentSeq : Math.max(0, currentSeq - 1),
      };
    } catch {
      return null;
    }
  }

  private remindAtForRestoredOccurrence(
    row: TaskRow,
    nextAt: string | null,
    nextLocal: string | null,
    timezone: string,
  ): string | null {
    if (Number(row["reminder_disabled"] ?? 0) === 1) return null;
    const offset = (row["remind_offset_minutes"] as number | null) ?? null;
    if (row["all_day"] === 1 || row["all_day"] === true) {
      const date =
        typeof nextLocal === "string" && /^\d{4}-\d{2}-\d{2}/.test(nextLocal)
          ? nextLocal.slice(0, 10)
          : nextAt
            ? wallDateInZone(nextAt, timezone)
            : null;
      if (!date) return null;
      try {
        const time = normalizeWallTime(
          (row["reminder_time_local"] as string | null) ?? "09:00:00",
        );
        return applyReminderOffset(
          resolveWallTime(`${date}T${time}`, timezone).instantIso,
          offset,
        );
      } catch {
        return null;
      }
    }
    if (typeof nextAt === "string" && nextAt) {
      return applyReminderOffset(nextAt, offset);
    }
    return null;
  }

  /**
   * Reverse a completion enough for `complete_item { completed: false }`:
   * remove the live completion checkpoint(s), reopen the row, and restore the
   * occurrence schedule its completion advanced.
   */
  reopenTask(
    id: string,
    expectedRev?: number,
  ): { after: TaskView; completions: Array<Record<string, unknown>> } {
    const row = this.getTaskRow(id);
    this.assertWritable(row, id, expectedRev);
    const completions = this.db
      .prepare(
        "SELECT * FROM task_completions WHERE task_id = ? AND deleted_at IS NULL",
      )
      .all(id) as Array<Record<string, unknown>>;
    // An already-open, not-completed row has nothing to reverse. In
    // particular an open recurring series may carry live skipped/completed
    // occurrence rows from earlier occurrences (or a skip); deleting them all
    // corrupts recurrence history. No-op instead of retiring history.
    if (
      row &&
      row["status"] === "open" &&
      (row["completed_at"] === null || row["completed_at"] === undefined)
    ) {
      return { after: toTaskView(row), completions: [] };
    }
    let retiredCompletions: Array<Record<string, unknown>> = completions;
    if (row && !row["rrule"]) {
      // One-shot parity with REST reopen: completing cleared remind_at and
      // session state; reopening a done item must not leave it disarmed.
      // Prefer the completion's own before snapshot (when the completing row
      // is the live completion), otherwise re-derive from the due fields.
      let restored = this.reopenScheduleFromActivity(
        id,
        typeof row["completed_at"] === "string" ? row["completed_at"] : null,
        ["task.complete"],
      );
      if (!restored || !Object.prototype.hasOwnProperty.call(restored, "remind_at")) {
        const derived = deriveReminder({
          dueAt: (row["due_at"] as string | null) ?? null,
          dueDate: (row["due_date"] as string | null) ?? null,
          allDay: row["all_day"] === 1 || row["all_day"] === true,
          timezone: (row["timezone"] as string | null) ?? null,
          fallbackTimezone: this.timezone(),
          reminderTimeLocal: (row["reminder_time_local"] as string | null) ?? null,
          remindOffsetMinutes:
            (row["remind_offset_minutes"] as number | null) ?? null,
          explicitRemindAt: undefined,
          rrule: null,
          dtstartLocal: null,
        });
        restored = {
          ...(restored ?? {}),
          remind_at:
            row["reminder_disabled"] === 1 ? null : derived.remindAt,
          snoozed_until:
            restored?.snoozed_until ??
            (row["snoozed_until"] as string | null) ??
            null,
        };
      }
      for (const completion of completions) {
        this.softDeleteCompletion(String(completion["id"]), id);
      }
      this.updateTask(id, { status: "open", completedAt: null }, expectedRev);
      updateTaskRow(this.db, id, restored, { bumpRev: false });
    } else if (row) {
      const recurring = Boolean(row["rrule"]);
      let chosen: Record<string, unknown> | undefined;
      if (recurring) {
        // Reopening a completed recurring occurrence must only retire the
        // completion row for the current/default occurrence (falling back to
        // the newest live row after the series advanced), mirroring REST
        // retireCompletionForReopen. Older occurrence history stays intact.
        const occurrenceKey = defaultTaskOccurrenceKey(row, this.timezone());
        chosen =
          completions.find(
            (completion) =>
              String(completion["occurrence_key"] ?? "") === occurrenceKey,
          ) ??
          [...completions].sort((left, right) => {
            const leftAt = String(
              left["completed_at"] ?? left["created_at"] ?? "",
            );
            const rightAt = String(
              right["completed_at"] ?? right["created_at"] ?? "",
            );
            if (leftAt !== rightAt) return rightAt.localeCompare(leftAt);
            return String(right["created_at"] ?? "").localeCompare(
              String(left["created_at"] ?? ""),
            );
          })[0];
        retiredCompletions = chosen ? [chosen] : [];
        if (chosen) {
          this.softDeleteCompletion(String(chosen["id"]), id);
        }
      } else {
        for (const completion of completions) {
          this.softDeleteCompletion(String(completion["id"]), id);
        }
      }
      let restoreFields: Record<string, unknown> | null = null;
      if (recurring) {
        const timezone = this.timezone();
        const chosenStatus = chosen ? String(chosen["status"] ?? "") : "";
        const restored =
          this.reopenScheduleFromActivity(
            id,
            typeof row["completed_at"] === "string"
              ? row["completed_at"]
              : null,
            chosenStatus === "skipped" ? ["task.skip"] : ["task.complete"],
          ) ?? {};
        const chosenKey =
          chosen && typeof chosen["occurrence_key"] === "string"
            ? String(chosen["occurrence_key"])
            : null;
        const fallback = chosenKey
          ? this.restoredOccurrenceFromCompletionKey(row, chosenKey, timezone)
          : null;
        const hasRestored = (key: string) =>
          Object.prototype.hasOwnProperty.call(restored, key);
        const restoredNextAt = hasRestored("next_occurrence_at")
          ? (restored["next_occurrence_at"] ?? null)
          : (fallback?.next_occurrence_at ?? null);
        const restoredNextLocal = hasRestored("next_occurrence_local")
          ? (restored["next_occurrence_local"] ?? null)
          : (fallback?.next_occurrence_local ?? null);
        const restoredSeq = hasRestored("occurrence_seq")
          ? restored["occurrence_seq"]
          : (fallback?.occurrence_seq ?? Number(row["occurrence_seq"] ?? 0));
        const restoredRemindAt = hasRestored("remind_at")
          ? (restored["remind_at"] ?? null)
          : this.remindAtForRestoredOccurrence(
              row,
              typeof restoredNextAt === "string" ? restoredNextAt : null,
              typeof restoredNextLocal === "string" ? restoredNextLocal : null,
              timezone,
            );
        restoreFields = {
          next_occurrence_at: restoredNextAt,
          next_occurrence_local: restoredNextLocal,
          occurrence_seq:
            typeof restoredSeq === "number" && Number.isFinite(restoredSeq)
              ? restoredSeq
              : Number(row["occurrence_seq"] ?? 0),
          remind_at: restoredRemindAt,
          series_ended_at: hasRestored("series_ended_at")
            ? (restored["series_ended_at"] ?? null)
            : null,
          missed_count: hasRestored("missed_count")
            ? (restored["missed_count"] ?? row["missed_count"] ?? 0)
            : (row["missed_count"] ?? 0),
          snoozed_until: hasRestored("snoozed_until")
            ? (restored["snoozed_until"] ?? null)
            : (row["snoozed_until"] ?? null),
        };
      }
      this.updateTask(
        id,
        { status: "open", completedAt: null },
        expectedRev,
      );
      if (restoreFields) {
        updateTaskRow(this.db, id, restoreFields, {
          bumpRev: false,
          updatedAt: nowIso(),
        });
        this.cancelPendingDeliveries(id);
      }
    }
    const after = this.getTaskRow(id);
    if (!after) {
      throw new AgentError("write_failed", "Task was not persisted.", 500);
    }
    return { after: toTaskView(after), completions: retiredCompletions };
  }

  /** Restore a completion row captured by a reopen activity snapshot. */
  restoreCompletion(row: Record<string, unknown>, taskId: string): void {
    const id = row["id"];
    if (typeof id !== "string" || !id) {
      throw new AgentError(
        "invalid_snapshot",
        "Completion snapshot is missing an id.",
        400,
      );
    }
    const occurrenceKey = row["occurrence_key"];
    const status = row["status"];
    const source = row["source"];
    if (
      typeof occurrenceKey !== "string" ||
      (status !== "completed" && status !== "skipped" && status !== "missed") ||
      (source !== "user" && source !== "scheduler" && source !== "import")
    ) {
      throw new AgentError(
        "invalid_snapshot",
        "Completion snapshot is malformed.",
        400,
      );
    }
    this.db
      .prepare(
        `UPDATE task_completions
            SET deleted_at = NULL, completed_at = ?, source = ?, rev = rev + 1
          WHERE id = ? AND task_id = ? AND deleted_at IS NOT NULL`,
      )
      .run(
        typeof row["completed_at"] === "string" ? row["completed_at"] : null,
        source,
        id,
        taskId,
      );
  }

  completeTask(
    id: string,
    occurrenceKey?: string,
    expectedRev?: number,
  ): { before: TaskView; after: TaskView; completion: Record<string, unknown> | null } {
    const row = this.getTaskRow(id);
    this.assertWritable(row, id, expectedRev);
    if (row!.status !== "open") {
      throw new AgentError(
        "task_not_open",
        "Only an open task can be completed.",
        409,
      );
    }
    const now = nowIso();
    const key = this.occurrenceKeyFor(row!, occurrenceKey);
    const completion = this.insertCompletion(id, key, "completed", now);
    this.cancelPendingDeliveries(id);
    this.advanceRecurrence(row!, key, now, "complete");
    const after = this.getTaskRow(id);
    if (!after) throw new AgentError("write_failed", "Task was not persisted.", 500);
    return { before: toTaskView(row!), after: toTaskView(after), completion };
  }

  snoozeTask(
    id: string,
    until: string,
    expectedRev?: number,
  ): { before: TaskView; after: TaskView } {
    const row = this.getTaskRow(id);
    this.assertWritable(row, id, expectedRev);
    if (row!.status !== "open") {
      throw new AgentError(
        "task_not_open",
        "Only an open task can be snoozed.",
        409,
      );
    }
    if (!Number.isFinite(Date.parse(until)) || Date.parse(until) <= Date.now()) {
      throw new AgentError(
        "invalid_until",
        "Snooze until must be a future UTC instant.",
        400,
      );
    }
    // snoozed_until is internal bookkeeping, not a patchable field: write
    // it directly here (the dedicated snooze path) instead of routing it
    // through updateTask's patch map. assertWritable above already applied
    // the optimistic-rev check updateTask would have performed.
    updateTaskRow(
      this.db,
      id,
      { snoozed_until: until, reminder_disabled: 0 },
      { bumpRev: true, updatedAt: nowIso(), updatedBy: this.actor },
    );
    this.cancelPendingDeliveries(id);
    const after = this.getTaskRow(id);
    if (!after)
      throw new AgentError("write_failed", "Task was not persisted.", 500);
    return { before: toTaskView(row!), after: toTaskView(after) };
  }

  skipTask(
    id: string,
    occurrenceKey?: string,
    expectedRev?: number,
  ): { before: TaskView; after: TaskView; completion: Record<string, unknown> | null } {
    const row = this.getTaskRow(id);
    this.assertWritable(row, id, expectedRev);
    if (row!.status !== "open") {
      throw new AgentError(
        "task_not_open",
        "Only an open task can be skipped.",
        409,
      );
    }
    const now = nowIso();
    const key = this.occurrenceKeyFor(row!, occurrenceKey);
    const completion = this.insertCompletion(id, key, "skipped", now);
    this.cancelPendingDeliveries(id);
    this.advanceRecurrence(row!, key, now, "skip");
    const after = this.getTaskRow(id);
    if (!after) throw new AgentError("write_failed", "Task was not persisted.", 500);
    return { before: toTaskView(row!), after: toTaskView(after), completion };
  }

  private validateTaskFields(input: {
    allDay: boolean;
    dueAt: string | null;
    dueDate: string | null;
    rrule: string | null;
    dtstartLocal: string | null;
  }): void {
    if (input.allDay && input.dueAt != null && input.dueDate == null) {
      throw new AgentError(
        "invalid_task",
        "All-day tasks require dueDate; do not use a UTC-midnight dueAt.",
        400,
      );
    }
    if (input.rrule != null && input.dtstartLocal == null) {
      throw new AgentError(
        "invalid_recurrence",
        "A recurring task needs dtstartLocal.",
        400,
      );
    }
  }

  private timezoneFor(row: Record<string, unknown>): string {
    return String(row["timezone"] ?? this.timezone());
  }

  private firstOccurrenceFromValues(
    values: Record<string, unknown>,
    timezone: string,
  ): { nextAt: string | null; nextLocal: string; seq: number } | null {
    const input: RecurrenceInput = {
      rrule: String(values["rrule"]),
      dtstartLocal: String(values["dtstart_local"]),
      timezone,
      count:
        values["recurrence_count"] == null
          ? null
          : Number(values["recurrence_count"]),
      untilUtc: (values["recurrence_until_utc"] as string | null) ?? null,
      untilDate: (values["recurrence_until_date"] as string | null) ?? null,
      wkst: (values["wkst"] as string | null) ?? null,
      clampPolicy: values["clamp_policy"] === "last-day" ? "last-day" : "skip",
      allDay: values["all_day"] === 1 || values["all_day"] === true,
      reminderTimeLocal:
        (values["reminder_time_local"] as string | null) ?? null,
    };
    try {
      const first = generateOccurrences(input, { limit: 1 })[0];
      if (!first) return null;
      return {
        // Persist a real resolved instant for all-day boundaries so the
        // UTC scheduler can select them; the wall date stays the key.
        nextAt: first.instantIso,
        nextLocal: first.allDay ? first.local : first.wall,
        seq: first.index,
      };
    } catch {
      return null;
    }
  }

  private recomputeNextOccurrence(id: string): void {
    const row = this.getTaskRow(id);
    if (!row) return;
    if (!row["rrule"] || !row["dtstart_local"]) {
      updateTaskRow(
        this.db,
        id,
        {
          next_occurrence_at: null,
          next_occurrence_local: null,
          occurrence_seq: 0,
        },
        { bumpRev: false },
      );
      return;
    }
    const first = this.firstOccurrenceFromValues(row, this.timezoneFor(row));
    if (!first) {
      throw new AgentError(
        "invalid_recurrence",
        "That recurrence could not be parsed. Check the rule and start date.",
        400,
      );
    }
    updateTaskRow(
      this.db,
      id,
      {
        next_occurrence_at: first.nextAt,
        next_occurrence_local: first.nextLocal,
        occurrence_seq: first.seq,
      },
      { bumpRev: false },
    );
  }

  private assertWritable(
    row: TaskRow | null,
    id: string,
    expectedRev?: number,
  ): void {
    if (!row || row["deleted_at"] != null) {
      throw new AgentError("not_found", `Task ${id} was not found.`, 404);
    }
    if (expectedRev !== undefined && Number(row.rev) !== expectedRev) {
      throw new AgentError(
        "stale_revision",
        `Task ${id} changed (rev ${row.rev}, expected ${expectedRev}). Re-read it and try again.`,
        412,
      );
    }
  }

  private occurrenceKeyFor(
    row: TaskRow,
    explicit: string | undefined,
  ): string {
    if (explicit) return explicit;
    return defaultTaskOccurrenceKey(row, this.timezone());
  }

  private insertCompletion(
    taskId: string,
    occurrenceKey: string,
    status: "completed" | "skipped",
    now: string,
  ): Record<string, unknown> | null {
    const completion = insertTaskCompletion(this.db, {
      taskId,
      occurrenceKey,
      status,
      at: now,
      source: "user",
      now,
    });
    return completion as unknown as Record<string, unknown> | null;
  }

  /**
   * On a list move, keep recipients who still have access and skip only the
   * ones who lost it. The old implementation deleted every pending row, so a
   * move to a list the same people can read silently dropped their reminder.
   */
  private cancelLostAccessDeliveries(taskId: string): void {
    try {
      cancelPendingDeliveriesForTask(this.db, taskId);
    } catch {
      // Delivery lifecycle is best-effort from the agent boundary.
    }
  }

  private cancelPendingDeliveries(taskId: string): void {
    try {
      deletePendingDeliveriesForTask(this.db, taskId);
    } catch {
      // Delivery lifecycle is best-effort from the agent boundary.
    }
  }

  private recurrenceInput(
    row: TaskRow,
    fallbackTz: string,
  ): RecurrenceInput | null {
    if (!row["rrule"] || !row["dtstart_local"]) return null;
    return {
      rrule: String(row["rrule"]),
      dtstartLocal: String(row["dtstart_local"]),
      timezone: String(row["timezone"] ?? fallbackTz),
      count: row["recurrence_count"] == null ? null : Number(row["recurrence_count"]),
      untilUtc: (row["recurrence_until_utc"] as string | null) ?? null,
      untilDate: (row["recurrence_until_date"] as string | null) ?? null,
      wkst: (row["wkst"] as string | null) ?? null,
      clampPolicy: row["clamp_policy"] === "last-day" ? "last-day" : "skip",
      allDay: row["all_day"] === 1 || row["all_day"] === true,
      reminderTimeLocal: (row["reminder_time_local"] as string | null) ?? null,
    };
  }

  /**
   * Mirror M1 completion semantics: advance a recurring series (or end it),
   * and mark a one-shot skipped task cancelled. Callers own the transaction.
   */
  private advanceRecurrence(
    row: TaskRow,
    occurrenceKey: string,
    now: string,
    reason: "complete" | "skip",
  ): void {
    const userTz = this.timezone();
    const input = this.recurrenceInput(row, userTz);
    if (!input) {
      if (reason === "complete") {
        updateTaskRow(
          this.db,
          row.id,
          {
            status: "done",
            completed_at: now,
            remind_at: null,
            next_occurrence_at: null,
            next_occurrence_local: null,
            snoozed_until: null,
          },
          { bumpRev: true, updatedAt: now, updatedBy: this.actor },
        );
      } else {
        updateTaskRow(
          this.db,
          row.id,
          {
            status: "cancelled",
            remind_at: null,
            next_occurrence_at: null,
            next_occurrence_local: null,
            snoozed_until: null,
          },
          { bumpRev: true, updatedAt: now, updatedBy: this.actor },
        );
      }
      return;
    }
    let occurrenceInstant = occurrenceKey;
    try {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(occurrenceKey)) {
        const time = normalizeWallTime(
          (row["reminder_time_local"] as string | null) ?? "09:00:00",
        );
        occurrenceInstant = resolveWallTime(
          `${occurrenceKey}T${time}`,
          input.timezone,
        ).instantIso;
      }
      const mode =
        row["recurrence_mode"] === "completion" ? "completion" : "schedule";
      // Imported lazily to keep the pure recurrence helpers in one dependency.
      const next = nextOccurrenceForMode(input, {
        mode,
        occurrenceInstant,
        completedAt: now,
      });
      const rearm = rearmAfterAdvance({
        next,
        timezone: input.timezone,
        reminderTimeLocal: row["reminder_time_local"] as string | null,
        remindOffsetMinutes: row["remind_offset_minutes"] as number | null,
        hadReminderIntent: hasReminderIntent({
          remindAt: row["remind_at"] as string | null,
          remindOffsetMinutes: row["remind_offset_minutes"] as number | null,
          reminderTimeLocal: row["reminder_time_local"] as string | null,
        }),
      });
      if (!rearm.nextOccurrenceAt) {
        updateTaskRow(
          this.db,
          row.id,
          {
            status: "done",
            completed_at: now,
            series_ended_at: now,
            next_occurrence_at: null,
            next_occurrence_local: null,
            remind_at: null,
            snoozed_until: null,
          },
          { bumpRev: true, updatedAt: now, updatedBy: this.actor },
        );
        return;
      }
      updateTaskRow(
        this.db,
        row.id,
        {
          next_occurrence_at: rearm.nextOccurrenceAt,
          next_occurrence_local: rearm.nextOccurrenceLocal,
          remind_at: rearm.remindAt,
          occurrence_seq:
            rearm.occurrenceSeq ?? Number(row["occurrence_seq"] ?? 0),
          // A skip advances the series but is not a completion. REST skip only
          // sets completed_at when the series ends; preserve the last real
          // completion timestamp for an ongoing series.
          ...(reason === "complete" ? { completed_at: now } : {}),
          snoozed_until: null,
        },
        { bumpRev: true, updatedAt: now, updatedBy: this.actor },
      );
    } catch {
      // A stored rule that no longer parses must not strand completion; keep
      // the task open and let the user repair the recurrence.
      if (reason === "skip") {
        // no-op
      }
    }
  }

  softDeleteTask(id: string, expectedRev?: number): { before: TaskView; after: TaskView } {
    const row = this.getTaskRow(id);
    if (!row || row["deleted_at"] != null) {
      throw new AgentError("not_found", `Task ${id} was not found.`, 404);
    }
    if (expectedRev !== undefined && Number(row.rev) !== expectedRev) {
      throw new AgentError(
        "stale_revision",
        `Task ${id} changed (rev ${row.rev}, expected ${expectedRev}). Re-read it and try again.`,
        412,
      );
    }
    const now = nowIso();
    softDeleteTaskRow(this.db, id, {
      deletedAt: now,
      updatedAt: now,
      updatedBy: this.actor,
    });
    this.cancelPendingDeliveries(id);
    const after = this.getTaskRow(id);
    if (!after) throw new AgentError("write_failed", "Task was not persisted.", 500);
    return { before: toTaskView(row), after: toTaskView(after) };
  }

  /**
   * Undo helper: write a prior row back through a fixed column allowlist.
   * `id`, ownership and clock columns are never taken from the snapshot: the
   * row id is only a validated WHERE key and rev/updated_at are bumped by
   * undo itself. Unknown keys are rejected with a typed error rather than
   * interpolated into SQL.
   *
   * Two undo uses share this helper and must not be conflated:
   * - Update undo (default): the target must still be live. Writing a prior
   *   snapshot into a trashed row would silently resurrect it, so a trashed
   *   target fails with `already_deleted` (409) — the task must be restored
   *   from trash first.
   * - Delete undo (`options.allowDeleted`): the activity row being undone
   *   soft-deleted the task, so the trashed row IS the expected after state.
   *   Resurrect it (`deleted_at = NULL`) with the pre-delete snapshot fields.
   *   This path requires the current rev to still match the delete's after
   *   snapshot (`expectedAfterRev`, the assertAfterRevision equivalent the
   *   domain undo delete path uses): an intervening restore/edit/re-delete
   *   bumps rev past it and must not be clobbered. Only the delete-undo
   *   call sites in proposals.ts may pass `allowDeleted`.
   */
  restoreTaskRow(
    row: Record<string, unknown>,
    expectedId?: string,
    options: { allowDeleted?: boolean; expectedAfterRev?: number } = {},
  ): void {
    const id = row["id"];
    if (typeof id !== "string" || id.length === 0 || id.length > 64) {
      throw new AgentError(
        "invalid_snapshot",
        "Undo snapshot is missing a valid task id.",
        400,
      );
    }
    if (expectedId !== undefined && id !== expectedId) {
      throw new AgentError(
        "invalid_snapshot",
        "Undo snapshot points at a different task than the activity row.",
        400,
      );
    }
    const access = this.accessClause("t");
    const accessible = this.db
      .prepare(
        `SELECT t.deleted_at AS deleted_at, t.rev AS rev FROM tasks t WHERE t.id = ? AND ${access.sql}`,
      )
      .get(id, ...access.args) as
      | { deleted_at: string | null; rev: number }
      | undefined;
    if (!accessible) {
      throw new AgentError(
        "not_found",
        `Task ${id} was not found.`,
        404,
      );
    }
    // Parity with domain undo: an update/completion undo must not write a
    // snapshot into a trashed row (the snapshot's deleted_at would silently
    // resurrect it). Restore the task from trash first. Delete undo is the
    // one exception: there the trashed row is the row being undone, so the
    // caller opts in explicitly and the resurrection is rev-guarded below.
    if (accessible.deleted_at != null && !options.allowDeleted) {
      throw new AgentError(
        "already_deleted",
        "Row is deleted; restore it from trash before undoing the update.",
        409,
      );
    }
    if (
      options.allowDeleted &&
      options.expectedAfterRev !== undefined &&
      Number.isFinite(options.expectedAfterRev) &&
      Number(accessible.rev) !== options.expectedAfterRev
    ) {
      throw new AgentError(
        "undo_conflict",
        "That item changed after the agent write; nothing was undone.",
        409,
      );
    }
    // Do not restore a snapshot into a list the actor can no longer access.
    // The current row check above only covers the task's present location.
    const targetListId = row["list_id"];
    if (typeof targetListId === "string" && targetListId) {
      const actorId = this.getUser().id;
      const listAccessible = this.db
        .prepare(
          `SELECT 1 AS ok FROM lists l
            WHERE l.id = ? AND l.deleted_at IS NULL
              AND (l.user_id = ? OR EXISTS (
                SELECT 1 FROM list_members lm
                 WHERE lm.list_id = l.id AND lm.user_id = ?
              ))`,
        )
        .get(targetListId, actorId, actorId) as { ok: number } | undefined;
      if (!listAccessible) {
        throw new AgentError(
          "undo_conflict",
          "That undo would restore the task into a list you can no longer access.",
          409,
        );
      }
    }
    const columns: string[] = [];
    for (const column of Object.keys(row)) {
      if (TASK_PROTECTED_UNDO_COLUMNS.has(column)) continue;
      // SQLite-generated view columns may appear in SELECT * snapshots.
      if (column === "sort_day_key" || column === "sort_ts") continue;
      if (
        !TASK_UNDO_WRITABLE_COLUMNS.has(column) ||
        !SAFE_COLUMN_RE.test(column)
      ) {
        throw new AgentError(
          "invalid_snapshot",
          `Undo snapshot contains a non-undoable task column: ${column.slice(0, 64)}.`,
          400,
        );
      }
      columns.push(column);
    }
    const restorable: Record<string, unknown> = {};
    for (const column of columns) restorable[column] = row[column] ?? null;
    if (options.allowDeleted) {
      // Delete undo resurrects: the pre-delete snapshot is a live row, so
      // clear deleted_at explicitly even when a minimal snapshot omits it.
      restorable["deleted_at"] = null;
    }
    restoreTaskRowFields(this.db, id, restorable, nowIso());
  }

  softDeleteCompletion(id: string, expectedTaskId?: string): void {
    if (typeof id !== "string" || id.length === 0 || id.length > 64) {
      throw new AgentError(
        "invalid_snapshot",
        "Undo snapshot is missing a valid completion id.",
        400,
      );
    }
    const access = this.accessClause("t");
    const accessible = this.db
      .prepare(
        `SELECT 1 AS ok FROM task_completions c
           JOIN tasks t ON t.id = c.task_id
          WHERE c.id = ?${expectedTaskId === undefined ? "" : " AND c.task_id = ?"}
            AND ${access.sql}`,
      )
      .get(
        id,
        ...(expectedTaskId === undefined ? [] : [expectedTaskId]),
        ...access.args,
      ) as { ok: number } | undefined;
    if (!accessible) {
      throw new AgentError(
        "not_found",
        `Completion ${id} was not found.`,
        404,
      );
    }
    softDeleteTaskCompletion(this.db, id, nowIso(), expectedTaskId);
  }

  insertActivity(entry: ActivityWrite & { actor: string; actorId: string }): number {
    return recordActivity(this.db, {
      batchId: entry.batchId ?? null,
      opId: entry.opId ?? null,
      actor: entry.actor,
      actorId: entry.actorId,
      // Scope every agent write to the store's principal so immediate batch
      // undo can prove ownership without trusting a caller-supplied batch id.
      userId: this.getUser().id,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      before: entry.before,
      after: entry.after,
      summary: entry.summary,
    });
  }

  /**
   * Activity rows for one batch, limited to a single account. An unscoped or
   * foreign batch returns no rows, so undo fails closed with 404 instead of
   * revealing that another account's batch exists.
   */
  activityForBatch(
    batchId: string,
    userId?: string,
  ): Array<Record<string, unknown>> {
    return this.db
      .prepare(
        "SELECT * FROM activity WHERE batch_id = ? AND user_id = ? ORDER BY seq ASC",
      )
      .all(batchId, userId ?? this.getUser().id) as Array<
      Record<string, unknown>
    >;
  }

  /**
   * One activity row by seq, scoped to the store's user by default (the
   * sole production caller, `undoProposal`, reads the anchor row of a
   * proposal already fetched through this user-scoped store). A foreign
   * seq returns null instead of leaking another account's batch id.
   */
  activitySeq(
    seq: number,
    userId: string = this.getUser().id,
  ): Record<string, unknown> | null {
    return (
      (this.db
        .prepare("SELECT * FROM activity WHERE seq = ? AND user_id = ?")
        .get(seq, userId) as Record<string, unknown> | undefined) ?? null
    );
  }

  // -------------------------------------------------------------------------
  // conversations / messages
  // -------------------------------------------------------------------------

  createProposal(input: {
    conversationId: string | null;
    summary: string;
    operations: ProposalOperation[];
    baseRev: number;
    expiresAt: string;
  }): ProposalRecord {
    const id = newId();
    const now = nowIso();
    const payloadHash = hashPayload(input.operations);
    const userId = this.getUser().id;
    this.db
      .prepare(
        `INSERT INTO proposals
           (id, user_id, conversation_id, summary, operations_json, base_rev,
            payload_hash, expires_at, status, rev, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?)`,
      )
      .run(
        id,
        userId,
        input.conversationId,
        input.summary,
        JSON.stringify(input.operations),
        input.baseRev,
        payloadHash,
        input.expiresAt,
        now,
        now,
      );
    const row = this.getProposalRow(id);
    if (!row) throw new AgentError("write_failed", "Proposal was not persisted.", 500);
    return toProposal(row);
  }

  getProposalRow(id: string): Record<string, unknown> | null {
    return (
      (this.db
        .prepare(
          `SELECT * FROM proposals
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
        )
        .get(id, this.getUser().id) as Record<string, unknown> | undefined) ??
      null
    );
  }

  getProposal(id: string): ProposalRecord | null {
    const row = this.getProposalRow(id);
    return row ? toProposal(row) : null;
  }

  listProposals(opts: { status?: string; conversationId?: string; limit?: number } = {}): ProposalRecord[] {
    const where = ["deleted_at IS NULL", "user_id = ?"];
    const args: unknown[] = [this.getUser().id];
    if (opts.status) {
      where.push("status = ?");
      args.push(opts.status);
    }
    if (opts.conversationId) {
      where.push("conversation_id = ?");
      args.push(opts.conversationId);
    }
    const limit = Math.min(100, Math.max(1, opts.limit ?? 20));
    const rows = this.db
      .prepare(
        `SELECT * FROM proposals WHERE ${where.join(" AND ")}
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map(toProposal);
  }

  pendingProposalOperations(conversationId: string | null): number {
    const userId = this.getUser().id;
    const now = nowIso();
    if (!conversationId) {
      const row = this.db
        .prepare(
          `SELECT operations_json FROM proposals
            WHERE user_id = ? AND status = 'pending' AND deleted_at IS NULL
              AND (expires_at IS NULL OR expires_at = '' OR expires_at > ?)`,
        )
        .all(userId, now) as Array<{ operations_json: string }>;
      return row.reduce((sum, item) => sum + jsonLength(item.operations_json), 0);
    }
    const rows = this.db
      .prepare(
        `SELECT operations_json FROM proposals
          WHERE user_id = ? AND conversation_id = ?
            AND status = 'pending' AND deleted_at IS NULL
            AND (expires_at IS NULL OR expires_at = '' OR expires_at > ?)`,
      )
      .all(userId, conversationId, now) as Array<{ operations_json: string }>;
    return rows.reduce((sum, item) => sum + jsonLength(item.operations_json), 0);
  }

  expireProposals(): number {
    const now = nowIso();
    const result = this.db
      .prepare(
        "UPDATE proposals SET status = 'expired', rev = rev + 1, updated_at = ? WHERE user_id = ? AND status = 'pending' AND expires_at <= ?",
      )
      .run(now, this.getUser().id, now);
    return result.changes;
  }

  markProposal(
    id: string,
    status: "applied" | "dismissed" | "expired",
    appliedRev?: number | null,
    appliedActivityId?: number | null,
  ): void {
    this.db
      .prepare(
        `UPDATE proposals SET status = ?, applied_rev = COALESCE(?, applied_rev),
           applied_activity_id = COALESCE(?, applied_activity_id),
           rev = rev + 1, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      )
      .run(
        status,
        appliedRev ?? null,
        appliedActivityId ?? null,
        nowIso(),
        id,
        this.getUser().id,
      );
  }
}

function jsonLength(value: string): number {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

export function parseOperations(value: string): ProposalOperation[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? (parsed as ProposalOperation[]) : [];
  } catch {
    return [];
  }
}

export function toProposal(row: Record<string, unknown>): ProposalRecord {
  const operations = parseOperations(String(row["operations_json"] ?? "[]"));
  return {
    id: String(row["id"]),
    userId: (row["user_id"] as string | null | undefined) ?? null,
    conversationId:
      (row["conversation_id"] as string | null | undefined) ?? null,
    summary: String(row["summary"] ?? ""),
    operations,
    baseRev: row["base_rev"] == null ? null : Number(row["base_rev"]),
    payloadHash: String(row["payload_hash"] ?? ""),
    expiresAt: String(row["expires_at"] ?? ""),
    status: String(row["status"] ?? "pending") as ProposalRecord["status"],
    appliedRev: row["applied_rev"] == null ? null : Number(row["applied_rev"]),
    appliedActivityId:
      row["applied_activity_id"] == null
        ? null
        : Number(row["applied_activity_id"]),
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
    rev: Number(row["rev"] ?? 1),
    preview: [],
  };
}
