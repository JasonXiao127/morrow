/**
 * Unified undo engine.
 *
 * `POST /api/activity/:id/undo` (REST) and proposal/batch undo (agent) all
 * converge here. The original row's `before_json` is re-applied (rev bumped)
 * and a new activity row (`<action>.undo`, before/after swapped) is written.
 * Supported entities: `task(s)` and `list(s)`.
 *
 * Read compatibility is deliberate:
 *  - legacy `undo.*` actions remain non-undoable (the log is append-only);
 *  - legacy `{ task, completion }` snapshots are unwrapped so rows written
 *    before flat snapshots stay undoable;
 *  - task restores go through `packages/domain/src/taskWrites.ts`, the same
 *    writer used by REST, CalDAV, capture, the scheduler, and the agent store.
 */
import type { BetterDb } from "@morrow/db";
import {
  ActivityError,
  getActivity,
  parseActivityJson,
  recordActivity,
  type ActivityDb,
  type ActivityRow,
} from "./activity.js";
import {
  TXWORK_SIDECAR_KEY,
  readTaskRow,
  restoreTaskRowSnapshot,
  softDeleteTaskRow,
  unlinkTasksFromList,
} from "./taskWrites.js";
import { canAccessList, canAccessTask } from "./access.js";
import {
  journalListMemberAddition,
  journalListMemberRemoval,
} from "./caldavVisibility.js";
import {
  cancelPendingDeliveriesForOccurrence,
  cancelPendingDeliveriesForTaskIds,
  resetExceptionSkippedDeliveriesForOccurrence,
} from "./deliveries.js";

const UNDOABLE_TABLES = {
  task: "tasks",
  tasks: "tasks",
  list: "lists",
  lists: "lists",
} as const;

function tableForEntity(entityType: string | null): "tasks" | "lists" | null {
  if (!entityType) return null;
  return (UNDOABLE_TABLES as Record<string, "tasks" | "lists" | undefined>)[
    entityType.toLowerCase()
  ] ?? null;
}

/**
 * User-mutation actions undo may revert, enumerated from the actual
 * activity writers (REST tasks/lists, CalDAV, capture, agent proposals).
 * System writers are deliberately absent: scheduler rows
 * (`reminder.enqueued`, `reminder.digest`, `task.missed`,
 * `scheduler.error`, `delivery.*`), `task.timezone.rebase`, the legacy
 * partial legacy `task.recurrence_exception` journal snapshots
 * (`{recurrenceId, status, href}` written before full exception-row
 * journaling — the exception branch refuses those as `undo_unavailable`),
 * and `task.tags.update` (`{tagIds}`
 * snapshots, not row snapshots). Tag and subtask entities have no undo
 * path here at all (no table above), and `list.share`/`list.unshare` are
 * handled by a dedicated branch. Rows without an actor are system/legacy
 * rows and are never undoable.
 *
 * Recurrence-exception journal scheme (CalDAV):
 *  - `task.recurrence_exception.upsert`: before = prior exception row (or
 *    null when the PUT created it), after = new full exception row.
 *  - `task.recurrence_exception.delete`: before = deleted exception row,
 *    after = null.
 * Both are handled by a dedicated branch below, BEFORE any generic
 * create/update inference (before=null must never read as "task created").
 */
const EXCEPTION_UPSERT_ACTION = "task.recurrence_exception.upsert";
const EXCEPTION_DELETE_ACTION = "task.recurrence_exception.delete";
/**
 * Legacy action name. New CalDAV writes use the .upsert/.delete actions
 * above, but rows journaled under the base name with FULL exception-row
 * snapshots undo through the same branch (after ⇒ upsert, before-only ⇒
 * delete). Partial legacy snapshots (`{recurrenceId, status, href}`) are
 * detected in the branch and refused as `undo_unavailable`, exactly as
 * before this feature — never inferred into a base-task change.
 */
const EXCEPTION_LEGACY_ACTION = "task.recurrence_exception";

const UNDOABLE_USER_ACTIONS = new Set([
  "task.create",
  "task.update",
  "task.complete",
  "task.skip",
  "task.snooze",
  "task.reopen",
  "task.note",
  "task.delete",
  "task.restore",
  EXCEPTION_LEGACY_ACTION,
  EXCEPTION_UPSERT_ACTION,
  EXCEPTION_DELETE_ACTION,
  "list.create",
  "list.update",
  "list.delete",
  "list.restore",
  "list.note",
  "list.share",
  "list.unshare",
]);

function readEntityRow(
  db: ActivityDb,
  table: "tasks" | "lists",
  id: string,
): Record<string, unknown> | null {
  if (table === "tasks") return readTaskRow(db as BetterDb, id);
  const row = db
    .prepare('SELECT * FROM "lists" WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  return row ?? null;
}

const PROTECTED_UNDO_COLUMNS = new Set(["id"]);

/**
 * Exact writable columns per undoable table (mirrors the Drizzle schema:
 * every physical column except the identity/revision/clock columns, which
 * undo manages itself). Any other key in a stored snapshot is rejected
 * instead of being interpolated into SQL — a snapshot is attacker-influenced
 * data (sync/restore paths write it), so unknown keys must fail closed
 * rather than become identifiers.
 */
const UNDO_WRITABLE_COLUMNS: Record<"tasks" | "lists", ReadonlySet<string>> = {
  tasks: new Set([
    "user_id",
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
  ]),
  lists: new Set([
    "user_id",
    "name",
    "color",
    "icon",
    "sort_key",
    "is_inbox",
    "mode",
    "pinned",
    "pinned_order",
    "header_note",
    "header_note_collapsed",
    "caldav_slug",
    "created_by",
    "updated_by",
    "deleted_at",
  ]),
};

const SAFE_COLUMN_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Resolve the snapshot keys of one undo path to a quoted column list.
 * Unknown keys (e.g. `notes" = (SELECT …)` smuggled in via before_json)
 * throw instead of reaching string-interpolated SQL; values always travel
 * as bound parameters, so even hostile values land literally.
 */
function undoColumnsForSnapshot(
  table: "tasks" | "lists",
  snapshot: Record<string, unknown>,
  exclude: ReadonlySet<string>,
): string[] {
  const allowed = UNDO_WRITABLE_COLUMNS[table];
  const cols: string[] = [];
  for (const key of Object.keys(snapshot)) {
    if (exclude.has(key)) continue;
    if (!allowed.has(key) || !SAFE_COLUMN_RE.test(key)) {
      throw new ActivityError(
        400,
        "invalid_snapshot",
        `Undo snapshot contains a non-undoable column for ${table}: ${key.slice(0, 64)}.`,
      );
    }
    cols.push(key);
  }
  return cols;
}

interface MembershipSnapshot {
  userId: string;
  role: "owner" | "member";
}

function snapshotId(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot is missing a valid ${label}.`,
    );
  }
  return value;
}

function snapshotShortString(
  value: unknown,
  label: string,
  maxLength = 256,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxLength
  ) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot is missing a valid ${label}.`,
    );
  }
  return value;
}

function snapshotNullableString(
  value: unknown,
  label: string,
  maxLength = 1024,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > maxLength) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot has an invalid ${label}.`,
    );
  }
  return value;
}

const COMPLETION_SNAPSHOT_COLUMNS = new Set([
  "id",
  "task_id",
  "occurrence_key",
  "status",
  "completed_at",
  "source",
  "rev",
  "created_at",
  "deleted_at",
]);

interface ParsedCompletionSnapshot {
  id: string;
  occurrence_key: string | null;
  status: "completed" | "skipped" | "missed" | null;
  completed_at: string | null;
  source: "user" | "scheduler" | "import" | null;
  rev: number;
  created_at: string | null;
  deleted_at: string | null;
}

function parseCompletionSnapshot(
  value: unknown,
  entityId: string,
  label: string,
  options: { requireTaskId?: boolean } = {},
): ParsedCompletionSnapshot {
  if (!isRecord(value)) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot is missing the ${label} completion row.`,
    );
  }
  for (const key of Object.keys(value)) {
    if (!COMPLETION_SNAPSHOT_COLUMNS.has(key)) {
      throw new ActivityError(
        400,
        "invalid_snapshot",
        `Undo snapshot contains a non-undoable completion column for ${label}: ${key.slice(0, 64)}.`,
      );
    }
  }
  if (options.requireTaskId) {
    if (value["task_id"] !== entityId) {
      throw new ActivityError(
        400,
        "invalid_snapshot",
        `Undo snapshot completion ${label} is missing or belongs to a different task.`,
      );
    }
  } else if (
    value["task_id"] !== undefined &&
    value["task_id"] !== entityId
  ) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot completion ${label} belongs to a different task.`,
    );
  }
  const id = snapshotShortString(value["id"], `${label} completion id`, 256);
  const occurrenceKey =
    value["occurrence_key"] === undefined
      ? null
      : snapshotShortString(
          value["occurrence_key"],
          `${label} completion occurrence key`,
          256,
        );
  const status = value["status"];
  if (
    status !== undefined &&
    status !== "completed" &&
    status !== "skipped" &&
    status !== "missed"
  ) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot has an invalid ${label} completion status.`,
    );
  }
  const source = value["source"];
  if (
    source !== undefined &&
    source !== "user" &&
    source !== "scheduler" &&
    source !== "import"
  ) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot has an invalid ${label} completion source.`,
    );
  }
  const rawRev = value["rev"];
  if (
    rawRev !== undefined &&
    (typeof rawRev !== "number" || !Number.isInteger(rawRev) || rawRev < 1)
  ) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot has an invalid ${label} completion revision.`,
    );
  }
  return {
    id,
    occurrence_key: occurrenceKey,
    status: status === undefined ? null : status,
    completed_at: snapshotNullableString(
      value["completed_at"],
      `${label} completion timestamp`,
      64,
    ),
    source: source === undefined ? null : source,
    rev: rawRev === undefined ? 1 : rawRev,
    created_at: snapshotNullableString(
      value["created_at"],
      `${label} completion creation time`,
      64,
    ),
    deleted_at: snapshotNullableString(
      value["deleted_at"],
      `${label} completion deletion time`,
      64,
    ),
  };
}

