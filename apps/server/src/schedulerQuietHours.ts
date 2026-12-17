import type { BetterDb } from "@morrow/db";
import {
  addWallDays,
  isValidTimeZone,
  resolveWallTime,
  toUtcIso,
  wallDateTimeInZone,
} from "@morrow/shared";
import {
  safeTimezone,
  URGENT_PRIORITY,
  type QuietHoursSetting,
  type TaskRow,
} from "./schedulerCore.js";

// ---------------------------------------------------------------------------
// Settings / quiet hours
// ---------------------------------------------------------------------------

function parseSettingValue(value: string): unknown {
  try {
    const once: unknown = JSON.parse(value);
    return typeof once === "string" ? JSON.parse(once) : once;
  } catch {
    return value;
  }
}

function normalizeClock(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (/^\d{2}:\d{2}$/.test(trimmed)) return `${trimmed}:00`;
  if (/^\d{2}:\d{2}:\d{2}$/.test(trimmed)) return trimmed;
  return null;
}

/** Read `settings.quietHours` / `settings.quiet_hours`. Returns null when off. */
export function readQuietHours(
  db: BetterDb,
  _userId?: string,
): QuietHoursSetting | null {
  let rows: Array<{ key: string; value: string }>;
  try {
    rows = db
      .prepare(
        `SELECT key, value FROM settings
         WHERE key IN ('quietHours', 'quiet_hours') AND deleted_at IS NULL`,
      )
      .all() as Array<{ key: string; value: string }>;
  } catch {
    return null;
  }
  for (const row of rows) {
    const parsed = parseSettingValue(row.value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    if (obj["enabled"] === false) continue;
    const start = normalizeClock(obj["start"]);
    const end = normalizeClock(obj["end"]);
    if (!start || !end || start === end) continue;
    return { enabled: true, start, end };
  }
  return null;
}

/** True when the local wall clock is inside the quiet window. */
export function isQuietHoursAt(
  now: Date,
  timezone: string,
  quiet: QuietHoursSetting | null,
): boolean {
  if (!quiet?.enabled || quiet.start === quiet.end) return false;
  const tz = isValidTimeZone(timezone) ? timezone : "UTC";
  let wallTime: string;
  try {
    wallTime = wallDateTimeInZone(now, tz).slice(11);
  } catch {
    return false;
  }
  // Compare normalized HH:mm:ss strings; both sides include seconds.
  if (quiet.start < quiet.end) {
    return wallTime >= quiet.start && wallTime < quiet.end;
  }
  return wallTime >= quiet.start || wallTime < quiet.end;
}

/**
 * Next local `end` instant strictly after `now`, resolved with Temporal
 * (`compatible`), so spring-forward 02:30 -> 03:30 and fold-first semantics
 * match the rest of the recurrence engine.
 */
export function quietHoursEnd(
  now: Date,
  timezone: string,
  quiet: QuietHoursSetting,
): Date {
  const tz = isValidTimeZone(timezone) ? timezone : "UTC";
  let date: string;
  try {
    date = wallDateTimeInZone(now, tz).slice(0, 10);
  } catch {
    date = now.toISOString().slice(0, 10);
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const resolved = resolveWallTime(`${date}T${quiet.end}`, tz);
      if (resolved.instant.epochMilliseconds > now.getTime()) {
        return new Date(Number(resolved.instant.epochMilliseconds));
      }
    } catch {
      // Fall through to tomorrow / UTC fallback.
    }
    date = addWallDays(date, 1);
  }
  return new Date(now.getTime() + 60 * 60 * 1000);
}
export function nextAttemptFor(
  task: TaskRow,
  now: Date,
  nowIso: string,
  quiet: QuietHoursSetting | null,
  recipientTimezone?: string | null,
): string {
  if (!quiet || task.priority >= URGENT_PRIORITY) return nowIso;
  // Quiet hours belong to the person being notified, not the task owner.
  const tz =
    recipientTimezone && isValidTimeZone(recipientTimezone)
      ? recipientTimezone
      : safeTimezone(task);
  if (!isQuietHoursAt(now, tz, quiet)) return nowIso;
  return toUtcIso(quietHoursEnd(now, tz, quiet));
}
