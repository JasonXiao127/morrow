/**
 * API routes (§5 contract, skeleton scope):
 *
 *   POST /api/setup            setup token → atomic first user → session
 *   POST /api/login            Argon2id verify (uniform errors, rehash)
 *   POST /api/logout           revoke current session
 *   GET  /api/auth/session     current session
 *   POST /api/auth/password    step-up password confirmation
 *   GET  /api/auth/sessions    session list (no token material)
 *   DELETE /api/auth/sessions/:id  revoke (step-up for non-current)
 *   GET  /api/bootstrap        user, settings, lists, tasks, serverTime,
 *                              maxRev, cursor, VAPID pubkey, agent stub
 *   GET  /healthz              liveness (no auth, no DB)
 *   GET  /readyz               internal: DB + scheduler
 *
 * Cross-cutting (§5):
 * - Errors: application/problem+json {type,title,status,detail,code,traceId}.
 * - ETag: bootstrap sends `ETag: "rev-N"`; `checkIfMatch()` in
 *   `httpSupport.ts` (+ 428/412 helpers) guards M1 task/list mutations
 *   (If-Match required on PATCH/DELETE/snooze/restore; missing → 428;
 *   stale → 412; semantic → 409).
 * - Idempotency: `Idempotency-Key` on POST setup replays the stored result
 *   from the `operations` table; M1 wires the same helper into task writes.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getDb, migrationStatus, resolveDatabasePath } from "@morrow/db";
import { purgeTaskRow, reattachTasksToList, restoreTaskFromTrash } from "@morrow/domain";
import {
  TASK_ACCESS_SQL,
  canAccessList,
  canAccessTask,
} from "./access.js";
import {
  activityToJson,
  getActivity,
  listActivity,
  recordActivity,
  undoActivity,
  ActivityError,
  type ActivityDb,
  type RecordActivityInput,
} from "./activity.js";
import {
  resolveBackupMaxBytes,
  BackupEncryptionUnavailableError,
  BackupVerificationError,
  assertDocumentAppliesToScratchDb,
  backupActivityTruncation,
  backupActivityWarnings,
  buildBackupBytes,
  backupRestorabilityForBytes,
  getBackupRun,
  isSecretLikeKey,
  listBackupRuns,
  readBackupRunFile,
  remapBackupPrimaryOwner,
  runBackupNow,
  stripSecretSettings,
  verifyUploadBackupAsync,
  type BackupDb,
} from "./backup.js";
import { safeAttachmentPath } from "./attachments.js";
import {
  assertRestoreConfirm,
  computeRestoreDiff,
  readLiveBackupData,
  restoreDatabaseFromBackup,
  RestoreError,
} from "./restore.js";
import {
  protectedSettingKey,
  validateSettingValue,
} from "./settingsGuards.js";
import { mcpTenancyMode, revokeAllMcpTokens } from "./mcp.js";
import { applyUserTimezone } from "./timezoneRebase.js";
import {
  etagForRev,
  isValidTimeZone,
  loginRequestSchema,
  newId,
  nowIso,
  setupRequestSchema,
  stepUpRequestSchema,
} from "@morrow/shared";
import { releasePushSubscriptionForUser } from "./push.js";
import {
  DEV_SESSION_COOKIE,
  SESSION_COOKIE,
  authenticateRequest,
  buildSessionCookie,
  countUsers,
  createFirstUserAtomic,
  createSession,
  createUser,
  confirmStepUp,
  ensureInboxList,
  getSessionByToken,
  getUserById,
  getUserByUsername,
  hashPassword,
  sha256Hex,
  isOwner,
  isStepUpFresh,
  listSessions,
  listUsers,
  readSessionToken,
  revokeSession,
  rotateSession,
  sessionCookieSecureForRequest,
  setupTokensEqual,
  verifyLoginPassword,
  verifyPassword,
  verifyStepUp,
} from "./auth.js";
import { loadConfig, readSecret } from "./config.js";
import {
  conflict,
  forbidden,
  notFound,
  sendProblem,
  unauthorized,
} from "./errors.js";
import { requireOwner } from "./authz.js";
import { isMaintenanceActive } from "./maintenance.js";
import {
  PER_USER_PREFERENCE_KEYS,
  readUserPreferenceOverrides,
  userPreferenceStorageKey,
} from "./userPrefs.js";
import {
  activityHasPrivateSidecar,
  closeSseClientsForSession,
  sseHandler,
} from "./sse.js";
import { readWorkspaceEpoch } from "./workspaceEpoch.js";
import {
  decodedPathname,
  isApiPath,
  isAssetsPath,
  isCalDavPath,
  isHealthPath,
} from "./requestPath.js";

const APP_VERSION = "1.1.0";

/**
 * Bootstrap task cap. Kept at 5,000 deliberately: raising it would blow the
 * client's in-memory/IndexedDB offline snapshot budget. Instead the response
 * carries additive `tasksTotal` / `tasksTruncated` fields so clients can tell
 * the user the snapshot is partial.
 */
export const BOOTSTRAP_TASKS_LIMIT = 5_000;

export interface BootstrapTasksMeta {
  tasksTotal: number;
  tasksTruncated: boolean;
}

/** Pure truncation flag for the bootstrap task list (unit-tested directly). */
export function bootstrapTasksMeta(
  tasksTotal: unknown,
  returned: number,
): BootstrapTasksMeta {
  const safeReturned =
    Number.isSafeInteger(returned) && returned >= 0 ? returned : 0;
  const total =
    typeof tasksTotal === "number" &&
    Number.isSafeInteger(tasksTotal) &&
    tasksTotal >= 0
      ? tasksTotal
      : safeReturned;
  return { tasksTotal: total, tasksTruncated: total > safeReturned };
}


/** Cookie name: __Host- prefix in secure contexts, plain fallback for http dev. */
export function sessionCookieName(req?: FastifyRequest): string {
  return sessionCookieSecureForRequest(req)
    ? SESSION_COOKIE
    : DEV_SESSION_COOKIE;
}

function setSessionCookie(
  req: FastifyRequest,
  reply: FastifyReply,
  token: string,
  maxAgeSeconds?: number,
): void {
  // Shared builder with auth.ts so login issuance and the rolling-expiry
  // re-issue in authenticateRequest always use identical name/attributes.
  const spec = buildSessionCookie(
    token,
    maxAgeSeconds ?? loadConfig().sessionIdleSeconds,
    sessionCookieSecureForRequest(req),
  );
  reply.setCookie(spec.name, spec.value, spec.options);
}

function clearSessionCookie(reply: FastifyReply): void {
  // Clear both names: the active one for this request plus any stale
  // counterpart from another origin/mode (HTTPS __Host- vs plain HTTP).
  const base = {
    path: "/",
    httpOnly: true,
    sameSite: "strict" as const,
  };
  reply.clearCookie(DEV_SESSION_COOKIE, { ...base, secure: false });
  reply.clearCookie(SESSION_COOKIE, { ...base, secure: true });
}

import {
  checkIdempotencyKey,
  legacyPayloadHashFor,
  lookupOperation,
  operationPayloadMatches,
  payloadHashFor,
  replayOrConflict,
  storeOperationTx,
} from "./httpSupport.js";
import {
  LOGIN_MAX_PER_ACCOUNT,
  loginAllowed,
  loginBackoffMs,
  recordLoginFailure,
  resetLoginFailures,
  withLoginAccountSlot,
} from "./loginLimits.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return ms > 0
    ? new Promise((resolve) => setTimeout(resolve, ms))
    : Promise.resolve();
}

/**
 * Step-up and password-change checks use the same per-account failure budget
 * and Argon admission slot as login so a stolen cookie cannot become an
 * unthrottled distributed password-guessing oracle.
 */
async function verifyWithAccountBudget(
  account: string,
  verify: () => Promise<boolean>,
): Promise<{ ok: boolean; rateLimited: boolean }> {
  const ok = await withLoginAccountSlot(account, async () => {
    await sleep(loginBackoffMs(account, Date.now()));
    return verify();
  });
  if (ok) {
    resetLoginFailures(account);
    return { ok: true, rateLimited: false };
  }
  const failures = recordLoginFailure(account, Date.now());
  return { ok: false, rateLimited: failures > LOGIN_MAX_PER_ACCOUNT };
}

function rateLimitedPassword(req: FastifyRequest, reply: FastifyReply) {
  reply.header("retry-after", "600");
  return sendProblem(req, reply, 429, "Too Many Requests", {
    detail: "Too many failed password attempts. Try again later.",
    code: "rate_limited",
  });
}

function publicUser(u: {
  id: string;
  username: string;
  role: string;
  timezone: string;
  created_at: string;
}) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    timezone: u.timezone,
    createdAt: u.created_at,
  };
}

function currentMaxRev(): number {
  const db = getDb();
  try {
    const l = db
      .prepare("SELECT MAX(rev) AS m FROM lists WHERE deleted_at IS NULL")
      .get() as { m: number | null };
    const t = db
      .prepare("SELECT MAX(rev) AS m FROM tasks WHERE deleted_at IS NULL")
      .get() as { m: number | null };
    return Math.max(l.m ?? 0, t.m ?? 0, 0);
  } catch {
    return 0;
  }
}

function currentCursor(): number {
  try {
    const row = getDb()
      .prepare("SELECT MAX(seq) AS m FROM activity")
      .get() as { m: number | null };
    return row.m ?? 0;
  } catch {
    return 0;
  }
}

