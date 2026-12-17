/**
 * Prompt-based service worker updates (plan §7).
 *
 * vite-plugin-pwa is configured with injectManifest + registerType "prompt".
 * We register manually so the app controls when a waiting worker activates;
 * the SW never calls skipWaiting on install.
 */

import { safeInAppPath } from "./push-dedupe";

export const SW_UPDATE_EVENT = "morrow:sw-update";

export interface ServiceWorkerUpdateDetail {
  registration: ServiceWorkerRegistration;
}

let updateNotified = false;
let reloadWhenActivated = false;

/* -------------------------------------------------------------------------- */
/* Forced-reload loop guard                                                   */
/* -------------------------------------------------------------------------- */
// The activation fallback below force-reloads the page when a waiting
// worker never activates. If activation still cannot proceed (e.g. another
// client holds the incumbent), that reload lands on the same waiting+active
// pair and would loop reload-after-reload. Persist the attempted pair in
// sessionStorage (survives the forced reload, scoped to this tab session)
// and skip the forced reload the next time for the same pair. The update
// toast still shows; only the forced reload is suppressed.
export const SW_RELOAD_ATTEMPT_KEY_PREFIX = "morrow.sw-reload-attempt:";
export const SW_ACTIVATION_GRACE_MS = 6_000;

export interface SwWorkerPair {
  waitingUrl: string;
  activeUrl: string;
}

export function swWorkerPairKey(pair: SwWorkerPair): string {
  return `${SW_RELOAD_ATTEMPT_KEY_PREFIX}${pair.waitingUrl}|${pair.activeUrl}`;
}

function defaultSessionStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function hasAttemptedSwReload(
  pair: SwWorkerPair,
  storage: Storage | null = defaultSessionStorage(),
): boolean {
  try {
    return storage?.getItem(swWorkerPairKey(pair)) === "1";
  } catch {
    return false;
  }
}

export function markSwReloadAttempted(
  pair: SwWorkerPair,
  storage: Storage | null = defaultSessionStorage(),
): void {
  try {
    storage?.setItem(swWorkerPairKey(pair), "1");
  } catch {
    // Storage unavailable: the guard degrades to the old always-reload path.
  }
}

function workerPairOf(registration: ServiceWorkerRegistration): SwWorkerPair {
  return {
    waitingUrl: registration.waiting?.scriptURL ?? "",
    activeUrl: registration.active?.scriptURL ?? "",
  };
}

/* -------------------------------------------------------------------------- */
/* EventSource tracking (activation drain)                                    */
/* -------------------------------------------------------------------------- */
// Chromium defers a waiting worker's activation while the incumbent worker
// still has a long-lived fetch event in flight — our SSE stream
// (`/api/events`, NetworkOnly through the incumbent). Closing the page's
// EventSources when the user accepts an update lets the incumbent drain so
// activation proceeds in this page, and the controllerchange listener then
// reloads into the new shell. The stream module keeps its handle private,
// so instances are tracked here via a subclass installed before the app
// creates its stream (main.tsx calls registerServiceWorker() pre-render).
const trackedEventSources = new Set<EventSource>();
let eventSourceTrackingInstalled = false;

export function trackEventSources(): void {
  if (eventSourceTrackingInstalled) return;
  if (typeof window === "undefined" || !("EventSource" in window)) return;
  const NativeEventSource = window.EventSource;
  class TrackedEventSource extends NativeEventSource {
    constructor(...args: ConstructorParameters<typeof EventSource>) {
      super(...args);
      trackedEventSources.add(this);
    }

    close(): void {
      trackedEventSources.delete(this);
      super.close();
    }
  }
  try {
    window.EventSource = TrackedEventSource;
    eventSourceTrackingInstalled = true;
  } catch {
    // Frozen global (embedded/test contexts): draining is best-effort.
  }
}

function closeTrackedEventSources(): void {
  for (const source of [...trackedEventSources]) {
    try {
      source.close();
    } catch {
      // Already closed; nothing to drain.
    }
  }
  trackedEventSources.clear();
}

/* -------------------------------------------------------------------------- */
/* Activation watch                                                           */
/* -------------------------------------------------------------------------- */
// After SKIP_WAITING the stream module may auto-reconnect its EventSource
// (backoff), which would re-block activation. Keep draining tracked streams
// until the waiting worker leaves the registration; if activation still has
// not started after a grace period, re-post and reload as a last resort
// (the reload kills the client and its fetches, unblocking activation).
let activationWatchTimer: ReturnType<typeof setInterval> | null = null;
let activationFallbackTimer: ReturnType<typeof setTimeout> | null = null;

function stopActivationWatch(): void {
  if (activationWatchTimer) {
    clearInterval(activationWatchTimer);
    activationWatchTimer = null;
  }
  if (activationFallbackTimer) {
    clearTimeout(activationFallbackTimer);
    activationFallbackTimer = null;
  }
}

