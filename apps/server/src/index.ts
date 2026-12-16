/**
 * App server entrypoint (M0 skeleton).
 *
 * - Fastify 5, ESM, pino with secret redaction.
 * - trustProxy: exact Caddy CIDR(s) from TRUST_PROXY only — never true/*.
 * - helmet (strict CSP per §8), cookie, rate-limit (login per IP+account
 *   bucket lives in routes.ts; a global guard applies here), compress,
 *   swagger (non-production), static PWA serving when ../web/dist exists.
 * - CSRF hook: unsafe /api* methods need Origin/Sec-Fetch-Site (§8).
 * - problem+json error envelope; no secret leakage in logs/errors.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import compress from "@fastify/compress";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import swagger from "@fastify/swagger";
import Fastify, { type FastifyBaseLogger } from "fastify";
import {
  closeDb,
  getDb,
  initSchema,
  migrationStatus,
  resolveDatabasePath,
} from "@morrow/db";
import { setActivityPublisher } from "@morrow/domain";
import { problem } from "@morrow/shared";
import {
  countUsers,
  ensureOwnerRole,
  initAuth,
  passesCsrf,
  type RequestWithSessionCookieStash,
} from "./auth.js";
import {
  deploymentUrlWarnings,
  isPublicOrigin,
  legacyDataPathConflict,
  legacySecretsDirConflict,
  loadConfig,
  sessionCookieWarnings,
} from "./config.js";
import {
  ageRecipientBootWarning,
  backupMemoryWarning,
  resolveBackupMaxBytes,
  resolveHmacKey,
} from "./backup.js";
import { sendProblem } from "./errors.js";
import { buildLoggerOptions } from "./logging.js";
import {
  connectedSseClients,
  publishActivitySeq,
  publishLatestActivity,
} from "./sse.js";
import {
  MAINTENANCE_RETRY_AFTER_SECONDS,
  enterWrite,
  isMaintenanceActive,
  leaveWrite,
} from "./maintenance.js";
import { startMcpServer, stopMcpServer } from "./mcp.js";
import { registerRoutes } from "./routes.js";
import { registerProposalRoutes } from "./routesProposals.js";
import { registerHermesRoutes } from "./routesHermes.js";
import { registerMcpRoutes } from "./routesMcp.js";
import { registerAttachmentRoutes } from "./attachments.js";
import { sweepStaleRestoreTempFiles } from "./restore.js";
import { registerCalendarRoutes } from "./caldav.js";
import { registerCaptureTokenRoutes } from "./captureTokens.js";
import { registerPushRoutes } from "./routesPush.js";
import { registerSubtaskRoutes } from "./subtasks.js";
import { registerTagRoutes } from "./tags.js";
import { startScheduler, stopScheduler } from "./scheduler.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Every method that can mutate state must be quiesced during a live restore.
// MKCALENDAR, PROPPATCH and MOVE are WebDAV writes and must be gated alongside
// the REST verbs.
const UNSAFE_METHODS = new Set([
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "MKCALENDAR",
  "PROPPATCH",
  "MOVE",
]);

// WebDAV reads still hit SQLite, so they must be tracked during the swap just
// like GET/HEAD. OPTIONS is excluded: it does not touch the database.
const TRACKED_READ_METHODS = new Set(["GET", "HEAD", "PROPFIND", "REPORT"]);

/**
 * Strip the query/fragment before any decoding, so an encoded `?`/`#`
 * (%3F/%23) stays inside its path segment and a malformed "%zz" in the query
 * can never reach decodeURIComponent.
 */
function stripQueryAndFragment(rawUrl: string): string {
  let end = rawUrl.length;
  const queryIndex = rawUrl.indexOf("?");
  if (queryIndex !== -1 && queryIndex < end) end = queryIndex;
  const fragmentIndex = rawUrl.indexOf("#");
  if (fragmentIndex !== -1 && fragmentIndex < end) end = fragmentIndex;
  return rawUrl.slice(0, end);
}

