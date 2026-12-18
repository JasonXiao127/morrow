import { api } from "@/api";
import { clearAppBadge } from "./badge";
import { IDB_PURGE_TIMEOUT_MS, getDb, withIdbTimeout } from "./idb";
import { queryClient } from "./query";
import {
  queryPersister,
  setQueryPersistenceEnabled,
} from "./query-persistence";
import { resetLaunchOutboxState } from "./outbox";
import { resetPushLaunchState, unsubscribeFromPush } from "./push";
import { registerServiceWorker } from "./pwa";
import { purgeLocalData } from "./storage";
import { clearUndo } from "./undo";

/** Local marker: an explicit sign-out on this browser must not auto-sign back
 * in from a still-valid HttpOnly server cookie when connectivity returns. */
export const EXPLICIT_SIGNOUT_KEY = "morrow.signedOut";

export function hasExplicitSignOut(): boolean {
  try {
    return localStorage.getItem(EXPLICIT_SIGNOUT_KEY) === "1";
  } catch {
    return false;
  }
}

export function markExplicitSignOut(): void {
  try {
    localStorage.setItem(EXPLICIT_SIGNOUT_KEY, "1");
  } catch {
    // Storage can be unavailable; the in-memory/navigation path still applies.
  }
}

export function clearExplicitSignOut(): void {
  try {
    localStorage.removeItem(EXPLICIT_SIGNOUT_KEY);
  } catch {
    // Ignore disabled storage.
  }
}

/**
 * Drop the browser push subscription before an account switch/login. When an
 * existing session cookie is present this also unlinks this account's server
 * row; when it is absent (or the request fails) the local unsubscribe still
 * runs so the previous account's device binding is never reused.
 */
export async function releasePriorPushSubscription(): Promise<void> {
  try {
    await withTimeout(unsubscribeFromPush(), 2_000);
  } catch {
    // Best effort: never block sign-in on push cleanup.
  }
}

/**
 * End the current session and remove all local app state.
 * Never let a failed logout request keep task data in the browser.
 */
export async function endSession(options: { expired?: boolean } = {}): Promise<void> {
  // The persister must be quiet before the database is deleted, otherwise its
  // subscription reopens the DB while deletion is in flight.
  setQueryPersistenceEnabled(false);
  // Drop the push credential while the session can still authenticate the
  // DELETE. Doing this after logout leaves a server row pointing at a dead
  // browser subscription; an expired session skips logout but must still
  // release the browser subscription for the next account.
  try {
    await withTimeout(unsubscribeFromPush(), 2_000);
  } catch {
    // Push cleanup is best-effort; never let it strand the local purge.
  }
  if (!options.expired) {
    try {
      // Bounded like the push cleanup above: apiFetch has no timeout of
      // its own, and a hung logout request must not strand the purge (and
      // the redirect that waits on this function). A logout that settles
      // within the budget is awaited exactly as before.
      await withTimeout(api.logout(), 2_000);
    } catch {
      // Offline or already revoked: local purge still matters.
    }
  }
  clearUndo();
  resetLaunchOutboxState();
  resetPushLaunchState();
  try {
    // Bounded for the same reason: a pending badge call must not strand
    // the purge or the navigation after it.
    await withTimeout(clearAppBadge(), 2_000);
  } catch {
    // Badging is best-effort; never let it strand the session end.
  }
  // purgeLocalData is itself deadline-bounded (IDB_PURGE_TIMEOUT_MS), so
  // a blocked IDB open can no longer pend this await — and with it the
  // login/session-expired redirect — forever.
  await purgeLocalData();
  // Record the explicit sign-out after the purge (which clears morrow.* keys,
  // including any stale marker) so a still-valid HttpOnly cookie from an
  // offline logout cannot silently sign this browser back in on reconnect.
  if (!options.expired) markExplicitSignOut();
  queryClient.clear();
}

/** Bound local-storage cleanup so a blocked tab can never strand a login. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    promise,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

/** Clear any pre-session cache after a successful setup/login. */
export async function prepareFreshSession(): Promise<void> {
  setQueryPersistenceEnabled(false);
  // Backstop for any login/setup path that replaced the cookie before this
  // ran: never carry a previous account's browser push subscription forward.
  await releasePriorPushSubscription();
  resetLaunchOutboxState();
  resetPushLaunchState();
  clearExplicitSignOut();
  const cleanup = (async () => {
    // One overall deadline shared by both steps (the outer withTimeout
    // below remains as a backstop): a blocked IDB open times out here
    // instead of continuing in the background past the bound.
    const deadline = Date.now() + IDB_PURGE_TIMEOUT_MS;
    const remaining = (): number => Math.max(0, deadline - Date.now());
    try {
      await queryPersister.removeClient(remaining());
    } catch {
      // A missing DB is expected on first setup.
    }
    try {
      // A prior account may have left an outbox. Never replay it under the
      // new session.
      const db = await withIdbTimeout(
        getDb(),
        remaining(),
        "prepareFreshSession:getDb",
      );
      await withIdbTimeout(
        db.clear("outbox"),
        remaining(),
        "prepareFreshSession:clear-outbox",
      );
    } catch {
      // Best effort; the sign-out purge usually removed the database already.
    }
  })();
  await withTimeout(cleanup, 2_000);
  queryClient.clear();
  setQueryPersistenceEnabled(true);
  // purgeLocalData unregistered the worker on logout/expiry; without this a
  // same-tab SPA sign-in leaves the app without a service worker (offline
  // shell + push repair) until a full reload.
  registerServiceWorker();
}
