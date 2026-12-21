/**
 * Pluggable external notification transports (ntfy + generic webhook).
 *
 * One normalized `NotificationEvent` and `NotificationAdapter` interface drive
 * both the scheduler delivery ledger (`ntfy`/`webhook` rows alongside
 * `webpush`) and direct user-level sends (digests, Hermes proposal alerts, and
 * Settings "Send test"). Every outbound request re-runs the shared URL guard
 * with DNS resolution at send time, redirects disabled, and a pinned socket
 * lookup so a rebinding answer cannot redirect a request. Secrets
 * (`secret_value`) are only ever placed in outbound auth headers/HMAC
 * signatures; they are never logged or included in error text.
 */
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { BetterDb } from "@morrow/db";
import { toUtcIso } from "@morrow/shared";
import { loadConfig } from "./config.js";
import { deliveryRecipientLostAccess } from "./deliveries.js";
import {
  PUSH_TIMEOUT_MS,
  type PushDeliveryResult,
  type PushSendOptions,
  processDelivery,
} from "./push.js";
import type { ClaimedDelivery } from "./schedulerCore.js";
import {
  UrlGuardError,
  guardUrl,
  pinnedLookupFor,
  resolveGuardedUrl,
  type UrlGuardOptions,
} from "./urlGuard.js";

// ---------------------------------------------------------------------------
// Public event / target / adapter contracts
// ---------------------------------------------------------------------------

export type NotificationEventKind = "reminder" | "digest" | "proposal" | "test";

export interface NotificationEvent {
  kind: NotificationEventKind;
  title: string;
  body: string;
  /** Relative app path, resolved against APP_URL for absolute click links. */
  url: string;
  /** Morrow priority 0-3. */
  priority: number;
  tag?: string;
  deliveryId?: string;
  taskId?: string | null;
}

export type NotificationTargetKind = "ntfy" | "webhook";

export interface NotificationTargetRecord {
  id: string;
  user_id: string;
  kind: string;
  label: string;
  enabled: number;
  privacy_mode: number;
  config_json: string;
  secret_value: string | null;
  fail_count: number;
  last_status: string | null;
  last_error: string | null;
  last_success_at: string | null;
  rev: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface AdapterSendResult {
  status: "sent" | "retry" | "dead" | "skipped";
  statusCode?: number;
  error?: string;
  /** True when this failure crossed the auto-disable threshold. */
  disabled?: boolean;
}

export interface NotificationHttpRequest {
  url: URL;
  method: "POST";
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

export interface NotificationResolvedTarget {
  address: string;
  family: 4 | 6;
}

export interface NotificationHttpResponse {
  statusCode: number;
  headers?: Record<string, string | string[] | undefined>;
  body?: string;
}

export type NotificationHttpTransport = (
  request: NotificationHttpRequest,
  resolved: NotificationResolvedTarget,
) => Promise<NotificationHttpResponse>;

export interface NotificationSendOptions {
  now?: Date;
  appUrl?: string;
  urlOpts?: UrlGuardOptions;
  transport?: NotificationHttpTransport;
  logger?: {
    warn: (obj: Record<string, unknown>, msg?: string) => void;
    info: (obj: Record<string, unknown>, msg?: string) => void;
  };
}

export interface AdapterContext {
  now: Date;
  appUrl: string;
  urlOpts: UrlGuardOptions;
  transport: NotificationHttpTransport;
}

export interface NotificationAdapter {
  readonly kind: NotificationTargetKind;
  validateConfig(
    config: unknown,
    urlOpts?: UrlGuardOptions,
  ): Record<string, unknown>;
  send(
    target: NotificationTargetRecord,
    event: NotificationEvent,
    ctx: AdapterContext,
  ): Promise<AdapterSendResult>;
}

export class NotificationConfigError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "NotificationConfigError";
  }
}

/** Exact-value operator opt-ins matching the HERMES_GATEWAY_ALLOW_* style. */
export function notifyUrlGuardOptions(
  env: NodeJS.ProcessEnv = process.env,
): UrlGuardOptions {
  return {
    allowHttp: env["NOTIFY_ALLOW_HTTP"] === "1",
    allowPrivate: env["NOTIFY_ALLOW_PRIVATE"] === "1",
  };
}

export function notificationUrlGuardHints(
  env: NodeJS.ProcessEnv = process.env,
): { allowHttp: boolean; allowPrivate: boolean } {
  return {
    allowHttp: env["NOTIFY_ALLOW_HTTP"] === "1",
    allowPrivate: env["NOTIFY_ALLOW_PRIVATE"] === "1",
  };
}

