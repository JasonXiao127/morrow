/**
 * Age recipient/identity helpers and age envelope detection/decryption for
 * backup export/restore.
 */
import { Decrypter, Encrypter } from "age-encryption";
import { BackupVerificationError } from "./backupFormat.js";
import { resolveAgeIdentity } from "./backupPaths.js";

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

export function isAgeCiphertext(bytes: Uint8Array): boolean {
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
