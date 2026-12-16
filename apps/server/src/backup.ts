/**
 * Morrow JSON backup format — v0.3 (document version 2).
 *
 * Format:
 * {
 *   "format": "morrow.backup",
 *   "version": 2,
 *   "exportedAt": "2026-11-02T12:00:00.000Z",
 *   "appVersion": "1.1.0",
 *   "schemaVersion": 3,
 *   "activityTotalAtExport": 5005,   // required in v2; optional in v1
 *   "activityOldestSeq": 6,          // required in v2; optional in v1; null when no activity
 *   "sha256": "…",
 *   "hmac": "…",              // optional
 *   "data": {
 *     "lists": [], "listMembers": [], "tags": [], "tasks": [],
 *     "taskTags": [], "subtasks": [], "taskCompletions": [],
 *     "taskRecurrenceExceptions": [],
 *     "settings": {}, "activity": []
 *   }
 * }
 *
 * Versioning: new exports write version 2, which always carries the signed
 * activity metadata below. Import accepts version 1 (metadata absent-or-
 * present) and version 2 (both metadata keys required); anything else is
 * rejected. Older apps reject v2 documents, so a downgrade must restore
 * from a pre-upgrade backup or re-export with the older app (RUNBOOK).
 *
 * Legacy `conversations` rows are import-only: new exports omit the key, but
 * older documents that still carry it verify and restore normally.
 *
 * v1/v2 documents (without later tables) still verify and import; missing
 * tables default to empty. When BACKUP_AGE_RECIPIENT is set the canonical
 * document is written as a real age envelope (`*.json.age`).
 *
 * Integrity:
 *  - `sha256` covers the exact UTF-8 bytes of the canonical payload:
 *    all document fields except `sha256`/`hmac`, serialized in a fixed order
 *    with no insignificant whitespace. `verifyBackupBytes` also requires the
 *    input bytes to equal the canonical serialization, so reformatting or any
 *    byte change fails.
 *  - `hmac` (optional) is HMAC-SHA256 over the same payload bytes using a key
 *    stored outside the backup directory. Without a key, SHA-256 detects
 *    corruption but not a deliberate re-sign; HMAC is the tamper resistance.
 *
 * Allowlist:
 *  - Only the tables/columns in BACKUP_TABLE_ALLOWLIST are written.
 *  - users (password hashes), sessions (tokens), push_subscriptions (push
 *    keys), capture_tokens, attachments (bytes and metadata), caldav_changes,
 *    operations, deliveries, agent_messages, proposals, backup_runs,
 *    scheduler_state, legacy provider_credentials, VAPID private keys, HMAC
 *    keys, and setup/MCP credentials are excluded.
 *  - Settings are further limited to BACKUP_SETTINGS_ALLOWLIST and are
 *    canary-checked for secret-like keys.
 *
 * Restore processes a verified document into a temp DB, runs
 * integrity_check/foreign_key_check inside the transaction, atomically swaps
 * the live file, invalidates sessions/credentials, and clears leases and
 * in-flight deliveries. Duplicate per-collection UID/href identities are
 * rejected as an invalid backup rather than surfacing a raw SQLite error.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Decrypter, Encrypter } from "age-encryption";
import {
  assertValidRecurrence,
  isUtcIso,
  isValidTimeZone,
  isWallDate,
  isWallDateTime,
  isWallTime,
} from "@morrow/shared";
import {
  normalizeSettingValue,
  validateSettingValue,
} from "./settingsGuards.js";

export const BACKUP_FORMAT = "morrow.backup" as const;
/**
 * Document version written by new exports. v2 requires the signed activity
 * metadata (`activityTotalAtExport` + `activityOldestSeq`); a v2 document
 * missing either key is malformed and rejected on import. Import also
 * accepts v1, where the metadata is optional (absent-or-present, validated
 * when present). Older apps reject v2 documents outright.
 */
export const BACKUP_VERSION = 2 as const;
/** Oldest document version this build can import (v1: metadata optional). */
export const BACKUP_MIN_SUPPORTED_VERSION = 1 as const;
export const BACKUP_SCHEMA_VERSION = 3 as const;
export const BACKUP_APP_VERSION = "1.1.0" as const;
export const BACKUP_MAX_BYTES = 128 * 1024 * 1024;
export const BACKUP_MAX_MB_DEFAULT = 128;
/** Largest `BACKUP_MAX_MB` value honored; larger/invalid values fall back to the default. */
export const BACKUP_MAX_MB_CEILING = 512;
/**
 * The upload/restore byte cap is configurable for long-lived workspaces whose
 * core data legitimately exceeds the default. The default was raised from
 * 25 MiB to 128 MiB so a stock install can restore a backup of ~50k mixed
 * tasks (~60 MB measured); restore is owner-only + step-up authenticated on a
 * single instance, and the cap remains a guardrail against accidents/runaway
 * uploads rather than the scale limit. The ceiling is raised in step so the
 * documented 100k-task minimums (docs/SECURITY.md) stay settable; the boot
 * memory warning below still fires loudly on small containers.
 */
export function resolveBackupMaxBytes(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env["BACKUP_MAX_MB"];
  if (raw === undefined || raw.trim() === "") return BACKUP_MAX_BYTES;
  const mb = Number(raw);
  if (!Number.isFinite(mb) || mb < 1 || mb > BACKUP_MAX_MB_CEILING) {
    return BACKUP_MAX_BYTES;
  }
  return Math.floor(mb * 1024 * 1024);
}

/**
 * Default JSON node cap for backup upload/restore parsing. Raised from a
 * fixed 500,000 so a stock install can restore ~50k mixed tasks (measured
 * 2,247,899 nodes at 50k; one bare task is ~40 nodes and the capped activity
 * table adds a fixed ~70,001). Like the byte cap, this is a DoS/accident
 * guardrail sized to the documented scale, not a scale limit: restore is
 * owner-only + step-up authenticated on a single instance.
 */
export const BACKUP_MAX_NODES_DEFAULT = 2_500_000;
/** Smallest honored `BACKUP_MAX_NODES`; smaller/invalid values fall back to the default. */
export const BACKUP_MAX_NODES_MIN = 1_000;
/** Largest honored `BACKUP_MAX_NODES`; larger/invalid values fall back to the default. */
export const BACKUP_MAX_NODES_MAX = 50_000_000;
/**
 * Resolve the effective JSON node cap from `BACKUP_MAX_NODES`, following the
 * `BACKUP_MAX_MB` precedent exactly: unset/blank/invalid/out-of-range values
 * fall back to the default instead of failing boot. The value must be a
 * positive safe integer within [MIN, MAX].
 */
export function resolveBackupMaxNodes(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env["BACKUP_MAX_NODES"];
  if (raw === undefined || raw.trim() === "") {
    return BACKUP_MAX_NODES_DEFAULT;
  }
  const nodes = Number(raw);
  if (
    !Number.isSafeInteger(nodes) ||
    nodes < BACKUP_MAX_NODES_MIN ||
    nodes > BACKUP_MAX_NODES_MAX
  ) {
    return BACKUP_MAX_NODES_DEFAULT;
  }
  return nodes;
}

/**
 * A verified import peaks at roughly 12–20x the backup size in RSS (Phase 0
 * measured a 128 MiB import at ~1.5–1.7 GiB), so even a 64 MiB backup can
 * exhaust a 1 GiB container. Warn above 4%: the raised 128 MiB default now
 * warns on a 1 GiB container at boot (it stayed quiet at the old 25 MiB
 * default) — that warning is the guardrail for undersized containers.
 */
export const BACKUP_MAX_MEMORY_RATIO = 0.04;

const CGROUP_LIMIT_PATHS = [
  "/sys/fs/cgroup/memory.max",
  "/sys/fs/cgroup/memory/memory.limit_in_bytes",
];

/**
 * Effective container memory limit: cgroup v2 `memory.max`, then cgroup v1,
 * then `os.totalmem()`. A literal `max` or an effectively unlimited sentinel
 * falls through to the next source.
 */
export function effectiveMemoryLimitBytes(
  readFile: (file: string) => string = (file) => fs.readFileSync(file, "utf8"),
  totalmem: () => number = () => os.totalmem(),
): number {
  for (const file of CGROUP_LIMIT_PATHS) {
    try {
      const raw = readFile(file).trim();
      if (raw === "" || raw === "max") continue;
      const value = Number(raw);
      // cgroup v1 reports a huge sentinel when unlimited.
      if (Number.isFinite(value) && value > 0 && value < 2 ** 50) return value;
    } catch {
      // not mounted in this environment; try the next source
    }
  }
  return totalmem();
}

export interface BackupMemoryWarning {
  maxBytes: number;
  memoryLimitBytes: number;
  ratio: number;
  limitSource: string;
}

/** Returns a boot warning when `BACKUP_MAX_MB` is unsafe for this container. */
export function backupMemoryWarning(
  maxBytes: number = resolveBackupMaxBytes(),
  memoryLimitBytes: number = effectiveMemoryLimitBytes(),
): BackupMemoryWarning | null {
  if (!Number.isFinite(memoryLimitBytes) || memoryLimitBytes <= 0) return null;
  if (maxBytes <= memoryLimitBytes * BACKUP_MAX_MEMORY_RATIO) return null;
  return {
    maxBytes,
    memoryLimitBytes,
    ratio: maxBytes / memoryLimitBytes,
    limitSource:
      memoryLimitBytes === os.totalmem() ? "host" : "cgroup",
  };
}
/**
 * Activity is audit/undo history, not core reminder data. Keep the JSON
 * backup bounded so a long-lived workspace cannot grow past the restore cap
 * just because of old activity snapshots.
 *
 * The cap truncates the OLDEST rows, so the payload also carries signed
 * export-time metadata (`activityTotalAtExport`, `activityOldestSeq` — see
 * `BackupPayload`): without it a restore preview cannot tell a complete
 * 5,000-row log from a truncated one. New exports always carry both fields
 * (even when untruncated, where total == retained); older documents without
 * them import with unknown completeness and no truncation warning.
 */
export const BACKUP_ACTIVITY_LIMIT = 5_000;

export type BackupScalar = string | number | boolean | null;
export type BackupRow = Record<string, BackupScalar>;

/** Top-level data keys from §3. They map to physical tables via BACKUP_TABLE_ALLOWLIST. */
export type BackupTableKey =
  | "lists"
  | "listMembers"
  | "tags"
  | "dailyNotes"
  | "tasks"
  | "taskTags"
  | "subtasks"
  | "taskCompletions"
  | "taskRecurrenceExceptions"
  | "conversations"
  | "activity";

export const BACKUP_TABLE_ALLOWLIST = {
  lists: [
    "id",
    "user_id",
    "name",
    "color",
    "icon",
    "sort_key",
    "is_inbox",
    "mode",
    "pinned",
    "pinned_order",
    "header_note",
    "header_note_collapsed",
    "caldav_slug",
    "created_by",
    "updated_by",
    "rev",
    "created_at",
    "updated_at",
    "deleted_at",
  ],
  listMembers: ["list_id", "user_id", "role", "created_at"],
  tags: [
    "id",
    "user_id",
    "name",
    "color",
    "rev",
    "created_at",
    "updated_at",
    "deleted_at",
  ],
  dailyNotes: [
    "user_id",
    "date",
    "content",
    "rev",
    "created_at",
    "updated_at",
  ],
  tasks: [
    "id",
    "user_id",
    "list_id",
    "title",
    "notes",
    "ical_uid",
    "caldav_href",
    "ical_sequence",
    "status",
    "priority",
    "due_at",
    "due_date",
    "all_day",
    "timezone",
    "remind_at",
    "reminder_time_local",
    "remind_offset_minutes",
    "snoozed_until",
    "dtstart_local",
    "next_occurrence_at",
    "next_occurrence_local",
    "occurrence_seq",
    "rrule",
    "recurrence_until_utc",
    "recurrence_until_date",
    "recurrence_count",
    "wkst",
    "recurrence_mode",
    "clamp_policy",
    "series_ended_at",
    "missed_count",
    "completed_at",
    "sort_key",
    "created_by",
    "updated_by",
    "rev",
    "created_at",
    "updated_at",
    "deleted_at",
  ],
  taskTags: ["task_id", "tag_id", "created_at"],
  taskRecurrenceExceptions: [
    "id",
    "task_id",
    "user_id",
    "recurrence_id",
    "caldav_href",
    "ical_sequence",
    "patch_json",
    "status",
    "completed_at",
    "ical_extra_json",
    "rev",
    "created_at",
    "updated_at",
    "deleted_at",
  ],
  subtasks: [
    "id",
    "task_id",
    "user_id",
    "title",
    "done",
    "sort_key",
    "rev",
    "created_at",
    "updated_at",
    "deleted_at",
  ],
  taskCompletions: [
    "id",
    "task_id",
    "occurrence_key",
    "status",
    "completed_at",
    "source",
    "rev",
    "created_at",
    "deleted_at",
  ],
  // Import-only since M6.3: new exports omit `conversations`, but this
  // allowlist/table mapping keeps older backups restorable.
  conversations: [
    "id",
    "user_id",
    "opencode_session_id",
    "title",
    "status",
    "last_message_at",
    "rev",
    "created_at",
    "updated_at",
    "deleted_at",
  ],
  activity: [
    "seq",
    "batch_id",
    "op_id",
    "actor",
    "actor_id",
    "user_id",
    "action",
    "entity_type",
    "entity_id",
    "before_json",
    "after_json",
    "summary",
    "created_at",
  ],
} as const satisfies Record<BackupTableKey, readonly string[]>;

/**
 * Columns that exist in Drizzle but are deliberately not exported. Every
 * schema column must be either in BACKUP_TABLE_ALLOWLIST or here with a
 * reason; the schema-parity test fails on a silent new column.
 */
export const BACKUP_EXCLUDED_COLUMNS = {
  tasks: [
    {
      column: "sort_day_key",
      reason: "generated view key; SQLite recomputes it on restore",
    },
    {
      column: "sort_ts",
      reason: "generated ordering instant; SQLite recomputes it on restore",
    },
  ],
  conversations: [
    {
      column: "last_error_code",
      reason: "provider/runtime error codes are operational metadata, not user data",
    },
    {
      column: "last_error_message",
      reason: "provider error text can contain endpoint or credential fragments",
    },
    {
      column: "last_error_at",
      reason: "operational timestamp; not needed to restore reminder state",
    },
  ],
} as const satisfies Record<
  string,
  readonly { column: string; reason: string }[]
>;

/**
 * Settings are key/value JSON. Unknown keys are intentionally not exported
 * until they are reviewed; this is an allowlist, not a denylist.
 */
export const BACKUP_SETTINGS_ALLOWLIST = [
  "timezone",
  "locale",
  "week_start",
  "weekStart",
  "time_format",
  "timeFormat",
  "quiet_hours",
  "quietHours",
  "reminder_defaults",
  "reminderDefaults",
  "notification_defaults",
  "notificationDefaults",
  "weekStartsOn",
  "defaultRemindTime",
  "hermesMode",
  "hermesApprovalPolicy",
  "hermesGatewayUrl",
  "hermesNotifyProposals",
  "backup",
  "agent",
  "digest",
  "theme",
  "vapid_public_key",
  "vapidPublicKey",
] as const;

export const BACKUP_EXCLUDED_TABLES = [
  "users", // password_hash
  "sessions", // session tokens
  "operations",
  "push_subscriptions", // p256dh/auth/push endpoints
  "deliveries",
  "agent_messages", // legacy assistant table; never exported
  "proposals",
  "attachments", // binary files live under ATTACHMENTS_DIR; JSON keeps metadata-free backups
  "capture_tokens", // bearer tokens are secrets
  "mcp_tokens", // bearer token hashes are secrets
  "backup_runs",
  "scheduler_state",
  "caldav_changes", // sync journal; a restore rotates the token epoch instead
  "provider_credentials", // legacy M4.1 metadata; never exported
  "sqlite_sequence",
  "__drizzle_migrations",
] as const;

const SECRET_KEY_PATTERN =
  /(password|passwd|secret|token|private|p256dh|credential|api[-_]?key|provider[-_]?key|^auth$|hmac)/i;

/**
 * Backup canary markers for the legacy `provider_credentials` table and any
 * supplied secret values. `provider_credentials` is excluded by allowlist;
 * these markers make an accidental future inclusion fail loudly in tests and
 * in the nightly export diagnostics. The key itself is checked separately by
 * `findBackupSecretLeaks` with the operator-supplied secret values.
 */
export const PROVIDER_BACKUP_CANARY_MARKERS = [
  "provider_credentials",
  "key_fingerprint",
  "key_last4",
] as const;

export interface BackupData {
  lists: BackupRow[];
  /** v0.2 list sharing. */
  listMembers?: BackupRow[];
  /** v0.2 labels. Optional so v1 backups still verify/import. */
  tags?: BackupRow[];
  /** v1.1 per-user daily scratchpads. Optional in older backups. */
  dailyNotes?: BackupRow[];
  tasks: BackupRow[];
  /** v0.2 task↔tag membership. */
  taskTags?: BackupRow[];
  /** v0.2 child checklists. */
  subtasks?: BackupRow[];
  taskCompletions: BackupRow[];
  /** v0.3 per-occurrence overrides. Optional for older backups. */
  taskRecurrenceExceptions?: BackupRow[];
  settings: Record<string, unknown>;
  /**
   * Legacy in-app chat transcripts. Import-only: kept so older backups still
   * restore, but new exports never write the key (ADR-01/ADR-02).
   */
  conversations?: BackupRow[];
  activity: BackupRow[];
}