function guardErrorMessage(error: UrlGuardError): string {
  switch (error.code) {
    case "invalid_protocol":
      return "URL must use https:// (set NOTIFY_ALLOW_HTTP=1 on the server to allow http:// notification targets).";
    case "private_address":
      return "Private, loopback and LAN targets are blocked (set NOTIFY_ALLOW_PRIVATE=1 on the server for trusted local relays).";
    case "blocked_metadata_url":
      return "Cloud metadata endpoints are never allowed.";
    case "blocked_url":
      return "Reserved/multicast addresses are not allowed.";
    case "url_credentials":
      return "URL must not contain credentials.";
    case "dns_failed":
      return "Host could not be resolved.";
    case "invalid_url":
    default:
      return "URL must be a valid absolute URL.";
  }
}

function guardConfigUrl(raw: unknown, urlOpts: UrlGuardOptions, label: string): URL {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new NotificationConfigError(
      "invalid_config",
      `${label} is required and must be an absolute URL.`,
    );
  }
  try {
    return guardUrl(raw, urlOpts);
  } catch (error) {
    if (error instanceof UrlGuardError) {
      throw new NotificationConfigError(
        `notification_url_${error.code}`,
        guardErrorMessage(error),
      );
    }
    throw error;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// ---------------------------------------------------------------------------
// Privacy content + URL helpers
// ---------------------------------------------------------------------------

const PRIVACY_CONTENT: Record<
  NotificationEventKind,
  { title: string; body: string }
> = {
  reminder: {
    title: "Reminder due in Morrow",
    body: "Open Morrow to see the details.",
  },
  digest: {
    title: "Your Morrow brief is ready",
    body: "Open Morrow to read your brief.",
  },
  proposal: {
    title: "Hermes proposal waiting",
    body: "Open Morrow to review it.",
  },
  test: {
    title: "Morrow test notification",
    body: "External notifications are working.",
  },
};

export function eventContent(
  event: NotificationEvent,
  privacyMode: boolean,
): { title: string; body: string; url: string; taskId: string | null } {
  if (!privacyMode) {
    return {
      title: event.title,
      body: event.body,
      url: event.url,
      taskId: event.taskId ?? null,
    };
  }
  const fixed = PRIVACY_CONTENT[event.kind] ?? PRIVACY_CONTENT.test;
  return { ...fixed, url: "/today", taskId: null };
}

function safeRelativePath(value: unknown): string {
  if (typeof value !== "string" || value === "") return "/today";
  if (/[\u0000-\u001f\u007f]/.test(value)) return "/today";
  if (value.includes("\\")) return "/today";
  if (!value.startsWith("/") || value.startsWith("//")) return "/today";
  try {
    const base = "https://morrow.invalid";
    const resolved = new URL(value, base);
    if (resolved.origin !== base) return "/today";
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
    return normalized.startsWith("/") ? normalized.slice(0, 512) : "/today";
  } catch {
    return "/today";
  }
}

export function absoluteEventUrl(appUrl: string, rawPath: string): string {
  let base: URL;
  try {
    base = new URL(appUrl);
  } catch {
    base = new URL("http://localhost");
  }
  try {
    const resolved = new URL(safeRelativePath(rawPath), base);
    if (resolved.origin !== base.origin) return `${base.origin}/today`;
    return resolved.toString();
  } catch {
    return `${base.origin}/today`;
  }
}

function privacySafeUrl(appUrl: string, privacyMode: boolean, rawPath: string): string {
  return privacyMode ? absoluteEventUrl(appUrl, "/today") : absoluteEventUrl(appUrl, rawPath);
}

function clampEventPriority(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 1;
  return Math.max(0, Math.min(3, n));
}

function ntfyPriorityFor(configPriority: unknown, eventPriority: number): number {
  if (
    typeof configPriority === "number" &&
    Number.isInteger(configPriority) &&
    configPriority >= 1 &&
    configPriority <= 5
  ) {
    return configPriority;
  }
  return Math.min(5, Math.max(1, clampEventPriority(eventPriority) + 2));
}

export function redactNotificationError(
  message: string,
  secret?: string | null,
): string {
  let safe = message.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
  if (secret && secret.length > 0) {
    safe = safe.split(secret).join("[REDACTED]");
  }
  safe = safe.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return (safe || "notification send failed").slice(0, 300);
}

function parseTargetConfigJson(target: NotificationTargetRecord): unknown {
  try {
    return JSON.parse(target.config_json);
  } catch {
    throw new NotificationConfigError("invalid_config", "Target config is not valid JSON.");
  }
}

// ---------------------------------------------------------------------------
// Transport (node:http/https, no redirect following, pinned DNS lookup)
// ---------------------------------------------------------------------------

export const pinnedNotificationTransport: NotificationHttpTransport = async (
  request,
  resolved,
) => {
  const isHttps = request.url.protocol === "https:";
  const hostname = request.url.hostname.replace(/^\[|\]$/g, "");
  const agent = isHttps
    ? new https.Agent({
        lookup: pinnedLookupFor(resolved.address),
        servername: hostname,
        keepAlive: false,
      })
    : new http.Agent({
        lookup: pinnedLookupFor(resolved.address),
        keepAlive: false,
      });
  const transport = isHttps ? https : http;
  const headers: Record<string, string> = {
    ...request.headers,
    "content-length": String(Buffer.byteLength(request.body, "utf8")),
  };
  return await new Promise<NotificationHttpResponse>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      agent.destroy();
      try {
        fn();
      } catch (error) {
        reject(error);
      }
    };
    const req = transport.request(
      {
        protocol: request.url.protocol,
        hostname,
        port: request.url.port || (isHttps ? 443 : 80),
        path: `${request.url.pathname}${request.url.search}`,
        method: request.method,
        headers,
        agent,
        timeout: request.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          if (bytes >= 16_384) return;
          const slice = chunk.length > 16_384 - bytes ? chunk.subarray(0, 16_384 - bytes) : chunk;
          chunks.push(slice);
          bytes += slice.length;
        });
        res.on("end", () => {
          finish(() =>
            resolve({
              statusCode: res.statusCode ?? 0,
              headers: res.headers as Record<string, string | string[] | undefined>,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        });
        res.on("error", (error) => finish(() => reject(error)));
      },
    );
    req.on("timeout", () => {
      const error = new Error(
        `notification target timed out after ${request.timeoutMs}ms`,
      ) as Error & { code?: string };
      error.code = "ETIMEDOUT";
      req.destroy(error);
    });
    req.on("error", (error) => finish(() => reject(error)));
    req.end(request.body);
  });
};

