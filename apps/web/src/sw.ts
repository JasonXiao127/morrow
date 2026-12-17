/// <reference lib="webworker" />
/**
 * Morrow service worker (plan §7).
 *
 * - injectManifest precaches the hashed app shell; navigation falls back to
 *   index.html only for SPA routes.
 * - `/api/*`, `/healthz` and `/readyz` are NetworkOnly. Authenticated
 *   API GETs and 401s are never cached.
 * - Push payloads are deduped by `deliveryId` (at-least-once Web Push) and
 *   coalesced by `tag` (Topic, max 32 base64url chars on the server).
 * - Updates are prompt-based: this SW never calls skipWaiting on install.
 *   The page sends SKIP_WAITING only after the user chooses to update.
 */
import { clientsClaim } from "workbox-core";
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  matchPrecache,
  precacheAndRoute,
} from "workbox-precaching";
import {
  NavigationRoute,
  registerRoute,
  setCatchHandler,
} from "workbox-routing";
import { NetworkOnly } from "workbox-strategies";
import {
  hasSeenDelivery,
  markDeliverySeen,
  normalizePushPayload,
  urlBase64ToUint8Array,
  type DedupeCacheFactory,
  type DedupeCacheLike,
  type NormalizedPushPayload,
} from "./lib/push-dedupe";

interface PrecacheManifestEntry {
  url: string;
  revision: string | null;
}

declare global {
  interface WorkerGlobalScope {
    __WB_MANIFEST: Array<PrecacheManifestEntry>;
  }
}

const sw = self as unknown as ServiceWorkerGlobalScope;

precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();
clientsClaim();

registerRoute(
  ({ url }) =>
    url.pathname === "/api/events" ||
    url.pathname.startsWith("/api/") ||
    url.pathname === "/caldav" ||
    url.pathname.startsWith("/caldav/") ||
    url.pathname === "/.well-known" ||
    url.pathname.startsWith("/.well-known/") ||
    url.pathname === "/healthz" ||
    url.pathname === "/readyz",
  new NetworkOnly(),
);

registerRoute(
  new NavigationRoute(createHandlerBoundToURL("index.html"), {
    denylist: [
      /^\/api\//,
      /^\/api\/events/,
      /^\/caldav(?:\/|$)/,
      /^\/\.well-known(?:\/|$)/,
      /^\/healthz$/,
      /^\/readyz$/,
      /^\/mcp/,
    ],
  }),
);

/**
 * Navigation precache-miss fallback: if the precached app shell was evicted
 * (storage pressure) but this worker survived, a cold navigation must get an
 * app document instead of the browser's offline error page. Prefer the
 * precached index when present; otherwise serve a minimal inline shell that
 * explains the state and self-recovers on the next online navigation. The
 * /api + /caldav denylist above is unchanged, and non-navigation failures
 * rethrow (the browser keeps its normal network-error behavior for them).
 */
const OFFLINE_FALLBACK_HTML =
  "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
  "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
  "<title>Morrow — offline</title></head><body>" +
  "<main style=\"font-family:system-ui,sans-serif;padding:2rem 1rem;text-align:center\">" +
  "<h1>You're offline — reopen Morrow when connected</h1>" +
  "<p>Morrow could not load its saved app shell. Reconnect and reopen the app; " +
  "saved reminders and queued changes are still on this device.</p>" +
  "</main></body></html>";

