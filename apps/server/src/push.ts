/**
 * Web Push sender (§4 / §7).
 *
 * - `web-push` 3.6.x with VAPID details passed per request.
 * - Payload is plaintext JSON, strictly < 2 KB:
 *     {title, body, url, taskId, deliveryId, tag, badgeCount, kind}
 *   `deliveryId` is deterministic so the service worker can dedupe a
 *   crash-after-accept duplicate. `tag`/`Topic` coalesce bursts; iOS does not
 *   reliably replace by tag, so Topic is the real coalescing mechanism.
 * - TTL: reminders 900s, digests 86400s, tests 0s.
 * - Endpoint validation: HTTPS only, known push-provider allowlist, no
 *   loopback/private/link-local/CGNAT targets, no redirects, 5s timeout.
 *   `PUSH_ALLOW_ANY_PUBLIC_ENDPOINT=1` is an explicit opt-in for a certified
 *   self-hosted relay; the IP/hostname blocks still apply.
 * - Response policy:
 *     404/410       disable subscription, dead-letter the delivery
 *     401/403       disable subscription + alert, dead-letter
 *     400/413       dead-letter
 *     429           honour Retry-After (default 60s), status retry
 *     5xx/network   exponential backoff (30s × 2^(attempts-1), cap 1h)
 *     five tries    dead-letter
 * - Duplicate policy: Web Push has no server idempotency. We provide
 *   at-least-once delivery and a deterministic payload id — never "exactly
 *   once". The DB only moves to `sent` with
 *   `WHERE id=? AND claim_token=? AND status='sending'`.
 */
import crypto from "node:crypto";
import https from "node:https";
import net from "node:net";
import { type BetterDb } from "@morrow/db";
import { recordActivity } from "@morrow/domain";
import {
  endOfWallDateExclusive,
  isValidTimeZone,
  newId,
  toUtcIso,
  wallDateInZone,
} from "@morrow/shared";
// `web-push` is CommonJS and its functions live on `module.exports`, which
// Node ESM exposes only as the default export. A namespace import
// (`import * as webpush`) therefore has no `setVapidDetails`/
// `sendNotification` at runtime even though the types declare them, and
// every real send died with "not a function". Import the default properly
// and resolve it through `resolveWebPushClient` at send time.
import webpushImport from "web-push";
import type { PushSubscription, RequestOptions, SendResult } from "web-push";
import { TASK_ACCESS_SQL } from "./access.js";
import { deliveryRecipientLostAccess } from "./deliveries.js";
import { readSecret } from "./config.js";
import { classifyHost, guardUrl, isPrivateClass, pinnedLookupFor, resolveGuardedUrl, UrlGuardError } from "./urlGuard.js";
import type { ClaimedDelivery } from "./scheduler.js";
import type { NotificationSendOptions } from "./notifications.js";

export const PUSH_TIMEOUT_MS = 5_000;
export const PUSH_MAX_PAYLOAD_BYTES = 2_048;
export const PUSH_MAX_ATTEMPTS = 5;
export const BATCH_WINDOW_MS = 15 * 60 * 1000;

const TTL_REMINDER = 900;
const TTL_DIGEST = 86_400;
const TTL_TEST = 0;

const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;
const RETRY_AFTER_DEFAULT_MS = 60_000;
const RETRY_AFTER_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * Push services used by the browsers Morrow targets. A suffix match is
 * required (`endsWith("." + entry)`) so `evilnotify.windows.com` cannot pass
 * as `notify.windows.com`.
 */
const DEFAULT_ENDPOINT_ALLOWLIST = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
  "push.services.mozilla.com",
  "web.push.apple.com",
  "push.apple.com",
  "notify.windows.com",
  "push.yandex.ru",
];

// ---------------------------------------------------------------------------
// Errors / config
// ---------------------------------------------------------------------------

export class PushNotConfiguredError extends Error {
  readonly code = "push_not_configured";
  constructor(message = "Web Push is not configured (VAPID keys missing).") {
    super(message);
    this.name = "PushNotConfiguredError";
  }
}

export class PushEndpointError extends Error {
  readonly code = "invalid_push_endpoint";
  constructor(message: string) {
    super(message);
    this.name = "PushEndpointError";
  }
}

export interface PushConfig {
  enabled: boolean;
  publicKey: string | null;
  privateKey: string | null;
  subject: string;
}

let configCache: PushConfig | null = null;
/** Fingerprint (subject + keys) last validated via `setVapidDetails`. */
let vapidConfiguredFor: string | null = null;

function envSecret(name: string, fileName: string): string | null {
  return readSecret(name, fileName);
}

function defaultSubject(): string {
  const configured = process.env["VAPID_SUBJECT"]?.trim();
  if (configured) return configured;
  const appUrl = process.env["APP_URL"]?.trim();
  if (appUrl) {
    try {
      const url = new URL(appUrl);
      if (url.protocol === "https:" && url.hostname !== "localhost") {
        return `https://${url.host}`;
      }
    } catch {
      // fall through
    }
  }
  // Apple rejects localhost; this is a dev fallback only.
  return "mailto:morrow@localhost";
}

export function loadPushConfig(): PushConfig {
  if (configCache) return configCache;
  const publicKey = envSecret("VAPID_PUBLIC_KEY", "vapid_public_key");
  const privateKey = envSecret("VAPID_PRIVATE_KEY", "vapid_private_key");
  const subject = defaultSubject();
  configCache = {
    enabled: Boolean(publicKey && privateKey),
    publicKey,
    privateKey,
    subject,
  };
  vapidConfiguredFor = null;
  return configCache;
}

export function isPushConfigured(): boolean {
  return loadPushConfig().enabled;
}

/** Test hook after changing env/files. */
export function resetPushConfigCache(): void {
  configCache = null;
  vapidConfiguredFor = null;
}

/** The slice of the real `web-push` client this module sends through. */
export interface WebPushClient {
  setVapidDetails(subject: string, publicKey: string, privateKey: string): void;
  sendNotification(
    subscription: PushSubscription,
    payload: string,
    options?: RequestOptions,
  ): Promise<SendResult>;
}

/**
 * Resolve the real `web-push` client behind the default import, unwrapping
 * one extra `.default` layer if a loader double-wraps the CommonJS export.
 * This is the object every real send goes through, so it must expose both
 * functions; a namespace-shaped object (the old `import * as` bug) fails
 * loudly here instead of at the first production send. Resolved lazily at
 * send time, never at module import.
 */
export function resolveWebPushClient(): WebPushClient {
  const wrapped = webpushImport as unknown as { default?: unknown };
  const candidate: unknown = wrapped?.default ?? webpushImport;
  if (
    candidate === null ||
    (typeof candidate !== "object" && typeof candidate !== "function")
  ) {
    throw new Error("web-push default export is not an object");
  }
  const client = candidate as Partial<WebPushClient>;
  if (
    typeof client.setVapidDetails !== "function" ||
    typeof client.sendNotification !== "function"
  ) {
    throw new Error(
      "web-push default export does not expose setVapidDetails/sendNotification",
    );
  }
  return candidate as WebPushClient;
}