function readSettings(): Record<string, unknown> {
  try {
    const rows = getDb()
      .prepare(
        "SELECT key, value FROM settings WHERE deleted_at IS NULL",
      )
      .all() as Array<{ key: string; value: string }>;
    const out: Record<string, unknown> = {};
    for (const r of rows) {
      // Scheduler bookkeeping is not user settings. Keeping it out here also
      // keeps it out of /api/bootstrap, /api/settings, and JSON backups.
      if (r.key.startsWith("internal.")) continue;
      try {
        out[r.key] = JSON.parse(r.value);
      } catch {
        out[r.key] = r.value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Workspace-global settings are owner-only reads too (Round 3). Members still
 * get the small non-sensitive UI preferences below; digest/backup/MCP,
 * Hermes, quiet-hours, and timezone configuration stay visible only to the
 * owner. Writes are owner-gated in PATCH /api/settings.
 */
const OWNER_ONLY_SETTING_KEYS = new Set([
  "digest",
  "backup",
  "agent",
  "mcp.enabled",
  "login_reset_required",
  "push_resubscribe_required",
  "hermesMode",
  "hermesApprovalPolicy",
  "hermesGatewayUrl",
  "hermesNotifyProposals",
  // Internal sync bookkeeping (R12): owner-only reads. These are the only
  // workspace.*/caldav.* settings keys in the codebase; the top-level
  // bootstrap `workspaceEpoch` number is not a settings key and stays.
  "workspace.epoch",
  "caldav.syncEpoch",
  // Workspace-level time and notification behavior; these are not per-user
  // rows in the settings table. `quiet_hours` is the legacy scheduler key.
  "timezone",
  "quietHours",
  "quiet_hours",
]);

/**
 * Hermes configuration keys writable through PATCH /api/settings. Changing
 * any of them to a different stored value requires a fresh step-up, like the
 * dedicated MCP/backup routes; a same-value write is a no-op and does not.
 */
const HERMES_STEP_UP_KEYS = new Set([
  "hermesMode",
  "hermesApprovalPolicy",
  "hermesGatewayUrl",
  "hermesNotifyProposals",
]);

/** Encode a settings value exactly as the PATCH writer persists it. */
function encodedSettingValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Decode a stored settings row the way readSettings() does. */
function decodedStoredSetting(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function settingsForUser(
  settings: Record<string, unknown>,
  owner: boolean,
  userId?: string,
): Record<string, unknown> {
  if (owner) return settings;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (OWNER_ONLY_SETTING_KEYS.has(key)) continue;
    if (key === "digest" || key.startsWith("digest.")) continue;
    if (key.startsWith("ai.") || key.startsWith("mcp.")) continue;
    if (key.startsWith("vapid")) continue;
    out[key] = value;
  }
  if (userId) {
    const overrides = readUserPreferenceOverrides(getDb(), userId);
    for (const key of PER_USER_PREFERENCE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(overrides, key)) {
        out[key] = overrides[key];
      }
    }
  }
  return out;
}

function visibleSettings(owner: boolean, userId?: string): Record<string, unknown> {
  return settingsForUser(stripSecretSettings(readSettings()), owner, userId);
}

/**
 * Per-viewer activity visibility. Own actions are always visible; a proposal
 * or private member row is visible only to the account it belongs to; shared
 * task/list rows are visible to anyone who can currently read that entity
 * (including trashed rows). Private tag ids embedded in `task.tags.update`
 * snapshots stay actor-only.
 */
function canViewActivityRow(
  row: {
    actor_id: string | null;
    user_id?: string | null;
    action: string;
    entity_type: string | null;
    entity_id: string | null;
    before_json?: string | null;
    after_json?: string | null;
  },
  user: { id: string; role?: string | null },
): boolean {
  const owner = isOwner(user);
  if (!owner && row.actor_id !== user.id) return false;
  if (row.action === "task.tags.update" && row.actor_id !== user.id) {
    return false;
  }
  if (row.actor_id === user.id) return true;
  if (activityHasPrivateSidecar(row.after_json, row.before_json)) return false;
  if (!owner) return false;
  const type = row.entity_type?.toLowerCase() ?? "";
  const entityId = row.entity_id ?? "";
  if (type === "task" || type === "tasks") {
    return Boolean(entityId) && canAccessTask(user.id, entityId, { includeDeleted: true });
  }
  if (type === "list" || type === "lists") {
    return Boolean(entityId) && canAccessList(user.id, entityId, { includeDeleted: true });
  }
  if (type === "proposal" || row.action.startsWith("proposal.")) {
    if (row.user_id != null) return row.user_id === user.id;
    return true;
  }
  if (row.user_id != null) return row.user_id === user.id;
  // Unscoped legacy/system rows for unknown entity types (e.g. another
  // account's push_subscription failure) are default-denied rather than
  // leaking to the owner's workspace feed; SSE already denies them.
  return false;
}

// ---------------------------------------------------------------------------
// Route registration
// ---------------------------------------------------------------------------

/**
 * Cache the built SPA entry at boot. Client-route fallbacks used to stat and
 * read the file on every navigation; a fixed buffer also guarantees a request
 * never observes a half-written index.html during a deploy.
 */
function loadSpaIndexHtml(): Buffer | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "..", "..", "web", "dist", "index.html"),
    path.resolve(process.cwd(), "apps", "web", "dist", "index.html"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return fs.readFileSync(candidate);
    } catch {
      // try the next candidate
    }
  }
  return null;
}

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  const spaIndexHtml = loadSpaIndexHtml();
  // ---- liveness (no auth, no DB) -----------------------------------------
  app.get("/healthz", async (_req, reply) => {
    return reply
      .header("cache-control", "no-store")
      .send({ status: "ok", version: APP_VERSION, time: nowIso() });
  });

  // ---- readiness (internal: gate via Caddy / READYZ_TOKEN) ----------------
  app.get("/readyz", async (req, reply) => {
    const cfg = loadConfig();
    if (cfg.readyzToken) {
      const got = req.headers["x-readyz-token"];
      const gotBuf = typeof got === "string" ? Buffer.from(got, "utf8") : null;
      const wantBuf = Buffer.from(cfg.readyzToken, "utf8");
      const ok =
        gotBuf !== null &&
        gotBuf.length === wantBuf.length &&
        crypto.timingSafeEqual(gotBuf, wantBuf);
      if (!ok) {
        return unauthorized(req, reply, "forbidden", "Readiness probe forbidden.");
      }
    }
    if (isMaintenanceActive()) {
      return reply
        .code(503)
        .header("cache-control", "no-store")
        .header("retry-after", "5")
        .send({
          status: "maintenance",
          checks: { db: "maintenance", scheduler: "maintenance" },
          schema: null,
          time: nowIso(),
        });
    }
    const checks: Record<string, string> = {};
    let dbOk = false;
    let schema: {
      applied: number | null;
      bundled: number | null;
      pending: number;
      newer: boolean;
    } | null = null;
    try {
      const row = getDb().prepare("SELECT 1 AS ok").get() as { ok: number };
      dbOk = row?.ok === 1;
      checks["db"] = dbOk ? "ok" : "fail";
    } catch {
      checks["db"] = "fail";
    }
    try {
      const status = migrationStatus(getDb());
      schema = {
        applied: status.applied,
        bundled: status.bundled,
        pending: status.pending,
        newer: status.newer,
      };
      checks["schema"] = status.newer
        ? "newer"
        : status.pending > 0
          ? `pending-${status.pending}`
          : "ok";
    } catch {
      checks["schema"] = "fail";
    }
    try {
      const s = getDb()
        .prepare("SELECT last_tick_at FROM scheduler_state WHERE id = 1")
        .get() as { last_tick_at: string | null } | undefined;
      if (!s) {
        checks["scheduler"] = "empty";
      } else {
        // A row alone proves nothing: a scheduler that stopped ticking leaves
        // one behind. Two missed 15s intervals is the tolerance.
        // `null` is the boot window before the first tick, not a fault.
        if (!s.last_tick_at) {
          checks["scheduler"] = "idle";
        } else {
          const last = Date.parse(s.last_tick_at);
          checks["scheduler"] = Number.isFinite(last)
            ? Date.now() - last > 120_000
              ? "stale"
              : "ok"
            : "stale";
        }
      }
    } catch {
      checks["scheduler"] = "fail";
    }
    // A scheduler that has
    // stopped ticking means reminders are silently not being enqueued.
    const schedulerBroken =
      checks["scheduler"] === "stale" || checks["scheduler"] === "fail";
    // Only the DB and scheduler gate readiness.
    if (!dbOk || schedulerBroken) {
      return reply
        .code(503)
        .header("cache-control", "no-store")
        .send({ status: "down", checks, schema, time: nowIso() });
    }
    return reply
      .header("cache-control", "no-store")
      .send({ status: "ready", checks, schema, time: nowIso() });
  });

  // ---- diagnostics (owner-only, redacted; plan §5) -------------------------
  app.get("/api/diagnostics", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return reply;
    const cfg = loadConfig();
    const db = getDb();
    let lastBackup: Record<string, unknown> | null = null;
    try {
      lastBackup = db
        .prepare(
          "SELECT id, path, bytes, schema_version, status, created_at FROM backup_runs ORDER BY created_at DESC LIMIT 1",
        )
        .get() as Record<string, unknown> | undefined ?? null;
      if (lastBackup && typeof lastBackup["path"] === "string") {
        // Redact to basename — never leak absolute volume paths.
        const p = lastBackup["path"] as string;
        lastBackup = { ...lastBackup, path: p.split("/").pop() };
      }
    } catch {
      lastBackup = null;
    }
    let scheduler: Record<string, unknown> | null = null;
    try {
      scheduler = db
        .prepare(
          "SELECT last_tick_at, last_catchup_at, lease_owner, lease_until FROM scheduler_state WHERE id = 1",
        )
        .get() as Record<string, unknown> | undefined ?? null;
      if (scheduler) {
        // Lease owner is internal; expose presence only.
        const { lease_owner: _drop, ...rest } = scheduler;
        scheduler = rest;
      }
    } catch {
      scheduler = null;
    }
    return reply
      .header("cache-control", "no-store")
      .send({
        version: APP_VERSION,
        node: process.version,
        time: nowIso(),
        maxRev: currentMaxRev(),
        cursor: currentCursor(),
        scheduler,
        lastBackup,
        agent: { enabled: false, connected: false },
      });
  });

  // ---- GET /api/setup/status ----------------------------------------------
  // Public on purpose: the SPA uses it to decide between first-run setup and
  // sign-in before any session exists. It exposes only booleans.
  app.get("/api/setup/status", async (_req, reply) => {
    reply.header("cache-control", "no-store");
    return {
      setupRequired: countUsers() === 0,
      tokenRequired: loadConfig().setupMode === "token",
    };
  });

  // ---- POST /api/setup ----------------------------------------------------
  // Strict route-level guard on top of the in-handler token check: the
  // invalid-token path costs one dummy Argon2id hash (timing uniformity),
  // so unauthenticated setup probing must be throttled before it burns CPU.
  app.post(
    "/api/setup",
    {
      config: {
        rateLimit: { max: 20, timeWindow: "10 minutes" },
      },
    },
    async (req, reply) => {
    const parsed = setupRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendProblem(req, reply, 400, "Bad Request", {
        detail: "Invalid setup request (token, password ≥12 chars).",
        code: "invalid_request",
      });
    }
    // Idempotency-Key replay first (safe result only — no secrets stored),
    // so a retried setup after a dropped response replays 201, not 409.
    const checkedKey = checkIdempotencyKey(req, reply);
    if (!checkedKey.ok) return reply;
    const opKey = checkedKey.key;
    const opId = opKey ? `setup:${opKey}` : null;
    // Hash the credential material too (as a non-reversible digest): reusing
    // the key with a different token/password must conflict instead of
    // replaying success for credentials that were never accepted.
    const payloadHash = opKey
      ? payloadHashFor({
          tz: parsed.data.timezone ?? null,
          credentials: sha256Hex(
            JSON.stringify([
              parsed.data.token ?? null,
              parsed.data.password,
            ]),
          ),
        })
      : null;
    // Pre-v3 setup rows hashed only the timezone. Accept them for retries
    // across deploys, but still require the replay to prove the account is
    // unchanged below before any session cookie is minted.
    const legacyPayloadHashes = opKey
      ? [legacyPayloadHashFor({ tz: parsed.data.timezone ?? null })]
      : undefined;

    // A setup replay may only mint a fresh session when the account still
    // matches its setup-time state: same credentials, still the original
    // owner revision, no restore/reset advisory, current setup-token policy,
    // and the setup session has not been revoked. Otherwise return the
    // idempotent body without a cookie (the operation stores no secrets).
    let safeReplayUserId: string | null = null;
    if (opId) {
      try {
        const prior = lookupOperation(opId);
        if (
          prior &&
          operationPayloadMatches(
            prior.payload_hash,
            payloadHash,
            legacyPayloadHashes,
          )
        ) {
          const body = JSON.parse(prior.result_json) as {
            user?: { id?: unknown };
          } | null;
          const candidateId = body?.user?.id;
          if (typeof candidateId === "string" && candidateId !== "") {
            const candidate = getUserById(candidateId);
            const candidateRev = (
              candidate as unknown as { rev?: unknown } | null
            )?.rev;
            const cfg = loadConfig();
            const tokenAllowed =
              cfg.setupMode !== "token" ||
              (typeof cfg.setupToken === "string" &&
                cfg.setupToken !== "" &&
                setupTokensEqual(parsed.data.token ?? "", cfg.setupToken));
            const now = nowIso();
            const setupSessionExists = candidate
              ? Boolean(
                  getDb()
                    .prepare(
                      `SELECT 1 AS found FROM sessions
                        WHERE user_id = ? AND created_at = ?
                          AND revoked_at IS NULL AND deleted_at IS NULL
                          AND expires_at > ? AND absolute_expires_at > ?
                        LIMIT 1`,
                    )
                    .get(
                      candidate.id,
                      candidate.created_at,
                      now,
                      now,
                    ),
                )
              : false;
            if (
              candidate &&
              candidate.role === "owner" &&
              candidateRev === 1 &&
              !candidate.password_hash.startsWith("UNUSABLE-RESTORED-") &&
              !Boolean(readSettings()["login_reset_required"]) &&
              tokenAllowed &&
              setupSessionExists &&
              (await verifyPassword(
                candidate.password_hash,
                parsed.data.password,
              ))
            ) {
              safeReplayUserId = candidate.id;
            }
          }
        }
      } catch {
        safeReplayUserId = null;
      }
    }

    const replay = replayOrConflict(req, reply, opId, payloadHash, {
      status: 201,
      etag: false,
      legacyPayloadHashes,
      beforeSend: (body) => {
        if (!safeReplayUserId) return;
        const userId = (body as { user?: { id?: unknown } } | null)?.user?.id;
        if (typeof userId !== "string" || userId !== safeReplayUserId) return;
        const user = getUserById(userId);
        if (
          !user ||
          user.role !== "owner" ||
          (user as unknown as { rev?: unknown }).rev !== 1
        ) {
          return;
        }
        // The operation stores no session token (secrets never land in
        // operations). The replay request re-presented the exact hashed
        // token/password payload and the account still matches setup-time
        // state, so issue a fresh session for that user.
        const { token } = createSession(user.id, {
          ip: req.ip,
          userAgent: req.headers["user-agent"],
        });
        setSessionCookie(req, reply, token);
      },
    });
    if (replay) return replay;
    // Atomic first-user guard: 409 after setup regardless of token validity
    // (avoids a setup-token oracle post-provisioning).
    if (countUsers() > 0) {
      return conflict(req, reply, "setup_complete", "Setup already complete.");
    }
    const cfg = loadConfig();
    // Token mode is the default and fail-closed gate. Open setup is an explicit
    // trusted-LAN opt-in where the first visitor claims the owner account.
    if (cfg.setupMode === "token") {
      const expected = cfg.setupToken;
      if (!expected) {
        return sendProblem(req, reply, 500, "Server Misconfigured", {
          detail: "Setup token is not configured.",
          code: "setup_misconfigured",
        });
      }
      if (!setupTokensEqual(parsed.data.token ?? "", expected)) {
        // Uniform delay: setup token failures cost one dummy hash so that
        // valid/invalid tokens are not distinguishable by timing.
        await verifyLoginPassword(null, "dummy");
        return forbidden(req, reply, "invalid_token", "Invalid setup token.");
      }
    }
    try {
      const { user, token } = await createFirstUserAtomic({
        password: parsed.data.password,
        timezone: parsed.data.timezone,
        ip: req.ip,
        userAgent: req.headers["user-agent"],
      });
      setSessionCookie(req, reply, token);
      const result = { user: publicUser(user) };
      if (opKey) {
        try {
          storeOperationTx({
            opId: `setup:${opKey}`,
            kind: "setup",
            entityId: user.id,
            baseRev: null,
            payloadHash,
            result,
          });
        } catch {
          // Idempotency persistence is best-effort; setup already committed.
        }
      }
      return reply.code(201).send(result);
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === "SETUP_DONE") {
        return conflict(req, reply, "setup_complete", "Setup already complete.");
      }
      throw err;
    }
    },
  );

  // ---- POST /api/login ----------------------------------------------------
  function isSessionUnexpired(session: {
    expires_at: string;
    absolute_expires_at: string;
  }): boolean {
    const now = Date.now();
    return (
      Date.parse(session.expires_at) > now &&
      Date.parse(session.absolute_expires_at) > now
    );
  }
  // Route-level IP guard complements the per-IP+account bucket below.
  app.post(
    "/api/login",
    {
      config: {
        rateLimit: { max: 30, timeWindow: "10 minutes" },
      },
    },
    async (req, reply) => {
      const parsed = loginRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        // Uniform shape: do not reveal which field failed.
        return unauthorized(req, reply, "invalid_credentials", "Invalid credentials.");
      }
      const account = parsed.data.username ?? "owner";
      if (!loginAllowed(req.ip)) {
        reply.header("retry-after", "600");
        return sendProblem(req, reply, 429, "Too Many Requests", {
          detail: "Too many login attempts. Try again later.",
          code: "rate_limited",
        });
      }
      const user = getUserByUsername(account);
      const { ok, user: verified } = await withLoginAccountSlot(
        account,
        async () => {
          // Slow only after the account has exceeded its failure budget; the
          // verify still runs, so a correct password can clear the bucket.
          await sleep(loginBackoffMs(account, Date.now()));
          return verifyLoginPassword(user, parsed.data.password);
        },
      );
      if (!ok || !verified) {
        const failures = recordLoginFailure(account, Date.now());
        if (failures > LOGIN_MAX_PER_ACCOUNT) {
          reply.header("retry-after", "600");
          return sendProblem(req, reply, 429, "Too Many Requests", {
            detail: "Too many failed login attempts. Try again later.",
            code: "rate_limited",
          });
        }
        return unauthorized(req, reply, "invalid_credentials", "Invalid credentials.");
      }
      // A valid login clears the failed-attempt budget for this account.
      resetLoginFailures(account);
      // Rotate: drop the presenting session (if it belonged to this user),
      // then issue exactly one fresh token.
      const presenting = readSessionToken(req);
      if (presenting) {
        try {
          const old = getSessionByToken(presenting);
          // Cross-account login on a shared browser: the new session cookie
          // cannot authenticate a DELETE for the previous owner's push row,
          // so release that browser endpoint from the previous account while
          // its session still authenticates this request and before the
          // cookie rotates. Strictly scoped to the presenting session's user
          // and the exact matching enabled endpoint; failed logins never
          // reach this branch, and same-account logins keep their binding.
          if (
            old &&
            old.user_id !== verified.id &&
            parsed.data.releasePushEndpoint &&
            isSessionUnexpired(old)
          ) {
            releasePushSubscriptionForUser(
              getDb(),
              old.user_id,
              parsed.data.releasePushEndpoint,
              nowIso(),
            );
          }
          if (old && old.user_id === verified.id) {
            revokeSession(old.id);
            closeSseClientsForSession(old.id);
          }
        } catch {
          // ignore cleanup errors; login still proceeds
        }
      }
      const { token } = createSession(verified.id, {
        ip: req.ip,
        userAgent: req.headers["user-agent"],
      });
      setSessionCookie(req, reply, token);
      return reply.send({ user: publicUser(verified) });
    },
  );

  // ---- POST /api/logout ---------------------------------------------------
  app.post("/api/logout", async (req, reply) => {
    const raw = readSessionToken(req);
    if (raw) {
      const s = getSessionByToken(raw);
      if (s) {
        revokeSession(s.id);
        closeSseClientsForSession(s.id);
      }
    }
    clearSessionCookie(reply);
    return reply.send({ ok: true });
  });

  // ---- GET /api/auth/session ----------------------------------------------
  app.get("/api/auth/session", async (req, reply) => {
    const auth = authenticateRequest(req, reply);
    if (!auth) return reply.send({ authenticated: false });
    return reply.send({
      authenticated: true,
      user: publicUser(auth.user),
      session: {
        id: auth.session.id,
        createdAt: auth.session.created_at,
        expiresAt: auth.session.expires_at,
        stepUpAt: auth.session.step_up_at,
      },
    });
  });

  // ---- POST /api/auth/password (step-up) -----------------------------------
  // Strict route-level guard: every attempt costs an Argon2id verify, so
  // password guessing against a stolen cookie must be throttled here.
  app.post(
    "/api/auth/password",
    {
      config: {
        rateLimit: { max: 10, timeWindow: "10 minutes" },
      },
    },
    async (req, reply) => {
    const auth = authenticateRequest(req, reply);
    if (!auth) return unauthorized(req, reply);
    const parsed = stepUpRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return unauthorized(req, reply, "step_up_failed", "Step-up failed.");
    }
    const account = auth.user.username || auth.user.id;
    const budget = await verifyWithAccountBudget(account, () =>
      verifyStepUp(auth.user, auth.session.id, parsed.data.password),
    );
    if (!budget.ok) {
      if (budget.rateLimited) return rateLimitedPassword(req, reply);
      return unauthorized(req, reply, "step_up_failed", "Step-up failed.");
    }
    const fresh = getSessionByToken(readSessionToken(req) ?? "");
    return reply.send({ ok: true, stepUpAt: fresh?.step_up_at ?? nowIso() });
    },
  );

  // ---- POST /api/auth/change-password ---------------------------------------
  // In-app password change. The current password is the step-up proof; all
  // other sessions are revoked and the current one stays signed in.
  app.post(
    "/api/auth/change-password",
    { config: { rateLimit: { max: 10, timeWindow: "10 minutes" } } },
    async (req, reply) => {
      const auth = authenticateRequest(req, reply);
      if (!auth) return unauthorized(req, reply);
      const body =
        req.body !== null && typeof req.body === "object"
          ? (req.body as Record<string, unknown>)
          : null;
      const currentPassword = body?.["currentPassword"];
      const newPassword = body?.["newPassword"];
      if (
        typeof currentPassword !== "string" ||
        typeof newPassword !== "string" ||
        currentPassword.length === 0 ||
        newPassword.length < 12 ||
        newPassword.length > 256
      ) {
        return sendProblem(req, reply, 400, "Bad Request", {
          detail:
            "currentPassword and a newPassword of 12–256 characters are required.",
          code: "invalid_request",
        });
      }
      const account = auth.user.username || auth.user.id;
      const budget = await verifyWithAccountBudget(account, () =>
        verifyPassword(auth.user.password_hash, currentPassword),
      );
      if (!budget.ok) {
        if (budget.rateLimited) return rateLimitedPassword(req, reply);
        return unauthorized(
          req,
          reply,
          "step_up_failed",
          "Current password did not match.",
        );
      }
      const passwordHash = await hashPassword(newPassword);
      const now = nowIso();
      const db = getDb();
      // Every existing session (including the one being rotated) loses its
      // live SSE streams; the rotated replacement is a brand-new session id.
      const staleSessionIds = listSessions(auth.user.id).map((s) => s.id);
      let revoked = 0;
      const tx = db.transaction(() => {
        db.prepare(
          "UPDATE users SET password_hash = ?, rev = rev + 1, updated_at = ? WHERE id = ?",
        ).run(passwordHash, now, auth.user.id);
        const info = db
          .prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?")
          .run(auth.user.id, auth.session.id);
        revoked = Number(info.changes);
        // Password change is a lockout action: persistent API credentials
        // must not outlive it.
        db.prepare(
          "UPDATE capture_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
        ).run(now, auth.user.id);
        // A compromised MCP bearer must not survive a password change. The
        // revocation is scoped to this account; another user's bearer (or the
        // owner's, when a member resets) is untouched.
        revokeAllMcpTokens(db, auth.user.id);
      });
      tx();
      for (const sessionId of staleSessionIds) {
        closeSseClientsForSession(sessionId);
      }
      // The presenting cookie is a password-change credential too: rotate it
      // after the transaction so the old token is dead immediately and the
      // browser continues on the fresh one without a re-login.
      const rotated = rotateSession(auth.session.id, auth.user.id, {
        ip: req.ip,
        userAgent: req.headers["user-agent"],
      });
      confirmStepUp(rotated.session.id);
      setSessionCookie(req, reply, rotated.token);
      return reply.send({ ok: true, revokedSessions: revoked });
    },
  );

  // ---- GET /api/me ----------------------------------------------------------
  // Lightweight identity + workspace stamp for the client before it replays
  // an offline outbox. Deliberately does not return settings or task data.
  app.get(
    "/api/me",
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const auth = authenticateRequest(req, reply);
      if (!auth) return unauthorized(req, reply);
      return reply.send({
        user: publicUser(auth.user),
        workspaceEpoch: readWorkspaceEpoch(getDb()),
      });
    },
  );

  // ---- PATCH /api/me --------------------------------------------------------
  // Per-account preferences. Timezone is deliberately member-writable: it is
  // the fallback zone for this user's own reminders and shared-list quiet
  // hours, not the workspace-wide default.
  app.patch(
    "/api/me",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const auth = authenticateRequest(req, reply);
      if (!auth) return unauthorized(req, reply);
      const body =
        req.body !== null && typeof req.body === "object"
          ? (req.body as Record<string, unknown>)
          : null;
      const timezone = body?.["timezone"];
      if (typeof timezone !== "string" || !isValidTimeZone(timezone)) {
        return sendProblem(req, reply, 400, "Bad Request", {
          detail: "A valid IANA timezone is required.",
          code: "invalid_timezone",
        });
      }
      const rebased = applyUserTimezone(
        auth.user.id,
        auth.user.timezone,
        timezone,
      );
      return reply.send({
        user: publicUser({ ...auth.user, timezone }),
        rebased,
      });
    },
  );

  // ---- GET /api/auth/sessions ----------------------------------------------
  app.get("/api/auth/sessions", async (req, reply) => {
    const auth = authenticateRequest(req, reply);
    if (!auth) return unauthorized(req, reply);
    const sessions = listSessions(auth.user.id).map((s) => ({
      id: s.id,
      createdAt: s.created_at,
      lastSeenAt: s.last_seen_at,
      expiresAt: s.expires_at,
      ip: s.ip,
      userAgent: s.user_agent,
      current: s.id === auth.session.id,
    }));
    return reply.send({ sessions });
  });

  // ---- DELETE /api/auth/sessions/:id ----------------------------------------
  app.delete("/api/auth/sessions/:id", async (req, reply) => {
    const auth = authenticateRequest(req, reply);
    if (!auth) return unauthorized(req, reply);
    const id = (req.params as { id?: string })?.id;
    if (!id || typeof id !== "string" || id.length > 64) {
      return notFound(req, reply);
    }
    const target = listSessions(auth.user.id).find((s) => s.id === id);
    if (!target) return notFound(req, reply);
    if (id !== auth.session.id && !isStepUpFresh(auth.session)) {
      return forbidden(req, reply, "step_up_required", "Confirm your password first.");
    }
    revokeSession(id);
    closeSseClientsForSession(id);
    if (id === auth.session.id) clearSessionCookie(reply);
    return reply.send({ ok: true });
  });

  // ---- GET /api/users (owner-only, multi-account, no secrets) --------------
  app.get("/api/users", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return reply;
    return reply.send({
      users: listUsers().map((user) => ({
        id: user.id,
        username: user.username,
        role: user.role,
        timezone: user.timezone,
        createdAt: user.created_at,
        current: user.id === auth.user.id,
      })),
    });
  });

  // ---- POST /api/users (additional account; step-up required) ----------------
  app.post(
    "/api/users",
    { config: { rateLimit: { max: 10, timeWindow: "10 minutes" } } },
    async (req, reply) => {
      const auth = requireOwner(req, reply);
      if (!auth) return reply;
      if (!isStepUpFresh(auth.session)) {
        return forbidden(
          req,
          reply,
          "step_up_required",
          "Confirm your password first.",
        );
      }
      const body =
        req.body !== null && typeof req.body === "object"
          ? (req.body as Record<string, unknown>)
          : null;
      const username =
        typeof body?.["username"] === "string"
          ? body["username"].trim().toLowerCase()
          : "";
      const password =
        typeof body?.["password"] === "string" ? body["password"] : "";
      const timezone =
        typeof body?.["timezone"] === "string" ? body["timezone"] : "UTC";
      if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(username)) {
        return sendProblem(req, reply, 400, "Bad Request", {
          detail:
            "username must be 2–64 lowercase letters, numbers, dots, underscores, or hyphens.",
          code: "invalid_username",
        });
      }
      if (password.length < 12 || password.length > 256) {
        return sendProblem(req, reply, 400, "Bad Request", {
          detail: "password must be 12–256 characters.",
          code: "invalid_password",
        });
      }
      if (!isValidTimeZone(timezone)) {
        return sendProblem(req, reply, 400, "Bad Request", {
          detail: "Unknown timezone.",
          code: "invalid_timezone",
        });
      }
      if (getUserByUsername(username)) {
        return conflict(req, reply, "username_exists", "That username is taken.");
      }
      try {
        const user = await createUser({ username, password, timezone });
        return reply.code(201).send({
          user: publicUser(user),
          note: "This account has its own private lists and tasks.",
        });
      } catch {
        return conflict(req, reply, "username_exists", "That username is taken.");
      }
    },
  );

  // ---- GET /api/bootstrap ----------------------------------------------------
  app.get("/api/bootstrap", async (req, reply) => {
    const auth = authenticateRequest(req, reply);
    if (!auth) return unauthorized(req, reply);
    const cfg = loadConfig();
    const db = getDb();
    let lists: Array<Record<string, unknown>> = [];
    let tasks: Array<Record<string, unknown>> = [];
    let dailyNotes: unknown[] = [];
    let tags: Array<Record<string, unknown>> = [];
    let taskTags: Array<Record<string, unknown>> = [];
    const readLists = (): Array<Record<string, unknown>> =>
      db
        .prepare(
          `SELECT l.*,
                  CASE WHEN l.user_id = ? THEN 0 ELSE 1 END AS shared,
                  owner.username AS owner_username
             FROM lists l
             JOIN users owner ON owner.id = l.user_id
            WHERE l.deleted_at IS NULL
              AND (l.user_id = ? OR EXISTS (
                SELECT 1 FROM list_members lm
                 WHERE lm.list_id = l.id AND lm.user_id = ?
              ))
            ORDER BY shared ASC, l.created_at ASC`,
        )
        .all(auth.user.id, auth.user.id, auth.user.id) as Array<
        Record<string, unknown>
      >;
    try {
      lists = readLists();
    } catch {
      lists = [];
    }
    try {
      tasks = db
        .prepare(
          `SELECT t.* FROM tasks t
            WHERE (${TASK_ACCESS_SQL}) AND t.deleted_at IS NULL
            ORDER BY CASE WHEN t.status = 'open' THEN 0 ELSE 1 END ASC,
                     t.created_at DESC, t.id DESC
            LIMIT ?`,
        )
        .all(
          auth.user.id,
          auth.user.id,
          auth.user.id,
          BOOTSTRAP_TASKS_LIMIT,
        ) as Array<Record<string, unknown>>;
    } catch {
      tasks = [];
    }
    // Accessible-task total for the truncation flag: same access SQL as the
    // capped list above, so `tasksTotal > tasks.length` means the 5,000-row
    // cap actually cut rows. Falls back to the returned count on failure.
    let tasksTotalCount = tasks.length;
    try {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS n FROM tasks t
            WHERE (${TASK_ACCESS_SQL}) AND t.deleted_at IS NULL`,
        )
        .get(auth.user.id, auth.user.id, auth.user.id) as
        | { n?: unknown }
        | undefined;
      tasksTotalCount =
        typeof row?.n === "number" ? row.n : tasks.length;
    } catch {
      tasksTotalCount = tasks.length;
    }
    const tasksMeta = bootstrapTasksMeta(tasksTotalCount, tasks.length);
    try {
      tags = db
        .prepare(
          `SELECT tg.*,
                  (SELECT COUNT(*) FROM task_tags tt
                     JOIN tasks t ON t.id = tt.task_id
                    WHERE tt.tag_id = tg.id AND t.deleted_at IS NULL
                      AND t.status = 'open' AND (${TASK_ACCESS_SQL})) AS open_count
             FROM tags tg
            WHERE tg.user_id = ? AND tg.deleted_at IS NULL
            ORDER BY lower(tg.name) ASC, tg.id ASC`,
        )
        .all(
          auth.user.id,
          auth.user.id,
          auth.user.id,
          auth.user.id,
        ) as Array<Record<string, unknown>>;
    } catch {
      tags = [];
    }
    try {
      // Restrict to the capped task set above (same access SQL, deleted_at
      // filter, ORDER BY with id tie-break, and LIMIT) so an over-cap
      // workspace does not return unbounded task_tags rows. Params are
      // access x3 + limit + user, matching placeholder order.
      taskTags = db
        .prepare(
          `WITH capped AS (
             SELECT t.id FROM tasks t
              WHERE (${TASK_ACCESS_SQL}) AND t.deleted_at IS NULL
              ORDER BY CASE WHEN t.status = 'open' THEN 0 ELSE 1 END ASC,
                       t.created_at DESC, t.id DESC
              LIMIT ?
           )
           SELECT tt.task_id, tt.tag_id FROM task_tags tt
             JOIN capped c ON c.id = tt.task_id
             JOIN tags tg ON tg.id = tt.tag_id
            WHERE tg.deleted_at IS NULL AND tg.user_id = ?`,
        )
        .all(
          auth.user.id,
          auth.user.id,
          auth.user.id,
          BOOTSTRAP_TASKS_LIMIT,
          auth.user.id,
        ) as Array<Record<string, unknown>>;
    } catch {
      taskTags = [];
    }
    try {
      const { listDailyNotes } = await import("./dailyNotes.js");
      dailyNotes = listDailyNotes(auth.user.id);
    } catch {
      dailyNotes = [];
    }
    // Seed the Inbox before revision computation so the ETag/cursor reflect
    // it. ensureInboxList is the same helper user creation uses; the partial
    // unique index makes concurrent bootstrap calls converge instead of
    // racing two Inbox rows into existence.
    if (
      lists.length === 0 ||
      !lists.some(
        (list) =>
          (list["is_inbox"] === 1 || list["is_inbox"] === true) &&
          list["user_id"] === auth.user.id,
      )
    ) {
      try {
        ensureInboxList(auth.user.id);
        lists = readLists();
      } catch {
        // A concurrent request may have just created it; the next bootstrap
        // (or the response below) will see the row.
        try {
          lists = readLists();
        } catch {
          lists = [];
        }
      }
    }
    const maxRev = currentMaxRev();
    const cursor = currentCursor();
    reply.header("ETag", etagForRev(maxRev));
    return reply.send({
      user: publicUser(auth.user),
      // Secret-like keys (mcp.tokens.v1, vapid_private_key, …) must never
      // leave the server. Members additionally do not receive workspace-global
      // notification/admin settings (Round 3).
      settings: visibleSettings(isOwner(auth.user), auth.user.id),
      lists,
      tasks,
      // Additive cap signal: the list above is capped at
      // BOOTSTRAP_TASKS_LIMIT, so clients can warn that the offline snapshot
      // is partial when tasksTruncated is true.
      tasksTotal: tasksMeta.tasksTotal,
      tasksTruncated: tasksMeta.tasksTruncated,
      dailyNotes,
      tags,
      taskTags,
      serverTime: nowIso(),
      maxRev,
      cursor,
      // A restore bumps this; clients compare it before replaying an offline
      // outbox so pre-restore mutations cannot land on restored rows.
      workspaceEpoch: readWorkspaceEpoch(db),
      vapidPublicKey: cfg.vapidPublicKey,
      // Lets the client show the per-user Hermes panel without probing an
      // owner-only endpoint. Default "owner" keeps members on the old UI.
      mcpTenancy: mcpTenancyMode(),
      agent: { enabled: false, connected: false },
    });
  });

  // ---- GET /api/events (delegates to sseHandler) ---------------------------
  app.get("/api/events", async (req, reply) => {
    const auth = authenticateRequest(req, reply);
    if (!auth) {
      return unauthorized(req, reply);
    }
    await sseHandler(req, reply, {
      userId: auth.user.id,
      sessionId: auth.session.id,
    });
  });

  // M3-BACKUP-BEGIN (M3 backup/trust: export/import/restore, activity/undo,
  // task ledger, trash, settings. Plan §3 backup format + §5 routes + §8
  // restore security + §9 ledger one-liner. No scheduler/push logic is touched
  // here — this block only appends routes.)
  function m3db(): BackupDb {
    return getDb() as unknown as BackupDb;
  }

  function m3audit(input: RecordActivityInput): void {
    try {
      recordActivity(getDb() as unknown as ActivityDb, {
        ...input,
        // Activity provenance follows the authenticated actor when the caller
        // did not state one explicitly.
        userId: input.userId ?? input.actorId ?? null,
      });
    } catch {
      // Audit is best-effort; never fail the mutation it describes.
    }
  }

  function m3problem(req: FastifyRequest, reply: FastifyReply, err: unknown) {
    if (
      err instanceof Error &&
      (err as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE"
    ) {
      return sendProblem(req, reply, 413, "Payload Too Large", {
        detail: "Backup exceeds the configured upload cap.",
        code: "backup_too_large",
      });
    }
    if (err instanceof BackupVerificationError) {
      const tooBig = err.errors.some((e) => e.includes("exceeds"));
      return sendProblem(
        req,
        reply,
        tooBig ? 413 : 400,
        tooBig ? "Payload Too Large" : "Bad Request",
        {
          detail: err.errors.join("; "),
          code: tooBig ? "backup_too_large" : "invalid_backup",
        },
      );
    }
    if (err instanceof BackupEncryptionUnavailableError) {
      // Configured-but-invalid BACKUP_AGE_RECIPIENT: typed 503, never a
      // generic 500 and never a plaintext fallback export.
      return sendProblem(req, reply, 503, "Service Unavailable", {
        detail: err.message,
        code: err.code,
      });
    }
    if (err instanceof RestoreError || err instanceof ActivityError) {
      if (err.status === 503) reply.header("retry-after", "5");
      const title =
        err.status === 404
          ? "Not Found"
          : err.status === 409
            ? "Conflict"
            : err.status === 403
              ? "Forbidden"
              : err.status === 428
                ? "Precondition Required"
                : err.status === 503
                  ? "Service Unavailable"
                  : "Bad Request";
      return sendProblem(req, reply, err.status, title, {
        detail: err.message,
        code: err.code,
      });
    }
    throw err;
  }

  // ---- GET /api/backup/export (JSON download) ------------------------------
  // Bulk data leaves the server here: require a fresh step-up on top of auth
  // (§8), and throttle so exports cannot be used to pin disk/CPU.
  app.get(
    "/api/backup/export",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return reply;
    if (!isStepUpFresh(auth.session)) {
      return forbidden(
        req,
        reply,
        "step_up_required",
        "Confirm your password first.",
      );
    }
    // Pure read: build bytes in memory. No file, no backup_runs row. A
    // snapshot is persisted only by POST /api/backup/run.
    try {
      const result = await buildBackupBytes(m3db(), { logger: req.log });
      const body = Buffer.from(result.bytes);
      if (!result.restorability.restorable) {
        reply.header("x-morrow-backup-restorable", "false");
      }
      if (result.age?.enabled) {
        reply.header("x-backup-age", "age");
        reply.header("x-backup-age-recipient", result.age.recipient ?? "");
      }
      return reply
        .header("cache-control", "no-store")
        .header(
          "content-type",
          result.encrypted ? "application/octet-stream" : "application/json",
        )
        .header("content-disposition", `attachment; filename="${result.name}"`)
        .header("x-backup-sha256", result.sha256)
        .send(body);
    } catch (err) {
      return m3problem(req, reply, err);
    }
    },
  );

  // ---- POST /api/backup/run (nightly manual snapshot + retention) -----------
  app.post(
    "/api/backup/run",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return reply;
    if (!isStepUpFresh(auth.session)) {
      return forbidden(
        req,
        reply,
        "step_up_required",
        "Confirm your password first.",
      );
    }
    try {
      const { run, pruned, restorability } = await runBackupNow(m3db(), {
        status: "nightly",
        logger: req.log,
      });
      return reply.send({
        run: {
          id: run.id,
          name: run.name,
          sha256: run.sha256,
          bytes: run.bytes,
          schemaVersion: run.schemaVersion,
          createdAt: run.createdAt,
          status: run.status,
          downloadUrl: `/api/backup/download/${run.id}`,
        },
        pruned: pruned.map((p) => ({ id: p.id, path: p.path })),
        // Additive: whether this snapshot would still pass the restore
        // byte/node gates (mirrors the export download header).
        restorability,
      });
    } catch (err) {
      return m3problem(req, reply, err);
    }
    },
  );

  // ---- GET /api/backup/runs (ledger) -----------------------------------------
  app.get("/api/backup/runs", async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return reply;
    const runs = listBackupRuns(m3db());
    return reply.send({
      runs: runs.map((r) => ({
        id: r.id,
        name: r.name,
        sha256: r.sha256,
        bytes: r.bytes,
        schemaVersion: r.schemaVersion,
        createdAt: r.createdAt,
        status: r.status,
        fileExists: r.fileExists,
        downloadUrl: `/api/backup/download/${r.id}`,
      })),
    });
  });

  // ---- GET /api/backup/download/:id -------------------------------------------
  app.get(
    "/api/backup/download/:id",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
    const auth = requireOwner(req, reply);
    if (!auth) return reply;
    if (!isStepUpFresh(auth.session)) {
      return forbidden(
        req,
        reply,
        "step_up_required",
        "Confirm your password first.",
      );
    }
    const id = (req.params as { id?: string })?.id ?? "";
    let file: { entry: { name: string; sha256: string }; bytes: Buffer };
    try {
      file = readBackupRunFile(m3db(), id);
    } catch (err) {
      return m3problem(req, reply, err);
    }
    const encrypted = file.entry.name.endsWith(".age");
    // Mirror GET /api/backup/export: flag a stored file that would no
    // longer pass the restore gates. Semantics: header absent when
    // judged restorable, "false" only when judged unrestorable, and
    // "unknown" when the bytes cannot be judged at all (null - e.g. an
    // age file with no identity configured).
    const restorability = await backupRestorabilityForBytes(file.bytes);
    if (!restorability) {
      reply.header("x-morrow-backup-restorable", "unknown");
    } else if (!restorability.restorable) {
      reply.header("x-morrow-backup-restorable", "false");
    }
    return reply
      .header(
        "content-type",
        encrypted ? "application/octet-stream" : "application/json",
      )
      .header("content-disposition", `attachment; filename="${file.entry.name}"`)
      .header("x-backup-sha256", file.entry.sha256)
      .send(file.bytes);
    },
  );

  // ---- POST /api/backup/import?dryRun=1 (multipart, step-up, typed confirm) ---
  // Do NOT raise the route bodyLimit here: it applies to every content type
  // and would let an unauthenticated JSON/text request buffer up to
  // BACKUP_MAX_MB before the handler's auth check. Multipart is streamed by
  // @fastify/multipart, which enforces resolveBackupMaxBytes() itself (see
  // index.ts); non-multipart bodies keep Fastify's 1 MiB framework cap (and
  // scoped parser caps) and are rejected before auth on overflow.
  app.post(
    "/api/backup/import",
    {
      config: { rateLimit: { max: 10, timeWindow: "5 minutes" } },
    },
    async (req, reply) => {
      const auth = requireOwner(req, reply);
      if (!auth) return reply;
      if (!isStepUpFresh(auth.session)) {
        return forbidden(
          req,
          reply,
          "step_up_required",
          "Confirm your password first.",
        );
      }
      const contentType = String(req.headers["content-type"] ?? "");
      if (!contentType.includes("multipart/form-data")) {
        return sendProblem(req, reply, 400, "Bad Request", {
          detail:
            "Send multipart/form-data with the backup in field 'backup' (and 'confirm' when applying).",
          code: "multipart_required",
        });
      }
      let fileBytes: Buffer | null = null;
      let fileTruncated = false;
      let confirm: unknown;
      try {
        for await (const part of req.parts()) {
          if (part.type === "file") {
            if (part.fieldname !== "backup" || fileBytes) {
              part.file.resume();
              continue;
            }
            fileBytes = await part.toBuffer();
            fileTruncated =
              (part.file as unknown as { truncated?: boolean }).truncated ===
              true;
          } else if (part.type === "field" && part.fieldname === "confirm") {
            confirm = part.value;
          }
        }
      } catch (err) {
        return m3problem(req, reply, err);
      }
      if (!fileBytes) {
        return sendProblem(req, reply, 400, "Bad Request", {
          detail: "Multipart field 'backup' is required.",
          code: "missing_backup",
        });
      }
      const maxBackupBytes = resolveBackupMaxBytes();
      if (fileTruncated || fileBytes.byteLength > maxBackupBytes) {
        return sendProblem(req, reply, 413, "Payload Too Large", {
          detail: `Backup exceeds the ${maxBackupBytes} byte upload cap.`,
          code: "backup_too_large",
        });
      }
      const query = req.query as { dryRun?: unknown } | undefined;
      if (query?.dryRun !== undefined && typeof query.dryRun !== "string") {
        return sendProblem(req, reply, 400, "Bad Request", {
          detail: "dryRun must appear at most once.",
          code: "invalid_request",
        });
      }
      const dryRun = query?.dryRun === "1" || query?.dryRun === "true";
      let document;
      try {
        document = await verifyUploadBackupAsync(fileBytes);
      } catch (err) {
        return m3problem(req, reply, err);
      }
      if (dryRun) {
        const live = readLiveBackupData();
        // Preview the same owner remap the apply path uses, otherwise a
        // cross-instance restore looks like "delete everything + add new IDs".
        const incoming = remapBackupPrimaryOwner(
          getDb() as unknown as BackupDb,
          document.data,
          {
            primaryOwnerId:
              typeof document.primaryOwnerId === "string"
                ? document.primaryOwnerId
                : null,
          },
        );
        const diff = computeRestoreDiff(live, incoming);
        // Temp-apply the verified (owner-remapped) document to a scratch
        // :memory: DB so FK/CHECK/UNIQUE/NOT NULL failures reject here with
        // the same 400 invalid_backup shape instead of passing the preview
        // and failing only at live restore. This runs last on purpose: the
        // route owner check, fresh step-up, rate limit, multipart/size
        // gates, upload verification, and the diff above all precede it,
        // and the scratch apply never touches the live DB or sessions. It
        // is a full apply (seconds on a 5000-task backup) with no dedicated
        // timeout; the gates above are its abuse bound.
        try {
          assertDocumentAppliesToScratchDb({ ...document, data: incoming });
        } catch (err) {
          return m3problem(req, reply, err);
        }
        return reply.send({
          dryRun: true,
          sha256: document.sha256,
          exportedAt: document.exportedAt,
          schemaVersion: document.schemaVersion,
          // Signed export-cap metadata: counts.activity alone cannot tell a
          // complete 5,000-row log from a truncated one (additive fields;
          // counts shape unchanged). Older documents without the metadata
          // report false (`activityTruncated`) plus an unknown-completeness
          // warning in `warnings` when they carry any activity rows.
          activityTruncated: backupActivityTruncation(document).truncated,
          warnings: backupActivityWarnings(document),
          bytes: fileBytes.byteLength,
          // Report every collection the schema carries, so a dry run never
          // under-reports what an apply would replace.
          counts: Object.fromEntries(
            Object.entries(document.data).map(([key, value]) => [
              key,
              Array.isArray(value)
                ? value.length
                : value && typeof value === "object"
                  ? Object.keys(value).length
                  : 0,
            ]),
          ),
          diff,
        });
      }
      try {
        assertRestoreConfirm({ confirm });
      } catch (err) {
        return m3problem(req, reply, err);
      }
      try {
        const outcome = await restoreDatabaseFromBackup(
          resolveDatabasePath(),
          fileBytes,
          { actor: "user", actorId: auth.user.id, document, logger: req.log },
        );
        return reply.send({ dryRun: false, ...outcome });
      } catch (err) {
        return m3problem(req, reply, err);
      }
    },
  );

  // ---- GET/PATCH /api/settings (non-secret settings only) ----------------------
  app.get("/api/settings", async (req, reply) => {
    const auth = authenticateRequest(req, reply);
    if (!auth) return unauthorized(req, reply);
    return reply.send({ settings: visibleSettings(isOwner(auth.user), auth.user.id) });
  });

  app.patch("/api/settings", async (req, reply) => {
    const auth = authenticateRequest(req, reply);
    if (!auth) return unauthorized(req, reply);
    const owner = isOwner(auth.user);
    const perUser = mcpTenancyMode() === "per_user";
    if (!owner && !perUser) {
      return forbidden(
        req,
        reply,
        "owner_only",
        "Only the workspace owner can change workspace settings.",
      );
    }
    const body = req.body as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return sendProblem(req, reply, 400, "Bad Request", {
        detail: "Settings body must be a JSON object.",
        code: "invalid_settings",
      });
    }
    // Assistant and MCP configuration are never writable here: they have
    // dedicated, step-up-protected routes with their own validation. The key
    // loop below rejects them by name, so there is no step-up path to keep.
    for (const [key, value] of Object.entries(body)) {
      if (key.length === 0 || key.length > 128) {
        return sendProblem(req, reply, 400, "Bad Request", {
          detail: `Invalid settings key: ${key.slice(0, 32)}.`,
          code: "invalid_settings",
        });
      }
      if (!owner) {
        const allowed = PER_USER_PREFERENCE_KEYS.has(key);
        if (!allowed) {
          return forbidden(
            req,
            reply,
            "owner_only",
            `Only the workspace owner can change "${key}".`,
          );
        }
      }
      const protectedKey = protectedSettingKey(key);
      if (protectedKey) {
        return sendProblem(req, reply, 403, "Forbidden", {
          detail: protectedKey.endpoint
            ? `${protectedKey.reason} Use ${protectedKey.endpoint}.`
            : protectedKey.reason,
          code: "protected_setting",
        });
      }
      const invalid = validateSettingValue(key, value);
      if (invalid) {
        return sendProblem(req, reply, 400, "Bad Request", {
          detail: invalid,
          code: "invalid_settings",
        });
      }
      if (isSecretLikeKey(key)) {
        return sendProblem(req, reply, 400, "Bad Request", {
          detail: `Settings key "${key}" looks secret and cannot be set here.`,
          code: "secret_setting_rejected",
        });
      }
      let encoded: string;
      try {
        encoded = typeof value === "string" ? value : JSON.stringify(value);
        if (encoded === undefined) throw new Error("unserializable");
      } catch {
        return sendProblem(req, reply, 400, "Bad Request", {
          detail: `Settings value for "${key}" is not JSON-serializable.`,
          code: "invalid_settings",
        });
      }
      if (encoded.length > 100_000) {
        return sendProblem(req, reply, 400, "Bad Request", {
          detail: `Settings value for "${key}" is too large.`,
          code: "invalid_settings",
        });
      }
    }
    const db = getDb();
    // Hermes keys stay owner-only for members (the loop above rejects them
    // with owner_only before this point, in every tenancy mode), so this
    // gate is reached only by an actor allowed to write them. A change to a
    // different effective value needs a fresh step-up — the same
    // isStepUpFresh mechanism as PATCH /api/mcp and the backup routes — and
    // nothing in the body is written when it is missing. Same-value writes
    // are no-ops. An absent row's effective value is the documented default
    // every reader falls back to (panel: hermesMode "off",
    // hermesApprovalPolicy "always_review", hermesGatewayUrl ""), so
    // submitting those defaults on a fresh install is a no-op, not a change.
    const hermesEffectiveDefaults: Record<string, unknown> = {
      hermesMode: "off",
      hermesApprovalPolicy: "always_review",
      hermesGatewayUrl: "",
      // Absent row reads as on (see readHermesSettings), so submitting
      // `true` on a fresh install is a no-op, not a step-up change.
      hermesNotifyProposals: true,
    };
    let hermesChanged = false;
    for (const key of HERMES_STEP_UP_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
      const row = db
        .prepare(
          "SELECT value FROM settings WHERE key = ? AND deleted_at IS NULL",
        )
        .get(key) as { value: string } | undefined;
      const effectiveValue = row
        ? decodedStoredSetting(row.value)
        : hermesEffectiveDefaults[key];
      if (
        encodedSettingValue(effectiveValue) !==
        encodedSettingValue(body[key])
      ) {
        hermesChanged = true;
        break;
      }
    }
    if (hermesChanged && !isStepUpFresh(auth.session)) {
      return forbidden(
        req,
        reply,
        "step_up_required",
        "Confirm your password first.",
      );
    }
    const now = nowIso();
    const tx = db.transaction(() => {
      for (const [key, value] of Object.entries(body)) {
        const encoded = typeof value === "string" ? value : JSON.stringify(value);
        // Members write allowlisted UI preferences into their own internal
        // namespace so changing them cannot alter the owner's workspace
        // defaults; owner edits keep the global settings keys.
        const storageKey =
          !owner && PER_USER_PREFERENCE_KEYS.has(key)
            ? userPreferenceStorageKey(auth.user.id, key)
            : key;
        db.prepare(
          `INSERT INTO settings (key, value, rev, updated_at) VALUES (?, ?, 1, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, rev = rev + 1, updated_at = excluded.updated_at, deleted_at = NULL`,
        ).run(storageKey, encoded, now);
      }
    });
    tx();
    m3audit({
      actor: "user",
      actorId: auth.user.id,
      action: "settings.update",
      entityType: "settings",
      entityId: "settings",
      summary: `Updated ${Object.keys(body).length} setting(s)`,
    });
    return reply.send({
      settings: visibleSettings(isOwner(auth.user), auth.user.id),
    });
  });

  // ---- GET /api/activity (seq cursor for SSE replay) ------------------------------
  app.get("/api/activity", async (req, reply) => {
    const auth = authenticateRequest(req, reply);
    if (!auth) return unauthorized(req, reply);
    const rawQuery = (req.query ?? {}) as Record<string, unknown>;
    // Same scalar rule as tasks/proposals: repeated keys parse to arrays.
    // Number(array) was benign here (NaN → invalid_cursor/default limit),
    // but reject uniformly so dup-param handling has one meaning.
    for (const key of ["cursor", "limit", "order"]) {
      const value = rawQuery[key];
      if (value !== undefined && typeof value !== "string") {
        return sendProblem(req, reply, 400, "Bad Request", {
          detail: `${key} must appear at most once.`,
          code: "invalid_request",
        });
      }
    }
    const query = rawQuery as
      | { cursor?: string; limit?: string; order?: string }
      | undefined;
    const order = query?.order === "desc" ? "desc" : "asc";
    const cursor =
      query?.cursor === undefined ? undefined : Number(query.cursor);
    const limit = query?.limit === undefined ? 200 : Number(query.limit);
    if (
      cursor !== undefined &&
      (!Number.isSafeInteger(cursor) || cursor < 0)
    ) {
      return sendProblem(req, reply, 400, "Bad Request", {
        detail: "cursor must be a non-negative integer seq.",
        code: "invalid_cursor",
      });
    }
    const requestedLimit = Math.min(
      Math.max(Number.isSafeInteger(limit) ? limit : 200, 1),
      500,
    );
    const seedCursor =
      cursor !== undefined
        ? cursor
        : order === "desc"
          ? Number.MAX_SAFE_INTEGER
          : 0;
    const results: ReturnType<typeof listActivity>["rows"] = [];
    let scanCursor = seedCursor;
    let next = seedCursor;
    for (;;) {
      const remaining = requestedLimit - results.length;
      if (remaining <= 0) break;
      const batch = listActivity(m3db(), {
        cursor: scanCursor,
        limit: remaining,
        order,
        // Members see only their own actions; the visibility helper still
        // checks entity access and keeps actor-only rows private.
        ...(isOwner(auth.user) ? {} : { actorId: auth.user.id }),
      });
      if (batch.rows.length === 0) {
        next = batch.cursor;
        break;
      }
      let consumed = 0;
      for (const row of batch.rows) {
        consumed += 1;
        if (canViewActivityRow(row, auth.user)) {
          results.push(row);
          next = row.seq;
        }
        if (results.length >= requestedLimit) break;
      }
      if (consumed < batch.rows.length || results.length >= requestedLimit) {
        break;
      }
      next = batch.cursor;
      scanCursor = batch.cursor;
      if (batch.rows.length < remaining) break;
    }
    return reply.send({
      activities: results.map((r) => activityToJson(r)),
      cursor: next,
    });
  });

  // ---- POST /api/activity/:id/undo (single-op revert) ------------------------------
  app.post("/api/activity/:id/undo", async (req, reply) => {
    const auth = authenticateRequest(req, reply);
    if (!auth) return unauthorized(req, reply);
    const raw = (req.params as { id?: string })?.id ?? "";
    const seq = /^\d{1,15}$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(seq) || seq <= 0) {
      return sendProblem(req, reply, 400, "Bad Request", {
        detail: "Activity id must be a positive integer seq.",
        code: "invalid_activity_id",
      });
    }
    const activityRow = getActivity(m3db(), seq);
    const isOwnerUser = isOwner(auth.user);
    const entityType = activityRow?.entity_type?.toLowerCase() ?? "";
    const entityId = activityRow?.entity_id ?? "";
    const accessible =
      entityType === "task" || entityType === "tasks"
        ? Boolean(entityId) &&
          canAccessTask(auth.user.id, entityId, { includeDeleted: true })
        : entityType === "list" || entityType === "lists"
          ? Boolean(entityId) &&
            canAccessList(auth.user.id, entityId, { includeDeleted: true })
          : false;
    if (!isOwnerUser) {
      // Direct-seq authorization, not just list filtering: a member can undo
      // only an action they performed on a task/list they can still access.
      // A mismatch is a 404 so the row's existence is not disclosed.
      if (!activityRow || activityRow.actor_id !== auth.user.id) {
        return notFound(req, reply);
      }
      if (!accessible) return notFound(req, reply);
    } else if (activityRow && activityRow.actor_id !== auth.user.id) {
      // Owner can view the workspace feed but still needs current/historical
      // task/list access to undo another account's action; private member
      // tasks and proposals stay 404. Own rows (including purge rows whose
      // entity is gone) fall through so undo reports its specific 409.
      if (!accessible) return notFound(req, reply);
    }
    // Sharing mutations change who can see a list, so undo has the same
    // step-up requirement as the forward action. Without it a stale session
    // could silently re-grant access by reverting a `list.unshare`.
    if (
      activityRow &&
      (activityRow.action === "list.share" ||
        activityRow.action === "list.unshare") &&
      !isStepUpFresh(auth.session)
    ) {
      return forbidden(
        req,
        reply,
        "step_up_required",
        "Confirm your password first.",
      );
    }
    try {
      const result = undoActivity(m3db(), seq, {
        actor: "user",
        actorId: auth.user.id,
      });
      return reply.send({
        undone: result.undoneSeq,
        activitySeq: result.seq,
        entityType: result.entityType,
        entityId: result.entityId,
      });
    } catch (err) {
      return m3problem(req, reply, err);
    }
  });

  // ---- GET /api/tasks/:id/ledger (§9 one-liner backing data) -------------------------
  app.get("/api/tasks/:id/ledger", async (req, reply) => {
    const auth = authenticateRequest(req, reply);
    if (!auth) return unauthorized(req, reply);
    const id = (req.params as { id?: string })?.id ?? "";
    if (!id || id.length > 64) return notFound(req, reply);
    const db = getDb();
    // Read access follows the task, not the creator: a shared-list member can
    // read the delivery state of a task they are allowed to see, and a list
    // owner can read one a member created.
    if (!canAccessTask(auth.user.id, id)) return notFound(req, reply);
    const task = db
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!task) return notFound(req, reply);
    const devices =
      (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM push_subscriptions
             WHERE user_id = ? AND enabled = 1 AND deleted_at IS NULL`,
          )
          .get(auth.user.id) as { n: number }
      ).n +
      (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM notification_targets
             WHERE user_id = ? AND enabled = 1 AND deleted_at IS NULL`,
          )
          .get(auth.user.id) as { n: number }
      ).n;
    const last = db
      .prepare(
        `SELECT d.status, d.last_status, d.sent_at, d.created_at
           FROM deliveries d
          WHERE d.task_id = ?
            AND (
              (d.channel = 'webpush' AND EXISTS (
                SELECT 1 FROM push_subscriptions ps
                 WHERE ps.id = d.subscription_id AND ps.user_id = ?
              ))
              OR (d.channel IN ('ntfy','webhook') AND EXISTS (
                SELECT 1 FROM notification_targets nt
                 WHERE nt.id = d.subscription_id AND nt.user_id = ?
              ))
              -- A skipped "no devices" row has no recipient; it is a
              -- task-level event, not another user's push metadata.
              OR d.subscription_id = ''
            )
          ORDER BY d.created_at DESC LIMIT 1`,
      )
      .get(id, auth.user.id, auth.user.id) as
      | {
          status: string;
          last_status: string | null;
          sent_at: string | null;
          created_at: string;
        }
      | undefined;
    return reply.send({
      taskId: id,
      next_occurrence_at: task["next_occurrence_at"] ?? null,
      next_occurrence_local: task["next_occurrence_local"] ?? null,
      devices,
      last_sent: last?.sent_at ?? null,
      last_status: last?.last_status ?? last?.status ?? null,
    });
  });

  // ---- GET /api/trash (Recently Deleted, §9) -------------------------------------------
  app.get("/api/trash", async (req, reply) => {
    const auth = authenticateRequest(req, reply);
    if (!auth) return unauthorized(req, reply);
    const db = getDb();
    const tasks = db
      .prepare(
        `SELECT t.* FROM tasks t
          WHERE t.deleted_at IS NOT NULL AND (${TASK_ACCESS_SQL})
          ORDER BY t.updated_at DESC LIMIT 200`,
      )
      .all(auth.user.id, auth.user.id, auth.user.id);
    const lists = db
      .prepare(
        "SELECT * FROM lists WHERE user_id = ? AND deleted_at IS NOT NULL ORDER BY updated_at DESC LIMIT 200",
      )
      .all(auth.user.id);
    return reply.send({ tasks, lists });
  });

  function m3restoreFromTrash(
    req: FastifyRequest,
    reply: FastifyReply,
    table: "tasks" | "lists",
  ) {
    const auth = authenticateRequest(req, reply);
    if (!auth) return unauthorized(req, reply);
    const id = (req.params as { id?: string })?.id ?? "";
    if (!id || id.length > 64) return notFound(req, reply);
    const db = getDb();
    const before =
      table === "tasks"
        ? (db
            .prepare("SELECT * FROM tasks WHERE id = ?")
            .get(id) as Record<string, unknown> | undefined)
        : (db
            .prepare("SELECT * FROM lists WHERE id = ? AND user_id = ?")
            .get(id, auth.user.id) as Record<string, unknown> | undefined);
    if (!before) return notFound(req, reply);
    if (
      table === "tasks" &&
      !canAccessTask(auth.user.id, id, { includeDeleted: true })
    ) {
      return notFound(req, reply);
    }
    if (before["deleted_at"] == null) {
      return conflict(req, reply, "not_deleted", "Item is not in trash.");
    }
    const now = nowIso();
    // Restoring must not put a task back into a list the caller can no longer
    // see. Drop it into the inbox instead of leaking it into someone else's
    // collection.
    let restoredListId: string | null = null;
    if (table === "tasks") {
      const rawListId = before["list_id"];
      const candidate = typeof rawListId === "string" ? rawListId : null;
      restoredListId =
        candidate && canAccessList(auth.user.id, candidate) ? candidate : null;
    }
    try {
      if (table === "tasks") {
        restoreTaskFromTrash(db, id, restoredListId, now);
      } else {
        db.prepare(
          `UPDATE "lists" SET deleted_at = NULL, rev = rev + 1, updated_at = ?
           WHERE id = ?`,
        ).run(now, id);
        // Deleting a list unlinks its tasks so they survive in Inbox. Restore
        // the memberships recorded in the delete activity when those tasks are
        // still unlinked and live.
        const deletion = db
          .prepare(
            `SELECT before_json FROM activity
              WHERE action = 'list.delete' AND entity_id = ?
              ORDER BY seq DESC LIMIT 1`,
          )
          .get(id) as { before_json: string } | undefined;
        if (deletion) {
          try {
            const snapshot = JSON.parse(deletion.before_json) as {
              memberTaskIds?: unknown;
            };
            const taskIds = Array.isArray(snapshot.memberTaskIds)
              ? snapshot.memberTaskIds.filter(
                  (value): value is string => typeof value === "string",
                )
              : [];
            reattachTasksToList(db, id, taskIds, now, auth.user.id);
          } catch {
            // A malformed legacy activity row must not block the list restore.
          }
        }
      }
    } catch (err) {
      // A restored CalDAV row can collide with a live one in the same
      // collection (per-collection UID/href indexes).
      if (/UNIQUE constraint failed/i.test(String(err))) {
        return conflict(
          req,
          reply,
          "collection_identity_conflict",
          "Another live item in that collection already uses this CalDAV identity.",
        );
      }
      throw err;
    }
    const after = db
      .prepare(`SELECT * FROM "${table}" WHERE id = ?`)
      .get(id) as Record<string, unknown>;
    m3audit({
      batchId: newId(),
      opId: null,
      actor: "user",
      actorId: auth.user.id,
      action: table === "tasks" ? "task.restore" : "list.restore",
      entityType: table === "tasks" ? "task" : "list",
      entityId: id,
      before,
      after,
      summary: `Restored ${table === "tasks" ? "task" : "list"} from trash`,
    });
    return reply.send({ ok: true, [table === "tasks" ? "task" : "list"]: after });
  }

  function m3purgeFromTrash(
    req: FastifyRequest,
    reply: FastifyReply,
    table: "tasks" | "lists",
  ) {
    const auth = authenticateRequest(req, reply);
    if (!auth) return unauthorized(req, reply);
    if (!isStepUpFresh(auth.session)) {
      return forbidden(
        req,
        reply,
        "step_up_required",
        "Confirm your password first.",
      );
    }
    const id = (req.params as { id?: string })?.id ?? "";
    if (!id || id.length > 64) return notFound(req, reply);
    const db = getDb();
    const before =
      table === "tasks"
        ? (db
            .prepare("SELECT * FROM tasks WHERE id = ?")
            .get(id) as Record<string, unknown> | undefined)
        : (db
            .prepare("SELECT * FROM lists WHERE id = ? AND user_id = ?")
            .get(id, auth.user.id) as Record<string, unknown> | undefined);
    if (!before) return notFound(req, reply);
    if (
      table === "tasks" &&
      !canAccessTask(auth.user.id, id, { includeDeleted: true })
    ) {
      return notFound(req, reply);
    }
    if (before["deleted_at"] == null) {
      return conflict(
        req,
        reply,
        "not_deleted",
        "Only trashed items can be purged. Delete it first.",
      );
    }
    // Attachment rows cascade with the task, but the bytes on disk do not.
    // Read the paths first, then unlink after the commit: a failed delete must
    // not lose the file while the row survives.
    const attachmentPaths =
      table === "tasks"
        ? (db
            .prepare("SELECT storage_path FROM attachments WHERE task_id = ?")
            .all(id) as Array<{ storage_path: string }>).map(
            (row) => row.storage_path,
          )
        : [];
    // List purge nulls out member tasks via FK `ON DELETE SET NULL`.
    // The audit row is written in the same transaction: undo relies on it to
    // prove the item was permanently deleted and must never be resurrected.
    const tx = db.transaction(() => {
      if (table === "tasks") {
        purgeTaskRow(db, id);
      } else {
        db.prepare(`DELETE FROM "lists" WHERE id = ?`).run(id);
      }
      recordActivity(db as unknown as ActivityDb, {
        actor: "user",
        actorId: auth.user.id,
        userId: auth.user.id,
        action: table === "tasks" ? "task.purge" : "list.purge",
        entityType: table === "tasks" ? "task" : "list",
        entityId: id,
        before,
        after: null,
        summary: `Permanently deleted ${table === "tasks" ? "task" : "list"} from trash`,
      });
    });
    tx();
    // Attachment rows cascade with the task; the bytes do not. Unlink only
    // after the commit so a failed delete never loses a file whose row
    // survived.
    for (const storagePath of attachmentPaths) {
      const file = safeAttachmentPath(storagePath);
      if (!file) continue;
      try {
        fs.unlinkSync(file);
      } catch {
        // Already gone or unreadable; the row is deleted either way.
      }
    }
    return reply.send({ ok: true });
  }

  // ---- Trash restore (auth) / purge (auth + step-up) -------------------------------------
  // Restore stays auth-only BY DECISION (not by omission): it is fully
  // reversible (re-delete or purge), writes an audited activity row with
  // before/after snapshots, moves no bulk data off the server, and touches
  // only rows the caller already owns. Destructive purge keeps step-up.
  app.post("/api/trash/tasks/:id/restore", async (req, reply) =>
    m3restoreFromTrash(req, reply, "tasks"),
  );
  app.post("/api/trash/lists/:id/restore", async (req, reply) =>
    m3restoreFromTrash(req, reply, "lists"),
  );
  app.delete("/api/trash/tasks/:id", async (req, reply) =>
    m3purgeFromTrash(req, reply, "tasks"),
  );
  app.delete("/api/trash/lists/:id", async (req, reply) =>
    m3purgeFromTrash(req, reply, "lists"),
  );
  // M3-BACKUP-END

  // ---- 404 → problem+json (with SPA fallback for client routes) -----------
  app.setNotFoundHandler((req, reply) => {
    // Missing static assets must never fall through to the SPA document:
    // after a deploy churns hashed filenames, an HTML response for a
    // stale `/assets/*.js` masks the real miss as a blank page. Genuine
    // client routes and `/sw.js` (served by the static plugin when it
    // exists) are unaffected; `/api/*` 404s keep their problem+json.
    // Classification uses the canonical decoded segments, so `/api`,
    // `/%61pi/nope`, and `/%61ssets/nope.js` cannot slip through as SPA HTML.
    if (isAssetsPath(req.url)) {
      return reply.code(404).send();
    }
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      !isApiPath(req.url) &&
      !isCalDavPath(req.url) &&
      !isHealthPath(req.url)
    ) {
      const accept = String(req.headers["accept"] ?? "");
      if (accept.includes("text/html") || !accept.includes("application/")) {
        // First-run routing happens before the SPA boots: a fresh instance
        // must never show a sign-in or "session expired" screen. These are
        // document requests only, so asset/API traffic is untouched.
        const pathname = decodedPathname(req.url);
        let users = 0;
        try {
          users = countUsers();
        } catch {
          // DB not ready: fall through to the SPA and let it report.
        }
        if (accept.includes("text/html")) {
          if (users === 0 && pathname !== "/setup") {
            return reply.code(302).header("location", "/setup").send();
          }
          if (users > 0 && pathname === "/setup") {
            return reply.code(302).header("location", "/login").send();
          }
        }
        // Serve the boot-cached PWA index.html for client routes (/today,
        // /login, ...). The buffer is immutable, so a concurrent deploy cannot
        // produce a mixed or partial document.
        if (spaIndexHtml) {
          return reply
            .type("text/html")
            .header("cache-control", "no-cache")
            .send(spaIndexHtml);
        }
      }
    }
    return sendProblem(req, reply, 404, "Not Found", {
      detail: `No route for ${req.method} ${req.url}.`,
      code: "not_found",
    });
  });

  // M1-TASKS-BEGIN — lists/tasks/search/capture (M1). M0/M2/M3 routes above untouched.
  // Dynamic imports keep this block purely additive: no new top-level imports,
  // no changes to setup/auth/bootstrap/SSE wiring.
  {
    const { registerListRoutes } = await import("./lists.js");
    const { registerTaskRoutes } = await import("./tasks.js");
    const { registerSearchRoutes } = await import("./search.js");
    const { registerCaptureRoutes } = await import("./captureParse.js");
    const { registerDailyNoteRoutes } = await import("./dailyNotes.js");
    await registerListRoutes(app);
    await registerTaskRoutes(app);
    await registerSearchRoutes(app);
    await registerCaptureRoutes(app);
    await registerDailyNoteRoutes(app);
  }
  // M1-TASKS-END

}

// M2-PUSH-BEGIN
// Push routes are implemented in routesPush.ts and registered by index.ts.
// This marker keeps the M1/M3 route blocks above untouched.
export { registerPushRoutes } from "./routesPush.js";
// M2-PUSH-END
