import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "@/lib/idb";
import {
  enqueueOutbox,
  getOutboxCount,
  listOutbox,
  replayOutbox,
  stopOutboxBackoffRetry,
} from "@/lib/outbox";
import { MemoryStorage } from "./helpers.js";

// Real-IndexedDB counterpart to outbox.test.ts: that suite drives the
// app outbox against an in-memory FakeDb emulation (no fake-indexeddb
// was exercised there). Here the app's own getDb()/enqueue/list/replay
// paths run against a real (fake-indexeddb) IndexedDB, so the v2/v3
// compound `by-created` [createdAt, ord] index ordering and the
// replayOne delete path are proven against actual IDB semantics.
// Only the network layer (@/api) is stubbed, as in outbox.test.ts.

const apiMocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  create: vi.fn(),
  get: vi.fn(),
}));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    apiFetch: apiMocks.apiFetch,
    taskApi: {
      ...actual.taskApi,
      create: apiMocks.create,
      get: apiMocks.get,
    },
  };
});

async function resetRealDb(): Promise<void> {
  await closeDb();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase("morrow");
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}

describe("offline outbox against real IndexedDB", () => {
  beforeEach(async () => {
    await resetRealDb();
    apiMocks.apiFetch.mockReset().mockResolvedValue({});
    apiMocks.create.mockReset();
    apiMocks.get.mockReset();
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("localStorage", new MemoryStorage());
    vi.stubGlobal("window", new EventTarget());
  });

  afterEach(async () => {
    stopOutboxBackoffRetry();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await resetRealDb();
  });

  it("enqueue → listOutbox order → getOutboxCount follow the real compound [createdAt, ord] index", async () => {
    // Freeze the enqueue timestamp so all ops share one createdAt:
    // ordering must come from the transactional `ord` via the real
    // compound index, not from the timestamp or insertion order.
    const isoSpy = vi
      .spyOn(Date.prototype, "toISOString")
      .mockReturnValue("2026-07-15T00:00:00.000Z");
    try {
      await enqueueOutbox({
        kind: "update",
        entityId: "task-a",
        payload: { rev: 1, patch: { title: "A" } },
      });
      await enqueueOutbox({
        kind: "snooze",
        entityId: "task-b",
        payload: { rev: 1, until: "2026-07-15T09:00:00.000Z" },
      });
      await enqueueOutbox({
        kind: "complete",
        entityId: "task-c",
        payload: { rev: 1 },
      });
    } finally {
      isoSpy.mockRestore();
    }

    expect(await getOutboxCount()).toBe(3);

    const listed = await listOutbox();
    expect(listed.map((record) => record.entityId)).toEqual([
      "task-a",
      "task-b",
      "task-c",
    ]);
    expect(listed.map((record) => record.ord)).toEqual([1, 2, 3]);
    expect(new Set(listed.map((record) => record.createdAt))).toEqual(
      new Set(["2026-07-15T00:00:00.000Z"]),
    );

    // The ordering is already present in the raw index read, before
    // listOutbox's JS-side sort: this is the compound-index proof.
    const db = await getDb();
    const raw = await db.getAllFromIndex("outbox", "by-created");
    expect(raw.map((record) => record.entityId)).toEqual([
      "task-a",
      "task-b",
      "task-c",
    ]);
    expect(raw.map((record) => record.ord)).toEqual([1, 2, 3]);
  });

  it("replayOne delete path removes the record from real IndexedDB (no network beyond the stubbed apiFetch)", async () => {
    await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: { rev: 1, occurrenceKey: "2026-07-15" },
    });
    await enqueueOutbox({
      kind: "snooze",
      entityId: "task-2",
      payload: { rev: 2, until: "2026-07-15T09:00:00.000Z" },
    });
    expect(await getOutboxCount()).toBe(2);

    const result = await replayOutbox();

    expect(result).toMatchObject({ replayed: 2, remaining: 0 });
    expect(apiMocks.apiFetch.mock.calls.map((call) => call[0])).toEqual([
      "/tasks/task-1/complete",
      "/tasks/task-2/snooze",
    ]);
    // Both records were deleted from the real store by the replay pass.
    expect(await getOutboxCount()).toBe(0);
    expect(await listOutbox()).toEqual([]);
    const db = await getDb();
    expect(await db.count("outbox")).toBe(0);
  });

  it("10 concurrent enqueues get ord set 1..10 and listOutbox follows ord order", async () => {
    // Freeze createdAt to one millisecond so ordering must come from ord.
    // Kind "update" never coalesces (only daily-note.put does), and each
    // op has a distinct entityId.
    const isoSpy = vi
      .spyOn(Date.prototype, "toISOString")
      .mockReturnValue("2026-07-15T00:00:00.000Z");
    let enqueued: Awaited<ReturnType<typeof enqueueOutbox>>[];
    try {
      enqueued = await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          enqueueOutbox({
            kind: "update",
            entityId: `task-concurrent-${index + 1}`,
            payload: {
              rev: 1,
              patch: { title: `Concurrent ${index + 1}` },
            },
          }),
        ),
      );
    } finally {
      isoSpy.mockRestore();
    }

    // Ord assignment races must still produce the exact set 1..10.
    expect(new Set(enqueued.map((record) => record.ord))).toEqual(
      new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
    );
    expect(await getOutboxCount()).toBe(10);

    const listed = await listOutbox();
    expect(listed.map((record) => record.ord)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    // List order matches ord order, not per-call Promise.all position.
    const byOrd = [...enqueued].sort(
      (a, b) => (a.ord ?? 0) - (b.ord ?? 0),
    );
    expect(listed.map((record) => record.entityId)).toEqual(
      byOrd.map((record) => record.entityId),
    );
    expect(new Set(listed.map((record) => record.entityId))).toEqual(
      new Set(
        Array.from({ length: 10 }, (_, index) => `task-concurrent-${index + 1}`),
      ),
    );
  });

  it("coalesces concurrent daily-note enqueues against real IndexedDB", async () => {
    const [first, second] = await Promise.all([
      enqueueOutbox({
        kind: "daily-note.put",
        entityId: "2026-07-15",
        payload: { date: "2026-07-15", content: "v1", beforeContent: "orig" },
      }),
      enqueueOutbox({
        kind: "daily-note.put",
        entityId: "2026-07-15",
        payload: { date: "2026-07-15", content: "v2", beforeContent: "v1" },
      }),
    ]);
    expect(second.opId).toBe(first.opId);
    const listed = await listOutbox();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.payload).toMatchObject({
      content: "v2",
      beforeContent: "orig",
    });
  });

  it("enqueue after raw seeds with ords 7 and 3 gets ord 8", async () => {
    const db = await getDb();
    await db.put("outbox", {
      opId: "op-seed-7",
      kind: "update",
      entityId: "task-seed-7",
      payload: { rev: 1, patch: { title: "Seed 7" } },
      createdAt: "2026-07-15T00:00:00.000Z",
      attempts: 0,
      ord: 7,
    });
    await db.put("outbox", {
      opId: "op-seed-3",
      kind: "update",
      entityId: "task-seed-3",
      payload: { rev: 1, patch: { title: "Seed 3" } },
      createdAt: "2026-07-15T00:00:00.000Z",
      attempts: 0,
      ord: 3,
    });

    const enqueued = await enqueueOutbox({
      kind: "complete",
      entityId: "task-after-seeds",
      payload: { rev: 1 },
    });

    expect(enqueued.ord).toBe(8);
    const listed = await listOutbox();
    expect(listed.map((record) => record.ord)).toEqual([3, 7, 8]);
  });
});
