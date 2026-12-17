import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IDB_PURGE_TIMEOUT_MS,
  IdbTimeoutError,
  OUTBOX_DB_VERSION,
  closeDb,
  getDb,
  withIdbTimeout,
} from "@/lib/idb";
import {
  clearLocalTaskState,
  consumeClearLocalTaskStateFailure,
  purgeLocalData,
} from "@/lib/storage";

/**
 * Blocked-open behavior (C1/C2): a held older connection must not pend a
 * newer tab's upgrade forever — the holder's `blocking` handler closes its
 * own connection, the opener's `blocked` handler surfaces the wait, and a
 * rejected open must never be cached (the next call retries fresh).
 */

function openRawDatabase(version: number, withSchema = false): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("morrow", version);
    request.onupgradeneeded = () => {
      if (!withSchema) return;
      const db = request.result;
      const outbox = db.createObjectStore("outbox", { keyPath: "opId" });
      outbox.createIndex("by-created", "createdAt");
      db.createObjectStore("query");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function deleteMorrowDatabase(): Promise<void> {
  await closeDb().catch(() => undefined);
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase("morrow");
    request.onsuccess = () => resolve();
    request.onerror = () =>
      reject(request.error ?? new Error("deleteDatabase failed"));
    request.onblocked = () =>
      reject(new Error("deleteDatabase blocked: a connection is still open"));
  });
}

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await deleteMorrowDatabase();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await deleteMorrowDatabase();
});