function vapidDetails(config: PushConfig): {
  subject: string;
  publicKey: string;
  privateKey: string;
} {
  if (!config.enabled || !config.publicKey || !config.privateKey) {
    throw new PushNotConfiguredError();
  }
  const fingerprint = [config.subject, config.publicKey, config.privateKey].join(
    "\u0000",
  );
  if (vapidConfiguredFor !== fingerprint) {
    // Validates the subject + key format early. Throws on malformed keys.
    // Keyed by the resolved config so a caller-supplied config (captured
    // after the enabled check in the send path) is honored, not just the
    // process env config loaded at first use.
    resolveWebPushClient().setVapidDetails(
      config.subject,
      config.publicKey,
      config.privateKey,
    );
    vapidConfiguredFor = fingerprint;
  }
  return {
    subject: config.subject,
    publicKey: config.publicKey,
    privateKey: config.privateKey,
  };
}

// ---------------------------------------------------------------------------
// Endpoint validation (SSRF)
// ---------------------------------------------------------------------------

function endpointAllowlist(): string[] {
  const raw = process.env["PUSH_ENDPOINT_ALLOWLIST"]?.trim();
  if (!raw) return DEFAULT_ENDPOINT_ALLOWLIST;
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

function hostAllowed(hostname: string): boolean {
  if (process.env["PUSH_ALLOW_ANY_PUBLIC_ENDPOINT"] === "1") return true;
  return endpointAllowlist().some(
    (allowed) => hostname === allowed || hostname.endsWith(`.${allowed}`),
  );
}

/**
 * A custom/any-public relay is the only case where the host is not a known
 * push provider. Re-resolve immediately before connecting so a rebinding host
 * cannot point at an internal address after registration. The residual
 * check-then-connect window is documented in docs/SECURITY.md.
 */
function needsSendTimeDnsGuard(): boolean {
  return (
    process.env["PUSH_ALLOW_ANY_PUBLIC_ENDPOINT"] === "1" ||
    (process.env["PUSH_ENDPOINT_ALLOWLIST"]?.trim() ?? "") !== ""
  );
}

/**
 * Validate a push subscription endpoint before any network action. Returns
 * the parsed URL; throws PushEndpointError with a safe client-facing reason.
 */
export function validatePushEndpoint(endpoint: string): URL {
  let url: URL;
  try {
    url = guardUrl(endpoint, {
      allowPrivate: false,
      allowHttp: false,
      allowPort443Only: true,
    });
  } catch (error) {
    if (error instanceof UrlGuardError) {
      if (error.code === "invalid_protocol") {
        throw new PushEndpointError("Push endpoint must use HTTPS.");
      }
      if (error.code === "url_credentials") {
        throw new PushEndpointError(
          "Push endpoint must not contain credentials.",
        );
      }
      if (error.code === "blocked_url" && /port 443/.test(error.message)) {
        throw new PushEndpointError("Push endpoint must use port 443.");
      }
      if (error.code === "invalid_url") {
        throw new PushEndpointError("Push endpoint is not a valid URL.");
      }
      throw new PushEndpointError("Push endpoint host is not public.");
    }
    throw error;
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname) throw new PushEndpointError("Push endpoint has no host.");
  if (!hostAllowed(hostname)) {
    throw new PushEndpointError(
      "Push endpoint host is not a recognised push provider.",
    );
  }
  return url;
}

/**
 * The single validated destination for one push endpoint send: the
 * `{ address, family }` pair `resolveGuardedUrl` returned for the endpoint
 * host. Send paths thread this to the transport (see
 * `PushTransportRequest.resolvedTarget`) so the transport pins its socket
 * lookup to the address that was actually classified, instead of resolving
 * the hostname again and letting a rebinding answer decide the destination.
 * `hostname` is optional caller metadata: when a caller supplies a target
 * through `PushSendOptions`, it is only applied to endpoints whose hostname
 * matches; targets built by `resolvePushSendTarget` below carry exactly
 * `{ address, family }`.
 */
export interface PushResolvedTarget {
  address: string;
  family: 4 | 6;
  hostname?: string;
}

/**
 * Re-check a caller-supplied target against the same classification the
 * resolver applies (`allowPrivate: false` for push: metadata/reserved are
 * never allowed, private/loopback/link-local are blocked). Returns a
 * normalized copy, `undefined` when the target was validated for a different
 * hostname, and throws `UrlGuardError` for a blocked address so callers take
 * the same dead/disable path as a send-time guard rejection.
 */
function normalizePushResolvedTarget(
  target: PushResolvedTarget,
  endpoint: string,
): PushResolvedTarget | undefined {
  let hostname: string | undefined;
  try {
    hostname = new URL(endpoint).hostname
      .replace(/^\[|\]$/g, "")
      .toLowerCase();
  } catch {
    return undefined;
  }
  const suppliedHost = target.hostname
    ?.trim()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  if (suppliedHost && hostname && suppliedHost !== hostname) return undefined;
  const cls = classifyHost(target.address);
  if (cls === "metadata") {
    throw new UrlGuardError(
      "blocked_metadata_url",
      "Cloud metadata endpoints are never allowed.",
    );
  }
  if (cls === "reserved") {
    throw new UrlGuardError(
      "blocked_url",
      "Reserved/multicast addresses are not allowed.",
    );
  }
  if (isPrivateClass(cls)) {
    throw new UrlGuardError(
      "private_address",
      "Private, loopback and link-local addresses are blocked.",
    );
  }
  const family =
    target.family === 4 || target.family === 6
      ? target.family
      : ((net.isIP(target.address) || 4) as 4 | 6);
  return suppliedHost
    ? { address: target.address, family, hostname: suppliedHost }
    : { address: target.address, family };
}

/**
 * The one send-time resolution for a push endpoint. A caller-supplied
 * `options.resolvedTarget` (the result of `resolveGuardedUrl` immediately
 * before the send, threaded through `PushSendOptions`) is re-classified and
 * reused; otherwise, when a custom/any-public relay makes a send-time DNS
 * guard necessary, the endpoint is resolved here exactly once and the
 * validated pair is returned for the transport to pin. Returns `undefined`
 * for the known-provider allowlist path, preserving the previous behaviour
 * of not resolving at send time there.
 */
async function resolvePushSendTarget(
  endpoint: string,
  options: PushSendOptions,
): Promise<PushResolvedTarget | undefined> {
  if (options.resolvedTarget) {
    const supplied = normalizePushResolvedTarget(options.resolvedTarget, endpoint);
    if (supplied) return supplied;
    // Validated for a different host: ignore it and fall through to the
    // fresh guard resolution below when one is required.
  }
  if (!needsSendTimeDnsGuard()) return undefined;
  const resolved = await resolveGuardedUrl(endpoint, {
    allowPrivate: false,
    allowHttp: false,
    allowPort443Only: true,
  });
  return { address: resolved.address, family: resolved.family };
}

// ---------------------------------------------------------------------------
// Payload / Topic
// ---------------------------------------------------------------------------

export interface PushNotificationPayload {
  title: string;
  body: string;
  url: string;
  taskId: string | null;
  /** Revision for notification actions; the SW sends it as If-Match. */
  taskRev?: number;
  deliveryId: string;
  tag?: string;
  badgeCount?: number;
  kind?: "reminder" | "digest" | "test" | "proposal";
}

function safeSameOriginPath(value: unknown): string {
  if (typeof value !== "string" || value === "") return "/today";
  // Reject control characters (URL parsers strip tabs/newlines, turning
  // "/\t/evil.example" into protocol-relative "//evil.example") and
  // backslashes; require an absolute path that resolves to the app origin.
  if (/[\u0000-\u001f\u007f]/.test(value)) return "/today";
  if (value.includes("\\")) return "/today";
  if (!value.startsWith("/") || value.startsWith("//")) return "/today";
  try {
    const base = "https://morrow.invalid";
    const resolved = new URL(value, base);
    if (resolved.origin !== base) return "/today";
    // Validate the normalized pathname and return the normalized target, so
    // dot segments (including encoded %2e%2e) cannot smuggle a raw string like
    // "/x/../api/events" past the API/events denylist.
    const pathname = resolved.pathname;
    if (
      pathname === "/api" ||
      pathname.startsWith("/api/") ||
      pathname === "/events" ||
      pathname.startsWith("/events/")
    ) {
      return "/today";
    }
    const normalized = `${resolved.pathname}${resolved.search}${resolved.hash}`;
    if (!normalized.startsWith("/")) return "/today";
    return normalized.slice(0, 512);
  } catch {
    return "/today";
  }
}

function cleanText(value: unknown, fallback: string, max: number): string {
  if (typeof value !== "string") return fallback;
  const text = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").trim();
  return text ? text.slice(0, max) : fallback;
}

/**
 * Serialize and enforce the 2 KB plaintext limit. Body truncates first, then
 * title, so a long note can never make web-push reject the request.
 */
export function serializePushPayload(payload: PushNotificationPayload): string {
  let body = cleanText(payload.body, "A reminder is due.", 800);
  let title = cleanText(payload.title, "Morrow", 120);
  let attempts = 0;
  for (;;) {
    const document = JSON.stringify({
      title,
      body,
      url: safeSameOriginPath(payload.url),
      taskId: payload.taskId,
      ...(typeof payload.taskRev === "number" && Number.isFinite(payload.taskRev)
        ? { taskRev: Math.round(payload.taskRev) }
        : {}),
      deliveryId: payload.deliveryId,
      ...(payload.tag ? { tag: payload.tag.slice(0, 32) } : {}),
      ...(typeof payload.badgeCount === "number" && Number.isFinite(payload.badgeCount)
        ? { badgeCount: Math.max(0, Math.round(payload.badgeCount)) }
        : {}),
      ...(payload.kind ? { kind: payload.kind } : {}),
    });
    if (Buffer.byteLength(document, "utf8") < PUSH_MAX_PAYLOAD_BYTES) {
      return document;
    }
    attempts += 1;
    if (attempts > 24) {
      throw new RangeError("Push payload exceeds 2 KB after truncation.");
    }
    if (body.length > 24) body = body.slice(0, Math.floor(body.length * 0.7));
    else if (title.length > 12) title = title.slice(0, Math.floor(title.length * 0.7));
    else {
      title = "Morrow";
      body = "A reminder is due.";
    }
  }
}

/**
 * `Topic` is at most 32 base64url characters. Reminders to one device inside
 * the same 15-minute window share a topic, so the push service coalesces a
 * burst instead of stacking N notifications. After a downtime storm, every
 * digest to one device also shares that window's topic, surfacing one summary
 * rather than one push per task. The SW uses the same value as `tag`.
 */
export function pushTopic(...parts: Array<string | number | null | undefined>): string {
  const input = parts.map((part) => String(part ?? "")).join("\u0000");
  return crypto
    .createHash("sha256")
    .update(input, "utf8")
    .digest("base64url")
    .slice(0, 32);
}

export function batchBucket(now: Date, windowMs = BATCH_WINDOW_MS): number {
  return Math.floor(now.getTime() / windowMs);
}

function ttlFor(kind: ClaimedDelivery["kind"]): number {
  if (kind === "test") return TTL_TEST;
  if (kind === "digest") return TTL_DIGEST;
  return TTL_REMINDER;
}

function urgencyFor(priority: number, kind: ClaimedDelivery["kind"]): "high" | "normal" {
  // A reminder delivery is due now, so it gets high urgency. A digest is a
  // catch-up summary; only urgent digests jump the queue.
  if (kind === "test" || kind === "reminder") return "high";
  return priority >= 3 ? "high" : "normal";
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushTransportRequest {
  subscription: PushSubscriptionInput;
  payload: string;
  ttl: number;
  urgency: "high" | "normal";
  topic: string;
  timeoutMs: number;
  /**
   * Resolved VAPID config captured by the caller after its enabled check.
   * The default transport sends with exactly this config; custom transports
   * may ignore it. Absent only for direct `PushTransport` callers, which
   * fall back to the env config.
   */
  config?: PushConfig;
  /**
   * The validated `{ address, family }` destination the send-time guard
   * resolved for this subscription's endpoint. The default transport pins
   * its TLS lookup to this address and does not resolve the hostname again;
   * a custom transport that opens its own connection must pin to the same
   * address instead of re-resolving `subscription.endpoint` unpinned (that
   * validation/transport mismatch is what this field exists to close).
   * Absent only on the known-provider path where no send-time guard runs,
   * or for direct `PushTransport` callers that construct requests
   * themselves.
   */
  resolvedTarget?: PushResolvedTarget;
}

export interface PushTransportResult {
  statusCode: number;
  headers?: Record<string, string>;
}

export interface PushTransport {
  send: (request: PushTransportRequest) => Promise<PushTransportResult>;
}

const defaultTransport: PushTransport = {
  async send(request) {
    const config = request.config ?? loadPushConfig();
    // A custom relay resolves at registration time and again before the send.
    // Pin the validated answer into the TLS lookup so a rebinding DNS server
    // cannot swap in a loopback/private address between check and connect.
    // The send paths already resolved the endpoint once and threaded the
    // result in as `request.resolvedTarget`; use it directly instead of
    // resolving a second time. Only a direct transport caller that supplied
    // no target falls back to resolving here (still pinned, still guarded).
    let agent: https.Agent | undefined;
    const supplied = request.resolvedTarget
      ? normalizePushResolvedTarget(
          request.resolvedTarget,
          request.subscription.endpoint,
        )
      : undefined;
    if (supplied) {
      let servername: string | undefined;
      try {
        servername = new URL(request.subscription.endpoint).hostname;
      } catch {
        servername = undefined;
      }
      agent = new https.Agent({
        lookup: pinnedLookupFor(supplied.address),
        ...(servername ? { servername } : {}),
        keepAlive: false,
      });
    } else if (needsSendTimeDnsGuard()) {
      const target = await resolveGuardedUrl(request.subscription.endpoint, {
        allowPrivate: false,
        allowHttp: false,
        allowPort443Only: true,
      });
      agent = new https.Agent({
        lookup: pinnedLookupFor(target.address),
        servername: target.url.hostname,
        keepAlive: false,
      });
    }
    try {
      const client = resolveWebPushClient();
      const result = await client.sendNotification(
        request.subscription,
        request.payload,
        {
          vapidDetails: vapidDetails(config),
          TTL: request.ttl,
          urgency: request.urgency,
          topic: request.topic,
          timeout: request.timeoutMs,
          ...(agent ? { agent } : {}),
        },
      );
      return {
        statusCode: result.statusCode,
        headers: result.headers as unknown as Record<string, string>,
      };
    } finally {
      agent?.destroy();
    }
  },
};

function normalizeHeaders(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input || typeof input !== "object") return out;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === "string") out[key.toLowerCase()] = value;
    else if (Array.isArray(value)) out[key.toLowerCase()] = value.join(", ");
  }
  return out;
}

