/**
 * Internal MCP Streamable HTTP endpoint (plan §1, §6, §8).
 *
 * - Stateless Streamable HTTP on :3001.
 * - Agent-network only: bind to MCP_HOST (compose sets the app's agent-network
 *   address), never 0.0.0.0, and never publish this port or proxy it through
 *   Caddy. Without MCP_HOST the listener falls back to 127.0.0.1 for local dev.
 * - /healthz is an unauthenticated liveness probe on that same agent-only
 *   listener; it inherits the bind address, so edge/Caddy cannot reach it.
 * - Bearer token hashed at rest, scoped read|write|propose, expiry, revoke,
 *   last_used, kill switch, constant-time compare.
 * - Host/Origin allowlist, body cap, HTTP rate limits, and per-tool quotas.
 * - Only the four morrow_* tools are registered. There is no delete tool.
 */
import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import Fastify from "fastify";
import { getDb, type BetterDb } from "@morrow/db";
import {
  createMcpHandler,
} from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  createRemindersMcpServer,
  MCP_TOOL_NAMES,
  quotas,
  randomToken,
  sha256,
  TaskStore,
  ownerUserId,
  type McpAuthContext,
} from "@morrow/agent";
import { isMaintenanceActive } from "./maintenance.js";
import { readSecret } from "./config.js";
import {
  notifyProposalCreated,
  type HermesNotifyOptions,
} from "./hermesNotify.js";

const MCP_ENABLED_KEY = "mcp.enabled";
const MCP_MAX_BODY_BYTES = 256 * 1024;
const MCP_HTTP_PER_MINUTE = 120;
const MCP_HTTP_PER_IP_PER_MINUTE = 240;

export interface McpTokenRecord {
  id: string;
  userId: string;
  name: string;
  tokenHash: string;
  scopes: Array<"read" | "write" | "propose">;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface McpAuth {
  tokenId: string;
  userId: string;
  scopes: string[];
}

/**
 * Owner-only is the shipped default (ADR-01). `per_user` opts a workspace into
 * ADR-06: members mint their own bearer, and every tool call acts as that
 * member. Anything other than the exact opt-in value stays restrictive.
 */
export type McpTenancy = "owner" | "per_user";

export function mcpTenancyMode(
  env: NodeJS.ProcessEnv = process.env,
): McpTenancy {
  return (env["MCP_TENANCY"] ?? "").trim().toLowerCase() === "per_user"
    ? "per_user"
    : "owner";
}

interface AuthenticatedRequest extends FastifyRequest {
  mcpAuth?: McpAuth;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const httpBuckets = new Map<string, RateBucket>();
const lastUsedWrite = new Map<string, number>();

function ownerIdFor(db: BetterDb): string | null {
  return ownerUserId(db) ?? null;
}

function parseScopes(raw: unknown): McpTokenRecord["scopes"] {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  return value.filter((scope): scope is "read" | "write" | "propose" =>
    scope === "read" || scope === "write" || scope === "propose",
  );
}

function readTokens(db: BetterDb, userId?: string): McpTokenRecord[] {
  try {
    const rows = db
      .prepare(
        `SELECT id, user_id, name, token_hash, scopes, created_at, expires_at,
                last_used_at, revoked_at
           FROM mcp_tokens
          ${userId ? "WHERE user_id = ?" : ""}
          ORDER BY created_at ASC, id ASC`,
      )
      .all(...(userId ? [userId] : [])) as Array<{
      id: string;
      user_id: string;
      name: string;
      token_hash: string;
      scopes: string;
      created_at: string;
      expires_at: string | null;
      last_used_at: string | null;
      revoked_at: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      name: row.name,
      tokenHash: row.token_hash,
      scopes: parseScopes(row.scopes),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      lastUsedAt: row.last_used_at,
      revokedAt: row.revoked_at,
    }));
  } catch {
    return [];
  }
}

export function mcpGloballyEnabled(db: BetterDb): boolean {
  if ((process.env["MCP_ENABLED"] ?? "").toLowerCase() === "false") return false;
  try {
    const row = db
      .prepare("SELECT value FROM settings WHERE key = ? AND deleted_at IS NULL")
      .get(MCP_ENABLED_KEY) as { value: string } | undefined;
    if (!row) return true;
    // The kill switch is security-sensitive: only an explicit stored `true`
    // enables the listener. A malformed row fails closed.
    return JSON.parse(row.value) === true;
  } catch {
    return false;
  }
}

export function setMcpEnabled(db: BetterDb, enabled: boolean): void {
  db.prepare(
    `INSERT INTO settings (key, value, rev, updated_at)
     VALUES (?, ?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value,
       rev = settings.rev + 1, updated_at = excluded.updated_at,
       deleted_at = NULL`,
  ).run(MCP_ENABLED_KEY, JSON.stringify(enabled), new Date().toISOString());
}

