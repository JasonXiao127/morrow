/**
 * Morrow SQLite schema (§3).
 *
 * Conventions:
 *  - UUIDv7 text ids.
 *  - UTC ISO timestamps with fixed milliseconds.
 *  - Floating local wall times (`YYYY-MM-DDTHH:mm:ss`) or dates (`YYYY-MM-DD`).
 *  - Soft delete + `rev` on mutable tables.
 *  - Fractional `sort_key` for manual order.
 *
 * Important compatibility note: the app-server auth skeleton uses raw SQL and
 * expects `users.username`, `sessions.step_up_at`, `settings.value`, and the
 * singleton `scheduler_state.id = 1`. Those names are preserved here.
 */
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// ---------------------------------------------------------------------------
// users / sessions
// ---------------------------------------------------------------------------

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    username: text("username").notNull().default("owner"),
    passwordHash: text("password_hash").notNull(),
    /** Workspace role: `owner` can administer global settings; `member` cannot. */
    role: text("role").notNull().default("member"),
    timezone: text("timezone").notNull().default("UTC"),
    locale: text("locale"),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    uniqueIndex("users_username_unique").on(t.username),
    check("users_rev_check", sql`${t.rev} >= 1`),
    // Inline (unnamed) in migration 0006; restated here so schema.ts is the
    // complete declaration the parity test compares by normalized body.
    check("users_role_check", sql`${t.role} in ('owner','member')`),
  ],
);

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    userAgent: text("user_agent"),
    ip: text("ip"),
    stepUpAt: text("step_up_at"),
    createdAt: text("created_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    absoluteExpiresAt: text("absolute_expires_at").notNull(),
    revokedAt: text("revoked_at"),
    rev: integer("rev").notNull().default(1),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    uniqueIndex("sessions_token_hash_unique").on(t.tokenHash),
    index("sessions_user_id_idx").on(t.userId),
    index("sessions_expires_at_idx").on(t.expiresAt),
  ],
);

// ---------------------------------------------------------------------------
// lists / tasks
// ---------------------------------------------------------------------------

export const lists = sqliteTable(
  "lists",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    color: text("color"),
    icon: text("icon"),
    sortKey: text("sort_key").notNull().default(""),
    isInbox: integer("is_inbox", { mode: "boolean" }).notNull().default(false),
    /**
     * v1.1 list presentation. `tasks` is a normal reminder list; `checklist`
     * renders compact rows with a checked accordion and clear-checked action.
     */
    mode: text("mode", { enum: ["tasks", "checklist"] })
      .notNull()
      .default("tasks"),
    /** Pinned lists appear in the desktop utility rail. */
    pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
    /** Nullable manual position among pinned lists; null sorts by name. */
    pinnedOrder: integer("pinned_order"),
    /** Optional list-level scratchpad shown above the task rows. */
    headerNote: text("header_note"),
    headerNoteCollapsed: integer("header_note_collapsed", {
      mode: "boolean",
    })
      .notNull()
      .default(false),
    caldavSlug: text("caldav_slug"),
    createdBy: text("created_by"),
    updatedBy: text("updated_by"),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    index("lists_user_sort_idx").on(t.userId, t.sortKey),
    index("lists_user_pinned_idx")
      .on(t.userId, t.pinned)
      .where(sql`${t.deletedAt} is null`),
    // Exactly one active Inbox per user. Partial so soft-deleted rows and
    // ordinary lists never collide.
    uniqueIndex("lists_user_inbox_unique")
      .on(t.userId)
      .where(sql`${t.isInbox} = 1 and ${t.deletedAt} is null`),
    uniqueIndex("lists_user_caldav_slug_unique")
      .on(t.userId, t.caldavSlug)
      .where(sql`${t.caldavSlug} is not null and ${t.deletedAt} is null`),
    check("lists_rev_check", sql`${t.rev} >= 1`),
    // Inline (unnamed) in migration 0026; restated here so schema.ts is the
    // complete declaration the parity test compares by normalized body.
    check("lists_mode_check", sql`${t.mode} in ('tasks','checklist')`),
  ],
);

export const listMembers = sqliteTable(
  "list_members",
  {
    listId: text("list_id")
      .notNull()
      .references(() => lists.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.listId, t.userId] }),
    index("list_members_user_idx").on(t.userId),
    index("list_members_list_idx").on(t.listId),
  ],
);

