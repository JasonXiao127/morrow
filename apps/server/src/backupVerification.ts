/**
 * Backup verification: canonical-byte/SHA-256/HMAC checks plus the sync and
 * async upload gates (size, UTF-8, JSON caps, optional age decryption).
 */
import {
  BACKUP_FORMAT,
  BACKUP_MIN_SUPPORTED_VERSION,
  BACKUP_SCHEMA_VERSION,
  BACKUP_VERSION,
  BackupVerificationError,
  constantTimeHexEqual,
  hmacSha256Hex,
  oldestRetainedActivitySeq,
  parseJsonWithLimits,
  resolveBackupMaxBytes,
  serializeBackupDocument,
  serializeBackupPayload,
  sha256Hex,
  type BackupDocument,
  type BackupJsonLimits,
  type BackupRow,
  type BackupVerification,
} from "./backupFormat.js";
import {
  isRecord,
  validateBackupData,
  validateBackupSemanticData,
} from "./backupValidation.js";
import { resolveHmacKey } from "./backupPaths.js";
import { decryptAgeBackup, isAgeCiphertext } from "./backupAge.js";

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
    "primaryOwnerId",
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
  if ("primaryOwnerId" in parsed) {
    const primaryOwnerId = parsed["primaryOwnerId"];
    if (
      typeof primaryOwnerId !== "string" ||
      primaryOwnerId.length === 0 ||
      primaryOwnerId.length > 128
    ) {
      errors.push(
        "primaryOwnerId must be a non-empty string of at most 128 characters",
      );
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
