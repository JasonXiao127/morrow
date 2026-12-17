/**
 * Per-account UI preference storage.
 *
 * Workspace settings live in the single global `settings` table. Under
 * `MCP_TENANCY=per_user`, members may change a small allowlist of harmless
 * preferences; storing those in the global rows would change the owner's
 * behavior too. They are persisted under an internal per-user key namespace
 * (excluded from `readSettings()` / backups like other internal bookkeeping)
 * and overlaid only for that account's settings/bootstrap responses.
 */
import type { BetterDb } from "@morrow/db";

const USER_PREFERENCE_PREFIX = "internal.user_pref:";

export const PER_USER_PREFERENCE_KEYS = new Set([
  "weekStartsOn",
  "defaultRemindTime",
  "locale",
  "theme",
]);

export function userPreferenceStorageKey(userId: string, key: string): string {
  return `${USER_PREFERENCE_PREFIX}${userId}:${key}`;
}

function decodeStoredSetting(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

export function readUserPreferenceOverrides(
  db: BetterDb,
  userId: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  try {
    const prefix = `${USER_PREFERENCE_PREFIX}${userId}:`;
    const rows = db
      .prepare(
        `SELECT key, value FROM settings
          WHERE deleted_at IS NULL AND key LIKE ?`,
      )
      .all(`${prefix}%`) as Array<{ key: string; value: string }>;
    for (const row of rows) {
      const key = row.key.slice(prefix.length);
      if (PER_USER_PREFERENCE_KEYS.has(key)) {
        out[key] = decodeStoredSetting(row.value);
      }
    }
  } catch {
    // Missing table/legacy DB: no overrides.
  }
  return out;
}

export function readUserPreferenceValue(
  db: BetterDb,
  userId: string,
  key: string,
): unknown {
  try {
    const row = db
      .prepare(
        `SELECT value FROM settings
          WHERE key = ? AND deleted_at IS NULL`,
      )
      .get(userPreferenceStorageKey(userId, key)) as
      | { value: string }
      | undefined;
    return row ? decodeStoredSetting(row.value) : undefined;
  } catch {
    return undefined;
  }
}