describe("IndexedDB blocked-open handling", () => {
  it("fires morrow:idb-blocked for a blocked opener, then resolves once the holder closes", async () => {
    const holder = await openRawDatabase(1, true);
    const win = new EventTarget() as EventTarget & Record<string, unknown>;
    vi.stubGlobal("window", win);

    const blocked = new Promise<CustomEvent>( (resolve) => {
      win.addEventListener("morrow:idb-blocked", (event) => {
        resolve(event as CustomEvent);
      });
    });

    const opening = getDb();
    const event = await blocked;
    expect(event.detail).toMatchObject({ currentVersion: 1, blockedVersion: OUTBOX_DB_VERSION });

    holder.close();
    const db = await opening;
    expect(db.version).toBe(OUTBOX_DB_VERSION);
  });

  it("closes its own connection via blocking so a newer-version opener proceeds", async () => {
    const db = await getDb();
    expect(db.version).toBe(OUTBOX_DB_VERSION);

    // A raw v4 opener is the "newer tab": it can only succeed if getDb()'s
    // blocking handler closed the held v3 connection.
    const upgraded = await openRawDatabase(OUTBOX_DB_VERSION + 1);
    expect(upgraded.version).toBe(OUTBOX_DB_VERSION + 1);
    upgraded.close();
  });

  it("does not cache a rejected open: the next getDb() retries and succeeds", async () => {
    // Park the database at a higher version so the v3 open rejects.
    const future = await openRawDatabase(99);
    future.close();

    await expect(getDb()).rejects.toBeTruthy();

    // Clear the poisoned version, then the retry must open fresh rather
    // than replaying the cached rejection.
    await deleteMorrowDatabase();
    const db = await getDb();
    expect(db.version).toBe(OUTBOX_DB_VERSION);
  });

  it("clearLocalTaskState records a failed purge when getDb rejects, and clears the flag on success", async () => {
    const future = await openRawDatabase(99);
    future.close();

    // getDb() is inside the try, so the failure is recorded (for the launch
    // abort in outbox.ts) rather than escaping past the finally/closeDb.
    await expect(clearLocalTaskState()).rejects.toBeTruthy();
    expect(consumeClearLocalTaskStateFailure()).toBe(true);

    await deleteMorrowDatabase();
    await expect(clearLocalTaskState()).resolves.toBeUndefined();
    expect(consumeClearLocalTaskStateFailure()).toBe(false);
  });

  it("withIdbTimeout passes through fast settlements and rejects slow ones by label", async () => {
    expect(IDB_PURGE_TIMEOUT_MS).toBe(2_000);
    await expect(
      withIdbTimeout(Promise.resolve(42), 1_000, "test:resolve"),
    ).resolves.toBe(42);
    await expect(
      withIdbTimeout(Promise.reject(new Error("boom")), 1_000, "test:reject"),
    ).rejects.toThrow("boom");
    await expect(
      withIdbTimeout(new Promise(() => undefined), 100, "test:slow"),
    ).rejects.toBeInstanceOf(IdbTimeoutError);
  });

  it("closeDb times out on a pending blocked open, nulls the cache, and the next getDb reopens", async () => {
    const holder = await openRawDatabase(1, true);
    const win = new EventTarget() as EventTarget & Record<string, unknown>;
    vi.stubGlobal("window", win);
    const blocked = new Promise<CustomEvent>((resolve) => {
      win.addEventListener("morrow:idb-blocked", (event) => {
        resolve(event as CustomEvent);
      });
    });

    const opening = getDb();
    await blocked;

    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    try {
      let closed = false;
      const closing = closeDb(150).then(() => {
        closed = true;
      });
      expect(closed).toBe(false);
      await vi.advanceTimersByTimeAsync(149);
      expect(closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await closing;
      expect(closed).toBe(true);

      // The cache was nulled despite the pending open: the next getDb starts
      // a fresh open instead of replaying the still-blocked promise.
      const reopened = getDb();
      expect(reopened).not.toBe(opening);

      holder.close();
      const db = await reopened;
      expect(db.version).toBe(OUTBOX_DB_VERSION);
      // The abandoned open completes too; closeDb's fire-and-forget handler
      // closes its late handle (no hang, no unhandled rejection).
      await opening;
    } finally {
      holder.close();
      vi.useRealTimers();
    }
  });

  it("clearLocalTaskState settles by timeout while a v1 connection blocks the open", async () => {
    const holder = await openRawDatabase(1, true);
    let outcome: unknown;
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    try {
      const purge = clearLocalTaskState(200);
      const settled = purge.then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(200);
      await vi.advanceTimersByTimeAsync(1);
      outcome = await settled;
    } finally {
      vi.useRealTimers();
      holder.close();
    }
    expect(outcome).toBeInstanceOf(IdbTimeoutError);
    // A timed-out purge is a failed purge, exactly like a rejected open.
    expect(consumeClearLocalTaskStateFailure()).toBe(true);

    const db = await getDb();
    expect(db.version).toBe(OUTBOX_DB_VERSION);
  });

  it("purgeLocalData settles within budget while a v1 connection blocks the open (session-expiry path)", async () => {
    const holder = await openRawDatabase(1, true);
    const win = new EventTarget() as EventTarget & Record<string, unknown>;
    vi.stubGlobal("window", win);
    const blocked = new Promise<CustomEvent>((resolve) => {
      win.addEventListener("morrow:idb-blocked", (event) => {
        resolve(event as CustomEvent);
      });
    });

    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    try {
      // Resolves (the IDB failure is swallowed inside purgeLocalData) — this
      // is the await the login redirect waits on in endSession.
      const purge = purgeLocalData(200);
      await vi.advanceTimersByTimeAsync(200);
      await vi.advanceTimersByTimeAsync(1);
      await purge;
    } finally {
      vi.useRealTimers();
    }
    expect((await blocked).detail).toMatchObject({
      currentVersion: 1,
      blockedVersion: OUTBOX_DB_VERSION,
    });
    expect(consumeClearLocalTaskStateFailure()).toBe(true);

    holder.close();
    const db = await getDb();
    expect(db.version).toBe(OUTBOX_DB_VERSION);
  });

  it("endSession (expired) settles within the default purge budget while a v1 connection blocks the open", async () => {
    const holder = await openRawDatabase(1, true);
    vi.stubGlobal(
      "window",
      new EventTarget() as EventTarget & Record<string, unknown>,
    );
    const { endSession } = await import("@/lib/session");

    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    try {
      // Default purge budget is 2s; push/badge steps are fast in this env.
      const session = endSession({ expired: true });
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(1);
      await session;
    } finally {
      vi.useRealTimers();
      holder.close();
    }
    expect(consumeClearLocalTaskStateFailure()).toBe(true);

    const db = await getDb();
    expect(db.version).toBe(OUTBOX_DB_VERSION);
  }, 15_000);

  it("clearLocalTaskState still clears outbox + query stores when unblocked", async () => {
    const db = await getDb();
    await db.put("outbox", {
      opId: "op-1",
      kind: "create",
      entityId: "task-1",
      payload: {},
      createdAt: "2026-01-01T00:00:00.000Z",
      attempts: 0,
      ord: 1,
    });
    await db.put("query", { marker: 1 }, "k");

    await clearLocalTaskState();

    // clearLocalTaskState closes the db; reopen to inspect the stores.
    const reopened = await getDb();
    await expect(reopened.getAll("outbox")).resolves.toEqual([]);
    await expect(reopened.get("query", "k")).resolves.toBeUndefined();
    expect(consumeClearLocalTaskStateFailure()).toBe(false);
  });
});