interface PushFailure {
  statusCode?: number;
  headers: Record<string, string>;
  message: string;
  timeout: boolean;
  /** A guard rejection that can never succeed on retry. */
  permanent?: boolean;
}

const PERMANENT_URL_GUARD_CODES = new Set<UrlGuardError["code"]>([
  "invalid_url",
  "invalid_protocol",
  "url_credentials",
  "blocked_metadata_url",
  "blocked_url",
  "private_address",
]);

function failureFromError(error: unknown): PushFailure {
  const headers = normalizeHeaders(
    (error as { headers?: unknown } | null)?.headers,
  );
  const statusCode =
    typeof (error as { statusCode?: unknown } | null)?.statusCode === "number"
      ? ((error as { statusCode: number }).statusCode)
      : undefined;
  const code = (error as { code?: unknown } | null)?.code;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "push send failed";
  const timeout =
    code === "ETIMEDOUT" ||
    code === "ESOCKETTIMEDOUT" ||
    /timed?\s*out|timeout/i.test(message);
  return {
    statusCode,
    headers,
    message: message.slice(0, 300),
    timeout,
    permanent:
      error instanceof UrlGuardError &&
      PERMANENT_URL_GUARD_CODES.has(error.code),
  };
}

function retryAfterMs(headers: Record<string, string>, now: Date): number | null {
  const raw = headers["retry-after"];
  if (!raw) return null;
  const seconds = Number.parseFloat(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(RETRY_AFTER_MAX_MS, Math.round(seconds * 1000));
  }
  const date = Date.parse(raw);
  if (Number.isFinite(date)) {
    return Math.min(
      RETRY_AFTER_MAX_MS,
      Math.max(0, date - now.getTime()),
    );
  }
  return null;
}

function backoffMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** exponent);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`push endpoint timed out after ${timeoutMs}ms`);
      (error as Error & { code?: string }).code = "ETIMEDOUT";
      reject(error);
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

// ---------------------------------------------------------------------------
// Delivery state changes
// ---------------------------------------------------------------------------

export interface PushDeliveryResult {
  id: string;
  status: "sent" | "retry" | "dead" | "skipped" | "stale";
  statusCode?: number;
  error?: string;
  retryAt?: string;
}

interface DeliveryContext {
  delivery: ClaimedDelivery;
  task: {
    id: string;
    title: string;
    notes: string | null;
    status: string;
    priority: number;
    all_day: number;
    missed_count: number;
    rev: number;
    deleted_at: string | null;
  };
  subscription: {
    id: string;
    userId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    enabled: number;
    deleted_at: string | null;
  } | null;
}

function loadDeliveryContext(
  db: BetterDb,
  delivery: ClaimedDelivery,
): DeliveryContext | null {
  const row = db
    .prepare(
      `SELECT d.*,
              t.title AS task_title, t.notes AS task_notes, t.status AS task_status,
              t.priority AS task_priority, t.all_day AS task_all_day,
              t.missed_count AS task_missed_count, t.rev AS task_rev,
              t.deleted_at AS task_deleted_at,
              s.endpoint AS sub_endpoint, s.p256dh AS sub_p256dh,
              s.auth AS sub_auth, s.enabled AS sub_enabled,
              s.user_id AS sub_user_id,
              s.deleted_at AS sub_deleted_at
       FROM deliveries d
       JOIN tasks t ON t.id = d.task_id
       LEFT JOIN push_subscriptions s ON s.id = d.subscription_id
       WHERE d.id = ?`,
    )
    .get(delivery.id) as Record<string, unknown> | undefined;
  if (!row) return null;
  const deliveryRow = row as unknown as ClaimedDelivery;
  return {
    delivery: deliveryRow,
    task: {
      id: String(row["task_id"]),
      title: String(row["task_title"] ?? "Reminder"),
      notes: (row["task_notes"] as string | null) ?? null,
      status: String(row["task_status"] ?? "open"),
      priority: Number(row["task_priority"] ?? 0),
      all_day: Number(row["task_all_day"] ?? 0),
      missed_count: Number(row["task_missed_count"] ?? 0),
      rev: Number(row["task_rev"] ?? 1),
      deleted_at: (row["task_deleted_at"] as string | null) ?? null,
    },
    subscription:
      row["sub_endpoint"] && row["sub_p256dh"] && row["sub_auth"]
        ? {
            id: String(row["subscription_id"] ?? ""),
            userId: String(row["sub_user_id"] ?? ""),
            endpoint: String(row["sub_endpoint"]),
            p256dh: String(row["sub_p256dh"]),
            auth: String(row["sub_auth"]),
            enabled: Number(row["sub_enabled"] ?? 0),
            deleted_at: (row["sub_deleted_at"] as string | null) ?? null,
          }
        : null,
  };
}

function updateDeliveryState(
  db: BetterDb,
  delivery: ClaimedDelivery,
  opts: {
    status: "retry" | "dead" | "skipped";
    nextAttemptAt: string | null;
    statusCode?: number;
    error: string;
    now: Date;
  },
): boolean {
  const info = db
    .prepare(
      `UPDATE deliveries
       SET status = ?,
           next_attempt_at = ?,
           lease_until = NULL,
           claim_token = NULL,
           last_status = ?,
           last_error = ?,
           updated_at = ?,
           rev = rev + 1
       WHERE id = ? AND claim_token = ? AND status = 'sending'`,
    )
    .run(
      opts.status,
      opts.nextAttemptAt,
      opts.statusCode === undefined ? null : String(opts.statusCode),
      opts.error.slice(0, 500),
      toUtcIso(opts.now),
      delivery.id,
      delivery.claim_token,
    );
  return info.changes === 1;
}

