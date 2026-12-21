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
 *    keys), notification_targets (webhook/ntfy URLs and write-only secrets),
 *    capture_tokens, attachments (bytes and metadata), caldav_changes,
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
import fs from "node:fs";
import path from "node:path";
import { Encrypter } from "age-encryption";
import { newId } from "@morrow/shared";
import {
  BACKUP_FORMAT,
  BACKUP_SCHEMA_VERSION,
  BACKUP_VERSION,
  BackupEncryptionUnavailableError,
  backupActivityTruncation,
  hmacSha256Hex,
  oldestRetainedActivitySeq,
  resolveBackupMaxBytes,
  resolveBackupMaxNodes,
  serializeBackupDocument,
  serializeBackupPayload,
  sha256Hex,
  type BackupData,
  type BackupDocument,
  type BackupPayload,
  type CreateBackupOptions,
} from "./backupFormat.js";
import { sanitizeBackupData } from "./backupValidation.js";
import {
  assertBackupDirOutsideSecrets,
  backupFileName,
  resolveBackupDir,
  resolveHmacKey,
  SAFE_BACKUP_NAME,
} from "./backupPaths.js";
import {
  decryptAgeBackup,
  isAgeCiphertext,
  isValidAgeRecipient,
  resolveAgeRecipient,
} from "./backupAge.js";
import {
  getSingletonDb,
  readBackupSnapshotWithActivityMetadata,
  type BackupDb,
} from "./backupDb.js";
import {
  getBackupRun,
  pruneBackups,
  type BackupRunEntry,
} from "./backupRetention.js";

export const BACKUP_APP_VERSION = "1.1.0" as const;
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
  const primaryOwnerId =
    typeof options.primaryOwnerId === "string" &&
    options.primaryOwnerId.length > 0
      ? options.primaryOwnerId
      : options.primaryOwnerId === null || options.primaryOwnerId === undefined
        ? undefined
        : (() => {
            throw new RangeError(
              "primaryOwnerId must be a non-empty string or null",
            );
          })();
  if (primaryOwnerId !== undefined && primaryOwnerId.length > 128) {
    throw new RangeError("primaryOwnerId must be at most 128 characters");
  }
  const payload: BackupPayload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt,
    appVersion: options.appVersion ?? BACKUP_APP_VERSION,
    schemaVersion: options.schemaVersion ?? BACKUP_SCHEMA_VERSION,
    activityTotalAtExport,
    activityOldestSeq,
    ...(primaryOwnerId !== undefined ? { primaryOwnerId } : {}),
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
  const { data, activityTotalAtExport, activityOldestSeq, primaryOwnerId } =
    readBackupSnapshotWithActivityMetadata(sqlite);
  const hmacKey = opts.hmacKey ?? resolveHmacKey() ?? undefined;
  const ageRecipient = resolveAgeRecipient(opts.ageRecipient);
  const { document, bytes: plaintext } = createBackupDocument(data, {
    exportedAt: opts.exportedAt,
    appVersion: opts.appVersion,
    schemaVersion: opts.schemaVersion,
    activityTotalAtExport,
    activityOldestSeq,
    primaryOwnerId: opts.primaryOwnerId ?? primaryOwnerId,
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

export {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  BACKUP_MIN_SUPPORTED_VERSION,
  BACKUP_SCHEMA_VERSION,
  BACKUP_MAX_BYTES,
  BACKUP_MAX_MB_DEFAULT,
  BACKUP_MAX_MB_CEILING,
  resolveBackupMaxBytes,
  BACKUP_MAX_NODES_DEFAULT,
  BACKUP_MAX_NODES_MIN,
  BACKUP_MAX_NODES_MAX,
  resolveBackupMaxNodes,
  BACKUP_MAX_MEMORY_RATIO,
  effectiveMemoryLimitBytes,
  backupMemoryWarning,
  BACKUP_ACTIVITY_LIMIT,
  BACKUP_TABLE_ALLOWLIST,
  BACKUP_EXCLUDED_COLUMNS,
  BACKUP_SETTINGS_ALLOWLIST,
  BACKUP_EXCLUDED_TABLES,
  PROVIDER_BACKUP_CANARY_MARKERS,
  BackupVerificationError,
  BackupEncryptionUnavailableError,
  sha256Hex,
  hmacSha256Hex,
  serializeBackupPayload,
  serializeBackupDocument,
  backupActivityTruncation,
  backupActivityWarnings,
  BACKUP_JSON_LIMITS,
  parseJsonWithLimits,
} from "./backupFormat.js";
export type {
  BackupMemoryWarning,
  BackupScalar,
  BackupRow,
  BackupTableKey,
  BackupData,
  BackupPayload,
  BackupDocument,
  CreateBackupOptions,
  BackupVerification,
  BackupActivityTruncation,
  BackupJsonLimits,
} from "./backupFormat.js";
export {
  sanitizeBackupData,
} from "./backupValidation.js";
export type { SanitizeBackupDataOptions } from "./backupValidation.js";
export {
  ageRecipientLogHint,
  isValidAgeRecipient,
  ageRecipientBootWarning,
  resolveAgeRecipient,
  decryptAgeBackup,
} from "./backupAge.js";
export {
  resolveBackupDir,
  assertBackupDirOutsideSecrets,
  findBackupSecretLeaks,
  resolveHmacKey,
  resolveAgeIdentity,
  backupFileStamp,
  backupFileName,
} from "./backupPaths.js";
export {
  verifyBackupBytes,
  verifyParsedBackup,
  decodeAndVerifyBackup,
  verifyUploadBackup,
  verifyUploadBackupAsync,
} from "./backupVerification.js";
export type { VerifyBackupOptions } from "./backupVerification.js";
export {
  readBackupDataFromDb,
  readBackupDataSnapshot,
  readBackupActivityMetadata,
  readBackupPrimaryOwnerId,
  readBackupSnapshotWithActivityMetadata,
} from "./backupDb.js";
export type { BackupDbStatement, BackupDb } from "./backupDb.js";
export {
  RETENTION_DAILY_DAYS,
  RETENTION_WEEKLY_WEEKS,
  RETENTION_MONTHLY_MONTHS,
  listBackupRuns,
  getBackupRun,
  readBackupRunFile,
  selectBackupsToRetain,
  pruneBackups,
} from "./backupRetention.js";
export type {
  BackupRunEntry,
  RetentionEntry,
  PruneResult,
} from "./backupRetention.js";
export {
  assertDocumentAppliesToScratchDb,
  importBackup,
  remapBackupPrimaryOwner,
  dedupeInboxLists,
  applyBackupDocument,
  isSecretLikeKey,
  stripSecretSettings,
} from "./backupRestore.js";
export type {
  ImportBackupOptions,
  ImportBackupResult,
} from "./backupRestore.js";