function armActivationWatch(registration: ServiceWorkerRegistration): void {
  stopActivationWatch();
  activationWatchTimer = setInterval(() => {
    if (!registration.waiting) {
      stopActivationWatch();
      return;
    }
    closeTrackedEventSources();
  }, 400);
  activationFallbackTimer = setTimeout(() => {
    stopActivationWatch();
    if (!registration.waiting) return;
    registration.waiting.postMessage({ type: "SKIP_WAITING" });
    closeTrackedEventSources();
    // Already force-reloaded once for this waiting+active pair in this tab
    // session: reloading again would loop. The update toast remains the
    // user's explicit path (applyServiceWorkerUpdate re-posts SKIP_WAITING).
    const pair = workerPairOf(registration);
    if (hasAttemptedSwReload(pair)) return;
    markSwReloadAttempted(pair);
    if (typeof window !== "undefined") window.location.reload();
  }, SW_ACTIVATION_GRACE_MS);
}

function dispatchUpdate(registration: ServiceWorkerRegistration): void {
  if (updateNotified || !navigator.serviceWorker.controller) return;
  updateNotified = true;
  window.dispatchEvent(
    new CustomEvent<ServiceWorkerUpdateDetail>(SW_UPDATE_EVENT, {
      detail: { registration },
    }),
  );
}

export function onServiceWorkerUpdate(
  handler: (registration: ServiceWorkerRegistration) => void,
): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<ServiceWorkerUpdateDetail>).detail;
    if (detail?.registration) handler(detail.registration);
  };
  window.addEventListener(SW_UPDATE_EVENT, listener);
  return () => window.removeEventListener(SW_UPDATE_EVENT, listener);
}

export async function applyServiceWorkerUpdate(): Promise<boolean> {
  if (!("serviceWorker" in navigator)) return false;
  trackEventSources();
  const registration = await navigator.serviceWorker.getRegistration();
  const waiting = registration?.waiting;
  if (!waiting || !registration) return false;
  reloadWhenActivated = true;
  waiting.postMessage({ type: "SKIP_WAITING" });
  // Drain long-lived fetches (SSE) held by the incumbent worker so Chromium
  // can start activation; see "EventSource tracking" above.
  closeTrackedEventSources();
  armActivationWatch(registration);
  return true;
}

/** The waiting worker, if an update is installed but not activated yet. */
export async function waitingServiceWorker(): Promise<ServiceWorker | null> {
  if (!("serviceWorker" in navigator)) return null;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    return registration?.waiting ?? null;
  } catch {
    return null;
  }
}

let swBaseListenersInstalled = false;
let activeSwRegistration: ServiceWorkerRegistration | null = null;
let lastVisibilityUpdateCheck = 0;
let loadListenerPending = false;
const observedSwRegistrations = new WeakSet<object>();

export function registerServiceWorker(): void {
  // Install stream tracking before the app mounts its EventSource (main.tsx
  // calls this pre-render); a no-op outside browsers/without EventSource.
  trackEventSources();
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;

  // Logout/expiry unregisters the worker and clears its precache; signing
  // back in through the SPA calls this again to re-register without reload.
  // Global listeners are installed once so repeated calls never stack.
  if (!swBaseListenersInstalled) {
    swBaseListenersInstalled = true;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloadWhenActivated) window.location.reload();
    });

    // If a WindowClient cannot navigate itself, the SW asks the page to route.
    navigator.serviceWorker.addEventListener("message", (event) => {
      const data = event.data as { type?: string; url?: string } | null;
      if (data?.type !== "MORROW_NAVIGATE") return;
      const candidate = safeInAppPath(data.url);
      if (!candidate) return;
      try {
        const resolved = new URL(candidate, window.location.origin);
        if (resolved.origin !== window.location.origin) return;
        window.location.assign(`${resolved.pathname}${resolved.search}${resolved.hash}`);
      } catch {
        // Malformed navigation targets are ignored, never assigned.
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastVisibilityUpdateCheck < 60_000) return;
      lastVisibilityUpdateCheck = now;
      activeSwRegistration?.update().catch(() => {
        // Offline is expected; a later visibility change retries.
      });
    });
  }

  const register = async () => {
    try {
      const registration = await navigator.serviceWorker.register("/sw.js", {
        scope: "/",
        updateViaCache: "none",
      });
      activeSwRegistration = registration;

      if (registration.waiting) dispatchUpdate(registration);

      if (!observedSwRegistrations.has(registration)) {
        observedSwRegistrations.add(registration);
        registration.addEventListener("updatefound", () => {
          const installing = registration.installing;
          if (!installing) return;
          installing.addEventListener("statechange", () => {
            if (
              installing.state === "installed" &&
              navigator.serviceWorker.controller
            ) {
              dispatchUpdate(registration);
            }
          });
        });
      }
    } catch (error) {
      console.warn("[morrow] service worker registration failed", error);
    }
  };

  if (document.readyState === "complete") {
    void register();
  } else if (!loadListenerPending) {
    loadListenerPending = true;
    window.addEventListener(
      "load",
      () => {
        loadListenerPending = false;
        void register();
      },
      { once: true },
    );
  }
}
