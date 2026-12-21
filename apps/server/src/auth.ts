/**
 * Auth: setup token, Argon2id, sessions, CSRF, step-up (§8).
 *
 * - Setup token: SECRETS_DIR/setup_token (0600) or SETUP_TOKEN env; atomic
 *   first-user insert; 409 after; token file deleted on success.
 * - Argon2id: 64 MiB / t=3 / p=1 (exceeds the ≥19 MiB, t≥2, p=1 floor).
 *   Unique salt per hash (argon2 default); rehash on login when params stale.
 * - Session cookie: `__Host-reminders_session; Secure; HttpOnly;
 *   SameSite=Strict; Path=/` on secure requests (HTTPS, or `COOKIE_SECURE=always`),
 *   and plain `reminders_session` without `Secure` on plain-HTTP requests
 *   (including a LAN/Tailscale IP while `APP_URL` is an HTTPS origin), so
 *   plain-HTTP LAN / subnet deployments work; selection is per request and
 *   decoupled from NODE_ENV. 256-bit token, SHA-256 hex at rest, rotated on
 *   login/reset. 7-day idle + 30-day absolute expiry.
 * - CSRF: unsafe /api* methods require Origin match or Sec-Fetch-Site
 *   same-origin when those headers are present (browsers always send one);
 *   bare non-browser clients (curl) with neither header are allowed through.
 * - Uniform login errors + dummy Argon2 verify to avoid user enumeration.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { hash, verify } from "@node-rs/argon2";
import type { FastifyReply, FastifyRequest } from "fastify";
import { getDb } from "@morrow/db";
import { newId, nowIso } from "@morrow/shared";
import { loadConfig } from "./config.js";

export const SESSION_COOKIE = "__Host-reminders_session";

// Argon2id parameters: 64 MiB / t=3 / p=1 (floor: 19 MiB / t=2 / p=1).
const ARGON_MEMORY_KIB = 65536;
const ARGON_TIME = 3;
const ARGON_PARALLELISM = 1;

/** Audit writes for `sessions.last_seen_at` are throttled to one per minute. */
const LAST_SEEN_THROTTLE_MS = 60_000;

// ---------------------------------------------------------------------------
// Argon2 backpressure
// ---------------------------------------------------------------------------

/**
 * A request is retryable, not a credential failure. Routes surface this as
 * 503 + Retry-After instead of a 500 or a misleading 401.
 */
export class ArgonBusyError extends Error {
  readonly code = "auth_busy";
  readonly statusCode = 503;

  constructor() {
    super("Password hashing is busy. Retry shortly.");
    this.name = "ArgonBusyError";
  }
}

const ARGON_MAX_ACTIVE = 4;
const ARGON_MAX_QUEUE = 8;

interface ArgonWaiter {
  resolve: () => void;
}

let argonActive = 0;
let argonPeakActive = 0;
let argonRejected = 0;
const argonWaiters: ArgonWaiter[] = [];

export interface ArgonSemaphoreStats {
  active: number;
  queued: number;
  peakActive: number;
  rejected: number;
  maxActive: number;
  maxQueue: number;
}

export function argonSemaphoreStats(): ArgonSemaphoreStats {
  return {
    active: argonActive,
    queued: argonWaiters.length,
    peakActive: argonPeakActive,
    rejected: argonRejected,
    maxActive: ARGON_MAX_ACTIVE,
    maxQueue: ARGON_MAX_QUEUE,
  };
}

/** Test/diagnostic hook. Only call when the semaphore is idle. */
export function resetArgonSemaphoreStats(): void {
  argonPeakActive = argonActive;
  argonRejected = 0;
}

async function acquireArgonSlot(): Promise<void> {
  if (argonActive < ARGON_MAX_ACTIVE) {
    argonActive += 1;
    if (argonActive > argonPeakActive) argonPeakActive = argonActive;
    return;
  }
  if (argonWaiters.length >= ARGON_MAX_QUEUE) {
    argonRejected += 1;
    throw new ArgonBusyError();
  }
  // The releasing operation transfers its slot directly to this waiter, so
  // `argonActive` intentionally stays unchanged.
  await new Promise<void>((resolve) => {
    argonWaiters.push({ resolve });
  });
}

