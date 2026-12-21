import type { BetterDb } from "@morrow/db";
import { addWallDays, wallDateInZone } from "@morrow/shared";
import type { TaskRow } from "./schedulerCore.js";
import {
  enabledSubscriptionsFor,
  hasRevivableLostAccessDelivery,
} from "./schedulerDeliveries.js";

// ---------------------------------------------------------------------------
// Enqueue
// ---------------------------------------------------------------------------

/**
 * Rotating due-selection cursor (starvation fairness).
 *
 * Pinned-due recurring tasks stay due by design until the user handles
 * them, and a due one-off's `remind_at` is consumed on first fire — but a
 * recurring series whose boundary never advances re-occupies the head of
 * the tier-ordered LIMIT on every tick. With >= LIMIT such tasks, later
 * tiers (and pinned tasks past the LIMIT) would never be selected at all.
 * The rotatable tiers (1+) therefore rotate: each tick continues the
 * canonical (tier, sort-instant, id) order just past the previous tick's
 * last selected row and wraps to the beginning to fill the window. Every
 * tier keeps its priority order *within* a tick's window; consecutive
 * ticks cover different slices, so every due task is reached within one
 * full cycle of `ceil(due / limit)` ticks.
 *
 * Tier 0 (due snoozes) is exempt: a snooze is a deliberate user re-arm, so
 * due snoozes are always selected first, ahead of the rotating window,
 * and never wait for the cursor to come around. When the whole due set
 * fits in the window the cursor is a no-op — the wrap pass selects
 * everything and the result is re-sorted into canonical order, identical
 * to the pre-rotation selection. Pinned-task semantics are untouched:
 * missed accrual is derived from boundary dates in `processRecurringTask`,
 * never from tick counts, so a pinned task first processed a cycle late
 * accrues exactly the same missed rows as one processed immediately.
 *
 * Persistence: `scheduler_state` (singleton id=1) has no cursor column and
 * adding one needs a migration, so the cursor lives in `settings` under an
 * `internal.*` key — the same bookkeeping pattern as the retention
 * watermark (`internal.retentionLastRunAt`). `readSettings` filters
 * `internal.*`, so the cursor never reaches the settings JSON or a backup.
 * Restore replaces only allowlisted settings keys and preserves this
 * non-allowlisted row, so an in-place restore keeps the surviving cursor; a
 * fresh or imported database with no row starts from the beginning of the
 * order. An in-memory copy keyed by DB handle covers hosts where the
 * settings write is unavailable. The persisted write happens inside the
 * enqueue transaction, and the in-memory cache is only advanced after that
 * top-level transaction commits (never from inside it), so a rolled-back
 * tick rolls both the settings row and the fallback cursor back. When a
 * committed tick's settings write fails, the in-memory fallback advances
 * and takes precedence over the stale persisted row for that handle until
 * the row changes or a later write succeeds. Nested `enqueueDueWork` calls
 * inside an outer transaction deliberately skip the post-commit memory
 * publish because SQLite exposes no outer-commit hook: a nested write that
 * succeeded is re-read from the persisted row on the next top-level tick,
 * while a nested write failure whose outer transaction commits does not
 * advance the in-memory fallback (the conservative, rollback-safe choice).
 */
export interface DueSelectionCursor {
  tier: number;
  /** COALESCE(snoozed, next, remind, due_at) sort instant; null sorts last in its tier. */
  instant: string | null;
  id: string;
}

export interface SchedulerDueTasksQueryOptions {
  /**
   * Tier window: "all" is the legacy unfiltered scan (default, used by the
   * exported-query tests); "snoozed" is tier 0 only; "rotatable" is tiers
   * 1+ (everything the rotating cursor may slice).
   */
  scope?: "all" | "snoozed" | "rotatable";
  /** Exclusive lower bound in canonical (tier, instant, id) order. */
  after?: DueSelectionCursor | null;
  /** Inclusive upper bound in canonical order (the wrap-around pass). */
  upTo?: DueSelectionCursor | null;
}

const DUE_CURSOR_SETTING_KEY = "internal.schedulerDueCursor";

