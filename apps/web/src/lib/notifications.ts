/**
 * External notification channels (ntfy / generic webhook).
 *
 * Each authenticated account manages its own targets: owner and members alike.
 * Secrets are write-only — the server never returns them, normalization drops
 * any stray secret field defensively, and the UI only shows `hasSecret`.
 * Targets work on plain HTTP/HTTPS without Web Push or a secure browser context.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { apiErrorMessage, apiFetch } from "@/api";

export type NotificationTargetKind = "ntfy" | "webhook";
export type WebhookAuthMode = "none" | "bearer" | "hmac";
export type NotificationTestStatus = "sent" | "retry" | "dead" | "skipped";

export interface NotificationTargetConfig {
  /** ntfy target: base server URL (e.g. https://ntfy.sh or http://ntfy:80). */
  baseUrl?: string;
  /** ntfy topic. */
  topic?: string;
  /** ntfy priority integer 1–5 (UI default 3). */
  priority?: number;
  /** webhook target: absolute URL receiving the JSON POST. */
  url?: string;
  /** webhook auth mode: none, bearer token, or HMAC-SHA256 signature. */
  authMode?: WebhookAuthMode;
  /** Optional webhook payload format when the server supports presets. */
  format?: string;
}

export interface NotificationTarget {
  id: string;
  kind: NotificationTargetKind;
  label: string;
  enabled: boolean;
  privacyMode: boolean;
  config: NotificationTargetConfig;
  /** Write-only secret is stored; the value itself is never returned. */
  hasSecret: boolean;
  failCount: number;
  lastStatus: string | null;
  lastError: string | null;
  lastSuccessAt: string | null;
  rev: number;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationTargetCapabilities {
  allowHttp: boolean;
  allowPrivate: boolean;
}

export interface NotificationTargetsResponse {
  targets: NotificationTarget[];
  capabilities: NotificationTargetCapabilities;
}

export interface CreateNotificationTargetInput {
  kind: NotificationTargetKind;
  label: string;
  enabled?: boolean;
  privacyMode?: boolean;
  config: NotificationTargetConfig;
  /** Write-only; never echoed by the server. */
  secret?: string;
}

export interface UpdateNotificationTargetInput {
  label?: string;
  enabled?: boolean;
  privacyMode?: boolean;
  config?: NotificationTargetConfig;
  /** Write-only replacement secret. */
  secret?: string;
  /** Explicitly remove the stored secret. */
  clearSecret?: boolean;
  rev?: number;
}

export interface UpdateNotificationTargetVariables {
  id: string;
  patch: UpdateNotificationTargetInput;
}

export interface TestNotificationTargetResult {
  ok: boolean;
  status: NotificationTestStatus;
  statusCode?: number;
  error?: string;
  target: NotificationTarget;
}

export const NOTIFY_URL_ALLOW_HINT =
  "Set NOTIFY_ALLOW_HTTP=1 / NOTIFY_ALLOW_PRIVATE=1 on the server for trusted LAN relays.";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function unwrapRecord(raw: unknown): Record<string, unknown> {
  const row = asRecord(raw);
  const nested = row["data"];
  if (
    nested &&
    typeof nested === "object" &&
    !Array.isArray(nested) &&
    !("id" in row) &&
    !("target" in row) &&
    !("targets" in row)
  ) {
    return nested as Record<string, unknown>;
  }
  return row;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") return value;
  }
  return undefined;
}

function nullableString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string") return value;
    if (value === null) return null;
  }
  return null;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function asBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

export function normalizeNotificationTargetConfig(
  raw: unknown,
): NotificationTargetConfig {
  let row: Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      row = asRecord(JSON.parse(raw) as unknown);
    } catch {
      row = {};
    }
  } else {
    row = unwrapRecord(raw);
  }
  const config: NotificationTargetConfig = {};
  const baseUrl = firstString(row["baseUrl"], row["base_url"]);
  if (baseUrl !== undefined) config.baseUrl = baseUrl;
  const topic = firstString(row["topic"]);
  if (topic !== undefined) config.topic = topic;
  const priority = firstNumber(
    row["priority"],
    row["defaultPriority"],
    row["default_priority"],
  );
  if (priority !== undefined) config.priority = priority;
  const url = firstString(row["url"]);
  if (url !== undefined) config.url = url;
  const authMode = firstString(row["authMode"], row["auth_mode"]);
  if (authMode === "none" || authMode === "bearer" || authMode === "hmac") {
    config.authMode = authMode;
  }
  const format = firstString(row["format"]);
  if (format !== undefined) config.format = format;
  return config;
}

/**
 * Explicit field mapping: unknown extra fields (including a stray `secret` /
 * `secret_value` from a broken server) are dropped and never reach the UI.
 */