/** Cancel every pending/retry delivery bound to a subscription being removed. */
export function cancelPendingDeliveriesForSubscription(
  db: BetterDb,
  subscriptionId: string,
  now: string,
): void {
  if (!subscriptionId) return;
  try {
    db.prepare(
      `UPDATE deliveries
       SET status = 'skipped', next_attempt_at = NULL, claim_token = NULL,
           lease_until = NULL, last_error = 'subscription removed',
           updated_at = ?, rev = rev + 1
       WHERE subscription_id = ? AND channel = 'webpush'
         AND status IN ('pending', 'retry')`,
    ).run(now, subscriptionId);
  } catch {
    // best effort
  }
}

/**
 * Release a browser endpoint from one account's active server binding.
 *
 * Used by login when the browser switches accounts: the new session cannot
 * authenticate a DELETE for the previous owner's row, so the previous
 * session's account releases its own matching enabled endpoint before the
 * cookie rotates. Returns the released subscription id, or null when no
 * matching active row exists. Scoped strictly by `userId` so another account's
 * endpoint can never be touched.
 */
export function releasePushSubscriptionForUser(
  db: BetterDb,
  userId: string,
  endpoint: string,
  now: string,
): string | null {
  if (!userId || !endpoint) return null;
  try {
    const endpointHash = crypto
      .createHash("sha256")
      .update(endpoint, "utf8")
      .digest("hex");
    const row = db
      .prepare(
        `SELECT id FROM push_subscriptions
         WHERE user_id = ? AND endpoint_hash = ?
           AND enabled = 1 AND deleted_at IS NULL`,
      )
      .get(userId, endpointHash) as { id: string } | undefined;
    if (!row) return null;
    const info = db
      .prepare(
        `UPDATE push_subscriptions
         SET enabled = 0, deleted_at = ?, updated_at = ?, rev = rev + 1
         WHERE id = ? AND user_id = ? AND enabled = 1 AND deleted_at IS NULL`,
      )
      .run(now, now, row.id, userId);
    if (Number(info.changes) === 0) return null;
    cancelPendingDeliveriesForSubscription(db, row.id, now);
    return row.id;
  } catch {
    // Push cleanup must never turn a verified login into an error.
    return null;
  }
}

export function disableSubscription(
  db: BetterDb,
  subscriptionId: string,
  reason: string,
  now: Date = new Date(),
): void {
  if (!subscriptionId) return;
  try {
    db.prepare(
      `UPDATE push_subscriptions
       SET enabled = 0, fail_count = fail_count + 1,
           updated_at = ?, rev = rev + 1
       WHERE id = ?`,
    ).run(toUtcIso(now), subscriptionId);
    recordActivity(db, {
      actor: "scheduler",
      action: "push.subscription_disabled",
      entityType: "push_subscription",
      entityId: subscriptionId,
      after: { reason: reason.slice(0, 300), enabled: false },
      summary: `Push subscription disabled: ${reason.slice(0, 160)}`,
      createdAt: toUtcIso(now),
    });
  } catch {
    // Subscription deletion is best-effort; the delivery is already terminal.
  }
}

function recordSubscriptionFailure(
  db: BetterDb,
  subscriptionId: string,
  now: Date,
): void {
  if (!subscriptionId) return;
  try {
    db.prepare(
      `UPDATE push_subscriptions
       SET fail_count = fail_count + 1, updated_at = ?, rev = rev + 1
       WHERE id = ?`,
    ).run(toUtcIso(now), subscriptionId);
  } catch {
    // best effort
  }
}

function recordSubscriptionSuccess(
  db: BetterDb,
  subscriptionId: string,
  now: Date,
): void {
  if (!subscriptionId) return;
  try {
    db.prepare(
      `UPDATE push_subscriptions
       SET fail_count = 0, last_success_at = ?, updated_at = ?, rev = rev + 1
       WHERE id = ?`,
    ).run(toUtcIso(now), toUtcIso(now), subscriptionId);
  } catch {
    // best effort
  }
}

/**
 * Open due/overdue count for a recipient, computed once per user per send
 * batch. A push badge is the app icon's unread count, not "one reminder"; the
 * old constant overwrote every existing badge with 1.
 */
function badgeCountFor(
  db: BetterDb,
  userId: string,
  now: Date,
  cache?: Map<string, number>,
): number {
  if (!userId) return 1;
  const cached = cache?.get(userId);
  if (cached !== undefined) return cached;
  let count = 1;
  try {
    const user = db
      .prepare("SELECT timezone FROM users WHERE id = ? AND deleted_at IS NULL")
      .get(userId) as { timezone: string | null } | undefined;
    if (user) {
      const tz = isValidTimeZone(user.timezone ?? "") ? user.timezone! : "UTC";
      const today = wallDateInZone(now, tz);
      const endOfToday = endOfWallDateExclusive(today, tz).instantIso;
      const row = db
        .prepare(
          `SELECT COUNT(*) AS n FROM tasks t
            WHERE (${TASK_ACCESS_SQL})
              AND t.deleted_at IS NULL AND t.status = 'open'
              AND (
                (t.all_day = 1 AND t.due_date IS NOT NULL AND t.due_date <= ?)
                OR (t.all_day = 0
                    AND COALESCE(t.next_occurrence_at, t.due_at) IS NOT NULL
                    AND COALESCE(t.next_occurrence_at, t.due_at) < ?)
              )`,
        )
        .get(userId, userId, userId, today, endOfToday) as { n: number };
      count = Number(row.n) || 0;
    }
  } catch {
    count = 1;
  }
  cache?.set(userId, count);
  return count;
}

function payloadForContext(
  context: DeliveryContext,
  now: Date,
  badgeCount = 1,
): PushNotificationPayload {
  const { delivery, task } = context;
  const reminderTopic = pushTopic(
    "batch",
    delivery.subscription_id,
    delivery.kind,
    batchBucket(now),
  );
  const topic =
    delivery.kind === "test"
      ? pushTopic("test", delivery.id)
      : reminderTopic;

  if (delivery.kind === "digest") {
    const missed = Math.max(1, task.missed_count);
    return {
      title: `${missed} ${missed === 1 ? "reminder" : "reminders"} while you were away`,
      body: task.title,
      url: `/tasks/${encodeURIComponent(task.id)}`,
      taskId: task.id,
      deliveryId: delivery.id,
      tag: topic,
      badgeCount: missed,
      kind: "digest",
    };
  }

  return {
    title: task.title,
    body: task.all_day === 1 ? "All-day reminder" : "Reminder due now",
    url: `/tasks/${encodeURIComponent(task.id)}`,
    taskId: task.id,
    taskRev: task.rev,
    deliveryId: delivery.id,
    tag: topic,
    badgeCount,
    kind: "reminder",
  };
}

