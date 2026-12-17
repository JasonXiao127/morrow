/**
 * Backup storage security helpers: BACKUP_DIR/SECRETS_DIR resolution and
 * overlap guard, secret-leak canary, HMAC key, age identity, and generated
 * backup filenames.
 */
import { randomBytes } from "node:crypto";
import path from "node:path";
import { resolveDatabasePath } from "@morrow/db";
import {
  canonicalizePathForComparison,
  readSecret,
  trimmedPathValue,
} from "./config.js";
import {
  BackupVerificationError,
  PROVIDER_BACKUP_CANARY_MARKERS,
} from "./backupFormat.js";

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

export const SAFE_BACKUP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,128}\.json(?:\.age)?$/;
