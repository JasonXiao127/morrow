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

/**
 * Effective wall-clock boundary on the local date for quiet-window
 * comparison. A boundary inside a spring-forward gap resolves through
 * Temporal compatible (02:30 -> 03:30), matching `quietHoursEnd`; valid
 * boundaries are returned unchanged.
 */
function quietBoundaryClock(
  date: string,
  clock: string,
  timezone: string,
): string {
  try {
    const resolved = resolveWallTime(`${date}T${clock}`, timezone);
    return resolved.wall.slice(11);
  } catch {
    return clock;
  }
}

/** True when the local wall clock is inside the quiet window. */
export function isQuietHoursAt(
  now: Date,
  timezone: string,
  quiet: QuietHoursSetting | null,
): boolean {
  if (!quiet?.enabled || quiet.start === quiet.end) return false;
  const tz = isValidTimeZone(timezone) ? timezone : "UTC";
  let wall: string;
  try {
    wall = wallDateTimeInZone(now, tz);
  } catch {
    return false;
  }
  const date = wall.slice(0, 10);
  const wallTime = wall.slice(11);
  const start = quietBoundaryClock(date, quiet.start, tz);
  const end = quietBoundaryClock(date, quiet.end, tz);
  // Wrap orientation comes from the configured window, not the resolved
  // boundary strings: a spring-gap start that shifts past the end must turn
  // a same-day window into an empty window on the transition day, not a
  // nearly 24-hour overnight one.
  const configuredWrap = quiet.start > quiet.end;
  if (!configuredWrap) {
    return start < end && wallTime >= start && wallTime < end;
  }
  if (start === end) return false;
  if (start > end) return wallTime >= start || wallTime < end;
  // The gap shifted the overnight window's end past its start: the shifted
  // window overlaps the next day's start and covers the clock.
  return true;
}

/**
 * During a fall-back fold `resolveWallTime` (`compatible`) returns the
 * earlier occurrence of an ambiguous wall time. If that instant is already at
 * or before `now` (we are in the second repeated hour), the same wall clock
 * also occurs once more at the later fold; return that instant when it still
 * maps to the requested wall time.
 */
function laterFoldInstant(
  resolved: ReturnType<typeof resolveWallTime>,
  requestedWall: string,
  timezone: string,
): Date | null {
  try {
    const transition = resolved.zoned.getTimeZoneTransition("next");
    if (!transition) return null;
    const deltaNs =
      Number(resolved.zoned.offsetNanoseconds) -
      Number(transition.offsetNanoseconds);
    // Only a fall-back transition repeats a wall time (offset decreases).
    if (!(deltaNs > 0)) return null;
    const candidate = new Date(
      Number(resolved.instant.epochMilliseconds) + deltaNs / 1_000_000,
    );
    if (
      wallDateTimeInZone(candidate, timezone).slice(0, 19) !== requestedWall
    ) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

/**
 * Next local `end` instant strictly after `now`, resolved with Temporal
 * (`compatible`), so spring-forward 02:30 -> 03:30 and fold-first semantics
 * match the rest of the recurrence engine. If the compatible (earlier fold)
 * instant is already behind `now` during the repeated hour, the later fold of
 * the same wall-clock end is considered before advancing to tomorrow.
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
    const requestedWall = `${date}T${quiet.end}`;
    try {
      const resolved = resolveWallTime(requestedWall, tz);
      const firstMs = Number(resolved.instant.epochMilliseconds);
      if (firstMs > now.getTime()) {
        return new Date(firstMs);
      }
      const later = laterFoldInstant(resolved, requestedWall, tz);
      if (later && later.getTime() > now.getTime()) {
        return later;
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
