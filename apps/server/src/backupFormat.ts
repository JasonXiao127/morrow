/**
 * Morrow backup format contracts: document versions, allowlists, error types,
 * hashing/canonical serialization, activity-truncation metadata, and JSON
 * structural limits shared by every verify/import/export path.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";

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
    "reminder_disabled",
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
  "notification_targets", // webhook/ntfy URLs and write-only secrets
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

export const SECRET_KEY_PATTERN =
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
  /**
   * Account id of the source workspace owner (users table is excluded from
   * backups). New DB exports always carry this signed marker so restore can
   * promote/remap the true owner instead of guessing from Inbox row order;
   * optional so pre-marker v1/v2 documents still verify and import.
   */
  primaryOwnerId?: string;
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
  /** Source workspace owner account id (omitted by direct non-DB callers). */
  primaryOwnerId?: string | null;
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

export function constantTimeHexEqual(a: string, b: string): boolean {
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
    ...(payload.primaryOwnerId !== undefined
      ? { primaryOwnerId: payload.primaryOwnerId }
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
export function oldestRetainedActivitySeq(rows: BackupRow[]): number | null {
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