const DELIVERY_SNAPSHOT_COLUMNS = new Set([
  "id",
  "task_id",
  "occurrence_key",
  "kind",
  "channel",
  "subscription_id",
  "status",
  "attempts",
  "next_attempt_at",
  "claim_token",
  "lease_until",
  "last_status",
  "last_error",
  "sent_at",
  "rev",
  "created_at",
  "updated_at",
  "deleted_at",
]);

const DELIVERY_KINDS = new Set(["reminder", "digest", "test"]);
const DELIVERY_CHANNELS = new Set(["webpush", "ntfy", "webhook"]);
const DELIVERY_STATUSES = new Set([
  "pending",
  "retry",
  "sending",
  "sent",
  "failed",
  "dead",
  "skipped",
]);

interface ParsedDeliverySnapshot {
  id: string;
  occurrence_key: string;
  kind: string;
  channel: string;
  subscription_id: string;
  status: string;
  attempts: number;
  next_attempt_at: string | null;
  claim_token: string | null;
  lease_until: string | null;
  last_status: string | null;
  last_error: string | null;
  sent_at: string | null;
  rev: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

function parseDeliverySnapshot(
  value: unknown,
  entityId: string,
  label: string,
): ParsedDeliverySnapshot {
  if (!isRecord(value)) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot is missing the ${label} delivery row.`,
    );
  }
  for (const key of Object.keys(value)) {
    if (!DELIVERY_SNAPSHOT_COLUMNS.has(key)) {
      throw new ActivityError(
        400,
        "invalid_snapshot",
        `Undo snapshot contains a non-undoable delivery column for ${label}: ${key.slice(0, 64)}.`,
      );
    }
  }
  if (value["task_id"] !== entityId) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot delivery ${label} is missing or belongs to a different task.`,
    );
  }
  const kind = value["kind"];
  if (typeof kind !== "string" || !DELIVERY_KINDS.has(kind)) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot has an invalid ${label} delivery kind.`,
    );
  }
  const channel = value["channel"];
  if (typeof channel !== "string" || !DELIVERY_CHANNELS.has(channel)) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot has an invalid ${label} delivery channel.`,
    );
  }
  const status = value["status"];
  if (
    typeof status !== "string" ||
    !DELIVERY_STATUSES.has(status) ||
    (status !== "pending" && status !== "retry")
  ) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot has an invalid ${label} delivery status.`,
    );
  }
  if (value["deleted_at"] !== undefined && value["deleted_at"] !== null) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot has a deleted ${label} delivery row.`,
    );
  }
  const attempts = value["attempts"] ?? 0;
  if (
    typeof attempts !== "number" ||
    !Number.isInteger(attempts) ||
    attempts < 0
  ) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot has an invalid ${label} delivery attempt count.`,
    );
  }
  const rev = value["rev"] ?? 1;
  if (typeof rev !== "number" || !Number.isInteger(rev) || rev < 1) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot has an invalid ${label} delivery revision.`,
    );
  }
  const createdAt = snapshotShortString(
    value["created_at"],
    `${label} delivery creation time`,
    64,
  );
  const updatedAt = snapshotShortString(
    value["updated_at"] ?? value["created_at"],
    `${label} delivery update time`,
    64,
  );
  return {
    id: snapshotShortString(value["id"], `${label} delivery id`, 128),
    occurrence_key: snapshotShortString(
      value["occurrence_key"],
      `${label} delivery occurrence key`,
      256,
    ),
    kind,
    channel,
    subscription_id:
      typeof value["subscription_id"] === "string" &&
      value["subscription_id"].length <= 128
        ? value["subscription_id"]
        : (() => {
            throw new ActivityError(
              400,
              "invalid_snapshot",
              `Undo snapshot has an invalid ${label} delivery subscription id.`,
            );
          })(),
    status,
    attempts,
    next_attempt_at: snapshotNullableString(
      value["next_attempt_at"],
      `${label} delivery next attempt`,
      64,
    ),
    claim_token: snapshotNullableString(
      value["claim_token"],
      `${label} delivery claim token`,
      128,
    ),
    lease_until: snapshotNullableString(
      value["lease_until"],
      `${label} delivery lease`,
      64,
    ),
    last_status: snapshotNullableString(
      value["last_status"],
      `${label} delivery last status`,
      64,
    ),
    last_error: snapshotNullableString(
      value["last_error"],
      `${label} delivery last error`,
      512,
    ),
    sent_at: snapshotNullableString(
      value["sent_at"],
      `${label} delivery sent time`,
      64,
    ),
    rev,
    created_at: createdAt,
    updated_at: updatedAt,
    deleted_at: snapshotNullableString(
      value["deleted_at"],
      `${label} delivery deletion time`,
      64,
    ),
  };
}

function restoreCompletionSnapshot(
  db: ActivityDb,
  entityId: string,
  snapshot: ParsedCompletionSnapshot,
  now: string,
): void {
  if (
    snapshot.occurrence_key === null ||
    snapshot.status === null ||
    snapshot.source === null
  ) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      "Undo snapshot completion is missing fields required to restore it.",
    );
  }
  const occurrenceKey = snapshot.occurrence_key;
  const status = snapshot.status;
  const source = snapshot.source;
  const conflict = db
    .prepare(
      `SELECT id FROM task_completions
        WHERE task_id = ? AND occurrence_key = ? AND deleted_at IS NULL
          AND id <> ?`,
    )
    .get(entityId, occurrenceKey, snapshot.id) as
    | { id: string }
    | undefined;
  if (conflict) {
    throw new ActivityError(
      409,
      "undo_conflict",
      "Another completion now occupies that occurrence; refresh and retry.",
    );
  }
  const existing = db
    .prepare("SELECT id, task_id FROM task_completions WHERE id = ?")
    .get(snapshot.id) as { id: string; task_id: string } | undefined;
  if (existing) {
    if (existing.task_id !== entityId) {
      throw new ActivityError(
        400,
        "invalid_snapshot",
        "Undo snapshot completion belongs to a different task.",
      );
    }
    db.prepare(
      `UPDATE task_completions
          SET occurrence_key = ?, status = ?, completed_at = ?, source = ?,
              deleted_at = NULL, rev = rev + 1
        WHERE id = ? AND task_id = ?`,
    ).run(
      occurrenceKey,
      status,
      snapshot.completed_at,
      source,
      snapshot.id,
      entityId,
    );
    return;
  }
  db.prepare(
    `INSERT INTO task_completions
       (id, task_id, occurrence_key, status, completed_at, source, rev,
        created_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    snapshot.id,
    entityId,
    occurrenceKey,
    status,
    snapshot.completed_at,
    source,
    snapshot.rev + 1,
    snapshot.created_at ?? now,
  );
}

function restoreDeliverySnapshot(
  db: ActivityDb,
  entityId: string,
  snapshot: ParsedDeliverySnapshot,
): void {
  const existing = db
    .prepare(
      `SELECT id FROM deliveries
        WHERE task_id = ? AND occurrence_key = ? AND kind = ? AND channel = ?
          AND subscription_id = ?`,
    )
    .get(
      entityId,
      snapshot.occurrence_key,
      snapshot.kind,
      snapshot.channel,
      snapshot.subscription_id,
    ) as { id: string } | undefined;
  if (existing) return;
  db.prepare(
    `INSERT INTO deliveries
       (id, task_id, occurrence_key, kind, channel, subscription_id, status,
        attempts, next_attempt_at, lease_until, claim_token, last_status,
        last_error, sent_at, rev, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    snapshot.id,
    entityId,
    snapshot.occurrence_key,
    snapshot.kind,
    snapshot.channel,
    snapshot.subscription_id,
    snapshot.status,
    snapshot.attempts,
    snapshot.next_attempt_at,
    snapshot.lease_until,
    snapshot.claim_token,
    snapshot.last_status,
    snapshot.last_error,
    snapshot.sent_at,
    snapshot.rev + 1,
    snapshot.created_at,
    snapshot.updated_at,
    snapshot.deleted_at,
  );
}

