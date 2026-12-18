import { useCallback, useEffect, useState } from "react";
import { isApiError, pushApi } from "@/api";
import { urlBase64ToUint8Array } from "./push-dedupe";
import { requestPersistentStorage } from "./storage";

/**
 * Push state + subscription management (plan §7).
 *
 * Rules:
 * - Ask for permission only from a user gesture (Settings / after the first
 *   reminder). Never re-prompt after denial; show the OS re-enable path.
 * - iOS 16.4+ requires an installed Home Screen app for Web Push. iOS never
 *   fires `pushsubscriptionchange`, so every launch calls
 *   `resyncPushSubscription()` when permission is granted.
 * - A granted permission without a PushManager subscription is repaired on
 *   launch; the server upsert is idempotent by endpoint hash.
 * - `subscribed` is server-aware: it stays false when the server positively
 *   reports `503 push_not_configured`, even if this browser still holds a
 *   local PushManager subscription. Such a subscription is undeliverable
 *   (VAPID removed / pre-configuration / restored DB) and must never render
 *   as "Registered" or enable a test ping that can only 503.
 */

export interface PushStatus {
  supported: boolean;
  permission: NotificationPermission | "unsupported";
  subscribed: boolean;
  /**
   * Server-side Web Push configuration from `GET /api/push/vapid-public-key`:
   * `true` when the server returned a key, `false` only on the typed
   * `503 push_not_configured`, and `null` when unknown (not checked yet,
   * unsupported, offline, 401, or any other fetch failure). Unknown must
   * never render as "not configured".
   */
  configured: boolean | null;
  /** True only when the server positively reported `push_not_configured`. */
  unconfigured: boolean;
  standalone: boolean;
  ios: boolean;
  /** False on a plain-HTTP LAN origin; Web Push needs a secure context. */
  secureContext: boolean;
  loading: boolean;
  busy: boolean;
  error: string | null;
  /** Resolves with the freshly observed subscription state (not a stale render value). */
  refresh: () => Promise<boolean>;
  requestPermission: () => Promise<NotificationPermission | "unsupported">;
  subscribe: () => Promise<PushSubscription | null>;
  unsubscribe: () => Promise<boolean>;
  sendTest: () => Promise<{
    ok?: boolean;
    sent?: number;
    failed?: number;
    disabled?: number;
  }>;
}

export function isIosDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  const iPadOs =
    navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  return /iPad|iPhone|iPod/.test(ua) || iPadOs;
}

export function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const navigatorStandalone = (
    navigator as Navigator & { standalone?: boolean }
  ).standalone;
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    navigatorStandalone === true
  );
}

export function pushSecureContext(): boolean {
  return typeof window !== "undefined" && window.isSecureContext === true;
}

export function pushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "Notification" in window &&
    "serviceWorker" in navigator &&
    "PushManager" in window
  );
}

/**
 * Localhost (or plain HTTP) origins: Web Push works in desktop Chrome/Firefox
 * here, but Apple's push service rejects non-HTTPS origins and a localhost
 * VAPID subject. Callers use this for honest copy, never to block setup.
 */
export function isLocalhostOrigin(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname;
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host.endsWith(".localhost")
  );
}

async function activeRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator)) return null;
  const existing = await navigator.serviceWorker.getRegistration();
  if (!existing) return null;
  // `getRegistration` can return a registration with no active worker while
  // an update is installing; wait briefly for it to become active.
  if (existing.active) return existing;
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<ServiceWorkerRegistration | null>((resolve) =>
        window.setTimeout(() => resolve(existing), 3_000),
      ),
    ]);
  } catch {
    return existing;
  }
}

export const PUSH_NOT_CONFIGURED_MESSAGE =
  "Web Push is not configured on this server.";

/** Typed server signal (routesPush): 503 + `code: "push_not_configured"`. */
export function isPushNotConfiguredError(error: unknown): boolean {
  return (
    isApiError(error) && error.status === 503 && error.code === "push_not_configured"
  );
}

/** Typed server conflict (routesPush): 409 `subscription_owned`. */
export function isPushSubscriptionOwnedError(error: unknown): boolean {
  return (
    isApiError(error) &&
    error.status === 409 &&
    error.code === "subscription_owned"
  );
}

function pushErrorMessage(error: unknown, fallback: string): string {
  // The generic 5xx mask in apiErrorMessage would hide this; the detail is
  // operator-actionable and safe to show (it names no secret).
  if (isPushNotConfiguredError(error)) return PUSH_NOT_CONFIGURED_MESSAGE;
  return error instanceof Error ? error.message : fallback;
}

async function fetchVapidKey(): Promise<string | null> {
  const body = await pushApi.vapidPublicKey();
  return body.publicKey || body.key || null;
}

