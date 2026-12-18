// @vitest-environment jsdom
/**
 * Push unsubscribe/endpoint client contract:
 * - the login page can read the held endpoint before the cookie rotates;
 * - a 404 DELETE is idempotent (row already gone/disabled by login) and still
 *   drops the local subscription;
 * - any other DELETE failure is surfaced instead of silently leaving the
 *   server binding active, while local cleanup is still attempted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  unsubscribe: vi.fn(),
}));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    pushApi: {
      vapidPublicKey: vi.fn(),
      subscribe: vi.fn(),
      unsubscribe: mocks.unsubscribe,
      test: vi.fn(),
    },
  };
});

import { ApiError } from "@/api";
import {
  currentPushSubscriptionEndpoint,
  unsubscribeFromPush,
} from "@/lib/push";

function installPushEnv(subscription: {
  endpoint: string;
  unsubscribe: ReturnType<typeof vi.fn>;
} | null) {
  const registration = {
    active: {},
    pushManager: {
      getSubscription: vi.fn(async () => subscription),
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
}

function makeSubscription() {
  return {
    endpoint: "https://fcm.googleapis.com/fcm/send/e1",
    unsubscribe: vi.fn(async () => true),
  };
}

beforeEach(() => {
  mocks.unsubscribe.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("currentPushSubscriptionEndpoint", () => {
  it("returns the held endpoint without unsubscribing locally or server-side", async () => {
    const subscription = makeSubscription();
    installPushEnv(subscription);

    await expect(currentPushSubscriptionEndpoint()).resolves.toBe(
      subscription.endpoint,
    );
    expect(mocks.unsubscribe).not.toHaveBeenCalled();
    expect(subscription.unsubscribe).not.toHaveBeenCalled();
  });

  it("returns null when no local subscription exists", async () => {
    installPushEnv(null);
    await expect(currentPushSubscriptionEndpoint()).resolves.toBeNull();
  });
});

describe("unsubscribeFromPush", () => {
  it("deletes the server binding and drops the local subscription", async () => {
    const subscription = makeSubscription();
    installPushEnv(subscription);

    await expect(unsubscribeFromPush()).resolves.toBe(true);
    expect(mocks.unsubscribe).toHaveBeenCalledWith(subscription.endpoint);
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("treats a 404 DELETE as idempotent and still drops the local subscription", async () => {
    const subscription = makeSubscription();
    installPushEnv(subscription);
    mocks.unsubscribe.mockRejectedValueOnce(
      new ApiError(
        404,
        { code: "subscription_not_found", detail: "Subscription not found." },
        "Subscription not found.",
      ),
    );

    await expect(unsubscribeFromPush()).resolves.toBe(true);
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("surfaces a non-404 DELETE failure after attempting local cleanup", async () => {
    const subscription = makeSubscription();
    installPushEnv(subscription);
    const failure = new ApiError(
      500,
      { code: "service_unavailable", detail: "Server failed." },
      "Server failed.",
    );
    mocks.unsubscribe.mockRejectedValueOnce(failure);

    await expect(unsubscribeFromPush()).rejects.toBe(failure);
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