function extractTaskCompletions(
  row: Record<string, unknown> | null,
  entityId: string,
  label: string,
): {
  row: Record<string, unknown> | null;
  completions: ParsedCompletionSnapshot[];
} {
  if (!row) return { row, completions: [] };
  const copy = { ...row };
  const completions: ParsedCompletionSnapshot[] = [];
  if (Object.prototype.hasOwnProperty.call(copy, "completion")) {
    const raw = copy["completion"];
    delete copy["completion"];
    if (raw !== null && raw !== undefined) {
      completions.push(parseCompletionSnapshot(raw, entityId, label));
    }
  }
  if (Object.prototype.hasOwnProperty.call(copy, "completions")) {
    const raw = copy["completions"];
    delete copy["completions"];
    if (raw !== null && raw !== undefined) {
      if (!Array.isArray(raw) || raw.length > 10_000) {
        throw new ActivityError(
          400,
          "invalid_snapshot",
          `Undo snapshot ${label} completions must be a bounded array.`,
        );
      }
      for (const entry of raw) {
        if (entry === null || entry === undefined) continue;
        completions.push(parseCompletionSnapshot(entry, entityId, label));
      }
    }
  }
  // Dedupe by id while preserving order.
  const seen = new Set<string>();
  return {
    row: copy,
    completions: completions.filter((completion) => {
      if (seen.has(completion.id)) return false;
      seen.add(completion.id);
      return true;
    }),
  };
}

function membershipSnapshot(
  snapshot: Record<string, unknown> | null,
  label: string,
): MembershipSnapshot {
  if (!snapshot) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot is missing the ${label} membership.`,
    );
  }
  return {
    userId: snapshotId(snapshot["userId"], "membership user id"),
    role: snapshot["role"] === "owner" ? "owner" : "member",
  };
}

/**
 * list.delete journals the task ids it unlinked. Older rows have no journal;
 * they restore as an empty list (the previous behaviour) rather than failing.
 */
function memberTaskIdsForSnapshot(
  snapshot: Record<string, unknown> | null,
): string[] {
  const raw = snapshot?.["memberTaskIds"];
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 10_000) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      "Undo snapshot has an invalid member task journal.",
    );
  }
  const ids = new Set<string>();
  for (const entry of raw) {
    ids.add(snapshotId(entry, "member task id"));
  }
  return [...ids];
}

function snapshotWithoutMembershipJournal(
  snapshot: Record<string, unknown>,
): Record<string, unknown> {
  const copy = { ...snapshot };
  delete copy["memberTaskIds"];
  return copy;
}

/** A permanent purge after the recorded action closes the undo window. */
function wasPurgedAfter(db: ActivityDb, original: ActivityRow): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS found FROM activity
        WHERE entity_type = ? AND entity_id = ?
          AND action LIKE '%.purge' AND seq > ?
        LIMIT 1`,
    )
    .get(original.entity_type, original.entity_id, original.seq) as
    | { found: number }
    | undefined;
  return Boolean(row);
}

/** Key-order-insensitive equality for flat row snapshots. */
function snapshotsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (key, i) => key === bKeys[i] && JSON.stringify(a[key]) === JSON.stringify(b[key]),
  );
}

function assertAfterRevision(
  current: Record<string, unknown>,
  afterRow: Record<string, unknown> | null,
): void {
  const afterRev = afterRow?.["rev"];
  if (
    typeof afterRev === "number" &&
    typeof current["rev"] === "number" &&
    current["rev"] !== afterRev
  ) {
    throw new ActivityError(
      409,
      "undo_conflict",
      `Row changed since (rev ${current["rev"]} ≠ recorded ${afterRev}); refresh and retry.`,
    );
  }
}

/**
 * Older agent writes wrapped the row in `{ task, completion }`. Unwrap so those
 * rows stay undoable after the writers switched to flat snapshots.
 */
function unwrapTaskSnapshot(
  row: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!row) return null;
  const task = row["task"];
  if (typeof task !== "object" || task === null || Array.isArray(task)) {
    return row;
  }
  const completion = row["completion"];
  return typeof completion === "object" &&
    completion !== null &&
    !Array.isArray(completion)
    ? { ...(task as Record<string, unknown>), completion }
    : (task as Record<string, unknown>);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Agent proposal list activity wraps the row in `{ list: row }`; REST list
 * snapshots are flat rows. Unwrap so revision conflict checks and list undo
 * (including list.create / list.note) read the same fields.
 */
function unwrapListSnapshot(
  row: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!row) return null;
  const list = row["list"];
  if (isRecord(list)) return list;
  return row;
}

/**
 * Restore one row from a before snapshot (delete/undo path). The row is
 * updated in place when it still exists, otherwise re-inserted. Identity and
 * clocks are never taken blindly: `rev` is bumped and `updated_at` is now.
 */
function restoreRowFromSnapshot(
  db: ActivityDb,
  table: "tasks" | "lists",
  id: string,
  snapshot: Record<string, unknown>,
  now: string,
): Record<string, unknown> {
  if (table === "tasks") {
    try {
      return restoreTaskRowSnapshot(db as BetterDb, id, snapshot, now);
    } catch (err) {
      if (err instanceof ActivityError) throw err;
      if (err instanceof Error && /non-undoable task column/.test(err.message)) {
        throw new ActivityError(400, "invalid_snapshot", err.message);
      }
      throw err;
    }
  }
  const cols = undoColumnsForSnapshot(
    table,
    snapshot,
    new Set([
      ...PROTECTED_UNDO_COLUMNS,
      "rev",
      "updated_at",
      "created_at",
      "deleted_at",
      "user_id",
    ]),
  );
  const current = readEntityRow(db, table, id);
  if (current) {
    if (cols.length > 0) {
      db.prepare(
        `UPDATE "${table}" SET ${cols.map((c) => `"${c}" = ?`).join(", ")} WHERE id = ?`,
      ).run(...cols.map((c) => snapshot[c] ?? null), id);
    }
    db.prepare(
      `UPDATE "${table}" SET deleted_at = ?, rev = rev + 1, updated_at = ? WHERE id = ?`,
    ).run((snapshot["deleted_at"] ?? null) as string | null, now, id);
    return readEntityRow(db, table, id) ?? {};
  }

  const nextRev =
    typeof snapshot["rev"] === "number" ? (snapshot["rev"] as number) + 1 : 1;
  const createdAt =
    typeof snapshot["created_at"] === "string"
      ? (snapshot["created_at"] as string)
      : now;
  // `user_id` is protected from ownership changes on a live row, but a
  // re-inserted list needs the snapshot's owner (NOT NULL, no default).
  const insertCols = [...cols];
  const insertValues: unknown[] = cols.map((c) => snapshot[c] ?? null);
  if (!insertCols.includes("user_id") && snapshot["user_id"] !== undefined) {
    insertCols.push("user_id");
    insertValues.push(snapshot["user_id"] ?? null);
  }
  insertCols.push("created_at", "rev", "updated_at", "deleted_at");
  insertValues.push(
    createdAt,
    nextRev,
    now,
    (snapshot["deleted_at"] ?? null) as string | null,
  );
  db.prepare(
    `INSERT INTO "lists" (id${insertCols.length > 0 ? ", " + insertCols.map((c) => `"${c}"`).join(", ") : ""})
     VALUES (?${insertCols.length > 0 ? ", " + insertCols.map(() => "?").join(", ") : ""})`,
  ).run(id, ...insertValues);
  return readEntityRow(db, table, id) ?? {};
}

export interface UndoOptions {
  actor?: string | null;
  actorId?: string | null;
  batchId?: string | null;
  opId?: string | null;
}

export interface UndoResult {
  /** The original (undone) activity seq. */
  undoneSeq: number;
  /** The new `.undo` activity seq. */
  seq: number;
  entityType: string;
  entityId: string;
  row: Record<string, unknown>;
}

/**
 * Older task.complete/task.skip rows predate the completion snapshot. Recover
 * the exact row from the task's occurrence key (or its completion instant)
 * instead of deleting an arbitrary recent completion.
 */