export interface BackupPayload {
  format: typeof BACKUP_FORMAT;
  /** 2 for new exports; 1 for pre-metadata documents still accepted on import. */
  version: 1 | 2;
  exportedAt: string;
  appVersion: string;
  schemaVersion: number;
  /**
   * Activity rows in the SOURCE database at export time (before the
   * `BACKUP_ACTIVITY_LIMIT` cap). Always written by new (v2) exports —
   * including untruncated ones, where it equals the retained row count —
   * so presence proves completeness and absence means a v1 document whose
   * history may have been silently capped. Covered by sha256/hmac like
   * every other payload field. Optional in the type only so v1 documents
   * verify; verification rejects a v2 document missing either key.
   */
  activityTotalAtExport?: number;
  /**
   * `seq` of the oldest retained activity row, or null when the source had
   * no activity rows. Same presence contract as `activityTotalAtExport`.
   */
  activityOldestSeq?: number | null;
  data: BackupData;
}

export interface BackupDocument extends BackupPayload {
  sha256: string;
  hmac?: string;
}

export interface CreateBackupOptions {
  exportedAt?: string;
  appVersion?: string;
  schemaVersion?: number;
  /**
   * Source activity total before the export cap. DB-backed exports pass the
   * value counted inside the snapshot transaction; when omitted it is
   * derived from `data.activity` (the rows actually handed in).
   */
  activityTotalAtExport?: number;
  /**
   * Oldest retained activity `seq` (null when the source had no activity).
   * Derived from the retained rows when omitted.
   */
  activityOldestSeq?: number | null;
  /** Stored outside BACKUP_DIR by the deployment. */
  hmacKey?: string | Uint8Array;
}

export interface BackupVerification {
  ok: boolean;
  errors: string[];
  bytes: number;
  document?: BackupDocument;
  sha256?: string;
  hmac: "absent" | "valid" | "invalid" | "unchecked";
}

export class BackupVerificationError extends Error {
  readonly errors: string[];

  constructor(errors: string[]) {
    super(`invalid Morrow backup: ${errors.join("; ")}`);
    this.name = "BackupVerificationError";
    this.errors = errors;
  }
}

/**
 * Backup encryption is configured (`BACKUP_AGE_RECIPIENT` set) but cannot
 * be performed — the recipient does not parse. Export/run surface this as
 * a typed 503 (`backup_encryption_unavailable`), never a generic 500 and
 * never a plaintext fallback: while a recipient is configured, silently
 * writing plaintext would defeat the operator's encryption requirement.
 * Boot never fails on this (warn-only); only backup export/run refuse.
 */
export class BackupEncryptionUnavailableError extends Error {
  readonly code = "backup_encryption_unavailable";
  readonly statusCode = 503;

  constructor(recipient: string, cause?: string) {
    super(
      `BACKUP_AGE_RECIPIENT is not a valid age recipient (starts with "${recipient.slice(0, 12)}…"); ` +
        `backup encryption is unavailable — fix BACKUP_AGE_RECIPIENT or unset it` +
        (cause ? ` (${cause})` : ""),
    );
    this.name = "BackupEncryptionUnavailableError";
  }
}

/** Log-safe recipient hint: at most the first 12 chars (recipients are public keys, but keep logs terse). */
export function ageRecipientLogHint(recipient: string): string {
  return recipient.slice(0, 12);
}

/**
 * Parseability check for an age recipient via the same library path
 * `Encrypter.addRecipient` uses at encrypt time (bech32/checksum/plugin
 * parsing), without encrypting anything. Never throws.
 */
export function isValidAgeRecipient(recipient: string | null | undefined): boolean {
  if (!recipient || recipient.trim() === "") return false;
  try {
    new Encrypter().addRecipient(recipient);
    return true;
  } catch {
    return false;
  }
}

/**
 * Boot-warning text when `BACKUP_AGE_RECIPIENT` is set but invalid.
 * Returns null when unset or valid. Boot must never fail fast on this —
 * the app warns here and export/run return the typed 503 above.
 */
export function ageRecipientBootWarning(
  recipient: string | null = resolveAgeRecipient(),
): string | null {
  if (!recipient) return null;
  if (isValidAgeRecipient(recipient)) return null;
  return (
    `BACKUP_AGE_RECIPIENT is invalid (starts with "${ageRecipientLogHint(recipient)}…"); ` +
    `age-encrypted backups are unavailable until it is fixed — ` +
    `fix the recipient or unset BACKUP_AGE_RECIPIENT (backups are never written in plaintext while it is set)`
  );
}

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function hmacSha256Hex(
  key: string | Uint8Array,
  input: string | Uint8Array,
): string {
  return createHmac("sha256", key).update(input).digest("hex");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(a) || !/^[0-9a-f]{64}$/.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

// ---------------------------------------------------------------------------
// Canonical serialization
// ---------------------------------------------------------------------------

function orderedPayload(payload: BackupPayload): BackupPayload {
  return {
    format: payload.format,
    version: payload.version,
    exportedAt: payload.exportedAt,
    appVersion: payload.appVersion,
    schemaVersion: payload.schemaVersion,
    // Optional metadata sits after schemaVersion in the canonical order.
    // Omitting it when absent keeps pre-metadata documents byte-identical
    // to their own canonical form, so the exact-byte check still passes.
    ...(payload.activityTotalAtExport !== undefined
      ? { activityTotalAtExport: payload.activityTotalAtExport }
      : {}),
    ...(payload.activityOldestSeq !== undefined
      ? { activityOldestSeq: payload.activityOldestSeq }
      : {}),
    data: payload.data,
  };
}

/** Exact UTF-8 bytes covered by sha256/hmac. */
export function serializeBackupPayload(payload: BackupPayload): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(orderedPayload(payload)));
}

/**
 * Canonical document bytes. Integrity fields are a footer after `data`, which
 * keeps the hashed prefix byte-identical to the serialized payload.
 */
export function serializeBackupDocument(document: BackupDocument): Uint8Array {
  const payload = serializeBackupPayload(document);
  const text = new TextDecoder().decode(payload);
  const footer =
    `,"sha256":"${document.sha256}"` +
    (document.hmac ? `,"hmac":"${document.hmac}"` : "");
  return new TextEncoder().encode(`${text.slice(0, -1)}${footer}}`);
}

// ---------------------------------------------------------------------------
// Activity-truncation metadata (signed payload fields)
// ---------------------------------------------------------------------------

export interface BackupActivityTruncation {
  /** True only when metadata proves rows were cut: total > retained. */
  truncated: boolean;
  /** Source row total at export, or null for pre-metadata documents. */
  activityTotalAtExport: number | null;
  /** Oldest retained `seq`, or null (empty source, or unknown). */
  activityOldestSeq: number | null;
  /** Activity rows actually present in the document. */
  retained: number;
}

/**
 * Judge truncation from the signed metadata. Absent metadata (older
 * documents) reads as NOT truncated with `activityTotalAtExport: null`:
 * completeness is unknown — the document might be a capped export — but
 * nothing in it proves rows were cut. `backupActivityWarnings` surfaces
 * that unknown-completeness case separately. New exports always carry the
 * fields, which is what makes that case distinguishable.
 */
export function backupActivityTruncation(
  document: Pick<BackupPayload, "data" | "activityTotalAtExport" | "activityOldestSeq">,
): BackupActivityTruncation {
  const retained = document.data.activity?.length ?? 0;
  const total = document.activityTotalAtExport;
  const oldest = document.activityOldestSeq ?? null;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) {
    return {
      truncated: false,
      activityTotalAtExport: null,
      activityOldestSeq: oldest,
      retained,
    };
  }
  return {
    truncated: total > retained,
    activityTotalAtExport: total,
    activityOldestSeq: oldest,
    retained,
  };
}

/**
 * Operator-facing warning strings: a proven truncation (signed metadata),
 * or — for pre-metadata documents with retained rows — an
 * unknown-completeness warning (stronger when the retained rows sit exactly
 * at the export cap). Empty when complete or when there is no activity.
 * `activityTruncated` itself stays false for the unknown case.
 */
export function backupActivityWarnings(
  document: Pick<BackupPayload, "data" | "activityTotalAtExport" | "activityOldestSeq">,
): string[] {
  const info = backupActivityTruncation(document);
  if (info.truncated) {
    const oldest =
      info.activityOldestSeq !== null
        ? ` (oldest retained seq ${info.activityOldestSeq})`
        : "";
    return [
      `activity_truncated: this backup contains ${info.retained} of ${info.activityTotalAtExport} activity rows${oldest}; older activity history is not in the backup, and undoing a batch that straddles the cut may restore only part of it`,
    ];
  }
  if (info.activityTotalAtExport === null && info.retained > 0) {
    const capNote =
      info.retained >= BACKUP_ACTIVITY_LIMIT
        ? " (retained rows are at the export cap)"
        : "";
    return [
      `Activity completeness unknown: this pre-metadata backup may contain truncated activity history.${capNote}`,
    ];
  }
  return [];
}

/** Oldest numeric `seq` among retained rows, or null when none carry one. */
function oldestRetainedActivitySeq(rows: BackupRow[]): number | null {
  let oldest: number | null = null;
  for (const row of rows) {
    const seq = row["seq"];
    if (
      typeof seq === "number" &&
      Number.isSafeInteger(seq) &&
      (oldest === null || seq < oldest)
    ) {
      oldest = seq;
    }
  }
  return oldest;
}