/**
 * One free-form note per account per wall date (`YYYY-MM-DD`). Empty notes are
 * deleted by the API, so a row always carries visible content. The composite
 * primary key makes the scratchpad autosave a single upsert.
 */
export const dailyNotes = sqliteTable(
  "daily_notes",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    content: text("content").notNull().default(""),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.date] }),
    check("daily_notes_rev_check", sql`${t.rev} >= 1`),
  ],
);

export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    listId: text("list_id").references(() => lists.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    notes: text("notes"),
    /**
     * CalDAV VTODO identity (Round 4). Client-chosen and stable across
     * updates; null means the legacy `<id>@morrow` fallback. Unique per user
     * among live rows, never globally.
     */
    icalUid: text("ical_uid"),
    /** Relative resource path inside the single `morrow` collection. */
    caldavHref: text("caldav_href"),
    /**
     * iCalendar SEQUENCE (RFC 5545). Starts at 0 and is owned by the CalDAV
     * client; `rev` stays the server ETag revision and must not stand in for
     * it. The two diverged once an in-app edit bumped `rev` without a client
     * SEQUENCE bump.
     */
    icalSequence: integer("ical_sequence").notNull().default(0),
    status: text("status").notNull().default("open"),
    priority: integer("priority").notNull().default(0),
    dueAt: text("due_at"),
    dueDate: text("due_date"),
    allDay: integer("all_day", { mode: "boolean" }).notNull().default(false),
    timezone: text("timezone"),
    remindAt: text("remind_at"),
    reminderDisabled: integer("reminder_disabled", { mode: "boolean" })
      .notNull()
      .default(false),
    reminderTimeLocal: text("reminder_time_local"),
    remindOffsetMinutes: integer("remind_offset_minutes"),
    snoozedUntil: text("snoozed_until"),
    dtstartLocal: text("dtstart_local"),
    nextOccurrenceAt: text("next_occurrence_at"),
    nextOccurrenceLocal: text("next_occurrence_local"),
    occurrenceSeq: integer("occurrence_seq").notNull().default(0),
    rrule: text("rrule"),
    recurrenceUntilUtc: text("recurrence_until_utc"),
    recurrenceUntilDate: text("recurrence_until_date"),
    recurrenceCount: integer("recurrence_count"),
    wkst: text("wkst"),
    recurrenceMode: text("recurrence_mode").notNull().default("schedule"),
    clampPolicy: text("clamp_policy").notNull().default("skip"),
    seriesEndedAt: text("series_ended_at"),
    missedCount: integer("missed_count").notNull().default(0),
    completedAt: text("completed_at"),
    sortKey: text("sort_key").notNull().default(""),
    /**
     * Phase 4 derived view columns. SQLite evaluates these on read from the
     * scheduling columns, so every writer (REST, CalDAV, scheduler, agent,
     * backup restore, seed scripts) is consistent without extra triggers.
     *
     * `sort_day_key` is the wall-date key for all-day and date-only tasks;
     * null means the row is ordered by an instant instead. `sort_ts` is the
     * ordering instant in epoch milliseconds, or a large sentinel when the
     * task has no date at all (so NULL-like rows sort last).
     */
    sortDayKey: text("sort_day_key").generatedAlwaysAs(sql`CASE
      WHEN all_day = 1 AND rrule IS NOT NULL AND next_occurrence_local IS NOT NULL
        THEN substr(next_occurrence_local, 1, 10)
      WHEN all_day = 1 AND due_date IS NOT NULL
        THEN substr(due_date, 1, 10)
      WHEN next_occurrence_at IS NULL AND due_at IS NULL AND due_date IS NOT NULL
        THEN substr(due_date, 1, 10)
      ELSE NULL
    END`),
    sortTs: integer("sort_ts").generatedAlwaysAs(sql`CASE
      WHEN all_day = 1 AND rrule IS NOT NULL AND next_occurrence_local IS NOT NULL
        AND unixepoch(substr(next_occurrence_local, 1, 10) || 'T00:00:00Z', 'subsec') IS NOT NULL
        THEN CAST(unixepoch(substr(next_occurrence_local, 1, 10) || 'T00:00:00Z', 'subsec') * 1000 AS INTEGER)
      WHEN next_occurrence_at IS NOT NULL AND unixepoch(next_occurrence_at, 'subsec') IS NOT NULL
        THEN CAST(unixepoch(next_occurrence_at, 'subsec') * 1000 AS INTEGER)
      WHEN due_at IS NOT NULL AND unixepoch(due_at, 'subsec') IS NOT NULL
        THEN CAST(unixepoch(due_at, 'subsec') * 1000 AS INTEGER)
      WHEN due_date IS NOT NULL AND unixepoch(substr(due_date, 1, 10) || 'T00:00:00Z', 'subsec') IS NOT NULL
        THEN CAST(unixepoch(substr(due_date, 1, 10) || 'T00:00:00Z', 'subsec') * 1000 AS INTEGER)
      ELSE 8000000000000000
    END`),
    createdBy: text("created_by"),
    updatedBy: text("updated_by"),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    index("tasks_user_status_idx").on(t.userId, t.status, t.deletedAt),
    index("tasks_next_occurrence_idx").on(t.nextOccurrenceAt),
    index("tasks_remind_at_idx").on(t.remindAt),
    index("tasks_list_sort_idx").on(t.listId, t.sortKey),
    index("tasks_view_sort_idx")
      .on(t.sortTs, sql`${t.title} COLLATE NOCASE`, t.id)
      .where(sql`${t.deletedAt} is null`),
    index("tasks_due_at_idx").on(t.dueAt),
    index("tasks_updated_at_idx").on(t.updatedAt),
    // Scheduler due-scan coverage. The all-day/legacy-rrule fallbacks are
    // wall-date columns, and the 15s `selectDueTasks` OR-query needs every
    // branch to be indexable or SQLite falls back to a full table scan.
    index("tasks_snoozed_until_idx")
      .on(t.snoozedUntil)
      .where(sql`${t.deletedAt} is null and ${t.status} = 'open' and ${t.snoozedUntil} is not null`),
    index("tasks_due_date_idx")
      .on(t.dueDate)
      .where(sql`${t.deletedAt} is null and ${t.status} = 'open' and ${t.allDay} = 1 and ${t.dueDate} is not null`),
    index("tasks_next_occurrence_local_idx")
      .on(t.nextOccurrenceLocal)
      .where(sql`${t.deletedAt} is null and ${t.status} = 'open' and ${t.rrule} is not null and ${t.nextOccurrenceAt} is null and ${t.nextOccurrenceLocal} is not null`),
    // UID and resource path are unique per CalDAV collection, not across the
    // whole account: list id for listed tasks, user id for unlisted/inbox
    // tasks. Partial indexes let a deleted task's identity be reused.
    uniqueIndex("tasks_collection_ical_uid_unique")
      .on(sql`COALESCE(${t.listId}, ${t.userId})`, t.icalUid)
      .where(sql`${t.icalUid} is not null and ${t.deletedAt} is null`),
    uniqueIndex("tasks_collection_caldav_href_unique")
      .on(sql`COALESCE(${t.listId}, ${t.userId})`, t.caldavHref)
      .where(sql`${t.caldavHref} is not null and ${t.deletedAt} is null`),
    check(
      "tasks_status_check",
      sql`${t.status} in ('open','done','cancelled')`,
    ),
    check("tasks_priority_check", sql`${t.priority} between 0 and 4`),
    check(
      "tasks_recurrence_mode_check",
      sql`${t.recurrenceMode} in ('schedule','completion')`,
    ),
    check(
      "tasks_clamp_policy_check",
      sql`${t.clampPolicy} in ('skip','last-day')`,
    ),
    check("tasks_occurrence_seq_check", sql`${t.occurrenceSeq} >= 0`),
    check("tasks_missed_count_check", sql`${t.missedCount} >= 0`),
    check("tasks_rev_check", sql`${t.rev} >= 1`),
    check(
      "tasks_recurrence_count_check",
      sql`${t.recurrenceCount} is null or ${t.recurrenceCount} > 0`,
    ),
    check(
      "tasks_count_until_exclusive_check",
      sql`${t.recurrenceCount} is null or (${t.recurrenceUntilUtc} is null and ${t.recurrenceUntilDate} is null)`,
    ),
  ],
);

