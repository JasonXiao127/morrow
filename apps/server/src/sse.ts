/**
 * Server-Sent Events for the activity feed (§5 / §7).
 *
 * Wire contract:
 *   data: {"v":1,"id":"123","type":"reminder.enqueued","at":"…",
 *          "entity":{"kind":"task","id":"…","rev":4},"data":{…}}
 *
 * - `reply.hijack()` + `text/event-stream`, `Cache-Control: no-cache,
 *   no-transform`, `X-Accel-Buffering: no` (Caddy needs `flush_interval -1`
 *   and compression excluded for this content type).
 * - Heartbeat comment every 20s (inside the plan's 15–25s window).
 * - `Last-Event-ID` (or `?lastEventId=`) replays `activity` rows in seq order;
 *   without it we start at the current MAX(seq) and send only a hello cursor.
 * - Cursor integrity: a requested cursor ahead of MAX(seq) (reconnect after a
 *   restore to an older DB), beyond MAX_SAFE_INTEGER, or negative is clamped
 *   into [0, MAX(seq)] so the stream can never be poisoned forever; a
 *   non-numeric cursor is treated as a fresh connect. Both cases emit a
 *   `resync` frame (see below) so the client refetches its bootstrap snapshot.
 * - `resync` frame: `event: resync` with
 *   `data: {"v":1,"type":"resync","at":"…","cursor":N,"reason":"…"}` and an
 *   `id:` line carrying the (clamped/current) cursor. Reasons:
 *   `malformed_cursor` (non-numeric Last-Event-ID), `cursor_clamped` (cursor
 *   was ahead of MAX(seq)), `replay_truncated` (more than REPLAY_MAX visible
 *   rows, or more than REPLAY_MAX_BYTES serialized payload, sat behind the
 *   cursor; the middle of the backlog is skipped and the stream continues live
 *   from the current MAX(seq)), and `cursor_expired` (the requested cursor
 *   precedes the oldest retained activity row, so retention already deleted
 *   rows after it). Clients must refetch
 *   bootstrap/all queries on `resync` — events between the old cursor and the
 *   new one were not (and will not be) delivered on this stream.
 * - Every activity insert publishes its exact row after commit. The domain
 *   write path schedules a microtask; the server re-reads the row by seq and
 *   fans it out, so a rolled-back transaction publishes nothing. There is no
 *   periodic DB catch-up poll. `lastSeq` deduplicates replay and live frames.
 * - Writes go through `reply.raw.write()` so Node frames chunked encoding
 *   itself. Never write to the socket directly.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import type { ServerResponse } from "node:http";
import { getDb } from "@morrow/db";
import { nowIso } from "@morrow/shared";
import { sendProblem } from "./errors.js";
import { TASK_ACCESS_SQL } from "./access.js";
import type { RequestWithSessionCookieStash } from "./auth.js";

const HEARTBEAT_MS = 20_000;
const REPLAY_BATCH = 200;
const REPLAY_MAX = 5_000;
/**
 * Serialized-byte ceiling for one connect replay. A single task-notes edit
 * snapshots both full rows (~200 KB), so 5,000 rows can exceed 1 GB; cap the
 * replay payload too and resync instead of buffering/writing it in one burst.
 */
export const REPLAY_MAX_BYTES = 4 * 1024 * 1024;

export interface ActivityEventRow {
  seq: number;
  batch_id?: string | null;
  actor?: string | null;
  actor_id?: string | null;
  action: string;
  entity_type?: string | null;
  entity_id?: string | null;
  before_json?: string | null;
  after_json?: string | null;
  summary?: string | null;
  created_at: string;
}

interface SseEnvelope {
  v: 1;
  id: string;
  type: string;
  at: string;
  entity: { kind: string; id: string; rev: number };
  data: unknown;
}

interface SseClient {
  lastSeq: number;
  userId: string | null;
  /**
   * Session that authenticated this stream. When present, the session row is
   * revalidated on heartbeat and before every publish so logout, password
   * change, session revocation, expiry, and out-of-band CLI resets close the
   * stream instead of leaking future activity frames.
   */
  sessionId: string | null;
  /**
   * True while the connect-time replay batch is being written. The client is
   * registered in `clients` before replay (so publishes racing the replay are
   * captured, not lost), but while this flag is set `publishActivity` buffers
   * rows in `pending` instead of sending: a live row must never overtake
   * replayed rows or advance `lastSeq` past a replay gap. Buffered rows are
   * flushed in seq order, deduped by cursor, once replay finishes. Replay
   * itself is synchronous today, but this keeps the invariant if an `await`
   * is ever introduced into the replay block.
   */
  replaying: boolean;
  pending: ActivityEventRow[];
  send: (row: ActivityEventRow) => void;
  close: () => void;
}

