import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  registerServiceWorker: vi.fn(),
  removeClient: vi.fn(async () => undefined),
  setQueryPersistenceEnabled: vi.fn(),
  resetLaunchOutboxState: vi.fn(),
}));

vi.mock("@/lib/pwa", () => ({
  registerServiceWorker: mocks.registerServiceWorker,
}));

vi.mock("@/lib/query-persistence", () => ({
  queryPersister: { removeClient: mocks.removeClient },
  setQueryPersistenceEnabled: mocks.setQueryPersistenceEnabled,
}));

vi.mock("@/lib/outbox", () => ({
  resetLaunchOutboxState: mocks.resetLaunchOutboxState,
}));

vi.mock("@/lib/push", () => ({
  resetPushLaunchState: vi.fn(),
  resyncPushSubscription: vi.fn(async () => false),
  unsubscribeFromPush: vi.fn(async () => false),
}));

vi.mock("@/lib/storage", () => ({
  purgeLocalData: vi.fn(async () => undefined),
}));

vi.mock("@/lib/badge", () => ({
  clearAppBadge: vi.fn(async () => undefined),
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

import { prepareFreshSession } from "@/lib/session";

describe("prepareFreshSession service worker registration", () => {
  beforeEach(() => {
    mocks.registerServiceWorker.mockReset();
  });

  it("re-registers the service worker after a same-tab sign-in", async () => {
    await prepareFreshSession();
    expect(mocks.registerServiceWorker).toHaveBeenCalledTimes(1);
    expect(mocks.setQueryPersistenceEnabled).toHaveBeenLastCalledWith(true);
  });
});