// ---------------------------------------------------------------------------
// Validation / sanitization
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): value is BackupScalar {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function findForbiddenKeys(
  value: unknown,
  path: string,
  out: string[],
): void {
  if (Array.isArray(value)) {
    value.forEach((entry, i) => findForbiddenKeys(entry, `${path}[${i}]`, out));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (SECRET_KEY_PATTERN.test(key)) out.push(`${path}.${key}`);
    findForbiddenKeys(entry, `${path}.${key}`, out);
  }
}

function validateTableRows(
  table: BackupTableKey,
  value: unknown,
  errors: string[],
): void {
  const columns = new Set<string>(BACKUP_TABLE_ALLOWLIST[table]);
  if (!Array.isArray(value)) {
    errors.push(`data.${table} must be an array`);
    return;
  }
  for (let i = 0; i < value.length; i += 1) {
    const row = value[i];
    if (!isRecord(row)) {
      errors.push(`data.${table}[${i}] must be an object`);
      continue;
    }
    for (const [key, entry] of Object.entries(row)) {
      if (!columns.has(key)) {
        errors.push(`data.${table}[${i}] has non-allowlisted column "${key}"`);
      }
      if (!isScalar(entry)) {
        errors.push(`data.${table}[${i}].${key} must be a scalar`);
      }
    }
  }
}

/**
 * Semantic (value-level) validation, shared by every verify/import path.
 *
 * Format checks above only prove the document is well-shaped JSON with
 * scalar cells. A crafted-but-correctly-signed backup could still smuggle
 * values that SQLite happily stores but the app cannot use:
 *
 *  - Settings persisted raw, bypassing PATCH /api/settings validation
 *    (`timezone: 12345`, `hermesMode: 123`, a metadata-service gateway URL).
 *  - TEXT in INTEGER columns. SQLite type affinity keeps TEXT in an INTEGER
 *    column, and its type ordering makes `"x" >= 1` true, so CHECK (rev >= 1)
 *    passes while every later ETag edit fails 412 against the correct tag;
 *    out-of-domain booleans (`all_day: 2`, `lists.pinned: 9`) leak the same way.
 *  - An unparseable `rrule`: accepted, then the scheduler logs
 *    `scheduler.error` for the series on every tick and it never fires.
 *
 * Compatibility: backups this app writes carry only values that already
 * passed these same validators on the write path (PATCH settings guards,
 * recurrence-checked task writes, DB-typed integer columns), so legit old
 * backups still verify. Absent columns stay absent (legacy partial rows rely
 * on DB defaults on insert); `null` is allowed exactly where the schema
 * column is nullable.
 */
interface BackupIntegerColumnSpec {
  /** Inclusive bounds, mirroring the schema CHECK constraints. */
  min?: number;
  max?: number;
  /** Null allowed only for nullable schema columns. */
  nullable: boolean;
  /** Integer-boolean column (`mode: "boolean"`): only 0 or 1, never true/false. */
  booleanFlag?: boolean;
}

const BACKUP_INTEGER_COLUMNS: Partial<
  Record<BackupTableKey, Record<string, BackupIntegerColumnSpec>>
> = {
  lists: {
    is_inbox: { nullable: false, booleanFlag: true },
    pinned: { nullable: false, booleanFlag: true },
    pinned_order: { nullable: true },
    header_note_collapsed: { nullable: false, booleanFlag: true },
    rev: { nullable: false, min: 1 },
  },
  tags: {
    rev: { nullable: false, min: 1 },
  },
  dailyNotes: {
    rev: { nullable: false, min: 1 },
  },
  tasks: {
    // iCalendar SEQUENCE is non-negative; a negative value would later be
    // emitted verbatim as a CalDAV `SEQUENCE:-5` (invalid on the wire).
    ical_sequence: { nullable: false, min: 0 },
    priority: { nullable: false, min: 0, max: 4 },
    all_day: { nullable: false, booleanFlag: true },
    remind_offset_minutes: { nullable: true },
    occurrence_seq: { nullable: false, min: 0 },
    recurrence_count: { nullable: true, min: 1 },
    missed_count: { nullable: false, min: 0 },
    rev: { nullable: false, min: 1 },
  },
  taskRecurrenceExceptions: {
    ical_sequence: { nullable: false, min: 0 },
    rev: { nullable: false, min: 1 },
  },
  subtasks: {
    done: { nullable: false, booleanFlag: true },
    rev: { nullable: false, min: 1 },
  },
  taskCompletions: {
    rev: { nullable: false, min: 1 },
  },
  conversations: {
    rev: { nullable: false, min: 1 },
  },
  // `seq` is an AUTOINCREMENT primary key: SQLite assigns one when NULL is
  // inserted, and legit exports always carry the real integer. Type-poisoned
  // seq values are still rejected below.
  activity: {
    seq: { nullable: true },
  },
};

function describeScalar(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function validateBackupIntegerColumns(
  table: BackupTableKey,
  value: unknown,
  errors: string[],
): void {
  const specs = BACKUP_INTEGER_COLUMNS[table];
  if (!specs || !Array.isArray(value)) return;
  for (let i = 0; i < value.length; i += 1) {
    const row = value[i];
    if (!isRecord(row)) continue;
    for (const [column, spec] of Object.entries(specs)) {
      if (!Object.prototype.hasOwnProperty.call(row, column)) continue;
      const entry = row[column];
      const label = `data.${table}[${i}].${column} (${table}.${column})`;
      if (entry === null) {
        if (!spec.nullable) {
          errors.push(`${label} must be an integer, got null`);
        }
        continue;
      }
      if (typeof entry !== "number" || !Number.isInteger(entry)) {
        errors.push(
          `${label} must be an integer, got ${describeScalar(entry)}`,
        );
        continue;
      }
      // `Number.isInteger(1e19)` is true, but JSON numbers beyond
      // Number.MAX_SAFE_INTEGER no longer round-trip and exceed what
      // SQLite can store in an INTEGER column: better-sqlite3 silently
      // binds them as REAL (1e19 landed as `typeof = 'real'`), poisoning
      // rev/seq arithmetic. Require a safe integer on every integer spec
      // column (dry-run and apply share this gate via verifyParsedBackup).
      if (!Number.isSafeInteger(entry)) {
        errors.push(
          `${label} must be a safe integer within the SQLite int64 range, got ${entry}`,
        );
        continue;
      }
      if (spec.booleanFlag && entry !== 0 && entry !== 1) {
        errors.push(`${label} must be 0 or 1, got ${entry}`);
        continue;
      }
      if (spec.min !== undefined && entry < spec.min) {
        errors.push(`${label} must be an integer >= ${spec.min}, got ${entry}`);
      }
      if (spec.max !== undefined && entry > spec.max) {
        errors.push(`${label} must be an integer <= ${spec.max}, got ${entry}`);
      }
    }
  }
}

/**
 * The web client's theme preference is a closed string enum
 * (`ThemePreference` in apps/web/src/lib/theme.ts); `validateSettingValue`
 * treats `theme` as a free-form preference, so the backup layer adds this
 * one check rather than rejecting legit free-form settings wholesale.
 */
const BACKUP_THEME_VALUES = new Set(["light", "dark", "system"]);

function validateBackupSettings(
  settings: Record<string, unknown>,
  errors: string[],
): void {
  // Only allowlisted keys are checked: sanitizeBackupData() drops unknown
  // keys before import (pre-upgrade backups with retired keys keep working),
  // and secret-like keys are already rejected above. Each allowlisted key is
  // validated under its own name with the same guard PATCH /api/settings
  // uses. Note the gateway check re-reads the HERMES_*_ALLOW_* env opt-ins,
  // exactly as PATCH does today: restoring a backup that carries a private
  // gateway URL requires the same opt-in on the target instance.
  for (const key of BACKUP_SETTINGS_ALLOWLIST) {
    if (!Object.prototype.hasOwnProperty.call(settings, key)) continue;
    const value = settings[key];
    const invalid = validateSettingValue(key, value);
    if (invalid) {
      errors.push(`data.settings.${key} is invalid: ${invalid}`);
      continue;
    }
    if (
      key === "theme" &&
      !(typeof value === "string" && BACKUP_THEME_VALUES.has(value))
    ) {
      errors.push(
        "data.settings.theme is invalid: theme must be light|dark|system.",
      );
    }
  }
}

/**
 * Shared recurrence-validator input for one task row — used by the strict
 * semantic check below and by the lenient export sanitizer, so both judge a
 * rule with exactly the same fallbacks. Empty-string satellites are treated
 * as null (both modes): `""` for an until/reminder column is the legacy
 * "unset" shape some writers stored instead of NULL, and rejecting it made
 * an otherwise-valid series unrestorable (the `dtstart_local`/`timezone`
 * fallbacks and the shared parser's empty-`wkst` ignore already had this
 * asymmetry in the other direction).
 */
function recurrenceInputForRow(row: Record<string, unknown>) {
  const dtstartRaw = row["dtstart_local"];
  const tzRaw = row["timezone"];
  return {
    rrule: row["rrule"] as string,
    dtstartLocal:
      typeof dtstartRaw === "string" && dtstartRaw !== ""
        ? dtstartRaw
        : "1970-01-01T00:00:00",
    timezone:
      typeof tzRaw === "string" && tzRaw !== "" && isValidTimeZone(tzRaw)
        ? tzRaw
        : "UTC",
    count:
      typeof row["recurrence_count"] === "number"
        ? (row["recurrence_count"] as number)
        : null,
    untilUtc:
      typeof row["recurrence_until_utc"] === "string" &&
      row["recurrence_until_utc"] !== ""
        ? (row["recurrence_until_utc"] as string)
        : null,
    untilDate:
      typeof row["recurrence_until_date"] === "string" &&
      row["recurrence_until_date"] !== ""
        ? (row["recurrence_until_date"] as string)
        : null,
    wkst:
      typeof row["wkst"] === "string" && row["wkst"] !== ""
        ? (row["wkst"] as string)
        : null,
    clampPolicy: (row["clamp_policy"] === "last-day" ? "last-day" : "skip") as
      | "last-day"
      | "skip",
    allDay: row["all_day"] === 1,
    reminderTimeLocal:
      typeof row["reminder_time_local"] === "string" &&
      row["reminder_time_local"] !== ""
        ? (row["reminder_time_local"] as string)
        : null,
  };
}

function validateBackupTaskRecurrences(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) return;
  for (let i = 0; i < value.length; i += 1) {
    const row = value[i];
    if (!isRecord(row)) continue;
    if (!Object.prototype.hasOwnProperty.call(row, "rrule")) continue;
    const rrule = row["rrule"];
    if (rrule === null) continue;
    const idLabel =
      typeof row["id"] === "string" ? ` (task ${row["id"]})` : "";
    const label = `data.tasks[${i}]${idLabel} tasks.rrule`;
    if (typeof rrule !== "string") {
      errors.push(
        `${label} must be a string, got ${describeScalar(rrule)}`,
      );
      continue;
    }
    // Reuse the shared recurrence parser the task write paths validate with
    // (`assertValidRecurrence`), rather than re-deriving RRULE rules here.
    // A missing dtstart_local falls back to a distant-past synthetic start so
    // legacy armless series are judged on the rule text alone (the scheduler
    // already handles the no-dtstart shape once); a present-but-malformed
    // dtstart, timezone-independent UNTIL, COUNT, BYDAY, etc. still reject.
    try {
      assertValidRecurrence(recurrenceInputForRow(row));
    } catch (err) {
      errors.push(
        `${label} is invalid: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/**
 * Semantic layer only: integer/boolean affinity, settings values, and RRULE
 * parseability. `verifyParsedBackup` runs this AFTER sha/HMAC/canonical
 * checks pass, so unauthenticated (tampered) payloads are rejected for
 * integrity reasons rather than being interpreted value-by-value; correctly
 * signed poisoned backups — the actual threat — are rejected here.
 * `validateBackupData` includes it by default for the sanitize/apply path.
 */
function validateBackupSemanticData(data: unknown, errors: string[]): void {
  if (!isRecord(data)) return;
  for (const table of Object.keys(BACKUP_INTEGER_COLUMNS) as BackupTableKey[]) {
    validateBackupIntegerColumns(table, data[table], errors);
  }
  validateBackupTaskRecurrences(data["tasks"], errors);
  const settings = data["settings"];
  if (isRecord(settings)) validateBackupSettings(settings, errors);
}

/**
 * Lenient export sanitizers (export mode only; see `sanitizeBackupData`).
 *
 * The strict semantic layer above is the import gate: a crafted backup must
 * be rejected. The export path reads the owner's own DB, where SQLite type
 * affinity can hold values the strict layer rejects (`rev: "x"`,
 * `all_day: 2`, `lists.pinned: 9`, `rrule: "not-a-rule"`,
 * `FREQ=MINUTELY`, garbage `dtstart_local`). Throwing there makes the data
 * unexportable (500) and — worse — makes a live restore abort at its
 * pre-restore snapshot step, so such a DB cannot be restored away either.
 *
 * Export therefore mirrors the same `BACKUP_INTEGER_COLUMNS` spec plus the
 * recurrence check, but sanitizes per field instead of throwing:
 *
 * | Field kind                                  | Export result |
 * |---------------------------------------------|---------------|
 * | integer-boolean (`all_day`, `pinned`,       | nonzero numeric/true -> 1, otherwise 0 |
 * |  `header_note_collapsed`, `is_inbox`,       |               |
 * |  `subtasks.done`)                            |               |
 * | `rev` (and any `min >= 1` non-null column)  | `max(min, floor(numeric))`, non-numeric -> min (rev: 1) |
 * | `priority` (0..4)                           | clamp `floor(numeric)` to 0..4, non-numeric -> 0 |
 * | `occurrence_seq` / `missed_count` /         | `max(0, floor(numeric))`, non-numeric -> 0 |
 * |  `ical_sequence` (min 0, both tables)       |               |
 * | nullable integers (`recurrence_count`       | valid integer kept (floored); invalid/<min -> null |
 * |  min 1, `pinned_order`,                     |               |
 * |  `remind_offset_minutes`, `activity.seq`)   |               |
 * | any integer beyond the safe-int range       | clamped to ±Number.MAX_SAFE_INTEGER |
 * | closed-enum text columns (CHECK lists)     | valid value kept byte-identical;     |
 * |  (`tasks.status`, `recurrence_mode`,        | invalid/null -> schema default        |
 * |   `clamp_policy`, `lists.mode`, ...)        | (nullable exception status -> null)   |
 * | `tasks.timezone`                            | valid IANA name kept, otherwise null  |
 * | `due_at`/`remind_at`/... UTC instants,      | valid UTC/wall shape kept,            |
 * |  `due_date`                                 | otherwise null                        |
 * | any string longer than the import cap       | truncated to `BACKUP_JSON_LIMITS.     |
 * |  (`BACKUP_JSON_LIMITS.maxStringChars`)      |  maxStringChars` (documented lossy)   |
 * | `dtstart_local`                             | valid wall datetime/date kept, otherwise null |
 * | recurrence satellites (until/wkst/reminder) | `""`/malformed shape -> null (rule itself kept if it then validates) |
 * | `rrule` still invalid after satellite       | degraded: `rrule=null` and count/until/wkst cleared to null |
 * |  cleanup                                    |               |
 *
 * Data-loss tradeoff (deliberate): a task whose rule cannot be re-validated
 * loses its series definition in the exported backup (the task row itself —
 * title, dates, list — survives as a single non-recurring task). That is
 * strictly better than no export at all: the backup succeeds, strict-imports
 * cleanly, and the pre-restore snapshot step can no longer trap a poisoned
 * DB in place. Sanitizing only ever runs on the export path; import/verify
 * stay strict, so a hand-crafted poisoned backup is still rejected.
 */
function exportIntegerNumeric(value: BackupScalar): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string" && value.trim() !== "") {
    const numeric = Number(value.trim());
    return Number.isFinite(numeric) ? numeric : undefined;
  }
  return undefined;
}

function sanitizeExportIntegerValue(
  value: BackupScalar,
  spec: BackupIntegerColumnSpec,
): BackupScalar {
  const numeric = exportIntegerNumeric(value);
  if (spec.booleanFlag) {
    return numeric !== undefined && numeric !== 0 ? 1 : 0;
  }
  if (numeric === undefined) {
    // Covers null and non-numeric text ("x"): nullable columns keep null;
    // non-null columns take their floor (rev -> 1, priority -> 0, ...).
    return spec.nullable ? null : (spec.min ?? 0);
  }
  const floored = Math.floor(numeric);
  // SQLite type affinity can hold REALs beyond the int64 range in an
  // INTEGER column (1e19). The strict import gate rejects unsafe integers,
  // so clamp to the safe range here: lenient export must still produce a
  // strict-importable document instead of throwing on the owner's own DB.
  const clamped = Math.min(
    Math.max(floored, Number.MIN_SAFE_INTEGER),
    Number.MAX_SAFE_INTEGER,
  );
  if (spec.nullable && spec.min !== undefined && clamped < spec.min) {
    return null;
  }
  if (spec.min !== undefined && clamped < spec.min) return spec.min;
  if (spec.max !== undefined && clamped > spec.max) return spec.max;
  return clamped;
}

function sanitizeExportIntegerColumns(cleaned: BackupData): void {
  for (const [table, specs] of Object.entries(BACKUP_INTEGER_COLUMNS) as Array<
    [BackupTableKey, Record<string, BackupIntegerColumnSpec>]
  >) {
    const rows = cleaned[table] ?? [];
    for (const row of rows) {
      for (const [column, spec] of Object.entries(specs)) {
        if (!Object.prototype.hasOwnProperty.call(row, column)) continue;
        row[column] = sanitizeExportIntegerValue(
          row[column] as BackupScalar,
          spec,
        );
      }
    }
  }
}

const BACKUP_WKST_VALUES = new Set(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);

function isValidExportDtstartLocal(value: BackupScalar): boolean {
  return (
    typeof value === "string" &&
    (isWallDateTime(value) || isWallDate(value))
  );
}

/**
 * Per-task recurrence cleanup for export. Satellite shapes are nulled first
 * (malformed `dtstart_local`, until, wkst, or reminder time), then the rule
 * is re-judged with the strict validator's own fallbacks — a rule that was
 * only poisoned by a satellite survives. A rule that still fails (garbage
 * text, `FREQ=MINUTELY`, conflicting COUNT/UNTIL, ...) is degraded to a
 * single task: `rrule` and its count/until/wkst satellites are nulled so
 * the exported row strict-imports cleanly, while a valid `dtstart_local`
 * is kept. See the tradeoff note on `sanitizeExportIntegerValue`'s block.
 */
function sanitizeExportTaskRecurrence(row: BackupRow): void {
  if (
    Object.prototype.hasOwnProperty.call(row, "dtstart_local") &&
    !isValidExportDtstartLocal(row["dtstart_local"] as BackupScalar)
  ) {
    row["dtstart_local"] = null;
  }
  if (
    row["recurrence_until_utc"] != null &&
    !(typeof row["recurrence_until_utc"] === "string" &&
      isUtcIso(row["recurrence_until_utc"]))
  ) {
    row["recurrence_until_utc"] = null;
  }
  if (
    row["recurrence_until_date"] != null &&
    !(typeof row["recurrence_until_date"] === "string" &&
      isWallDate(row["recurrence_until_date"]))
  ) {
    row["recurrence_until_date"] = null;
  }
  if (
    row["reminder_time_local"] != null &&
    !(typeof row["reminder_time_local"] === "string" &&
      isWallTime(row["reminder_time_local"]))
  ) {
    row["reminder_time_local"] = null;
  }
  if (row["wkst"] != null) {
    const wkst = row["wkst"];
    if (
      typeof wkst !== "string" ||
      !BACKUP_WKST_VALUES.has(wkst.trim().toUpperCase())
    ) {
      row["wkst"] = null;
    }
  }
  if (!Object.prototype.hasOwnProperty.call(row, "rrule")) return;
  const rrule = row["rrule"];
  if (rrule === null) return;
  let valid = typeof rrule === "string";
  if (valid) {
    try {
      assertValidRecurrence(recurrenceInputForRow(row));
    } catch {
      valid = false;
    }
  }
  if (!valid) {
    row["rrule"] = null;
    row["recurrence_count"] = null;
    row["recurrence_until_utc"] = null;
    row["recurrence_until_date"] = null;
    row["wkst"] = null;
  }
}

/**
 * Closed-enum text columns with schema CHECK constraints (see
 * `packages/db/src/schema.ts`). Export canonicalization: a valid value is
 * kept byte-identical; anything else (bogus text, wrong type, null into a
 * NOT NULL column) maps to the schema/default canonical value so the
 * exported document strict-imports instead of dying on the CHECK at apply
 * time. `taskRecurrenceExceptions.status` is nullable with no default, so
 * its canonical fallback is null.
 */
const BACKUP_EXPORT_ENUM_COLUMNS: Partial<
  Record<
    BackupTableKey,
    Record<string, { allowed: readonly string[]; fallback: string | null }>
  >
> = {
  lists: {
    mode: { allowed: ["tasks", "checklist"], fallback: "tasks" },
  },
  tasks: {
    status: { allowed: ["open", "done", "cancelled"], fallback: "open" },
    recurrence_mode: {
      allowed: ["schedule", "completion"],
      fallback: "schedule",
    },
    clamp_policy: { allowed: ["skip", "last-day"], fallback: "skip" },
  },
  taskRecurrenceExceptions: {
    status: { allowed: ["open", "done", "cancelled"], fallback: null },
  },
  taskCompletions: {
    status: {
      allowed: ["completed", "missed", "skipped"],
      fallback: "completed",
    },
    source: { allowed: ["user", "scheduler", "import"], fallback: "user" },
  },
  conversations: {
    status: { allowed: ["active", "archived"], fallback: "active" },
  },
};

function sanitizeExportEnumColumns(cleaned: BackupData): void {
  for (const [table, columns] of Object.entries(
    BACKUP_EXPORT_ENUM_COLUMNS,
  ) as Array<
    [
      BackupTableKey,
      Record<string, { allowed: readonly string[]; fallback: string | null }>,
    ]
  >) {
    for (const row of cleaned[table] ?? []) {
      for (const [column, spec] of Object.entries(columns)) {
        if (!Object.prototype.hasOwnProperty.call(row, column)) continue;
        const value = row[column];
        if (
          value === null ||
          (typeof value === "string" && spec.allowed.includes(value))
        ) {
          // Valid values (including null on the nullable exception status)
          // stay byte-identical — except null into a NOT NULL enum column,
          // which takes the schema default so re-import cannot fail.
          row[column] = value === null ? spec.fallback : value;
        } else {
          row[column] = spec.fallback;
        }
      }
    }
  }
}

/**
 * Task temporal-field cleanup for export. `timezone` must be a valid IANA
 * name (else null — the nullable schema shape every reader already falls
 * back from: UTC in recurrence/reminder derivation). `due_at` and the other
 * nullable UTC-instant columns must be strict UTC ISO with fixed
 * milliseconds (`isUtcIso`, the app's canonical instant shape); `due_date`
 * must be a wall date. Anything unparseable becomes null rather than being
 * exported verbatim to poison the restored DB's scheduler/views. Valid
 * values are untouched. (Recurrence satellites are handled separately by
 * `sanitizeExportTaskRecurrence`.)
 */
const BACKUP_EXPORT_TASK_UTC_COLUMNS = [
  "due_at",
  "remind_at",
  "snoozed_until",
  "next_occurrence_at",
  "completed_at",
  "series_ended_at",
] as const;

function sanitizeExportTaskTemporalFields(row: BackupRow): void {
  if (
    Object.prototype.hasOwnProperty.call(row, "timezone") &&
    row["timezone"] !== null &&
    !(
      typeof row["timezone"] === "string" &&
      isValidTimeZone(row["timezone"])
    )
  ) {
    row["timezone"] = null;
  }
  if (
    row["due_date"] != null &&
    !(typeof row["due_date"] === "string" && isWallDate(row["due_date"]))
  ) {
    row["due_date"] = null;
  }
  for (const column of BACKUP_EXPORT_TASK_UTC_COLUMNS) {
    if (
      row[column] != null &&
      !(typeof row[column] === "string" && isUtcIso(row[column] as string))
    ) {
      row[column] = null;
    }
  }
  if (
    row["next_occurrence_local"] != null &&
    !(
      typeof row["next_occurrence_local"] === "string" &&
      (isWallDateTime(row["next_occurrence_local"]) ||
        isWallDate(row["next_occurrence_local"]))
    )
  ) {
    row["next_occurrence_local"] = null;
  }
}

/**
 * Truncate one string to the import per-string cap
 * (`BACKUP_JSON_LIMITS.maxStringChars`, enforced by `parseJsonWithLimits`
 * on every import path). Exporting a longer string verbatim produces a
 * backup that can never be re-imported (413), so truncation is the
 * documented lossy choice — a >1M-char title/notes field cannot be
 * meaningfully rebuilt anyway. A trailing lone high surrogate left by the
 * cut is dropped so the exported text stays well-formed.
 */
function truncateExportString(value: string): string {
  const limit = BACKUP_JSON_LIMITS.maxStringChars;
  if (value.length <= limit) return value;
  let truncated = value.slice(0, limit);
  const lastCode = truncated.charCodeAt(truncated.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    truncated = truncated.slice(0, -1);
  }
  return truncated;
}

/** Generic export-mode string bound over every allowlisted table column. */
function sanitizeExportStringLengths(cleaned: BackupData): void {
  for (const table of Object.keys(BACKUP_TABLE_ALLOWLIST) as BackupTableKey[]) {
    for (const row of cleaned[table] ?? []) {
      for (const column of Object.keys(row)) {
        const value = row[column];
        if (typeof value === "string") {
          row[column] = truncateExportString(value);
        }
      }
    }
  }
}

/** Same bound for string leaves inside (nested) settings values. */
function truncateExportSettingStrings(value: unknown): unknown {
  if (typeof value === "string") return truncateExportString(value);
  if (Array.isArray(value)) {
    return value.map((entry) => truncateExportSettingStrings(entry));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = truncateExportSettingStrings(entry);
    }
    return out;
  }
  return value;
}

function validateBackupData(
  data: unknown,
  errors: string[],
  options: { semantic?: boolean } = {},
): void {
  if (!isRecord(data)) {
    errors.push("data must be an object");
    return;
  }

  const expected = new Set<string>([
    "lists",
    "listMembers",
    "tags",
    "dailyNotes",
    "tasks",
    "taskTags",
    "subtasks",
    "taskCompletions",
    "taskRecurrenceExceptions",
    "settings",
    "conversations",
    "activity",
  ]);
  for (const key of Object.keys(data)) {
    if (!expected.has(key)) errors.push(`data has unknown key "${key}"`);
  }

  validateTableRows("lists", data["lists"], errors);
  validateTableRows("tasks", data["tasks"], errors);
  validateTableRows("taskCompletions", data["taskCompletions"], errors);
  validateTableRows("activity", data["activity"], errors);
  // v0.2/v0.3 tables and legacy `conversations` are optional so older
  // backups remain importable; new exports omit `conversations` entirely.
  for (const table of [
    "listMembers",
    "tags",
    "dailyNotes",
    "taskTags",
    "subtasks",
    "taskRecurrenceExceptions",
    "conversations",
  ] as const) {
    if (data[table] !== undefined) {
      validateTableRows(table, data[table], errors);
    }
  }

  // Semantic layer: integer/boolean affinity, settings values, and RRULE
  // parseability. Runs here so dry-run and live restore share one gate
  // (both enter through verifyParsedBackup/verifyUploadBackup); the verify
  // path defers it until after integrity checks (see above).
  if (options.semantic !== false) {
    validateBackupSemanticData(data, errors);
  }

  const settings = data["settings"];
  if (!isRecord(settings)) {
    errors.push("data.settings must be an object");
  } else {
    for (const key of Object.keys(settings)) {
      // Unknown non-secret settings keys from older releases are accepted and
      // dropped by sanitizeBackupData() before import. Rejecting them would
      // make a pre-upgrade backup unrestorable after a setting is removed.
      if (SECRET_KEY_PATTERN.test(key)) {
        errors.push(`data.settings contains secret-like key "${key}"`);
      }
    }
  }

  const forbidden: string[] = [];
  findForbiddenKeys(data, "data", forbidden);
  for (const path of forbidden) {
    errors.push(`${path} looks like secret material`);
  }
}

/**
 * Build a canonical, allowlisted, secret-free BackupData. Unknown row columns
 * are rejected (they indicate a schema mismatch); secret-like settings are
 * dropped before serialization.
 *
 * `conversations` is import-only: the default export path omits the key.
 * `includeConversations` lets the restore path retain legacy rows so an older
 * backup still repopulates `agent_conversations`.
 */
export interface SanitizeBackupDataOptions {
  includeConversations?: boolean;
  /**
   * Settings hygiene mode.
   *
   * `"export"` (default): the data comes from the owner's own DB (export /
   * `createBackupDocument` path). A live DB can hold partial or legacy
   * preference shapes the strict import validator rejects — e.g. a `digest`
   * written before `weekly` existed — and wrong-typed values for other
   * keys. Export is the safety net, so it must never fail for own-DB
   * settings state: values are first normalized through the reader's
   * default-filling (`normalizeSettingValue`, currently `digest`), and any
   * allowlisted key that still fails strict validation (including the
   * backup-only theme enum) is omitted, so the exported document
   * re-imports cleanly. This applies uniformly to every allowlisted key
   * (`hermesMode`, gateway URL, timezone, …), not just `digest`.
   *
   * `"strict"`: used by the import apply path (`applyBackupDocument`).
   * Invalid settings throw via the semantic validation below, exactly as
   * `verifyParsedBackup` rejects them before apply. Import-side strictness
   * is unchanged; the asymmetry is deliberate — a crafted backup must be
   * rejected, but a user's own partial settings must never make their data
   * unexportable.
   *
   * The same mode also drives table-row hygiene (added for poisoned live
   * rows): in `"export"` mode integer/boolean columns are coerced per the
   * `BACKUP_INTEGER_COLUMNS` spec (see `sanitizeExportIntegerValue`) and an
   * unparseable `rrule` is degraded to a single task instead of throwing —
   * for the same safety-net reason: one poisoned row (`rev: "x"`,
   * `all_day: 2`, garbage `dtstart_local`, `FREQ=MINUTELY`) must not make
   * the owner's own DB unexportable, nor trap it behind a restore whose
   * pre-restore snapshot step throws the same error. In `"strict"` mode no
   * table value is rewritten and the semantic validation below throws
   * exactly as before.
   */
  settingsMode?: "export" | "strict";
  /**
   * Alias for `settingsMode` covering both settings and table-row hygiene.
   * When set it takes precedence over `settingsMode`.
   */
  mode?: "export" | "strict";
}

export function sanitizeBackupData(
  data: BackupData,
  options: SanitizeBackupDataOptions = {},
): BackupData {
  const pick = (table: BackupTableKey): BackupRow[] => {
    const columns = BACKUP_TABLE_ALLOWLIST[table];
    return (data[table] ?? []).map((row) => {
      const out: BackupRow = {};
      for (const column of columns) {
        if (Object.prototype.hasOwnProperty.call(row, column)) {
          out[column] = row[column] as BackupScalar;
        }
      }
      return out;
    });
  };

  // Settings are allowlisted before validation so a stray secret-like key is
  // omitted rather than making a nightly backup fail. Unknown row columns are
  // still rejected below: those indicate a schema mismatch, not a secret.
  const settings: Record<string, unknown> = {};
  const settingsMode = options.mode ?? options.settingsMode ?? "export";
  for (const key of BACKUP_SETTINGS_ALLOWLIST) {
    if (SECRET_KEY_PATTERN.test(key) ||
        !Object.prototype.hasOwnProperty.call(data.settings, key)) {
      continue;
    }
    let value: unknown = data.settings[key];
    if (settingsMode === "export") {
      // Lenient own-DB export (see SanitizeBackupDataOptions): fill reader
      // defaults for partial shapes (digest without `weekly`), then omit
      // any key that still fails the strict guards — including the
      // backup-only theme enum `validateSettingValue` does not impose —
      // instead of failing the whole export with a 500.
      value = normalizeSettingValue(key, value);
      if (validateSettingValue(key, value)) continue;
      if (
        key === "theme" &&
        !(typeof value === "string" && BACKUP_THEME_VALUES.has(value))
      ) {
        continue;
      }
    }
    settings[key] = value;
  }

  const cleaned: BackupData = {
    lists: pick("lists"),
    listMembers: pick("listMembers"),
    tags: pick("tags"),
    dailyNotes: pick("dailyNotes"),
    tasks: pick("tasks"),
    taskTags: pick("taskTags"),
    subtasks: pick("subtasks"),
    taskCompletions: pick("taskCompletions"),
    taskRecurrenceExceptions: pick("taskRecurrenceExceptions"),
    settings,
    activity: pick("activity"),
  };
  if (options.includeConversations && data.conversations !== undefined) {
    cleaned.conversations = pick("conversations");
  }

  // Empty-string recurrence satellites mean "unset" (see
  // `recurrenceInputForRow`): canonicalize `""` to null in BOTH modes so a
  // strict import stores null rather than re-poisoning the DB with the
  // legacy empty shape. No other value is rewritten in strict mode.
  for (const row of cleaned.tasks) {
    for (const column of [
      "recurrence_until_utc",
      "recurrence_until_date",
      "reminder_time_local",
      "wkst",
    ] as const) {
      if (row[column] === "") row[column] = null;
    }
  }

  if (settingsMode === "export") {
    // Lenient own-DB export for table rows (see the sanitizer block above
    // `validateBackupData`): coerce integer/boolean affinity per the strict
    // spec table, then clean/degrade recurrence fields, so the semantic
    // validation below passes on the exported document. Strict mode skips
    // this entirely and throws on the same poisoned values.
    sanitizeExportIntegerColumns(cleaned);
    // Bound every exported string to the import cap first (generic over
    // all allowlisted columns + settings leaves), then canonicalize the
    // closed-enum and temporal fields, then clean/degrade recurrence.
    // Order matters only for oversized rrules: truncated first, they are
    // judged (and usually degraded) by the recurrence sanitizer below.
    sanitizeExportStringLengths(cleaned);
    for (const key of Object.keys(cleaned.settings)) {
      cleaned.settings[key] = truncateExportSettingStrings(
        cleaned.settings[key],
      );
    }
    sanitizeExportEnumColumns(cleaned);
    for (const row of cleaned.tasks) {
      sanitizeExportTaskTemporalFields(row);
      sanitizeExportTaskRecurrence(row);
    }
  }

  const errors: string[] = [];
  validateBackupData(cleaned, errors);
  if (errors.length > 0) {
    throw new BackupVerificationError(errors);
  }
  return cleaned;
}

// ---------------------------------------------------------------------------
// Create / verify (pure format layer)
// ---------------------------------------------------------------------------

export function createBackupDocument(
  data: BackupData,
  options: CreateBackupOptions = {},
): { document: BackupDocument; bytes: Uint8Array } {
  const exportedAt = options.exportedAt ?? new Date().toISOString();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(exportedAt)) {
    throw new RangeError(
      "exportedAt must be UTC ISO with fixed milliseconds (YYYY-MM-DDTHH:MM:SS.sssZ)",
    );
  }

  const cleanup = sanitizeBackupData(data);
  // Signed activity-truncation metadata: DB-backed exports pass the source
  // total counted in the snapshot; direct callers get the derivation from
  // the rows they handed in. Always emitted (see BackupPayload) so a
  // present field proves completeness rather than merely hinting at a cut.
  const activityTotalAtExport =
    options.activityTotalAtExport ?? cleanup.activity.length;
  if (
    !Number.isSafeInteger(activityTotalAtExport) ||
    activityTotalAtExport < 0 ||
    activityTotalAtExport < cleanup.activity.length
  ) {
    throw new RangeError(
      "activityTotalAtExport must be a non-negative safe integer >= the retained activity row count",
    );
  }
  const activityOldestSeq =
    options.activityOldestSeq !== undefined
      ? options.activityOldestSeq
      : oldestRetainedActivitySeq(cleanup.activity);
  if (
    activityOldestSeq !== null &&
    (!Number.isSafeInteger(activityOldestSeq) || activityOldestSeq < 0)
  ) {
    throw new RangeError(
      "activityOldestSeq must be null or a non-negative safe integer",
    );
  }
  const payload: BackupPayload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt,
    appVersion: options.appVersion ?? BACKUP_APP_VERSION,
    schemaVersion: options.schemaVersion ?? BACKUP_SCHEMA_VERSION,
    activityTotalAtExport,
    activityOldestSeq,
    data: cleanup,
  };

  const payloadBytes = serializeBackupPayload(payload);
  const sha256 = sha256Hex(payloadBytes);
  const hmac = options.hmacKey
    ? hmacSha256Hex(options.hmacKey, payloadBytes)
    : undefined;
  const document: BackupDocument = {
    ...payload,
    sha256,
    ...(hmac ? { hmac } : {}),
  };
  const bytes = serializeBackupDocument(document);
  return { document, bytes };
}

export interface VerifyBackupOptions {
  hmacKey?: string | Uint8Array;
  maxBytes?: number;
  /**
   * JSON node cap override. When omitted, `parseJsonWithLimits` resolves the
   * effective cap from `BACKUP_MAX_NODES` (see `resolveBackupMaxNodes`), so
   * every verify/import path judges against the same configured cap.
   */
  maxNodes?: number;
}

export function verifyBackupBytes(
  input: string | Uint8Array,
  options: VerifyBackupOptions = {},
): BackupVerification {
  const bytes =
    typeof input === "string" ? new TextEncoder().encode(input) : input;
  const maxBytes = options.maxBytes ?? resolveBackupMaxBytes();

  if (bytes.byteLength > maxBytes) {
    return {
      ok: false,
      errors: [`backup exceeds ${maxBytes} byte limit`],
      bytes: bytes.byteLength,
      hmac: "absent",
    };
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return {
      ok: false,
      errors: ["backup is not valid UTF-8"],
      bytes: bytes.byteLength,
      hmac: "absent",
    };
  }

  let parsed: unknown;
  try {
    // Same depth/node/string caps as the HTTP upload path; the exported
    // helper must not be a stack-overflow bypass for direct callers. The
    // node cap resolves from BACKUP_MAX_NODES when the caller did not inject
    // one, so this path cannot silently re-impose the old fixed cap.
    parsed = parseJsonWithLimits(text, { maxNodes: options.maxNodes });
  } catch (err) {
    return {
      ok: false,
      errors: [
        err instanceof BackupVerificationError
          ? err.message
          : `backup is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      ],
      bytes: bytes.byteLength,
      hmac: "absent",
    };
  }

  return verifyParsedBackup(parsed, bytes, options);
}

/**
 * Structural, digest, HMAC, and canonical-byte verification for an already
 * parsed document. Upload validation parses exactly once and calls this with
 * that value; `verifyBackupBytes` decodes and parses then delegates here.
 */
export function verifyParsedBackup(
  parsed: unknown,
  bytes: Uint8Array,
  options: VerifyBackupOptions = {},
): BackupVerification {
  const errors: string[] = [];

  if (!isRecord(parsed)) {
    return {
      ok: false,
      errors: ["backup root must be an object"],
      bytes: bytes.byteLength,
      hmac: "absent",
    };
  }

  const topLevel = new Set([
    "format",
    "version",
    "exportedAt",
    "appVersion",
    "schemaVersion",
    "activityTotalAtExport",
    "activityOldestSeq",
    "sha256",
    "hmac",
    "data",
  ]);
  for (const key of Object.keys(parsed)) {
    if (!topLevel.has(key)) errors.push(`unknown top-level field "${key}"`);
  }

  if (parsed["format"] !== BACKUP_FORMAT) {
    errors.push(`format must be "${BACKUP_FORMAT}"`);
  }
  const version = parsed["version"];
  if (version !== BACKUP_MIN_SUPPORTED_VERSION && version !== BACKUP_VERSION) {
    errors.push(
      `unsupported backup version (expected ${BACKUP_MIN_SUPPORTED_VERSION} or ${BACKUP_VERSION})`,
    );
  }
  if (typeof parsed["exportedAt"] !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(parsed["exportedAt"])) {
    errors.push("exportedAt must be UTC ISO with fixed milliseconds");
  }
  if (typeof parsed["appVersion"] !== "string") {
    errors.push("appVersion must be a string");
  }
  if (
    typeof parsed["schemaVersion"] !== "number" ||
    !Number.isInteger(parsed["schemaVersion"])
  ) {
    errors.push("schemaVersion must be an integer");
  } else if (parsed["schemaVersion"] > BACKUP_SCHEMA_VERSION) {
    errors.push(
      `schemaVersion ${parsed["schemaVersion"]} is newer than this app (${BACKUP_SCHEMA_VERSION})`,
    );
  }
  // Signed activity-truncation metadata is required in v2 documents and
  // optional in v1 (older documents omit it entirely and import with
  // unknown completeness); when present it must be well-typed: the
  // dry-run/apply warning logic trusts these values.
  if (version === BACKUP_VERSION) {
    if (!("activityTotalAtExport" in parsed)) {
      errors.push("activityTotalAtExport is required in backup version 2");
    }
    if (!("activityOldestSeq" in parsed)) {
      errors.push("activityOldestSeq is required in backup version 2");
    }
  }
  if ("activityTotalAtExport" in parsed) {
    const total = parsed["activityTotalAtExport"];
    if (
      typeof total !== "number" ||
      !Number.isSafeInteger(total) ||
      total < 0
    ) {
      errors.push("activityTotalAtExport must be a non-negative safe integer");
    } else {
      const retained = isRecord(parsed["data"])
        ? parsed["data"]["activity"]
        : undefined;
      if (Array.isArray(retained) && total < retained.length) {
        errors.push(
          "activityTotalAtExport is less than the number of activity rows in the document",
        );
      }
    }
  }
  if ("activityOldestSeq" in parsed) {
    const oldest = parsed["activityOldestSeq"];
    if (
      oldest !== null &&
      (typeof oldest !== "number" || !Number.isSafeInteger(oldest) || oldest < 0)
    ) {
      errors.push("activityOldestSeq must be null or a non-negative safe integer");
    } else {
      // Cross-check the signed metadata against the retained rows: a
      // correctly-signed but forged oldestSeq (e.g. claiming a much older
      // retained window than the rows carry) must not pass as a valid
      // truncation proof. No activity rows -> oldest must be null; rows
      // present -> oldest must equal the minimum retained seq.
      const retainedActivity = isRecord(parsed["data"])
        ? parsed["data"]["activity"]
        : undefined;
      if (Array.isArray(retainedActivity)) {
        if (retainedActivity.length === 0) {
          if (oldest !== null) {
            errors.push(
              "activityOldestSeq must be null when the backup contains no activity rows",
            );
          }
        } else {
          const minSeq = oldestRetainedActivitySeq(
            retainedActivity as BackupRow[],
          );
          if (minSeq !== null && oldest !== minSeq) {
            errors.push(
              `activityOldestSeq must equal the oldest retained activity seq (${minSeq})`,
            );
          }
        }
      }
    }
  }
  if (typeof parsed["sha256"] !== "string" || !/^[0-9a-f]{64}$/.test(parsed["sha256"])) {
    errors.push("sha256 must be 64 lowercase hex characters");
  }
  if ("hmac" in parsed && (typeof parsed["hmac"] !== "string" || !/^[0-9a-f]{64}$/.test(parsed["hmac"]))) {
    errors.push("hmac must be 64 lowercase hex characters");
  }

  validateBackupData(parsed["data"], errors, { semantic: false });

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      bytes: bytes.byteLength,
      hmac: "invalid",
    };
  }

  const document = parsed as unknown as BackupDocument;
  const payloadBytes = serializeBackupPayload(document);
  const expectedSha = sha256Hex(payloadBytes);

  let hmac: BackupVerification["hmac"] = "absent";
  if (options.hmacKey && !document.hmac) {
    // A configured key turns HMAC from an optional signature into a required
    // one. Otherwise stripping the field downgrades tamper resistance to the
    // unkeyed sha256 checksum.
    errors.push("backup is missing required HMAC");
  }
  if (document.hmac) {
    if (!options.hmacKey) {
      hmac = "unchecked";
    } else {
      const expectedHmac = hmacSha256Hex(options.hmacKey, payloadBytes);
      hmac = constantTimeHexEqual(expectedHmac, document.hmac)
        ? "valid"
        : "invalid";
      if (hmac === "invalid") errors.push("HMAC does not match");
    }
  }

  if (!constantTimeHexEqual(expectedSha, document.sha256)) {
    errors.push("sha256 does not match the exact payload bytes");
  }

  // Exact-byte rule: pretty-printing, reordering, or any other byte change is
  // rejected even when the JSON semantics are unchanged.
  const canonical = serializeBackupDocument(document);
  if (!Buffer.from(bytes).equals(Buffer.from(canonical))) {
    errors.push("backup is not in canonical byte form");
  }

  // Integrity passed: now judge the values themselves (settings, integer
  // affinity, RRULE parseability) before the document is handed to apply.
  if (errors.length === 0) {
    validateBackupSemanticData(parsed["data"], errors);
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      bytes: bytes.byteLength,
      document,
      sha256: document.sha256,
      hmac,
    };
  }

  return {
    ok: true,
    errors: [],
    bytes: bytes.byteLength,
    document,
    sha256: document.sha256,
    hmac,
  };
}