export const taskCompletions = sqliteTable(
  "task_completions",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    occurrenceKey: text("occurrence_key").notNull(),
    status: text("status").notNull(),
    completedAt: text("completed_at"),
    source: text("source").notNull().default("user"),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    uniqueIndex("task_completions_task_occurrence_unique")
      .on(t.taskId, t.occurrenceKey)
      .where(sql`${t.deletedAt} is null`),
    index("task_completions_task_idx").on(t.taskId),
    check(
      "task_completions_status_check",
      sql`${t.status} in ('completed','missed','skipped')`,
    ),
    check(
      "task_completions_source_check",
      sql`${t.source} in ('user','scheduler','import')`,
    ),
    check("task_completions_rev_check", sql`${t.rev} >= 1`),
  ],
);

// ---------------------------------------------------------------------------
// tags / subtasks / attachments / capture tokens
// ---------------------------------------------------------------------------

export const tags = sqliteTable(
  "tags",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    color: text("color"),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    uniqueIndex("tags_user_name_unique")
      .on(t.userId, sql`lower(${t.name})`)
      .where(sql`${t.deletedAt} is null`),
    index("tags_user_idx").on(t.userId),
    check("tags_rev_check", sql`${t.rev} >= 1`),
  ],
);

export const taskTags = sqliteTable(
  "task_tags",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    tagId: text("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.tagId] }),
    index("task_tags_tag_idx").on(t.tagId),
  ],
);