/**
 * Positive server-config probe used by `refresh()` and launch resync.
 * `true` = server returned a VAPID key; `false` = typed 503
 * `push_not_configured`; `null` = unknown (offline, 401, other 5xx, or a
 * keyless 200), in which case callers keep the local-subscription fallback
 * instead of claiming the server is unconfigured.
 */
export async function checkPushServerConfig(): Promise<boolean | null> {
  try {
    const key = await fetchVapidKey();
    return key ? true : null;
  } catch (error) {
    return isPushNotConfiguredError(error) ? false : null;
  }
}

/**
 * Create or refresh the browser subscription and upsert it server-side.
 * Safe to call repeatedly; the server keys by endpoint hash.
 */
export async function subscribeToPush(): Promise<PushSubscription | null> {
  if (!pushSupported() || !pushSecureContext()) return null;
  if (Notification.permission === "denied") return null;
  if (Notification.permission === "default") {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") return null;
  }

  const registration = await activeRegistration();
  if (!registration) return null;

  let vapidKey: string | null | undefined;
  const resolveVapidKey = async (): Promise<string | null> => {
    if (vapidKey === undefined) vapidKey = await fetchVapidKey();
    return vapidKey;
  };
  const createSubscription = async (): Promise<PushSubscription | null> => {
    const key = await resolveVapidKey();
    if (!key) return null;
    return registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(key) as unknown as BufferSource,
    });
  };

  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await createSubscription();
    if (!subscription) return null;
  }

  try {
    await pushApi.subscribe(subscription.toJSON());
  } catch (error) {
    if (!isPushSubscriptionOwnedError(error)) throw error;
    // A local PushSubscription from a previous account on this browser is
    // still owned by that account's server row (409 subscription_owned).
    // Drop it locally and create a fresh endpoint so the new account gets its
    // own registration instead of appearing subscribed to the old account.
    try {
      await subscription.unsubscribe();
    } catch {
      // Continue: pushManager.subscribe below is the real recovery attempt.
    }
    const fresh = await createSubscription();
    if (!fresh) return null;
    await pushApi.subscribe(fresh.toJSON());
    subscription = fresh;
  }
  // A successful subscribe is an engagement signal browsers weight for
  // storage persistence; retry silently (persist() never prompts) so the
  // offline outbox/bootstrap are protected. Fire-and-forget: a denied
  // request must not fail the subscription the user just granted.
  void requestPersistentStorage();
  return subscription;
}

/**
 * Read the current browser push endpoint without touching it. Used before a
 * login rotates the session cookie so the server can release the previous
 * account's matching binding while that session still authenticates the
 * request.
 */
export async function currentPushSubscriptionEndpoint(): Promise<string | null> {
  if (!pushSupported()) return null;
  try {
    const registration = await activeRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    return subscription?.endpoint ?? null;
  } catch {
    return null;
  }
}

/** Remove the browser subscription first, then the server row. */
export async function unsubscribeFromPush(): Promise<boolean> {
  if (!pushSupported()) return false;
  const registration = await activeRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return false;
  let serverError: unknown = null;
  try {
    await pushApi.unsubscribe(subscription.endpoint);
  } catch (error) {
    // 404 is idempotent: the row may already have been pruned on a 410 or
    // released by the login route on an account switch. Any other DELETE
    // failure is a real server-binding leak risk and must not be swallowed.
    if (!(isApiError(error) && error.status === 404)) {
      serverError = error;
    }
  }
  let removed = false;
  try {
    removed = await subscription.unsubscribe();
  } catch {
    // Still attempt the server-error propagation below.
  }
  if (serverError) throw serverError;
  return removed;
}

export async function sendTestPush(): Promise<{
  ok?: boolean;
  sent?: number;
  failed?: number;
  disabled?: number;
}> {
  return pushApi.test();
}

let launchResyncDone = false;

/** A new account on the same tab needs its own launch-time push repair. */
export function resetPushLaunchState(): void {
  launchResyncDone = false;
}

/**
 * Launch-time repair. iOS never fires `pushsubscriptionchange`; this is the
 * real recovery path when permission is granted but the endpoint is missing
 * or the server lost the row.
 */
export async function resyncPushSubscription(): Promise<boolean> {
  if (
    !pushSupported() ||
    !pushSecureContext() ||
    Notification.permission !== "granted"
  ) {
    return false;
  }
  // Silent repair only: when the server positively says push is not
  // configured, posting the held local subscription can only 503 (and a
  // SW `MORROW_PUSH_RESYNC` echo must not turn into a retry loop). Unknown
  // (`null`) keeps today's repair attempt. Explicit subscribe() actions
  // deliberately still go through subscribeToPush so the 503 surfaces.
  if ((await checkPushServerConfig()) === false) return false;
  try {
    const subscription = await subscribeToPush();
    return subscription !== null;
  } catch {
    return false;
  }
}