/** Decode one path segment exactly once; malformed escapes fall back raw. */
function decodePathSegmentOnce(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Canonical decoded segments for /api detection only.
 *
 * Decoding is scoped per segment (single decodeURIComponent per segment), NOT
 * on the whole path: the router matches segment-by-segment after decoding, so
 * `/%61pi/tasks` reaches the /api/tasks handler while `/api%2ftasks` is one
 * segment ("api/tasks") that matches nothing and stays 404. Decoding the
 * whole path would wrongly promote `%2f` to a separator. CalDAV hrefs and
 * every non-/api route are never decoded or normalised by this helper.
 */
function decodedPathSegments(rawUrl: string): string[] {
  return stripQueryAndFragment(rawUrl)
    .split("/")
    .map(decodePathSegmentOnce);
}

function hasDecodedSegments(rawUrl: string, expected: string[]): boolean {
  const segments = decodedPathSegments(rawUrl);
  return (
    segments.length === expected.length &&
    expected.every((segment, index) => segments[index] === segment)
  );
}

/** True for `/api`, `/api/...`, and encoded equivalents such as `/%61pi/...`. */
function isApiPath(rawUrl: string): boolean {
  const segments = decodedPathSegments(rawUrl);
  return segments[0] === "" && segments[1] === "api";
}

function isRestoreRoute(req: { method: string; url: string }): boolean {
  if (req.method !== "POST") return false;
  if (!hasDecodedSegments(req.url, ["", "api", "backup", "import"])) return false;
  const queryIndex = req.url.indexOf("?");
  const query =
    queryIndex === -1
      ? ""
      : (req.url.slice(queryIndex + 1).split("#")[0] ?? "");
  // A dry run only reads, so it must go through the maintenance gate like any
  // other read: the live DB is closed while a restore is in flight.
  const dryRun = new URLSearchParams(query).get("dryRun");
  return !(dryRun === "1" || dryRun === "true");
}

/**
 * Boot warning text when no backup HMAC key is configured. Returns null when
 * a key resolves from env or SECRETS_DIR. A misconfigured key location
 * (refused by readSecret) also yields the warning so boot never fails on it.
 */
export function backupHmacBootWarning(): string | null {
  try {
    return resolveHmacKey()
      ? null
      : "backup HMAC key not configured; backups integrity-checked by SHA-256 only";
  } catch {
    return "backup HMAC key not configured; backups integrity-checked by SHA-256 only";
  }
}

/**
 * Boot warning when `BACKUP_AGE_RECIPIENT` is set but does not parse.
 * Warn-only by design: boot never fails fast on a bad recipient; backup
 * export/run return a typed 503 instead (see `ageRecipientBootWarning`).
 */
export function backupAgeRecipientBootWarning(): string | null {
  try {
    return ageRecipientBootWarning();
  } catch {
    return "BACKUP_AGE_RECIPIENT is invalid; age-encrypted backups are unavailable until it is fixed";
  }
}

/**
 * Boot sweep for `.restore-*.db` temp copies stranded when a live restore
 * was killed/crashed (or power was lost) between copying its temp DB and
 * the atomic rename over the live file. Delegates to
 * `sweepStaleRestoreTempFiles` (default 1h age guard, live DB path never
 * touched, `-wal`/`-shm`/`-journal` sidecars removed with the copy).
 *
 * Best-effort by contract: any failure is logged and swallowed so the
 * sweep can never block boot. Returns the removed paths (possibly []).
 * An explicitly passed `liveDbPath`/`dir`/`nowMs` skips opening the DB
 * singleton, which keeps the helper unit-testable in isolation.
 */
export function sweepRestoreTempsAtBoot(
  options: {
    dir?: string;
    liveDbPath?: string;
    nowMs?: number;
    log?: Pick<FastifyBaseLogger, "info" | "warn">;
  } = {},
): string[] {
  try {
    let liveDbPath = options.liveDbPath;
    if (liveDbPath === undefined) {
      try {
        const openName = getDb().name;
        liveDbPath =
          openName && openName !== ":memory:"
            ? openName
            : resolveDatabasePath();
      } catch {
        liveDbPath = resolveDatabasePath();
      }
    }
    const isMemoryDb = !liveDbPath || liveDbPath === ":memory:";
    const removed = sweepStaleRestoreTempFiles({
      dir:
        options.dir ??
        (isMemoryDb ? undefined : path.dirname(path.resolve(liveDbPath))),
      liveDbPath: isMemoryDb ? undefined : liveDbPath,
      nowMs: options.nowMs,
    });
    if (removed.length > 0) {
      options.log?.info(
        { removed },
        "removed stale restore temp databases at boot",
      );
    }
    return removed;
  } catch (err) {
    try {
      options.log?.warn(
        { err },
        "stale restore temp sweep at boot failed; continuing boot",
      );
    } catch {
      // Logging must never turn a swallowed sweep failure into a boot failure.
    }
    return [];
  }
}

export async function buildApp() {
  const cfg = loadConfig();
  const app = Fastify({
    logger: buildLoggerOptions({
      level: process.env["LOG_LEVEL"] ?? "info",
    }),
    // Exact CIDR(s) only; undefined = trust no proxy.
    trustProxy: cfg.trustProxy as string | string[] | undefined,
    genReqId: () =>
      `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
    // find-my-way router errors (414 FST_ERR_MAX_PARAM_LENGTH for an
    // over-long route param, 400 FST_ERR_BAD_URL) are answered by Fastify
    // itself — they never reach hooks, setErrorHandler, or onSend. Route
    // them through problem+json here instead of Fastify's plain-JSON body:
    // 414 gets the stable `uri_too_long` code; other framework codes are
    // preserved unchanged.
    frameworkErrors: (err, req, reply) => {
      const rawCode = (err as { code?: unknown }).code;
      const rawStatus = (err as { statusCode?: unknown }).statusCode;
      if (rawCode === "FST_ERR_MAX_PARAM_LENGTH" || rawStatus === 414) {
        return sendProblem(req, reply, 414, "URI Too Long", {
          detail: "The request URI or a path parameter is too long.",
          code: "uri_too_long",
        });
      }
      const status =
        typeof rawStatus === "number" && rawStatus >= 400 && rawStatus < 600
          ? rawStatus
          : 400;
      const title =
        status === 400
          ? "Bad Request"
          : status === 404
            ? "Not Found"
            : status === 413
              ? "Payload Too Large"
              : "Request Failed";
      return sendProblem(req, reply, status, title, {
        // >=500 details are genericized (status/code preserved); <500
        // echoes are capped so a framework message cannot flood the client.
        detail:
          rawCode === "FST_ERR_BAD_URL"
            ? "Invalid URL."
            : status >= 500
              ? "Unexpected error."
              : err instanceof Error && err.message
                ? err.message.slice(0, 200)
                : "Request failed.",
        code:
          typeof rawCode === "string" && rawCode
            ? rawCode
            : status === 400
              ? "bad_request"
              : "request_failed",
      });
    },
    // llhttp parse failures never reach Fastify's request lifecycle (no
    // req/reply exists yet), so Fastify's clientErrorHandler option is the
    // interception point — a later app.server.on("clientError") listener
    // would only run after Fastify's default handler already answered.
    // Answer with the same problem+json shape, without echoing raw bytes.
    clientErrorHandler: (err, socket) => {
      if (err.code === "ECONNRESET" || socket.destroyed) return;
      const body = JSON.stringify(
        problem(400, "Bad Request", {
          detail: "Malformed HTTP request.",
          code: "bad_request",
        }),
      );
      try {
        if (socket.writable) {
          socket.end(
            "HTTP/1.1 400 Bad Request\r\n" +
              "content-type: application/problem+json\r\n" +
              `content-length: ${Buffer.byteLength(body)}\r\n` +
              "cache-control: no-store\r\n" +
              "connection: close\r\n\r\n" +
              body,
          );
        } else {
          socket.destroy();
        }
      } catch {
        socket.destroy();
      }
    },
  });

  // Surface deployment mismatches at boot instead of letting them look like
  // bad credentials or bad setup tokens later.
  for (const warning of deploymentUrlWarnings(
    process.env["SITE_ADDRESS"],
    cfg.appUrl,
  )) {
    app.log.warn(warning);
  }
  for (const warning of sessionCookieWarnings(cfg.appUrl, cfg.isSecureCookies)) {
    app.log.warn(warning);
  }
  app.log.info({ appUrl: cfg.appUrl }, "configured public origin");
  const hmacWarning = backupHmacBootWarning();
  if (hmacWarning) {
    app.log.warn(hmacWarning);
  }
  const ageWarning = backupAgeRecipientBootWarning();
  if (ageWarning) {
    app.log.warn(ageWarning);
  }

  // CalDAV uses WebDAV methods Fastify does not know by default.
  // PROPPATCH is registered again in caldav.ts; overrideExisting keeps that
  // second registration explicit (Fastify v5 FSTDEP025) with identical options.
  app.addHttpMethod("PROPFIND", { hasBody: true });
  app.addHttpMethod("REPORT", { hasBody: true });
  app.addHttpMethod("PROPPATCH", { hasBody: true, overrideExisting: true });

  // DB ready before routes (skeleton schema; Drizzle migrations authoritative).
  initSchema(getDb());
  const dbSchema = migrationStatus(getDb());
  app.log.info(
    {
      applied: dbSchema.applied,
      bundled: dbSchema.bundled,
      pending: dbSchema.pending,
      newer: dbSchema.newer,
    },
    "database schema ready",
  );
  // D1: DATABASE_PATH unset but a non-empty legacy ./data/morrow.db exists
  // while the resolved path points elsewhere (the /data default) — the app
  // would silently open a fresh database next to the operator's real one.
  // Loud error, boot continues; see RUNBOOK data-path section.
  {
    const legacyPath = path.resolve(process.cwd(), "data", "morrow.db");
    let legacyExistsNonEmpty = false;
    try {
      const stat = fs.statSync(legacyPath);
      legacyExistsNonEmpty = stat.isFile() && stat.size > 0;
    } catch {
      legacyExistsNonEmpty = false;
    }
    if (
      legacyDataPathConflict(
        process.env,
        cfg.databasePath,
        process.cwd(),
        legacyExistsNonEmpty,
      )
    ) {
      app.log.error(
        { resolvedDatabasePath: cfg.databasePath, legacyPath },
        `DATABASE_PATH is unset and the resolved database path (${cfg.databasePath}) differs from the legacy database (${legacyPath}), which exists and is non-empty; opening the resolved path instead: see RUNBOOK data-path section; pin DATABASE_PATH/SECRETS_DIR to keep using the legacy location`,
      );
    }
  }
  // Secrets twin of the D1 warning above: SECRETS_DIR unset but a non-empty
  // legacy ./data/secrets exists while the resolved directory points
  // elsewhere (the /data/secrets default) - the app would silently read
  // secrets (setup token, VAPID, backup HMAC/age identity) from the wrong
  // place. Loud error, boot continues; see RUNBOOK data-path section.
  {
    const legacySecretsPath = path.resolve(process.cwd(), "data", "secrets");
    let legacyExistsNonEmpty = false;
    try {
      const stat = fs.statSync(legacySecretsPath);
      legacyExistsNonEmpty =
        stat.isDirectory() && fs.readdirSync(legacySecretsPath).length > 0;
    } catch {
      legacyExistsNonEmpty = false;
    }
    if (
      legacySecretsDirConflict(
        process.env,
        cfg.secretsDir,
        process.cwd(),
        legacyExistsNonEmpty,
      )
    ) {
      app.log.error(
        { resolvedSecretsDir: cfg.secretsDir, legacySecretsPath },
        `SECRETS_DIR is unset and the resolved secrets directory (${cfg.secretsDir}) differs from the legacy secrets directory (${legacySecretsPath}), which exists and is non-empty; using the resolved directory instead: pin SECRETS_DIR or move data; see RUNBOOK data-path section`,
      );
    }
  }
  // Best-effort boot sweep: a crash/power loss mid-restore-swap strands a
  // full `.restore-*.db` copy in the data dir. The sweep's 1h age guard
  // keeps any in-flight restore in another process safe, and failures are
  // logged and swallowed inside the helper so boot is never blocked.
  sweepRestoreTempsAtBoot({ log: app.log });
  ensureOwnerRole();
  await initAuth();

  // Post-commit SSE fan-out. The domain write path calls this in a microtask
  // after the SQLite transaction settles; a rolled-back row is skipped because
  // publishActivitySeq re-reads it by seq.
  setActivityPublisher((seq) => {
    if (connectedSseClients() === 0) return;
    publishActivitySeq(seq);
  });

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        "default-src": ["'self'"],
        "script-src": ["'self'"],
        "style-src": ["'self'", "'unsafe-inline'"],
        "font-src": ["'self'", "data:"],
        "object-src": ["'none'"],
        "base-uri": ["'none'"],
        "frame-ancestors": ["'none'"],
        "form-action": ["'self'"],
        "connect-src": ["'self'"],
        "img-src": ["'self'", "data:"],
        "worker-src": ["'self'"],
      },
    },
    hsts: cfg.nodeEnv === "production" ? { maxAge: 31536000 } : false,
    referrerPolicy: { policy: "no-referrer" },
  });
  await app.register(rateLimit, {
    max: cfg.nodeEnv === "production" ? 300 : 2000,
    timeWindow: "1 minute",
  });
  await app.register(compress);
  // One registration for backup import + task attachments. The per-feature
  // limits are enforced again in the handlers (attachments cap at 10 MiB).
  await app.register(multipart, {
    limits: {
      fieldNameSize: 100,
      fieldSize: 1024,
      fields: 10,
      fileSize: resolveBackupMaxBytes(),
      files: 2,
      headerPairs: 20,
    },
  });
  // CalDAV clients send text/calendar and XML bodies. Keep them as strings;
  // the handlers parse only the small subset they need.
  app.addContentTypeParser(
    ["text/calendar", "application/xml", "text/xml"],
    { parseAs: "string", bodyLimit: 1024 * 1024 },
    (_req, body, done) => done(null, body),
  );
  if (cfg.nodeEnv !== "production") {
    await app.register(swagger, {
      openapi: {
        info: { title: "Morrow API", version: "1.1.0" },
      },
    });
  }

  // Static PWA: serve apps/web/dist when the web track has built it.
  const webDist = path.resolve(__dirname, "..", "..", "..", "web", "dist");
  // In dev (src/) vs prod (dist/): also try the source-relative location.
  const candidates = [
    webDist,
    path.resolve(process.cwd(), "apps", "web", "dist"),
  ];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, "index.html"))) {
        // v11 flipped the dotfiles default from "allow" (v8/v10) to
        // "ignore"; pin "allow" to preserve the pre-upgrade serving
        // semantics exactly (the web dist contains no dotfiles today).
        await app.register(fastifyStatic, {
          root: dir,
          prefix: "/",
          dotfiles: "allow",
          // sw.js/manifest must revalidate every load so updates and
          // install prompts never stick to a cached copy. Hash-named
          // assets keep the plugin default (public, max-age=0) unchanged.
          setHeaders: (reply, filePath) => {
            const base = filePath.split(/[\\/]/).pop() ?? filePath;
            if (base === "sw.js" || base === "manifest.webmanifest") {
              reply.header(
                "cache-control",
                "public, max-age=0, must-revalidate",
              );
            }
          },
        });
        app.log.info({ dir }, "serving PWA static assets");
        break;
      }
    } catch {
      // ignore; API-only mode
    }
  }

  // Maintenance gate (Round 3): while a live restore swaps the DB file every
  // API request that can touch the database gets a retryable 503. The restore
  // route itself is exempt so it can complete and clear the gate. In-flight
  // requests are counted so restore.ts can drain them before closing the
  // singleton handle. Long-lived SSE routes are excluded: they never finish on
  // their own and restore closes them explicitly before the swap.
  const trackedWrites = new WeakSet<object>();
  app.addHook("onRequest", async (req, reply) => {
    // Raw path for health probes and CalDAV: neither is ever decoded here.
    // Only the /api checks below use the canonical decoded classifier, so an
    // encoded /%61pi/... request is tracked like the /api route it hits.
    const path = stripQueryAndFragment(req.url);
    const healthProbe = path === "/healthz" || path === "/readyz";
    if (isMaintenanceActive() && !healthProbe) {
      // Reads and a second concurrent restore are gated too: a GET must not
      // reopen the DB singleton between closeDb() and the atomic rename, and
      // a second import must get a clean retryable 503 instead of a 500 from
      // a closed handle. /healthz and /readyz stay live for probes.
      reply.header("retry-after", String(MAINTENANCE_RETRY_AFTER_SECONDS));
      return sendProblem(req, reply, 503, "Service Unavailable", {
        detail:
          "The server is restoring its database. Retry after the maintenance window.",
        code: "maintenance",
      });
    }
    const longLived = hasDecodedSegments(req.url, ["", "api", "events"]);
    const dbBacked =
      isApiPath(req.url) ||
      path.startsWith("/caldav/") ||
      path === "/api/calendar.ics" ||
      path === "/api/tasks.ics";
    // Track short-lived reads as well as writes so the swap cannot close the
    // DB underneath a GET. SSE and health probes are the only exclusions.
    const trackedRead =
      TRACKED_READ_METHODS.has(req.method) &&
      dbBacked &&
      !longLived &&
      !healthProbe;
    // The active restore request itself must not become a tracked write, or it
    // would deadlock waiting for in-flight writes to drain (including itself).
    if (
      isRestoreRoute(req) ||
      (!UNSAFE_METHODS.has(req.method) && !trackedRead)
    ) {
      return;
    }
    if (!enterWrite()) {
      reply.header("retry-after", String(MAINTENANCE_RETRY_AFTER_SECONDS));
      return sendProblem(req, reply, 503, "Service Unavailable", {
        detail:
          "The server is restoring its database. Retry after the maintenance window.",
        code: "maintenance",
      });
    }
    trackedWrites.add(req);
    const release = (): void => {
      if (!trackedWrites.delete(req)) return;
      leaveWrite();
    };
    reply.raw.once("close", release);
    (req as unknown as { __morrowReleaseWrite?: () => void }).__morrowReleaseWrite =
      release;
  });
  app.addHook("onResponse", async (req) => {
    (req as unknown as { __morrowReleaseWrite?: () => void })
      .__morrowReleaseWrite?.();
  });

  // CSRF: Origin + Sec-Fetch-Site on unsafe /api* methods (§8). Detection
  // uses the canonical decoded classifier so /%61pi/... cannot skip the hook
  // while still routing to an /api handler.
  app.addHook("onRequest", async (req, reply) => {
    if (isApiPath(req.url) && !passesCsrf(req, cfg.appUrl)) {
      return sendProblem(req, reply, 403, "Forbidden", {
        detail: `This request did not come from this instance. Open Morrow at ${cfg.appUrl} and try again.`,
        code: "csrf",
      });
    }
  });

  // Never cache API responses (§8 no-store).
  app.addHook("onSend", async (req, reply, payload) => {
    if (
      isApiPath(req.url) ||
      req.url === "/healthz" ||
      req.url === "/readyz"
    ) {
      if (!reply.getHeader("cache-control")) {
        reply.header("cache-control", "no-store");
      }
    }
    // Rolling session cookie: authenticateRequest stashes the refreshed
    // cookie on the request whenever a slide extends expires_at. Apply it
    // here so routes that authenticate without threading the reply
    // (authz.requireAuth, Hermes/proposals/push/MCP/search/capture) still
    // re-issue Set-Cookie — otherwise the browser hard-expires at the old
    // login Max-Age despite the extended DB row. Skipped when a Set-Cookie
    // header already exists (explicit reply path, login/setup rotation) or
    // the reply was hijacked (SSE: onSend does not run for hijacked replies,
    // and the next ordinary request re-issues instead).
    // Fastify v5 types expose `hijack()` but not the runtime `hijacked`
    // boolean; narrow structural read instead of `any`.
    const replyHijacked = (reply as unknown as { hijacked?: boolean }).hijacked;
    if (isApiPath(req.url) && !replyHijacked && !reply.getHeader("set-cookie")) {
      const stash = (req as unknown as RequestWithSessionCookieStash)
        .sessionCookieToSet;
      if (stash) {
        try {
          reply.setCookie(stash.name, stash.value, stash.options);
        } catch {
          // Non-fatal: the DB slide stands on its own.
        }
      }
    }
    // Framework/plugin errors can answer before (or instead of) the unified
    // error handler — @fastify/rate-limit 429s, and find-my-way router
    // errors such as 414 FST_ERR_MAX_PARAM_LENGTH for an over-long route
    // param — with plain application/json {statusCode,error,message,code?}.
    // The §5 contract is problem+json for every API error, so normalise any
    // such >=400 JSON payload here (responses already problem+json, e.g.
    // the in-house login bucket, are left untouched). Existing FST_ERR_*
    // codes are preserved, except the 414 max-param case which gets the
    // stable `uri_too_long` code (mirrored in setErrorHandler below);
    // code-less framework errors get a stable code by status.
    if (
      reply.statusCode >= 400 &&
      isApiPath(req.url) &&
      typeof payload === "string" &&
      String(reply.getHeader("content-type") ?? "").includes("application/json") &&
      !String(reply.getHeader("content-type") ?? "").includes("problem+json")
    ) {
      let parsedMessage: string | undefined;
      let parsedCode: string | undefined;
      try {
        const parsed = JSON.parse(payload) as {
          message?: unknown;
          detail?: unknown;
          code?: unknown;
        };
        if (typeof parsed.message === "string" && parsed.message.trim()) {
          parsedMessage = parsed.message;
        } else if (typeof parsed.detail === "string" && parsed.detail.trim()) {
          parsedMessage = parsed.detail;
        }
        if (typeof parsed.code === "string" && parsed.code.trim()) {
          parsedCode = parsed.code;
        }
      } catch {
        // Non-JSON payload: fall through with the default detail/code.
      }
      reply.header("content-type", "application/problem+json");
      if (reply.statusCode === 429) {
        return JSON.stringify(
          problem(429, "Too Many Requests", {
            detail: parsedMessage ?? "Too many requests. Try again later.",
            code: "rate_limited",
          }),
        );
      }
      if (reply.statusCode === 414 || parsedCode === "FST_ERR_MAX_PARAM_LENGTH") {
        return JSON.stringify(
          problem(414, "URI Too Long", {
            detail: "The request URI or a path parameter is too long.",
            code: "uri_too_long",
          }),
        );
      }
      const title =
        reply.statusCode === 400
          ? "Bad Request"
          : reply.statusCode === 404
            ? "Not Found"
            : reply.statusCode === 413
              ? "Payload Too Large"
              : "Request Failed";
      return JSON.stringify(
        problem(reply.statusCode, title, {
          detail:
            reply.statusCode >= 500
              ? "Unexpected error."
              : (parsedMessage ?? "Request failed."),
          code: parsedCode ?? (reply.statusCode === 400 ? "bad_request" : "request_failed"),
        }),
      );
    }
    return payload;
  });

  // Proposal inbox and MCP admin are independent of any AI runtime.
  await registerProposalRoutes(app);
  await registerHermesRoutes(app);
  await registerMcpRoutes(app);

  // v0.2 product surfaces. These must register before routes.ts installs the
  // SPA catch-all.
  await registerTagRoutes(app);
  await registerSubtaskRoutes(app);
  await registerAttachmentRoutes(app);
  await registerCaptureTokenRoutes(app);
  await registerCalendarRoutes(app);

  await registerRoutes(app);
  // M2-PUSH-BEGIN: push subscription/test routes live in their own module so
  // M1/M3 route work stays untouched.
  await registerPushRoutes(app);
  // M2-PUSH-END

  // Unified error envelope (problem+json). Zod/validation details are
  // summarized without echoing secrets. @fastify/rate-limit 429s thrown from
  // route hooks land here (not in the onSend normaliser below, which only
  // sees plugin-direct responses): map them to the same rate_limited
  // problem shape so every throttled caller sees one contract.
  app.setErrorHandler((err, req, reply) => {
    // Argon2 backpressure is retryable. Keep it distinct from a credential
    // failure and from an internal 500.
    if (
      err instanceof Error &&
      (err as { code?: unknown }).code === "auth_busy"
    ) {
      reply.header("retry-after", "1");
      return sendProblem(req, reply, 503, "Service Unavailable", {
        detail: err.message,
        code: "auth_busy",
      });
    }
    const status =
      typeof (err as { statusCode?: unknown }).statusCode === "number" &&
      (err as { statusCode: number }).statusCode >= 400 &&
      (err as { statusCode: number }).statusCode < 600
        ? (err as { statusCode: number }).statusCode
        : 500;
    const message = err instanceof Error ? err.message : "request failed";
    const rateLimited =
      status === 429 && /rate limit exceeded/i.test(message);
    const rawCode =
      err instanceof Error && "code" in err && typeof err.code === "string"
        ? (err.code as string)
        : undefined;
    // Over-long route params (find-my-way FST_ERR_MAX_PARAM_LENGTH, 414)
    // get the stable uri_too_long code here too; other FST_ERR_* codes are
    // preserved unchanged so pinned framework codes keep working. The
    // onSend normaliser above covers the router errors that never reach
    // this handler at all.
    const uriTooLong = status === 414 || rawCode === "FST_ERR_MAX_PARAM_LENGTH";
    const code = rawCode ?? (rateLimited ? "rate_limited" : "request_failed");
    if (status >= 500) {
      req.log.error({ err, msg: "unhandled error" });
    }
    return sendProblem(
      req,
      reply,
      uriTooLong ? 414 : status,
      uriTooLong
        ? "URI Too Long"
        : status === 500
          ? "Internal Error"
          : rateLimited
            ? "Too Many Requests"
            : "Request Failed",
      {
        detail: uriTooLong
          ? "The request URI or a path parameter is too long."
          : status === 500
            ? "Unexpected error."
            : message,
        code: uriTooLong ? "uri_too_long" : rateLimited ? "rate_limited" : code,
      },
    );
  });


  return app;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const app = await buildApp();
  const memoryWarning = backupMemoryWarning();
  if (memoryWarning) {
    app.log.warn(
      {
        backupMaxBytes: memoryWarning.maxBytes,
        memoryLimitBytes: memoryWarning.memoryLimitBytes,
        ratio: Number(memoryWarning.ratio.toFixed(3)),
        limitSource: memoryWarning.limitSource,
      },
      "BACKUP_MAX_MB is above 10% of available memory; large imports may exhaust the container",
    );
  }
  // M2-SCHEDULER-BEGIN: one loop per process; the scheduler_state lease is
  // the cross-container guard. Sending is awaited inside the tick, but the
  // SQLite transactions themselves never span a network call.
  // Nightly JSON backups run here (supported path §6); the volume-level
  // backup-cron.sh is only a secondary SQLite snapshot (stopgap).
  const activityRetentionDays = Number.parseInt(
    process.env["ACTIVITY_RETENTION_DAYS"] ?? "90",
    10,
  );
  startScheduler(getDb(), {
    owner: `scheduler:${process.pid}`,
    logger: app.log,
    pushOptions: { logger: app.log },
    nightlyBackup: true,
    activityRetentionDays: Number.isFinite(activityRetentionDays)
      ? activityRetentionDays
      : 90,
  });
  app.addHook("onClose", async () => {
    stopScheduler();
  });
  // M2-SCHEDULER-END
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    // A second SIGINT/SIGTERM during teardown must not close the app and the
    // DB twice (better-sqlite3 throws on a closed handle).
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "shutting down");
    try {
      await stopMcpServer();
      await app.close();
    } finally {
      // App.close() stops the scheduler through its onClose hook. Flush the
      // WAL before the final connection close so an abrupt container stop
      // leaves no uncheckpointed frames beside the database.
      try {
        getDb().pragma("wal_checkpoint(TRUNCATE)");
      } catch (error) {
        app.log.warn({ err: error }, "database WAL checkpoint failed");
      }
      closeDb();
    }
    process.exit(0);
  };
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => void shutdown(sig));
  }
  await app.listen({ host: cfg.host, port: cfg.port });
  try {
    if (countUsers() === 0) {
      const setupUrl = `${cfg.appUrl.replace(/\/+$/, "")}/setup`;
      if (cfg.setupMode === "open") {
        if (isPublicOrigin(cfg.appUrl)) {
          app.log.warn(
            "SETUP_MODE=open on a public address: anyone who can reach this instance can claim the owner account until setup completes. Set SETUP_MODE=token before exposing it.",
          );
        }
        app.log.info(
          `First run: open ${setupUrl} and create the owner account.`,
        );
      } else {
        app.log.info(
          `First run: open ${setupUrl} and paste the setup token (SETUP_TOKEN in .env or SECRETS_DIR/setup_token).`,
        );
      }
    }
  } catch {
    // A DB hiccup here must not stop the listener; setup itself will report.
  }
  // MCP is a separate internal listener on the agent network. It is skipped
  // when no token is configured, which keeps AI-off deployments quiet. Its
  // unauthenticated /healthz is only acceptable because startMcpServer binds
  // MCP_HOST (agent interface) or 127.0.0.1, never a wildcard by default.
  try {
    await startMcpServer({
      logger: app.log,
      onWrite: (entityType, entityId) =>
        publishLatestActivity(entityType, entityId),
    });
  } catch (error) {
    // The MCP listener is optional. A bad port or token must never take the
    // reminder core offline.
    app.log.warn({ err: error }, "MCP listener did not start; reminders continue");
  }
}

// Only auto-listen when executed directly (not when imported by tests).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    // Never print secrets; err here is startup failure metadata only.
    process.stderr.write(`fatal: ${(err as Error)?.message ?? err}\n`);
    process.exit(1);
  });
}