function applyFailure(
  db: BetterDb,
  delivery: ClaimedDelivery,
  context: DeliveryContext,
  failure: PushFailure,
  now: Date,
): PushDeliveryResult {
  const statusCode = failure.statusCode;
  const attempts = Math.max(1, delivery.attempts);
  const base = {
    id: delivery.id,
    statusCode,
    error: failure.message.slice(0, 300),
  };

  // Endpoint gone or not authorised: retrying can never succeed.
  if (statusCode === 404 || statusCode === 410) {
    disableSubscription(
      db,
      context.subscription?.id ?? delivery.subscription_id,
      `Push endpoint returned ${statusCode}.`,
      now,
    );
    updateDeliveryState(db, delivery, {
      status: "dead",
      nextAttemptAt: null,
      statusCode,
      error: `subscription gone (${statusCode})`,
      now,
    });
    return { ...base, status: "dead", error: `subscription gone (${statusCode})` };
  }

  if (statusCode === 401 || statusCode === 403) {
    disableSubscription(
      db,
      context.subscription?.id ?? delivery.subscription_id,
      `Push endpoint returned ${statusCode}.`,
      now,
    );
    updateDeliveryState(db, delivery, {
      status: "dead",
      nextAttemptAt: null,
      statusCode,
      error: `push authorisation failed (${statusCode})`,
      now,
    });
    return {
      ...base,
      status: "dead",
      error: `push authorisation failed (${statusCode})`,
    };
  }

  // Any other permanent 4xx (bad request, payload too large, redirect not
  // followed) is a dead letter. 429 is the one retryable HTTP failure.
  if (
    statusCode !== undefined &&
    statusCode >= 300 &&
    statusCode < 500 &&
    statusCode !== 429
  ) {
    updateDeliveryState(db, delivery, {
      status: "dead",
      nextAttemptAt: null,
      statusCode,
      error: `permanent push failure (${statusCode})`,
      now,
    });
    return {
      ...base,
      status: "dead",
      error: `permanent push failure (${statusCode})`,
    };
  }

  // A send-time URL-guard rejection is a permanent property of the endpoint
  // (rebound/blocked/private). Retrying cannot succeed, so disable the device.
  if (failure.permanent) {
    const reason = "push endpoint blocked by URL guard";
    disableSubscription(
      db,
      context.subscription?.id ?? delivery.subscription_id,
      reason,
      now,
    );
    updateDeliveryState(db, delivery, {
      status: "dead",
      nextAttemptAt: null,
      statusCode,
      error: failure.message,
      now,
    });
    return { ...base, status: "dead", error: failure.message };
  }

  if (attempts >= PUSH_MAX_ATTEMPTS) {
    updateDeliveryState(db, delivery, {
      status: "dead",
      nextAttemptAt: null,
      statusCode,
      error: `five failed attempts: ${failure.message}`,
      now,
    });
    return { ...base, status: "dead", error: "five failed attempts" };
  }

  const waitMs =
    statusCode === 429
      ? (retryAfterMs(failure.headers, now) ?? RETRY_AFTER_DEFAULT_MS)
      : backoffMs(attempts);
  const retryAt = toUtcIso(new Date(now.getTime() + waitMs));
  updateDeliveryState(db, delivery, {
    status: "retry",
    nextAttemptAt: retryAt,
    statusCode,
    error: failure.message,
    now,
  });
  recordSubscriptionFailure(
    db,
    context.subscription?.id ?? delivery.subscription_id,
    now,
  );
  return { ...base, status: "retry", retryAt };
}

export interface PushSendOptions {
  now?: Date;
  transport?: PushTransport;
  config?: PushConfig;
  /**
   * Optional pre-validated destination (the `{ address, family }` result of
   * `resolveGuardedUrl` run immediately before the send), threaded per send
   * to the transport as `PushTransportRequest.resolvedTarget`. When present
   * and applicable to a subscription's endpoint hostname, it replaces the
   * send-time guard resolution in `resolvePushSendTarget`; its address is
   * still re-classified (private/loopback/metadata/reserved stay blocked)
   * before use. A target carrying `hostname` is only applied to matching
   * endpoints, so one options object stays safe across the batch and
   * multi-device senders (`sendClaimedDeliveries`, `sendTestPush`,
   * `sendDirectPush`); a bare target is trusted as applying to the single
   * delivery/device it was validated for. When absent, each send path
   * resolves through the send-time guard itself, exactly once.
   */
  resolvedTarget?: PushResolvedTarget;
  /** Per-recipient badge counts, shared across one send batch. */
  badgeCache?: Map<string, number>;
  /** DI/options for external ntfy/webhook channels (tests/operator config). */
  notification?: NotificationSendOptions;
  logger?: {
    warn: (obj: Record<string, unknown>, msg?: string) => void;
    info: (obj: Record<string, unknown>, msg?: string) => void;
  };
}

/**
 * Send one claimed delivery. Network work is outside any SQLite transaction;
 * the final state update is guarded by the claim token.
 */
