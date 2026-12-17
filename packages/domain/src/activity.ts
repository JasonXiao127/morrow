/**
 * Activity log (M3, plan §3 `activity` + §5 undo + §9 Recently Deleted).
 *
 * Row shape (DB `activity`):
 *   seq (AUTOINCREMENT cursor for SSE replay), batch_id, op_id, actor,
 *   actor_id, action, entity_type, entity_id, before_json, after_json,
 *   summary, created_at.
 *
 * Every writer (REST, CalDAV, capture, scheduler, timezone rebase, agent)
 * appends through this module so before/after snapshots and the SSE cursor
 * cannot drift.
 */

export interface ActivityDbStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  };
}

export interface ActivityDb {
  prepare(sql: string): ActivityDbStatement;
  transaction<T>(fn: () => T): () => T;
}

export interface RecordActivityInput {
  batchId?: string | null;
  opId?: string | null;
  actor?: string | null;
  actorId?: string | null;
  /** Account that caused the write. Null for system/legacy rows. */
  userId?: string | null;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  /** Full row snapshot before the mutation (object, JSON string, or null). */
  before?: unknown;
  /** Full row snapshot after the mutation (object, JSON string, or null). */
  after?: unknown;
  summary?: string | null;
  createdAt?: string;
}

export interface ActivityRow {
  seq: number;
  batch_id: string | null;
  op_id: string | null;
  actor: string | null;
  actor_id: string | null;
  user_id: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  before_json: string | null;
  after_json: string | null;
  summary: string | null;
  created_at: string;
}

export class ActivityError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, detail: string) {
    super(detail);
    this.name = "ActivityError";
    this.status = status;
    this.code = code;
  }
}

function toJsonText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