export function decodeAndVerifyBackup(
  input: string | Uint8Array,
  options: VerifyBackupOptions = {},
): BackupDocument {
  const result = verifyBackupBytes(input, options);
  if (!result.ok || !result.document) {
    throw new BackupVerificationError(result.errors);
  }
  return result.document;
}

// ---------------------------------------------------------------------------
// DB layer — M3 (§3 allowlisted export, §5 routes, §8 caps, §9 ledger)
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";
import { getDb, openDatabase, resolveDatabasePath } from "@morrow/db";
import { newId } from "@morrow/shared";
import {
  canonicalizePathForComparison,
  readSecret,
  trimmedPathValue,
} from "./config.js";

/**
 * Structural better-sqlite3 surface. Tests pass isolated `openDatabase()`
 * handles; routes pass the `getDb()` singleton.
 */
export interface BackupDbStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  };
}

export interface BackupDb {
  prepare(sql: string): BackupDbStatement;
  pragma(query: string, options?: unknown): unknown;
  transaction<T>(fn: () => T): () => T;
}

/** Physical table behind each backup data key. */
const BACKUP_PHYSICAL_TABLE: Record<BackupTableKey, string> = {
  lists: "lists",
  listMembers: "list_members",
  tags: "tags",
  dailyNotes: "daily_notes",
  tasks: "tasks",
  taskTags: "task_tags",
  subtasks: "subtasks",
  taskCompletions: "task_completions",
  taskRecurrenceExceptions: "task_recurrence_exceptions",
  conversations: "agent_conversations",
  activity: "activity",
};