function releaseArgonSlot(): void {
  const next = argonWaiters.shift();
  if (next) {
    next.resolve();
    return;
  }
  argonActive = Math.max(0, argonActive - 1);
}

async function withArgonSlot<T>(operation: () => Promise<T>): Promise<T> {
  await acquireArgonSlot();
  try {
    return await operation();
  } finally {
    releaseArgonSlot();
  }
}

export type UserRole = "owner" | "member";

export interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  role: UserRole;
  timezone: string;
  created_at: string;
  updated_at: string;
}

/** True only for the workspace owner; legacy rows backfilled at startup. */
export function isOwner(user: { role?: string | null }): boolean {
  return user.role === "owner";
}

export interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  absolute_expires_at: string;
  step_up_at: string | null;
  ip: string | null;
  user_agent: string | null;
}

// ---------------------------------------------------------------------------
// Password hashing
// ---------------------------------------------------------------------------

export async function hashPassword(password: string): Promise<string> {
  return withArgonSlot(() =>
    hash(password, {
      // 2 === Algorithm.Argon2id (numeric literal: @node-rs/argon2 declares
      // Algorithm as an ambient const enum, unusable with isolatedModules).
      algorithm: 2,
      memoryCost: ARGON_MEMORY_KIB,
      timeCost: ARGON_TIME,
      parallelism: ARGON_PARALLELISM,
    }),
  );
}

export async function verifyPassword(
  storedHash: string,
  password: string,
): Promise<boolean> {
  try {
    return await withArgonSlot(() => verify(storedHash, password));
  } catch (error) {
    // Backpressure is not a wrong password; the caller must return 503.
    if (error instanceof ArgonBusyError) throw error;
    return false;
  }
}

/** True when the stored PHC string uses weaker params than current policy. */
export function hashNeedsRehash(storedHash: string): boolean {
  const m = /\$m=(\d+),t=(\d+),p=(\d+)/.exec(storedHash);
  if (!m) return true;
  const mem = Number.parseInt(m[1] ?? "0", 10);
  const t = Number.parseInt(m[2] ?? "0", 10);
  const p = Number.parseInt(m[3] ?? "0", 10);
  return mem < ARGON_MEMORY_KIB || t < ARGON_TIME || p !== ARGON_PARALLELISM;
}

// Dummy hash for uniform-timing login failures (user-not-found path).
let dummyHash: string | null = null;

/** Precompute the dummy hash at boot so login timing stays uniform. */
export async function initAuth(): Promise<void> {
  if (dummyHash) return;
  dummyHash = await hashPassword(
    `dummy:${crypto.randomBytes(16).toString("hex")}`,
  );
}