export function parseActivityJson(text: string | null): unknown {
  if (text === null || text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

type ActivitySeqPublisher = (seq: number) => void;

let activityPublisher: ActivitySeqPublisher | null = null;

/**
 * Register the post-commit event hook. The domain package stays transport
 * agnostic; the app server binds this to its SSE bus. The callback runs in a
 * microtask, after the synchronous better-sqlite3 transaction has committed
 * (or rolled back). The server re-reads the row by seq, so a rolled-back write
 * publishes nothing.
 */
export function setActivityPublisher(
  publisher: ActivitySeqPublisher | null,
): void {
  activityPublisher = publisher;
}

/**
 * Append an activity row. Returns the new `seq` cursor.
 * Timestamps use UTC ISO with fixed milliseconds (§3).
 */
export function recordActivity(
  db: ActivityDb,
  input: RecordActivityInput,
): number {
  if (!input.action || typeof input.action !== "string") {
    throw new ActivityError(400, "invalid_activity", "Activity action is required.");
  }
  const createdAt = input.createdAt ?? nowIso();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(createdAt)) {
    throw new ActivityError(
      400,
      "invalid_activity",
      "createdAt must be UTC ISO with fixed milliseconds.",
    );
  }
  const info = db
    .prepare(
      `INSERT INTO activity
         (batch_id, op_id, actor, actor_id, user_id, action, entity_type, entity_id,
          before_json, after_json, summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.batchId ?? null,
      input.opId ?? null,
      input.actor ?? null,
      input.actorId ?? null,
      input.userId ?? null,
      input.action,
      input.entityType ?? null,
      input.entityId ?? null,
      toJsonText(input.before),
      toJsonText(input.after),
      input.summary ?? null,
      createdAt,
    );
  const seq = Number(info.lastInsertRowid);
  if (activityPublisher) {
    const publisher = activityPublisher;
    queueMicrotask(() => {
      try {
        publisher(seq);
      } catch {
        // Event delivery is best-effort; the API write already committed.
      }
    });
  }
  return seq;
}

/** Compatibility helper for writers that already own their batch timestamp. */
export function writeActivityTx(
  db: ActivityDb,
  opts: {
    batchId: string;
    opId: string | null;
    actorId: string;
    userId?: string | null;
    action: string;
    entityType: string;
    entityId: string;
    before: unknown;
    after: unknown;
    summary: string;
    actor?: string;
  },
): number {
  return recordActivity(db, {
    batchId: opts.batchId,
    opId: opts.opId,
    actor: opts.actor ?? "user",
    actorId: opts.actorId,
    userId: opts.userId ?? opts.actorId,
    action: opts.action,
    entityType: opts.entityType,
    entityId: opts.entityId,
    before: opts.before,
    after: opts.after,
    summary: opts.summary,
  });
}

export function getActivity(db: ActivityDb, seq: number): ActivityRow | null {
  if (!Number.isSafeInteger(seq) || seq <= 0) return null;
  const row = db
    .prepare("SELECT * FROM activity WHERE seq = ?")
    .get(seq) as ActivityRow | undefined;
  return row ?? null;
}

export interface ListActivityOptions {
  cursor?: number;
  limit?: number;
  /** When set, only rows whose actor_id matches are returned (member scope). */
  actorId?: string;
  /** "asc" is the SSE replay primitive; "desc" is latest-first history. */
  order?: "asc" | "desc";
}

export interface ListActivityResult {
  rows: ActivityRow[];
  /** Cursor to pass back as `?cursor=` for SSE replay. */
  cursor: number;
}

/**
 * Activity history. Ascending (`seq > cursor`) is the SSE replay primitive;
 * descending (`seq < cursor`) returns the latest rows first, which is what the
 * activity/undo UI needs and avoids paging through the whole log.
 */
export function listActivity(
  db: ActivityDb,
  options: ListActivityOptions = {},
): ListActivityResult {
  const order = options.order === "desc" ? "desc" : "asc";
  const hasCursor =
    options.cursor !== undefined &&
    Number.isSafeInteger(options.cursor) &&
    options.cursor >= 0;
  const cursor = hasCursor
    ? options.cursor!
    : order === "desc"
      ? Number.MAX_SAFE_INTEGER
      : 0;
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 500);
  const comparison = order === "desc" ? "<" : ">";
  const direction = order === "desc" ? "DESC" : "ASC";
  const where = [`seq ${comparison} ?`];
  const params: Array<number | string> = [cursor];
  if (options.actorId) {
    where.push("actor_id = ?");
    params.push(options.actorId);
  }
  params.push(limit);
  const rows = db
    .prepare(
      `SELECT * FROM activity WHERE ${where.join(" AND ")} ORDER BY seq ${direction} LIMIT ?`,
    )
    .all(...params) as ActivityRow[];
  let next = cursor;
  for (const row of rows) {
    if (order === "desc" ? row.seq < next : row.seq > next) next = row.seq;
  }
  return { rows, cursor: next };
}

/**
 * Delete activity older than a cutoff in bounded batches. Activity is the
 * undo/audit log; keeping it bounded prevents the DB and JSON backups from
 * growing forever. Runs in the scheduler's daily maintenance window.
 *
 * `list.delete` before/after snapshots are the durable membership journal
 * used when restoring a list from trash; preserve those rows while the list
 * is still trashed so a long stay in trash cannot lose its task memberships.
 */
export function pruneActivity(
  db: ActivityDb,
  options: { before: string; batchSize?: number },
): number {
  const batchSize = Math.min(Math.max(options.batchSize ?? 1_000, 1), 5_000);
  let total = 0;
  for (;;) {
    const info = db
      .prepare(
        `DELETE FROM activity
          WHERE seq IN (
            SELECT seq FROM activity
             WHERE created_at < ?
               AND NOT (
                 action = 'list.delete'
                 AND entity_type = 'list'
                 AND entity_id IN (
                   SELECT id FROM lists WHERE deleted_at IS NOT NULL
                 )
               )
             ORDER BY seq ASC LIMIT ?
          )`,
      )
      .run(options.before, batchSize);
    const changes = Number(info.changes);
    total += changes;
    if (changes < batchSize) break;
  }
  return total;
}

/** API/SSE shape for an activity row (before/after parsed best-effort). */
export function activityToJson(row: ActivityRow): Record<string, unknown> {
  return {
    seq: row.seq,
    batchId: row.batch_id,
    opId: row.op_id,
    actor: row.actor,
    actorId: row.actor_id,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    before: parseActivityJson(row.before_json),
    after: parseActivityJson(row.after_json),
    summary: row.summary,
    createdAt: row.created_at,
  };
}
