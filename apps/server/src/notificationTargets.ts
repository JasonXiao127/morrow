/**
 * Per-account external notification target CRUD, secret masking, validation
 * and test-send helpers. Secrets (`secret_value`) are write-only: the API
 * never returns them, logs never include them, and JSON backups exclude the
 * whole table.
 */
import type { BetterDb } from "@morrow/db";
import { newId, toUtcIso } from "@morrow/shared";
import {
  NotificationConfigError,
  notifyUrlGuardOptions,
  validateNotificationConfig,
  type NotificationTargetRecord,
} from "./notifications.js";
import type { UrlGuardOptions } from "./urlGuard.js";

export interface MaskedNotificationTarget {
  id: string;
  kind: "ntfy" | "webhook";
  label: string;
  enabled: boolean;
  privacyMode: boolean;
  config: Record<string, unknown>;
  hasSecret: boolean;
  failCount: number;
  lastStatus: string | null;
  lastError: string | null;
  lastSuccessAt: string | null;
  rev: number;
  createdAt: string;
  updatedAt: string;
}

export class NotificationTargetError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "NotificationTargetError";
  }
}

export function isNotificationTargetKind(
  kind: unknown,
): kind is "ntfy" | "webhook" {
  return kind === "ntfy" || kind === "webhook";
}

function parseConfigJson(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return {};
}

