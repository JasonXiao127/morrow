/**
 * Serialize daily scratchpad writes within this origin (tabs share Web
 * Locks). The server's If-Match rev check remains the cross-device guard;
 * this lock additionally orders same-origin races such as an unmount flush
 * racing "Send to today's scratchpad", so the follow-up read sees the
 * previous save's content and revision in the query cache.
 */
export const DAILY_NOTE_LOCK_PREFIX = "morrow-daily-note:";

export async function withDailyNoteLock<T>(
  date: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (
    typeof navigator !== "undefined" &&
    "locks" in navigator &&
    typeof navigator.locks?.request === "function"
  ) {
    return navigator.locks.request(`${DAILY_NOTE_LOCK_PREFIX}${date}`, fn);
  }
  return fn();
}