async function dummyVerify(): Promise<void> {
  try {
    if (!dummyHash) {
      dummyHash = await hashPassword(
        `dummy:${crypto.randomBytes(16).toString("hex")}`,
      );
    }
    await withArgonSlot(() => verify(dummyHash as string, "dummy-wrong-password"));
  } catch (error) {
    if (error instanceof ArgonBusyError) throw error;
    // Timing only; ignore any other verify result.
  }
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * Unprefixed cookie name used when secure cookies are off for a request
 * (plain-HTTP LAN / subnet deployments and http://localhost development; no
 * Secure attribute).
 */
export const DEV_SESSION_COOKIE = "reminders_session";

export interface SessionCookieRequestContext {
  protocol?: string;
  hostname?: string;
  headers?: { host?: string | string[] | undefined };
}

function normalizeHostname(host: unknown): string | null {
  if (typeof host !== "string") return null;
  let candidate = host.trim().toLowerCase();
  if (!candidate) return null;
  // A bare IPv6 literal (e.g. Fastify's hostname "::1") needs brackets to
  // parse as a URL authority.
  if (!candidate.startsWith("[") && (candidate.match(/:/g)?.length ?? 0) > 1) {
    candidate = `[${candidate}]`;
  }
  try {
    return new URL(`http://${candidate}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isCanonicalHttpsHost(
  hostname: string | null,
  appUrl: string,
): boolean {
  if (!hostname) return false;
  try {
    const app = new URL(appUrl);
    return (
      app.protocol === "https:" && app.hostname.toLowerCase() === hostname
    );
  } catch {
    return false;
  }
}

/**
 * Whether the session cookie for *this request* must carry Secure and the
 * `__Host-` prefix. `always`/`never` are explicit overrides. `auto` follows
 * the browser-facing transport so one instance can serve its canonical HTTPS
 * origin (Tailscale Serve / proxy) and a direct plain-HTTP LAN/subnet IP:
 *
 * - HTTPS requests (direct or via a trusted proxy's X-Forwarded-Proto) stay
 *   `__Host-` + Secure.
 * - Plain-HTTP requests to APP_URL's own hostname stay secure too, so the
 *   canonical HTTPS origin cannot silently downgrade if proxy headers are
 *   missing or an alternate port is hit over HTTP.
 * - Other plain-HTTP requests (e.g. http://192.168.x.x:3300 while APP_URL is
 *   the Tailscale HTTPS origin) get the unprefixed non-Secure cookie the
 *   browser will actually store.
 *
 * Unit-test/fake requests with no transport fields fall back to the
 * APP_URL-scheme default (`cfg.isSecureCookies`).
 */
export function sessionCookieSecureForRequest(
  req?: SessionCookieRequestContext,
): boolean {
  const cfg = loadConfig();
  if (cfg.cookieSecureMode === "always") return true;
  if (cfg.cookieSecureMode === "never") return false;
  const rawProtocol = req?.protocol;
  if (typeof rawProtocol !== "string" || rawProtocol === "") {
    return cfg.isSecureCookies;
  }
  const protocol = rawProtocol.toLowerCase();
  if (protocol === "https") return true;
  if (protocol !== "http") return cfg.isSecureCookies;
  const hostname =
    normalizeHostname(req?.hostname) ??
    normalizeHostname(req?.headers?.host);
  if (isCanonicalHttpsHost(hostname, cfg.appUrl)) return true;
  return false;
}

/** Read the session token from either the __Host- or plain cookie. */
export function readSessionToken(req: FastifyRequest): string | null {
  const cookies = (req.cookies as Record<string, string | undefined>) ?? {};
  // `__Host-` is what makes a sibling subdomain unable to plant a Domain-scoped
  // cookie. Honouring the unprefixed fallback in a secure request would give
  // that protection back, so the fallback is used only on non-secure requests
  // (COOKIE_SECURE=auto on plain HTTP, or explicit never).
  if (sessionCookieSecureForRequest(req)) {
    return cookies[SESSION_COOKIE] ?? null;
  }
  return cookies[SESSION_COOKIE] ?? cookies[DEV_SESSION_COOKIE] ?? null;
}

export interface SessionCookieSpec {
  name: string;
  value: string;
  options: {
    path: "/";
    httpOnly: true;
    secure: boolean;
    sameSite: "strict";
    maxAge: number;
  };
}

/**
 * Single builder for the session cookie, shared by login/setup issuance
 * (routes.ts `setSessionCookie`) and the rolling-expiry re-issue in
 * `authenticateRequest`. Callers with a request pass the request-level
 * decision from `sessionCookieSecureForRequest`: `__Host-` + Secure when
 * secure, plain name without Secure when not. Omitted (unit tests / callers
 * with no request) uses the APP_URL-scheme default. Selection does not depend
 * on NODE_ENV.
 */
export function buildSessionCookie(
  token: string,
  maxAgeSeconds: number,
  secureOverride?: boolean,
): SessionCookieSpec {
  const secure = secureOverride ?? loadConfig().isSecureCookies;
  return {
    name: secure ? SESSION_COOKIE : DEV_SESSION_COOKIE,
    value: token,
    options: {
      path: "/",
      httpOnly: true,
      secure,
      sameSite: "strict",
      maxAge: Math.max(0, Math.trunc(maxAgeSeconds)),
    },
  };
}

/** 256-bit session token, base64url. */
export function newSessionToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/** Constant-time setup-token comparison (length-mixed safe). */
export function setupTokensEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) {
    // Still do a compare to keep timing roughly uniform.
    const n = Math.max(ab.length, bb.length);
    const xa = Buffer.alloc(n, 0);
    const xb = Buffer.alloc(n, 1);
    ab.copy(xa);
    bb.copy(xb);
    crypto.timingSafeEqual(xa, xb);
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

export function countUsers(): number {
  const db = getDb();
  const row = db.prepare("SELECT COUNT(*) AS n FROM users").get() as {
    n: number;
  };
  return row.n;
}

/**
 * Return the user's active Inbox id, creating it if absent. The partial unique
 * index `lists_user_inbox_unique` makes concurrent bootstrap calls converge on
 * one row: the loser catches SQLITE_CONSTRAINT and re-reads the winner.
 */
export function ensureInboxList(userId: string): string {
  const db = getDb();
  const read = (): string | null => {
    const row = db
      .prepare(
        `SELECT id FROM lists
          WHERE user_id = ? AND is_inbox = 1 AND deleted_at IS NULL
          ORDER BY created_at ASC, id ASC LIMIT 1`,
      )
      .get(userId) as { id: string } | undefined;
    return row?.id ?? null;
  };
  const existing = read();
  if (existing) return existing;
  const id = newId();
  const now = nowIso();
  try {
    db.prepare(
      `INSERT INTO lists
         (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
       VALUES (?, ?, 'Inbox', '', 1, 1, ?, ?)`,
    ).run(id, userId, now, now);
    return id;
  } catch (error) {
    const raced = read();
    if (raced) return raced;
    throw error;
  }
}

/**
 * Backfill/repair the workspace owner after migrations and restores.
 * The migration promotes the earliest legacy user; this also covers databases
 * created before roles existed whose migration ran while the users table was
 * empty, and a restore that recreated users without a role.
 */
export function ensureOwnerRole(): void {
  const db = getDb();
  const hasOwner = db
    .prepare(
      "SELECT 1 AS found FROM users WHERE role = 'owner' AND deleted_at IS NULL LIMIT 1",
    )
    .get() as { found: number } | undefined;
  if (hasOwner) return;
  db.prepare(
    `UPDATE users
        SET role = 'owner'
      WHERE deleted_at IS NULL
        AND id = (
          SELECT id FROM users
           WHERE deleted_at IS NULL
           ORDER BY created_at ASC, id ASC LIMIT 1
        )`,
  ).run();
}

export function getUserById(id: string): UserRow | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM users WHERE id = ? AND deleted_at IS NULL")
    .get(id) as UserRow | undefined;
  return row ?? null;
}

/** Single-user lookup: the earliest-created live user (legacy setup path). */
export function getSingleUser(): UserRow | null {
  const db = getDb();
  const row = db
    .prepare(
      "SELECT * FROM users WHERE deleted_at IS NULL ORDER BY created_at ASC, id ASC LIMIT 1",
    )
    .get() as UserRow | undefined;
  return row ?? null;
}

export function getUserByUsername(username: string): UserRow | null {
  const db = getDb();
  const row = db
    .prepare(
      "SELECT * FROM users WHERE lower(username) = lower(?) AND deleted_at IS NULL",
    )
    .get(username) as UserRow | undefined;
  return row ?? null;
}

export function listUsers(): Array<
  Pick<
    UserRow,
    "id" | "username" | "role" | "timezone" | "created_at" | "updated_at"
  >
> {
  return getDb()
    .prepare(
      `SELECT id, username, role, timezone, created_at, updated_at
         FROM users WHERE deleted_at IS NULL ORDER BY created_at ASC`,
    )
    .all() as Array<
    Pick<
      UserRow,
      "id" | "username" | "role" | "timezone" | "created_at" | "updated_at"
    >
  >;
}

/** Create an additional independent account (no shared lists yet). */
export async function createUser(opts: {
  username: string;
  password: string;
  timezone?: string;
}): Promise<UserRow> {
  const passwordHash = await hashPassword(opts.password);
  const now = nowIso();
  const id = newId();
  const db = getDb();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, timezone, created_at, updated_at)
       VALUES (?, ?, ?, 'member', ?, ?, ?)`,
    ).run(
      id,
      opts.username,
      passwordHash,
      opts.timezone ?? "UTC",
      now,
      now,
    );
    ensureInboxList(id);
  })();
  const user = getUserById(id);
  if (!user) throw new Error("user insert failed");
  return user;
}

/**
 * Atomic first-user insert (§8: 409 after). Creates user + initial session
 * inside one IMMEDIATE transaction; returns the new user + raw session token.
 * Throws { code: 'SETUP_DONE' } when a user already exists.
 */
export async function createFirstUserAtomic(opts: {
  password: string;
  timezone?: string;
  ip?: string;
  userAgent?: string;
}): Promise<{ user: UserRow; token: string; sessionId: string }> {
  const cfg = loadConfig();
  const passwordHash = await hashPassword(opts.password);
  const now = nowIso();
  const userId = newId();
  const token = newSessionToken();
  const tokenHash = sha256Hex(token);
  const sessionId = newId();
  const idleMs = cfg.sessionIdleSeconds * 1000;
  const absMs = cfg.sessionAbsoluteSeconds * 1000;

  const db = getDb();
  const tx = db.transaction(() => {
    const n = (
      db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }
    ).n;
    if (n > 0) {
      const err = new Error("setup already complete") as Error & {
        code: string;
      };
      err.code = "SETUP_DONE";
      throw err;
    }
    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, timezone, created_at, updated_at)
       VALUES (?, 'owner', ?, 'owner', ?, ?, ?)`,
    ).run(userId, passwordHash, opts.timezone ?? "UTC", now, now);
    ensureInboxList(userId);
    db.prepare(
      `INSERT INTO sessions
        (id, user_id, token_hash, created_at, last_seen_at, expires_at, absolute_expires_at, ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      sessionId,
      userId,
      tokenHash,
      now,
      now,
      new Date(Date.now() + idleMs).toISOString(),
      new Date(Date.now() + absMs).toISOString(),
      opts.ip ?? null,
      opts.userAgent ?? null,
    );
  });
  tx();

  const user = getUserById(userId);
  if (!user) throw new Error("first-user insert failed");
  deleteSetupTokenFile();
  return { user, token, sessionId };
}