export function usePushStatus(): PushStatus {
  const [supported, setSupported] = useState(false);
  const [permission, setPermission] = useState<
    NotificationPermission | "unsupported"
  >("default");
  const [subscribed, setSubscribed] = useState(false);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [standalone] = useState(isStandalone);
  const [ios] = useState(isIosDevice);
  const [secureContext] = useState(pushSecureContext);

  const refresh = useCallback(async (): Promise<boolean> => {
    if (!pushSupported()) {
      setSupported(false);
      setPermission("unsupported");
      setSubscribed(false);
      setConfigured(null);
      setLoading(false);
      return false;
    }

    setSupported(true);
    setPermission(Notification.permission);
    try {
      // Server config and the local PushManager subscription are observed
      // together; permissions above compose unchanged, but a positive
      // unconfigured signal overrides any local subscription.
      const [localResult, configResult] = await Promise.allSettled([
        (async () => {
          const registration = await activeRegistration();
          return (
            (await registration?.pushManager.getSubscription()) ?? null
          );
        })(),
        checkPushServerConfig(),
      ]);
      const localSubscribed =
        localResult.status === "fulfilled" ? Boolean(localResult.value) : false;
      const serverConfigured =
        configResult.status === "fulfilled" ? configResult.value : null;
      const registered = serverConfigured === false ? false : localSubscribed;
      setConfigured(serverConfigured);
      setSubscribed(registered);
      return registered;
    } catch {
      setSubscribed(false);
      return false;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisibility);

    const onServiceWorkerMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string } | null;
      if (data?.type === "MORROW_PUSH_RESYNC") {
        void refresh();
        void resyncPushSubscription();
      }
    };
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", onServiceWorkerMessage);
    }

    // One launch-time repair attempt. It runs after the first refresh so a
    // denied permission or missing PushManager is never touched. Always
    // re-upsert: a local subscription can survive while the server row was
    // lost to a backup restore or database reset.
    if (!launchResyncDone) {
      launchResyncDone = true;
      window.setTimeout(() => {
        void (async () => {
          if (!pushSupported() || Notification.permission !== "granted") return;
          await resyncPushSubscription();
          await refresh();
        })();
      }, 1_500);
    }

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      if ("serviceWorker" in navigator) {
        navigator.serviceWorker.removeEventListener(
          "message",
          onServiceWorkerMessage,
        );
      }
    };
  }, [refresh]);

  const subscribe = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const subscription = await subscribeToPush();
      await refresh();
      if (!subscription) {
        setError("Push permission was not granted or no service worker is active.");
      }
      return subscription;
    } catch (err) {
      // A typed 503 here (held local sub POSTed to an unconfigured server)
      // must flip status immediately, not only on the next refresh: the
      // subscription is undeliverable and must stop rendering as registered.
      if (isPushNotConfiguredError(err)) {
        setConfigured(false);
        setSubscribed(false);
      }
      setError(
        pushErrorMessage(err, "Could not register for push notifications."),
      );
      return null;
    } finally {
      setBusy(false);
    }
  }, [refresh]);

  const unsubscribe = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const removed = await unsubscribeFromPush();
      await refresh();
      return removed;
    } catch (err) {
      setError(pushErrorMessage(err, "Could not remove this device."));
      return false;
    } finally {
      setBusy(false);
    }
  }, [refresh]);

  const sendTest = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      return await sendTestPush();
    } catch (err) {
      setError(pushErrorMessage(err, "The test push did not send."));
      throw err;
    } finally {
      setBusy(false);
    }
  }, []);

  const requestPermission = useCallback(async () => {
    if (!supported) return "unsupported" as const;
    if (!pushSecureContext()) {
      setError("Push needs HTTPS. Open Morrow at its secure address first.");
      return "unsupported" as const;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await Notification.requestPermission();
      setPermission(result);
      // Subscribing here keeps the existing Settings button working: the
      // permission response is the user gesture PushManager requires.
      if (result === "granted") {
        await subscribeToPush();
      }
      await refresh();
      return result;
    } catch (err) {
      setError(pushErrorMessage(err, "Notification permission failed."));
      return Notification.permission;
    } finally {
      setBusy(false);
    }
  }, [refresh, supported]);

  return {
    supported,
    permission,
    subscribed,
    configured,
    unconfigured: configured === false,
    standalone,
    ios,
    secureContext,
    loading,
    busy,
    error,
    refresh,
    requestPermission,
    subscribe,
    unsubscribe,
    sendTest,
  };
}