function readTokenFromEnv(): string | null {
  return readSecret("REMINDERS_MCP_TOKEN", "reminders_mcp_token");
}

/**
 * Upsert the primary token from REMINDERS_MCP_TOKEN. The plaintext token is
 * never persisted; only its SHA-256 hash reaches SQLite.
 *
 * Tombstone rule (deliberate, no env carve-out): a revoked `primary` row —
 * whether revoked individually, by rotation, or tombstoned at restore (see
 * `invalidateRestoredCredentials`) — is never re-activated here, even when the
 * env value has changed since revocation. A changed env secret is not treated
 * as an implicit reissue because a stale/compromised secret file is exactly
 * the artifact revocation is meant to defeat. The explicit operator reissue
 * path is the authenticated Settings flow (`rotateMcpToken`), which mints a
 * fresh token after login; env bootstrap only provisions a primary that has
 * never existed.
 */
export function ensureMcpTokenFromEnv(
  db: BetterDb = getDb(),
): McpTokenRecord | null {
  const token = readTokenFromEnv();
  if (!token) return null;
  const ownerId = ownerIdFor(db);
  if (!ownerId) return null;
  const hash = sha256(token);
  const existing = readTokens(db).find((record) => record.id === "primary");
  const now = new Date().toISOString();
  if (existing) {
    if (existing.tokenHash === hash) return existing;
    // A revoked token must stay revoked even if an old (or a new) env value
    // is still around. See the tombstone rule above; reissue is via rotation.
    if (existing.revokedAt) return existing;
    db.prepare(
      "UPDATE mcp_tokens SET token_hash = ?, created_at = ? WHERE id = 'primary'",
    ).run(hash, now);
    return { ...existing, tokenHash: hash, createdAt: now };
  }
  db.prepare(
    `INSERT OR IGNORE INTO mcp_tokens
       (id, user_id, name, token_hash, scopes, created_at)
     VALUES ('primary', ?, 'REMINDERS_MCP_TOKEN', ?, ?, ?)`,
  ).run(
    ownerId,
    hash,
    JSON.stringify(["read", "write", "propose"]),
    now,
  );
  return readTokens(db).find((record) => record.id === "primary") ?? null;
}

function timingSafeHashEqual(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false;
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function hashToken(token: string): string {
  return sha256(token);
}

export interface AuthenticateResult {
  ok: boolean;
  reason?: "missing" | "invalid" | "expired" | "revoked";
  auth?: McpAuth;
}

/** Validate a bearer token with a constant-time hash comparison. */
export function authenticateMcpToken(
  db: BetterDb,
  token: string | null,
): AuthenticateResult {
  if (!token) return { ok: false, reason: "missing" };
  if (!mcpGloballyEnabled(db)) return { ok: false, reason: "revoked" };
  const presented = hashToken(token);
  const tokens = readTokens(db);
  let match: McpTokenRecord | null = null;
  let matched = false;
  for (const record of tokens) {
    // Compare every hash to avoid an early-exit timing signal.
    if (timingSafeHashEqual(presented, record.tokenHash)) {
      matched = true;
      match = record;
    }
  }
  if (!matched || !match) return { ok: false, reason: "invalid" };
  if (match.revokedAt) return { ok: false, reason: "revoked" };
  if (match.expiresAt !== null && match.expiresAt !== undefined) {
    const expiresAtMs = Date.parse(match.expiresAt);
    // A non-null expiry that cannot be parsed is malformed, not
    // non-expiring: fail closed so a corrupted row cannot mint a permanent
    // bearer.
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
      return { ok: false, reason: "expired" };
    }
  }
  // A token is only as good as its account: a removed user cannot keep using
  // an old bearer, and owner-only tenancy must reject member tokens minted
  // while the workspace was in per_user mode.
  const user = db
    .prepare("SELECT id, role, deleted_at FROM users WHERE id = ?")
    .get(match.userId) as
    | { id: string; role: string; deleted_at: string | null }
    | undefined;
  if (!user) return { ok: false, reason: "invalid" };
  if (user.deleted_at !== null) return { ok: false, reason: "revoked" };
  if (mcpTenancyMode() === "owner" && user.role !== "owner") {
    return { ok: false, reason: "revoked" };
  }
  const last = lastUsedWrite.get(match.id) ?? 0;
  if (Date.now() - last > 60_000) {
    lastUsedWrite.set(match.id, Date.now());
    try {
      db.prepare(
        "UPDATE mcp_tokens SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL",
      ).run(new Date().toISOString(), match.id);
    } catch {
      // last_used is operational metadata; never fail auth for it.
    }
  }
  return {
    ok: true,
    auth: {
      tokenId: match.id,
      userId: match.userId,
      scopes: [...match.scopes],
    },
  };
}

