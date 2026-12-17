import { isValidTimeZone, wallDateTimeInZone } from "@morrow/shared";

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
