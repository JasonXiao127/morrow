// @vitest-environment jsdom
/**
 * Explicit sign-out must stay signed out on this browser even when the
 * logout POST could not reach the server (offline): a still-valid HttpOnly
 * cookie must not silently sign the user back in on reconnect until a fresh
 * successful login clears the local marker. Also verifies prepareFreshSession
 * does not unsubscribe an existing push binding under the new session cookie.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  logout: vi.fn(),
  resetLaunchOutboxState: vi.fn(),
  resetPushLaunchState: vi.fn(),
  resyncPushSubscription: vi.fn(async () => false),
  unsubscribeFromPush: vi.fn(async () => false),
  registerServiceWorker: vi.fn(),
  removeClient: vi.fn(async () => undefined),
  setQueryPersistenceEnabled: vi.fn(),
  clearAppBadge: vi.fn(async () => undefined),
  purgeLocalData: vi.fn(async () => undefined),
  clearHermesThread: vi.fn(),
  queryClear: vi.fn(),
  queryGetData: vi.fn(),
}));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    api: { ...actual.api, logout: mocks.logout },
  };
});

vi.mock("@/lib/outbox", () => ({
  resetLaunchOutboxState: mocks.resetLaunchOutboxState,
}));

vi.mock("@/lib/push", () => ({
  resetPushLaunchState: mocks.resetPushLaunchState,
  resyncPushSubscription: mocks.resyncPushSubscription,
  unsubscribeFromPush: mocks.unsubscribeFromPush,
}));

vi.mock("@/lib/pwa", () => ({
  registerServiceWorker: mocks.registerServiceWorker,
}));

vi.mock("@/lib/query-persistence", () => ({
  queryPersister: { removeClient: mocks.removeClient },
  setQueryPersistenceEnabled: mocks.setQueryPersistenceEnabled,
}));

vi.mock("@/lib/query", () => ({
  queryKeys: { bootstrap: ["bootstrap"] },
  queryClient: {
    clear: mocks.queryClear,
    getQueryData: mocks.queryGetData,
  },
}));

vi.mock("@/lib/storage", () => ({
  IDB_PURGE_TIMEOUT_MS: 1_000,
  purgeLocalData: mocks.purgeLocalData,
}));

vi.mock("@/lib/badge", () => ({
  clearAppBadge: mocks.clearAppBadge,
}));

vi.mock("@/lib/idb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/idb")>();
  return {
    ...actual,
    getDb: vi.fn(async () => {
      throw new Error("skip outbox clear");
    }),
  };
});

vi.mock("@/lib/hermes-thread", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/hermes-thread")>();
  return {
    ...actual,
    clearHermesThread: mocks.clearHermesThread,
  };
});

import { HERMES_THREAD_STORAGE_KEY } from "@/lib/hermes-thread";
import {
  EXPLICIT_SIGNOUT_KEY,
  clearExplicitSignOut,
  endSession,
  hasExplicitSignOut,
  markExplicitSignOut,
  prepareFreshSession,
} from "@/lib/session";

beforeEach(() => {
  localStorage.clear();
  window.sessionStorage.clear();
  mocks.logout.mockReset();
  mocks.unsubscribeFromPush.mockReset().mockResolvedValue(false);
  mocks.resyncPushSubscription.mockReset().mockResolvedValue(false);
  mocks.queryGetData.mockReset();
  mocks.purgeLocalData.mockClear();
  mocks.clearHermesThread.mockClear();
  mocks.clearAppBadge.mockClear();
  mocks.queryClear.mockClear();
});

afterEach(() => {
  localStorage.clear();
  window.sessionStorage.clear();
  clearExplicitSignOut();
});

describe("explicit sign-out marker", () => {
  it("stays marked after an offline logout failure (and survives the purge)", async () => {
    mocks.logout.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    // Simulate purgeLocalData clearing app-localStorage values; the marker
    // must be written after the purge so it persists across reloads.
    mocks.purgeLocalData.mockImplementationOnce(async () => {
      for (let index = localStorage.length - 1; index >= 0; index -= 1) {
        const key = localStorage.key(index);
        if (key?.startsWith("morrow.") && key !== "morrow.theme") {
          localStorage.removeItem(key);
        }
      }
    });
    localStorage.setItem("morrow.theme", "dark");
    localStorage.setItem("morrow.old", "value");

    await endSession();

    expect(mocks.logout).toHaveBeenCalledTimes(1);
    expect(mocks.purgeLocalData).toHaveBeenCalledTimes(1);
    expect(hasExplicitSignOut()).toBe(true);
    expect(localStorage.getItem(EXPLICIT_SIGNOUT_KEY)).toBe("1");
    expect(localStorage.getItem("morrow.theme")).toBe("dark");
    expect(localStorage.getItem("morrow.old")).toBeNull();
  });

  it("does not block a later login from being a fresh session", async () => {
    markExplicitSignOut();
    expect(hasExplicitSignOut()).toBe(true);

    await prepareFreshSession();

    expect(hasExplicitSignOut()).toBe(false);
    // A login/setup under a replaced cookie must not unsubscribe the active
    // account's push subscription; explicit sign-out owns that cleanup.
    expect(mocks.unsubscribeFromPush).not.toHaveBeenCalled();
  });

  it("clears the in-app Hermes session thread on sign-out and fresh login", async () => {
    window.sessionStorage.setItem(HERMES_THREAD_STORAGE_KEY, "session-thread");
    await endSession();
    // purgeLocalData is mocked and does not touch sessionStorage here, so
    // this isolates the explicit session-boundary clear.
    expect(mocks.clearHermesThread).toHaveBeenCalledTimes(1);

    mocks.clearHermesThread.mockClear();
    await prepareFreshSession();
    expect(mocks.clearHermesThread).toHaveBeenCalledTimes(1);
  });

  it("does not set the explicit marker for an expired session", async () => {
    markExplicitSignOut();
    clearExplicitSignOut();
    await endSession({ expired: true });
    expect(mocks.logout).not.toHaveBeenCalled();
    expect(hasExplicitSignOut()).toBe(false);
    expect(mocks.clearHermesThread).toHaveBeenCalledTimes(1);
  });

  it("releases the previous account's push binding on an account switch", async () => {
    mocks.queryGetData.mockReturnValue({ user: { id: "user-a" } });

    await prepareFreshSession({ nextUserId: "user-b" });

    expect(mocks.unsubscribeFromPush).toHaveBeenCalledTimes(1);
    expect(mocks.resyncPushSubscription).toHaveBeenCalledTimes(1);
  });

  it("detects an account switch from the persisted workspace stamp", async () => {
    localStorage.setItem("morrow.ownerId", "user-a");
    localStorage.setItem("morrow.workspaceEpoch", "0");

    await prepareFreshSession({ nextUserId: "user-b" });

    expect(mocks.unsubscribeFromPush).toHaveBeenCalledTimes(1);
    expect(mocks.resyncPushSubscription).toHaveBeenCalledTimes(1);
  });

  it("preserves push when the same account signs in again", async () => {
    mocks.queryGetData.mockReturnValue({ user: { id: "user-a" } });

    await prepareFreshSession({ nextUserId: "user-a" });

    expect(mocks.unsubscribeFromPush).not.toHaveBeenCalled();
    expect(mocks.resyncPushSubscription).not.toHaveBeenCalled();
  });
});