export interface PersistedDueCursorRow {
  value: string;
  rev: number;
  updated_at: string;
}

type DueCursorMemoryEntry =
  | { cursor: DueSelectionCursor; fallback: false }
  | {
      cursor: DueSelectionCursor;
      fallback: true;
      /**
       * Persisted row observed after the failed settings write committed, or
       * null if there was no row. The fallback override applies only while
       * the persisted row still matches this snapshot; a changed row from
       * another writer (or a later successful write) takes precedence.
       */
      stalePersistedRow: PersistedDueCursorRow | null;
    };

const dueCursorMemory = new WeakMap<BetterDb, DueCursorMemoryEntry>();

/** Mirror of the tier CASE in `schedulerDueTasksQuery`, for cursor/sort keys. */
function dueTierOf(task: TaskRow, nowIso: string): number {
  if (task.snoozed_until !== null && task.snoozed_until <= nowIso) return 0;
  if (task.next_occurrence_at !== null && task.next_occurrence_at <= nowIso)
    return 1;
  if (task.remind_at !== null && task.remind_at <= nowIso) return 2;
  if (task.all_day === 1 && task.due_date !== null) return 3;
  if (task.due_at !== null) return 4;
  return 5;
}

function dueSortInstantOf(task: TaskRow): string | null {
  return (
    task.snoozed_until ??
    task.next_occurrence_at ??
    task.remind_at ??
    task.due_at
  );
}

function dueCursorOf(task: TaskRow, nowIso: string): DueSelectionCursor {
  return {
    tier: dueTierOf(task, nowIso),
    instant: dueSortInstantOf(task),
    id: task.id,
  };
}

