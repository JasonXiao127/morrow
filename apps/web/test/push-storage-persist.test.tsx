// @vitest-environment jsdom
/**
 * Push subscribe success retries storage persistence (silent) so the
 * IndexedDB outbox/bootstrap gain eviction protection at a moment of
 * proven engagement. Failure of the retry must not fail subscribe.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  subscribe: vi.fn(),
  vapidPublicKey: vi.fn(),
  requestPersistentStorage: vi.fn(),
}));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    pushApi: {
      vapidPublicKey: mocks.vapidPublicKey,
      subscribe: mocks.subscribe,
      unsubscribe: vi.fn(async () => undefined),
      test: vi.fn(async () => ({ ok: true })),
    },
  };
});

vi.mock("@/lib/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage")>();
  return {
    ...actual,
    requestPersistentStorage: mocks.requestPersistentStorage,
  };
});

import { ApiError } from "@/api";
import { resyncPushSubscription, subscribeToPush } from "@/lib/push";

function makeSubscription() {
  return {
    endpoint: "https://push.example/sub-1",
    toJSON: () => ({
      endpoint: "https://push.example/sub-1",
      keys: { p256dh: "p256dh-key", auth: "auth-key" },
    }),
    unsubscribe: vi.fn(async () => true),
  };
}

beforeEach(() => {
  const subscription = makeSubscription();
  const registration = {
    active: {},
    pushManager: {
      getSubscription: vi.fn(async () => subscription),
      subscribe: vi.fn(async () => subscription),
    },
  };
  const notification = Object.assign(vi.fn(), {
    permission: "granted",
    requestPermission: vi.fn(async () => "granted"),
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
  Object.defineProperty(window.navigator, "serviceWorker", {
    configurable: true,
    writable: true,
    value: {
      getRegistration: vi.fn(async () => registration),
      ready: Promise.resolve(registration),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  mocks.subscribe.mockResolvedValue(undefined);
  mocks.requestPersistentStorage.mockResolvedValue(true);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("subscribeToPush storage persistence retry", () => {
  it("retries persistence after a successful server subscribe", async () => {
    const subscription = await subscribeToPush();
    expect(subscription).not.toBeNull();
    expect(mocks.subscribe).toHaveBeenCalledTimes(1);
    expect(mocks.requestPersistentStorage).toHaveBeenCalledTimes(1);
  });

  it("reports false from resync when no service worker is registered", async () => {
    mocks.vapidPublicKey.mockResolvedValue({ publicKey: "BAd-key" });
    Object.defineProperty(window.navigator, "serviceWorker", {
      configurable: true,
      writable: true,
      value: {
        getRegistration: vi.fn(async () => undefined),
        ready: new Promise(() => {}),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    await expect(resyncPushSubscription()).resolves.toBe(false);
    expect(mocks.subscribe).not.toHaveBeenCalled();
  });

  it("does not retry persistence when the server subscribe fails", async () => {
    mocks.subscribe.mockRejectedValueOnce(new Error("503"));
    await expect(subscribeToPush()).rejects.toThrow("503");
    expect(mocks.requestPersistentStorage).not.toHaveBeenCalled();
  });

  it("replaces a stale local subscription owned by another account (409 subscription_owned)", async () => {
    const stale = makeSubscription();
    const fresh = {
      ...makeSubscription(),
      endpoint: "https://push.example/sub-fresh",
      toJSON: () => ({
        endpoint: "https://push.example/sub-fresh",
        keys: { p256dh: "fresh-p256dh", auth: "fresh-auth" },
      }),
    };
    const pushManager = {
      getSubscription: vi.fn(async () => stale),
      subscribe: vi.fn(async () => fresh),
    };
    Object.defineProperty(window.navigator, "serviceWorker", {
      configurable: true,
      writable: true,
      value: {
        getRegistration: vi.fn(async () => ({ active: {}, pushManager })),
        ready: Promise.resolve({ active: {}, pushManager }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    mocks.vapidPublicKey.mockResolvedValue({ publicKey: "BKey" });
    mocks.subscribe.mockRejectedValueOnce(
      new ApiError(
        409,
        { code: "subscription_owned", detail: "Owned by another account." },
        "Conflict",
      ),
    );

    const result = await subscribeToPush();

    expect(stale.unsubscribe).toHaveBeenCalledTimes(1);
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
    expect(mocks.subscribe).toHaveBeenCalledTimes(2);
    expect(mocks.subscribe.mock.calls[1]?.[0]).toMatchObject({
      endpoint: "https://push.example/sub-fresh",
    });
    expect(result).toBe(fresh);
    expect(mocks.requestPersistentStorage).toHaveBeenCalledTimes(1);
  });
});
