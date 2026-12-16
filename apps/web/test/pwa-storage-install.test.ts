// @vitest-environment jsdom
/**
 * PWA quick wins: storage persistence state/formatting and the
 * CriOS/FxiOS (Chrome/Firefox on iOS) detection that routes install
 * help to Safari. persist() itself is silent — these tests only check
 * the retry/state helpers, never a user prompt.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isIosThirdPartyBrowser } from "@/lib/install";
import {
  formatStorageBytes,
  getStoragePersistenceState,
  requestPersistentStorage,
} from "@/lib/storage";

const SAFARI_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const CRIOS_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.6099.119 Mobile/15E148 Safari/604.1";
const FXIOS_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/121.0 Mobile/15E148 Safari/605.1.15";
const DESKTOP_CHROME =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

function setUserAgent(ua: string): void {
  Object.defineProperty(window.navigator, "userAgent", {
    configurable: true,
    writable: true,
    value: ua,
  });
}

function setStorageApi(value: unknown): void {
  Object.defineProperty(window.navigator, "storage", {
    configurable: true,
    writable: true,
    value,
  });
}

beforeEach(() => {
  setUserAgent(SAFARI_IPHONE);
});

afterEach(() => {
  vi.restoreAllMocks();
  setStorageApi(undefined);
});

describe("iOS third-party browser detection", () => {
  it("flags Chrome on iOS (CriOS)", () => {
    setUserAgent(CRIOS_IPHONE);
    expect(isIosThirdPartyBrowser()).toBe(true);
  });

  it("flags Firefox on iOS (FxiOS)", () => {
    setUserAgent(FXIOS_IPHONE);
    expect(isIosThirdPartyBrowser()).toBe(true);
  });

  it("does not flag Safari on iPhone", () => {
    setUserAgent(SAFARI_IPHONE);
    expect(isIosThirdPartyBrowser()).toBe(false);
  });

  it("does not flag desktop Chrome", () => {
    setUserAgent(DESKTOP_CHROME);
    expect(isIosThirdPartyBrowser()).toBe(false);
  });
});

describe("storage persistence state", () => {
  it("reads persisted + estimate", async () => {
    setStorageApi({
      persist: vi.fn(async () => true),
      persisted: vi.fn(async () => true),
      estimate: vi.fn(async () => ({ usage: 1536, quota: 1_048_576 })),
    });
    await expect(getStoragePersistenceState()).resolves.toEqual({
      persisted: true,
      usage: 1536,
      quota: 1_048_576,
    });
  });

  it("reports nulls when the Storage API is unavailable", async () => {
    setStorageApi(undefined);
    await expect(getStoragePersistenceState()).resolves.toEqual({
      persisted: null,
      usage: null,
      quota: null,
    });
    await expect(requestPersistentStorage()).resolves.toBe(false);
  });

  it("requestPersistentStorage short-circuits when already persisted", async () => {
    const persist = vi.fn(async () => true);
    setStorageApi({
      persist,
      persisted: vi.fn(async () => true),
      estimate: vi.fn(async () => ({ usage: 0, quota: 0 })),
    });
    await expect(requestPersistentStorage()).resolves.toBe(true);
    expect(persist).not.toHaveBeenCalled();
  });

  it("requestPersistentStorage retries persist() when not persisted", async () => {
    const persist = vi.fn(async () => true);
    setStorageApi({
      persist,
      persisted: vi.fn(async () => false),
      estimate: vi.fn(async () => ({ usage: 0, quota: 0 })),
    });
    await expect(requestPersistentStorage()).resolves.toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it("swallows persist() failures", async () => {
    setStorageApi({
      persist: vi.fn(async () => {
        throw new Error("denied");
      }),
      persisted: vi.fn(async () => false),
      estimate: vi.fn(async () => ({ usage: 0, quota: 0 })),
    });
    await expect(requestPersistentStorage()).resolves.toBe(false);
  });
});

describe("formatStorageBytes", () => {
  it("formats binary units", () => {
    expect(formatStorageBytes(0)).toBe("0 B");
    expect(formatStorageBytes(512)).toBe("512 B");
    expect(formatStorageBytes(1536)).toBe("1.5 KiB");
    expect(formatStorageBytes(1_048_576)).toBe("1.0 MiB");
    expect(formatStorageBytes(2 * 1024 * 1024 * 1024)).toBe("2.0 GiB");
  });

  it("formats missing values as Unavailable", () => {
    expect(formatStorageBytes(null)).toBe("Unavailable");
    expect(formatStorageBytes(undefined)).toBe("Unavailable");
    expect(formatStorageBytes(Number.NaN)).toBe("Unavailable");
  });
});