setCatchHandler(async ({ request }) => {
  if (request.mode !== "navigate") {
    throw new Error("Request failed and no fallback is available.");
  }
  try {
    const precached =
      (await matchPrecache("index.html")) ??
      (await matchPrecache("/index.html"));
    if (precached) return precached;
  } catch {
    // Fall through to the inline offline shell.
  }
  return new Response(OFFLINE_FALLBACK_HTML, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
});

/* -------------------------------------------------------------------------- */
/* Updates                                                                    */
/* -------------------------------------------------------------------------- */

sw.addEventListener("message", (event: ExtendableMessageEvent) => {
  const data = event.data as { type?: string } | null;
  if (data?.type === "SKIP_WAITING") {
    // Tie activation to the message event's lifetime. The page drains its
    // own long-lived fetches (SSE) separately — see lib/pwa.ts.
    event.waitUntil(sw.skipWaiting());
  }
});

/* -------------------------------------------------------------------------- */
/* Background Sync (one-shot outbox wake-up)                                  */
/* -------------------------------------------------------------------------- */

/**
 * Page-mediated only: this handler deliberately does NOT read the outbox
 * IndexedDB and replay mutations from the worker. The page owns the auth
 * session/cookies, the cross-tab Web Lock, revision propagation between
 * chained ops, and conflict handling (lib/outbox.ts) — duplicating that
 * here would risk replaying against the wrong workspace or double-applying.
 * So the worker only wakes open clients; each client drains its own queue
 * via `replayOutbox()`. With no clients open, the handler simply completes:
 * the next launch drains the queue through `replayOutboxBeforeBootstrap`.
 */
const onBackgroundSync = (event: ExtendableEvent & { tag?: string }) => {
  if (event.tag !== "morrow-outbox") return;
  event.waitUntil(
    (async () => {
      try {
        const windowClients = await sw.clients.matchAll({
          type: "window",
          includeUncontrolled: true,
        });
        for (const client of windowClients) {
          try {
            client.postMessage({ type: "morrow:outbox-sync" });
          } catch {
            // Best effort per client.
          }
        }
      } catch {
        // Best effort; launch-time replay is the backstop.
      }
    })(),
  );
};
// `sync` is not in this lib's ServiceWorkerGlobalScopeEventMap, hence the cast.
sw.addEventListener("sync", onBackgroundSync as unknown as EventListener);

/* -------------------------------------------------------------------------- */
/* Push                                                                       */
/* -------------------------------------------------------------------------- */

interface PushData extends NormalizedPushPayload {
  title: string;
  body: string;
  url: string;
  deliveryId: string;
  tag: string;
}

function parsePushData(event: PushEvent): PushData {
  try {
    return normalizePushPayload(event.data?.json()) as PushData;
  } catch {
    return normalizePushPayload({
      title: "Morrow",
      body: event.data?.text() ?? "You have a reminder.",
    }) as PushData;
  }
}

async function setBadge(count: number): Promise<void> {
  const navigatorWithBadge = sw.navigator as unknown as {
    setAppBadge?: (value?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };
  try {
    if (count <= 0) {
      await navigatorWithBadge.clearAppBadge?.();
      return;
    }
    if (typeof navigatorWithBadge.setAppBadge !== "function") return;
    await navigatorWithBadge.setAppBadge(count);
  } catch {
    // Badging API is progressive; ignore.
  }
}

/**
 * Focus an existing Morrow window and navigate it, or open a new one. Used by
 * notification clicks and by failed notification actions.
 */
async function focusOrOpen(absolute: string, target: string): Promise<void> {
  const windowClients = await sw.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });

  const exact = windowClients.find((client) => client.url === absolute);
  if (exact) {
    await exact.focus();
    return;
  }

  const sameOrigin = windowClients.find((client) => {
    try {
      return new URL(client.url).origin === sw.location.origin;
    } catch {
      return false;
    }
  });
  if (sameOrigin) {
    const focused = await sameOrigin.focus();
    try {
      await focused.navigate(absolute);
      return;
    } catch {
      try {
        await focused.navigate(new URL("/today", sw.location.origin).href);
        return;
      } catch {
        focused.postMessage({ type: "MORROW_NAVIGATE", url: target });
        return;
      }
    }
  }

  try {
    await sw.clients.openWindow(absolute);
  } catch {
    try {
      await sw.clients.openWindow("/today");
    } catch {
      // Nothing else the SW can do; the OS will surface the app icon.
    }
  }
}

interface NotificationActionData {
  url?: string;
  taskId?: string;
  taskRev?: number;
  deliveryId?: string;
  badgeCount?: number;
  kind?: string;
}

/**
 * Complete or snooze from the notification shade. The server requires an
 * If-Match revision; a stale push falls back to opening the task rather than
 * pretending the action succeeded.
 */
async function runNotificationAction(
  action: "complete" | "snooze",
  data: NotificationActionData,
): Promise<void> {
  const target = normalizePushPayload({ url: data.url }).url;
  if (!data.taskId) {
    await focusOrOpen(new URL(target, sw.location.origin).href, target);
    return;
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    // Delivery id makes a retried tap idempotent; the server also enforces
    // the revision below.
    ...(data.deliveryId
      ? { "idempotency-key": `notif:${data.deliveryId}:${action}` }
      : {}),
    ...(typeof data.taskRev === "number"
      ? { "if-match": `"rev-${data.taskRev}"` }
      : {}),
  };
  const body =
    action === "complete"
      ? {}
      : { until: new Date(Date.now() + 10 * 60_000).toISOString() };
  try {
    const response = await fetch(
      `/api/tasks/${encodeURIComponent(data.taskId)}/${action}`,
      {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify(body),
      },
    );
    if (response.ok) {
      const remaining = Math.max(0, (data.badgeCount ?? 1) - 1);
      await setBadge(remaining);
      return;
    }
  } catch {
    // Network failure: fall through to the app so the user sees the task.
  }
  await focusOrOpen(new URL(target, sw.location.origin).href, target);
}

const inFlightPushDeliveries = new Map<string, Promise<boolean>>();

/**
 * Claim the right to show one delivery, coalescing concurrent duplicates.
 * A duplicate waits for the in-flight attempt; if that attempt fails (and does
 * not record the dedupe marker), the waiter retries so the push is not lost.
 */