// ---------------------------------------------------------------------------
// Shared JSON send helper
// ---------------------------------------------------------------------------

async function sendJsonToTarget(
  adapterKind: NotificationTargetKind,
  configUrl: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  target: NotificationTargetRecord,
  ctx: AdapterContext,
): Promise<AdapterSendResult> {
  const urlOpts = ctx.urlOpts;
  let resolved: Awaited<ReturnType<typeof resolveGuardedUrl>>;
  try {
    resolved = await resolveGuardedUrl(configUrl, urlOpts);
  } catch (error) {
    if (error instanceof UrlGuardError) {
      return {
        status: error.code === "dns_failed" ? "retry" : "dead",
        error: redactNotificationError(
          guardErrorMessage(error),
          target.secret_value,
        ),
      };
    }
    return {
      status: "retry",
      error: redactNotificationError(
        error instanceof Error ? error.message : "URL guard failed",
        target.secret_value,
      ),
    };
  }
  const body = JSON.stringify(payload);
  try {
    const response = await ctx.transport(
      {
        url: resolved.url,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Morrow/1.1",
          ...headers,
        },
        body,
        timeoutMs: PUSH_TIMEOUT_MS,
      },
      { address: resolved.address, family: resolved.family },
    );
    const statusCode = response.statusCode;
    if (statusCode >= 200 && statusCode < 300) {
      return { status: "sent", statusCode };
    }
    const retryable =
      statusCode === 0 ||
      statusCode === 408 ||
      statusCode === 429 ||
      statusCode >= 500;
    return {
      status: retryable ? "retry" : "dead",
      statusCode: statusCode > 0 ? statusCode : undefined,
      error: redactNotificationError(
        `${adapterKind} responded ${statusCode}`,
        target.secret_value,
      ),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "notification send failed";
    return {
      status: "retry",
      statusCode:
        typeof (error as { statusCode?: unknown } | null)?.statusCode === "number"
          ? ((error as { statusCode: number }).statusCode)
          : undefined,
      error: redactNotificationError(message, target.secret_value),
    };
  }
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

const NTFY_TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/;

function validateNtfyConfig(
  config: unknown,
  urlOpts: UrlGuardOptions = notifyUrlGuardOptions(),
): Record<string, unknown> {
  const raw = asRecord(config);
  const baseUrl = guardConfigUrl(raw["baseUrl"], urlOpts, "Server URL");
  if (baseUrl.search || baseUrl.hash) {
    throw new NotificationConfigError(
      "notification_url_invalid",
      "ntfy server URL must not include a query string or fragment.",
    );
  }
  const normalizedBase = baseUrl
    .toString()
    .replace(/\/+$/, "");
  const topicRaw = raw["topic"];
  const topic = typeof topicRaw === "string" ? topicRaw.trim() : "";
  if (!NTFY_TOPIC_RE.test(topic)) {
    throw new NotificationConfigError(
      "invalid_config",
      "ntfy topic must be 1-64 letters, digits, '_' or '-'.",
    );
  }
  const priorityRaw = raw["priority"] ?? raw["defaultPriority"];
  let priority: number | undefined;
  if (priorityRaw !== undefined && priorityRaw !== null) {
    if (
      typeof priorityRaw !== "number" ||
      !Number.isInteger(priorityRaw) ||
      priorityRaw < 1 ||
      priorityRaw > 5
    ) {
      throw new NotificationConfigError(
        "invalid_config",
        "ntfy priority must be an integer from 1 to 5.",
      );
    }
    priority = priorityRaw;
  }
  return {
    baseUrl: normalizedBase,
    topic,
    ...(priority !== undefined ? { priority } : {}),
  };
}

const ntfyAdapter: NotificationAdapter = {
  kind: "ntfy",
  validateConfig: validateNtfyConfig,
  async send(target, event, ctx) {
    let config: Record<string, unknown>;
    try {
      config = validateNtfyConfig(parseTargetConfigJson(target), ctx.urlOpts);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Invalid ntfy config";
      return {
        status: "dead",
        error: redactNotificationError(message, target.secret_value),
      };
    }
    const privacy = target.privacy_mode === 1;
    const content = eventContent(event, privacy);
    const payload: Record<string, unknown> = {
      topic: config["topic"],
      title: content.title,
      message: content.body,
      priority: ntfyPriorityFor(config["priority"], event.priority),
      click: privacySafeUrl(ctx.appUrl, privacy, content.url),
      markdown: false,
    };
    if (event.tag) payload["tags"] = [event.tag];
    const headers: Record<string, string> = {};
    if (target.secret_value) {
      headers["authorization"] = `Bearer ${target.secret_value}`;
    }
    return await sendJsonToTarget(
      "ntfy",
      String(config["baseUrl"]),
      headers,
      payload,
      target,
      ctx,
    );
  },
};

function validateWebhookConfig(
  config: unknown,
  urlOpts: UrlGuardOptions = notifyUrlGuardOptions(),
): Record<string, unknown> {
  const raw = asRecord(config);
  const url = guardConfigUrl(raw["url"], urlOpts, "Target URL");
  if (url.hash) {
    throw new NotificationConfigError(
      "notification_url_invalid",
      "Webhook URL must not include a fragment.",
    );
  }
  const authModeRaw = raw["authMode"];
  if (
    authModeRaw !== undefined &&
    authModeRaw !== "none" &&
    authModeRaw !== "bearer" &&
    authModeRaw !== "hmac"
  ) {
    throw new NotificationConfigError(
      "invalid_config",
      'Webhook authMode must be "none", "bearer", or "hmac".',
    );
  }
  const formatRaw = raw["format"];
  if (formatRaw !== undefined && formatRaw !== "generic") {
    throw new NotificationConfigError(
      "invalid_config",
      'Webhook format must be "generic".',
    );
  }
  return {
    url: url.toString(),
    ...(authModeRaw ? { authMode: authModeRaw } : {}),
    ...(formatRaw ? { format: formatRaw } : {}),
  };
}

const webhookAdapter: NotificationAdapter = {
  kind: "webhook",
  validateConfig: validateWebhookConfig,
  async send(target, event, ctx) {
    let config: Record<string, unknown>;
    try {
      config = validateWebhookConfig(parseTargetConfigJson(target), ctx.urlOpts);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Invalid webhook config";
      return {
        status: "dead",
        error: redactNotificationError(message, target.secret_value),
      };
    }
    const privacy = target.privacy_mode === 1;
    const content = eventContent(event, privacy);
    const priority = clampEventPriority(event.priority);
    const payload: Record<string, unknown> = {
      event: event.kind,
      title: content.title,
      body: content.body,
      url: privacySafeUrl(ctx.appUrl, privacy, content.url),
      priority,
      tag: event.tag ?? null,
      deliveryId: event.deliveryId ?? null,
      taskId: content.taskId,
      sentAt: ctx.now.toISOString(),
    };
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {};
    const secret = target.secret_value ?? "";
    const authMode =
      typeof config["authMode"] === "string"
        ? config["authMode"]
        : secret
          ? "hmac"
          : "none";
    if (authMode === "bearer") {
      if (!secret) {
        return {
          status: "dead",
          error: "webhook bearer secret is missing",
        };
      }
      headers["authorization"] = `Bearer ${secret}`;
    } else if (authMode === "hmac") {
      if (!secret) {
        return {
          status: "dead",
          error: "webhook HMAC secret is missing",
        };
      }
      headers["x-morrow-signature"] = `sha256=${crypto
        .createHmac("sha256", secret)
        .update(body, "utf8")
        .digest("hex")}`;
    }
    // Send the already-serialized body so the HMAC signature covers exactly
    // the bytes on the wire.
    const urlOpts = ctx.urlOpts;
    let resolved: Awaited<ReturnType<typeof resolveGuardedUrl>>;
    try {
      resolved = await resolveGuardedUrl(String(config["url"]), urlOpts);
    } catch (error) {
      if (error instanceof UrlGuardError) {
        return {
          status: error.code === "dns_failed" ? "retry" : "dead",
          error: redactNotificationError(
            guardErrorMessage(error),
            target.secret_value,
          ),
        };
      }
      return {
        status: "retry",
        error: redactNotificationError(
          error instanceof Error ? error.message : "URL guard failed",
          target.secret_value,
        ),
      };
    }
    try {
      const response = await ctx.transport(
        {
          url: resolved.url,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "Morrow/1.1",
            ...headers,
          },
          body,
          timeoutMs: PUSH_TIMEOUT_MS,
        },
        { address: resolved.address, family: resolved.family },
      );
      const statusCode = response.statusCode;
      if (statusCode >= 200 && statusCode < 300) {
        return { status: "sent", statusCode };
      }
      const retryable =
        statusCode === 0 ||
        statusCode === 408 ||
        statusCode === 429 ||
        statusCode >= 500;
      return {
        status: retryable ? "retry" : "dead",
        statusCode: statusCode > 0 ? statusCode : undefined,
        error: redactNotificationError(
          `webhook responded ${statusCode}`,
          target.secret_value,
        ),
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "notification send failed";
      return {
        status: "retry",
        error: redactNotificationError(message, target.secret_value),
      };
    }
  },
};

export const NOTIFICATION_ADAPTERS: Record<
  NotificationTargetKind,
  NotificationAdapter
> = {
  ntfy: ntfyAdapter,
  webhook: webhookAdapter,
};

export function getNotificationAdapter(
  kind: string,
): NotificationAdapter | null {
  return kind === "ntfy" || kind === "webhook"
    ? NOTIFICATION_ADAPTERS[kind]
    : null;
}

export function validateNotificationConfig(
  kind: string,
  config: unknown,
  urlOpts: UrlGuardOptions = notifyUrlGuardOptions(),
): Record<string, unknown> {
  const adapter = getNotificationAdapter(kind);
  if (!adapter) {
    throw new NotificationConfigError(
      "invalid_config",
      'Notification kind must be "ntfy" or "webhook".',
    );
  }
  return adapter.validateConfig(config, urlOpts);
}

// ---------------------------------------------------------------------------
// Context / target health / send wrappers
// ---------------------------------------------------------------------------

function adapterContext(
  options: NotificationSendOptions,
  now: Date,
): AdapterContext {
  let appUrl = options.appUrl;
  if (!appUrl) {
    try {
      appUrl = loadConfig().appUrl;
    } catch {
      appUrl = process.env["APP_URL"] ?? "http://localhost:3000";
    }
  }
  return {
    now,
    appUrl,
    urlOpts: options.urlOpts ?? notifyUrlGuardOptions(),
    transport: options.transport ?? pinnedNotificationTransport,
  };
}

function recordTargetSuccess(
  db: BetterDb,
  targetId: string,
  now: Date,
): void {
  if (!targetId) return;
  const nowIso = toUtcIso(now);
  try {
    db.prepare(
      `UPDATE notification_targets
          SET fail_count = 0,
              last_success_at = ?,
              last_status = 'sent',
              last_error = NULL,
              updated_at = ?,
              rev = rev + 1
        WHERE id = ?`,
    ).run(nowIso, nowIso, targetId);
  } catch {
    // Target health bookkeeping is best-effort.
  }
}

const TARGET_DISABLE_THRESHOLD = 10;

function recordTargetFailure(
  db: BetterDb,
  target: NotificationTargetRecord,
  result: AdapterSendResult,
  now: Date,
): boolean {
  if (!target.id) return false;
  const nowIso = toUtcIso(now);
  const status = result.statusCode
    ? String(result.statusCode)
    : result.status;
  const error = redactNotificationError(
    result.error ?? "notification send failed",
    target.secret_value,
  );
  try {
    const info = db
      .prepare(
        `UPDATE notification_targets
            SET fail_count = fail_count + 1,
                last_status = ?,
                last_error = ?,
                updated_at = ?,
                enabled = CASE WHEN fail_count + 1 >= ? THEN 0 ELSE enabled END,
                rev = rev + 1
          WHERE id = ?`,
      )
      .run(status, error, nowIso, TARGET_DISABLE_THRESHOLD, target.id);
    if (Number(info.changes) === 0) return false;
    const row = db
      .prepare("SELECT enabled, fail_count FROM notification_targets WHERE id = ?")
      .get(target.id) as { enabled: number; fail_count: number } | undefined;
    return Boolean(
      row &&
        row.enabled === 0 &&
        target.enabled !== 0 &&
        row.fail_count >= TARGET_DISABLE_THRESHOLD,
    );
  } catch {
    return false;
  }
}

/**
 * Send one event to one target and record its health. Never throws; the
 * returned result is safe to surface to the API (errors are redacted).
 */
export async function sendNotificationToTarget(
  db: BetterDb,
  target: NotificationTargetRecord,
  event: NotificationEvent,
  options: NotificationSendOptions = {},
): Promise<AdapterSendResult> {
  const now = options.now ?? new Date();
  const adapter = getNotificationAdapter(target.kind);
  if (!adapter) {
    return { status: "skipped", error: "unsupported notification channel" };
  }
  let result: AdapterSendResult;
  try {
    result = await adapter.send(target, event, adapterContext(options, now));
  } catch (error) {
    result = {
      status: "retry",
      error: redactNotificationError(
        error instanceof Error ? error.message : "notification send failed",
        target.secret_value,
      ),
    };
  }
  if (result.status === "sent") {
    recordTargetSuccess(db, target.id, now);
    return result;
  }
  if (result.status === "retry" || result.status === "dead") {
    const disabled = recordTargetFailure(db, target, result, now);
    return disabled ? { ...result, disabled: true } : result;
  }
  if (result.status === "skipped") {
    return result;
  }
  return result;
}

export interface DirectNotificationResult {
  sent: number;
  failed: number;
  disabled: number;
  skipped: boolean;
}

function emptyDirectResult(skipped: boolean): DirectNotificationResult {
  return { sent: 0, failed: 0, disabled: 0, skipped };
}

/**
 * Send an event to every enabled external target for one user. Never throws;
 * returns `skipped: true` when no target existed (or every target was skipped)
 * so callers can distinguish an unconfigured channel from a failure.
 */
export async function sendDirectNotificationTargets(
  db: BetterDb,
  userId: string,
  event: NotificationEvent,
  options: NotificationSendOptions = {},
): Promise<DirectNotificationResult> {
  if (!userId) return emptyDirectResult(true);
  let targets: NotificationTargetRecord[];
  try {
    targets = db
      .prepare(
        `SELECT * FROM notification_targets
          WHERE user_id = ? AND enabled = 1 AND deleted_at IS NULL
          ORDER BY created_at ASC, id ASC`,
      )
      .all(userId) as NotificationTargetRecord[];
  } catch {
    return emptyDirectResult(true);
  }
  if (targets.length === 0) return emptyDirectResult(true);
  const result = emptyDirectResult(false);
  let attempted = 0;
  for (const target of targets) {
    const outcome = await sendNotificationToTarget(db, target, event, options);
    if (outcome.status === "sent") {
      attempted += 1;
      result.sent += 1;
    } else if (outcome.status === "retry" || outcome.status === "dead") {
      attempted += 1;
      result.failed += 1;
      if (outcome.disabled) result.disabled += 1;
    }
  }
  result.skipped = attempted === 0;
  return result;
}

export async function testNotificationTarget(
  db: BetterDb,
  target: NotificationTargetRecord,
  options: NotificationSendOptions = {},
): Promise<AdapterSendResult> {
  return await sendNotificationToTarget(
    db,
    target,
    {
      kind: "test",
      title: "Morrow test notification",
      body: "External notifications are working.",
      url: "/today",
      priority: 1,
      taskId: null,
    },
    options,
  );
}

// ---------------------------------------------------------------------------
// Scheduler delivery processing for ntfy/webhook rows
// ---------------------------------------------------------------------------

interface NotificationDeliveryContext {
  delivery: {
    id: string;
    task_id: string;
    occurrence_key: string;
    kind: "reminder" | "digest" | "test";
    channel: string;
    subscription_id: string;
    attempts: number;
  };
  task: {
    id: string;
    title: string;
    status: string;
    priority: number;
    all_day: number;
    missed_count: number;
    deleted_at: string | null;
  };
}

function loadNotificationDeliveryContext(
  db: BetterDb,
  deliveryId: string,
): NotificationDeliveryContext | null {
  const row = db
    .prepare(
      `SELECT d.id, d.task_id, d.occurrence_key, d.kind, d.channel,
              d.subscription_id, d.attempts,
              t.title AS task_title, t.status AS task_status,
              t.priority AS task_priority, t.all_day AS task_all_day,
              t.missed_count AS task_missed_count,
              t.deleted_at AS task_deleted_at
         FROM deliveries d
         JOIN tasks t ON t.id = d.task_id
        WHERE d.id = ?`,
    )
    .get(deliveryId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    delivery: {
      id: String(row["id"]),
      task_id: String(row["task_id"]),
      occurrence_key: String(row["occurrence_key"]),
      kind: row["kind"] as NotificationDeliveryContext["delivery"]["kind"],
      channel: String(row["channel"]),
      subscription_id: String(row["subscription_id"] ?? ""),
      attempts: Number(row["attempts"] ?? 0),
    },
    task: {
      id: String(row["task_id"]),
      title: String(row["task_title"] ?? "Reminder"),
      status: String(row["task_status"] ?? "open"),
      priority: Number(row["task_priority"] ?? 0),
      all_day: Number(row["task_all_day"] ?? 0),
      missed_count: Number(row["task_missed_count"] ?? 0),
      deleted_at: (row["task_deleted_at"] as string | null) ?? null,
    },
  };
}

function updateNotificationDeliveryState(
  db: BetterDb,
  delivery: { id: string; claim_token?: string | null },
  claimToken: string | null,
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
      claimToken,
    );
  return Number(info.changes) === 1;
}

