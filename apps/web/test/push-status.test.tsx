// @vitest-environment jsdom
/**
 * Server-aware push status (R11 D3): `refresh()` must consult
 * GET /api/push/vapid-public-key, not only the local PushManager.
 * A typed `503 push_not_configured` overrides a held local subscription:
 * subscribed=false / unconfigured=true (which disables the Settings test
 * ping), while permission states still compose underneath.
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  vapidPublicKey: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  test: vi.fn(),
  getSubscription: vi.fn(),
  requestPermission: vi.fn(),
}));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    pushApi: {
      vapidPublicKey: mocks.vapidPublicKey,
      subscribe: mocks.subscribe,
      unsubscribe: mocks.unsubscribe,
      test: mocks.test,
    },
  };
});

import { ApiError } from "@/api";
import {
  PUSH_NOT_CONFIGURED_MESSAGE,
  checkPushServerConfig,
  isPushNotConfiguredError,
  resyncPushSubscription,
  usePushStatus,
} from "@/lib/push";

function notConfiguredError(detail?: string) {
  return new ApiError(
    503,
    { code: "push_not_configured", detail },
    "Request failed with status 503.",
  );
}

function makeLocalSubscription() {
  return {
    endpoint: "https://push.example/sub-1",
    toJSON: () => ({
      endpoint: "https://push.example/sub-1",
      keys: { p256dh: "p256dh-key", auth: "auth-key" },
    }),
    unsubscribe: vi.fn(async () => true),
  };
}

function installPushEnv({
  permission = "granted",
  local = false,
}: {
  permission?: NotificationPermission;
  local?: boolean;
}) {
  const subscription = local ? makeLocalSubscription() : null;
  mocks.getSubscription.mockResolvedValue(subscription);

  const registration = {
    active: {},
    pushManager: {
      getSubscription: mocks.getSubscription,
      subscribe: vi.fn(async () => subscription),
    },
  };
  const serviceWorker = {
    getRegistration: vi.fn(async () => registration),
    ready: Promise.resolve(registration),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };

  mocks.requestPermission.mockResolvedValue(permission);
  const notification = Object.assign(vi.fn(), {
    permission,
    requestPermission: mocks.requestPermission,
  });

  vi.stubGlobal("Notification", notification);
  Object.defineProperty(window, "Notification", {
    configurable: true,
    writable: true,
    value: notification,
  });
  Object.defineProperty(window, "PushManager", {
    configurable: true,
    writable: true,
    value: class PushManager {},
  });
  Object.defineProperty(window, "isSecureContext", {
    configurable: true,
    writable: true,
    value: true,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: () => true,
    }),
  });
  Object.defineProperty(window.navigator, "serviceWorker", {
    configurable: true,
    writable: true,
    value: serviceWorker,
  });
  Object.defineProperty(window.navigator, "userAgent", {
    configurable: true,
    writable: true,
    value:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
  });
  return { subscription, registration, serviceWorker };
}

/** Render the hook, flush the mount refresh, then clear counters so the
 *  explicit refresh() under test is counted in isolation. */
async function renderPushStatus(env: Parameters<typeof installPushEnv>[0]) {
  const installed = installPushEnv(env);
  const { result, unmount } = renderHook(() => usePushStatus());
  await act(async () => {});
  for (const fn of [
    mocks.vapidPublicKey,
    mocks.getSubscription,
    mocks.subscribe,
    mocks.test,
  ]) {
    fn.mockClear();
  }
  return { result, unmount, ...installed };
}

describe("push server-config probe", () => {
  it("recognises only the typed 503 push_not_configured signal", () => {
    expect(isPushNotConfiguredError(notConfiguredError("x"))).toBe(true);
    expect(
      isPushNotConfiguredError(
        new ApiError(503, { code: "service_unavailable" }, "fallback"),
      ),
    ).toBe(false);
    expect(
      isPushNotConfiguredError(
        new ApiError(500, { code: "push_not_configured" }, "fallback"),
      ),
    ).toBe(false);
    expect(isPushNotConfiguredError(new Error("boom"))).toBe(false);
    expect(isPushNotConfiguredError(null)).toBe(false);
  });

  it("maps vapid outcomes to true / false / null (unknown)", async () => {
    mocks.vapidPublicKey.mockResolvedValueOnce({ publicKey: "BKey" });
    await expect(checkPushServerConfig()).resolves.toBe(true);

    mocks.vapidPublicKey.mockRejectedValueOnce(notConfiguredError());
    await expect(checkPushServerConfig()).resolves.toBe(false);

    mocks.vapidPublicKey.mockRejectedValueOnce(
      new ApiError(500, { code: "service_unavailable" }, "fallback"),
    );
    await expect(checkPushServerConfig()).resolves.toBe(null);

    mocks.vapidPublicKey.mockRejectedValueOnce(new TypeError("offline"));
    await expect(checkPushServerConfig()).resolves.toBe(null);
  });
});