async function reservePushDelivery(
  cacheFactory: DedupeCacheFactory,
  deliveryId: string,
): Promise<{
  release: (shown: boolean) => void;
} | null> {
  for (;;) {
    if (await hasSeenDelivery(cacheFactory, deliveryId)) return null;
    const existing = inFlightPushDeliveries.get(deliveryId);
    if (existing) {
      const shown = await existing.catch(() => false);
      if (shown) return null;
      continue;
    }
    let resolveGate!: (shown: boolean) => void;
    const gate = new Promise<boolean>((resolve) => {
      resolveGate = resolve;
    });
    inFlightPushDeliveries.set(deliveryId, gate);
    return {
      release: (shown: boolean) => {
        if (inFlightPushDeliveries.get(deliveryId) === gate) {
          inFlightPushDeliveries.delete(deliveryId);
        }
        resolveGate(shown);
      },
    };
  }
}

sw.addEventListener("push", (event: PushEvent) => {
  event.waitUntil(
    (async () => {
      const data = parsePushData(event);
      const cacheFactory: DedupeCacheFactory = (name) =>
        caches.open(name) as unknown as Promise<DedupeCacheLike>;

      // Dedupe replayed deliveries. Check before showing, but persist the
      // marker only after showNotification resolves so a failed show can be
      // retried on replay. The in-flight map coalesces concurrent duplicates
      // and lets a waiter retry if the first attempt fails.
      let reservation: { release: (shown: boolean) => void } | null = null;
      if (data.deliveryId) {
        reservation = await reservePushDelivery(cacheFactory, data.deliveryId);
        if (!reservation) return;
      }

      let shown = false;
      try {
        // `tag` is the server's Topic (<=32 chars). Same-tag notifications
        // replace/coalesce on most platforms; iOS may ignore it, so the server
        // also keeps the burst small and prefers one digest. An untagged digest
        // falls back to "morrow-digest" in normalizePushPayload so digests
        // coalesce instead of stacking; singles fall back to their deliveryId.
        const tag = (data.tag || data.deliveryId || "morrow-reminder").slice(0, 64);

        const actions =
          data.taskId && data.kind === "reminder" && data.taskRev !== undefined
            ? [
                { action: "complete", title: "Complete" },
                { action: "snooze", title: "Snooze 10m" },
              ]
            : [];
        await sw.registration.showNotification(data.title, {
          body: data.body,
          tag,
          renotify: false,
          data: {
            url: data.url,
            taskId: data.taskId,
            taskRev: data.taskRev,
            deliveryId: data.deliveryId || undefined,
            badgeCount: data.badgeCount,
            kind: data.kind,
          },
          actions,
          icon: "/icons/icon-192.png",
          badge: "/icons/icon-192.png",
          timestamp: Date.now(),
        } as NotificationOptions & {
          renotify?: boolean;
          actions?: Array<{ action: string; title: string }>;
        });
        shown = true;

        if (data.deliveryId) {
          await markDeliverySeen(cacheFactory, data.deliveryId);
        }
        await setBadge(data.badgeCount ?? 1);
      } finally {
        reservation?.release(shown);
      }
    })(),
  );
});

sw.addEventListener("notificationclick", (event: NotificationEvent) => {
  event.notification.close();

  const data = event.notification.data as NotificationActionData | undefined;
  const target = normalizePushPayload({ url: data?.url }).url;
  const absolute = new URL(target, sw.location.origin).href;

  if (event.action === "complete" || event.action === "snooze") {
    event.waitUntil(runNotificationAction(event.action, data ?? {}));
    return;
  }

  event.waitUntil(focusOrOpen(absolute, target));
});

/* -------------------------------------------------------------------------- */
/* Subscription change                                                        */
/* -------------------------------------------------------------------------- */

async function notifyClientsToResync(): Promise<void> {
  try {
    const clients = await sw.clients.matchAll({
      type: "window",
      includeUncontrolled: true,
    });
    for (const client of clients) {
      client.postMessage({ type: "MORROW_PUSH_RESYNC" });
    }
  } catch {
    // Best effort.
  }
}

async function postSubscription(subscription: PushSubscription): Promise<boolean> {
  try {
    const response = await fetch("/api/push/subscriptions", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subscription: subscription.toJSON() }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Best-effort where supported. iOS never fires this event; launch-time
 * resync in the page (`resyncPushSubscription`) is the real mechanism.
 */
sw.addEventListener("pushsubscriptionchange", (event: Event) => {
  const extendable = event as ExtendableEvent & {
    newSubscription?: PushSubscription | null;
  };

  extendable.waitUntil(
    (async () => {
      try {
        let subscription = extendable.newSubscription ?? null;

        if (!subscription) {
          const response = await fetch("/api/push/vapid-public-key", {
            credentials: "same-origin",
          });
          if (!response.ok) {
            await notifyClientsToResync();
            return;
          }
          const body = (await response.json()) as {
            publicKey?: string;
            key?: string;
          };
          const key = body.publicKey || body.key;
          if (!key) {
            await notifyClientsToResync();
            return;
          }
          subscription = await sw.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(key) as unknown as BufferSource,
          });
        }

        const ok = await postSubscription(subscription);
        if (!ok) await notifyClientsToResync();
      } catch {
        // Best effort only; the next app launch rechecks subscription state.
        await notifyClientsToResync();
      }
    })(),
  );
});