/** The only row fields visibility needs; full activity rows satisfy this. */
export interface ActivityVisibilityRow {
  actor_id?: string | null;
  action?: string | null;
  entity_type?: string | null;
  entity_id?: string | null;
  before_json?: string | null;
  after_json?: string | null;
  /** Computed in the light replay scan to avoid loading full snapshots. */
  private_sidecar?: number | boolean | null;
}

/**
 * Internal persistTask sidecars can contain account-private data (tag ids,
 * delivery/exception snapshots). Only the actor may see a row that carries
 * one; everyone else gets the activity row withheld.
 */
export function activityHasPrivateSidecar(
  afterJson: string | null | undefined,
  beforeJson?: string | null,
): boolean {
  return (
    (typeof afterJson === "string" && afterJson.includes('"__txWork"')) ||
    (typeof beforeJson === "string" && beforeJson.includes('"__txWork"'))
  );
}

type DbHandle = ReturnType<typeof getDb>;
// Minimal structural view of a better-sqlite3 statement: prepare() without
// explicit bind-parameter generics yields get(...unknown[]), which matches.
interface PreparedStmt {
  get(...params: unknown[]): unknown;
}
type VisibilityStmtKey =
  | "task"
  | "list"
  | "delivery"
  | "subtask"
  | "attachment"
  | "tag"
  | "proposal";

// Prepared-statement cache keyed by DB handle identity (WeakMap), so a
// restore that swaps in a new handle can never reuse statements bound to
// the old one. getDb() returns the same sqlite object until close/restore,
// and each new handle is a distinct WeakMap key.
const visibilityStmtCache = new WeakMap<
  object,
  Partial<Record<VisibilityStmtKey, PreparedStmt>>
>();

function visibilityStmt(
  db: DbHandle,
  key: VisibilityStmtKey,
  sql: string,
): PreparedStmt {
  let perDb = visibilityStmtCache.get(db);
  if (!perDb) {
    perDb = {};
    visibilityStmtCache.set(db, perDb);
  }
  let stmt = perDb[key];
  if (!stmt) {
    stmt = db.prepare(sql);
    perDb[key] = stmt;
  }
  return stmt;
}

/**
 * Multi-account isolation. Activity rows do not carry a target user, so the
 * stream scopes user actions by actor_id and scheduler/system actions by the
 * entity they touched. A row that cannot be attributed is not broadcast.
 */