export async function processDelivery(
  db: BetterDb,
  claimed: ClaimedDelivery,
  options: PushSendOptions = {},
): Promise<PushDeliveryResult> {
  const now = options.now ?? new Date();
  // Historical rows may use a channel this build no longer sends. Skip them
  // without loading push config or making a network call; they never retry.
  if (claimed.channel !== "webpush") {
    updateDeliveryState(db, claimed, {
      status: "skipped",
      nextAttemptAt: null,
      error: "unsupported delivery channel",
      now,
    });
    return {
      id: claimed.id,
      status: "skipped",
      error: "unsupported delivery channel",
    };
  }
  const config = options.config ?? loadPushConfig();
  const transport = options.transport ?? defaultTransport;

  const context = loadDeliveryContext(db, claimed);
  if (!context) {
    return { id: claimed.id, status: "skipped", error: "delivery row missing" };
  }
  if (context.task.deleted_at || context.task.status !== "open") {
    updateDeliveryState(db, claimed, {
      status: "skipped",
      nextAttemptAt: null,
      error: "task no longer open",
      now,
    });
    return { id: claimed.id, status: "skipped", error: "task no longer open" };
  }
  // Access can change between enqueue/claim and send (unshare, list delete,
  // task move). Re-check immediately before any network call.
  if (deliveryRecipientLostAccess(db, claimed)) {
    updateDeliveryState(db, claimed, {
      status: "skipped",
      nextAttemptAt: null,
      error: "recipient no longer has task access",
      now,
    });
    return {
      id: claimed.id,
      status: "skipped",
      error: "recipient no longer has task access",
    };
  }

  if (
    !context.subscription ||
    context.subscription.enabled !== 1 ||
    context.subscription.deleted_at
  ) {
    updateDeliveryState(db, claimed, {
      status: "dead",
      nextAttemptAt: null,
      error: "push subscription missing or disabled",
      now,
    });
    return {
      id: claimed.id,
      status: "dead",
      error: "push subscription missing or disabled",
    };
  }

  try {
    validatePushEndpoint(context.subscription.endpoint);
  } catch (error) {
    disableSubscription(
      db,
      context.subscription.id,
      error instanceof Error ? error.message : "invalid endpoint",
      now,
    );
    updateDeliveryState(db, claimed, {
      status: "dead",
      nextAttemptAt: null,
      error: "invalid push endpoint",
      now,
    });
    return {
      id: claimed.id,
      status: "dead",
      error: error instanceof Error ? error.message : "invalid push endpoint",
    };
  }

  let resolvedTarget: PushResolvedTarget | undefined;
  try {
    resolvedTarget = await resolvePushSendTarget(
      context.subscription.endpoint,
      options,
    );
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : "endpoint DNS guard failed";
    disableSubscription(db, context.subscription.id, reason, now);
    updateDeliveryState(db, claimed, {
      status: "dead",
      nextAttemptAt: null,
      error: "invalid push endpoint",
      now,
    });
    return { id: claimed.id, status: "dead", error: reason };
  }

  if (!config.enabled) {
    const retryAt = toUtcIso(new Date(now.getTime() + backoffMs(claimed.attempts)));
    updateDeliveryState(db, claimed, {
      status: "retry",
      nextAttemptAt: retryAt,
      error: "vapid keys not configured",
      now,
    });
    return {
      id: claimed.id,
      status: "retry",
      retryAt,
      error: "vapid keys not configured",
    };
  }

  const badgeCount = context.subscription
    ? badgeCountFor(db, context.subscription.userId, now, options.badgeCache)
    : 1;
  const payload = payloadForContext(context, now, badgeCount);
  const serialized = serializePushPayload(payload);
  const topic = payload.tag ?? pushTopic("delivery", claimed.id);

  let result: PushTransportResult;
  try {
    result = await withTimeout(
      transport.send({
        subscription: {
          endpoint: context.subscription.endpoint,
          keys: {
            p256dh: context.subscription.p256dh,
            auth: context.subscription.auth,
          },
        },
        payload: serialized,
        ttl: ttlFor(claimed.kind),
        urgency: urgencyFor(context.task.priority, claimed.kind),
        topic,
        timeoutMs: PUSH_TIMEOUT_MS,
        config,
        ...(resolvedTarget ? { resolvedTarget } : {}),
      }),
      PUSH_TIMEOUT_MS,
    );
  } catch (error) {
    return applyFailure(db, claimed, context, failureFromError(error), now);
  }

  if (result.statusCode >= 200 && result.statusCode < 300) {
    const sent = markSentForPush(db, claimed, now);
    if (!sent) {
      return {
        id: claimed.id,
        status: "stale",
        statusCode: result.statusCode,
        error: "claim token no longer current",
      };
    }
    recordSubscriptionSuccess(db, context.subscription.id, now);
    return { id: claimed.id, status: "sent", statusCode: result.statusCode };
  }

  return applyFailure(
    db,
    claimed,
    context,
    {
      statusCode: result.statusCode,
      headers: normalizeHeaders(result.headers),
      message: `push service responded ${result.statusCode}`,
      timeout: false,
    },
    now,
  );
}

/**
 * Local wrapper to avoid importing the scheduler's markSent at module load
 * (scheduler → push for sending). The SQL guard is identical.
 */
function markSentForPush(
  db: BetterDb,
  delivery: ClaimedDelivery,
  now: Date,
): boolean {
  const info = db
    .prepare(
      `UPDATE deliveries
       SET status = 'sent', sent_at = ?, lease_until = NULL, claim_token = NULL,
           last_status = 'sent', last_error = NULL, updated_at = ?, rev = rev + 1
       WHERE id = ? AND claim_token = ? AND status = 'sending'`,
    )
    .run(toUtcIso(now), toUtcIso(now), delivery.id, delivery.claim_token);
  return info.changes === 1;
}

/** Send a claimed batch with bounded concurrency (max 5 in flight). */
export async function sendClaimedDeliveries(
  db: BetterDb,
  claimed: ClaimedDelivery[],
  options: PushSendOptions = {},
): Promise<PushDeliveryResult[]> {
  const results: PushDeliveryResult[] = [];
  let nextIndex = 0;
  const workers = Math.min(5, Math.max(1, claimed.length));
  const hasExternal = claimed.some(
    (delivery) => delivery.channel === "ntfy" || delivery.channel === "webhook",
  );
  // Lazy import avoids a static module cycle (notifications.ts imports the
  // push sender constants/processDelivery above).
  const notifications = hasExternal
    ? await import("./notifications.js")
    : null;

  async function worker(): Promise<void> {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= claimed.length) return;
      const delivery = claimed[index]!;
      try {
        if (
          notifications &&
          (delivery.channel === "ntfy" || delivery.channel === "webhook")
        ) {
          results.push(
            await notifications.processClaimedNotificationDelivery(
              db,
              delivery,
              {
                ...(options.notification ?? {}),
                now:
                  options.now ??
                  options.notification?.now ??
                  new Date(),
              },
            ),
          );
        } else {
          results.push(await processDelivery(db, delivery, sharedOptions));
        }
      } catch (error) {
        results.push({
          id: delivery.id,
          status: "retry",
          error: error instanceof Error ? error.message.slice(0, 300) : "send error",
        });
        options.logger?.warn(
          { deliveryId: delivery.id, err: error instanceof Error ? error.message : String(error) },
          "push delivery failed unexpectedly",
        );
      }
    }
  }

  const sharedOptions: PushSendOptions = {
    ...options,
    badgeCache: options.badgeCache ?? new Map<string, number>(),
  };
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

// ---------------------------------------------------------------------------
// Test push
// ---------------------------------------------------------------------------

export interface TestPushResult {
  sent: number;
  failed: number;
  disabled: number;
  errors: string[];
}

interface TestSubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/**
 * `POST /api/push/test`: TTL 0, one payload per subscription, no delivery row
 * (deliveries.task_id is NOT NULL and a test has no task). 404/410 disable the
 * subscription immediately.
 */