describe("usePushStatus.refresh server awareness", () => {
  beforeEach(() => {
    // The launch-resync timer (1.5s) must never fire inside these tests.
    vi.useFakeTimers();
    mocks.subscribe.mockResolvedValue(undefined);
    mocks.unsubscribe.mockResolvedValue(undefined);
    mocks.test.mockResolvedValue({ ok: true, sent: 1 });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("unconfigured + local sub: reports unconfigured, not subscribed, test ping disabled", async () => {
    const { result, unmount } = await renderPushStatus({
      permission: "granted",
      local: true,
    });
    mocks.vapidPublicKey.mockRejectedValue(
      notConfiguredError("Web Push is not configured on this server."),
    );

    let refreshed: boolean | undefined;
    await act(async () => {
      refreshed = await result.current.refresh();
    });

    // The local subscription really existed — the server signal overrode it.
    expect(mocks.getSubscription).toHaveBeenCalledTimes(1);
    expect(mocks.vapidPublicKey).toHaveBeenCalledTimes(1);
    expect(refreshed).toBe(false);
    expect(result.current).toMatchObject({
      supported: true,
      permission: "granted",
      subscribed: false,
      configured: false,
      unconfigured: true,
    });
    // Settings' test-ping enablement, verbatim inputs:
    const testPingDisabled =
      !result.current.subscribed ||
      result.current.busy ||
      result.current.unconfigured;
    expect(testPingDisabled).toBe(true);
    unmount();
  });

  it("configured + local sub: subscribed as before", async () => {
    const { result, unmount } = await renderPushStatus({
      permission: "granted",
      local: true,
    });
    mocks.vapidPublicKey.mockResolvedValue({ publicKey: "BKey" });

    let refreshed: boolean | undefined;
    await act(async () => {
      refreshed = await result.current.refresh();
    });

    expect(refreshed).toBe(true);
    expect(result.current).toMatchObject({
      permission: "granted",
      subscribed: true,
      configured: true,
      unconfigured: false,
    });
    unmount();
  });

  it("configured + no local sub: not registered, still configured", async () => {
    const { result, unmount } = await renderPushStatus({
      permission: "granted",
      local: false,
    });
    mocks.vapidPublicKey.mockResolvedValue({ publicKey: "BKey" });

    let refreshed: boolean | undefined;
    await act(async () => {
      refreshed = await result.current.refresh();
    });

    expect(refreshed).toBe(false);
    expect(result.current).toMatchObject({
      subscribed: false,
      configured: true,
      unconfigured: false,
    });
    unmount();
  });

  it("unconfigured takes precedence over a denied permission in subscribed state", async () => {
    const { result, unmount } = await renderPushStatus({
      permission: "denied",
      local: true,
    });
    mocks.vapidPublicKey.mockRejectedValue(notConfiguredError());

    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current).toMatchObject({
      permission: "denied",
      subscribed: false,
      configured: false,
      unconfigured: true,
    });
    unmount();
  });

  it("unknown config (non-503 failure) keeps the local fallback and never claims unconfigured", async () => {
    const { result, unmount } = await renderPushStatus({
      permission: "granted",
      local: true,
    });
    mocks.vapidPublicKey.mockRejectedValue(
      new ApiError(500, { code: "service_unavailable" }, "fallback"),
    );

    let refreshed: boolean | undefined;
    await act(async () => {
      refreshed = await result.current.refresh();
    });

    expect(refreshed).toBe(true);
    expect(result.current).toMatchObject({
      subscribed: true,
      configured: null,
      unconfigured: false,
    });
    unmount();
  });

  it("subscribe() surfaces the readable not-configured copy on the vapid-first 503", async () => {
    const { result, unmount } = await renderPushStatus({
      permission: "granted",
      local: false,
    });
    // No detail on the wire: mapping must still produce readable copy.
    mocks.vapidPublicKey.mockRejectedValue(notConfiguredError());

    let subscription: unknown;
    await act(async () => {
      subscription = await result.current.subscribe();
    });

    expect(subscription).toBeNull();
    expect(result.current.error).toBe(PUSH_NOT_CONFIGURED_MESSAGE);
    expect(mocks.subscribe).not.toHaveBeenCalled();
    unmount();
  });

  it("subscribe() POST 503 with a held local sub: honest error + flips to unconfigured, not subscribed", async () => {
    const { result, unmount } = await renderPushStatus({
      permission: "granted",
      local: true,
    });
    // Server was configured at refresh time: locally subscribed.
    mocks.vapidPublicKey.mockResolvedValue({ publicKey: "BKey" });
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.subscribed).toBe(true);

    // The server-side config flips (VAPID removed): the upsert POST 503s.
    mocks.subscribe.mockRejectedValueOnce(notConfiguredError());
    let subscription: unknown;
    await act(async () => {
      subscription = await result.current.subscribe();
    });

    // The held local subscription really was POSTed this time.
    expect(mocks.subscribe).toHaveBeenCalledTimes(1);
    expect(subscription).toBeNull();
    expect(result.current.error).toBe(PUSH_NOT_CONFIGURED_MESSAGE);
    // Status must flip immediately, not stay "Registered" until a refresh.
    expect(result.current).toMatchObject({
      subscribed: false,
      configured: false,
      unconfigured: true,
    });
    unmount();
  });

  it("launch/SW resync does not POST a held subscription when positively unconfigured", async () => {
    installPushEnv({ permission: "granted", local: true });
    mocks.vapidPublicKey.mockRejectedValue(notConfiguredError());
    mocks.subscribe.mockClear();

    await expect(resyncPushSubscription()).resolves.toBe(false);
    expect(mocks.subscribe).not.toHaveBeenCalled();
  });
});