export function maskNotificationTarget(
  row: NotificationTargetRecord,
): MaskedNotificationTarget {
  return {
    id: row.id,
    kind: row.kind === "webhook" ? "webhook" : "ntfy",
    label: row.label,
    enabled: row.enabled === 1,
    privacyMode: row.privacy_mode === 1,
    config: parseConfigJson(row.config_json),
    hasSecret:
      typeof row.secret_value === "string" && row.secret_value.length > 0,
    failCount: row.fail_count,
    lastStatus: row.last_status,
    lastError: row.last_error,
    lastSuccessAt: row.last_success_at,
    rev: row.rev,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateLabel(value: unknown): string {
  const label = typeof value === "string" ? value.trim() : "";
  if (label.length < 1 || label.length > 120) {
    throw new NotificationTargetError(
      400,
      "invalid_label",
      "Label must be 1-120 characters.",
    );
  }
  return label;
}

function normalizeSecret(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new NotificationTargetError(
      400,
      "invalid_secret",
      "Secret must be a string.",
    );
  }
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (trimmed.length > 4096) {
    throw new NotificationTargetError(
      400,
      "invalid_secret",
      "Secret must be at most 4096 characters.",
    );
  }
  return trimmed;
}

export function listNotificationTargets(
  db: BetterDb,
  userId: string,
): MaskedNotificationTarget[] {
  const rows = db
    .prepare(
      `SELECT * FROM notification_targets
        WHERE user_id = ? AND deleted_at IS NULL
        ORDER BY created_at ASC, id ASC`,
    )
    .all(userId) as NotificationTargetRecord[];
  return rows.map(maskNotificationTarget);
}

export function getNotificationTargetRow(
  db: BetterDb,
  userId: string,
  id: string,
): NotificationTargetRecord | null {
  if (!id) return null;
  const row = db
    .prepare(
      `SELECT * FROM notification_targets
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
    )
    .get(id, userId) as NotificationTargetRecord | undefined;
  return row ?? null;
}

export interface CreateNotificationTargetInput {
  kind: unknown;
  label: unknown;
  enabled?: unknown;
  privacyMode?: unknown;
  config: unknown;
  secret?: unknown;
}

export interface NotificationTargetWriteOptions {
  now?: Date;
  urlOpts?: UrlGuardOptions;
}

export function createNotificationTarget(
  db: BetterDb,
  userId: string,
  input: CreateNotificationTargetInput,
  options: NotificationTargetWriteOptions = {},
): MaskedNotificationTarget {
  if (!isNotificationTargetKind(input.kind)) {
    throw new NotificationTargetError(
      400,
      "invalid_kind",
      'Notification kind must be "ntfy" or "webhook".',
    );
  }
  const kind = input.kind;
  const label = validateLabel(input.label);
  const urlOpts = options.urlOpts ?? notifyUrlGuardOptions();
  let config: Record<string, unknown>;
  try {
    config = validateNotificationConfig(kind, input.config, urlOpts);
  } catch (error) {
    if (error instanceof NotificationConfigError) throw error;
    throw new NotificationConfigError(
      "invalid_config",
      error instanceof Error ? error.message : "Invalid notification config.",
    );
  }
  const secret = normalizeSecret(input.secret);
  const nowIso = toUtcIso(options.now ?? new Date());
  const id = newId();
  db.prepare(
    `INSERT INTO notification_targets
       (id, user_id, kind, label, enabled, privacy_mode, config_json,
        secret_value, fail_count, rev, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
  ).run(
    id,
    userId,
    kind,
    label,
    input.enabled === false ? 0 : 1,
    input.privacyMode === true ? 1 : 0,
    JSON.stringify(config),
    secret,
    nowIso,
    nowIso,
  );
  const row = getNotificationTargetRow(db, userId, id);
  if (!row) throw new Error("notification target insert failed");
  return maskNotificationTarget(row);
}

export interface UpdateNotificationTargetInput {
  label?: unknown;
  enabled?: unknown;
  privacyMode?: unknown;
  config?: unknown;
  secret?: unknown;
  clearSecret?: unknown;
  rev?: unknown;
}

export function updateNotificationTarget(
  db: BetterDb,
  userId: string,
  id: string,
  input: UpdateNotificationTargetInput,
  options: NotificationTargetWriteOptions = {},
): MaskedNotificationTarget | null {
  const existing = getNotificationTargetRow(db, userId, id);
  if (!existing) return null;
  if (input.rev !== undefined && input.rev !== null) {
    if (
      typeof input.rev !== "number" ||
      !Number.isInteger(input.rev) ||
      input.rev !== existing.rev
    ) {
      throw new NotificationTargetError(
        412,
        "stale_revision",
        `Stale revision. Current rev is ${existing.rev}.`,
      );
    }
  }
  const label =
    input.label !== undefined ? validateLabel(input.label) : existing.label;
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    throw new NotificationTargetError(
      400,
      "invalid_enabled",
      "enabled must be a boolean.",
    );
  }
  if (
    input.privacyMode !== undefined &&
    typeof input.privacyMode !== "boolean"
  ) {
    throw new NotificationTargetError(
      400,
      "invalid_privacy_mode",
      "privacyMode must be a boolean.",
    );
  }
  const urlOpts = options.urlOpts ?? notifyUrlGuardOptions();
  const kind = existing.kind;
  let config: Record<string, unknown>;
  if (input.config !== undefined) {
    try {
      config = validateNotificationConfig(kind, input.config, urlOpts);
    } catch (error) {
      if (error instanceof NotificationConfigError) throw error;
      throw new NotificationConfigError(
        "invalid_config",
        error instanceof Error ? error.message : "Invalid notification config.",
      );
    }
  } else {
    // Re-validate stored config with current flags? Keep stored config as-is
    // unless explicitly updated so an operator disabling opt-ins does not
    // mutate/break existing rows unexpectedly; send-time revalidation guards.
    config = parseConfigJson(existing.config_json);
  }
  let secret = existing.secret_value;
  if (input.clearSecret === true) {
    if (input.secret !== undefined && normalizeSecret(input.secret) !== null) {
      throw new NotificationTargetError(
        400,
        "invalid_secret",
        "Cannot set and clear the secret in the same request.",
      );
    }
    secret = null;
  } else if (input.secret !== undefined) {
    const nextSecret = normalizeSecret(input.secret);
    if (nextSecret !== null) secret = nextSecret;
  }
  const nowIso = toUtcIso(options.now ?? new Date());
  const enabled =
    input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing.enabled;
  const privacyMode =
    input.privacyMode !== undefined
      ? input.privacyMode
        ? 1
        : 0
      : existing.privacy_mode;
  const info = db
    .prepare(
      `UPDATE notification_targets
          SET label = ?,
              enabled = ?,
              privacy_mode = ?,
              config_json = ?,
              secret_value = ?,
              updated_at = ?,
              rev = rev + 1
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
    )
    .run(
      label,
      enabled,
      privacyMode,
      JSON.stringify(config),
      secret,
      nowIso,
      id,
      userId,
    );
  if (Number(info.changes) === 0) return null;
  const row = getNotificationTargetRow(db, userId, id);
  return row ? maskNotificationTarget(row) : null;
}

export function deleteNotificationTarget(
  db: BetterDb,
  userId: string,
  id: string,
  options: NotificationTargetWriteOptions = {},
): boolean {
  const existing = getNotificationTargetRow(db, userId, id);
  if (!existing) return false;
  const nowIso = toUtcIso(options.now ?? new Date());
  const info = db
    .prepare(
      `UPDATE notification_targets
          SET deleted_at = ?, enabled = 0, updated_at = ?, rev = rev + 1
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
    )
    .run(nowIso, nowIso, id, userId);
  if (Number(info.changes) === 0) return false;
  try {
    db.prepare(
      `UPDATE deliveries
          SET status = 'skipped',
              next_attempt_at = NULL,
              claim_token = NULL,
              lease_until = NULL,
              last_error = 'notification target removed',
              updated_at = ?,
              rev = rev + 1
        WHERE subscription_id = ?
          AND channel IN ('ntfy','webhook')
          AND status IN ('pending', 'retry')`,
    ).run(nowIso, id);
  } catch {
    // Delivery cancellation is best-effort; send-time checks still apply.
  }
  return true;
}
