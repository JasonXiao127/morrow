import { getDb } from "@morrow/db";
import { isValidTimeZone, wallDateTimeInZone } from "@morrow/shared";

/**
 * Task-level timezone with the same owner-account fallback the scheduler and
 * deriveReminder use. A NULL task timezone inherits `users.timezone`; only a
 * missing/invalid account zone falls back to UTC.
 */
export function effectiveSeriesTimezone(
  timezone: string | null | undefined,
  userId?: string | null,
): string {
  if (timezone && isValidTimeZone(timezone)) return timezone;
  if (userId) {
    try {
      const row = getDb()
        .prepare(
          "SELECT timezone FROM users WHERE id = ? AND deleted_at IS NULL",
        )
        .get(userId) as { timezone?: string | null } | undefined;
      if (row?.timezone && isValidTimeZone(row.timezone)) return row.timezone;
    } catch {
      // Missing/deleted owner or DB unavailable: fall through to UTC.
    }
  }
  return "UTC";
}

/**
 * Canonical occurrence key for an already-stored exception/EXDATE
 * recurrence_id. Pre-upgrade all-day rows may hold a UTC instant instead of
 * the date key; scheduler, CalDAV lookup, reports, serializer, and delivery
 * reset compare via this helper so legacy rows still match.
 */
export function canonicalStoredRecurrenceKey(
  key: string,
  options: { allDay?: boolean; timezone?: string | null } = {},
): string {
  if (
    options.allDay &&
    /^\d{4}-\d{2}-\d{2}T/.test(key) &&
    /Z$/i.test(key)
  ) {
    try {
      return wallDateTimeInZone(
        new Date(key),
        options.timezone && isValidTimeZone(options.timezone)
          ? options.timezone
          : "UTC",
      ).slice(0, 10);
    } catch {
      return key;
    }
  }
  return key;
}