/** Best-effort setup-token file deletion after first user (ignore ENOENT). */
export function deleteSetupTokenFile(): void {
  try {
    const cfg = loadConfig();
    fs.unlinkSync(cfg.setupTokenFile);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export function createSession(
  userId: string,
  opts: { ip?: string; userAgent?: string } = {},
): { token: string; session: SessionRow } {
  const cfg = loadConfig();
  const db = getDb();
  const now = nowIso();
  const token = newSessionToken();
  const session: SessionRow = {
    id: newId(),
    user_id: userId,
    token_hash: sha256Hex(token),
    created_at: now,
    last_seen_at: now,
    expires_at: new Date(Date.now() + cfg.sessionIdleSeconds * 1000).toISOString(),
    absolute_expires_at: new Date(
      Date.now() + cfg.sessionAbsoluteSeconds * 1000,
    ).toISOString(),
    step_up_at: null,
    ip: opts.ip ?? null,
    user_agent: opts.userAgent ?? null,
  };
  db.prepare(
    `INSERT INTO sessions
      (id, user_id, token_hash, created_at, last_seen_at, expires_at, absolute_expires_at, step_up_at, ip, user_agent)
     VALUES (@id, @user_id, @token_hash, @created_at, @last_seen_at, @expires_at, @absolute_expires_at, @step_up_at, @ip, @user_agent)`,
  ).run(session);
  return { token, session };
}

export function getSessionByToken(rawToken: string): SessionRow | null {
  const db = getDb();
  const row = db
    // Revocation currently deletes rows, but the schema also carries
    // soft-revocation columns; filtering them here keeps the lookup fail-closed
    // if a future writer starts using them.
    .prepare(
      `SELECT * FROM sessions
        WHERE token_hash = ? AND revoked_at IS NULL AND deleted_at IS NULL`,
    )
    .get(sha256Hex(rawToken)) as SessionRow | undefined;
  return row ?? null;
}

function isExpired(s: SessionRow, nowMs = Date.now()): boolean {
  return (
    Date.parse(s.expires_at) <= nowMs ||
    Date.parse(s.absolute_expires_at) <= nowMs
  );
}

/**
 * Request-scoped stash for the rolling-expiry cookie. Set by
 * `authenticateRequest` whenever a slide extends `expires_at`; consumed by
 * the `onSend` hook in index.ts, which applies the cookie when the handler
 * (or the explicit reply path) has not already set one. This is what makes
 * slide re-issue work for the many callers that authenticate without a
 * reply (authz.requireAuth, Hermes/proposals/push/MCP/search/capture
 * routes): they extend the DB row and stash, the hook emits Set-Cookie.
 */
export interface RequestWithSessionCookieStash {
  sessionCookieToSet?: SessionCookieSpec;
}

export interface AuthenticatedRequest {
  user: UserRow;
  session: SessionRow;
  /**
   * Present only when this call actually extended the idle expiry (a slide).
   * Callers that hold a reply get the cookie re-issued for them (see below);
   * non-reply callers can use this to expose/test the roll. `maxAgeSeconds`
   * is the remaining idle window, already capped by absolute expiry.
   */
  cookieMaxAgeSeconds?: number;
}

/**
 * Validate the request's session cookie. Returns { user, session } or null.
 * Refreshes idle expiry (rolling 7d) when more than half the idle window
 * has elapsed; absolute expiry never extends.
 *
 * Rolling-expiry cookie re-issue: when (and only when) the slide actually
 * extends `expires_at`, the browser cookie must be re-issued or its
 * login-time Max-Age will still kill the session at the old idle deadline.
 * Pass `reply` to have the refreshed cookie set on the response immediately,
 * with the same name/attributes as the login cookie and Max-Age = remaining
 * idle window (capped by absolute expiry via `expires_at`). Regardless of
 * `reply`, a slide also stashes the cookie on the request
 * (`sessionCookieToSet`); the app-level `onSend` hook applies it when no
 * Set-Cookie header was set by other means. So every authenticated route —
 * reply-threading or not — re-issues the cookie on slide, and non-HTTP
 * callers (CLI, internal services, tests) are unaffected.
 */
export function authenticateRequest(
  req: FastifyRequest,
  reply?: FastifyReply,
): AuthenticatedRequest | null {
  const raw = readSessionToken(req);
  if (!raw) return null;
  const session = getSessionByToken(raw);
  if (!session) return null;
  if (isExpired(session)) {
    try {
      getDb().prepare("DELETE FROM sessions WHERE id = ?").run(session.id);
    } catch {
      // ignore cleanup errors
    }
    return null;
  }
  const user = getUserById(session.user_id);
  if (!user) return null;
  // Two independent concerns:
  //  - the idle licence slides when more than half the window has elapsed;
  //  - last_seen_at is an audit timestamp, written at most once per minute.
  // Mixing them made every authenticated GET a write, which is unnecessary
  // write amplification on a polling PWA.
  let cookieMaxAgeSeconds: number | undefined;
  try {
    const cfg = loadConfig();
    const now = Date.now();
    const nowStamp = new Date(now).toISOString();
    const priorLastSeen = Date.parse(session.last_seen_at);
    const lastSeenStale =
      !Number.isFinite(priorLastSeen) ||
      now - priorLastSeen >= LAST_SEEN_THROTTLE_MS;
    const remaining = Date.parse(session.expires_at) - now;
    let nextLastSeen = session.last_seen_at;
    let nextExpires = session.expires_at;
    if (lastSeenStale) nextLastSeen = nowStamp;
    if (remaining < (cfg.sessionIdleSeconds * 1000) / 2) {
      const extended = new Date(
        now + cfg.sessionIdleSeconds * 1000,
      ).toISOString();
      nextExpires =
        extended > session.absolute_expires_at
          ? session.absolute_expires_at
          : extended;
    }
    const slid =
      Date.parse(nextExpires) !== Date.parse(session.expires_at) &&
      Date.parse(nextExpires) > Date.parse(session.expires_at);
    if (nextLastSeen !== session.last_seen_at && nextExpires !== session.expires_at) {
      getDb()
        .prepare(
          "UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?",
        )
        .run(nextLastSeen, nextExpires, session.id);
    } else if (nextExpires !== session.expires_at) {
      getDb()
        .prepare("UPDATE sessions SET expires_at = ? WHERE id = ?")
        .run(nextExpires, session.id);
    } else if (nextLastSeen !== session.last_seen_at) {
      getDb()
        .prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?")
        .run(nextLastSeen, session.id);
    }
    session.last_seen_at = nextLastSeen;
    session.expires_at = nextExpires;
    if (slid) {
      // Re-issue the cookie with the remaining idle window as Max-Age.
      // `expires_at` is already capped at absolute expiry, so the absolute
      // cap is respected here too. No slide → no Set-Cookie (avoid churn).
      cookieMaxAgeSeconds = Math.max(
        0,
        Math.round((Date.parse(nextExpires) - now) / 1000),
      );
      if (cookieMaxAgeSeconds > 0) {
        const spec = buildSessionCookie(
          raw,
          cookieMaxAgeSeconds,
          sessionCookieSecureForRequest(req),
        );
        // Stash for the onSend hook (index.ts): covers every caller that
        // authenticates without threading a reply through.
        try {
          (req as unknown as RequestWithSessionCookieStash).sessionCookieToSet =
            spec;
        } catch {
          // Frozen/mocked request objects: the explicit reply path below
          // (when present) still applies the cookie.
        }
        if (reply) {
          try {
            reply.setCookie(spec.name, spec.value, spec.options);
          } catch {
            // Reply already sent/hijacked (e.g. SSE): the DB slide stands,
            // the stash remains for any later onSend, and the next
            // authenticated request re-issues the cookie.
          }
        }
      }
    }
  } catch {
    // Non-fatal; session remains valid.
  }
  const result: AuthenticatedRequest = { user, session };
  if (cookieMaxAgeSeconds !== undefined) {
    result.cookieMaxAgeSeconds = cookieMaxAgeSeconds;
  }
  return result;
}

/** Rotate: delete current token row, issue a fresh token (login/reset). */
export function rotateSession(
  oldSessionId: string,
  userId: string,
  opts: { ip?: string; userAgent?: string } = {},
): { token: string; session: SessionRow } {
  const db = getDb();
  db.prepare("DELETE FROM sessions WHERE id = ?").run(oldSessionId);
  return createSession(userId, opts);
}

export function revokeSession(sessionId: string): boolean {
  const info = getDb()
    .prepare("DELETE FROM sessions WHERE id = ?")
    .run(sessionId);
  return info.changes > 0;
}

export function revokeAllSessions(userId: string): number {
  const info = getDb()
    .prepare("DELETE FROM sessions WHERE user_id = ?")
    .run(userId);
  return Number(info.changes);
}

export function listSessions(userId: string): Array<
  Omit<SessionRow, "token_hash">
> {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, user_id, created_at, last_seen_at, expires_at,
              absolute_expires_at, step_up_at, ip, user_agent
       FROM sessions
       WHERE user_id = ? AND revoked_at IS NULL AND deleted_at IS NULL
       ORDER BY created_at DESC`,
    )
    .all(userId) as Array<Omit<SessionRow, "token_hash">>;
  return rows;
}

// ---------------------------------------------------------------------------
// Step-up (§8: restore, password change, MCP rotation, session revoke)
// ---------------------------------------------------------------------------

export function confirmStepUp(sessionId: string): void {
  getDb()
    .prepare("UPDATE sessions SET step_up_at = ? WHERE id = ?")
    .run(nowIso(), sessionId);
}

export function isStepUpFresh(session: SessionRow): boolean {
  if (!session.step_up_at) return false;
  const cfg = loadConfig();
  const age = Date.now() - Date.parse(session.step_up_at);
  // A future stamp is a clock anomaly, not a fresh proof.
  return Number.isFinite(age) && age >= 0 && age <= cfg.stepUpSeconds * 1000;
}

/** Verify password for step-up; on success stamps step_up_at. Uniform false. */
export async function verifyStepUp(
  user: UserRow,
  sessionId: string,
  password: string,
): Promise<boolean> {
  const ok = await verifyPassword(user.password_hash, password);
  if (!ok) return false;
  confirmStepUp(sessionId);
  return true;
}

// ---------------------------------------------------------------------------
// CSRF (§8)
// ---------------------------------------------------------------------------

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Return true when the request passes CSRF checks.
 *
 * Origin takes precedence: when an Origin header is present it alone
 * decides (Sec-Fetch-Site never rescues a bad Origin, and a valid Origin
 * passes regardless of a contradictory Sec-Fetch-Site). The Origin must
 * be a canonical serialized origin — `origin === new URL(origin).origin`
 * — which rejects encoded, userinfo/suffix, and trailing-slash spoofs.
 * It then passes when either:
 *   1. it exactly equals the canonical APP_URL origin, or
 *   2. its `host` (hostname:port, brackets preserved for IPv6) exactly
 *      equals the request's Host header (lowercased/trimmed).
 * Rule 2 is the intentional LAN/tailscale/alternate-hostname tolerance:
 * a user may open the PWA at e.g. http://192.168.1.10:3300 while APP_URL
 * names https://morrow.example.com. It is safe under the browser trust
 * model — browsers set Origin (initiator) and Host (target authority)
 * consistently and web content can forge neither — so a genuine
 * same-origin fetch always has Origin.host === Host, while a cross-site
 * fetch has Origin.host === the attacker's host ≠ Host. Scheme is not
 * compared in rule 2 (an http LAN front door vs an https APP_URL is the
 * tolerated case; rule 1 covers the scheme-exact canonical origin). A
 * non-browser client could forge both headers, but such clients are
 * already allowed headerless by design, so this loses nothing.
 *
 * Sec-Fetch-Site is consulted only when Origin is absent (preserving the
 * previous Origin-less rules): `same-origin` passes; cross-site, same-site,
 * `none`, or any other non-empty value fails. Non-browser clients (curl)
 * sending neither header are allowed through (documented design; Referer
 * is deliberately not consulted).
 */
export function passesCsrf(req: FastifyRequest, appUrl: string): boolean {
  if (!UNSAFE.has(req.method)) return true;
  const origin = req.headers.origin;
  const sfs = req.headers["sec-fetch-site"];

  if (origin !== undefined) {
    if (typeof origin !== "string" || origin === "") return false;
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    if (origin !== parsed.origin) return false;
    try {
      if (origin === new URL(appUrl).origin) return true;
    } catch {
      // Unparseable APP_URL: the Host-match allowance below still applies.
    }
    const host = req.headers.host;
    if (typeof host === "string") {
      const normalizedHost = host.trim().toLowerCase();
      if (
        normalizedHost !== "" &&
        parsed.host.toLowerCase() === normalizedHost
      ) {
        return true;
      }
    }
    return false;
  }

  if (!sfs) return true; // curl / service client
  const sameOrigin = typeof sfs === "string" && sfs.toLowerCase() === "same-origin";
  if (sameOrigin) return true;

  // An Origin-less request with a non-same-origin Sec-Fetch-Site (cross-site,
  // same-site, none) is not an allowed browser mutation.
  return typeof sfs !== "string" || sfs === "";
}

// ---------------------------------------------------------------------------
// Login (uniform errors + dummy hash + rehash)
// ---------------------------------------------------------------------------

export async function verifyLoginPassword(
  user: UserRow | null,
  password: string,
): Promise<{ ok: boolean; user: UserRow | null }> {
  if (!user) {
    await dummyVerify();
    return { ok: false, user: null };
  }
  const ok = await verifyPassword(user.password_hash, password);
  if (!ok) return { ok: false, user: null };
  if (hashNeedsRehash(user.password_hash)) {
    try {
      const fresh = await hashPassword(password);
      getDb()
        .prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?")
        .run(fresh, nowIso(), user.id);
      user.password_hash = fresh;
    } catch {
      // Rehash failure is non-fatal.
    }
  }
  return { ok: true, user };
}

// ---------------------------------------------------------------------------
// CLI password reset (§8)
// ---------------------------------------------------------------------------