const BACKUP_ROW_ORDER: Record<BackupTableKey, string> = {
  lists: "id",
  listMembers: "list_id, user_id",
  tags: "id",
  dailyNotes: "user_id, date",
  tasks: "id",
  taskTags: "task_id, tag_id",
  subtasks: "task_id, sort_key, id",
  taskCompletions: "task_id, occurrence_key",
  taskRecurrenceExceptions: "task_id, recurrence_id",
  conversations: "id",
  activity: "seq",
};

/** Where JSON exports + pre-restore copies live (plan §10 BACKUP_DIR). */
export function resolveBackupDir(): string {
  // Blank/whitespace-only BACKUP_DIR counts as unset (ends trimmed only).
  const explicit = trimmedPathValue(process.env["BACKUP_DIR"]);
  if (explicit) {
    return path.resolve(explicit);
  }
  // Next to the effective database (shared @morrow/db resolver, so this
  // cannot split from loadConfig/boot): /data/backups when DATABASE_PATH is
  // unset (the resolver defaults to /data/morrow.db).
  return path.resolve(path.dirname(resolveDatabasePath()), "backups");
}

function resolveSecretsDir(): string {
  // Matches config.ts secretDir()/loadConfig() (/data/secrets), so the
  // overlap check below compares against the directory readSecret uses.
  // Blank/whitespace-only SECRETS_DIR counts as unset.
  return trimmedPathValue(process.env["SECRETS_DIR"]) ?? "/data/secrets";
}

/**
 * Refuse a backup directory that overlaps the secret directory in either
 * direction, so an operator typo can never produce a backup archive that
 * contains secret file material.
 */
export function assertBackupDirOutsideSecrets(
  backupDir: string = resolveBackupDir(),
  secretsDir: string = resolveSecretsDir(),
): void {
  // Canonicalize both sides (nearest-existing-ancestor realpath) so a
  // symlinked BACKUP_DIR pointing into SECRETS_DIR is caught, as is a
  // not-yet-created nested path under an existing secrets ancestor.
  const backup = canonicalizePathForComparison(backupDir);
  const secrets = canonicalizePathForComparison(secretsDir);
  const overlaps =
    backup === secrets ||
    backup.startsWith(secrets + path.sep) ||
    secrets.startsWith(backup + path.sep);
  if (overlaps) {
    throw new BackupVerificationError([
      "BACKUP_DIR must not overlap SECRETS_DIR (secret files must never enter a backup)",
    ]);
  }
}

/**
 * Canary for tests and export diagnostics. Returns exact hits for legacy
 * provider-credential table markers and any supplied secret values (e.g. a key
 * read from SECRETS_DIR). An empty array means the backup is clean.
 */
export function findBackupSecretLeaks(
  input: string | Uint8Array,
  secrets: readonly string[] = [],
): string[] {
  const text =
    typeof input === "string"
      ? input
      : new TextDecoder("utf-8", { fatal: false }).decode(input);
  const hits: string[] = [];
  for (const marker of PROVIDER_BACKUP_CANARY_MARKERS) {
    if (text.includes(marker)) hits.push(marker);
  }
  for (const secret of secrets) {
    // Short strings produce false positives in JSON metadata; only real key
    // material is long enough to search for.
    if (secret.length >= 8 && text.includes(secret)) {
      hits.push("provider-key-material");
    }
  }
  return [...new Set(hits)];
}

/**
 * HMAC key lives OUTSIDE the backup dir (§8): `SECRETS_DIR/backup_hmac_key`
 * (0600, written by deploy/init-env.sh or the operator) or BACKUP_HMAC_KEY
 * env. Returns null when unconfigured (exports are then SHA-256 only).
 */
export function resolveHmacKey(): string | null {
  return readSecret("BACKUP_HMAC_KEY", "backup_hmac_key", {
    disallowInsideDir: resolveBackupDir(),
  });
}

/**
 * Age recipients: set BACKUP_AGE_RECIPIENT (age1…) or pass
 * `options.ageRecipient`. Exports are then written as a real age envelope
 * (`*.json.age`). Restores need BACKUP_AGE_IDENTITY (AGE-SECRET-KEY-1…) in
 * the environment or `SECRETS_DIR/backup_age_identity`; the plaintext never
 * touches disk when encryption is enabled.
 */
export function resolveAgeRecipient(explicit?: string | null): string | null {
  if (explicit && explicit.trim() !== "") return explicit.trim();
  const fromEnv = process.env["BACKUP_AGE_RECIPIENT"];
  return fromEnv && fromEnv.trim() !== "" ? fromEnv.trim() : null;
}

export function resolveAgeIdentity(): string | null {
  return readSecret("BACKUP_AGE_IDENTITY", "backup_age_identity", {
    disallowInsideDir: resolveBackupDir(),
  });
}

/** `morrow-20261102T120000000Z-a1b2c3.json[.age]` — generated, never input. */
export function backupFileStamp(exportedAt: string): string {
  return exportedAt.replaceAll("-", "").replaceAll(":", "").replace(".", "");
}

export function backupFileName(exportedAt: string, encrypted = false): string {
  const stamp = backupFileStamp(exportedAt);
  if (!/^\d{8}T\d{9}Z$/.test(stamp)) {
    throw new RangeError(`cannot build a backup filename from ${exportedAt}`);
  }
  return `morrow-${stamp}-${randomBytes(3).toString("hex")}.json${encrypted ? ".age" : ""}`;
}

const SAFE_BACKUP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,128}\.json(?:\.age)?$/;

function isAgeCiphertext(bytes: Uint8Array): boolean {
  return new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.slice(0, 64))
    .startsWith("age-encryption.org/v1");
}

/** Decrypt an age envelope when the server holds the matching identity. */
export async function decryptAgeBackup(
  bytes: Uint8Array,
  identity: string | null = resolveAgeIdentity(),
): Promise<Uint8Array> {
  if (!identity) {
    throw new BackupVerificationError([
      "backup is age-encrypted but BACKUP_AGE_IDENTITY is not configured",
    ]);
  }
  try {
    const decrypter = new Decrypter();
    // A standard age identity file may carry several keys (one per line)
    // plus blank lines and `#` comments. Add each key line individually;
    // a single-line secret behaves exactly as before.
    for (const rawLine of identity.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "" || line.startsWith("#")) continue;
      decrypter.addIdentity(line);
    }
    return await decrypter.decrypt(bytes);
  } catch (err) {
    throw new BackupVerificationError([
      `age decryption failed: ${err instanceof Error ? err.message : String(err)}`,
    ]);
  }
}

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`unsafe identifier: ${name}`);
  }
  return `"${name}"`;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** SELECT only the allowlisted columns, in a deterministic row order. */
export function readBackupDataFromDb(db: BackupDb): BackupData {
  const pick = (table: BackupTableKey): BackupRow[] => {
    const columns = BACKUP_TABLE_ALLOWLIST[table];
    const selected = columns.map(quoteIdent).join(", ");
    const physical = quoteIdent(BACKUP_PHYSICAL_TABLE[table]);
    const rows = (
      table === "activity"
        ? db
            .prepare(
              `SELECT ${selected} FROM ${physical} ORDER BY seq DESC LIMIT ?`,
            )
            .all(BACKUP_ACTIVITY_LIMIT)
        : db
            .prepare(
              `SELECT ${selected} FROM ${physical} ORDER BY ${BACKUP_ROW_ORDER[table]}`,
            )
            .all()
    ) as Array<Record<string, unknown>>;
    // The activity cap reads newest-first; restore the canonical ascending
    // order so backup bytes stay deterministic.
    if (table === "activity") rows.reverse();
    return rows.map((row) => {
      const out: BackupRow = {};
      for (const column of columns) {
        const value = row[column];
        out[column] =
          value === undefined
            ? null
            : (value as string | number | boolean | null);
      }
      return out;
    });
  };

  const settingsRows = db
    .prepare("SELECT key, value FROM settings WHERE deleted_at IS NULL")
    .all() as Array<{ key: string; value: string }>;
  const rawSettings: Record<string, unknown> = {};
  // Sorted keys keep the canonical export bytes deterministic.
  for (const row of settingsRows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))) {
    try {
      rawSettings[row.key] = JSON.parse(row.value);
    } catch {
      rawSettings[row.key] = row.value;
    }
  }

  return sanitizeBackupData({
    lists: pick("lists"),
    listMembers: pick("listMembers"),
    tags: pick("tags"),
    dailyNotes: pick("dailyNotes"),
    tasks: pick("tasks"),
    taskTags: pick("taskTags"),
    subtasks: pick("subtasks"),
    taskCompletions: pick("taskCompletions"),
    taskRecurrenceExceptions: pick("taskRecurrenceExceptions"),
    settings: rawSettings,
    activity: pick("activity"),
  });
}

/**
 * Export snapshot primitive: every allowlisted table + settings is read inside
 * one SQLite read transaction. In WAL mode that pins a single snapshot, so a
 * concurrent writer cannot produce a torn export (tasks from one revision,
 * activity from another). `exportBackup` uses this for manual and nightly runs.
 */
export function readBackupDataSnapshot(db: BackupDb): BackupData {
  const run = db.transaction(() => readBackupDataFromDb(db));
  return run();
}

/**
 * Source activity total + oldest retained `seq` for the export cap, read
 * from the same tables `readBackupDataFromDb` caps. Call inside the export
 * snapshot transaction so the metadata describes the same rows the
 * document contains.
 */
export function readBackupActivityMetadata(
  db: BackupDb,
): Pick<Required<BackupPayload>, "activityTotalAtExport" | "activityOldestSeq"> {
  const totalRow = db.prepare("SELECT COUNT(*) AS n FROM activity").get() as
    | { n?: unknown }
    | undefined;
  const total =
    typeof totalRow?.n === "number" && Number.isSafeInteger(totalRow.n)
      ? totalRow.n
      : Number(totalRow?.n ?? 0);
  const oldestRow = db
    .prepare(
      `SELECT MIN(seq) AS s FROM (SELECT seq FROM activity ORDER BY seq DESC LIMIT ?)`,
    )
    .get(BACKUP_ACTIVITY_LIMIT) as { s?: unknown } | undefined;
  const oldest =
    typeof oldestRow?.s === "number" && Number.isSafeInteger(oldestRow.s)
      ? oldestRow.s
      : null;
  return {
    activityTotalAtExport: total,
    activityOldestSeq: total === 0 ? null : oldest,
  };
}

/**
 * Export snapshot + truncation metadata in ONE read transaction (WAL pins a
 * single snapshot), so a concurrent writer cannot make the counted total
 * disagree with the exported rows.
 */
export function readBackupSnapshotWithActivityMetadata(db: BackupDb): {
  data: BackupData;
  activityTotalAtExport: number;
  activityOldestSeq: number | null;
} {
  const run = db.transaction(() => ({
    data: readBackupDataFromDb(db),
    ...readBackupActivityMetadata(db),
  }));
  return run();
}

// ---------------------------------------------------------------------------
// Upload parsing with JSON caps (§8: byte cap, depth/node/string caps)
// ---------------------------------------------------------------------------

export interface BackupJsonLimits {
  maxDepth?: number;
  maxNodes?: number;
  maxStringChars?: number;
}

/**
 * Structural caps' built-in values. `maxNodes` here is only the DEFAULT
 * (2,500,000); the effective cap is resolved from `BACKUP_MAX_NODES` at
 * parse time (see `resolveBackupMaxNodes`) unless a caller injects an
 * explicit `maxNodes` for tests. Depth/string caps stay fixed.
 */
export const BACKUP_JSON_LIMITS: Required<BackupJsonLimits> = {
  maxDepth: 64,
  maxNodes: BACKUP_MAX_NODES_DEFAULT,
  maxStringChars: 1_000_000,
};

/**
 * JSON.parse + structural caps. Depth covers nesting (a 10k-deep payload
 * must not blow the stack); node count covers object/array breadth; string
 * length covers a single giant notes/blob field. An explicit
 * `limits.maxNodes` wins; otherwise the node cap comes from
 * `BACKUP_MAX_NODES` (default {@link BACKUP_MAX_NODES_DEFAULT}).
 */