export async function sendTestPush(
  db: BetterDb,
  userId: string,
  options: PushSendOptions = {},
): Promise<TestPushResult> {
  const config = options.config ?? loadPushConfig();
  if (!config.enabled) throw new PushNotConfiguredError();
  const transport = options.transport ?? defaultTransport;
  const now = options.now ?? new Date();

  const subscriptions = db
    .prepare(
      `SELECT id, endpoint, p256dh, auth
       FROM push_subscriptions
       WHERE user_id = ? AND enabled = 1 AND deleted_at IS NULL
       ORDER BY created_at ASC`,
    )
    .all(userId) as TestSubscriptionRow[];

  const result: TestPushResult = {
    sent: 0,
    failed: 0,
    disabled: 0,
    errors: [],
  };
  const deliveryId = newId();
  const topic = pushTopic("test", deliveryId);
  const payload = serializePushPayload({
    title: "Morrow test",
    body: "Push is working on this device.",
    url: "/today",
    taskId: null,
    deliveryId,
    tag: topic,
    badgeCount: badgeCountFor(db, userId, now),
    kind: "test",
  });

  for (const subscription of subscriptions) {
    try {
      validatePushEndpoint(subscription.endpoint);
    } catch (error) {
      disableSubscription(db, subscription.id, "invalid endpoint", now);
      result.disabled += 1;
      result.failed += 1;
      result.errors.push(
        error instanceof Error ? error.message : "invalid endpoint",
      );
      continue;
    }
    let resolvedTarget: PushResolvedTarget | undefined;
    try {
      resolvedTarget = await resolvePushSendTarget(subscription.endpoint, options);
    } catch (error) {
      disableSubscription(
        db,
        subscription.id,
        error instanceof Error ? error.message : "endpoint DNS guard failed",
        now,
      );
      result.disabled += 1;
      result.failed += 1;
      result.errors.push(
        error instanceof Error ? error.message : "endpoint DNS guard failed",
      );
      continue;
    }
    try {
      const response = await withTimeout(
        transport.send({
          subscription: {
            endpoint: subscription.endpoint,
            keys: { p256dh: subscription.p256dh, auth: subscription.auth },
          },
          payload,
          ttl: TTL_TEST,
          urgency: "high",
          topic,
          timeoutMs: PUSH_TIMEOUT_MS,
          config,
          ...(resolvedTarget ? { resolvedTarget } : {}),
        }),
        PUSH_TIMEOUT_MS,
      );
      if (response.statusCode >= 200 && response.statusCode < 300) {
        result.sent += 1;
        recordSubscriptionSuccess(db, subscription.id, now);
      } else {
        result.failed += 1;
        result.errors.push(`push service responded ${response.statusCode}`);
        if (response.statusCode === 404 || response.statusCode === 410 || response.statusCode === 401 || response.statusCode === 403) {
          disableSubscription(db, subscription.id, `test push ${response.statusCode}`, now);
          result.disabled += 1;
        }
      }
    } catch (error) {
      const failure = failureFromError(error);
      result.failed += 1;
      result.errors.push(failure.message);
      if (
        failure.statusCode === 404 ||
        failure.statusCode === 410 ||
        failure.statusCode === 401 ||
        failure.statusCode === 403
      ) {
        disableSubscription(db, subscription.id, `test push ${failure.statusCode}`, now);
        result.disabled += 1;
      }
    }
  }

  return result;
}

export interface DirectPushResult {
  sent: number;
  failed: number;
  disabled: number;
  skipped: boolean;
}

/**
 * `sendDirectPush` options. The topic/ttl/urgency overrides exist for
 * coalesced user-level notifications (proposals share one 15-minute topic
 * per user); when absent, the long-standing brief defaults apply unchanged:
 * per-delivery topic, 24h TTL, normal urgency.
 */
export interface DirectPushOptions extends PushSendOptions {
  /** Push-service `Topic` override; also used as the payload tag when the payload carries none. */
  topic?: string;
  /** Seconds a push service may retain the message. Defaults to the digest TTL. */
  ttl?: number;
  urgency?: "high" | "normal";
}

/**
 * v0.2 briefs have no `deliveries.task_id` row. Send one payload to every
 * enabled device without inventing a synthetic task; failures still disable
 * dead subscriptions, and the caller records the result in activity.
 */
export async function sendDirectPush(
  db: BetterDb,
  userId: string,
  payload: Omit<PushNotificationPayload, "deliveryId"> & {
    deliveryId?: string;
  },
  options: DirectPushOptions = {},
): Promise<DirectPushResult> {
  const config = options.config ?? loadPushConfig();
  if (!config.enabled) {
    return { sent: 0, failed: 0, disabled: 0, skipped: true };
  }
  const transport = options.transport ?? defaultTransport;
  const now = options.now ?? new Date();
  const subscriptions = db
    .prepare(
      `SELECT id, endpoint, p256dh, auth
         FROM push_subscriptions
        WHERE user_id = ? AND enabled = 1 AND deleted_at IS NULL
        ORDER BY created_at ASC`,
    )
    .all(userId) as TestSubscriptionRow[];
  const deliveryId = payload.deliveryId ?? newId();
  const topic = options.topic ?? pushTopic("brief", deliveryId);
  const serialized = serializePushPayload({
    ...payload,
    deliveryId,
    tag: payload.tag ?? topic,
  });
  const result: DirectPushResult = {
    sent: 0,
    failed: 0,
    disabled: 0,
    skipped: subscriptions.length === 0,
  };
  for (const subscription of subscriptions) {
    let resolvedTarget: PushResolvedTarget | undefined;
    try {
      validatePushEndpoint(subscription.endpoint);
      try {
        resolvedTarget = await resolvePushSendTarget(subscription.endpoint, options);
      } catch (error) {
        disableSubscription(
          db,
          subscription.id,
          error instanceof Error ? error.message : "endpoint DNS guard failed",
          now,
        );
        result.failed += 1;
        result.disabled += 1;
        continue;
      }
      const response = await withTimeout(
        transport.send({
          subscription: {
            endpoint: subscription.endpoint,
            keys: { p256dh: subscription.p256dh, auth: subscription.auth },
          },
          payload: serialized,
          ttl: options.ttl ?? TTL_DIGEST,
          urgency: options.urgency ?? "normal",
          topic,
          timeoutMs: PUSH_TIMEOUT_MS,
          config,
          ...(resolvedTarget ? { resolvedTarget } : {}),
        }),
        PUSH_TIMEOUT_MS,
      );
      if (response.statusCode >= 200 && response.statusCode < 300) {
        result.sent += 1;
        recordSubscriptionSuccess(db, subscription.id, now);
      } else {
        result.failed += 1;
        if (
          response.statusCode === 404 ||
          response.statusCode === 410 ||
          response.statusCode === 401 ||
          response.statusCode === 403
        ) {
          disableSubscription(db, subscription.id, "brief push rejected", now);
          result.disabled += 1;
        }
      }
    } catch (error) {
      const failure = failureFromError(error);
      result.failed += 1;
      if (
        failure.statusCode === 404 ||
        failure.statusCode === 410 ||
        failure.statusCode === 401 ||
        failure.statusCode === 403
      ) {
        disableSubscription(db, subscription.id, "brief push rejected", now);
        result.disabled += 1;
      }
    }
  }
  return result;
}