/**
 * CalDAV sync journal. Rows are written by SQLite triggers in migration 0008
 * so scheduler, undo, MCP, REST, and CalDAV writes are all covered. The table
 * is deliberately excluded from backups; a restore rotates the token epoch.
 */
export const caldavChanges = sqliteTable(
  "caldav_changes",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    collection: text("collection").notNull().default("morrow"),
    userId: text("user_id").notNull(),
    taskId: text("task_id").notNull(),
    href: text("href").notNull(),
    changeType: text("change_type").notNull(),
    /** Set for a per-occurrence exception resource rather than a base task. */
    exceptionId: text("exception_id"),
    changedAt: text("changed_at").notNull(),
  },
  (t) => [
    index("caldav_changes_user_seq_idx").on(t.userId, t.collection, t.seq),
    index("caldav_changes_collection_seq_idx").on(t.collection, t.seq),
    index("caldav_changes_task_idx").on(t.taskId),
    check(
      "caldav_changes_change_type_check",
      sql`${t.changeType} in ('create','update','delete')`,
    ),
  ],
);

export const subtasks = sqliteTable(
  "subtasks",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    done: integer("done", { mode: "boolean" }).notNull().default(false),
    sortKey: text("sort_key").notNull().default(""),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    index("subtasks_task_sort_idx").on(t.taskId, t.sortKey),
    check("subtasks_done_check", sql`${t.done} in (0,1)`),
    check("subtasks_rev_check", sql`${t.rev} >= 1`),
  ],
);

export const taskRecurrenceExceptions = sqliteTable(
  "task_recurrence_exceptions",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Canonical identity: YYYY-MM-DD for all-day, UTC ISO for timed. */
    recurrenceId: text("recurrence_id").notNull(),
    caldavHref: text("caldav_href").notNull(),
    icalSequence: integer("ical_sequence").notNull().default(0),
    patchJson: text("patch_json").notNull().default("{}"),
    status: text("status"),
    completedAt: text("completed_at"),
    icalExtraJson: text("ical_extra_json"),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    uniqueIndex("task_recurrence_exceptions_task_recurrence_unique")
      .on(t.taskId, t.recurrenceId)
      .where(sql`${t.deletedAt} is null`),
    uniqueIndex("task_recurrence_exceptions_task_href_unique")
      .on(t.taskId, t.caldavHref)
      .where(sql`${t.deletedAt} is null`),
    index("task_recurrence_exceptions_task_idx").on(t.taskId),
    check(
      "task_recurrence_exceptions_status_check",
      sql`${t.status} is null or ${t.status} in ('open','done','cancelled')`,
    ),
    check(
      "task_recurrence_exceptions_rev_check",
      sql`${t.rev} >= 1`,
    ),
  ],
);

export const attachments = sqliteTable(
  "attachments",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    bytes: integer("bytes").notNull(),
    sha256: text("sha256").notNull(),
    storagePath: text("storage_path").notNull(),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    index("attachments_task_idx").on(t.taskId),
    check("attachments_bytes_check", sql`${t.bytes} >= 0`),
    check("attachments_rev_check", sql`${t.rev} >= 1`),
  ],
);