export function parseJsonWithLimits(
  text: string,
  limits: BackupJsonLimits = {},
): unknown {
  const { maxDepth, maxStringChars } = {
    ...BACKUP_JSON_LIMITS,
    ...limits,
  };
  const maxNodes = limits.maxNodes ?? resolveBackupMaxNodes();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new BackupVerificationError([
      `backup is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    ]);
  }
  let nodes = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 1 }];
  while (stack.length > 0) {
    const { value: current, depth } = stack.pop() as {
      value: unknown;
      depth: number;
    };
    nodes += 1;
    if (nodes > maxNodes) {
      throw new BackupVerificationError([
        `backup exceeds JSON node limit (${maxNodes})`,
      ]);
    }
    if (depth > maxDepth) {
      throw new BackupVerificationError([
        `backup exceeds JSON depth limit (${maxDepth})`,
      ]);
    }
    if (typeof current === "string") {
      if (current.length > maxStringChars) {
        throw new BackupVerificationError([
          `backup string exceeds length limit (${maxStringChars} chars)`,
        ]);
      }
    } else if (Array.isArray(current)) {
      for (const entry of current) stack.push({ value: entry, depth: depth + 1 });
    } else if (current !== null && typeof current === "object") {
      for (const entry of Object.values(current)) {
        stack.push({ value: entry, depth: depth + 1 });
      }
    }
  }
  return value;
}

/**
 * Full upload gate for `POST /api/backup/import`: size cap → UTF-8 →
 * JSON caps → exact-byte + optional HMAC verification. Throws
 * BackupVerificationError (mapped to 400/413 by the route).
 */
export function verifyUploadBackup(
  input: string | Uint8Array,
  options: VerifyBackupOptions & BackupJsonLimits = {},
): BackupDocument {
  const bytes =
    typeof input === "string" ? new TextEncoder().encode(input) : input;
  if (isAgeCiphertext(bytes)) {
    throw new BackupVerificationError([
      "backup is age-encrypted; use the async restore path so the server can decrypt it",
    ]);
  }
  const maxBytes = options.maxBytes ?? resolveBackupMaxBytes();
  if (bytes.byteLength > maxBytes) {
    throw new BackupVerificationError([
      `backup exceeds ${maxBytes} byte limit`,
    ]);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new BackupVerificationError(["backup is not valid UTF-8"]);
  }
  const parsed = parseJsonWithLimits(text, options);
  const hmacKey = options.hmacKey ?? resolveHmacKey() ?? undefined;
  const result = verifyParsedBackup(parsed, bytes, { ...options, hmacKey });
  if (!result.ok || !result.document) {
    throw new BackupVerificationError(result.errors);
  }
  return result.document;
}

/**
 * Async upload gate used by REST/restore: transparently decrypts age
 * envelopes with BACKUP_AGE_IDENTITY, then applies the same exact-byte
 * checks. The sync variant remains for tests and callers that only accept
 * plaintext.
 */
export async function verifyUploadBackupAsync(
  input: string | Uint8Array,
  options: VerifyBackupOptions & BackupJsonLimits = {},
): Promise<BackupDocument> {
  const bytes =
    typeof input === "string" ? new TextEncoder().encode(input) : input;
  const plaintext = isAgeCiphertext(bytes)
    ? await decryptAgeBackup(bytes)
    : bytes;
  return verifyUploadBackup(plaintext, options);
}

// ---------------------------------------------------------------------------
// Export: DB → canonical JSON file + backup_runs ledger
// ---------------------------------------------------------------------------

/**
 * Logger seam for export diagnostics (same shape as SchedulerLogger and
 * Fastify's req.log/app.log): structured object first, message second.
 * When omitted, `buildBackupBytes` falls back to `console.error` so direct
 * callers and tests are unchanged.
 */
export interface BackupLogger {
  error: (obj: Record<string, unknown>, msg?: string) => void;
  warn?: (obj: Record<string, unknown>, msg?: string) => void;
}

export interface ExportBackupOptions extends CreateBackupOptions {
  /** Export-diagnostics logger; defaults to console.error when absent. */
  logger?: BackupLogger;
  backupDir?: string;
  /** backup_runs.status: 'manual' | 'nightly' | 'pre-restore'. */
  status?: string;
  /** age1… recipient; exports become `.json.age`. */
  ageRecipient?: string | null;
  /**
   * Effective restore byte cap used for the restorability check (defaults to
   * `BACKUP_MAX_MB` via `resolveBackupMaxBytes()`). Injectable for tests.
   */
  restoreMaxBytes?: number;
  /**
   * Effective restore JSON node cap used for the restorability check
   * (defaults to `BACKUP_MAX_NODES` via `resolveBackupMaxNodes()`).
   * Injectable for tests.
   */
  restoreMaxNodes?: number;
}

/**
 * Whether a freshly built backup would still pass the restore gates
 * (`verifyUploadBackup`): plaintext byte cap plus the effective JSON node
 * cap (`BACKUP_MAX_NODES` via `resolveBackupMaxNodes()`, unless injected).
 * String-length overflow is not reported here because export sanitization
 * already truncates strings to that cap.
 */
export interface BackupRestorability {
  restorable: boolean;
  /** Plaintext (pre-age-encryption) byte length of the canonical document. */
  bytes: number;
  /** JSON node count of the document (same counting as `parseJsonWithLimits`). */
  jsonNodes: number;
  maxBytes: number;
  maxNodes: number;
  reasons: string[];
}

/**
 * Count JSON nodes exactly as `parseJsonWithLimits` does (every value,
 * root included; object keys are not nodes), stopping as soon as the count
 * exceeds `cap` so an oversized export stays cheap to judge.
 */
export function countBackupJsonNodes(value: unknown, cap: number): number {
  let nodes = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    nodes += 1;
    if (nodes > cap) return nodes;
    if (Array.isArray(current)) {
      for (const entry of current) stack.push(entry);
    } else if (current !== null && typeof current === "object") {
      for (const entry of Object.values(current)) stack.push(entry);
    }
  }
  return nodes;
}

export function backupRestorability(
  value: unknown,
  byteLength: number,
  limits: { maxBytes?: number; maxNodes?: number } = {},
): BackupRestorability {
  const maxBytes = limits.maxBytes ?? resolveBackupMaxBytes();
  const maxNodes = limits.maxNodes ?? resolveBackupMaxNodes();
  const jsonNodes = countBackupJsonNodes(value, maxNodes);
  const reasons: string[] = [];
  if (byteLength > maxBytes) {
    reasons.push(
      `backup is ${byteLength} bytes, exceeding the restore byte cap of ${maxBytes} bytes`,
    );
  }
  if (jsonNodes > maxNodes) {
    reasons.push(
      `backup has more than ${maxNodes} JSON nodes, exceeding the restore node cap of ${maxNodes}`,
    );
  }
  return {
    restorable: reasons.length === 0,
    bytes: byteLength,
    jsonNodes,
    maxBytes,
    maxNodes,
    reasons,
  };
}

export interface BackupBytesResult {
  document: BackupDocument;
  /** Ciphertext when age is enabled, otherwise canonical JSON. */
  bytes: Uint8Array;
  name: string;
  sha256: string;
  encrypted: boolean;
  age: { enabled: boolean; recipient: string | null } | null;
  /**
   * Would this backup still pass the restore size/node gates? Additive:
   * exports over a cap are still returned (with a loud error log in
   * `buildBackupBytes` - `opts.logger` or `console.error`), but callers can
   * surface `restorable: false`.
   */
  restorability: BackupRestorability;
}

export interface BackupExportResult extends BackupBytesResult {
  path: string;
  bytesWritten: number;
  backupRunId: string;
}

/** Best-effort fsync of a freshly written backup file. */
function fsyncFile(filePath: string): void {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Fsync is durability best-effort (e.g. :memory: test doubles never land here).
  }
}

export function recordBackupRun(
  db: BackupDb,
  entry: {
    path: string;
    sha256: string;
    bytes: number;
    schemaVersion?: number;
    createdAt?: string;
    status?: string;
  },
): string {
  const id = newId();
  db.prepare(
    `INSERT INTO backup_runs (id, path, sha256, bytes, schema_version, created_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    entry.path,
    entry.sha256,
    entry.bytes,
    entry.schemaVersion ?? BACKUP_SCHEMA_VERSION,
    entry.createdAt ?? new Date().toISOString(),
    entry.status ?? "manual",
  );
  return id;
}

/**
 * Pure backup byte builder: read the allowlisted tables and return the
 * canonical (or age-encrypted) bytes. It never creates a file, a directory, or
 * a `backup_runs` row. `GET /api/backup/export` uses this path;
 * `POST /api/backup/run` adds persistence on top.
 */
export async function buildBackupBytes(
  db?: BackupDb | ExportBackupOptions,
  options: ExportBackupOptions = {},
): Promise<BackupBytesResult> {
  const { handle, opts } = normalizeDbArg(db, options);
  const sqlite = handle ?? getSingletonDb();
  // One read transaction pins a consistent WAL snapshot; a concurrent write
  // can no longer make the exported tables disagree with each other (or the
  // counted activity total disagree with the retained rows).
  const { data, activityTotalAtExport, activityOldestSeq } =
    readBackupSnapshotWithActivityMetadata(sqlite);
  const hmacKey = opts.hmacKey ?? resolveHmacKey() ?? undefined;
  const ageRecipient = resolveAgeRecipient(opts.ageRecipient);
  const { document, bytes: plaintext } = createBackupDocument(data, {
    exportedAt: opts.exportedAt,
    appVersion: opts.appVersion,
    schemaVersion: opts.schemaVersion,
    activityTotalAtExport,
    activityOldestSeq,
    hmacKey,
  });
  let bytes = plaintext;
  if (ageRecipient) {
    // Configured-but-invalid recipient: typed 503, never a generic 500
    // from the age library and never a plaintext fallback.
    if (!isValidAgeRecipient(ageRecipient)) {
      throw new BackupEncryptionUnavailableError(ageRecipient);
    }
    try {
      const encrypter = new Encrypter();
      encrypter.addRecipient(ageRecipient);
      bytes = await encrypter.encrypt(plaintext);
    } catch (err) {
      if (err instanceof BackupEncryptionUnavailableError) throw err;
      throw new BackupEncryptionUnavailableError(
        ageRecipient,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  const fileSha256 = sha256Hex(bytes);
  const name = backupFileName(document.exportedAt, Boolean(ageRecipient));
  // Restorability is judged on the plaintext document: the restore gates
  // (byte cap, JSON node cap) apply after age decryption, so the ciphertext
  // length is irrelevant. An over-cap export is still returned, but loudly:
  // every path through here (HTTP export, nightly run, pre-restore snapshot)
  // logs it, and the HTTP handler mirrors it as a response header.
  const restorability = backupRestorability(document, plaintext.byteLength, {
    maxBytes: opts.restoreMaxBytes,
    maxNodes: opts.restoreMaxNodes,
  });
  if (!restorability.restorable) {
    const message =
      `backup_not_restorable: name=${name} sha256=${fileSha256} ` +
      `documentSha256=${document.sha256} bytes=${restorability.bytes} ` +
      `restoreMaxBytes=${restorability.maxBytes} ` +
      `jsonNodes=${restorability.jsonNodes} restoreMaxNodes=${restorability.maxNodes} ` +
      `reasons=${restorability.reasons.join("; ")}`;
    if (opts.logger?.error) {
      opts.logger.error(
        {
          name,
          sha256: fileSha256,
          documentSha256: document.sha256,
        },
        message,
      );
    } else {
      console.error(message);
    }
  }
  // A truncated backup is still restorable (the restore path warns about the
  // cut), so this never flips the HTTP handler's restorable header — it only
  // makes the export-side cut loud in the operator log, like the caps above.
  const truncation = backupActivityTruncation(document);
  if (truncation.truncated) {
    const message =
      `backup_activity_truncated: name=${name} sha256=${fileSha256} ` +
      `documentSha256=${document.sha256} ` +
      `retainedActivity=${truncation.retained} ` +
      `activityTotalAtExport=${truncation.activityTotalAtExport} ` +
      `activityOldestSeq=${truncation.activityOldestSeq}`;
    if (opts.logger?.error) {
      opts.logger.error(
        {
          name,
          sha256: fileSha256,
          documentSha256: document.sha256,
          retainedActivity: truncation.retained,
          activityTotalAtExport: truncation.activityTotalAtExport,
          activityOldestSeq: truncation.activityOldestSeq,
        },
        message,
      );
    } else {
      console.error(message);
    }
  }
  return {
    document,
    bytes,
    name,
    sha256: fileSha256,
    encrypted: Boolean(ageRecipient),
    age: ageRecipient
      ? { enabled: true, recipient: ageRecipient }
      : null,
    restorability,
  };
}

/**
 * Read the allowlisted tables, build the canonical document (§3), write it
 * to `${BACKUP_DIR}/morrow-<stamp>-<rand>.json` (0600, fsynced), and record
 * a `backup_runs` row. Never exports users/sessions/push/scheduler state —
 * see BACKUP_TABLE_ALLOWLIST.
 */
export async function exportBackup(
  db?: BackupDb | ExportBackupOptions,
  options: ExportBackupOptions = {},
): Promise<BackupExportResult> {
  const { handle, opts } = normalizeDbArg(db, options);
  const sqlite = handle ?? getSingletonDb();
  const built = await buildBackupBytes(sqlite, opts);
  const { bytes, name, sha256: fileSha256 } = built;

  const backupDir = path.resolve(opts.backupDir ?? resolveBackupDir());
  // Secret files live under SECRETS_DIR; never let BACKUP_DIR overlap it (or a
  // future directory walk would copy secret material).
  assertBackupDirOutsideSecrets(backupDir);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  if (!SAFE_BACKUP_NAME.test(name)) {
    throw new Error(`generated unsafe backup filename: ${name}`);
  }
  const fullPath = path.join(backupDir, name);
  fs.writeFileSync(fullPath, Buffer.from(bytes), { mode: 0o600 });
  fs.chmodSync(fullPath, 0o600);
  fsyncFile(fullPath);

  const backupRunId = recordBackupRun(sqlite, {
    path: fullPath,
    sha256: fileSha256,
    bytes: bytes.byteLength,
    status: opts.status ?? "manual",
  });

  return {
    ...built,
    path: fullPath,
    bytesWritten: bytes.byteLength,
    backupRunId,
  };
}

function normalizeDbArg(
  db: BackupDb | ExportBackupOptions | undefined,
  options: ExportBackupOptions,
): { handle: BackupDb | null; opts: ExportBackupOptions } {
  if (db && typeof (db as BackupDb).prepare === "function") {
    return { handle: db as BackupDb, opts: options };
  }
  return { handle: null, opts: (db as ExportBackupOptions | undefined) ?? options };
}

function getSingletonDb(): BackupDb {
  return getDb() as unknown as BackupDb;
}

// ---------------------------------------------------------------------------
// backup_runs ledger + retention (14 daily / 8 weekly / 6 monthly)
// ---------------------------------------------------------------------------

export interface BackupRunEntry {
  id: string;
  /** Absolute file path (never served raw; download resolves + contains). */
  path: string;
  name: string;
  sha256: string;
  bytes: number;
  schemaVersion: number;
  createdAt: string;
  status: string;
  fileExists: boolean;
}

export function listBackupRuns(
  db?: BackupDb,
  options: { limit?: number; includePruned?: boolean } = {},
): BackupRunEntry[] {
  const sqlite = db ?? getSingletonDb();
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
  const rows = sqlite
    .prepare("SELECT * FROM backup_runs ORDER BY created_at DESC LIMIT ?")
    .all(limit) as Array<{
    id: string;
    path: string;
    sha256: string;
    bytes: number;
    schema_version: number;
    created_at: string;
    status: string;
  }>;
  const out: BackupRunEntry[] = [];
  for (const row of rows) {
    if (row.status === "pruned" && !options.includePruned) continue;
    out.push({
      id: row.id,
      path: row.path,
      name: path.basename(row.path),
      sha256: row.sha256,
      bytes: row.bytes,
      schemaVersion: row.schema_version,
      createdAt: row.created_at,
      status: row.status,
      fileExists: (() => {
        try {
          return fs.existsSync(row.path);
        } catch {
          return false;
        }
      })(),
    });
  }
  return out;
}

export function getBackupRun(
  db: BackupDb | undefined,
  id: string,
): BackupRunEntry | null {
  if (!id || typeof id !== "string" || id.length > 64 || !/^[A-Za-z0-9_-]+$/.test(id)) {
    return null;
  }
  const sqlite = db ?? getSingletonDb();
  const row = sqlite.prepare("SELECT * FROM backup_runs WHERE id = ?").get(id) as {
    id: string;
    path: string;
    sha256: string;
    bytes: number;
    schema_version: number;
    created_at: string;
    status: string;
  } | undefined;
  if (!row || row.status === "pruned") return null;
  let fileExists = false;
  try {
    fileExists = fs.existsSync(row.path);
  } catch {
    fileExists = false;
  }
  return {
    id: row.id,
    path: row.path,
    name: path.basename(row.path),
    sha256: row.sha256,
    bytes: row.bytes,
    schemaVersion: row.schema_version,
    createdAt: row.created_at,
    status: row.status,
    fileExists,
  };
}

/** Read a run's file after containing it inside the backup dir. */
export function readBackupRunFile(
  db: BackupDb | undefined,
  id: string,
  backupDir?: string,
): { entry: BackupRunEntry; bytes: Buffer } {
  const entry = getBackupRun(db, id);
  if (!entry) {
    throw new BackupVerificationError([`unknown backup run: ${id}`]);
  }
  // Compare real paths: a symlinked BACKUP_DIR or backup file would otherwise
  // pass the lexical containment check while pointing outside it.
  let dir: string;
  let resolved: string;
  try {
    dir = fs.realpathSync(path.resolve(backupDir ?? resolveBackupDir()));
    resolved = fs.realpathSync(path.resolve(entry.path));
  } catch {
    throw new BackupVerificationError(["backup file is missing from disk"]);
  }
  if (resolved !== dir && !resolved.startsWith(dir + path.sep)) {
    throw new BackupVerificationError(["backup run path escapes BACKUP_DIR"]);
  }
  if (!SAFE_BACKUP_NAME.test(path.basename(resolved))) {
    throw new BackupVerificationError(["backup run has an unsafe filename"]);
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(resolved);
  } catch {
    throw new BackupVerificationError(["backup file is missing from disk"]);
  }
  return { entry, bytes };
}

export interface RetentionEntry {
  id: string;
  createdAt: string;
  /**
   * File mtime (ms epoch) used only as the effective timestamp when
   * `createdAt` is unparseable. `pruneBackups` supplies it from disk;
   * pure selector callers may omit it.
   */
  mtimeMs?: number;
}

export const RETENTION_DAILY_DAYS = 14;
export const RETENTION_WEEKLY_WEEKS = 8;
export const RETENTION_MONTHLY_MONTHS = 6;

const DAY_MS = 86_400_000;

function isoWeekKey(when: Date): string {
  const t = new Date(Date.UTC(when.getUTCFullYear(), when.getUTCMonth(), when.getUTCDate()));
  const day = (t.getUTCDay() + 6) % 7;
  t.setUTCDate(t.getUTCDate() - day + 3);
  const first = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
  const firstDay = (first.getUTCDay() + 6) % 7;
  first.setUTCDate(first.getUTCDate() - firstDay + 3);
  const week = 1 + Math.round((t.getTime() - first.getTime()) / (7 * DAY_MS));
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/**
 * Pure retention selector (14 daily + 8 weekly + 6 monthly): newest backup
 * per day inside 14d, per ISO week inside the next 8w, per month inside the
 * next 6mo; everything older or redundant is pruned.
 *
 * Floor: the newest backup overall is never pruned, even when it is
 * unparseable-dated or past every window. Its effective timestamp is
 * `createdAt` where parseable, otherwise the file mtime (`mtimeMs`).
 * Without any parseable timestamp the first entry in newest-first order
 * is kept, so a simultaneous all-garbage prune cannot delete everything.
 */
export function selectBackupsToRetain(
  entries: RetentionEntry[],
  nowMs: number = Date.now(),
): { keep: string[]; prune: string[] } {
  const sorted = [...entries].sort((a, b) =>
    a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
  );
  const effectiveMs = (entry: RetentionEntry): number => {
    const parsedMs = Date.parse(entry.createdAt);
    if (Number.isFinite(parsedMs)) return parsedMs;
    return entry.mtimeMs !== undefined && Number.isFinite(entry.mtimeMs)
      ? entry.mtimeMs
      : Number.NaN;
  };
  let newestId: string | null = null;
  let newestMs = Number.NEGATIVE_INFINITY;
  for (const entry of sorted) {
    const ms = effectiveMs(entry);
    if (Number.isFinite(ms) && ms > newestMs) {
      newestMs = ms;
      newestId = entry.id;
    }
  }
  newestId ??= sorted[0]?.id ?? null;
  const dailyWindowMs = RETENTION_DAILY_DAYS * DAY_MS;
  const weeklyWindowMs = dailyWindowMs + RETENTION_WEEKLY_WEEKS * 7 * DAY_MS;
  const monthlyWindowMs = weeklyWindowMs + RETENTION_MONTHLY_MONTHS * 30 * DAY_MS;
  const seenDaily = new Set<string>();
  const seenWeekly = new Set<string>();
  const seenMonthly = new Set<string>();
  const keep: string[] = [];
  const prune: string[] = [];
  for (const entry of sorted) {
    const ms = Date.parse(entry.createdAt);
    if (entry.id === newestId) {
      keep.push(entry.id);
      // The floor entry still occupies its retention bucket so a
      // same-day/week/month older backup prunes normally instead of
      // being kept as that bucket's newest.
      if (Number.isFinite(ms)) {
        const age = nowMs - ms;
        if (age >= 0 && age <= dailyWindowMs) {
          seenDaily.add(`d:${entry.createdAt.slice(0, 10)}`);
        } else if (age > dailyWindowMs && age <= weeklyWindowMs) {
          seenWeekly.add(`w:${isoWeekKey(new Date(ms))}`);
        } else if (age > weeklyWindowMs && age <= monthlyWindowMs) {
          seenMonthly.add(`m:${entry.createdAt.slice(0, 7)}`);
        }
      }
      continue;
    }
    if (!Number.isFinite(ms)) {
      prune.push(entry.id);
      continue;
    }
    const age = nowMs - ms;
    if (age < 0) {
      keep.push(entry.id); // future-dated: keep, never prune blindly
      continue;
    }
    const when = new Date(ms);
    if (age <= dailyWindowMs) {
      const key = `d:${entry.createdAt.slice(0, 10)}`;
      if (seenDaily.has(key)) prune.push(entry.id);
      else {
        seenDaily.add(key);
        keep.push(entry.id);
      }
    } else if (age <= weeklyWindowMs) {
      const key = `w:${isoWeekKey(when)}`;
      if (seenWeekly.has(key)) prune.push(entry.id);
      else {
        seenWeekly.add(key);
        keep.push(entry.id);
      }
    } else if (age <= monthlyWindowMs) {
      const key = `m:${entry.createdAt.slice(0, 7)}`;
      if (seenMonthly.has(key)) prune.push(entry.id);
      else {
        seenMonthly.add(key);
        keep.push(entry.id);
      }
    } else {
      prune.push(entry.id);
    }
  }
  return { keep, prune };
}

export interface PruneResult {
  kept: string[];
  pruned: Array<{ id: string; path: string }>;
}

/** Delete pruned files + their `backup_runs` rows. Returns both lists. */
export function pruneBackups(
  db?: BackupDb,
  backupDir?: string,
  nowMs: number = Date.now(),
): PruneResult {
  const sqlite = db ?? getSingletonDb();
  const dir = path.resolve(backupDir ?? resolveBackupDir());
  // Resolve the directory once. A symlinked BACKUP_DIR is intentional, but a
  // symlinked parent *inside* it must not let a ledger row delete an outside
  // file. This mirrors readBackupRunFile's containment check.
  let dirReal: string;
  try {
    dirReal = fs.realpathSync(dir);
  } catch {
    dirReal = dir;
  }
  let rows: Array<{ id: string; path: string; created_at: string; status: string }> = [];
  try {
    rows = sqlite
      .prepare("SELECT id, path, created_at, status FROM backup_runs WHERE status != 'pruned'")
      .all() as Array<{ id: string; path: string; created_at: string; status: string }>;
  } catch {
    return { kept: [], pruned: [] };
  }
  // Safety net: a pre-restore snapshot is the undo button for a restore.
  // Never prune one inside its first 7 days, even on a crowded same-day.
  const protectedIds = new Set(
    rows
      .filter((r) => r.status === "pre-restore" && nowMs - Date.parse(r.created_at) < 7 * DAY_MS)
      .map((r) => r.id),
  );
  const { keep, prune } = selectBackupsToRetain(
    rows.map((r) => {
      // File mtime is the retention floor's fallback timestamp for rows
      // whose created_at does not parse.
      let mtimeMs: number | undefined;
      try {
        mtimeMs = fs.statSync(r.path).mtimeMs;
      } catch {
        try {
          mtimeMs = fs.lstatSync(r.path).mtimeMs;
        } catch {
          mtimeMs = undefined;
        }
      }
      return { id: r.id, createdAt: r.created_at, mtimeMs };
    }),
    nowMs,
  );
  const kept = [...keep, ...[...protectedIds].filter((id) => !keep.includes(id))];
  const pruneFinal = prune.filter((id) => !protectedIds.has(id));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const pruned: Array<{ id: string; path: string }> = [];
  // Files are only COLLECTED inside the transaction; they are unlinked
  // after a successful commit. A rollback (e.g. a failing DELETE) then
  // leaves every file — and its ledger row — untouched instead of
  // orphaning rows whose bytes are already gone.
  const filesToUnlink: string[] = [];
  const tx = sqlite.transaction(() => {
    for (const id of pruneFinal) {
      const row = byId.get(id);
      if (!row) continue;
      const resolved = path.resolve(row.path);
      let parentReal: string;
      try {
        parentReal = fs.realpathSync(path.dirname(resolved));
      } catch {
        // Cannot prove containment: keep both the file and its ledger row.
        kept.push(id);
        continue;
      }
      if (
        parentReal !== dirReal &&
        !parentReal.startsWith(dirReal + path.sep)
      ) {
        kept.push(id);
        continue;
      }
      try {
        // lstat, not stat: a symlinked file must not be followed out of the
        // directory even when its lexical parent is contained.
        const stat = fs.lstatSync(resolved);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          kept.push(id);
          continue;
        }
        filesToUnlink.push(resolved);
      } catch (error) {
        // A genuinely missing file inside a contained directory still drops
        // its ledger row. Any other error is a containment/IO failure.
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          kept.push(id);
          continue;
        }
      }
      sqlite.prepare("DELETE FROM backup_runs WHERE id = ?").run(id);
      pruned.push({ id, path: row.path });
    }
  });
  tx();
  for (const file of filesToUnlink) {
    try {
      fs.unlinkSync(file);
    } catch {
      // Best-effort after commit: the ledger row is already gone, so a
      // failed unlink leaves an untracked orphan file rather than a
      // dangling row pointing at a missing backup.
    }
  }
  return { kept, pruned };
}

/**
 * Restorability of a stored backup file's bytes, judged exactly like a fresh
 * export (plaintext byte/node caps; age envelopes are decrypted first when
 * an identity is configured). Returns null when the bytes cannot be judged
 * (undecryptable age file without BACKUP_AGE_IDENTITY, or not JSON) - the
 * download route then sends `x-morrow-backup-restorable: unknown` rather
 * than guessing.
 */
export async function backupRestorabilityForBytes(
  bytes: Uint8Array,
): Promise<BackupRestorability | null> {
  let plaintext: Uint8Array = bytes;
  if (isAgeCiphertext(bytes)) {
    try {
      plaintext = await decryptAgeBackup(bytes);
    } catch {
      return null;
    }
  }
  try {
    const document: unknown = JSON.parse(
      new TextDecoder().decode(plaintext),
    );
    return backupRestorability(document, plaintext.byteLength);
  } catch {
    return null;
  }
}

/** Manual/nightly snapshot: export + enforce retention. */
export async function runBackupNow(
  db?: BackupDb,
  options: ExportBackupOptions = {},
): Promise<{
  run: BackupRunEntry;
  pruned: Array<{ id: string; path: string }>;
  /** Whether the just-written snapshot would still pass the restore gates. */
  restorability: BackupRestorability;
}> {
  const sqlite = (db as BackupDb | undefined) ?? getSingletonDb();
  const exported = await exportBackup(sqlite, {
    ...options,
    status: options.status ?? "nightly",
  });
  const { pruned } = pruneBackups(sqlite, options.backupDir);
  const run = getBackupRun(sqlite, exported.backupRunId) as BackupRunEntry;
  // `/api/backup/run` exposes this list. The id is the download handle; the
  // path is informational only, so return a basename instead of leaking the
  // server's BACKUP_DIR layout to the client.
  return {
    run,
    pruned: pruned.map((entry) => ({
      id: entry.id,
      path: path.basename(entry.path),
    })),
    restorability: exported.restorability,
  };
}

// ---------------------------------------------------------------------------
// Import: verify → counts (dryRun) or apply to a DB handle
// ---------------------------------------------------------------------------

export interface ImportBackupOptions extends VerifyBackupOptions {
  dryRun?: boolean;
  /** DB handle to apply into when dryRun is false (tests, temp-DB flow). */
  db?: BackupDb;
}

/** Kept compatible with the M0 stub: verify always, apply only on demand. */
export interface ImportBackupResult {
  dryRun: boolean;
  verification: BackupVerification;
  counts: Record<BackupTableKey | "settings", number>;
  /** Signed metadata proves the export cap cut older activity rows. */
  activityTruncated: boolean;
  /** Operator-facing warnings (truncation, or unknown completeness). */
  warnings: string[];
  applied?: { tables: BackupTableKey[]; settingsKeys: number };
}

/**
 * Scratch-DB apply used by dry-run paths (`importBackup` and the HTTP
 * `POST /api/backup/import?dryRun=1` route): applying the verified document
 * to a throwaway migrated `:memory:` database exercises the same FK / CHECK
 * / UNIQUE / NOT NULL constraints (and the same integrity + foreign-key
 * checks inside `applyBackupDocument`) that the live restore would hit,
 * without touching any real handle. Constraint failures surface as
 * BackupVerificationError, which callers map to 400 `invalid_backup` — so a
 * dry-run no longer gives false assurance for constraint-doomed backups.
 *
 * The scratch database starts empty, so `applyBackupDocument` stubs the
 * referenced users there instead of remapping to a live owner; the route
 * passes the document after its own owner remap (the same shape it diffs),
 * matching what the live apply would insert. Cost is a full apply: seconds
 * on multi-thousand-task backups, with no dedicated timeout — callers gate
 * this behind auth/step-up and rate limits first.
 */
export function assertDocumentAppliesToScratchDb(document: BackupDocument): void {
  const scratch = openDatabase({ path: ":memory:" });
  try {
    applyBackupDocument(scratch.sqlite as unknown as BackupDb, document);
  } finally {
    scratch.close();
  }
}

/**
 * Verify an upload. `dryRun` (default true) returns counts only after a
 * scratch-DB apply check — the caller's DB is never touched.
 * `dryRun: false` requires `options.db` and replaces
 * that handle's allowlisted tables in one transaction (with
 * integrity_check + foreign_key_check inside the transaction, so a corrupt
 * payload rolls back instead of landing). Live-file swap, pre-restore
 * backup, and session revocation live in restore.ts.
 */
export async function importBackup(
  input: string | Uint8Array,
  options: ImportBackupOptions = {},
): Promise<ImportBackupResult> {
  const hmacKey = options.hmacKey ?? resolveHmacKey() ?? undefined;
  const verification = verifyBackupBytes(input, { ...options, hmacKey });
  if (!verification.ok || !verification.document) {
    throw new BackupVerificationError(verification.errors);
  }
  const document = verification.document;
  const counts: Record<BackupTableKey | "settings", number> = {
    lists: document.data.lists.length,
    listMembers: (document.data.listMembers ?? []).length,
    tags: (document.data.tags ?? []).length,
    dailyNotes: (document.data.dailyNotes ?? []).length,
    tasks: document.data.tasks.length,
    taskTags: (document.data.taskTags ?? []).length,
    subtasks: (document.data.subtasks ?? []).length,
    taskCompletions: document.data.taskCompletions.length,
    taskRecurrenceExceptions: (
      document.data.taskRecurrenceExceptions ?? []
    ).length,
    settings: Object.keys(document.data.settings).length,
    conversations: (document.data.conversations ?? []).length,
    activity: document.data.activity.length,
  };
  const activityTruncated = backupActivityTruncation(document).truncated;
  const warnings = backupActivityWarnings(document);
  if (options.dryRun ?? true) {
    assertDocumentAppliesToScratchDb(document);
    return { dryRun: true, verification, counts, activityTruncated, warnings };
  }
  if (!options.db) {
    throw new Error(
      "importBackup with dryRun:false requires options.db; live restores go through restore.ts",
    );
  }
  applyBackupDocument(options.db, document);
  return {
    dryRun: false,
    verification,
    counts,
    activityTruncated,
    warnings,
    applied: {
      tables: [
        "lists",
        "listMembers",
        "tags",
        "dailyNotes",
        "tasks",
        "taskTags",
        "subtasks",
        "taskCompletions",
        "taskRecurrenceExceptions",
        "conversations",
        "activity",
      ],
      settingsKeys: counts.settings,
    },
  };
}

function pragmaRows(db: BackupDb, name: string): unknown[] {
  const out = db.pragma(name) as unknown;
  if (Array.isArray(out)) return out;
  return [];
}

const BACKUP_USER_REFERENCE_COLUMNS = [
  "user_id",
  "created_by",
  "updated_by",
  "actor_id",
] as const;

function backupReferencedUserIds(data: BackupData): Set<string> {
  const ids = new Set<string>();
  for (const rows of [
    data.lists,
    data.listMembers ?? [],
    data.tags ?? [],
    data.dailyNotes ?? [],
    data.tasks,
    data.subtasks ?? [],
    data.taskRecurrenceExceptions ?? [],
    data.conversations ?? [],
    data.activity,
  ]) {
    for (const row of rows) {
      for (const column of BACKUP_USER_REFERENCE_COLUMNS) {
        const value = row[column];
        if (typeof value === "string" && value !== "") ids.add(value);
      }
    }
  }
  return ids;
}

/**
 * Remap the backup's primary owner onto the live workspace owner.
 *
 * Backups carry data rows but not the `users` table. Restoring a backup from a
 * different instance into an existing workspace used to preserve the target
 * owner while inserting the source owner as an unusable `restored-…` member:
 * every restored list/task stayed owned by that stub and disappeared from the
 * signed-in owner's views. The source owner's rows are remapped here before
 * stubbing any remaining members, so a fresh-host restore keeps working while
 * a same-workspace restore stays untouched.
 */
export function remapBackupPrimaryOwner(
  db: BackupDb,
  data: BackupData,
): BackupData {
  const liveOwner = db
    .prepare(
      "SELECT id FROM users WHERE role = 'owner' AND deleted_at IS NULL ORDER BY created_at ASC, id ASC LIMIT 1",
    )
    .get() as { id: string } | undefined;
  if (!liveOwner) return data;

  const referenced = backupReferencedUserIds(data);
  if (referenced.size === 0 || referenced.has(liveOwner.id)) return data;

  const ownerOf = (row: BackupRow): string | null =>
    typeof row["user_id"] === "string" ? row["user_id"] : null;
  const earliest = (
    rows: readonly BackupRow[],
  ): string | null => {
    let best: BackupRow | null = null;
    for (const row of rows) {
      if (!ownerOf(row)) continue;
      if (
        !best ||
        String(row["created_at"] ?? "") < String(best["created_at"] ?? "")
      ) {
        best = row;
      }
    }
    return best ? ownerOf(best) : null;
  };
  const sourceOwnerId =
    ownerOf(
      data.lists.find(
        (row) => row["is_inbox"] === 1 || row["is_inbox"] === true,
      ) ?? {},
    ) ??
    earliest(data.lists) ??
    earliest(data.dailyNotes ?? []) ??
    earliest(data.conversations ?? []) ??
    // Tasks-only backups (no lists/daily notes/conversations to identify
    // the source owner from) still carry user_id on every task row: fall
    // back to the earliest task's owner so they remap onto the live owner
    // instead of stubbing her out.
    earliest(data.tasks);
  if (!sourceOwnerId || !referenced.has(sourceOwnerId)) return data;

  const remapRow = (row: BackupRow): BackupRow => {
    const next = { ...row };
    for (const column of BACKUP_USER_REFERENCE_COLUMNS) {
      if (next[column] === sourceOwnerId) next[column] = liveOwner.id;
    }
    return next;
  };
  return {
    ...data,
    lists: data.lists.map(remapRow),
    listMembers: (data.listMembers ?? []).map(remapRow),
    tags: (data.tags ?? []).map(remapRow),
    dailyNotes: (data.dailyNotes ?? []).map(remapRow),
    tasks: data.tasks.map(remapRow),
    subtasks: (data.subtasks ?? []).map(remapRow),
    taskRecurrenceExceptions: (data.taskRecurrenceExceptions ?? []).map(
      remapRow,
    ),
    conversations: (data.conversations ?? []).map(remapRow),
    activity: data.activity.map(remapRow),
  };
}

/**
 * Users are excluded from backups (password hashes must never export), but
 * lists/tasks/conversations reference `users.id`. Collect every referenced
 * user id and INSERT a stub for the missing ones: unique username, an
 * UNUSABLE password hash (never valid argon2 → login impossible), timezone
 * from the backup settings. A live restore additionally sets the
 * `login_reset_required` flag (restore.ts) — the operator completes the
 * loop with `reset-password` (CLI), which is the §8 password-reset path.
 *
 * Returns the `restored-…` usernames created for additional accounts (never
 * the promoted workspace owner) so the restore response can tell the operator
 * which member accounts need a password reset.
 */
function ensureBackupUsers(db: BackupDb, data: BackupData): string[] {
  const ids = new Set<string>();
  for (const row of data.lists) {
    if (typeof row["user_id"] === "string") ids.add(row["user_id"]);
  }
  for (const row of data.tasks) {
    if (typeof row["user_id"] === "string") ids.add(row["user_id"]);
  }
  for (const row of data.conversations ?? []) {
    if (typeof row["user_id"] === "string") ids.add(row["user_id"]);
  }
  for (const row of data.listMembers ?? []) {
    if (typeof row["user_id"] === "string") ids.add(row["user_id"]);
  }
  for (const row of data.tags ?? []) {
    if (typeof row["user_id"] === "string") ids.add(row["user_id"]);
  }
  for (const row of data.dailyNotes ?? []) {
    if (typeof row["user_id"] === "string") ids.add(row["user_id"]);
  }
  for (const row of data.subtasks ?? []) {
    if (typeof row["user_id"] === "string") ids.add(row["user_id"]);
  }
  // CalDAV recurrence exceptions belong to a shared list's member: without
  // their account stubbed, `foreign_key_check` fails on a fresh-DB restore.
  for (const row of data.taskRecurrenceExceptions ?? []) {
    if (typeof row["user_id"] === "string") ids.add(row["user_id"]);
  }
  if (ids.size === 0) return [];
  const settingsTz = data.settings["timezone"];
  const timezone = typeof settingsTz === "string" ? settingsTz : "UTC";
  const now = new Date().toISOString();
  // On a fresh-database restore there is no live owner to remap to. Use the
  // backup's Inbox owner (or its earliest list owner) so the original owner
  // is promoted, not whichever UUID happens to sort first.
  const inboxOwner = data.lists.find(
    (row) => row["is_inbox"] === 1 || row["is_inbox"] === true,
  )?.["user_id"];
  const earliestList = [...data.lists].sort((a, b) =>
    String(a["created_at"] ?? "").localeCompare(String(b["created_at"] ?? "")),
  )[0]?.["user_id"];
  const preferredOwnerId =
    typeof inboxOwner === "string"
      ? inboxOwner
      : typeof earliestList === "string"
        ? earliestList
        : null;
  const preferred =
    preferredOwnerId && ids.has(preferredOwnerId) ? preferredOwnerId : null;
  const orderedIds = [...ids].sort((a, b) => {
    if (a === preferred) return -1;
    if (b === preferred) return 1;
    return a.localeCompare(b);
  });
  const ownerRoleTaken = Boolean(
    db
      .prepare(
        "SELECT 1 AS found FROM users WHERE role = 'owner' AND deleted_at IS NULL",
      )
      .get(),
  );
  let ownerAssigned = ownerRoleTaken;
  const stubbedUsers: string[] = [];
  for (const id of orderedIds) {
    const existing = db
      .prepare("SELECT id, deleted_at FROM users WHERE id = ?")
      .get(id) as { id: string; deleted_at: string | null } | undefined;
    if (existing && !existing.deleted_at) continue;
    // An existing-but-soft-deleted user is treated as absent: the rows she
    // owned would otherwise stay attached to an invisible account. She is
    // revived through the same stub path below (UPDATE instead of INSERT,
    // since the primary key already exists), becoming a `restored-…`
    // member with an unusable password that `stubbedUsers` reports.
    const reviving = Boolean(existing);
    const shouldOwn = !ownerAssigned && (preferred ? id === preferred : true);
    if (shouldOwn) ownerAssigned = true;
    const usernameTaken = (name: string): boolean =>
      Boolean(
        reviving
          ? db
              .prepare(
                "SELECT 1 AS found FROM users WHERE username = ? AND id <> ?",
              )
              .get(name, id)
          : db
              .prepare("SELECT 1 AS found FROM users WHERE username = ?")
              .get(name),
      );
    const ownerNameTaken = usernameTaken("owner");
    const dashlessId = id.replaceAll("-", "");
    let username =
      shouldOwn && !ownerNameTaken
        ? "owner"
        : `restored-${dashlessId.slice(0, 8)}`;
    if (username !== "owner") {
      // `newId()` is UUIDv7: ids minted within the same ~65s timestamp
      // bucket share their first 8 hex chars, so two stubbed members can
      // derive the same `restored-<8 hex>` name and collide on
      // users.username (this made some multi-account backups unrestorable).
      // Keep the short form when it is free; extend it deterministically
      // until unique so the common single-stub name is unchanged. When
      // even the full-length name is taken, append a random 8-hex suffix
      // (bounded retries) instead of breaking with a taken name and
      // leaking a raw UNIQUE violation from the INSERT.
      let prefix = 8;
      let suffixAttempts = 0;
      while (usernameTaken(username)) {
        if (prefix < dashlessId.length) {
          prefix += 4;
          username = `restored-${dashlessId.slice(0, Math.min(prefix, dashlessId.length))}`;
        } else if (suffixAttempts < 16) {
          suffixAttempts += 1;
          username = `restored-${dashlessId}-${randomBytes(4).toString("hex")}`;
        } else {
          break;
        }
      }
    }
    const passwordHash = `UNUSABLE-RESTORED-${randomBytes(16).toString("hex")}`;
    if (reviving) {
      db.prepare(
        `UPDATE users
         SET username = ?, password_hash = ?, role = ?, timezone = ?,
             deleted_at = NULL, updated_at = ?, rev = rev + 1
         WHERE id = ?`,
      ).run(
        username,
        passwordHash,
        shouldOwn ? "owner" : "member",
        timezone,
        now,
        id,
      );
    } else {
      db.prepare(
        `INSERT INTO users
           (id, username, password_hash, role, timezone, rev, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      ).run(
        id,
        username,
        passwordHash,
        shouldOwn ? "owner" : "member",
        timezone,
        now,
        now,
      );
    }
    if (username.startsWith("restored-")) stubbedUsers.push(username);
  }
  return stubbedUsers;
}

/**
 * Replace a handle's allowlisted tables with a verified backup document.
 * Users/sessions/push/deliveries/scheduler state are preserved (excluded
 * from the format); settings are replaced key-by-key for allowlisted keys
 * only. integrity_check + foreign_key_check run INSIDE the transaction.
 */
/**
 * Dedupe active Inbox rows in a legacy backup before insertion.
 *
 * The backup format predates the one-Inbox-per-user invariant. Keep the
 * earliest active Inbox per user, reparent tasks and members, and soft-delete
 * duplicates. A member row that would collide on the keeper's composite key
 * is dropped; a task keeps its id and is reparented, so ids/hrefs survive.
 */
export function dedupeInboxLists(
  data: BackupData,
  deletedAt = new Date().toISOString(),
): BackupData {
  const groups = new Map<string, BackupRow[]>();
  for (const row of data.lists) {
    if (row["deleted_at"] != null) continue;
    if (row["is_inbox"] !== 1 && row["is_inbox"] !== true) continue;
    const userId = typeof row["user_id"] === "string" ? row["user_id"] : "";
    const rows = groups.get(userId) ?? [];
    rows.push(row);
    groups.set(userId, rows);
  }
  const remap = new Map<string, string>();
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    rows.sort((left, right) => {
      const created =
        String(left["created_at"] ?? "").localeCompare(
          String(right["created_at"] ?? ""),
        );
      return created !== 0
        ? created
        : String(left["id"] ?? "").localeCompare(String(right["id"] ?? ""));
    });
    const keeper = rows[0];
    const keeperId = typeof keeper?.["id"] === "string" ? keeper["id"] : null;
    if (!keeperId) continue;
    for (const row of rows.slice(1)) {
      if (typeof row["id"] === "string") remap.set(row["id"], keeperId);
    }
  }
  if (remap.size === 0) return data;

  const tasks = data.tasks.map((row) => {
    const listId = typeof row["list_id"] === "string" ? row["list_id"] : null;
    const keeper = listId ? remap.get(listId) : undefined;
    return keeper ? { ...row, list_id: keeper } : row;
  });
  let listMembers = data.listMembers;
  if (listMembers) {
    const seen = new Set<string>();
    const next: BackupRow[] = [];
    for (const row of listMembers) {
      const listId = typeof row["list_id"] === "string" ? row["list_id"] : "";
      const keeper = remap.get(listId) ?? listId;
      const key = `${keeper}:${String(row["user_id"] ?? "")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      next.push(keeper === listId ? row : { ...row, list_id: keeper });
    }
    listMembers = next;
  }
  const lists = data.lists.map((row) => {
    const id = typeof row["id"] === "string" ? row["id"] : "";
    if (!remap.has(id)) return row;
    const rev = row["rev"];
    return {
      ...row,
      is_inbox: 0,
      deleted_at: deletedAt,
      ...(typeof rev === "number" ? { rev: rev + 1 } : {}),
    };
  });
  return { ...data, lists, tasks, listMembers };
}

/**
 * Map a SQLite constraint failure during backup apply to an operator-facing
 * detail string, or return null when the error is not a constraint failure
 * (genuinely unexpected errors must keep surfacing as 500s).
 *
 * A signed backup can still violate schema constraints the format layer does
 * not check (a subtask pointing at a missing task, an out-of-enum task
 * status, a NULL into a NOT NULL column). better-sqlite3 reports these with
 * `code: "SQLITE_CONSTRAINT_*"`; matching the prefix broadly catches the
 * UNIQUE / PRIMARYKEY / FOREIGNKEY / CHECK / NOTNULL family (and any future
 * member) in one place. The detail names only the constraint kind (plus a
 * sanitized check/constraint name when SQLite provides one) — never the raw
 * SQL statement or a stack trace.
 */
function sqliteConstraintDetail(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  const codeValue = (err as unknown as { code?: unknown }).code;
  const rawCode = typeof codeValue === "string" ? codeValue : "";
  const suffix = rawCode.startsWith("SQLITE_CONSTRAINT")
    ? rawCode.slice("SQLITE_CONSTRAINT".length).replace(/^_/, "")
    : "";
  const message = err.message;
  const checkName =
    /CHECK constraint failed:\s*([A-Za-z0-9_]+)/.exec(message)?.[1] ?? null;
  const notNullTarget =
    /NOT NULL constraint failed:\s*([A-Za-z0-9_.]+)/.exec(message)?.[1] ?? null;

  const isUnique =
    suffix === "UNIQUE" ||
    suffix === "PRIMARYKEY" ||
    /UNIQUE constraint failed/.test(message) ||
    /PRIMARY KEY/.test(message);
  if (isUnique) {
    const collectionIdentity =
      /UNIQUE constraint failed: .*(tasks\.(ical_uid|caldav_href)|tasks_collection_(ical_uid|caldav_href)_unique|task_recurrence_exceptions)/.test(
        message,
      );
    return collectionIdentity
      ? `backup contains a duplicate collection identity: ${message}`
      : `backup contains conflicting unique values: ${message}`;
  }
  if (
    suffix === "FOREIGNKEY" ||
    /FOREIGN KEY constraint failed/.test(message)
  ) {
    return "backup violates a foreign key constraint (a referenced row is missing)";
  }
  if (suffix === "CHECK" || /CHECK constraint failed/.test(message)) {
    return checkName
      ? `backup violates a check constraint (${checkName})`
      : "backup violates a check constraint";
  }
  if (suffix === "NOTNULL" || notNullTarget) {
    return notNullTarget
      ? `backup violates a not-null constraint (${notNullTarget})`
      : "backup violates a not-null constraint";
  }
  if (rawCode.startsWith("SQLITE_CONSTRAINT")) {
    // An unrecognised SQLITE_CONSTRAINT_* member is still a property of the
    // backup payload, not a server fault. Report the kind word only.
    const kind = /^[A-Z]+$/.test(suffix) ? ` (${suffix.toLowerCase()})` : "";
    return `backup violates a sqlite constraint${kind}`;
  }
  return null;
}

export function applyBackupDocument(
  db: BackupDb,
  document: BackupDocument,
): { stubbedUsers: string[] } {
  const data = dedupeInboxLists(
    remapBackupPrimaryOwner(
      db,
      // Import apply stays strict for settings: `verifyParsedBackup` is the
      // primary gate, and this is defense in depth for direct callers. The
      // lenient normalize/drop hygiene is export-only.
      sanitizeBackupData(document.data, {
        includeConversations: true,
        settingsMode: "strict",
      }),
    ),
    document.exportedAt,
  );
  let stubbedUsers: string[] = [];
  const tx = db.transaction(() => {
    // Users are excluded from the payload; stub the referenced ones first so
    // the inserts below satisfy `users.id` foreign keys (fresh restores).
    stubbedUsers = ensureBackupUsers(db, data);
    // Deliveries are operational, not backed up: drop history for the tasks
    // being replaced (leases/sending are cleared again in restore.ts).
    try {
      db.prepare("DELETE FROM deliveries").run();
    } catch {
      // deliveries may not exist on very old handles; non-fatal.
    }
    // Children first (task_completions → tasks → lists; messages cascade
    // from conversations, which are import-only in the current format).
    for (const table of [
      "subtasks",
      "task_tags",
      "task_completions",
      "task_recurrence_exceptions",
      "tasks",
      "tags",
      "daily_notes",
      "list_members",
      "lists",
      "agent_conversations",
      "activity",
    ] as const) {
      db.prepare(`DELETE FROM ${quoteIdent(table)}`).run();
    }

    const insertRows = (table: BackupTableKey, rows: BackupRow[]): void => {
      const physical = BACKUP_PHYSICAL_TABLE[table];
      const columns = BACKUP_TABLE_ALLOWLIST[table];
      for (const row of rows) {
        const present = columns.filter((c) =>
          Object.prototype.hasOwnProperty.call(row, c),
        );
        if (present.length === 0) continue;
        db.prepare(
          `INSERT INTO ${quoteIdent(physical)} (${present.map(quoteIdent).join(", ")}) VALUES (${present.map(() => "?").join(", ")})`,
        ).run(...present.map((c) => (row[c] ?? null) as unknown));
      }
    };

    insertRows("lists", data.lists);
    insertRows("listMembers", data.listMembers ?? []);
    insertRows("tags", data.tags ?? []);
    insertRows("dailyNotes", data.dailyNotes ?? []);
    insertRows("tasks", data.tasks);
    insertRows("taskTags", data.taskTags ?? []);
    insertRows("subtasks", data.subtasks ?? []);
    insertRows("taskCompletions", data.taskCompletions);
    insertRows(
      "taskRecurrenceExceptions",
      data.taskRecurrenceExceptions ?? [],
    );
    insertRows("conversations", data.conversations ?? []);
    insertRows("activity", data.activity);

    // Keep AUTOINCREMENT cursors above the re-inserted explicit seq values.
    try {
      db.prepare(
        `UPDATE sqlite_sequence SET seq = (SELECT COALESCE(MAX(seq), 0) FROM activity) WHERE name = 'activity'`,
      ).run();
    } catch {
      // sqlite_sequence may not exist on some handles; MAX(seq)+1 still works.
    }

    // Settings: replace allowlisted keys, preserve everything else (secrets).
    for (const key of BACKUP_SETTINGS_ALLOWLIST) {
      db.prepare("DELETE FROM settings WHERE key = ?").run(key);
    }
    const now = new Date().toISOString();
    for (const [key, value] of Object.entries(data.settings)) {
      db.prepare(
        `INSERT INTO settings (key, value, rev, updated_at) VALUES (?, ?, 1, ?)`,
      ).run(key, typeof value === "string" ? value : JSON.stringify(value), now);
    }

    const integrity = pragmaRows(db, "integrity_check") as Array<{
      integrity_check?: string;
    }>;
    const integrityOk =
      integrity.length === 1 && integrity[0]?.["integrity_check"] === "ok";
    if (!integrityOk) {
      throw new BackupVerificationError([
        `restored DB failed integrity_check: ${JSON.stringify(integrity).slice(0, 200)}`,
      ]);
    }
    const foreignKeys = pragmaRows(db, "foreign_key_check");
    if (foreignKeys.length > 0) {
      throw new BackupVerificationError([
        `restored DB failed foreign_key_check (${foreignKeys.length} violation(s))`,
      ]);
    }
  });
  try {
    tx();
  } catch (err) {
    if (err instanceof BackupVerificationError) throw err;
    const constraint = sqliteConstraintDetail(err);
    if (constraint) {
      throw new BackupVerificationError([constraint]);
    }
    throw err;
  }
  return { stubbedUsers };
}

// ---------------------------------------------------------------------------
// Non-secret settings surface (GET/PATCH /api/settings)
// ---------------------------------------------------------------------------

/** True for secret-like keys that must never cross the settings API. */
export function isSecretLikeKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

/** Drop secret-like keys from a settings object (defense in depth). */
export function stripSecretSettings(
  settings: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (!SECRET_KEY_PATTERN.test(key)) out[key] = value;
  }
  return out;
}