function legacyCompletionId(
  db: ActivityDb,
  action: string,
  taskId: string,
  beforeRow: Record<string, unknown>,
  afterRow: Record<string, unknown> | null,
): string | null {
  const occurrenceKey =
    (typeof beforeRow["next_occurrence_at"] === "string"
      ? beforeRow["next_occurrence_at"]
      : undefined) ??
    (typeof beforeRow["due_at"] === "string" ? beforeRow["due_at"] : undefined) ??
    (typeof beforeRow["due_date"] === "string"
      ? String(beforeRow["due_date"]).slice(0, 10)
      : undefined);
  const completedAt =
    afterRow && typeof afterRow["completed_at"] === "string"
      ? afterRow["completed_at"]
      : null;
  if (!occurrenceKey && !completedAt) return null;
  const status = action === "task.skip" ? "skipped" : "completed";
  const row = db
    .prepare(
      `SELECT id FROM task_completions
        WHERE task_id = ? AND deleted_at IS NULL AND status = ?
          AND (? IS NULL OR occurrence_key = ?)
          AND (? IS NULL OR completed_at = ?)
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(
      taskId,
      status,
      occurrenceKey ?? null,
      occurrenceKey ?? null,
      completedAt,
      completedAt,
    ) as { id: string } | undefined;
  return row?.id ?? null;
}

function stripTxWorkKey(
  row: Record<string, unknown>,
): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(row, TXWORK_SIDECAR_KEY)) {
    return row;
  }
  const copy = { ...row };
  delete copy[TXWORK_SIDECAR_KEY];
  return copy;
}

/**
 * Undo audit rows copy the original `after_json` into `before`. That snapshot
 * can carry the internal persistTask sidecar (private tag ids, delivery/
 * exception snapshots); strip it so another actor's undo row cannot leak the
 * sidecar to viewers who could not see the original activity row.
 */
function stripSidecarFromJsonText(raw: string | null): string | null {
  if (raw === null || !raw.includes(TXWORK_SIDECAR_KEY)) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return raw;
    delete parsed[TXWORK_SIDECAR_KEY];
    return JSON.stringify(parsed);
  } catch {
    return null;
  }
}

interface ParsedExceptionSnapshot {
  id: string;
  recurrence_id: string;
  caldav_href: string;
  ical_sequence: number;
  patch_json: string;
  status: string | null;
  completed_at: string | null;
  ical_extra_json: string | null;
  rev: number;
  created_at: string | null;
}

const EXCEPTION_SNAPSHOT_COLUMNS = new Set([
  "id",
  "task_id",
  "user_id",
  "recurrence_id",
  "caldav_href",
  "ical_sequence",
  "patch_json",
  "status",
  "completed_at",
  "ical_extra_json",
  "rev",
  "created_at",
  "updated_at",
  "deleted_at",
]);

function snapshotText(
  value: unknown,
  label: string,
  maxLength: number,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxLength
  ) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot is missing a valid ${label}.`,
    );
  }
  return value;
}

function snapshotOptionalText(
  value: unknown,
  label: string,
  maxLength: number,
): string | null {
  if (value === null || value === undefined) return null;
  return snapshotText(value, label, maxLength);
}

/**
 * Validate a full `task_recurrence_exceptions` row snapshot. Snapshots are
 * attacker-influenced (sync/restore), so unknown keys are rejected rather
 * than interpolated, every field is type-checked, and `task_id` must match
 * the activity entity. `user_id` is validated but never restored: the live
 * base task's owner always wins (see restoreExceptionRow).
 */
function parseExceptionSnapshot(
  value: unknown,
  entityId: string,
  label: string,
): ParsedExceptionSnapshot {
  if (!isRecord(value)) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot is missing the ${label} exception row.`,
    );
  }
  for (const key of Object.keys(value)) {
    if (!EXCEPTION_SNAPSHOT_COLUMNS.has(key)) {
      throw new ActivityError(
        400,
        "invalid_snapshot",
        `Undo snapshot contains a non-undoable exception column for ${label}: ${key.slice(0, 64)}.`,
      );
    }
  }
  if (
    value["task_id"] !== undefined &&
    value["task_id"] !== entityId
  ) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot ${label} exception belongs to a different task.`,
    );
  }
  if (
    value["user_id"] !== undefined &&
    value["user_id"] !== null
  ) {
    snapshotText(value["user_id"], "exception user id", 64);
  }
  const patchJson =
    value["patch_json"] === undefined
      ? "{}"
      : snapshotText(value["patch_json"], "exception patch", 1_000_000);
  try {
    const parsedPatch: unknown = JSON.parse(patchJson);
    if (!isRecord(parsedPatch)) throw new Error("patch is not an object");
  } catch {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot ${label} exception patch is not a JSON object.`,
    );
  }
  const status =
    value["status"] === null || value["status"] === undefined
      ? null
      : snapshotText(value["status"], "exception status", 16);
  if (status !== null && !["open", "done", "cancelled"].includes(status)) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot ${label} exception has an invalid status.`,
    );
  }
  const rev = value["rev"] === undefined ? 1 : value["rev"];
  if (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 1) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot ${label} exception has an invalid rev.`,
    );
  }
  const icalSequence =
    value["ical_sequence"] === undefined ? 0 : value["ical_sequence"];
  if (
    typeof icalSequence !== "number" ||
    !Number.isSafeInteger(icalSequence) ||
    icalSequence < 0
  ) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot ${label} exception has an invalid ical_sequence.`,
    );
  }
  return {
    id: snapshotId(value["id"], "exception id"),
    recurrence_id: snapshotText(
      value["recurrence_id"],
      "exception recurrence_id",
      128,
    ),
    caldav_href: snapshotText(
      value["caldav_href"],
      "exception caldav_href",
      1024,
    ),
    ical_sequence: icalSequence,
    patch_json: patchJson,
    status,
    completed_at: snapshotOptionalText(
      value["completed_at"],
      "exception completed_at",
      64,
    ),
    ical_extra_json: snapshotOptionalText(
      value["ical_extra_json"],
      "exception ical_extra_json",
      1_000_000,
    ),
    rev,
    created_at: snapshotOptionalText(
      value["created_at"],
      "exception created_at",
      64,
    ),
  };
}

/** Identity fields every full exception-row snapshot carries. */
function looksLikeFullExceptionSnapshot(
  value: Record<string, unknown> | null,
): boolean {
  return Boolean(
    value &&
      typeof value["id"] === "string" &&
      value["id"] !== "" &&
      typeof value["recurrence_id"] === "string" &&
      value["recurrence_id"] !== "" &&
      typeof value["caldav_href"] === "string" &&
      value["caldav_href"] !== "",
  );
}

function isBareExdateException(
  snapshot: ParsedExceptionSnapshot | null,
): boolean {
  if (!snapshot || snapshot.status !== "cancelled") return false;
  if (snapshot.ical_extra_json !== null) return false;
  try {
    const patch: unknown = JSON.parse(snapshot.patch_json);
    return isRecord(patch) && Object.keys(patch).length === 0;
  } catch {
    return false;
  }
}

function readExceptionRowById(
  db: ActivityDb,
  id: string,
): Record<string, unknown> | null {
  const row = db
    .prepare("SELECT * FROM task_recurrence_exceptions WHERE id = ?")
    .get(id) as Record<string, unknown> | undefined;
  return row ?? null;
}

function readLiveExceptionByRecurrence(
  db: ActivityDb,
  taskId: string,
  recurrenceId: string,
): Record<string, unknown> | null {
  const row = db
    .prepare(
      `SELECT * FROM task_recurrence_exceptions
        WHERE task_id = ? AND recurrence_id = ? AND deleted_at IS NULL
        LIMIT 1`,
    )
    .get(taskId, recurrenceId) as Record<string, unknown> | undefined;
  return row ?? null;
}

/**
 * Restore (revive or re-insert) one exception row from a validated snapshot.
 * Ownership always comes from the live base task, never the snapshot, and
 * rev/updated_at are owned by undo (rev bumps from the current row, or from
 * the snapshot when re-inserting a purged row).
 */
function restoreExceptionRow(
  db: ActivityDb,
  snapshot: ParsedExceptionSnapshot,
  entityId: string,
  baseUserId: string,
  now: string,
): Record<string, unknown> {
  const existing = readExceptionRowById(db, snapshot.id);
  if (existing) {
    if (String(existing["task_id"]) !== entityId) {
      throw new ActivityError(
        409,
        "undo_conflict",
        "That recurrence exception now belongs to a different task; nothing was undone.",
      );
    }
    db.prepare(
      `UPDATE task_recurrence_exceptions
          SET user_id = ?, recurrence_id = ?, caldav_href = ?,
              ical_sequence = ?, patch_json = ?, status = ?,
              completed_at = ?, ical_extra_json = ?, deleted_at = NULL,
              rev = rev + 1, updated_at = ?
        WHERE id = ?`,
    ).run(
      baseUserId,
      snapshot.recurrence_id,
      snapshot.caldav_href,
      snapshot.ical_sequence,
      snapshot.patch_json,
      snapshot.status,
      snapshot.completed_at,
      snapshot.ical_extra_json,
      now,
      snapshot.id,
    );
    return readExceptionRowById(db, snapshot.id) ?? {};
  }
  db.prepare(
    `INSERT INTO task_recurrence_exceptions
       (id, task_id, user_id, recurrence_id, caldav_href, ical_sequence,
        patch_json, status, completed_at, ical_extra_json, rev, created_at,
        updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    snapshot.id,
    entityId,
    baseUserId,
    snapshot.recurrence_id,
    snapshot.caldav_href,
    snapshot.ical_sequence,
    snapshot.patch_json,
    snapshot.status,
    snapshot.completed_at,
    snapshot.ical_extra_json,
    snapshot.rev + 1,
    snapshot.created_at ?? now,
    now,
  );
  return readExceptionRowById(db, snapshot.id) ?? {};
}

function softDeleteExceptionRow(
  db: ActivityDb,
  id: string,
  entityId: string,
  now: string,
): number {
  const info = db
    .prepare(
      `UPDATE task_recurrence_exceptions
          SET deleted_at = ?, rev = rev + 1, updated_at = ?
        WHERE id = ? AND task_id = ? AND deleted_at IS NULL`,
    )
    .run(now, now, id, entityId);
  return Number(info.changes);
}

function cancelDeliveriesForTerminalException(
  db: ActivityDb,
  entityId: string,
  snapshot: ParsedExceptionSnapshot,
  now: string,
): void {
  if (snapshot.status === "done" || snapshot.status === "cancelled") {
    cancelPendingDeliveriesForOccurrence(
      db as BetterDb,
      entityId,
      snapshot.recurrence_id,
      snapshot.status === "done"
        ? "occurrence completed"
        : "occurrence cancelled",
      new Date(now),
    );
  }
}

function isTerminalExceptionStatus(status: unknown): boolean {
  return status === "done" || status === "cancelled";
}

interface ParsedTxWorkSidecar {
  addedTagIds: string[];
  removedTagIds: string[];
  addedExceptions: ParsedExceptionSnapshot[];
  removedExceptions: ParsedExceptionSnapshot[];
  addedExceptionKeys: string[];
  removedCompletions: ParsedCompletionSnapshot[];
  removedDeliveries: ParsedDeliverySnapshot[];
}

function parseIdArray(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10_000) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot ${label} must be a bounded array.`,
    );
  }
  const ids = new Set<string>();
  for (const entry of value) ids.add(snapshotId(entry, label));
  return [...ids];
}