export const captureTokens = sqliteTable(
  "capture_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Capture/email tokens and CalDAV credentials are not interchangeable. */
    kind: text("kind").notNull().default("capture"),
    tokenHash: text("token_hash").notNull(),
    lastUsedAt: text("last_used_at"),
    expiresAt: text("expires_at"),
    createdAt: text("created_at").notNull(),
    revokedAt: text("revoked_at"),
  },
  (t) => [
    uniqueIndex("capture_tokens_hash_unique").on(t.tokenHash),
    index("capture_tokens_user_idx").on(t.userId),
    index("capture_tokens_kind_idx").on(t.userId, t.kind),
    // Inline (unnamed) in migration 0006; restated here so schema.ts is the
    // complete declaration the parity test compares by normalized body.
    check(
      "capture_tokens_kind_check",
      sql`${t.kind} in ('capture','caldav')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// MCP bearer tokens (owner-only, hashes at rest)
// ---------------------------------------------------------------------------

export const mcpTokens = sqliteTable(
  "mcp_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    scopes: text("scopes").notNull().default("[]"),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at"),
    lastUsedAt: text("last_used_at"),
    revokedAt: text("revoked_at"),
  },
  (t) => [
    uniqueIndex("mcp_tokens_hash_unique").on(t.tokenHash),
    index("mcp_tokens_user_idx").on(t.userId),
  ],
);

// ---------------------------------------------------------------------------
// offline idempotency
// ---------------------------------------------------------------------------

export const operations = sqliteTable("operations", {
  opId: text("op_id").primaryKey(),
  kind: text("kind").notNull(),
  entityId: text("entity_id"),
  baseRev: integer("base_rev"),
  payloadHash: text("payload_hash"),
  resultJson: text("result_json").notNull(),
  createdAt: text("created_at").notNull(),
});

// ---------------------------------------------------------------------------
// push / delivery
// ---------------------------------------------------------------------------

export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    endpointHash: text("endpoint_hash").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    deviceLabel: text("device_label"),
    platform: text("platform"),
    vapidKeyId: text("vapid_key_id"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    failCount: integer("fail_count").notNull().default(0),
    lastSuccessAt: text("last_success_at"),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    uniqueIndex("push_subscriptions_endpoint_hash_unique").on(t.endpointHash),
    index("push_subscriptions_user_idx").on(t.userId),
    check("push_subscriptions_fail_count_check", sql`${t.failCount} >= 0`),
  ],
);

/**
 * Pluggable external notification channels (ntfy + generic webhook). Owned
 * per account. `secret_value` is write-only: never returned by the API, never
 * logged, and the whole table is excluded from JSON backups (alongside
 * push_subscriptions). `privacy_mode` sends content-free payloads.
 */
export const notificationTargets = sqliteTable(
  "notification_targets",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    label: text("label").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    privacyMode: integer("privacy_mode", { mode: "boolean" })
      .notNull()
      .default(false),
    configJson: text("config_json").notNull(),
    secretValue: text("secret_value"),
    failCount: integer("fail_count").notNull().default(0),
    lastStatus: text("last_status"),
    lastError: text("last_error"),
    lastSuccessAt: text("last_success_at"),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    index("notification_targets_user_idx").on(t.userId),
    check(
      "notification_targets_kind_check",
      sql`${t.kind} in ('ntfy','webhook')`,
    ),
    check(
      "notification_targets_fail_count_check",
      sql`${t.failCount} >= 0`,
    ),
    check("notification_targets_rev_check", sql`${t.rev} >= 1`),
  ],
);

export const deliveries = sqliteTable(
  "deliveries",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    occurrenceKey: text("occurrence_key").notNull(),
    kind: text("kind").notNull(),
    channel: text("channel").notNull(),
    subscriptionId: text("subscription_id").notNull().default(""),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: text("next_attempt_at"),
    leaseUntil: text("lease_until"),
    claimToken: text("claim_token"),
    lastStatus: text("last_status"),
    lastError: text("last_error"),
    sentAt: text("sent_at"),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    uniqueIndex("deliveries_dedupe_unique").on(
      t.taskId,
      t.occurrenceKey,
      t.kind,
      t.channel,
      t.subscriptionId,
    ),
    index("deliveries_due_idx").on(t.status, t.nextAttemptAt),
    index("deliveries_lease_idx").on(t.status, t.leaseUntil),
    index("deliveries_task_idx").on(t.taskId),
    check(
      "deliveries_kind_check",
      sql`${t.kind} in ('reminder','digest','test')`,
    ),
    check(
      "deliveries_channel_check",
      sql`${t.channel} in ('webpush','ntfy','webhook')`,
    ),
    check(
      "deliveries_status_check",
      sql`${t.status} in ('pending','retry','sending','sent','failed','dead','skipped')`,
    ),
    check("deliveries_attempts_check", sql`${t.attempts} >= 0`),
  ],
);

// ---------------------------------------------------------------------------
// agent conversations / messages (legacy; retained for upgrade compatibility)
// and proposals
// ---------------------------------------------------------------------------

export const agentConversations = sqliteTable(
  "agent_conversations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    opencodeSessionId: text("opencode_session_id"),
    title: text("title"),
    status: text("status").notNull().default("active"),
    lastMessageAt: text("last_message_at"),
    lastErrorCode: text("last_error_code"),
    lastErrorMessage: text("last_error_message"),
    lastErrorAt: text("last_error_at"),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    uniqueIndex("agent_conversations_opencode_session_unique")
      .on(t.opencodeSessionId)
      .where(sql`${t.opencodeSessionId} is not null`),
    index("agent_conversations_user_updated_idx").on(t.userId, t.updatedAt),
    check(
      "agent_conversations_status_check",
      sql`${t.status} in ('active','archived')`,
    ),
  ],
);

export const agentMessages = sqliteTable(
  "agent_messages",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => agentConversations.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    content: text("content").notNull(),
    partsJson: text("parts_json"),
    opencodeMessageId: text("opencode_message_id"),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    index("agent_messages_conversation_created_idx").on(
      t.conversationId,
      t.createdAt,
    ),
    check(
      "agent_messages_role_check",
      sql`${t.role} in ('user','assistant','system')`,
    ),
  ],
);

// Activity is declared before proposals because proposals reference its seq.
export const activity = sqliteTable(
  "activity",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    batchId: text("batch_id"),
    opId: text("op_id"),
    actor: text("actor"),
    actorId: text("actor_id"),
    /**
     * Account that caused the write (ADR-06 follow-up). Nullable for system or
     * pre-0025 rows; final batch undo requires an exact owner match, so a null
     * row fails closed like a foreign one.
     */
    userId: text("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    action: text("action").notNull(),
    entityType: text("entity_type"),
    entityId: text("entity_id"),
    beforeJson: text("before_json"),
    afterJson: text("after_json"),
    summary: text("summary"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    index("activity_created_at_idx").on(t.createdAt),
    index("activity_entity_idx").on(t.entityType, t.entityId),
    index("activity_batch_idx").on(t.batchId),
    index("activity_user_batch_idx").on(t.userId, t.batchId),
    index("activity_entity_action_seq_idx").on(t.entityId, t.action, t.seq),
  ],
);

export const proposals = sqliteTable(
  "proposals",
  {
    id: text("id").primaryKey(),
    /**
     * Proposing user (ADR-06). Nullable for pre-0024 rows; the migration
     * backfills them to the owner, and the store only reads rows owned by the
     * authenticated principal.
     */
    userId: text("user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    conversationId: text("conversation_id").references(
      () => agentConversations.id,
      { onDelete: "set null" },
    ),
    summary: text("summary").notNull(),
    operationsJson: text("operations_json").notNull(),
    baseRev: integer("base_rev"),
    payloadHash: text("payload_hash").notNull(),
    expiresAt: text("expires_at").notNull(),
    status: text("status").notNull().default("pending"),
    appliedRev: integer("applied_rev"),
    appliedActivityId: integer("applied_activity_id").references(
      () => activity.seq,
      { onDelete: "set null" },
    ),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    index("proposals_status_expires_idx").on(t.status, t.expiresAt),
    index("proposals_user_status_expires_idx").on(
      t.userId,
      t.status,
      t.expiresAt,
    ),
    index("proposals_conversation_idx").on(t.conversationId),
    check(
      "proposals_status_check",
      sql`${t.status} in ('pending','applied','dismissed','expired')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// legacy provider credentials (M4.1) — metadata only, retained for upgrade
// compatibility; the runtime no longer writes this table
// ---------------------------------------------------------------------------

/**
 * A legacy provider credential row described a model provider connected in an
 * earlier release. The API key lived in `SECRETS_DIR/providers/<provider_id>.key`
 * (0600) and was referenced from a sidecar overlay as `{file:...}`. This table
 * is retained so existing databases can be upgraded; current code never reads
 * or writes it, and backups exclude it.
 */
export const providerCredentials = sqliteTable(
  "provider_credentials",
  {
    id: text("id").primaryKey(),
    providerId: text("provider_id").notNull(),
    label: text("label").notNull(),
    kind: text("kind").notNull(),
    baseUrl: text("base_url"),
    modelsJson: text("models_json").notNull().default("[]"),
    npmPkg: text("npm_pkg"),
    headersJson: text("headers_json").notNull().default("{}"),
    keyLast4: text("key_last4"),
    keyFingerprint: text("key_fingerprint"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    lastTestAt: text("last_test_at"),
    lastTestOk: integer("last_test_ok", { mode: "boolean" }),
    lastError: text("last_error"),
    rev: integer("rev").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    uniqueIndex("provider_credentials_provider_id_unique")
      .on(t.providerId)
      .where(sql`${t.deletedAt} is null`),
    index("provider_credentials_updated_idx").on(t.updatedAt),
    check(
      "provider_credentials_kind_check",
      sql`${t.kind} in ('preset','custom')`,
    ),
    check("provider_credentials_rev_check", sql`${t.rev} >= 1`),
  ],
);

// ---------------------------------------------------------------------------
// settings / backup / scheduler
// ---------------------------------------------------------------------------

export const settings = sqliteTable(
  "settings",
  {
    key: text("key").primaryKey(),
    value: text("value").notNull(),
    rev: integer("rev").notNull().default(1),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [check("settings_rev_check", sql`${t.rev} >= 1`)],
);

export const backupRuns = sqliteTable(
  "backup_runs",
  {
    id: text("id").primaryKey(),
    path: text("path").notNull(),
    sha256: text("sha256").notNull(),
    bytes: integer("bytes").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    createdAt: text("created_at").notNull(),
    status: text("status").notNull(),
  },
  (t) => [
    index("backup_runs_created_at_idx").on(t.createdAt),
    check("backup_runs_bytes_check", sql`${t.bytes} >= 0`),
  ],
);

export const schedulerState = sqliteTable(
  "scheduler_state",
  {
    id: integer("id").primaryKey(),
    lastTickAt: text("last_tick_at"),
    lastCatchupAt: text("last_catchup_at"),
    leaseOwner: text("lease_owner"),
    leaseUntil: text("lease_until"),
  },
  (t) => [check("scheduler_state_singleton_check", sql`${t.id} = 1`)],
);

// ---------------------------------------------------------------------------
// Inferred row types
// ---------------------------------------------------------------------------

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Session = typeof sessions.$inferSelect;
export type List = typeof lists.$inferSelect;
export type NewList = typeof lists.$inferInsert;
export type ListMember = typeof listMembers.$inferSelect;
export type Task = typeof tasks.$inferSelect;
export type NewTask = typeof tasks.$inferInsert;
export type TaskCompletion = typeof taskCompletions.$inferSelect;
export type NewTaskCompletion = typeof taskCompletions.$inferInsert;
export type Tag = typeof tags.$inferSelect;
export type NewTag = typeof tags.$inferInsert;
export type TaskTag = typeof taskTags.$inferSelect;
export type Subtask = typeof subtasks.$inferSelect;
export type NewSubtask = typeof subtasks.$inferInsert;
export type Attachment = typeof attachments.$inferSelect;
export type CaptureToken = typeof captureTokens.$inferSelect;
export type Operation = typeof operations.$inferSelect;
export type PushSubscription = typeof pushSubscriptions.$inferSelect;
export type NotificationTarget = typeof notificationTargets.$inferSelect;
export type NewNotificationTarget = typeof notificationTargets.$inferInsert;
export type Delivery = typeof deliveries.$inferSelect;
export type AgentConversation = typeof agentConversations.$inferSelect;
export type AgentMessage = typeof agentMessages.$inferSelect;
export type Proposal = typeof proposals.$inferSelect;
export type ProviderCredential = typeof providerCredentials.$inferSelect;
export type NewProviderCredential = typeof providerCredentials.$inferInsert;
export type Activity = typeof activity.$inferSelect;
export type Setting = typeof settings.$inferSelect;
export type BackupRun = typeof backupRuns.$inferSelect;
export type SchedulerState = typeof schedulerState.$inferSelect;
