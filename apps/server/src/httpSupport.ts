/**
 * Shared HTTP mutation support (F1).
 *
 * Every domain route used to carry its own copy of If-Match parsing, the
 * `operations` replay shape, sha256 hashing, and an after-commit publish hook.
 * The copies drifted: some replayed a different payload under the same
 * Idempotency-Key, some silently executed a second write, and tags emitted a
 * problem body without `traceId`/`current`. This module is the single owner of
 * those concerns.
 *
 * Payload hashes are versioned (`v2:`). Operation rows written before this
 * module existed have an unversioned hash; they are treated as legacy and
 * replayed, so an in-flight retry does not turn into a spurious 409 after a
 * deploy. New rows always carry the prefix.
 */
import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { getDb } from "@morrow/db";
import { etagForRev, nowIso, parseIfMatch, problem } from "@morrow/shared";
import { preconditionRequired, sendProblem } from "./errors.js";
import { publishLatestActivity } from "./sse.js";

export interface ConflictCurrent {
  id: string;
  rev: number;
  updatedAt: string;
  title: string;
}

/**
 * 409/412 responses carry the current compact representation + strong ETag so
 * the client conflict resolver can reload/overwrite without another fetch.
 */
export function sendCurrentProblem(
  req: FastifyRequest,
  reply: FastifyReply,
  status: 409 | 412,
  code: string,
  detail: string,
  current: ConflictCurrent,
): FastifyReply {
  const traceId = (req.id ?? "") as string;
  return reply
    .code(status)
    .header("content-type", "application/problem+json")
    .header("cache-control", "no-store")
    .header("ETag", etagForRev(current.rev))
    .send({
      ...problem(status, status === 409 ? "Conflict" : "Precondition Failed", {
        detail,
        code,
        ...(traceId ? { traceId } : {}),
      }),
      current,
    });
}

/** 428 when missing, 412 (+ current representation, ETag) when stale. */
export function checkIfMatch(
  req: FastifyRequest,
  reply: FastifyReply,
  current: ConflictCurrent,
): boolean {
  const raw = req.headers["if-match"];
  if (raw === undefined) {
    preconditionRequired(req, reply);
    return false;
  }
  const want = parseIfMatch(raw);
  if (want === null || want !== current.rev) {
    sendCurrentProblem(
      req,
      reply,
      412,
      "stale_revision",
      `Stale revision. Current rev is ${current.rev}.`,
      current,
    );
    return false;
  }
  return true;
}

/** Alias used by older M1 route modules. */
export const requireIfMatch = checkIfMatch;

/**
 * Read and validate `Idempotency-Key`.
 *
 * A key longer than 128 characters used to be silently ignored, which turned a
 * retry into a duplicate write. Fail closed instead: the caller sends a 400
 * with `invalid_idempotency_key` and writes nothing. Missing/blank headers are
 * still "no key" and are accepted.
 */
export type IdempotencyKeyCheck =
  | { ok: true; key: string | null }
  | { ok: false };

export function checkIdempotencyKey(
  req: FastifyRequest,
  reply: FastifyReply,
): IdempotencyKeyCheck {
  const raw = req.headers["idempotency-key"];
  if (raw === undefined) return { ok: true, key: null };
  if (typeof raw !== "string") return { ok: true, key: null };
  const key = raw.trim();
  if (key === "") return { ok: true, key: null };
  if (key.length > 128) {
    sendProblem(req, reply, 400, "Bad Request", {
      detail: "Idempotency-Key must be 128 characters or fewer.",
      code: "invalid_idempotency_key",
    });
    return { ok: false };
  }
  return { ok: true, key };
}

export function sha256Json(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const PAYLOAD_HASH_PREFIX = "v2:";

/** Versioned hash stored in `operations.payload_hash`. */
export function payloadHashFor(value: unknown): string {
  return `${PAYLOAD_HASH_PREFIX}${sha256Json(value)}`;
}

export interface OperationCache {
  result_json: string;
  payload_hash: string | null;
}

export function lookupOperation(opId: string): OperationCache | null {
  try {
    const row = getDb()
      .prepare("SELECT result_json, payload_hash FROM operations WHERE op_id = ?")
      .get(opId) as OperationCache | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

/**
 * Replay a stored operation result. Returns null when the row is corrupt so
 * the caller can fall through to normal handling.
 */
export function replayResult(
  reply: FastifyReply,
  prior: OperationCache,
  options: { rev?: number; status?: number; etag?: boolean } = {},
): FastifyReply | null {
  try {
    const body = JSON.parse(prior.result_json) as { rev?: number };
    const rev =
      typeof body.rev === "number"
        ? body.rev
        : typeof options.rev === "number"
          ? options.rev
          : 1;
    let response = reply
      .code(options.status ?? 200)
      .header("idempotent-replayed", "true");
    if (options.etag !== false) response = response.header("ETag", etagForRev(rev));
    return response.send(JSON.parse(prior.result_json));
  } catch {
    return null;
  }
}

/**
 * The idempotency gate. Missing row → null (proceed). Same payload → replay.
 * Different payload under the same key → 409 `idempotency_conflict`; silently
 * replaying stale data or performing a second mutation is a contract break.
 *
 * Legacy unversioned hashes replay without a comparison: a retry queued before
 * the `v2:` rollout must not fail just because the hash format changed.
 */
export function replayOrConflict(
  req: FastifyRequest,
  reply: FastifyReply,
  opId: string | null,
  payloadHash: string | null,
  options: { rev?: number; status?: number; etag?: boolean } = {},
): FastifyReply | null {
  if (!opId) return null;
  const prior = lookupOperation(opId);
  if (!prior) return null;
  if (
    payloadHash !== null &&
    prior.payload_hash !== null &&
    prior.payload_hash !== payloadHash &&
    prior.payload_hash.startsWith(PAYLOAD_HASH_PREFIX)
  ) {
    return sendProblem(req, reply, 409, "Conflict", {
      detail:
        "That Idempotency-Key was already used with a different payload. Retry with a new key.",
      code: "idempotency_conflict",
    });
  }
  return replayResult(reply, prior, options);
}

/** Called inside the write transaction: rolls back with the mutation. */
export function storeOperationTx(opts: {
  opId: string;
  kind: string;
  entityId: string | null;
  baseRev: number | null;
  payloadHash: string | null;
  result: unknown;
}): void {
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO operations
         (op_id, kind, entity_id, base_rev, payload_hash, result_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.opId,
      opts.kind,
      opts.entityId,
      opts.baseRev,
      opts.payloadHash,
      JSON.stringify(opts.result),
      nowIso(),
    );
}

export function writeActivityTx(opts: {
  batchId: string;
  opId: string | null;
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  before: unknown;
  after: unknown;
  summary: string;
  actor?: string;
}): void {
  getDb()
    .prepare(
      `INSERT INTO activity
         (batch_id, op_id, actor, actor_id, action, entity_type,
          entity_id, before_json, after_json, summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.batchId,
      opts.opId,
      opts.actor ?? "user",
      opts.actorId,
      opts.action,
      opts.entityType,
      opts.entityId,
      JSON.stringify(opts.before ?? null),
      JSON.stringify(opts.after ?? null),
      opts.summary,
      nowIso(),
    );
}

/** M2 SSE fan-out hook, called after a successful commit. */
export function publishAfterCommit(event: {
  type: string;
  entityKind: string;
  entityId: string;
  rev: number;
}): void {
  publishLatestActivity(event.entityKind, event.entityId);
}