function parseExceptionArray(
  value: unknown,
  entityId: string,
  label: string,
): ParsedExceptionSnapshot[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10_000) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot ${label} must be a bounded array.`,
    );
  }
  const byId = new Map<string, ParsedExceptionSnapshot>();
  for (const entry of value) {
    const parsed = parseExceptionSnapshot(entry, entityId, label);
    if (!byId.has(parsed.id)) byId.set(parsed.id, parsed);
  }
  return [...byId.values()];
}

function parseCompletionArray(
  value: unknown,
  entityId: string,
  label: string,
): ParsedCompletionSnapshot[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10_000) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot ${label} must be a bounded array.`,
    );
  }
  const byId = new Map<string, ParsedCompletionSnapshot>();
  for (const entry of value) {
    const parsed = parseCompletionSnapshot(entry, entityId, label, {
      requireTaskId: true,
    });
    if (!byId.has(parsed.id)) byId.set(parsed.id, parsed);
  }
  return [...byId.values()];
}

function parseDeliveryArray(
  value: unknown,
  entityId: string,
  label: string,
): ParsedDeliverySnapshot[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10_000) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      `Undo snapshot ${label} must be a bounded array.`,
    );
  }
  const byId = new Map<string, ParsedDeliverySnapshot>();
  for (const entry of value) {
    const parsed = parseDeliverySnapshot(entry, entityId, label);
    if (!byId.has(parsed.id)) byId.set(parsed.id, parsed);
  }
  return [...byId.values()];
}

/**
 * Validate the persistTask txWork sidecar (`after.__txWork`). Only the
 * documented keys are accepted and every id / exception row runs through the
 * same fail-closed snapshot validation as a standalone exception undo, so a
 * hostile sidecar cannot smuggle arbitrary tag links or SQL identifiers.
 * `exdateAdded` occurrence keys are accepted as a delete-by-recurrence
 * fallback; removed exceptions must carry full rows (a key alone cannot
 * restore the deleted href/patch).
 */
function parseTxWorkSidecar(
  value: unknown,
  entityId: string,
): ParsedTxWorkSidecar | null {
  if (value === undefined) return null;
  if (!isRecord(value)) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      "Undo snapshot txWork sidecar must be an object.",
    );
  }
  const allowed = new Set([
    "v",
    "addedTagIds",
    "removedTagIds",
    "addedExceptions",
    "removedExceptions",
    "exdateAdded",
    "exdateRemoved",
    "removedCompletions",
    "removedDeliveries",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new ActivityError(
        400,
        "invalid_snapshot",
        `Undo snapshot txWork sidecar contains an unexpected key: ${key.slice(0, 64)}.`,
      );
    }
  }
  if (value["v"] !== undefined && value["v"] !== 1) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      "Undo snapshot txWork sidecar has an unsupported version.",
    );
  }
  const addedExceptions = parseExceptionArray(
    value["addedExceptions"],
    entityId,
    "added exception",
  );
  const removedExceptions = parseExceptionArray(
    value["removedExceptions"],
    entityId,
    "removed exception",
  );
  // exdateAdded/exdateRemoved occurrence keys mirror the full rows above.
  // Rows are authoritative when present; keys alone can only delete an added
  // exception (never restore a removed one), so keys-only removals fail
  // closed instead of silently leaving the occurrence reopened.
  const exdateAddedKeys = parseIdArray(
    value["exdateAdded"],
    "added exception recurrence_id",
  );
  const exdateRemovedKeys = parseIdArray(
    value["exdateRemoved"],
    "removed exception recurrence_id",
  );
  if (exdateRemovedKeys.length > 0 && removedExceptions.length === 0) {
    throw new ActivityError(
      400,
      "invalid_snapshot",
      "Undo snapshot txWork sidecar must carry full removed exception rows, not only occurrence keys.",
    );
  }
  return {
    addedTagIds: parseIdArray(value["addedTagIds"], "added tag id"),
    removedTagIds: parseIdArray(value["removedTagIds"], "removed tag id"),
    addedExceptions,
    removedExceptions,
    addedExceptionKeys:
      addedExceptions.length > 0 ? [] : exdateAddedKeys,
    removedCompletions: parseCompletionArray(
      value["removedCompletions"],
      entityId,
      "removed completion",
    ),
    removedDeliveries: parseDeliveryArray(
      value["removedDeliveries"],
      entityId,
      "removed delivery",
    ),
  };
}

function hasTxWorkDiff(sidecar: ParsedTxWorkSidecar | null): boolean {
  return Boolean(
    sidecar &&
      (sidecar.addedTagIds.length > 0 ||
        sidecar.removedTagIds.length > 0 ||
        sidecar.addedExceptions.length > 0 ||
        sidecar.removedExceptions.length > 0 ||
        sidecar.addedExceptionKeys.length > 0 ||
        sidecar.removedCompletions.length > 0 ||
        sidecar.removedDeliveries.length > 0),
  );
}

/**
 * Apply the inverse of a validated txWork diff: drop tag links / exception
 * rows the write added, then restore the ones it removed. Added exceptions
 * are deleted first so a removed row reused the same recurrence_id/href can
 * be revived without tripping the live-row unique indexes. Runs inside the
 * undo transaction, so any failure rolls the task restore back too.
 */
function applyTxWorkInverse(
  db: ActivityDb,
  sidecar: ParsedTxWorkSidecar | null,
  entityId: string,
  baseUserId: string,
  now: string,
): void {
  if (!hasTxWorkDiff(sidecar) || !sidecar) return;
  for (const tagId of sidecar.removedTagIds) {
    const tag = db
      .prepare(
        "SELECT 1 AS ok FROM tags WHERE id = ? AND deleted_at IS NULL",
      )
      .get(tagId) as { ok: number } | undefined;
    if (!tag) {
      throw new ActivityError(
        409,
        "undo_conflict",
        "A tag removed by that change no longer exists; restore it before undoing.",
      );
    }
  }
  const deleteTag = db.prepare(
    "DELETE FROM task_tags WHERE task_id = ? AND tag_id = ?",
  );
  for (const tagId of sidecar.addedTagIds) deleteTag.run(entityId, tagId);
  const insertTag = db.prepare(
    "INSERT OR IGNORE INTO task_tags (task_id, tag_id, created_at) VALUES (?, ?, ?)",
  );
  for (const tagId of sidecar.removedTagIds) {
    insertTag.run(entityId, tagId, now);
  }
  for (const added of sidecar.addedExceptions) {
    softDeleteExceptionRow(db, added.id, entityId, now);
    if (isTerminalExceptionStatus(added.status)) {
      resetExceptionSkippedDeliveriesForOccurrence(
        db as BetterDb,
        entityId,
        added.recurrence_id,
        new Date(now),
      );
    }
  }
  for (const recurrenceId of sidecar.addedExceptionKeys) {
    const live = readLiveExceptionByRecurrence(db, entityId, recurrenceId);
    if (live) {
      const wasTerminal = isTerminalExceptionStatus(live["status"]);
      softDeleteExceptionRow(db, String(live["id"]), entityId, now);
      if (wasTerminal) {
        resetExceptionSkippedDeliveriesForOccurrence(
          db as BetterDb,
          entityId,
          recurrenceId,
          new Date(now),
        );
      }
    }
  }
  for (const removed of sidecar.removedExceptions) {
    restoreExceptionRow(db, removed, entityId, baseUserId, now);
    cancelDeliveriesForTerminalException(db, entityId, removed, now);
  }
  for (const removed of sidecar.removedCompletions) {
    restoreCompletionSnapshot(db, entityId, removed, now);
  }
  for (const removed of sidecar.removedDeliveries) {
    restoreDeliverySnapshot(db, entityId, removed);
  }
}

/**
 * Revert a single activity op. The reverted row gets `rev + 1` and a fresh
 * `updated_at`; a new `<action>.undo` activity row links the two (the log is
 * append-only — undo never deletes history).
 *
 * Conflict rule (same spirit as §5 `If-Match`): reverting an *update*
 * requires the live row's `rev` to still equal the recorded `after.rev`;
 * otherwise someone changed the row since and undo fails with 409.
 *
 * Action-specific paths keep side effects exact:
 *  - list.share/list.unshare touch only `list_members` (never the list row);
 *  - task.complete/task.skip also soft-delete the exact completion row;
 *  - task.delete/list.delete restore the row (and list task memberships);
 *  - *.purge is explicitly outside the undo window.
 */