/** Canonical due order: tier, NULL instants last, instant, then id (the SQL tiebreak). */
function compareDueRows(a: TaskRow, b: TaskRow, nowIso: string): number {
  const tierA = dueTierOf(a, nowIso);
  const tierB = dueTierOf(b, nowIso);
  if (tierA !== tierB) return tierA - tierB;
  const instantA = dueSortInstantOf(a);
  const instantB = dueSortInstantOf(b);
  if ((instantA === null) !== (instantB === null))
    return instantA === null ? 1 : -1;
  if (instantA !== null && instantB !== null && instantA !== instantB)
    return instantA < instantB ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

function isDueSelectionCursor(value: unknown): value is DueSelectionCursor {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return false;
  const cursor = value as Record<string, unknown>;
  return (
    typeof cursor["tier"] === "number" &&
    Number.isInteger(cursor["tier"]) &&
    (cursor["tier"] as number) >= 1 &&
    (cursor["tier"] as number) <= 5 &&
    (cursor["instant"] === null || typeof cursor["instant"] === "string") &&
    typeof cursor["id"] === "string" &&
    (cursor["id"] as string).length > 0
  );
}

function readPersistedDueCursorRow(
  db: BetterDb,
): PersistedDueCursorRow | undefined {
  return db
    .prepare(
      "SELECT value, rev, updated_at FROM settings WHERE key = ? AND deleted_at IS NULL",
    )
    .get(DUE_CURSOR_SETTING_KEY) as PersistedDueCursorRow | undefined;
}

function persistedRowMatches(
  snapshot: PersistedDueCursorRow | null,
  row: PersistedDueCursorRow | undefined,
): boolean {
  if (snapshot === null) return row === undefined;
  if (!row) return false;
  return (
    snapshot.value === row.value &&
    snapshot.rev === row.rev &&
    snapshot.updated_at === row.updated_at
  );
}

function parseDueCursorValue(value: string): DueSelectionCursor | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return isDueSelectionCursor(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readDueCursor(db: BetterDb): DueSelectionCursor | null {
  const cached = dueCursorMemory.get(db);
  let row: PersistedDueCursorRow | undefined;
  try {
    row = readPersistedDueCursorRow(db);
  } catch {
    // No readable settings table: fall through to the in-memory copy.
    return cached?.cursor ?? null;
  }
  if (
    cached &&
    cached.fallback &&
    persistedRowMatches(cached.stalePersistedRow, row)
  ) {
    // A committed fallback whose settings write failed is newer than the
    // stale persisted row it failed to update; keep using it until the row
    // changes or a later write succeeds.
    return cached.cursor;
  }
  if (row) {
    const parsed = parseDueCursorValue(row.value);
    if (parsed) {
      // Inside a transaction the row may be uncommitted; cache only
      // committed state so a rollback cannot strand an advanced cursor.
      if (!db.inTransaction) {
        dueCursorMemory.set(db, { cursor: parsed, fallback: false });
      }
      return parsed;
    }
    // Invalid persisted JSON: preserve the old best-effort mirror behavior,
    // but a stale fallback that no longer matches its snapshot must not hide
    // a changed row.
    if (cached && !cached.fallback) return cached.cursor;
    if (!db.inTransaction) dueCursorMemory.delete(db);
    return null;
  }
  // No persisted row. A fallback snapshot that expected a row here has been
  // superseded by that row's deletion; drop it outside a transaction.
  if (cached?.fallback) {
    if (!db.inTransaction) dueCursorMemory.delete(db);
    return null;
  }
  return cached?.cursor ?? null;
}

function stalePersistedSnapshot(db: BetterDb): PersistedDueCursorRow | null {
  try {
    return readPersistedDueCursorRow(db) ?? null;
  } catch {
    // Unreadable settings table: the in-memory fallback remains the only
    // cursor source, so a null snapshot is sufficient.
    return null;
  }
}

interface DueCursorWriteOutcome {
  persisted: boolean;
  stalePersistedRow: PersistedDueCursorRow | null;
}

function writeDueCursor(
  db: BetterDb,
  cursor: DueSelectionCursor,
  nowIso: string,
): DueCursorWriteOutcome {
  let persisted = false;
  try {
    db.prepare(
      `INSERT INTO settings (key, value, rev, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(key) DO UPDATE
         SET value = excluded.value,
             rev = settings.rev + 1,
             updated_at = excluded.updated_at,
             deleted_at = NULL`,
    ).run(DUE_CURSOR_SETTING_KEY, JSON.stringify(cursor), nowIso);
    persisted = true;
  } catch {
    // Best effort: callers publish the in-memory fallback after their
    // transaction commits.
  }
  if (persisted) {
    // Never mutate the in-memory cache from inside a transaction: a later
    // rollback would otherwise leave it ahead of committed DB state. Callers
    // inside a transaction publish via `rememberCommittedDueCursor` after
    // commit; a non-transactional direct call updates memory immediately.
    if (!db.inTransaction) {
      dueCursorMemory.set(db, { cursor, fallback: false });
    }
    return { persisted: true, stalePersistedRow: null };
  }
  // Capture the stale row inside the current transaction/snapshot. A
  // post-commit read could race another connection committing a newer
  // cursor row between COMMIT and the SELECT.
  const stalePersistedRow = stalePersistedSnapshot(db);
  if (!db.inTransaction) {
    dueCursorMemory.set(db, {
      cursor,
      fallback: true,
      stalePersistedRow,
    });
  }
  return { persisted: false, stalePersistedRow };
}

/**
 * Publish a selected cursor to the in-memory cache once its enclosing
 * transaction has committed. `enqueueDueWork` calls this after its top-level
 * `run.immediate()` returns.
 *
 * Nested calls (`db.inTransaction` still true because an outer transaction is
 * open) are intentionally skipped: better-sqlite3 has no outer-commit hook,
 * so promoting memory now could survive an outer rollback. For nested ticks a
 * successful persisted write is re-read on the next top-level tick; a failed
 * settings write whose outer transaction commits does not advance the
 * in-memory fallback (the conservative, rollback-safe limitation). Production
 * ticks call `enqueueDueWork` at top level.
 *
 * When `persisted` is false, the committed tick advanced the in-memory
 * fallback past a settings row that could not be updated.
 * `stalePersistedRow` is the snapshot captured inside that tick's transaction
 * (not read after commit, which could race another writer). The fallback
 * takes precedence over that exact snapshot until another writer changes the
 * row or a later write succeeds.
 */
export function rememberCommittedDueCursor(
  db: BetterDb,
  cursor: DueSelectionCursor | null,
  persisted: boolean,
  stalePersistedRow: PersistedDueCursorRow | null,
): void {
  if (!cursor || db.inTransaction) return;
  if (persisted) {
    dueCursorMemory.set(db, { cursor, fallback: false });
    return;
  }
  dueCursorMemory.set(db, {
    cursor,
    fallback: true,
    stalePersistedRow,
  });
}

function runDueQuery(
  db: BetterDb,
  nowIso: string,
  limit: number,
  options: SchedulerDueTasksQueryOptions,
): TaskRow[] {
  const query = schedulerDueTasksQuery(nowIso, limit, options);
  return db.prepare(query.sql).all(...query.params) as TaskRow[];
}

export interface DueTaskSelection {
  tasks: TaskRow[];
  /** Selected next cursor (persisted best-effort), or null when unchanged. */
  cursor: DueSelectionCursor | null;
  /** Whether the selected cursor's settings write raised no error. */
  cursorPersisted: boolean;
  /** Pre-commit stale persisted row when the cursor write failed, else null. */
  stalePersistedRow: PersistedDueCursorRow | null;
}

export function selectDueTasksWithCursor(
  db: BetterDb,
  nowIso: string,
  limit: number,
): DueTaskSelection {
  // Tier 0 (due snoozes) first, every tick, never rotated behind the cursor.
  const snoozed = runDueQuery(db, nowIso, limit, { scope: "snoozed" });
  if (snoozed.length >= limit) {
    return {
      tasks: snoozed,
      cursor: null,
      cursorPersisted: false,
      stalePersistedRow: null,
    };
  }
  const remaining = limit - snoozed.length;

  const cursor = readDueCursor(db);
  let rotatable: TaskRow[];
  let rotatableExhausted: boolean;
  if (cursor) {
    const after = runDueQuery(db, nowIso, remaining, {
      scope: "rotatable",
      after: cursor,
    });
    rotatable = after;
    // A full first pass may still have truncated (or be exactly exhausted);
    // only a short first pass proves the wrap pass can see every row.
    rotatableExhausted = after.length < remaining;
    if (rotatableExhausted) {
      const wrapLimit = remaining - after.length;
      const wrap = runDueQuery(db, nowIso, wrapLimit, {
        scope: "rotatable",
        upTo: cursor,
      });
      rotatable = [...after, ...wrap];
      rotatableExhausted = wrap.length < wrapLimit;
    }
  } else {
    rotatable = runDueQuery(db, nowIso, remaining, { scope: "rotatable" });
    rotatableExhausted = rotatable.length < remaining;
  }

  let nextCursor: DueSelectionCursor | null = null;
  let cursorPersisted = false;
  let stalePersistedRow: PersistedDueCursorRow | null = null;
  if (rotatable.length > 0) {
    nextCursor = dueCursorOf(rotatable[rotatable.length - 1]!, nowIso);
    const writeOutcome = writeDueCursor(db, nextCursor, nowIso);
    cursorPersisted = writeOutcome.persisted;
    stalePersistedRow = writeOutcome.stalePersistedRow;
  }
  const selected = [...snoozed, ...rotatable];
  // Whole due set fits: the cursor must be a no-op (identical selection and
  // processing order to the un-rotated scan). The first pass exhausting the
  // rotatable tiers proves nothing was truncated.
  if (rotatableExhausted) {
    selected.sort((a, b) => compareDueRows(a, b, nowIso));
  }
  return {
    tasks: selected,
    cursor: nextCursor,
    cursorPersisted,
    stalePersistedRow,
  };
}

export function selectDueTasks(
  db: BetterDb,
  nowIso: string,
  limit: number,
): TaskRow[] {
  return selectDueTasksWithCursor(db, nowIso, limit).tasks;
}

// Bounded history for the one-off fallback arms. Old open rows stay visible in
// the UI, but a workspace cannot fill the every-15s LIMIT with years of
// overdue fallbacks and starve newly due work. These apply only to the legacy
// `due_at` / all-day `due_date` arms; armed snooze, recurrence, and `remind_at`
// sources are real pending work and stay unbounded.
const ONE_OFF_DUE_LOOKBACK_DAYS = 7;
// UTC lookback for the armless all-day fallback arm. Three days (not two)
// covers the maximum account-timezone skew around UTC today (UTC-12…+14):
// with two days, a western-hemisphere task whose UTC due_date is already
// three days back aged out of the fallback ~1 day early and never fired.
// Armed tasks are unaffected — they select via `remind_at`/`next_occurrence_at`.
const ALL_DAY_DUE_LOOKBACK_DAYS = 3;

/**
 * The exact due-scan SQL + bound parameters. Exported for tests that assert
 * index coverage; both callers share it so a test cannot drift from the real
 * query.
 *
 * Guards keep the every-15s scan bounded:
 * - the one-off `due_at` fallback only looks back seven days, so a backlog of
 *   old overdue rows cannot occupy the LIMIT;
 * - the all-day fallback only considers wall dates inside the UTC+14 horizon
 *   and three days back (see ALL_DAY_DUE_LOOKBACK_DAYS), so neither future
 *   all-day tasks nor last year's backlog can flood the LIMIT;
 * - the legacy recurring arm is only for rows without a resolved
 *   `next_occurrence_at`, and compares the wall column directly (not
 *   `substr(...)`) so the partial index is usable.
 * `NULL` sort keys go last: SQLite orders NULL first by default, which would
 * otherwise let fired all-day reminders starve genuinely due timed tasks.
 * Armed sources (snooze/recurrence/remind_at) also sort ahead of the legacy
 * `due_at`/`due_date` fallback so 500 permanently-due fallback rows cannot
 * occupy the LIMIT and starve a newly armed reminder. Fallbacks stay
 * selectable across recipient timezones: an all-day reminder may need a
 * second tick for a member whose local 09:00 has not arrived yet.
 * `t.id` is the final tiebreak so the canonical order is total — the
 * rotating cursor in `selectDueTasksWithCursor` compares
 * (tier, sort instant, id) tuples against it.
 */
export function schedulerDueTasksQuery(
  nowIso: string,
  limit: number,
  options: SchedulerDueTasksQueryOptions = {},
): { sql: string; params: Array<string | number | null> } {
  const todayUtc = wallDateInZone(nowIso, "UTC");
  // Inclusive wall-date horizon covers UTC+14 recipients (their local date is
  // one day ahead of UTC). The legacy arm uses an exclusive ISO upper bound so
  // `next_occurrence_local` remains a range scan.
  const allDayHorizon = addWallDays(todayUtc, 2);
  const allDayLookback = addWallDays(todayUtc, -ALL_DAY_DUE_LOOKBACK_DAYS);
  const legacyHorizonExclusive = addWallDays(todayUtc, 3);
  const dueAtLookback = new Date(
    Date.parse(nowIso) - ONE_OFF_DUE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const tierExpr = `CASE
                   WHEN t.snoozed_until IS NOT NULL AND t.snoozed_until <= ? THEN 0
                   WHEN t.next_occurrence_at IS NOT NULL AND t.next_occurrence_at <= ? THEN 1
                   WHEN t.remind_at IS NOT NULL AND t.remind_at <= ? THEN 2
                   WHEN t.all_day = 1 AND t.due_date IS NOT NULL THEN 3
                   WHEN t.due_at IS NOT NULL THEN 4
                   ELSE 5
                 END`;
  const instantExpr =
    "COALESCE(t.snoozed_until, t.next_occurrence_at, t.remind_at, t.due_at)";
  // Params are appended in exact textual placeholder order as the SQL is
  // assembled: outer WHERE + IN arms first, then the scope/cursor
  // predicates and ORDER BY below, then LIMIT in the return statement.
  const params: Array<string | number | null> = [
    nowIso,
    nowIso,
    nowIso,
    nowIso,
    nowIso,
    dueAtLookback,
    nowIso,
    allDayLookback,
    allDayHorizon,
    allDayLookback,
    allDayHorizon,
    legacyHorizonExclusive,
  ];
  const tierSql = (): string => {
    params.push(nowIso, nowIso, nowIso);
    return tierExpr;
  };
  // Lexicographic (tier, NULL-flag, instant, id) comparison against the
  // cursor. `IS` (not `=`) for the instant equality branch so NULL sort
  // instants (all-day fallbacks) compare correctly; the definite id
  // branch resolves the NULL produced by `instant > NULL` in SQLite's
  // three-valued logic.
  const tuplePredicate = (
    cursor: DueSelectionCursor,
    inclusive: boolean,
  ): string => {
    const nullFlag = cursor.instant === null ? 1 : 0;
    const cmp = inclusive ? "<" : ">";
    const idCmp = inclusive ? "<=" : ">";
    const instantNull = `(${instantExpr} IS NULL)`;
    let predicate = `(${tierSql()} ${cmp} ?`;
    params.push(cursor.tier);
    predicate += ` OR (${tierSql()} = ? AND ${instantNull} ${cmp} ?)`;
    params.push(cursor.tier, nullFlag);
    predicate += ` OR (${tierSql()} = ? AND ${instantNull} = ? AND ${instantExpr} ${cmp} ?)`;
    params.push(cursor.tier, nullFlag, cursor.instant);
    predicate += ` OR (${tierSql()} = ? AND ${instantNull} = ? AND ${instantExpr} IS ? AND t.id ${idCmp} ?))`;
    params.push(cursor.tier, nullFlag, cursor.instant, cursor.id);
    return predicate;
  };
  let extra = "";
  if (options.scope === "snoozed")
    extra += ` AND (${tierSql()} = 0)`;
  else if (options.scope === "rotatable")
    extra += ` AND (${tierSql()} >= 1)`;
  if (options.after) extra += ` AND ${tuplePredicate(options.after, false)}`;
  if (options.upTo) extra += ` AND ${tuplePredicate(options.upTo, true)}`;

  const sql = `SELECT t.*, u.timezone AS user_timezone
       FROM tasks t
       JOIN users u ON u.id = t.user_id
       WHERE t.deleted_at IS NULL
         AND t.status = 'open'
         AND (
           t.reminder_disabled = 0
           OR (t.snoozed_until IS NOT NULL AND t.snoozed_until <= ?)
         )
         AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?)
         AND t.id IN (
           SELECT id FROM tasks
            WHERE deleted_at IS NULL AND status = 'open'
              AND snoozed_until IS NOT NULL AND snoozed_until <= ?
           UNION
           SELECT id FROM tasks
            WHERE deleted_at IS NULL AND status = 'open'
              AND next_occurrence_at IS NOT NULL AND next_occurrence_at <= ?
           UNION
           SELECT id FROM tasks
            WHERE deleted_at IS NULL AND status = 'open'
              AND remind_at IS NOT NULL AND remind_at <= ?
           UNION
           SELECT id FROM tasks
            WHERE deleted_at IS NULL AND status = 'open'
              AND due_at IS NOT NULL AND due_at >= ? AND due_at <= ?
           UNION
           SELECT id FROM tasks
            WHERE deleted_at IS NULL AND status = 'open'
              AND all_day = 1 AND due_date IS NOT NULL
              AND due_date >= ? AND due_date <= ?
           UNION
           SELECT id FROM tasks
            WHERE deleted_at IS NULL AND status = 'open'
              AND all_day = 1 AND rrule IS NOT NULL
              AND (timezone IS NULL OR timezone = '')
              AND next_occurrence_local IS NOT NULL
              AND substr(next_occurrence_local, 1, 10) >= ?
              AND substr(next_occurrence_local, 1, 10) <= ?
           UNION
           SELECT id FROM tasks
            WHERE deleted_at IS NULL AND status = 'open'
              AND rrule IS NOT NULL AND next_occurrence_at IS NULL
              AND next_occurrence_local IS NOT NULL
              AND next_occurrence_local < ?
         )
       ${extra}
       ORDER BY ${tierSql()} ASC,
                (${instantExpr} IS NULL) ASC,
                ${instantExpr} ASC,
                t.id ASC
       LIMIT ?`;
  return {
    sql,
    params: [...params, limit],
  };
}

/**
 * Bounded extra selection for one-off tasks whose armed reminder was already
 * consumed (so no due-arm selects them) but whose delivery row was skipped
 * when a recipient lost list access. `enqueueDueWork` appends these up to the
 * remaining tick budget so a re-share can revive the queued reminder. Wrapped
 * in try/catch because tests/transient failures may have an unreadable
 * deliveries table; the normal due selection must keep working.
 */
export function selectLostAccessRevivalTasks(
  db: BetterDb,
  nowIso: string,
  limit: number,
  excludeIds: ReadonlySet<string> = new Set(),
): TaskRow[] {
  if (limit <= 0) return [];
  try {
    const lookback = new Date(
      Date.parse(nowIso) - ONE_OFF_DUE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();
    const rows = db
      .prepare(
        `SELECT t.*, u.timezone AS user_timezone
           FROM tasks t
           JOIN users u ON u.id = t.user_id
          WHERE t.deleted_at IS NULL
            AND t.status = 'open'
            AND t.rrule IS NULL
            AND (
              EXISTS (
                SELECT 1 FROM deliveries d
                 JOIN push_subscriptions s
                   ON s.id = d.subscription_id
                  AND s.deleted_at IS NULL AND s.enabled = 1
                 JOIN users su ON su.id = s.user_id AND su.deleted_at IS NULL
                 WHERE d.task_id = t.id
                   AND d.status = 'skipped'
                   AND d.channel = 'webpush'
                   AND d.subscription_id <> ''
                   AND d.last_error = 'recipient no longer has task access'
                   AND d.updated_at >= ?
                   AND (
                     (t.list_id IS NULL AND s.user_id = t.user_id)
                     OR (t.list_id IS NOT NULL AND (
                       EXISTS (
                         SELECT 1 FROM lists lo
                          WHERE lo.id = t.list_id AND lo.user_id = s.user_id
                            AND lo.deleted_at IS NULL
                       )
                       OR EXISTS (
                         SELECT 1 FROM list_members lm
                           JOIN lists l ON l.id = lm.list_id
                          WHERE lm.list_id = t.list_id
                            AND lm.user_id = s.user_id
                            AND l.deleted_at IS NULL
                       )
                     ))
                   )
              )
              OR EXISTS (
                SELECT 1 FROM deliveries d
                 JOIN notification_targets nt
                   ON nt.id = d.subscription_id
                  AND nt.deleted_at IS NULL AND nt.enabled = 1
                 JOIN users nu ON nu.id = nt.user_id AND nu.deleted_at IS NULL
                 WHERE d.task_id = t.id
                   AND d.status = 'skipped'
                   AND d.channel IN ('ntfy','webhook')
                   AND d.subscription_id <> ''
                   AND d.last_error = 'recipient no longer has task access'
                   AND d.updated_at >= ?
                   AND (
                     (t.list_id IS NULL AND nt.user_id = t.user_id)
                     OR (t.list_id IS NOT NULL AND (
                       EXISTS (
                         SELECT 1 FROM lists lo
                          WHERE lo.id = t.list_id AND lo.user_id = nt.user_id
                            AND lo.deleted_at IS NULL
                       )
                       OR EXISTS (
                         SELECT 1 FROM list_members lm
                           JOIN lists l ON l.id = lm.list_id
                          WHERE lm.list_id = t.list_id
                            AND lm.user_id = nt.user_id
                            AND l.deleted_at IS NULL
                       )
                     ))
                   )
              )
            )
          ORDER BY t.updated_at DESC, t.id ASC`,
      )
      .iterate(lookback, lookback) as IterableIterator<TaskRow>;
    const selected: TaskRow[] = [];
    const excluded = new Set(excludeIds);
    for (const row of rows) {
      if (excluded.has(row.id)) continue;
      try {
        if (
          !hasRevivableLostAccessDelivery(
            db,
            row,
            nowIso,
            enabledSubscriptionsFor(db, row),
          )
        ) {
          continue;
        }
      } catch {
        continue;
      }
      selected.push(row);
      if (selected.length >= limit) break;
    }
    return selected;
  } catch {
    return [];
  }
}