function markNotificationDeliverySent(
  db: BetterDb,
  deliveryId: string,
  claimToken: string | null,
  now: Date,
): boolean {
  const nowIso = toUtcIso(now);
  const info = db
    .prepare(
      `UPDATE deliveries
          SET status = 'sent', sent_at = ?, lease_until = NULL,
              claim_token = NULL, last_status = 'sent', last_error = NULL,
              updated_at = ?, rev = rev + 1
        WHERE id = ? AND claim_token = ? AND status = 'sending'`,
    )
    .run(nowIso, nowIso, deliveryId, claimToken);
  return Number(info.changes) === 1;
}

function notificationBackoffMs(attempts: number): number {
  return Math.min(60 * 60 * 1000, 30_000 * 2 ** Math.max(0, attempts - 1));
}

function eventForNotificationDelivery(
  context: NotificationDeliveryContext,
): NotificationEvent {
  const { delivery, task } = context;
  if (delivery.kind === "digest") {
    const missed = Math.max(1, task.missed_count);
    return {
      kind: "digest",
      title: `${missed} ${missed === 1 ? "reminder" : "reminders"} while you were away`,
      body: task.title,
      url: `/tasks/${encodeURIComponent(task.id)}`,
      priority: Math.min(3, Math.max(0, task.priority)),
      deliveryId: delivery.id,
      taskId: task.id,
    };
  }
  return {
    kind: "reminder",
    title: task.title,
    body: task.all_day === 1 ? "All-day reminder" : "Reminder due now",
    url: `/tasks/${encodeURIComponent(task.id)}`,
    priority: Math.min(3, Math.max(0, task.priority)),
    deliveryId: delivery.id,
    taskId: task.id,
  };
}