export function undoActivity(
  db: ActivityDb,
  seq: number,
  options: UndoOptions = {},
): UndoResult {
  const original = getActivity(db, seq);
  if (!original) {
    throw new ActivityError(404, "not_found", `No activity row with seq ${seq}.`);
  }
  if (original.action.endsWith(".undo")) {
    throw new ActivityError(
      409,
      "already_undone",
      "Undo rows cannot be undone (the log is append-only).",
    );
  }
  if (original.action.endsWith(".purge")) {
    throw new ActivityError(
      409,
      "purge_not_undoable",
      `Action "${original.action}" permanently deleted the row and cannot be undone.`,
    );
  }
  const table = tableForEntity(original.entity_type);
  if (!table || !original.entity_id) {
    throw new ActivityError(
      400,
      "not_undoable",
      `Action "${original.action}" on "${original.entity_type ?? "unknown"}" cannot be undone (only task/list ops).`,
    );
  }
  // Refuse system rows before any snapshot inference: a scheduler row has
  // before=null and would otherwise be misread as a create whose undo
  // soft-deletes the live task.
  if (!original.actor_id || !UNDOABLE_USER_ACTIONS.has(original.action)) {
    throw new ActivityError(
      409,
      "undo_unavailable",
      `Action "${original.action}" cannot be undone (only user task/list mutations are undoable).`,
    );
  }

  const action = original.action;
  const entityId = original.entity_id as string;
  const before = parseActivityJson(original.before_json);
  const after = parseActivityJson(original.after_json);
  let beforeRow = isRecord(before) ? before : null;
  let afterRow = isRecord(after) ? after : null;
  if (table === "tasks") {
    beforeRow = unwrapTaskSnapshot(beforeRow);
    afterRow = unwrapTaskSnapshot(afterRow);
  } else {
    beforeRow = unwrapListSnapshot(beforeRow);
    afterRow = unwrapListSnapshot(afterRow);
  }
  // The txWork sidecar (`after.__txWork`, written by persistTask) is not a
  // task/list column. Lift it out before any snapshot comparison or row
  // restore sees it; create/update branches validate and invert it, every
  // other branch simply ignores it. A sidecar smuggled into `before` is
  // stripped the same way (it is never acted on from that side).
  const txWorkRaw =
    afterRow !== null &&
    Object.prototype.hasOwnProperty.call(afterRow, TXWORK_SIDECAR_KEY)
      ? afterRow[TXWORK_SIDECAR_KEY]
      : undefined;
  if (beforeRow !== null) beforeRow = stripTxWorkKey(beforeRow);
  if (afterRow !== null) afterRow = stripTxWorkKey(afterRow);
  let beforeCompletions: ParsedCompletionSnapshot[] = [];
  let afterCompletions: ParsedCompletionSnapshot[] = [];
  if (table === "tasks") {
    const extractedBefore = extractTaskCompletions(
      beforeRow,
      entityId,
      "before",
    );
    beforeRow = extractedBefore.row;
    beforeCompletions = extractedBefore.completions;
    const extractedAfter = extractTaskCompletions(
      afterRow,
      entityId,
      "after",
    );
    afterRow = extractedAfter.row;
    afterCompletions = extractedAfter.completions;
  }
  const txWorkSidecar =
    table === "tasks" ? parseTxWorkSidecar(txWorkRaw, entityId) : null;
  if (beforeRow === null && afterRow === null) {
    throw new ActivityError(
      400,
      "not_undoable",
      "Activity row has no before/after snapshot to revert.",
    );
  }

  const now = new Date().toISOString();
  const run = db.transaction(() => {
    const current = readEntityRow(db, table, entityId);
    let reverted: Record<string, unknown>;
    let auditAfter: unknown;

    if (
      action === EXCEPTION_UPSERT_ACTION ||
      action === EXCEPTION_DELETE_ACTION ||
      action === EXCEPTION_LEGACY_ACTION
    ) {
      // Dedicated recurrence-exception undo. This must run before any
      // generic create/update inference: an upsert with before=null means
      // "the exception did not exist", never "the base task was created".
      const base = readTaskRow(db as BetterDb, entityId);
      if (!base || base["deleted_at"] != null) {
        throw new ActivityError(
          409,
          "already_deleted",
          "Row is deleted; restore it from trash before undoing the recurrence-exception change.",
        );
      }
      const actorId =
        typeof options.actorId === "string" && options.actorId.length > 0
          ? options.actorId
          : null;
      if (
        actorId &&
        !canAccessTask(db as BetterDb, actorId, entityId)
      ) {
        throw new ActivityError(
          409,
          "undo_conflict",
          "You no longer have access to that task; ask the list owner to restore it.",
        );
      }
      const baseUserId = String(base["user_id"] ?? "");
      // Legacy base-name rows: full snapshots keep the upsert/delete
      // semantics their shape implies; partial snapshots (the pre-journaling
      // `{recurrenceId, status, href}` shape) stay undo_unavailable.
      let effectiveAction = action;
      if (action === EXCEPTION_LEGACY_ACTION) {
        const beforeFull = looksLikeFullExceptionSnapshot(beforeRow);
        const afterFull = looksLikeFullExceptionSnapshot(afterRow);
        if (
          (beforeRow !== null && !beforeFull) ||
          (afterRow !== null && !afterFull)
        ) {
          throw new ActivityError(
            409,
            "undo_unavailable",
            `Action "${action}" recorded only a partial exception snapshot and cannot be undone.`,
          );
        }
        effectiveAction = afterFull
          ? EXCEPTION_UPSERT_ACTION
          : EXCEPTION_DELETE_ACTION;
      }
      const beforeExc =
        beforeRow !== null
          ? parseExceptionSnapshot(beforeRow, entityId, "before")
          : null;
      const afterExc =
        afterRow !== null
          ? parseExceptionSnapshot(afterRow, entityId, "after")
          : null;
      if (effectiveAction === EXCEPTION_UPSERT_ACTION && !afterExc) {
        throw new ActivityError(
          400,
          "invalid_snapshot",
          "Recurrence-exception upsert undo is missing the after exception snapshot.",
        );
      }
      if (effectiveAction === EXCEPTION_DELETE_ACTION && !beforeExc) {
        throw new ActivityError(
          400,
          "invalid_snapshot",
          "Recurrence-exception delete undo is missing the before exception snapshot.",
        );
      }
      if (effectiveAction === EXCEPTION_DELETE_ACTION && afterExc) {
        throw new ActivityError(
          400,
          "invalid_snapshot",
          "Recurrence-exception delete undo must not carry an after exception snapshot.",
        );
      }

      if (effectiveAction === EXCEPTION_UPSERT_ACTION && afterExc) {
        const currentById = readExceptionRowById(db, afterExc.id);
        let current: Record<string, unknown> | null = null;
        if (
          currentById &&
          String(currentById["task_id"]) === entityId &&
          currentById["deleted_at"] == null
        ) {
          assertAfterRevision(currentById, { rev: afterExc.rev });
          if (String(currentById["recurrence_id"]) !== afterExc.recurrence_id) {
            throw new ActivityError(
              409,
              "undo_conflict",
              "The recurrence exception changed since that write; refresh and retry.",
            );
          }
          current = currentById;
        } else if (
          currentById &&
          String(currentById["task_id"]) === entityId
        ) {
          throw new ActivityError(
            409,
            "already_undone",
            "That recurrence exception was already removed; nothing to undo.",
          );
        } else {
          const byRecurrence = readLiveExceptionByRecurrence(
            db,
            entityId,
            afterExc.recurrence_id,
          );
          if (!byRecurrence) {
            throw new ActivityError(
              409,
              "already_undone",
              "That recurrence exception was already removed; nothing to undo.",
            );
          }
          throw new ActivityError(
            409,
            "undo_conflict",
            "The recurrence exception was replaced after that write; refresh and retry.",
          );
        }
        if (beforeExc) {
          if (beforeExc.id !== afterExc.id) {
            softDeleteExceptionRow(db, String(current["id"]), entityId, now);
          }
          restoreExceptionRow(db, beforeExc, entityId, baseUserId, now);
          if (
            isTerminalExceptionStatus(afterExc.status) &&
            (!isTerminalExceptionStatus(beforeExc.status) ||
              beforeExc.recurrence_id !== afterExc.recurrence_id)
          ) {
            resetExceptionSkippedDeliveriesForOccurrence(
              db as BetterDb,
              entityId,
              afterExc.recurrence_id,
              new Date(now),
            );
          }
          cancelDeliveriesForTerminalException(db, entityId, beforeExc, now);
        } else {
          softDeleteExceptionRow(db, String(current["id"]), entityId, now);
          if (isTerminalExceptionStatus(afterExc.status)) {
            resetExceptionSkippedDeliveriesForOccurrence(
              db as BetterDb,
              entityId,
              afterExc.recurrence_id,
              new Date(now),
            );
          }
        }
        if (isBareExdateException(beforeExc) !== isBareExdateException(afterExc)) {
          db.prepare(
            `UPDATE tasks SET rev = rev + 1, updated_at = ?
              WHERE id = ? AND deleted_at IS NULL`,
          ).run(now, entityId);
        }
      } else if (effectiveAction === EXCEPTION_DELETE_ACTION && beforeExc) {
        const currentById = readExceptionRowById(db, beforeExc.id);
        if (
          currentById &&
          String(currentById["task_id"]) !== entityId
        ) {
          throw new ActivityError(
            409,
            "undo_conflict",
            "That recurrence exception now belongs to a different task; nothing was undone.",
          );
        }
        if (currentById && currentById["deleted_at"] == null) {
          throw new ActivityError(
            409,
            "already_restored",
            "That recurrence exception is already present; nothing to restore.",
          );
        }
        if (currentById) {
          // The delete bumped rev exactly once from the journaled row; a
          // different rev means the exception changed while deleted.
          if (Number(currentById["rev"]) !== beforeExc.rev + 1) {
            throw new ActivityError(
              409,
              "undo_conflict",
              "The recurrence exception changed since it was deleted; refresh and retry.",
            );
          }
          const liveByRecurrence = readLiveExceptionByRecurrence(
            db,
            entityId,
            beforeExc.recurrence_id,
          );
          if (liveByRecurrence && String(liveByRecurrence["id"]) !== beforeExc.id) {
            throw new ActivityError(
              409,
              "undo_conflict",
              "Another recurrence exception now occupies that occurrence; refresh and retry.",
            );
          }
        } else {
          const liveByRecurrence = readLiveExceptionByRecurrence(
            db,
            entityId,
            beforeExc.recurrence_id,
          );
          if (liveByRecurrence) {
            throw new ActivityError(
              409,
              "undo_conflict",
              "Another recurrence exception now occupies that occurrence; refresh and retry.",
            );
          }
        }
        restoreExceptionRow(db, beforeExc, entityId, baseUserId, now);
        cancelDeliveriesForTerminalException(db, entityId, beforeExc, now);
        if (isBareExdateException(beforeExc)) {
          db.prepare(
            `UPDATE tasks SET rev = rev + 1, updated_at = ?
              WHERE id = ? AND deleted_at IS NULL`,
          ).run(now, entityId);
        }
      }
      reverted = readTaskRow(db as BetterDb, entityId) ?? base;
      auditAfter = reverted;
    } else if (action === "list.share" || action === "list.unshare") {
      if (!current) {
        throw new ActivityError(
          409,
          "not_undoable",
          "The list no longer exists; its membership cannot be changed.",
        );
      }
      const member = membershipSnapshot(
        action === "list.share" ? afterRow : beforeRow,
        action,
      );
      const existing = db
        .prepare(
          "SELECT 1 AS found FROM list_members WHERE list_id = ? AND user_id = ?",
        )
        .get(entityId, member.userId) as { found: number } | undefined;
      if (action === "list.share") {
        if (!existing) {
          throw new ActivityError(
            409,
            "already_undone",
            "That list membership was already removed; nothing to undo.",
          );
        }
        db.prepare(
          "DELETE FROM list_members WHERE list_id = ? AND user_id = ?",
        ).run(entityId, member.userId);
        journalListMemberRemoval(db as BetterDb, {
          listId: entityId,
          userId: member.userId,
          now,
        });
        auditAfter = { userId: member.userId, present: false };
      } else {
        if (existing) {
          throw new ActivityError(
            409,
            "already_restored",
            "That list membership is already present; nothing to restore.",
          );
        }
        const memberUser = db
          .prepare("SELECT 1 AS found FROM users WHERE id = ?")
          .get(member.userId) as { found: number } | undefined;
        if (!memberUser) {
          throw new ActivityError(
            409,
            "undo_conflict",
            "The membership's account no longer exists; refresh and retry.",
          );
        }
        db.prepare(
          `INSERT INTO list_members (list_id, user_id, role, created_at)
           VALUES (?, ?, ?, ?)`,
        ).run(entityId, member.userId, member.role, now);
        journalListMemberAddition(db as BetterDb, {
          listId: entityId,
          userId: member.userId,
          now,
        });
        auditAfter = {
          userId: member.userId,
          role: member.role,
          present: true,
        };
      }
      reverted = readEntityRow(db, table, entityId) ?? current;
    } else if (action === "task.complete" || action === "task.skip") {
      if (!beforeRow) {
        throw new ActivityError(
          400,
          "invalid_snapshot",
          "Completion undo is missing the prior task snapshot.",
        );
      }
      if (!current || current["deleted_at"] != null) {
        throw new ActivityError(
          409,
          "already_deleted",
          "Row is deleted; restore it from trash before undoing the completion.",
        );
      }
      assertAfterRevision(current, afterRow);
      const explicitId = afterCompletions[0]?.id ?? null;
      const completionId =
        explicitId ??
        legacyCompletionId(db, action, entityId, beforeRow, afterRow);
      if (!completionId) {
        // Legacy rows without a completion snapshot must resolve the exact
        // completion row; failing closed beats reopening the task while the
        // live completion survives and blocks the occurrence forever.
        throw new ActivityError(
          409,
          "already_undone",
          "The completion was already undone or cannot be located; nothing to revert.",
        );
      }
      if (completionId) {
        const info = db
          .prepare(
            `UPDATE task_completions
                SET deleted_at = ?, rev = rev + 1
              WHERE id = ? AND task_id = ? AND deleted_at IS NULL`,
          )
          .run(now, completionId, entityId);
        if (explicitId && Number(info.changes) === 0) {
          throw new ActivityError(
            409,
            "already_undone",
            "The completion was already undone; nothing to revert.",
          );
        }
      }
      reverted = restoreRowFromSnapshot(db, table, entityId, beforeRow, now);
      if (table === "tasks") {
        for (const completion of beforeCompletions) {
          restoreCompletionSnapshot(db, entityId, completion, now);
        }
        applyTxWorkInverse(
          db,
          txWorkSidecar,
          entityId,
          String(reverted["user_id"] ?? current["user_id"] ?? ""),
          now,
        );
      }
      auditAfter = reverted;
    } else if (action === "task.delete" || action === "list.delete") {
      if (!beforeRow) {
        throw new ActivityError(
          400,
          "invalid_snapshot",
          "Delete undo is missing the prior row snapshot.",
        );
      }
      if (wasPurgedAfter(db, original)) {
        throw new ActivityError(
          409,
          "purge_not_undoable",
          "This item was permanently deleted after that action; it cannot be restored.",
        );
      }
      if (current && current["deleted_at"] == null) {
        throw new ActivityError(
          409,
          "already_restored",
          "Row is already restored; nothing to undo.",
        );
      }
      // Intervening writes to the trashed row (restore/edit/re-delete) bump
      // its rev past the delete's after snapshot; refuse to clobber them.
      if (current) assertAfterRevision(current, afterRow);
      const snapshot =
        action === "list.delete"
          ? snapshotWithoutMembershipJournal(beforeRow)
          : beforeRow;
      reverted = restoreRowFromSnapshot(db, table, entityId, snapshot, now);
      if (action === "list.delete") {
        // Every journaled member task created by the list owner returns;
        // tasks another account created in the shared list fell back to that
        // account's private Inbox and must not be pulled into the restored
        // list without its owner's access.
        const listOwnerId = String(
          reverted["user_id"] ?? beforeRow["user_id"] ?? "",
        );
        for (const taskId of memberTaskIdsForSnapshot(beforeRow)) {
          db.prepare(
            `UPDATE tasks
                SET list_id = ?, rev = rev + 1, updated_at = ?
              WHERE id = ? AND list_id IS NULL AND deleted_at IS NULL
                AND (user_id = ? OR EXISTS (
                  SELECT 1 FROM list_members lm
                   WHERE lm.list_id = ? AND lm.user_id = tasks.user_id
                ))`,
          ).run(entityId, now, taskId, listOwnerId, entityId);
        }
      }
      if (table === "tasks") {
        for (const completion of beforeCompletions) {
          restoreCompletionSnapshot(db, entityId, completion, now);
        }
        applyTxWorkInverse(
          db,
          txWorkSidecar,
          entityId,
          String(reverted["user_id"] ?? current?.["user_id"] ?? ""),
          now,
        );
      }
      auditAfter = reverted;
    } else if (beforeRow === null && afterRow !== null) {
      // Create → undo by soft-deleting. Recurrence-exception actions never
      // reach here (dedicated branch above); a task.create may still carry a
      // txWork sidecar (CalDAV PUT create tags/EXDATEs), inverted below so a
      // later trash-restore cannot resurrect them.
      if (!current || current["deleted_at"] != null) {
        throw new ActivityError(
          409,
          "already_deleted",
          "Row is already deleted; nothing to undo.",
        );
      }
      assertAfterRevision(current, afterRow);
      if (table === "tasks") {
        applyTxWorkInverse(
          db,
          txWorkSidecar,
          entityId,
          String(current["user_id"] ?? ""),
          now,
        );
        softDeleteTaskRow(db as BetterDb, entityId, {
          deletedAt: now,
          updatedAt: now,
        });
      } else {
        // Soft-deleting a list must move its tasks back to their creators'
        // Inboxes and cancel notifications for them; otherwise they point at
        // a deleted list and disappear from every view.
        const taskIds = (
          db
            .prepare("SELECT id FROM tasks WHERE list_id = ?")
            .all(entityId) as Array<{ id: string }>
        ).map((row) => row.id);
        unlinkTasksFromList(db as BetterDb, entityId, now);
        if (taskIds.length > 0) {
          cancelPendingDeliveriesForTaskIds(
            db as BetterDb,
            taskIds,
            new Date(now),
          );
        }
        db.prepare(
          `UPDATE "lists" SET deleted_at = ?, rev = rev + 1, updated_at = ? WHERE id = ?`,
        ).run(now, now, entityId);
      }
      reverted = readEntityRow(db, table, entityId) ?? {};
      auditAfter = reverted;
    } else if (beforeRow !== null && afterRow === null) {
      // Delete → undo by restoring.
      if (wasPurgedAfter(db, original)) {
        throw new ActivityError(
          409,
          "purge_not_undoable",
          "This item was permanently deleted after that action; it cannot be restored.",
        );
      }
      if (current && current["deleted_at"] == null) {
        throw new ActivityError(
          409,
          "already_restored",
          "Row is already restored; nothing to undo.",
        );
      }
      if (current) assertAfterRevision(current, afterRow);
      reverted = restoreRowFromSnapshot(db, table, entityId, beforeRow, now);
      if (table === "tasks") {
        for (const completion of beforeCompletions) {
          restoreCompletionSnapshot(db, entityId, completion, now);
        }
        applyTxWorkInverse(
          db,
          txWorkSidecar,
          entityId,
          String(reverted["user_id"] ?? current?.["user_id"] ?? ""),
          now,
        );
      }
      auditAfter = reverted;
    } else if (beforeRow !== null && afterRow !== null) {
      // Update → undo by re-applying the before snapshot, then inverting the
      // persistTask txWork sidecar (CalDAV tags/EXDATEs) captured in
      // `after.__txWork`. The sidecar key was stripped above, so the row
      // snapshot compares/restores exactly as before this feature existed.
      if (!current || current["deleted_at"] != null) {
        throw new ActivityError(
          409,
          "already_deleted",
          "Row is deleted; restore it from trash before undoing the update.",
        );
      }
      assertAfterRevision(current, afterRow);
      // A journal with identical before/after snapshots recorded no row
      // change and carries no txWork sidecar (legacy shape: the CalDAV
      // recurrence-exception delete, which journaled the unchanged base task
      // as task.update). Undoing it would be a rev-bumping no-op that
      // pretends the exception change was reverted; fail closed instead. A
      // real sidecar diff makes the journal non-identical even when the task
      // row itself did not change.
      if (
        snapshotsEqual(beforeRow, afterRow) &&
        !hasTxWorkDiff(txWorkSidecar)
      ) {
        throw new ActivityError(
          409,
          "undo_unavailable",
          `Action "${action}" recorded no task/list row change and cannot be undone.`,
        );
      }
      // A status-change update (REST PATCH status:done, CalDAV completed PUT,
      // legacy proposal) records the completion row in after_json. Undo must
      // remove that exact completion, or the same occurrence can never be
      // completed again. Proposal/agent reopen snapshots carry the retired
      // before completion row, which undo must revive symmetrically.
      if (table === "tasks") {
        for (const completion of afterCompletions) {
          db.prepare(
            `UPDATE task_completions
                SET deleted_at = ?, rev = rev + 1
              WHERE id = ? AND task_id = ? AND deleted_at IS NULL`,
          ).run(now, completion.id, entityId);
        }
        for (const completion of beforeCompletions) {
          restoreCompletionSnapshot(db, entityId, completion, now);
        }
      }
      // Restoring a task into a list that has since been deleted would produce
      // a row nobody can see. Fail with a typed conflict instead.
      const targetList = beforeRow["list_id"];
      if (typeof targetList === "string" && targetList.length > 0) {
        const liveList = db
          .prepare("SELECT 1 AS ok FROM lists WHERE id = ? AND deleted_at IS NULL")
          .get(targetList);
        if (!liveList) {
          throw new ActivityError(
            409,
            "undo_conflict",
            "The task's list was deleted; restore the list before undoing this change.",
          );
        }
        // The actor must still be able to reach the target list. Without this,
        // a member could undo a move back into a list the owner has since
        // unshared, re-exposing their task in someone else's list. Internal
        // callers without an actor keep the legacy behavior.
        if (
          typeof options.actorId === "string" &&
          options.actorId.length > 0 &&
          !canAccessList(db as BetterDb, options.actorId, targetList)
        ) {
          throw new ActivityError(
            409,
            "undo_conflict",
            "You no longer have access to the task's list; ask the list owner to restore it.",
          );
        }
      }
      if (table === "tasks") {
        try {
          reverted = restoreTaskRowSnapshot(
            db as BetterDb,
            entityId,
            beforeRow,
            now,
          );
        } catch (err) {
          if (err instanceof ActivityError) throw err;
          if (
            err instanceof Error &&
            /non-undoable task column/.test(err.message)
          ) {
            throw new ActivityError(400, "invalid_snapshot", err.message);
          }
          throw err;
        }
        applyTxWorkInverse(
          db,
          txWorkSidecar,
          entityId,
          String(reverted["user_id"] ?? current["user_id"] ?? ""),
          now,
        );
      } else {
        const setCols = undoColumnsForSnapshot(
          table,
          beforeRow,
          new Set([
            ...PROTECTED_UNDO_COLUMNS,
            "rev",
            "updated_at",
            "created_at",
            "user_id",
          ]),
        );
        if (setCols.length > 0) {
          db.prepare(
            `UPDATE "lists" SET ${setCols.map((c) => `"${c}" = ?`).join(", ")} WHERE id = ?`,
          ).run(
            ...setCols.map((c) => beforeRow[c] ?? null),
            entityId,
          );
        }
        const restoredDeletedAt = (beforeRow["deleted_at"] ?? null) as
          | string
          | null;
        if (restoredDeletedAt !== null) {
          // Undoing a list restore puts the list back in trash: detach tasks
          // that were reattached by that restore so none point at a deleted
          // list (same destination and delivery cancel as list.delete).
          const taskIds = (
            db
              .prepare("SELECT id FROM tasks WHERE list_id = ?")
              .all(entityId) as Array<{ id: string }>
          ).map((row) => row.id);
          const ownerForVisibility =
            typeof current["user_id"] === "string"
              ? current["user_id"]
              : typeof beforeRow["user_id"] === "string"
                ? beforeRow["user_id"]
                : null;
          const viewerIds = new Set<string>(
            ownerForVisibility ? [ownerForVisibility] : [],
          );
          const memberRows = db
            .prepare("SELECT user_id FROM list_members WHERE list_id = ?")
            .all(entityId) as Array<{ user_id: string }>;
          for (const member of memberRows) viewerIds.add(member.user_id);
          unlinkTasksFromList(db as BetterDb, entityId, now);
          for (const viewerId of viewerIds) {
            journalListMemberRemoval(db as BetterDb, {
              listId: entityId,
              userId: viewerId,
              now,
              skipCreatorOwned: true,
            });
          }
          if (taskIds.length > 0) {
            cancelPendingDeliveriesForTaskIds(
              db as BetterDb,
              taskIds,
              new Date(now),
            );
          }
        }
        db.prepare(
          `UPDATE "lists" SET deleted_at = ?, rev = rev + 1, updated_at = ? WHERE id = ?`,
        ).run(restoredDeletedAt, now, entityId);
        reverted = readEntityRow(db, table, entityId) ?? {};
      }
      auditAfter = reverted;
    } else {
      throw new ActivityError(
        400,
        "not_undoable",
        "Activity row has no usable before/after snapshot.",
      );
    }

    const undoSeq = recordActivity(db, {
      batchId: options.batchId ?? original.batch_id,
      opId: options.opId ?? null,
      actor: options.actor ?? "user",
      actorId: options.actorId ?? null,
      userId: options.actorId ?? null,
      action: `${original.action}.undo`,
      entityType: original.entity_type,
      entityId,
      before: stripSidecarFromJsonText(original.after_json),
      after: auditAfter ?? reverted,
      summary: `Undo ${original.action} on ${original.entity_type} ${entityId}`,
      createdAt: now,
    });

    return { undoSeq, reverted };
  });

  let result: { undoSeq: number; reverted: Record<string, unknown> };
  try {
    result = run();
  } catch (err) {
    // A restored row can collide with a UID/href or list identity created
    // since the delete. Surface a typed undo conflict instead of a raw 500.
    if (
      err instanceof Error &&
      /(UNIQUE|FOREIGN KEY|NOT NULL) constraint failed/.test(err.message) &&
      !(err instanceof ActivityError)
    ) {
      throw new ActivityError(
        409,
        "undo_conflict",
        "Undo would duplicate an identity that was created after the change. Resolve the duplicate and retry.",
      );
    }
    throw err;
  }
  const { undoSeq, reverted } = result;
  return {
    undoneSeq: seq,
    seq: undoSeq,
    entityType: original.entity_type as string,
    entityId,
    row: reverted,
  };
}