export function rotateMcpToken(
  db: BetterDb = getDb(),
  name = "rotated",
  scopes: Array<"read" | "write" | "propose"> = ["read", "write", "propose"],
  userId: string | null = ownerIdFor(db),
): { token: string; record: McpTokenRecord } {
  const token = randomToken(32);
  const now = new Date().toISOString();
  if (!userId) {
    throw new Error("MCP tokens require an account.");
  }
  const record: McpTokenRecord = {
    id: `tok_${randomToken(9)}`,
    userId,
    name,
    tokenHash: hashToken(token),
    scopes,
    createdAt: now,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
  };
  const rotate = (): void => {
    // Rotation revokes that user's previous live tokens, including the env
    // bootstrap token. A restart with an old env cannot silently restore it.
    // Other users' bearers are never touched.
    db.prepare(
      "UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
    ).run(now, userId);
    db.prepare(
      `INSERT INTO mcp_tokens
         (id, user_id, name, token_hash, scopes, created_at, expires_at,
          last_used_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
    ).run(
      record.id,
      userId,
      record.name,
      record.tokenHash,
      JSON.stringify(record.scopes),
      record.createdAt,
    );
  };
  if (db.inTransaction) rotate();
  else db.transaction(rotate).immediate();
  return { token, record };
}

/**
 * Revoke every live bearer, or only one user's. Password changes and resets
 * pass the affected user; an owner-wide lockout may omit it.
 */
export function revokeAllMcpTokens(
  db: BetterDb = getDb(),
  userId?: string,
): number {
  const now = new Date().toISOString();
  const info = userId
    ? db
        .prepare(
          "UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
        )
        .run(now, userId)
    : db
        .prepare(
          "UPDATE mcp_tokens SET revoked_at = ? WHERE revoked_at IS NULL",
        )
        .run(now);
  return Number(info.changes);
}

export function revokeMcpToken(
  db: BetterDb,
  id: string,
  userId?: string,
): boolean {
  const now = new Date().toISOString();
  const info = userId
    ? db
        .prepare(
          "UPDATE mcp_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
        )
        .run(now, id, userId)
    : db
        .prepare(
          "UPDATE mcp_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        )
        .run(now, id);
  return Number(info.changes) > 0;
}

export function mcpStatus(
  db: BetterDb = getDb(),
  userId?: string,
): {
  enabled: boolean;
  tenancy: McpTenancy;
  tokens: Array<Omit<McpTokenRecord, "tokenHash">>;
} {
  return {
    enabled: mcpGloballyEnabled(db),
    tenancy: mcpTenancyMode(),
    tokens: readTokens(db, userId).map(({ tokenHash, ...rest }) => {
      void tokenHash;
      return rest;
    }),
  };
}

function hostnameOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.includes("://") ? value : `http://${value}`);
    return url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return null;
  }
}

function allowedHostnames(): string[] {
  const raw =
    process.env["MCP_ALLOWED_HOSTS"] ??
    "app,localhost,127.0.0.1,::1,[::1]";
  return raw
    .split(",")
    .map((entry) => entry.trim().replace(/^\[|\]$/g, "").toLowerCase())
    .filter(Boolean);
}

function hitHttpBucket(key: string, max: number): boolean {
  const now = Date.now();
  // The map is process-lifetime; sweep expired windows so a rotating key (or a
  // one-off bad actor) cannot grow it without bound.
  if (httpBuckets.size > 500) {
    for (const [bucketKey, bucket] of httpBuckets) {
      if (bucket.resetAt <= now) httpBuckets.delete(bucketKey);
    }
  }
  const existing = httpBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    httpBuckets.set(key, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  existing.count += 1;
  return existing.count <= max;
}

function jsonRpcError(
  reply: import("fastify").FastifyReply,
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
  id: unknown = null,
): void {
  for (const [key, value] of Object.entries(headers)) reply.header(key, value);
  void reply
    .code(status)
    .header("content-type", "application/json")
    .send({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate an `initialize` request before the SDK handler sees it. The SDK
 * surfaces a failed params schema as `-32603` with the raw Zod issue dump in
 * the message; an initialize with missing/invalid params is a client error,
 * so map the first failing field onto `-32602` with a sanitized message
 * (field path only, never the issue array). Valid requests return null and
 * keep the SDK's protocol-version negotiation untouched.
 */
function initializeParamsError(body: unknown): string | null {
  if (!isPlainRecord(body) || body["method"] !== "initialize") return null;
  const params = body["params"];
  if (params === undefined || params === null) {
    return "Invalid params: params is required.";
  }
  if (!isPlainRecord(params)) {
    return "Invalid params: params must be an object.";
  }
  if (typeof params["protocolVersion"] !== "string") {
    return "Invalid params: protocolVersion is required.";
  }
  const capabilities = params["capabilities"];
  if (capabilities === undefined || capabilities === null) {
    return "Invalid params: capabilities is required.";
  }
  if (!isPlainRecord(capabilities)) {
    return "Invalid params: capabilities must be an object.";
  }
  const clientInfo = params["clientInfo"];
  if (clientInfo === undefined || clientInfo === null) {
    return "Invalid params: clientInfo is required.";
  }
  if (!isPlainRecord(clientInfo)) {
    return "Invalid params: clientInfo must be an object.";
  }
  if (typeof clientInfo["name"] !== "string") {
    return "Invalid params: clientInfo.name is required.";
  }
  if (typeof clientInfo["version"] !== "string") {
    return "Invalid params: clientInfo.version is required.";
  }
  return null;
}

type JsonRpcId = string | number | null;

/**
 * A JSON-RPC id may only be echoed back when it is a string, a number, or
 * null. Any other type (object, array, boolean) cannot be a valid id, so
 * the element is rejected with `-32600` and a null id instead of echoing
 * the untrusted value (or letting the SDK dump a validation error).
 */
function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    typeof value === "string" || typeof value === "number" || value === null
  );
}

function jsonRpcErrorObject(
  id: JsonRpcId,
  code: number,
  message: string,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

interface BatchElementPlan {
  index: number;
  /** Sanitized error response synthesized locally instead of dispatch. */
  errorResponse?: Record<string, unknown>;
  /** Element to forward to the SDK when no error was synthesized. */
  forward?: Record<string, unknown>;
  isInitialize: boolean;
}

/**
 * Plan one batch element. Elements needing a sanitized error — a malformed
 * (non-object) message, an id of an invalid type, or an `initialize` whose
 * params fail the same validation single requests get — are answered
 * locally with the matching JSON-RPC error; everything else forwards to
 * the SDK untouched.
 */
function planBatchElement(element: unknown, index: number): BatchElementPlan {
  if (!isPlainRecord(element)) {
    return {
      index,
      isInitialize: false,
      errorResponse: jsonRpcErrorObject(
        null,
        -32600,
        "Invalid Request: message must be an object.",
      ),
    };
  }
  if ("id" in element && !isValidJsonRpcId(element["id"])) {
    return {
      index,
      isInitialize: false,
      errorResponse: jsonRpcErrorObject(
        null,
        -32600,
        "Invalid Request: id must be a string, number, or null.",
      ),
    };
  }
  const initError = initializeParamsError(element);
  if (initError) {
    const id = isValidJsonRpcId(element["id"]) ? element["id"] : null;
    return {
      index,
      isInitialize: true,
      errorResponse: jsonRpcErrorObject(id, -32602, initError),
    };
  }
  return {
    index,
    forward: element,
    isInitialize: element["method"] === "initialize",
  };
}

function parseSdkResponses(text: string, contentType: string): unknown[] {
  if (!text.trim()) return [];
  if (contentType.includes("text/event-stream")) {
    const responses: unknown[] = [];
    for (const block of text.split(/\r?\n\r?\n/)) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""));
      if (dataLines.length === 0) continue;
      try {
        const parsed = JSON.parse(dataLines.join("\n")) as unknown;
        if (Array.isArray(parsed)) responses.push(...parsed);
        else responses.push(parsed);
      } catch {
        // A non-JSON SSE data line carries no JSON-RPC response to merge.
      }
    }
    return responses;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function responseIdKey(response: unknown): string {
  const id = isPlainRecord(response) ? response["id"] : null;
  return JSON.stringify(isValidJsonRpcId(id) ? id : null);
}

export interface McpServerOptions {
  db?: BetterDb;
  /** Post-commit SSE hook for the six mutating tools. */
  onWrite?: (entityType: string, entityId: string) => void;
  /**
   * Push transport/config/clock overrides for proposal notifications
   * (tests inject a fake transport here). Production passes nothing and
   * `notifyProposalCreated` falls back to the env VAPID config.
   */
  hermesNotifyOptions?: HermesNotifyOptions;
  logger?: { warn: (value: unknown, message?: string) => void; info?: (value: unknown, message?: string) => void };
  /**
   * False after a restore: the backup deliberately excludes MCP credential
   * hashes, so do not resurrect the old env token. The owner logs in and
   * rotates a fresh token instead.
   */
  bootstrapEnvToken?: boolean;
}

/**
 * Build the internal MCP server without listening. Tests use `inject`; main()
 * starts it only when a token and MCP_PORT are configured.
 */
export async function buildMcpApp(options: McpServerOptions = {}): Promise<FastifyInstance> {
  const db = options.db ?? getDb();
  if (options.bootstrapEnvToken !== false) ensureMcpTokenFromEnv(db);

  const app = Fastify({
    logger: false,
    bodyLimit: MCP_MAX_BODY_BYTES,
  });

  // MCP clients speak JSON-RPC even when the request never reaches the
  // handler: Fastify rejects malformed or oversized JSON bodies while parsing,
  // before the hijacked node handler runs. Map those two pre-handler failures
  // onto the JSON-RPC error envelope (`-32700`, the Parse error code) so
  // clients see one protocol shape on /mcp. For an oversized body `-32700` is
  // the nearest parse-error-family code; the HTTP 413 status distinguishes it
  // from a genuine syntax parse failure (400). This handler is registered on
  // this MCP app instance only, and only /mcp parse failures are remapped —
  // auth (onRequest, sent before parsing), handler JSON-RPC errors, and every
  // other error keep their existing shapes.
  app.setErrorHandler((error, req, reply) => {
    if (reply.sent) return;
    const statusCode =
      typeof (error as { statusCode?: unknown }).statusCode === "number"
        ? (error as { statusCode: number }).statusCode
        : 500;
    const errorCode =
      typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : undefined;
    // Scope check mirrors the main app's path classifier (index.ts):
    // strip the query/fragment, then decode the single path segment once
    // per segment — the router still routes /%6dcp to /mcp, so the remap
    // must recognise it too. Malformed escapes fall back to the raw
    // segment; decoding the whole path would wrongly promote %2f.
    const rawPathname = req.url.split("?")[0]?.split("#")[0] ?? "";
    const rawSegments = rawPathname.split("/");
    const rawSegment = rawSegments[1] ?? "";
    let decodedSegment: string;
    try {
      decodedSegment = decodeURIComponent(rawSegment);
    } catch {
      decodedSegment = rawSegment;
    }
    const isMcpPath =
      rawPathname.startsWith("/") &&
      rawSegments.length === 2 &&
      decodedSegment === "mcp";
    if (isMcpPath && errorCode === "FST_ERR_CTP_INVALID_JSON_BODY") {
      jsonRpcError(reply, 400, -32700, "Parse error: invalid JSON body.");
      return;
    }
    if (
      isMcpPath &&
      (errorCode === "FST_ERR_CTP_BODY_TOO_LARGE" || statusCode === 413)
    ) {
      jsonRpcError(reply, 413, -32700, "Parse error: request body too large.");
      return;
    }
    void reply.code(statusCode).send(error);
  });

  const handler = createMcpHandler(
    (ctx) => {
      const auth = authFromInfo(ctx.authInfo);
      return createRemindersMcpServer({
        store: new TaskStore(db, auth.userId),
        quotas,
        auth,
        actorId: auth.tokenId,
        appUrl: process.env["APP_URL"] ?? "http://localhost:3000",
        // Fire-and-forget push for a just-created pending proposal. `db`
        // is this app's handle (the `getDb()` singleton unless a caller
        // injected one); the helper re-checks pending/setting/quiet-hours
        // and never throws, and a failure here must never fail the tool
        // call that already committed the proposal.
        onProposalCreated: (r) => {
          void notifyProposalCreated(db, r.proposalId, {
            ...options.hermesNotifyOptions,
            logger: options.hermesNotifyOptions?.logger ?? {
              warn: (value: unknown, message?: string) =>
                options.logger?.warn(value, message),
              info: (value: unknown, message?: string) =>
                options.logger?.info?.(value, message),
            },
          }).catch((err) =>
            options.logger?.warn(
              { err, proposalId: r.proposalId },
              "hermes proposal notification failed",
            ),
          );
        },
        emit: (event) => {
          const data = event.data ?? {};
          const proposalId =
            typeof data["proposalId"] === "string" ? data["proposalId"] : null;
          const taskId =
            typeof data["taskId"] === "string" ? data["taskId"] : null;
          if (proposalId) options.onWrite?.("proposal", proposalId);
          else if (taskId) options.onWrite?.("task", taskId);
        },
      });
    },
    {
      legacy: "stateless",
      maxRequestBodySize: MCP_MAX_BODY_BYTES,
      responseMode: "auto",
      onerror: (error) => options.logger?.warn({ err: error }, "mcp handler error"),
    },
  );
  const nodeHandler = toNodeHandler(handler, {
    maxRequestBodySize: MCP_MAX_BODY_BYTES,
    onerror: (error) =>
      options.logger?.warn({ err: error }, "mcp node adapter error"),
  });

  app.addHook("onRequest", async (req, reply) => {
    if (req.url === "/healthz") return;
    if (isMaintenanceActive()) {
      return jsonRpcError(reply, 503, -32000, "Maintenance in progress.", {
        "retry-after": "5",
      });
    }
    const host = hostnameOf(req.headers["host"]);
    const allowed = allowedHostnames();
    if (!host || !allowed.includes(host)) {
      return jsonRpcError(reply, 403, -32000, "Forbidden host.");
    }
    const origin = req.headers["origin"];
    if (typeof origin === "string" && origin.trim() !== "") {
      const originHost = hostnameOf(origin);
      if (!originHost || !allowed.includes(originHost)) {
        return jsonRpcError(reply, 403, -32000, "Forbidden origin.");
      }
    }
    if (!mcpGloballyEnabled(db)) {
      return jsonRpcError(reply, 503, -32000, "MCP is disabled.");
    }
    const header = req.headers["authorization"];
    const raw =
      typeof header === "string" && header.toLowerCase().startsWith("bearer ")
        ? header.slice(7).trim()
        : null;
    const result = authenticateMcpToken(db, raw);
    if (!result.ok || !result.auth) {
      return jsonRpcError(
        reply,
        401,
        -32001,
        result.reason === "expired"
          ? "Token expired."
          : result.reason === "revoked"
            ? "Token revoked."
            : "Unauthorized.",
        { "www-authenticate": 'Bearer realm="morrow-mcp"' },
      );
    }
    if (
      !hitHttpBucket(`token:${result.auth.tokenId}`, MCP_HTTP_PER_MINUTE) ||
      !hitHttpBucket(`ip:${req.ip}`, MCP_HTTP_PER_IP_PER_MINUTE)
    ) {
      return jsonRpcError(reply, 429, -32000, "Too many MCP requests.", {
        "retry-after": "60",
      });
    }
    (req as AuthenticatedRequest).mcpAuth = result.auth;
  });

  // Unauthenticated liveness probe on the MCP listener. This stays safe only
  // because the listener is bound to the agent interface (MCP_HOST in compose)
  // or loopback in dev; startMcpServer never defaults to 0.0.0.0. It is not a
  // public endpoint: Caddy and the edge network cannot reach this route, so
  // never move/proxy it to the main app listener. Keep the path/response stable
  // for container probes.
  app.get("/healthz", async (_req, reply) =>
    reply.header("cache-control", "no-store").send({ status: "ok" }),
  );

  /**
   * Run one (sub-)batch through the SDK node handler while capturing its
   * response instead of writing it to the socket, so partitioned batch
   * responses can be merged back into a single array in element order.
   * The real response methods are restored before returning.
   */
  const dispatchToSdk = async (
    req: FastifyRequest,
    reply: import("fastify").FastifyReply,
    body: unknown,
  ): Promise<unknown[]> => {
    const raw = reply.raw as unknown as {
      statusCode: number;
      getHeader?: (name: string) => unknown;
      writeHead: (...args: never[]) => unknown;
      write: (...args: never[]) => boolean;
      end: (...args: never[]) => unknown;
    };
    const originalWriteHead = raw.writeHead;
    const originalWrite = raw.write;
    const originalEnd = raw.end;
    const chunks: Buffer[] = [];
    let capturedContentType = "";
    let resolveEnded: (() => void) | undefined;
    const ended = new Promise<void>((resolve) => {
      resolveEnded = resolve;
    });
    const pushChunk = (chunk: unknown): void => {
      if (chunk === undefined || chunk === null) return;
      chunks.push(
        Buffer.isBuffer(chunk)
          ? chunk
          : chunk instanceof Uint8Array
            ? Buffer.from(chunk)
            : typeof chunk === "string"
              ? Buffer.from(chunk, "utf8")
              : Buffer.from(String(chunk), "utf8"),
      );
    };
    const callbackOf = (args: unknown[]): (() => void) | undefined =>
      args.find((arg): arg is () => void => typeof arg === "function");
    raw.writeHead = ((...args: unknown[]) => {
      for (const arg of args) {
        if (arg && typeof arg === "object" && !Array.isArray(arg)) {
          for (const [key, value] of Object.entries(
            arg as Record<string, unknown>,
          )) {
            if (key.toLowerCase() === "content-type") {
              capturedContentType = String(value ?? "");
            }
          }
        }
      }
      return raw;
    }) as typeof raw.writeHead;
    raw.write = ((chunk: unknown, ...rest: unknown[]) => {
      pushChunk(chunk);
      callbackOf(rest)?.();
      return true;
    }) as typeof raw.write;
    raw.end = ((chunk?: unknown, ...rest: unknown[]) => {
      if (typeof chunk !== "function") pushChunk(chunk);
      callbackOf([chunk, ...rest])?.();
      resolveEnded?.();
      return raw;
    }) as typeof raw.end;
    try {
      const sdkDone = nodeHandler(req.raw, reply.raw, body).catch(() => {
        // The captured body (if any) still describes the outcome; a
        // handler failure with no captured response merges to nothing.
      });
      await Promise.race([ended, sdkDone]);
      // The handler promise can settle just before its final end() call;
      // give that call a brief grace period before restoring the socket.
      await Promise.race([
        ended,
        new Promise<void>((resolve) => {
          setTimeout(resolve, 250);
        }),
      ]);
      if (!capturedContentType) {
        const header =
          typeof raw.getHeader === "function"
            ? raw.getHeader("content-type")
            : undefined;
        capturedContentType = typeof header === "string" ? header : "";
      }
    } finally {
      raw.writeHead = originalWriteHead;
      raw.write = originalWrite;
      raw.end = originalEnd;
    }
    return parseSdkResponses(
      Buffer.concat(chunks).toString("utf8"),
      capturedContentType,
    );
  };

  /**
   * Handle a JSON-RPC batch locally when it needs sanitization, returning
   * true once the merged response has been written. Batches with no
   * sanitized element and no multi-element initialize are left completely
   * unchanged for the SDK (return false). Otherwise invalid elements get
   * their synthesized error objects, `initialize` elements are dispatched
   * singly (the SDK rejects an initialize anywhere in a multi-element
   * batch), the remaining elements keep their sub-batch, and every
   * response is merged back into one array in original element order.
   */
  const handleBatchIfNeeded = async (
    req: FastifyRequest,
    reply: import("fastify").FastifyReply,
    elements: unknown[],
  ): Promise<boolean> => {
    const plans = elements.map((element, index) =>
      planBatchElement(element, index),
    );
    const hasSanitizedErrors = plans.some((plan) => plan.errorResponse);
    const containsInitialize = plans.some(
      (plan) =>
        plan.isInitialize &&
        (plan.forward !== undefined || plan.errorResponse !== undefined),
    );
    if (
      !hasSanitizedErrors &&
      !(containsInitialize && elements.length > 1)
    ) {
      return false;
    }
    const merged: unknown[] = new Array(elements.length);
    for (const plan of plans) {
      if (plan.errorResponse) merged[plan.index] = plan.errorResponse;
    }
    const forwarded = plans.filter((plan) => plan.forward !== undefined);
    const groupBodies: unknown[] = [];
    for (const plan of forwarded.filter((plan) => plan.isInitialize)) {
      // The SDK rejects an initialize inside a multi-element batch, so
      // each one is dispatched on its own.
      groupBodies.push(plan.forward);
    }
    const others = forwarded
      .filter((plan) => !plan.isInitialize)
      .map((plan) => plan.forward as Record<string, unknown>);
    if (others.length > 0) groupBodies.push(others);

    const sdkResponses: unknown[] = [];
    for (const groupBody of groupBodies) {
      sdkResponses.push(...(await dispatchToSdk(req, reply, groupBody)));
    }

    const queues = new Map<string, unknown[]>();
    for (const response of sdkResponses) {
      const key = responseIdKey(response);
      const queue = queues.get(key) ?? [];
      queue.push(response);
      queues.set(key, queue);
    }
    for (const plan of forwarded) {
      const element = plan.forward as Record<string, unknown>;
      if (!("id" in element)) continue; // notification: no response slot
      const key = JSON.stringify(
        isValidJsonRpcId(element["id"]) ? element["id"] : null,
      );
      const next = queues.get(key)?.shift();
      if (next !== undefined) merged[plan.index] = next;
    }
    const finalResponses: unknown[] = merged.filter(
      (value) => value !== undefined,
    );
    for (const queue of queues.values()) finalResponses.push(...queue);

    if (finalResponses.length === 0) {
      reply.raw.writeHead(202);
      reply.raw.end();
    } else {
      reply.raw.writeHead(200, { "content-type": "application/json" });
      reply.raw.end(JSON.stringify(finalResponses));
    }
    return true;
  };

  app.all("/mcp", async (req, reply) => {
    const auth = (req as AuthenticatedRequest).mcpAuth;
    if (!auth) return;
    // An id of an invalid type can never be echoed; reject it up front
    // (single requests included) instead of leaking it into the response
    // or a validation dump.
    if (
      isPlainRecord(req.body) &&
      "id" in req.body &&
      !isValidJsonRpcId(req.body["id"])
    ) {
      return jsonRpcError(
        reply,
        400,
        -32600,
        "Invalid Request: id must be a string, number, or null.",
        {},
        null,
      );
    }
    const initError = initializeParamsError(req.body);
    if (initError) {
      const requestId = isPlainRecord(req.body) ? req.body["id"] ?? null : null;
      return jsonRpcError(reply, 400, -32602, initError, {}, requestId);
    }
    reply.hijack();
    // toNodeHandler forwards req.auth into the MCP factory's authInfo.
    (req.raw as unknown as { auth?: unknown }).auth = {
      token: "",
      clientId: auth.tokenId,
      scopes: auth.scopes,
      extra: {
        tokenId: auth.tokenId,
        userId: auth.userId,
        scopes: auth.scopes,
      },
    };
    if (Array.isArray(req.body)) {
      const handled = await handleBatchIfNeeded(req, reply, req.body);
      if (handled) return;
    }
    await nodeHandler(req.raw, reply.raw, req.body);
  });

  app.addHook("onClose", async () => {
    await handler.close();
  });

  return app;
}

function authFromInfo(
  info: import("@modelcontextprotocol/server").AuthInfo | undefined,
): McpAuthContext {
  const extra =
    info?.extra && typeof info.extra === "object"
      ? (info.extra as Record<string, unknown>)
      : {};
  const tokenId =
    typeof extra["tokenId"] === "string"
      ? extra["tokenId"]
      : info?.clientId ?? "mcp";
  const userId = typeof extra["userId"] === "string" ? extra["userId"] : "";
  const scopes = Array.isArray(info?.scopes) ? info.scopes.map(String) : [];
  return { tokenId, userId, scopes };
}

export interface StartMcpOptions extends McpServerOptions {
  port?: number;
  host?: string;
}

const DEFAULT_MCP_HOST = "127.0.0.1";
const WILDCARD_MCP_HOSTS = new Set(["0.0.0.0", "::", "[::]", "*"]);

let activeMcpServer: FastifyInstance | null = null;
let lastStartOptions: StartMcpOptions | null = null;

/**
 * Resolve the MCP bind address. The default is loopback so a bare `pnpm dev`
 * cannot expose :3001 on a LAN. Compose sets MCP_HOST to the app's static
 * address on the internal `agent` network, the only interface Hermes can
 * reach; loopback is used when unset.
 */
export function resolveMcpHost(
  env: NodeJS.ProcessEnv = process.env,
  override?: string,
): string {
  const host = (override ?? env["MCP_HOST"] ?? "").trim();
  return host || DEFAULT_MCP_HOST;
}

export function isWildcardMcpHost(host: string): boolean {
  return WILDCARD_MCP_HOSTS.has(host.trim().toLowerCase());
}

export async function startMcpServer(
  options: StartMcpOptions = {},
): Promise<FastifyInstance | null> {
  const db = options.db ?? getDb();
  // Record the boot options even when the kill switch is off. Without this, a
  // process that boots disabled has no way to start the listener later when
  // the owner enables MCP from Settings.
  lastStartOptions = { ...options, db: undefined };
  if (!mcpGloballyEnabled(db)) {
    options.logger?.warn({}, "MCP not started: kill switch is off.");
    return null;
  }
  // A zero-token listener is intentional: it starts and rejects every /mcp
  // request with 401 until the owner mints a token in Settings. This makes the
  // kill switch and the token lifecycle observable without a restart.
  const tokenCount = readTokens(db).filter((record) => !record.revokedAt).length;
  if (tokenCount === 0) {
    options.logger?.warn(
      {},
      "MCP listener starting without an active token; /mcp returns 401 until the owner mints one.",
    );
  }
  const port = options.port ?? Number(process.env["MCP_PORT"] ?? 3001);
  const host = resolveMcpHost(process.env, options.host);
  if (isWildcardMcpHost(host)) {
    // Explicit opt-out of the safe default: keep it visible without taking the
    // reminders core offline. Compose never sets a wildcard address.
    options.logger?.warn(
      { host, port },
      "MCP_HOST is a wildcard address; :3001 is reachable on every attached network (including edge). Bind it to the agent-network address instead.",
    );
  }
  const app = await buildMcpApp(options);
  await app.listen({ host, port });
  activeMcpServer = app;
  options.logger?.info?.(
    { host, port, tools: MCP_TOOL_NAMES.length },
    "MCP listener is internal (agent network only); never publish or proxy it",
  );
  return app;
}

/** Stop the internal MCP listener (shutdown and pre-restore drain). */
export async function stopMcpServer(): Promise<void> {
  const app = activeMcpServer;
  activeMcpServer = null;
  if (!app) return;
  try {
    await app.close();
  } catch {
    // Listener shutdown is best-effort; the DB swap must still proceed.
  }
}

export function getActiveMcpServer(): FastifyInstance | null {
  return activeMcpServer;
}

/**
 * Start the internal listener after the owner enables MCP in Settings. The
 * options recorded by the boot-time startMcpServer call are reused, so a
 * process that booted with the kill switch off can still open :3001 without a
 * restart. Returns false when boot never recorded options or the bind failed.
 */
export async function ensureMcpServerStarted(): Promise<boolean> {
  if (activeMcpServer) return true;
  const options = lastStartOptions;
  if (!options) return false;
  try {
    const started = await startMcpServer({
      ...options,
      db: undefined,
      bootstrapEnvToken: false,
    });
    return started !== null;
  } catch (error) {
    options.logger?.warn({ err: error }, "MCP listener failed to start.");
    return false;
  }
}

/**
 * Rebuild the MCP listener after a restore reopened the DB singleton. The new
 * Fastify instance resolves `getDb()` lazily, so its TaskStore uses the new
 * handle. A failure is logged by the caller and never fails the restore
 * response (the reminder core remains usable without MCP).
 */
export async function restartMcpServerAfterRestore(): Promise<boolean> {
  const options = lastStartOptions;
  if (!options) return false;
  await stopMcpServer();
  // Propagate the start result: `startMcpServer` returns null without
  // starting when the kill switch is off, and restore must not report
  // `mcp` in `maintenance.restarted` for a listener that never restarted.
  const started = await startMcpServer({
    ...options,
    db: undefined,
    bootstrapEnvToken: false,
  });
  return started !== null;
}