/**
 * Send one claimed ntfy/webhook delivery with the same claim-token CAS,
 * retry/backoff and dead-letter semantics as the Web Push sender.
 */
export async function processClaimedNotificationDelivery(
  db: BetterDb,
  claimed: ClaimedDelivery,
  options: NotificationSendOptions = {},
): Promise<PushDeliveryResult> {
  const now = options.now ?? new Date();
  const claimToken = claimed.claim_token ?? null;
  if (claimed.channel !== "ntfy" && claimed.channel !== "webhook") {
    return {
      id: claimed.id,
      status: "skipped",
      error: "unsupported delivery channel",
    };
  }
  const context = loadNotificationDeliveryContext(db, claimed.id);
  if (!context) {
    return { id: claimed.id, status: "skipped", error: "delivery row missing" };
  }
  if (context.task.deleted_at || context.task.status !== "open") {
    updateNotificationDeliveryState(db, claimed, claimToken, {
      status: "skipped",
      nextAttemptAt: null,
      error: "task no longer open",
      now,
    });
    return { id: claimed.id, status: "skipped", error: "task no longer open" };
  }
  const target = db
    .prepare(
      `SELECT * FROM notification_targets
        WHERE id = ? AND deleted_at IS NULL`,
    )
    .get(claimed.subscription_id) as NotificationTargetRecord | undefined;
  if (!target || target.enabled !== 1) {
    const error = "notification target missing or disabled";
    updateNotificationDeliveryState(db, claimed, claimToken, {
      status: "dead",
      nextAttemptAt: null,
      error,
      now,
    });
    return { id: claimed.id, status: "dead", error };
  }
  // Last-line send-time access re-check: moving a task to a private list after
  // enqueue must never publish to a former recipient's external topic/webhook.
  if (
    deliveryRecipientLostAccess(db, {
      channel: claimed.channel,
      subscription_id: claimed.subscription_id,
      task_id: claimed.task_id,
    })
  ) {
    const error = "recipient no longer has task access";
    updateNotificationDeliveryState(db, claimed, claimToken, {
      status: "skipped",
      nextAttemptAt: null,
      error,
      now,
    });
    return { id: claimed.id, status: "skipped", error };
  }

  const event = eventForNotificationDelivery(context);
  const result = await sendNotificationToTarget(db, target, event, {
    ...options,
    now,
  });

  if (result.status === "sent") {
    const updated = markNotificationDeliverySent(
      db,
      claimed.id,
      claimToken,
      now,
    );
    if (!updated) {
      return {
        id: claimed.id,
        status: "stale",
        statusCode: result.statusCode,
        error: "claim token no longer current",
      };
    }
    return {
      id: claimed.id,
      status: "sent",
      statusCode: result.statusCode,
    };
  }
  if (result.status === "skipped") {
    const error = result.error ?? "notification skipped";
    updateNotificationDeliveryState(db, claimed, claimToken, {
      status: "skipped",
      nextAttemptAt: null,
      statusCode: result.statusCode,
      error,
      now,
    });
    return { id: claimed.id, status: "skipped", error };
  }
  if (result.status === "dead") {
    const error = result.error ?? "notification failed permanently";
    updateNotificationDeliveryState(db, claimed, claimToken, {
      status: "dead",
      nextAttemptAt: null,
      statusCode: result.statusCode,
      error,
      now,
    });
    return {
      id: claimed.id,
      status: "dead",
      statusCode: result.statusCode,
      error,
    };
  }
  // retry
  const attempts = Math.max(1, claimed.attempts);
  if (attempts >= 5) {
    const error = `five failed attempts: ${result.error ?? "notification failed"}`.slice(
      0,
      300,
    );
    updateNotificationDeliveryState(db, claimed, claimToken, {
      status: "dead",
      nextAttemptAt: null,
      statusCode: result.statusCode,
      error,
      now,
    });
    return {
      id: claimed.id,
      status: "dead",
      statusCode: result.statusCode,
      error: "five failed attempts",
    };
  }
  const retryAt = toUtcIso(
    new Date(now.getTime() + notificationBackoffMs(attempts)),
  );
  const error = result.error ?? "notification failed";
  updateNotificationDeliveryState(db, claimed, claimToken, {
    status: "retry",
    nextAttemptAt: retryAt,
    statusCode: result.statusCode,
    error,
    now,
  });
  return {
    id: claimed.id,
    status: "retry",
    statusCode: result.statusCode,
    error,
    retryAt,
  };
}

