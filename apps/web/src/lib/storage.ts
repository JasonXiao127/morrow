import {
  IDB_CLOSE_TIMEOUT_MS,
  IDB_PURGE_TIMEOUT_MS,
  closeDb,
  getDb,
  withIdbTimeout,
} from "./idb";

export {
  getSnapshotPersistStatus,
  getPersistedSnapshotTimestamp,
  type SnapshotPersistStatus,
  type SnapshotPersistStatusKind,
} from "./query-persistence";

/**
 * Ask the browser not to evict the offline bootstrap/outbox under storage
 * pressure. This is best-effort: Safari may ignore the request, and a denied
 * request must not stop the app from working.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.storage?.persist) {
    return false;
  }
  try {
    if (await navigator.storage.persisted?.()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

/** Snapshot shown in Settings → Devices. `null` fields = API unavailable. */
export interface StoragePersistenceState {
  persisted: boolean | null;
  usage: number | null;
  quota: number | null;
}

export async function getStoragePersistenceState(): Promise<StoragePersistenceState> {
  if (typeof navigator === "undefined" || !navigator.storage) {
    return { persisted: null, usage: null, quota: null };
  }
  let persisted: boolean | null = null;
  let usage: number | null = null;
  let quota: number | null = null;
  try {
    if (navigator.storage.persisted) {
      persisted = await navigator.storage.persisted();
    }
  } catch {
    persisted = null;
  }
  try {
    if (navigator.storage.estimate) {
      const estimate = await navigator.storage.estimate();
      usage = typeof estimate.usage === "number" ? estimate.usage : null;
      quota = typeof estimate.quota === "number" ? estimate.quota : null;
    }
  } catch {
    usage = null;
    quota = null;
  }
  return { persisted, usage, quota };
}

/** Human-readable byte size for the Settings storage row (binary units). */
export function formatStorageBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "Unavailable";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = "B";
  for (const next of units) {
    value /= 1024;
    unit = next;
    if (value < 1024) break;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

/**
 * Clear the task/query half of the local cache without touching service
 * worker precache. Used when the server's workspace epoch or owner id changed:
 * queued mutations from the old workspace must not be replayed.
 *
 * Stores are cleared instead of deleting the database because a pending
 * delete blocks while another tab still holds the connection.
 */
/**
 * Set when the most recent `clearLocalTaskState()` purge failed. The launch
 * path (outbox `replayOutboxBeforeBootstrap`) consumes it: workspace-sync
 * swallows a purge failure and returns `false` exactly as it does for "no
 * reset needed", so this flag — confirmed against a fresh stamp check there
 * — is how a decided-but-failed reset aborts that launch's replay instead
 * of applying the previous workspace's queued ops. A successful clear
 * resets it; `resetLaunchOutboxState` clears it on sign-out/sign-in.
 */
let clearLocalTaskStateFailed = false;

export function consumeClearLocalTaskStateFailure(): boolean {
  const failed = clearLocalTaskStateFailed;
  clearLocalTaskStateFailed = false;
  return failed;
}

export function resetClearLocalTaskStateFailure(): void {
  clearLocalTaskStateFailed = false;
}

export async function clearLocalTaskState(
  timeoutMs: number = IDB_PURGE_TIMEOUT_MS,
): Promise<void> {
  // One overall deadline for the whole purge: every IDB await (open, both
  // store clears, and the closing closeDb) races the remaining budget, so
  // a blocked open settles this promise within `timeoutMs` instead of
  // pending forever (an older tab holding a v1 connection open must not
  // strand the session-expiry/logout redirect).
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => Math.max(0, deadline - Date.now());
  try {
    // getDb() inside the try: a rejected/blocked/timed-out open must still
    // reach the finally (closeDb) and must be recorded as a failed purge,
    // not escape the try/finally that owns the connection lifecycle.
    const db = await withIdbTimeout(
      getDb(),
      remaining(),
      "clearLocalTaskState:getDb",
    );
    await withIdbTimeout(
      db.clear("outbox"),
      remaining(),
      "clearLocalTaskState:clear-outbox",
    );
    await withIdbTimeout(
      db.clear("query"),
      remaining(),
      "clearLocalTaskState:clear-query",
    );
    clearLocalTaskStateFailed = false;
  } catch (error) {
    clearLocalTaskStateFailed = true;
    throw error;
  } finally {
    try {
      await closeDb?.(Math.min(IDB_CLOSE_TIMEOUT_MS, remaining()));
    } catch {
      // closeDb is best-effort here; the purge result above is authoritative.
    }
  }
}

/**
 * Purge local PWA data on logout/session expiry (plan §7/§8).
 *
 * Removes every Cache Storage entry (including Workbox precache; it will be
 * restored on the next online load), the Morrow IndexedDB database (query
 * cache + outbox), and app-scoped localStorage/sessionStorage values. The
 * theme preference is intentionally preserved.
 */
export async function purgeLocalData(
  timeoutMs: number = IDB_PURGE_TIMEOUT_MS,
): Promise<void> {
  if (typeof window === "undefined") return;

  // One overall deadline for the whole purge (Cache Storage, service
  // worker, IndexedDB): every awaited step races the remaining budget, so
  // this settles within `timeoutMs` even if the IDB open pends forever on
  // a blocked older connection — callers (session expiry/logout) navigate
  // away on this promise. Steps that time out are skipped; the synchronous
  // storage clears below always run.
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => Math.max(0, deadline - Date.now());

  if ("caches" in window) {
    try {
      const names = await withIdbTimeout(
        caches.keys(),
        remaining(),
        "purgeLocalData:caches.keys",
      );
      await withIdbTimeout(
        Promise.all(names.map((name) => caches.delete(name))),
        remaining(),
        "purgeLocalData:caches.delete",
      );
    } catch (error) {
      console.warn("[morrow] could not clear caches", error);
    }
  }

  // Remove the worker as well: its precache was just purged, so force a clean
  // install on the next authenticated load instead of leaving a broken shell.
  if ("serviceWorker" in navigator) {
    try {
      const registrations = await withIdbTimeout(
        navigator.serviceWorker.getRegistrations(),
        remaining(),
        "purgeLocalData:serviceWorker.getRegistrations",
      );
      await withIdbTimeout(
        Promise.all(registrations.map((registration) => registration.unregister())),
        remaining(),
        "purgeLocalData:serviceWorker.unregister",
      );
    } catch (error) {
      console.warn("[morrow] could not unregister service worker", error);
    }
  }

  try {
    await clearLocalTaskState(remaining());
  } catch (error) {
    console.warn("[morrow] could not clear IndexedDB", error);
  }

  try {
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (key && key.startsWith("morrow.") && key !== "morrow.theme") {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Storage can be disabled; nothing else to purge.
  }

  try {
    sessionStorage.clear();
  } catch {
    // Ignore.
  }
}