export function normalizeNotificationTarget(raw: unknown): NotificationTarget {
  const outer = unwrapRecord(raw);
  const row =
    outer["target"] &&
    typeof outer["target"] === "object" &&
    !Array.isArray(outer["target"])
      ? asRecord(outer["target"])
      : outer;
  const kind: NotificationTargetKind =
    row["kind"] === "webhook" ? "webhook" : "ntfy";
  return {
    id: String(row["id"] ?? ""),
    kind,
    label: String(row["label"] ?? ""),
    enabled:
      row["enabled"] === undefined ? true : asBoolean(row["enabled"]),
    privacyMode: asBoolean(row["privacyMode"] ?? row["privacy_mode"]),
    config: normalizeNotificationTargetConfig(
      row["config"] ?? row["configJson"] ?? row["config_json"],
    ),
    hasSecret: asBoolean(
      row["hasSecret"] ??
        row["has_secret"] ??
        row["secretConfigured"] ??
        row["secret_configured"],
    ),
    failCount: Math.max(0, firstNumber(row["failCount"], row["fail_count"]) ?? 0),
    lastStatus: nullableString(row["lastStatus"], row["last_status"]),
    lastError: nullableString(row["lastError"], row["last_error"]),
    lastSuccessAt: nullableString(
      row["lastSuccessAt"],
      row["last_success_at"],
    ),
    rev: firstNumber(row["rev"]) ?? 1,
    createdAt: firstString(row["createdAt"], row["created_at"]) ?? "",
    updatedAt: firstString(row["updatedAt"], row["updated_at"]) ?? "",
  };
}

export function normalizeNotificationTargetsResponse(
  raw: unknown,
): NotificationTargetsResponse {
  const row = unwrapRecord(raw);
  const items = Array.isArray(row["targets"])
    ? row["targets"]
    : Array.isArray(row["items"])
      ? row["items"]
      : [];
  const caps = asRecord(row["capabilities"] ?? row["capability"] ?? row);
  return {
    targets: items.map(normalizeNotificationTarget),
    capabilities: {
      allowHttp: asBoolean(caps["allowHttp"] ?? caps["allow_http"]),
      allowPrivate: asBoolean(caps["allowPrivate"] ?? caps["allow_private"]),
    },
  };
}

export function normalizeTestNotificationTargetResult(
  raw: unknown,
): TestNotificationTargetResult {
  const row = unwrapRecord(raw);
  const rawStatus = firstString(row["status"]);
  const status: NotificationTestStatus =
    rawStatus === "sent" ||
    rawStatus === "retry" ||
    rawStatus === "skipped"
      ? rawStatus
      : "dead";
  const okRaw = row["ok"];
  const statusCode = firstNumber(row["statusCode"], row["status_code"]);
  const error = nullableString(row["error"], row["detail"]);
  const target = normalizeNotificationTarget(
    row["target"] !== undefined ? row["target"] : row,
  );
  return {
    ok: typeof okRaw === "boolean" ? okRaw : status === "sent",
    status,
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(error !== null ? { error } : {}),
    target,
  };
}