export function activityVisibleTo(
  row: ActivityVisibilityRow,
  userId: string,
): boolean {
  if (row.actor_id === userId) return true;
  // Tag ids are account-private; another shared-task viewer must not receive
  // the actor's tag-id snapshots over SSE, nor a persistTask sidecar that
  // carries private tag/delivery/exception data. Only the actor sees them.
  if (row.action === "task.tags.update") return false;
  if (
    row.private_sidecar === 1 ||
    row.private_sidecar === true ||
    activityHasPrivateSidecar(row.after_json, row.before_json)
  ) {
    return false;
  }
  const db = getDb();
  try {
    if (row.entity_type === "task" && row.entity_id) {
      const task = visibilityStmt(
        db,
        "task",
        `SELECT 1 AS ok FROM tasks t
            WHERE t.id = ? AND (${TASK_ACCESS_SQL})`,
      ).get(row.entity_id, userId, userId, userId) as
        | { ok: number }
        | undefined;
      return Boolean(task);
    }
    if (row.entity_type === "list" && row.entity_id) {
      const list = visibilityStmt(
        db,
        "list",
        `SELECT 1 AS ok FROM lists l
            WHERE l.id = ? AND (l.user_id = ? OR EXISTS (
              SELECT 1 FROM list_members lm
               WHERE lm.list_id = l.id AND lm.user_id = ?
            ))`,
      ).get(row.entity_id, userId, userId) as { ok: number } | undefined;
      return Boolean(list);
    }
    if (row.entity_type === "delivery" && row.entity_id) {
      // Task access is not enough for delivery rows: a shared-list member must
      // not see another recipient's push status or error text. Match the push
      // subscription owner, then require task access.
      const delivery = visibilityStmt(
        db,
        "delivery",
        `SELECT 1 AS ok FROM deliveries d
             JOIN tasks t ON t.id = d.task_id
            WHERE d.id = ? AND (
              EXISTS (
                SELECT 1 FROM push_subscriptions ps
                 WHERE ps.id = d.subscription_id AND ps.user_id = ?
              )
            ) AND (${TASK_ACCESS_SQL})`,
      ).get(row.entity_id, userId, userId, userId, userId) as
        | { ok: number }
        | undefined;
      return Boolean(delivery);
    }
    if (row.entity_type === "subtask" && row.entity_id) {
      const subtask = visibilityStmt(
        db,
        "subtask",
        `SELECT 1 AS ok FROM subtasks s
             JOIN tasks t ON t.id = s.task_id
            WHERE s.id = ? AND (${TASK_ACCESS_SQL})`,
      ).get(row.entity_id, userId, userId, userId) as
        | { ok: number }
        | undefined;
      return Boolean(subtask);
    }
    if (row.entity_type === "attachment" && row.entity_id) {
      const attachment = visibilityStmt(
        db,
        "attachment",
        `SELECT 1 AS ok FROM attachments a
             JOIN tasks t ON t.id = a.task_id
            WHERE a.id = ? AND (${TASK_ACCESS_SQL})`,
      ).get(row.entity_id, userId, userId, userId) as
        | { ok: number }
        | undefined;
      return Boolean(attachment);
    }
    if (row.entity_type === "tag" && row.entity_id) {
      const tag = visibilityStmt(
        db,
        "tag",
        "SELECT 1 AS ok FROM tags WHERE id = ? AND user_id = ?",
      ).get(row.entity_id, userId) as { ok: number } | undefined;
      return Boolean(tag);
    }
    if (row.entity_type === "brief") {
      return row.actor_id === userId;
    }
    if (row.entity_type === "proposal" && row.entity_id) {
      // Per-user (ADR-06): only the proposing account sees its proposal
      // activity. In the default owner-only mode this is equivalent to the
      // old owner check because every proposal belongs to the owner.
      const proposal = visibilityStmt(
        db,
        "proposal",
        `SELECT 1 AS ok FROM proposals
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      ).get(row.entity_id, userId) as { ok: number } | undefined;
      return Boolean(proposal);
    }
  } catch {
    return false;
  }
  return false;
}

const clients = new Set<SseClient>();

/**
 * True while the stream's authenticating session still exists, is unrevoked,
 * unexpired (idle + absolute), and belongs to a live user. Mirrors the checks
 * in authenticateRequest so SSE cannot outlive the cookie it was opened with.
 */
function isSseSessionValid(sessionId: string): boolean {
  try {
    const now = nowIso();
    const row = getDb()
      .prepare(
        `SELECT 1 AS ok FROM sessions s
           JOIN users u ON u.id = s.user_id
          WHERE s.id = ? AND s.revoked_at IS NULL AND s.deleted_at IS NULL
            AND s.expires_at > ? AND s.absolute_expires_at > ?
            AND u.deleted_at IS NULL`,
      )
      .get(sessionId, now, now) as { ok: number } | undefined;
    return Boolean(row);
  } catch {
    return false;
  }
}

/**
 * Close every live stream bound to one session. Called by logout, login
 * rotation, password change (for every revoked/rotated session), and explicit
 * session revocation. Out-of-band revocations (CLI password reset) and expiry
 * are caught by the DB revalidation on heartbeat/publish.
 */
export function closeSseClientsForSession(sessionId: string): number {
  let closedCount = 0;
  for (const client of [...clients]) {
    if (client.sessionId !== sessionId) continue;
    closedCount += 1;
    try {
      client.close();
    } catch {
      clients.delete(client);
    }
  }
  return closedCount;
}

/**
 * Revalidate every bound stream against the sessions table and close any
 * whose session is gone/expired. The per-stream heartbeat performs the same
 * check for its own client; exported for tests and maintenance hooks.
 */
export function revalidateSseClients(): number {
  let closedCount = 0;
  for (const client of [...clients]) {
    if (!client.sessionId) continue;
    if (isSseSessionValid(client.sessionId)) continue;
    closedCount += 1;
    try {
      client.close();
    } catch {
      clients.delete(client);
    }
  }
  return closedCount;
}

function parseJson(value: string | null | undefined): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function numericRev(value: unknown): number {
  if (value && typeof value === "object" && "rev" in value) {
    const rev = (value as { rev?: unknown }).rev;
    if (typeof rev === "number" && Number.isFinite(rev)) return Math.max(0, rev);
  }
  return 0;
}

/** SSE envelope for one `activity` row (§5). */
export function activityEnvelope(row: ActivityEventRow): SseEnvelope {
  const after = parseJson(row.after_json);
  const before = parseJson(row.before_json);
  return {
    v: 1,
    id: String(row.seq),
    type: row.action,
    at: row.created_at,
    entity: {
      kind: row.entity_type ?? "activity",
      id: row.entity_id ?? String(row.seq),
      rev: numericRev(after),
    },
    data: {
      ...(row.actor ? { actor: row.actor } : {}),
      ...(row.summary ? { summary: row.summary } : {}),
      before,
      after,
    },
  };
}

/**
 * Publish rows committed by the scheduler (or any other in-process writer).
 * Rows are silently ignored for clients that already received them from
 * replay or an earlier publish, which keeps the at-least-once bus harmless.
 */
export function publishActivity(rows: ActivityEventRow[]): void {
  if (rows.length === 0) return;
  for (const client of [...clients]) {
    // Never deliver a new frame to a stream whose session was revoked or
    // expired out-of-band (e.g. CLI password reset) before the heartbeat runs.
    if (client.sessionId && !isSseSessionValid(client.sessionId)) {
      client.close();
      continue;
    }
    for (const row of rows) {
      if (row.seq <= client.lastSeq) continue;
      if (client.userId && !activityVisibleTo(row, client.userId)) continue;
      if (client.replaying) {
        // Replay is in flight: buffer instead of sending so a live row can
        // never jump ahead of (and permanently skip) replayed rows. The
        // handler flushes `pending` in seq order after replay, deduped by
        // cursor; visibility was already checked above.
        client.pending.push(row);
        continue;
      }
      try {
        client.send(row);
        // The send closure advances its local cursor for replay; the shared
        // poll cursor lives on the client. Without this the poll re-reads and
        // re-sends the same row every second.
        client.lastSeq = row.seq;
      } catch {
        // A dead socket will be cleaned up by its close handler.
      }
    }
  }
}

/**
 * Post-commit hook for REST writes: publish the newest activity row for the
 * entity that just changed. The row is written inside the mutation's
 * transaction, so this must be called after it commits.
 */
export function publishLatestActivity(
  entityType: string,
  entityId: string,
): void {
  try {
    const row = getDb()
      .prepare(
        `SELECT * FROM activity WHERE entity_type = ? AND entity_id = ?
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(entityType, entityId) as ActivityEventRow | undefined;
    if (row) publishActivity([row]);
  } catch {
    // Best effort: explicit callers tolerate a closed or swapping handle.
  }
}

/**
 * Publish one exact activity row by seq. Used by the domain post-commit hook;
 * if the surrounding transaction rolled back, the seq does not exist and this
 * is a no-op.
 */
export function publishActivitySeq(seq: number): void {
  try {
    const row = getDb()
      .prepare(
        `SELECT seq, batch_id, actor, actor_id, action, entity_type, entity_id,
                before_json, after_json, summary, created_at
           FROM activity WHERE seq = ?`,
      )
      .get(seq) as ActivityEventRow | undefined;
    if (row) publishActivity([row]);
  } catch {
    // Best effort: a restore may be swapping the handle.
  }
}

export function connectedSseClients(): number {
  return clients.size;
}

/**
 * After a restore the activity seq space can jump backwards or be wholly
 * replaced. Existing streams hold a `Last-Event-ID` from the old database, so
 * close them: clients reconnect without a stale cursor and bootstrap against
 * the new DB. This is deliberately a hard close rather than a synthetic event
 * (the old cursor is no longer meaningful).
 */
export function invalidateSseClients(): number {
  const count = clients.size;
  for (const client of [...clients]) {
    try {
      client.close();
    } catch {
      clients.delete(client);
    }
  }
  clients.clear();
  sseUserCounts.clear();
  return count;
}

/**
 * Close every stream before a live restore closes the SQLite handle. Clients
 * reconnect without a stale cursor afterwards; the maintenance gate keeps new
 * streams out until the database is live again.
 */
export function pauseSseAndCloseClients(): number {
  return invalidateSseClients();
}

/**
 * SSE connection caps (DoS hardening). Streams are long-lived: without a
 * ceiling, one account (or a botnet of sessions) can pin the event loop and
 * starve the scheduler tick. The per-user cap returns 429 (the caller holds
 * its fair share); a saturated server returns 503 (transient, retryable).
 *
 * Tunables: SSE_MAX_CONNECTIONS (global, default 100),
 * SSE_MAX_CONNECTIONS_PER_USER (default 10). A parsed value <= 0 disables
 * that class entirely (unlimited). Missing, empty, or unparseable values
 * fall back to the defaults above — they are NOT treated as unlimited.
 */
export function sseConnectionLimits(
  env: NodeJS.ProcessEnv = process.env,
): { maxTotal: number; maxPerUser: number } {
  const parse = (raw: string | undefined, fallback: number): number => {
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isSafeInteger(n) ? n : fallback;
  };
  return {
    maxTotal: parse(env["SSE_MAX_CONNECTIONS"], 100),
    maxPerUser: parse(env["SSE_MAX_CONNECTIONS_PER_USER"], 10),
  };
}

const sseUserCounts = new Map<string, number>();

export function sseUserConnectionCount(userId: string): number {
  return sseUserCounts.get(userId) ?? 0;
}

export function tryAcquireSseSlot(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true } | { ok: false; code: "user_full" | "global_full" } {
  const { maxTotal, maxPerUser } = sseConnectionLimits(env);
  // A parsed cap <= 0 means unlimited for that class (see above); only a
  // positive cap can be saturated. Slot bookkeeping below is unchanged, so
  // releaseSseSlot stays symmetric whether or not a class is capped.
  if (maxPerUser > 0 && sseUserConnectionCount(userId) >= maxPerUser) {
    return { ok: false, code: "user_full" };
  }
  if (maxTotal > 0 && clients.size >= maxTotal) {
    return { ok: false, code: "global_full" };
  }
  sseUserCounts.set(userId, sseUserConnectionCount(userId) + 1);
  return { ok: true };
}

export function releaseSseSlot(userId: string): void {
  const current = sseUserConnectionCount(userId);
  if (current <= 1) sseUserCounts.delete(userId);
  else sseUserCounts.set(userId, current - 1);
}

/** Test hook: drop all slot bookkeeping (clients are tracked per-socket). */
export function resetSseSlots(): void {
  sseUserCounts.clear();
}

function writeRaw(res: ServerResponse, chunk: string): boolean {
  return res.write(chunk);
}

/** Resolve once a backpressured response can accept more data or closes. */
function waitForDrain(
  res: ServerResponse,
  isClosed: () => boolean,
): Promise<void> {
  if (isClosed() || res.destroyed || res.writableEnded) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const done = (): void => {
      res.off("drain", done);
      res.off("close", done);
      res.off("error", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
    res.once("error", done);
  });
}

/** Write one replay frame and wait for `drain` when the socket is full. */
async function writeReplayFrame(
  res: ServerResponse,
  chunk: string,
  isClosed: () => boolean,
): Promise<void> {
  if (isClosed()) return;
  if (!writeRaw(res, chunk)) {
    await waitForDrain(res, isClosed);
  }
}

function formatActivity(row: ActivityEventRow): string {
  // No `event:` line: EventSource's default `message` listener receives every
  // activity envelope. `hello` uses a named event so it is easy to ignore.
  return `id: ${row.seq}\ndata: ${JSON.stringify(activityEnvelope(row))}\n\n`;
}

function formatHello(cursor: number): string {
  // The `id:` line makes EventSource remember the cursor even when no actual
  // activity arrived before a reconnect, so the next automatic reconnect
  // sends Last-Event-ID and cannot skip events created during the gap.
  return `id: ${cursor}\nevent: hello\ndata: ${JSON.stringify({
    v: 1,
    at: nowIso(),
    cursor,
    heartbeatMs: HEARTBEAT_MS,
  })}\n\n`;
}

export type SseResyncReason =
  | "malformed_cursor"
  | "cursor_clamped"
  | "replay_truncated"
  | "cursor_expired";

function formatResync(cursor: number, reason: SseResyncReason): string {
  // Named event like `hello`; the `id:` line makes EventSource adopt the
  // clamped/current cursor so a poisoned Last-Event-ID self-heals on the next
  // automatic reconnect instead of being resent forever.
  return `id: ${cursor}\nevent: resync\ndata: ${JSON.stringify({
    v: 1,
    type: "resync",
    at: nowIso(),
    cursor,
    reason,
  })}\n\n`;
}

export interface ResolvedSseCursor {
  /** Effective starting cursor, always within [0, maxSeq]. */
  cursor: number;
  /** True when a valid in-range cursor was supplied and replay should run. */
  replay: boolean;
  /** Set when the client must refetch bootstrap (gap events will not arrive). */
  resync?: SseResyncReason;
}

/**
 * Resolve a raw `Last-Event-ID` / `?lastEventId=` value against the current
 * MAX(seq). Pure (no DB) so the clamp rules are unit-testable:
 * - absent/empty → fresh connect at maxSeq, no replay;
 * - non-numeric or partially numeric (`12abc`) → fresh connect at maxSeq +
 *   resync (`malformed_cursor`): the client has no trustworthy baseline;
 * - fractional → truncated toward zero by `parseInt` ("12.9" → 12), as before;
 * - negative → clamped to 0 and replayed from the start;
 * - ahead of maxSeq (including > MAX_SAFE_INTEGER, restored-DB reconnects)
 *   → clamped to maxSeq + resync (`cursor_clamped`): publish dedupe by
 *   `seq <= lastSeq` would otherwise skip every future row forever.
 */
export function resolveSseCursor(
  raw: string | undefined,
  maxSeq: number,
): ResolvedSseCursor {
  const max = Number.isFinite(maxSeq) && maxSeq > 0 ? Math.trunc(maxSeq) : 0;
  if (raw === undefined || raw.trim() === "") {
    return { cursor: max, replay: false };
  }
  const trimmed = raw.trim();
  // Accept an integer with optional sign/fraction, but reject trailing junk
  // that parseInt would silently drop ("12abc" must not look like cursor 12).
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) {
    return { cursor: max, replay: false, resync: "malformed_cursor" };
  }
  const value = Number.parseInt(trimmed, 10);
  if (Number.isNaN(value)) {
    return { cursor: max, replay: false, resync: "malformed_cursor" };
  }
  if (value > max) {
    return { cursor: max, replay: false, resync: "cursor_clamped" };
  }
  if (value < 0) {
    return { cursor: 0, replay: true };
  }
  return { cursor: value, replay: true };
}

function readRawLastEventId(req: FastifyRequest): string | undefined {
  const header = req.headers["last-event-id"];
  const rawHeader = Array.isArray(header) ? header[0] : header;
  const query = (req.query as { lastEventId?: unknown } | undefined)
    ?.lastEventId;
  const raw = rawHeader ?? (typeof query === "string" ? query : undefined);
  return raw === undefined ? undefined : String(raw);
}

/** Raw rows scanned by the backlog counter before treating it as exceeded. */
export const REPLAY_SCAN_CAP = 25_000;

interface ActivityLightRow {
  seq: number;
  actor_id: string | null;
  action: string | null;
  entity_type: string | null;
  entity_id: string | null;
  private_sidecar: number;
  byte_size: number;
}

function loadActivityRowsLight(
  since: number,
  limit: number,
): ActivityLightRow[] {
  return getDb()
    .prepare(
      `SELECT seq, actor_id, action, entity_type, entity_id,
              CASE WHEN instr(COALESCE(after_json, ''), '"__txWork"') > 0
                     OR instr(COALESCE(before_json, ''), '"__txWork"') > 0
                   THEN 1 ELSE 0 END AS private_sidecar,
              (length(CAST(COALESCE(before_json, '') AS BLOB))
               + length(CAST(COALESCE(after_json, '') AS BLOB))
               + length(CAST(COALESCE(summary, '') AS BLOB))
               + 512) AS byte_size
       FROM activity WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
    )
    .all(since, limit) as ActivityLightRow[];
}

/**
 * Count visible rows and payload bytes behind `cursor`, stopping as soon as
 * either exceeds REPLAY_MAX / REPLAY_MAX_BYTES. Used before replay so an
 * over-long/oversized backlog yields one `resync` frame instead of thousands
 * of doomed frames followed by a silent live jump. Visibility needs no JSON
 * parsing, so the scan selects light columns plus SQL-computed byte lengths.
 * Scanning more than `scanCap` raw rows (mostly invisible to this user) also
 * treats the backlog as exceeded - the same resync path - instead of scanning
 * an unbounded history; exactness below the cap is unchanged.
 */
export function visibleBacklogExceedsReplayMax(
  cursor: number,
  userId: string | null,
  options: { scanCap?: number; replayMax?: number; maxBytes?: number } = {},
): boolean {
  const scanCap = options.scanCap ?? REPLAY_SCAN_CAP;
  const replayMax = options.replayMax ?? REPLAY_MAX;
  const maxBytes = options.maxBytes ?? REPLAY_MAX_BYTES;
  let counted = 0;
  let scanned = 0;
  let bytes = 0;
  let since = cursor;
  for (;;) {
    const rows = loadActivityRowsLight(since, 500);
    if (rows.length === 0) return false;
    for (const row of rows) {
      scanned += 1;
      if (scanned > scanCap) return true;
      if (!userId || activityVisibleTo(row, userId)) {
        counted += 1;
        bytes += row.byte_size ?? 0;
        if (counted > replayMax || bytes > maxBytes) return true;
      }
      since = row.seq;
    }
    if (rows.length < 500) return false;
  }
}

function loadActivityRows(
  since: number,
  limit = REPLAY_BATCH,
): ActivityEventRow[] {
  return getDb()
    .prepare(
      `SELECT seq, batch_id, actor, actor_id, action, entity_type, entity_id,
              before_json, after_json, summary, created_at
       FROM activity WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
    )
    .all(since, limit) as ActivityEventRow[];
}

function maxActivitySeq(): number {
  try {
    const row = getDb()
      .prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM activity")
      .get() as { m: number };
    return row?.m ?? 0;
  } catch {
    return 0;
  }
}

/**
 * Collect Set-Cookie headers Fastify would have emitted on a normal reply.
 * `@fastify/cookie` queues `reply.setCookie` values and only serializes them
 * in its `onSend` hook, which never runs after `reply.hijack()`. A rolling
 * session slide stashes the cookie on the request, so serialize that stash
 * explicitly for the raw SSE response (preferring any header already set).
 */
function rawSetCookieHeaders(
  req: FastifyRequest,
  reply: FastifyReply,
): string[] | undefined {
  const headers: string[] = [];
  const existing = reply.getHeader("set-cookie");
  if (Array.isArray(existing)) {
    for (const value of existing) headers.push(String(value));
  } else if (existing !== undefined) {
    headers.push(String(existing));
  }
  const stash = (req as unknown as RequestWithSessionCookieStash)
    .sessionCookieToSet;
  if (stash) {
    try {
      const serialized = reply.server.serializeCookie(
        stash.name,
        stash.value,
        stash.options,
      );
      if (!headers.some((value) => value.startsWith(`${stash.name}=`))) {
        headers.push(serialized);
      }
    } catch {
      // Best-effort: the DB session slide still stands.
    }
  }
  return headers.length > 0 ? headers : undefined;
}

/**
 * First retained activity seq strictly after `cursor`, or null when no row
 * remains after it. Retention preserves trashed `list.delete` rows at low
 * seq values, so comparing the client cursor against the global MIN(seq)
 * would mask a pruned gap immediately after the cursor.
 */
function firstActivitySeqAfter(cursor: number): number | null {
  try {
    const row = getDb()
      .prepare("SELECT MIN(seq) AS m FROM activity WHERE seq > ?")
      .get(cursor) as { m: number | null };
    return typeof row?.m === "number" ? row.m : null;
  } catch {
    return null;
  }
}

export async function sseHandler(
  req: FastifyRequest,
  reply: FastifyReply,
  options: { userId?: string; sessionId?: string } = {},
): Promise<void> {
  const slotUser = options.userId ?? "anonymous";
  const acquired = tryAcquireSseSlot(slotUser);
  if (!acquired.ok) {
    // No hijack: answer with problem+json before the stream starts.
    if (acquired.code === "user_full") {
      sendProblem(req, reply, 429, "Too Many Requests", {
        detail: "Too many live event streams for this account. Close a tab and retry.",
        code: "rate_limited",
      });
      return;
    }
    reply.header("retry-after", "30");
    sendProblem(req, reply, 503, "Service Unavailable", {
      detail: "The event stream is saturated. Retry shortly.",
      code: "server_busy",
    });
    return;
  }
  const setCookieHeaders = rawSetCookieHeaders(req, reply);
  reply.hijack();
  const res = reply.raw;

  // A throw between acquiring the slot and registering the close handler used
  // to leak the slot for the life of the process.
  try {
    const responseHeaders: Record<string, string | string[]> = {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      // Caddy/compression must not buffer this stream. `identity` is a harmless
      // belt-and-braces hint if an upstream proxy honours it.
      "content-encoding": "identity",
    };
    if (setCookieHeaders) responseHeaders["set-cookie"] = setCookieHeaders;
    res.writeHead(200, responseHeaders);
    try {
      res.flushHeaders?.();
    } catch {
      // ignore
    }
    try {
      req.raw.socket?.setNoDelay(true);
      req.raw.socket?.setTimeout(0);
    } catch {
      // Best-effort socket tuning.
    }
  } catch (error) {
    releaseSseSlot(slotUser);
    try {
      res.end();
    } catch {
      // already closed
    }
    throw error;
  }

  let closed = false;
  let lastSeq = 0;
  let heartbeat: ReturnType<typeof setInterval> | null = null;

  const client: SseClient = {
    lastSeq: 0,
    userId: options.userId ?? null,
    sessionId: options.sessionId ?? null,
    replaying: false,
    pending: [],
    send: (row) => {
      if (closed) return;
      try {
        writeRaw(res, formatActivity(row));
        // Keep the replay cursor in sync with the publish bus so a
        // reconnecting client does not receive the row twice.
        lastSeq = Math.max(lastSeq, row.seq);
      } catch {
        close();
      }
    },
    close: () => close(),
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    client.pending.length = 0;
    clients.delete(client);
    releaseSseSlot(slotUser);
    try {
      res.end();
    } catch {
      // already closed
    }
  };

  const onClose = (): void => close();
  // IncomingMessage 'close' fires when the request stream completes (right
  // after headers for a GET), not when the connection drops. Listen on the
  // socket and the response instead so the stream stays open.
  const socket = req.raw.socket;
  socket?.on("close", onClose);
  socket?.on("error", onClose);
  res.on("close", onClose);
  res.on("error", onClose);

  res.write("retry: 3000\n\n");

  // Replay after Last-Event-ID, or start at the current cursor on a fresh
  // connection (bootstrap already fetched the full snapshot). The requested
  // cursor is clamped into [0, MAX(seq)] (see resolveSseCursor) so a stale or
  // poisoned cursor — e.g. reconnecting after a restore to an older DB —
  // heals immediately instead of skipping every future publish forever.
  const resolved = resolveSseCursor(
    readRawLastEventId(req),
    maxActivitySeq(),
  );
  lastSeq = resolved.cursor;
  client.lastSeq = lastSeq;
  let resyncReason = resolved.resync;
  let replay = resolved.replay;
  if (replay) {
    const oldestSeqAfterCursor = firstActivitySeqAfter(lastSeq);
    if (
      oldestSeqAfterCursor !== null &&
      oldestSeqAfterCursor > lastSeq + 1
    ) {
      // Retention/cleanup deleted rows immediately after the client's
      // cursor: replaying only the retained tail would silently skip the
      // pruned gap, so resync and let bootstrap refetch the current state.
      resyncReason = "cursor_expired";
      replay = false;
      lastSeq = maxActivitySeq();
      client.lastSeq = lastSeq;
    } else if (visibleBacklogExceedsReplayMax(lastSeq, client.userId)) {
      // More visible rows/bytes sit behind the cursor than one replay may
      // send. Sending REPLAY_MAX frames and then jumping live would
      // permanently skip the middle of the backlog; instead resync from the
      // current MAX(seq) and let the client's bootstrap refetch fill the gap.
      resyncReason = "replay_truncated";
      replay = false;
      lastSeq = maxActivitySeq();
      client.lastSeq = lastSeq;
    }
  }

  // Register BEFORE replay: publishes racing the replay are buffered on the
  // client (see `replaying`) and flushed in seq order below, so no committed
  // row can fall between the replay snapshot and the live bus. There must be
  // no `await` between registering and clearing `replaying` other than via
  // that buffer — do not add one without keeping the flush.
  client.replaying = true;
  clients.add(client);
  await writeReplayFrame(res, formatHello(lastSeq), () => closed);
  if (!closed && resyncReason) {
    await writeReplayFrame(
      res,
      formatResync(lastSeq, resyncReason),
      () => closed,
    );
  }

  if (replay && !closed) {
    let replayed = 0;
    let replayedBytes = 0;
    try {
      let rows = loadActivityRows(lastSeq);
      while (!closed && rows.length > 0 && replayed < REPLAY_MAX) {
        let budgetExceeded = false;
        for (const row of rows) {
          if (closed) break;
          if (row.seq <= lastSeq) continue;
          if (client.userId && !activityVisibleTo(row, client.userId)) {
            lastSeq = row.seq;
            client.lastSeq = row.seq;
            continue;
          }
          const frame = formatActivity(row);
          const frameBytes = Buffer.byteLength(frame, "utf8");
          if (replayedBytes + frameBytes > REPLAY_MAX_BYTES) {
            // Pre-scan under-estimated (e.g. JSON re-serialization expansion)
            // or history grew during replay: stop shipping frames and resync
            // from the current MAX(seq), matching the truncated path.
            resyncReason = "replay_truncated";
            replay = false;
            budgetExceeded = true;
            lastSeq = maxActivitySeq();
            client.lastSeq = lastSeq;
            await writeReplayFrame(
              res,
              formatResync(lastSeq, resyncReason),
              () => closed,
            );
            break;
          }
          await writeReplayFrame(res, frame, () => closed);
          replayedBytes += frameBytes;
          replayed += 1;
          lastSeq = row.seq;
          client.lastSeq = row.seq;
        }
        if (!replay || budgetExceeded || closed || rows.length < REPLAY_BATCH) {
          break;
        }
        rows = loadActivityRows(lastSeq);
      }
    } catch {
      // Replay is best-effort; live writes publish after commit.
    }
  }

  client.replaying = false;
  if (!closed && client.pending.length > 0) {
    const buffered = client.pending.splice(0).sort((a, b) => a.seq - b.seq);
    for (const row of buffered) {
      if (closed) break;
      if (row.seq <= lastSeq) continue;
      client.send(row);
      client.lastSeq = row.seq;
    }
  }
  if (closed) return;

  heartbeat = setInterval(() => {
    if (closed) return;
    if (client.sessionId && !isSseSessionValid(client.sessionId)) {
      close();
      return;
    }
    try {
      writeRaw(res, `: heartbeat ${nowIso()}\n\n`);
    } catch {
      close();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

}