/**
 * Unified claimed-delivery sender used by the scheduler tick: Web Push rows
 * keep their existing sender untouched, while ntfy/webhook rows dispatch
 * through the adapter pipeline with the same bounded concurrency.
 */
export async function sendClaimedDeliveriesUnified(
  db: BetterDb,
  claimed: ClaimedDelivery[],
  options: PushSendOptions & { now?: Date } = {},
): Promise<PushDeliveryResult[]> {
  const results: PushDeliveryResult[] = [];
  let nextIndex = 0;
  const workers = Math.min(5, Math.max(1, claimed.length));
  const notificationOptions: NotificationSendOptions = {
    ...(options.notification ?? {}),
    now: options.now ?? options.notification?.now ?? new Date(),
    ...(options.logger ? { logger: options.logger } : {}),
  };
  async function worker(): Promise<void> {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= claimed.length) return;
      const delivery = claimed[index]!;
      try {
        if (
          delivery.channel === "ntfy" ||
          delivery.channel === "webhook"
        ) {
          results.push(
            await processClaimedNotificationDelivery(
              db,
              delivery,
              notificationOptions,
            ),
          );
        } else {
          results.push(await processDelivery(db, delivery, options));
        }
      } catch (error) {
        results.push({
          id: delivery.id,
          status: "retry",
          error:
            error instanceof Error ? error.message.slice(0, 300) : "send error",
        });
        options.logger?.warn(
          {
            deliveryId: delivery.id,
            err: error instanceof Error ? error.message : String(error),
          },
          "notification delivery failed unexpectedly",
        );
      }
    }
  }
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}