export const notificationTargetsApi = {
  async list(): Promise<NotificationTargetsResponse> {
    const raw = await apiFetch<unknown>("/notification-targets", {
      method: "GET",
    });
    return normalizeNotificationTargetsResponse(raw);
  },

  async create(input: CreateNotificationTargetInput): Promise<NotificationTarget> {
    const raw = await apiFetch<unknown>("/notification-targets", {
      method: "POST",
      body: input,
    });
    return normalizeNotificationTarget(raw);
  },

  async update(
    id: string,
    patch: UpdateNotificationTargetInput,
  ): Promise<NotificationTarget> {
    const raw = await apiFetch<unknown>(
      `/notification-targets/${encodeURIComponent(id)}`,
      { method: "PATCH", body: patch },
    );
    return normalizeNotificationTarget(raw);
  },

  async remove(id: string): Promise<{ deleted: boolean; id: string }> {
    const raw = await apiFetch<{ deleted?: unknown; id?: unknown }>(
      `/notification-targets/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
    return {
      deleted: raw?.deleted === true,
      id: typeof raw?.id === "string" ? raw.id : id,
    };
  },

  async test(id: string): Promise<TestNotificationTargetResult> {
    const raw = await apiFetch<unknown>(
      `/notification-targets/${encodeURIComponent(id)}/test`,
      { method: "POST" },
    );
    return normalizeTestNotificationTargetResult(raw);
  },
};

export const notificationTargetKeys = {
  all: ["notification-targets"] as const,
};

export function useNotificationTargets(options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: notificationTargetKeys.all,
    queryFn: () => notificationTargetsApi.list(),
    staleTime: 10_000,
    retry: false,
    enabled: options.enabled ?? true,
  });
}

export function useCreateNotificationTarget() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateNotificationTargetInput) =>
      notificationTargetsApi.create(input),
    onSuccess: async (target) => {
      await queryClient.invalidateQueries({ queryKey: notificationTargetKeys.all });
      toast.success("Notification channel added.", {
        description: target.label || undefined,
      });
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
}

export function useUpdateNotificationTarget() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: UpdateNotificationTargetVariables) =>
      notificationTargetsApi.update(id, patch),
    onSuccess: async (target) => {
      await queryClient.invalidateQueries({ queryKey: notificationTargetKeys.all });
      toast.success("Notification channel saved.", {
        description: target.label || undefined,
      });
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
}

export function useDeleteNotificationTarget() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => notificationTargetsApi.remove(id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: notificationTargetKeys.all });
      toast.success("Notification channel removed.");
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
}

export function useTestNotificationTarget() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => notificationTargetsApi.test(id),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: notificationTargetKeys.all });
      if (result.ok) {
        toast.success("Test notification sent.", {
          description: result.statusCode
            ? `HTTP ${result.statusCode}`
            : "The channel accepted the test.",
        });
      } else if (result.status === "skipped") {
        toast.warning("Test notification skipped.", {
          description: result.error || "This channel is disabled.",
        });
      } else {
        toast.error("Test notification failed.", {
          description:
            result.error ||
            `Delivery status: ${result.status}${
              result.statusCode ? ` (HTTP ${result.statusCode})` : ""
            }`,
        });
      }
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
}

/**
 * Human message for a notification-target failure: prefer the server's
 * specific detail for validation/policy errors (4xx) and fall back to the app
 * error formatter elsewhere (session expiry, masked 5xx, offline).
 */
export function notificationTargetErrorMessage(error: unknown): string {
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const detail = record["detail"];
    const status = record["status"];
    if (
      typeof detail === "string" &&
      detail.trim() !== "" &&
      (typeof status !== "number" || (status !== 401 && status < 500))
    ) {
      return detail;
    }
  }
  return apiErrorMessage(error);
}

/**
 * Detect SSRF/URL-policy rejections (plain HTTP, private/LAN addresses, scheme)
 * so the form can point at the server's opt-in NOTIFY_ALLOW_* flags. Other
 * validation errors (empty label, bad priority) must not show this hint.
 */
export function notificationTargetErrorHint(error: unknown): string | null {
  const codes: string[] = [];
  const textParts: string[] = [];
  const collect = (value: unknown, depth: number): void => {
    if (!value || typeof value !== "object" || depth > 2) return;
    const record = value as Record<string, unknown>;
    for (const key of ["detail", "title", "message"]) {
      const part = record[key];
      if (typeof part === "string") textParts.push(part);
    }
    for (const key of ["code", "type"]) {
      const part = record[key];
      if (typeof part === "string") codes.push(part);
    }
    if (record["problem"] && typeof record["problem"] === "object") {
      collect(record["problem"], depth + 1);
    }
  };
  if (typeof error === "string") {
    textParts.push(error);
  } else if (error instanceof Error) {
    textParts.push(error.message);
    collect(error, 0);
  } else {
    collect(error, 0);
  }
  if (codes.some((code) => /url|ssrf|scheme|notify|private|http/i.test(code))) {
    return NOTIFY_URL_ALLOW_HINT;
  }
  const text = textParts.join(" ");
  if (!text) return null;
  if (
    /https?:\/\/|\bhttps?\b|private|loopback|link[-\s]?local|allow[_-]?(?:http|private)|notify[_-]?allow|ssrf|scheme|localhost|\blan\b|metadata|reserved|blocked|forbidden|not allowed|disallowed/i.test(
      text,
    )
  ) {
    return NOTIFY_URL_ALLOW_HINT;
  }
  return null;
}

/** Honest copy reflecting the server's current URL policy for this instance. */
export function notificationTargetCapabilitiesCopy(
  capabilities: NotificationTargetCapabilities | null | undefined,
): string | null {
  if (!capabilities) return null;
  if (capabilities.allowHttp && capabilities.allowPrivate) {
    return "This server allows plain-HTTP and private/LAN notification URLs.";
  }
  if (capabilities.allowHttp) {
    return "This server allows plain-HTTP URLs; private/LAN addresses need NOTIFY_ALLOW_PRIVATE=1.";
  }
  if (capabilities.allowPrivate) {
    return "This server allows private/LAN URLs over HTTPS; plain HTTP needs NOTIFY_ALLOW_HTTP=1.";
  }
  return "This server requires public HTTPS URLs. Set NOTIFY_ALLOW_HTTP=1 / NOTIFY_ALLOW_PRIVATE=1 on the server for trusted LAN relays.";
}
