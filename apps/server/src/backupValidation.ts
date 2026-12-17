/**
 * Backup data validation and sanitization: strict import semantics (integer
 * affinity, settings, recurrence parseability, secret-like keys) plus lenient
 * export-mode cleanup so poisoned own-DB rows still export and re-import.
 */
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
import {
  BACKUP_JSON_LIMITS,
  BACKUP_SETTINGS_ALLOWLIST,
  BACKUP_TABLE_ALLOWLIST,
  BackupVerificationError,
  SECRET_KEY_PATTERN,
  type BackupData,
  type BackupRow,
  type BackupScalar,
  type BackupTableKey,
} from "./backupFormat.js";

// ---------------------------------------------------------------------------
// Validation / sanitization
// ---------------------------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, unknown> {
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
    reminder_disabled: { nullable: false, booleanFlag: true },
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
export function validateBackupSemanticData(data: unknown, errors: string[]): void {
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

export function validateBackupData(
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
