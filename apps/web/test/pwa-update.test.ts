import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeWindow } from "./helpers.js";

/**
 * SW update activation (lib/pwa.ts): accepting an update must drain the
 * page's long-lived EventSources (SSE through the incumbent worker) or
 * Chromium defers activation of the waiting worker indefinitely.
 */

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  readyState = 1;
  closeCalls = 0;

  constructor(url: string | URL) {
    this.url = String(url);
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.closeCalls++;
    this.readyState = 2;
  }
}

interface FakeWaiting {
  state: string;
  scriptURL?: string;
  postMessage: ReturnType<typeof vi.fn>;
}

function setupGlobals(opts: { waiting: FakeWaiting | null }) {
  FakeEventSource.instances = [];
  const reload = vi.fn();
  const win = Object.assign(fakeWindow(), {
    EventSource: FakeEventSource,
    location: { origin: "http://localhost:3000", reload },
  });
  vi.stubGlobal("window", win);
  vi.stubGlobal("EventSource", FakeEventSource);

  const registration = {
    waiting: opts.waiting,
    active: { state: "activated", scriptURL: "http://localhost:3000/sw.js?active=1" },
    installing: null,
    addEventListener: vi.fn(),
    update: vi.fn(async () => undefined),
  };
  const swListeners = new Map<string, ((event: unknown) => void)[]>();
  const serviceWorker = {
    controller: { state: "activated" },
    getRegistration: vi.fn(async () => registration),
    register: vi.fn(async () => registration),
    addEventListener: vi.fn((type: string, fn: (event: unknown) => void) => {
      swListeners.set(type, [...(swListeners.get(type) ?? []), fn]);
    }),
  };
  vi.stubGlobal("navigator", { serviceWorker });
  vi.stubGlobal("document", {
    readyState: "complete",
    visibilityState: "visible",
    addEventListener: vi.fn(),
  });
  return { win, reload, registration, serviceWorker, swListeners };
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function loadPwa() {
  return import("../src/lib/pwa.js");
}

describe("applyServiceWorkerUpdate activation drain", () => {
  it("posts SKIP_WAITING and closes tracked EventSources", async () => {
    const waiting: FakeWaiting = { state: "installed", postMessage: vi.fn() };
    const { win } = setupGlobals({ waiting });
    const pwa = await loadPwa();
    pwa.trackEventSources();

    // Construct via window.EventSource (patched subclass), as the app does.
    const stream = new (win as unknown as { EventSource: typeof EventSource }).EventSource(
      "/api/events",
    );
    expect(stream.readyState).toBe(1);

    await expect(pwa.applyServiceWorkerUpdate()).resolves.toBe(true);
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    expect(stream.readyState).toBe(2);
  });

  it("returns false and leaves streams open when no worker is waiting", async () => {
    const { win } = setupGlobals({ waiting: null });
    const pwa = await loadPwa();
    pwa.trackEventSources();
    const stream = new (win as unknown as { EventSource: typeof EventSource }).EventSource(
      "/api/events",
    );

    await expect(pwa.applyServiceWorkerUpdate()).resolves.toBe(false);
    expect(stream.readyState).toBe(1);
  });

  it("returns false when service workers are unavailable", async () => {
    setupGlobals({ waiting: null });
    vi.stubGlobal("navigator", {});
    const pwa = await loadPwa();
    await expect(pwa.applyServiceWorkerUpdate()).resolves.toBe(false);
  });

  it("keeps closing reconnected streams until activation starts", async () => {
    vi.useFakeTimers();
    const waiting: FakeWaiting = { state: "installed", postMessage: vi.fn() };
    const { win, registration } = setupGlobals({ waiting });
    const pwa = await loadPwa();
    pwa.trackEventSources();
    const WindowEventSource = (win as unknown as { EventSource: typeof EventSource }).EventSource;

    await pwa.applyServiceWorkerUpdate();
    // Simulate the stream module's auto-reconnect after our close.
    const reconnected = new WindowEventSource("/api/events");
    await vi.advanceTimersByTimeAsync(400);
    expect(reconnected.readyState).toBe(2);

    // Activation lands: waiting clears and the watch stands down.
    registration.waiting = null;
    await vi.advanceTimersByTimeAsync(400);
    const late = new WindowEventSource("/api/events");
    await vi.advanceTimersByTimeAsync(800);
    expect(late.readyState).toBe(1);
  });

  it("re-posts SKIP_WAITING and reloads if activation never starts", async () => {
    vi.useFakeTimers();
    const waiting: FakeWaiting = {
      state: "installed",
      scriptURL: "http://localhost:3000/sw.js?waiting=1",
      postMessage: vi.fn(),
    };
    const { reload } = setupGlobals({ waiting });
    const pwa = await loadPwa();
    pwa.trackEventSources();

    await pwa.applyServiceWorkerUpdate();
    expect(waiting.postMessage).toHaveBeenCalledTimes(1);

    // Grace is 6s: nothing at the old 4s mark, forced reload at 6s.
    await vi.advanceTimersByTimeAsync(4000);
    expect(waiting.postMessage).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2000);
    expect(waiting.postMessage).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("keys the attempted-reload flag by the waiting+active pair", async () => {
    const pwa = await loadPwa();
    const { win } = setupGlobals({ waiting: null });
    const storage = (win as unknown as { sessionStorage: Storage }).sessionStorage;
    const pairA = { waitingUrl: "sw-wait-a", activeUrl: "sw-active" };
    const pairB = { waitingUrl: "sw-wait-b", activeUrl: "sw-active" };

    expect(pwa.hasAttemptedSwReload(pairA, storage)).toBe(false);
    pwa.markSwReloadAttempted(pairA, storage);
    expect(pwa.hasAttemptedSwReload(pairA, storage)).toBe(true);
    expect(pwa.hasAttemptedSwReload(pairB, storage)).toBe(false);
    expect(pwa.swWorkerPairKey(pairA)).toContain("sw-wait-a");
    expect(pwa.swWorkerPairKey(pairA)).not.toBe(pwa.swWorkerPairKey(pairB));
  });

  it("does not force-reload a second time for the same worker pair after a reload", async () => {
    vi.useFakeTimers();
    const waiting: FakeWaiting = {
      state: "installed",
      scriptURL: "http://localhost:3000/sw.js?waiting=loop",
      postMessage: vi.fn(),
    };
    const { reload } = setupGlobals({ waiting });
    const pwa = await loadPwa();
    pwa.trackEventSources();

    await pwa.applyServiceWorkerUpdate();
    await vi.advanceTimersByTimeAsync(6000);
    expect(reload).toHaveBeenCalledTimes(1);

    // Simulate the forced reload landing on the same waiting+active pair:
    // a fresh module instance (new page) sharing the same sessionStorage.
    vi.resetModules();
    const pwa2 = await loadPwa();
    pwa2.trackEventSources();
    await pwa2.applyServiceWorkerUpdate();
    await vi.advanceTimersByTimeAsync(6000);

    // Fallback re-posts SKIP_WAITING but must not reload again (loop guard).
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("service worker re-registration", () => {
  it("registers again after a prior unregister without stacking listeners", async () => {
    vi.stubEnv("PROD", true);
    const { serviceWorker, swListeners } = setupGlobals({ waiting: null });
    const pwa = await loadPwa();

    pwa.registerServiceWorker();
    await vi.waitFor(() =>
      expect(serviceWorker.register).toHaveBeenCalledTimes(1),
    );
    serviceWorker.register.mockClear();

    pwa.registerServiceWorker();
    await vi.waitFor(() =>
      expect(serviceWorker.register).toHaveBeenCalledTimes(1),
    );
    expect(swListeners.get("controllerchange")).toHaveLength(1);
  });
});

describe("controllerchange reload after apply", () => {
  it("reloads the page when the controller changes post-apply", async () => {
    vi.stubEnv("PROD", true);
    const waiting: FakeWaiting = { state: "installed", postMessage: vi.fn() };
    const { reload, swListeners } = setupGlobals({ waiting });
    const pwa = await loadPwa();

    pwa.registerServiceWorker();
    // Let the async register() path attach listeners.
    await vi.waitFor(() => {
      expect(swListeners.has("controllerchange")).toBe(true);
    });

    await pwa.applyServiceWorkerUpdate();
    expect(reload).not.toHaveBeenCalled();

    for (const fn of swListeners.get("controllerchange") ?? []) fn({});
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
