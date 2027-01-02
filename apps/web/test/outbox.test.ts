import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, type Task, type User } from "@/api";
import type { OutboxRecord } from "@/lib/idb";
import {
  OUTBOX_SYNC_TAG,
  discardOutbox,
  enqueueOutbox,
  getOutboxConflicts,
  installOutboxTriggers,
  lastSyncedAt,
  listOutbox,
  markOutboxAttempt,
  outboxBackoffDelayMs,
  outboxBackoffPending,
  outboxIsReplaying,
  registerOutboxBackgroundSync,
  replayOutbox,
  replayOutboxBeforeBootstrap,
  resetLaunchOutboxState,
  retryOutboxRecord,
  stopOutboxBackoffRetry,
} from "@/lib/outbox";
import { queryClient } from "@/lib/query";
import { writeWorkspaceStamp } from "@/lib/workspace-state";
import { MemoryStorage, makeTask } from "./helpers.js";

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

const idbMocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  closeDb: vi.fn(async () => undefined),
}));

vi.mock("@/lib/idb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/idb")>();
  return {
    ...actual,
    getDb: idbMocks.getDb,
    closeDb: idbMocks.closeDb,
  };
});

/**
 * In-memory IDB stand-in emulating the v2 schema: the `by-created` index is
 * the compound [createdAt, ord], `by-ord` is ord alone, and transactions
 * expose the cursor/store surface enqueueOutbox uses. (No fake-indexeddb is
 * installed, so the real v1->v2 upgrade cannot run here; ordering and
 * transactional sequencing are pinned against this emulation instead.)
 */
class FakeDb {
  readonly records = new Map<string, OutboxRecord>();

  async add(_store: string, record: OutboxRecord): Promise<string> {
    this.records.set(record.opId, structuredClone(record));
    return record.opId;
  }

  async get(_store: string, id: string): Promise<OutboxRecord | undefined> {
    const record = this.records.get(id);
    return record ? structuredClone(record) : undefined;
  }

  async put(_store: string, record: OutboxRecord): Promise<string> {
    this.records.set(record.opId, structuredClone(record));
    return record.opId;
  }

  async delete(_store: string, id: string): Promise<void> {
    this.records.delete(id);
  }

  async clear(_store?: string): Promise<void> {
    this.records.clear();
  }

  async count(): Promise<number> {
    return this.records.size;
  }

  private byCreatedOrder(): OutboxRecord[] {
    return [...this.records.values()].sort((a, b) => {
      const byCreated = a.createdAt.localeCompare(b.createdAt);
      if (byCreated !== 0) return byCreated;
      return (a.ord ?? -1) - (b.ord ?? -1);
    });
  }

  async getAllFromIndex(): Promise<OutboxRecord[]> {
    return this.byCreatedOrder().map((record) => structuredClone(record));
  }

  transaction() {
    const db = this;
    const store = {
      index: (_name: string) => ({
        openCursor: async (
          _query?: unknown,
          direction?: "prev" | "next",
        ): Promise<{ value: OutboxRecord } | null> => {
          const ordered =
            _name === "by-ord"
              ? [...db.records.values()].sort(
                  (a, b) => (a.ord ?? -1) - (b.ord ?? -1),
                )
              : db.byCreatedOrder();
          const record =
            direction === "prev"
              ? ordered[ordered.length - 1]
              : ordered[0];
          return record ? { value: structuredClone(record) } : null;
        },
      }),
      getAll: async (): Promise<OutboxRecord[]> =>
        [...db.records.values()].map((record) => structuredClone(record)),
      add: async (record: OutboxRecord): Promise<string> => db.add("outbox", record),
      put: async (record: OutboxRecord): Promise<string> => db.put("outbox", record),
    };
    return { store, done: Promise.resolve() };
  }
}

function makeOutboxRecord(overrides: Partial<OutboxRecord> = {}): OutboxRecord {
  return {
    opId: "op-1",
    kind: "complete",
    entityId: "task-1",
    payload: { rev: 1 },
    createdAt: "2026-07-15T00:00:00.000Z",
    attempts: 0,
    ...overrides,
  };
}

const flushMicrotasks = async (rounds = 30): Promise<void> => {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
  }
};

describe("offline outbox", () => {
  let db: FakeDb;
  let storage: MemoryStorage;

  beforeEach(() => {
    db = new FakeDb();
    storage = new MemoryStorage();
    idbMocks.getDb.mockResolvedValue(db as never);
    apiMocks.apiFetch.mockReset().mockResolvedValue({});
    apiMocks.create.mockReset().mockResolvedValue(makeTask());
    apiMocks.get.mockReset();
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", new EventTarget());
  });

  afterEach(() => {
    stopOutboxBackoffRetry();
    resetLaunchOutboxState();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("reports an empty queue without calling the API", async () => {
    const result = await replayOutbox();
    expect(result).toEqual({
      replayed: 0,
      remaining: 0,
      conflicts: 0,
      stoppedBy: "empty",
    });
    expect(apiMocks.apiFetch).not.toHaveBeenCalled();
    expect(apiMocks.create).not.toHaveBeenCalled();
  });

  it("replays creates, completes, and snoozes in FIFO order", async () => {
    const calls: string[] = [];
    apiMocks.create.mockImplementation(async (input: { id: string }) => {
      calls.push(`create:${input.id}`);
      return makeTask({ id: input.id });
    });
    apiMocks.apiFetch.mockImplementation(async (path: string) => {
      calls.push(`fetch:${path}`);
      return {};
    });

    const created = await enqueueOutbox({
      kind: "create",
      entityId: "task-create",
      payload: {
        taskTitle: "local-only label",
        title: "New task",
        id: "task-create",
      },
    });
    const completed = await enqueueOutbox({
      kind: "complete",
      entityId: "task-complete",
      payload: { rev: 3, occurrenceKey: "2026-07-15" },
    });
    const snoozed = await enqueueOutbox({
      kind: "snooze",
      entityId: "task-snooze",
      payload: { rev: 4, until: "2026-07-15T09:00:00.000Z" },
    });

    const result = await replayOutbox();

    expect(calls).toEqual([
      "create:task-create",
      "fetch:/tasks/task-complete/complete",
      "fetch:/tasks/task-snooze/snooze",
    ]);
    expect(result).toEqual({
      replayed: 3,
      remaining: 0,
      conflicts: 0,
      stoppedBy: undefined,
    });
    expect(db.records.size).toBe(0);

    const createInput = apiMocks.create.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(createInput).toMatchObject({
      id: "task-create",
      title: "New task",
    });
    expect(createInput).not.toHaveProperty("taskTitle");

    const completeCall = apiMocks.apiFetch.mock.calls[0]?.[1] as {
      headers: Record<string, string>;
      body: Record<string, unknown>;
    };
    expect(completeCall.headers).toMatchObject({
      "Idempotency-Key": completed.opId,
      "If-Match": '"rev-3"',
    });
    expect(completeCall.body).toEqual({ occurrenceKey: "2026-07-15" });

    const snoozeCall = apiMocks.apiFetch.mock.calls[1]?.[1] as {
      headers: Record<string, string>;
      body: Record<string, unknown>;
    };
    expect(snoozeCall.headers).toMatchObject({
      "Idempotency-Key": snoozed.opId,
      "If-Match": '"rev-4"',
    });
    expect(snoozeCall.body).toEqual({ until: "2026-07-15T09:00:00.000Z" });

    expect(lastSyncedAt()).toBeTruthy();
    expect(created.opId).not.toBe(completed.opId);
  });

  it("skips (without counting) an op deleted from IDB after the replay snapshot", async () => {
    const first = await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: { rev: 1, occurrenceKey: "2026-07-15" },
    });
    const second = await enqueueOutbox({
      kind: "snooze",
      entityId: "task-2",
      payload: { rev: 2, until: "2026-07-16T09:00:00.000Z" },
    });
    expect(first.opId).toBeTruthy();

    // While the first op replays, the second vanishes from IDB (e.g. an
    // undo-cancel landed mid-pass). The loop's fresh re-read must skip it
    // instead of replaying a change the user already took back.
    apiMocks.apiFetch.mockImplementation(async () => {
      db.records.delete(second.opId);
      return {};
    });

    const result = await replayOutbox();

    expect(result).toMatchObject({ replayed: 1, remaining: 0 });
    expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);
    expect(apiMocks.apiFetch.mock.calls[0]?.[0]).toBe("/tasks/task-1/complete");
    expect(db.records.size).toBe(0);
  });

  it("replays offline edits, skips, and deletes with their revisions", async () => {
    const calls: Array<{ path: string; init: Record<string, unknown> }> = [];
    apiMocks.apiFetch.mockImplementation(
      async (path: string, init: Record<string, unknown>) => {
        calls.push({ path, init });
        return {};
      },
    );

    await enqueueOutbox({
      kind: "update",
      entityId: "task-edit",
      payload: { rev: 5, patch: { title: "Renamed offline" } },
    });
    await enqueueOutbox({
      kind: "skip",
      entityId: "task-skip",
      payload: { rev: 6, occurrenceKey: "2026-07-15" },
    });
    await enqueueOutbox({
      kind: "delete",
      entityId: "task-delete",
      payload: { rev: 7 },
    });

    const result = await replayOutbox();

    expect(result).toMatchObject({ replayed: 3, remaining: 0 });
    expect(calls.map((call) => call.path)).toEqual([
      "/tasks/task-edit",
      "/tasks/task-skip/skip",
      "/tasks/task-delete",
    ]);
    const [edit, skip, remove] = calls;
    expect(edit?.init["method"]).toBe("PATCH");
    expect(edit?.init["body"]).toEqual({ title: "Renamed offline" });
    expect((edit?.init["headers"] as Record<string, string>)["If-Match"]).toBe(
      '"rev-5"',
    );
    expect(skip?.init["method"]).toBe("POST");
    expect(skip?.init["body"]).toEqual({ occurrenceKey: "2026-07-15" });
    expect((skip?.init["headers"] as Record<string, string>)["If-Match"]).toBe(
      '"rev-6"',
    );
    expect(remove?.init["method"]).toBe("DELETE");
    expect((remove?.init["headers"] as Record<string, string>)["If-Match"]).toBe(
      '"rev-7"',
    );
  });

  it("resolves the server revision for a chained op on an offline create", async () => {
    apiMocks.create.mockResolvedValue(
      makeTask({ id: "task-created", rev: 1 }),
    );
    apiMocks.get.mockResolvedValue(
      makeTask({ id: "task-created", rev: 1 }),
    );
    apiMocks.apiFetch.mockResolvedValue({});

    await enqueueOutbox({
      kind: "create",
      entityId: "task-created",
      payload: { title: "Offline", id: "task-created" },
    });
    await enqueueOutbox({
      kind: "update",
      entityId: "task-created",
      payload: { patch: { title: "Offline edited" } },
    });

    const result = await replayOutbox();

    expect(result).toMatchObject({ replayed: 2, remaining: 0 });
    expect(apiMocks.get).toHaveBeenCalledWith("task-created");
    const call = apiMocks.apiFetch.mock.calls[0]?.[1] as {
      headers: Record<string, string>;
      body: Record<string, unknown>;
    };
    expect(call.headers["If-Match"]).toBe('"rev-1"');
    expect(call.body).toEqual({ title: "Offline edited" });
  });

  it("coalesces overlapping replays in the same tab", async () => {
    await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: { rev: 1 },
    });

    let release: ((value: unknown) => void) | undefined;
    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    apiMocks.apiFetch.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
          signalStarted?.();
        }),
    );

    const first = replayOutbox();
    const second = replayOutbox();
    expect(second).toBe(first);

    await started;
    expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);
    release?.({});
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toEqual(secondResult);
    expect(firstResult.replayed).toBe(1);
    expect(firstResult.remaining).toBe(0);
    expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);
  });

  it("stops on a conflict, keeps later operations queued, and marks the record", async () => {
    await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: { rev: 1 },
    });
    await enqueueOutbox({
      kind: "snooze",
      entityId: "task-2",
      payload: { rev: 2, until: "2026-07-15T09:00:00.000Z" },
    });
    await enqueueOutbox({
      kind: "complete",
      entityId: "task-3",
      payload: { rev: 3 },
    });

    apiMocks.apiFetch.mockRejectedValueOnce(
      new ApiError(412, { detail: "This changed on another device." }, "stale"),
    );

    const result = await replayOutbox();

    expect(result).toMatchObject({
      replayed: 0,
      remaining: 3,
      conflicts: 1,
      stoppedBy: "conflict",
    });
    expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);
    expect(db.records.size).toBe(3);

    const [record] = await listOutbox();
    expect(record).toMatchObject({
      entityId: "task-1",
      attempts: 1,
      conflict: true,
      lastError:
        "This changed on another device. Refresh and try again.",
    });
    await expect(getOutboxConflicts()).resolves.toBe(1);
    expect(lastSyncedAt()).toBeNull();
  });

  it.each([
    { status: 428, stoppedBy: "conflict", conflict: true },
    { status: 422, stoppedBy: "error", conflict: false },
    { status: 503, stoppedBy: "offline", conflict: false },
  ])(
    "classifies an HTTP $status failure as $stoppedBy",
    async ({ status, stoppedBy, conflict }) => {
      await enqueueOutbox({
        kind: "complete",
        entityId: "task-1",
        payload: { rev: 1 },
      });
      apiMocks.apiFetch.mockRejectedValue(
        new ApiError(status, { detail: `failure ${status}` }, "failed"),
      );

      const result = await replayOutbox();

      expect(result.stoppedBy).toBe(stoppedBy);
      expect(result.replayed).toBe(0);
      expect(result.remaining).toBe(1);
      expect(result.conflicts).toBe(conflict ? 1 : 0);
      const [record] = await listOutbox();
      expect(Boolean(record?.conflict)).toBe(conflict);
      expect(record?.attempts).toBe(1);
    },
  );

  it("does not touch the queue while offline", async () => {
    await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: { rev: 1 },
    });
    vi.stubGlobal("navigator", { onLine: false });

    const result = await replayOutbox();

    expect(result).toMatchObject({
      replayed: 0,
      remaining: 1,
      stoppedBy: "offline",
    });
    expect(apiMocks.apiFetch).not.toHaveBeenCalled();
    expect(db.records.size).toBe(1);
  });

  it("re-bases a conflicted completion on the current revision before retrying", async () => {
    const queued = await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: { rev: 1, occurrenceKey: "2026-07-01" },
    });
    await markOutboxAttempt(queued.opId, "stale", true);

    apiMocks.get.mockResolvedValue(
      makeTask({
        id: "task-1",
        rev: 9,
        dueAt: "2026-07-15T13:30:00.000Z",
      }),
    );
    apiMocks.apiFetch.mockResolvedValue({});

    const result = await retryOutboxRecord(queued.opId);

    expect(apiMocks.get).toHaveBeenCalledWith("task-1");
    expect(result).toMatchObject({
      replayed: 1,
      remaining: 0,
      conflicts: 0,
    });

    const call = apiMocks.apiFetch.mock.calls[0]?.[1] as {
      headers: Record<string, string>;
      body: Record<string, unknown>;
    };
    expect(call.headers["If-Match"]).toBe('"rev-9"');
    expect(call.body).toEqual({
      occurrenceKey: "2026-07-01",
    });
    expect(db.records.size).toBe(0);
  });

  it("derives an occurrence key for a legacy queued completion", async () => {
    const queued = await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: { rev: 1 },
    });
    await markOutboxAttempt(queued.opId, "stale", true);

    apiMocks.get.mockResolvedValue(
      makeTask({
        id: "task-1",
        rev: 9,
        dueAt: "2026-07-15T13:30:00.000Z",
      }),
    );
    apiMocks.apiFetch.mockResolvedValue({});

    await retryOutboxRecord(queued.opId);

    const call = apiMocks.apiFetch.mock.calls[0]?.[1] as {
      body: Record<string, unknown>;
    };
    expect(call.body).toEqual({
      occurrenceKey: "2026-07-15T13:30:00.000Z",
    });
  });

  it("keeps an all-day completion on the wall date when retrying", async () => {
    const queued = await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: { rev: 1, occurrenceKey: "2026-07-01" },
    });
    await markOutboxAttempt(queued.opId, "stale", true);

    apiMocks.get.mockResolvedValue(
      makeTask({
        id: "task-1",
        rev: 9,
        allDay: true,
        dueDate: "2026-07-15",
        nextOccurrenceAt: "2026-07-15T04:00:00.000Z",
        nextOccurrenceLocal: "2026-07-15",
      }),
    );
    apiMocks.apiFetch.mockResolvedValue({});

    await retryOutboxRecord(queued.opId);

    const call = apiMocks.apiFetch.mock.calls[0]?.[1] as {
      body: Record<string, unknown>;
    };
    expect(call.body).toEqual({ occurrenceKey: "2026-07-01" });
  });

  it("drops a queued delete for a task that returns 410 Gone", async () => {
    const queued = await enqueueOutbox({
      kind: "delete",
      entityId: "task-gone",
      payload: { rev: 2 },
    });
    await markOutboxAttempt(queued.opId, "stale", true);
    apiMocks.get.mockRejectedValue(
      new ApiError(410, { status: 410, title: "Gone" }, "Gone"),
    );

    const result = await retryOutboxRecord(queued.opId);

    expect(result).toMatchObject({ replayed: 0, remaining: 0 });
    expect(db.records.size).toBe(0);
  });

  it("resumes the queue behind a discarded conflict", async () => {
    const conflicted = await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: { rev: 1 },
    });
    const behind = await enqueueOutbox({
      kind: "snooze",
      entityId: "task-2",
      payload: { rev: 2, until: "2026-07-15T09:00:00.000Z" },
    });
    apiMocks.apiFetch.mockRejectedValueOnce(
      new ApiError(412, { detail: "This changed on another device." }, "stale"),
    );

    const stopped = await replayOutbox();

    expect(stopped).toMatchObject({
      replayed: 0,
      remaining: 2,
      conflicts: 1,
      stoppedBy: "conflict",
    });
    expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);
    const behindBefore = (await listOutbox()).find(
      (record) => record.opId === behind.opId,
    );
    expect(behindBefore?.attempts).toBe(0);

    apiMocks.apiFetch.mockResolvedValue({});
    const result = await discardOutbox(conflicted.opId);

    // The discard kicks the drain again, so the op queued behind the
    // conflict replays without waiting for "Sync now" or a relaunch.
    expect(result).toMatchObject({
      replayed: 1,
      remaining: 0,
      conflicts: 0,
    });
    expect(apiMocks.apiFetch).toHaveBeenCalledTimes(2);
    expect(apiMocks.apiFetch.mock.calls[1]?.[0]).toBe("/tasks/task-2/snooze");
    expect(db.records.size).toBe(0);
  });

  it("returns an empty result when retrying an unknown operation", async () => {
    const result = await retryOutboxRecord("missing-op");
    expect(result).toEqual({
      replayed: 0,
      remaining: 0,
      conflicts: 0,
      stoppedBy: "empty",
    });
    expect(apiMocks.apiFetch).not.toHaveBeenCalled();
  });

  it("advances queued revisions after a successful replay", async () => {
    const calls: Array<{
      path: string;
      method?: string;
      ifMatch?: string;
    }> = [];
    apiMocks.apiFetch.mockImplementation(
      async (
        path: string,
        options: {
          method?: string;
          headers?: Record<string, string>;
        } = {},
      ) => {
        calls.push({
          path,
          method: options.method,
          ifMatch: options.headers?.["If-Match"],
        });
        return options.method === "PATCH"
          ? { rev: 2 }
          : { ok: true, rev: 3 };
      },
    );

    await enqueueOutbox({
      kind: "update",
      entityId: "task-chain",
      payload: { rev: 1, patch: { title: "A" } },
    });
    await enqueueOutbox({
      kind: "delete",
      entityId: "task-chain",
      payload: { rev: 1 },
    });

    const result = await replayOutbox();

    expect(result).toMatchObject({
      replayed: 2,
      remaining: 0,
      conflicts: 0,
    });
    expect(calls).toEqual([
      { path: "/tasks/task-chain", method: "PATCH", ifMatch: '"rev-1"' },
      { path: "/tasks/task-chain", method: "DELETE", ifMatch: '"rev-2"' },
    ]);
    expect(db.records.size).toBe(0);
  });

  it("assigns monotonic ord and replays same-millisecond ops in enqueue order", async () => {
    // Freeze the enqueue timestamp so all three ops share one createdAt:
    // ordering must come from the transactional `ord`, not the timestamp.
    const isoSpy = vi
      .spyOn(Date.prototype, "toISOString")
      .mockReturnValue("2026-07-15T00:00:00.000Z");
    const calls: string[] = [];
    apiMocks.apiFetch.mockImplementation(async (path: string) => {
      calls.push(path);
      return {};
    });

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
    isoSpy.mockRestore();

    const listed = await listOutbox();
    expect(listed.map((record) => record.entityId)).toEqual([
      "task-a",
      "task-b",
      "task-c",
    ]);
    expect(listed.map((record) => record.ord)).toEqual([1, 2, 3]);

    const result = await replayOutbox();
    expect(result).toMatchObject({ replayed: 3, remaining: 0 });
    expect(calls).toEqual([
      "/tasks/task-a",
      "/tasks/task-b/snooze",
      "/tasks/task-c/complete",
    ]);
  });

  it("orders legacy rows without ord by createdAt", async () => {
    await db.add(
      "outbox",
      makeOutboxRecord({
        opId: "op-late",
        entityId: "task-late",
        createdAt: "2026-07-15T00:00:02.000Z",
      }),
    );
    await db.add(
      "outbox",
      makeOutboxRecord({
        opId: "op-early",
        entityId: "task-early",
        createdAt: "2026-07-15T00:00:01.000Z",
      }),
    );

    const listed = await listOutbox();
    expect(listed.map((record) => record.entityId)).toEqual([
      "task-early",
      "task-late",
    ]);
    expect(listed.every((record) => record.ord === undefined)).toBe(true);
  });

  it("replays ops enqueued while a replay is in flight without a second trigger", async () => {
    await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: { rev: 1 },
    });

    let release: ((value: unknown) => void) | undefined;
    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    apiMocks.apiFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
          signalStarted?.();
        }),
    );

    const replayPromise = replayOutbox();
    await started;

    // Enqueued after runReplay snapshot the queue: only the dirty-flag
    // follow-up pass can replay this without waiting for the next
    // online/visibility kick.
    await enqueueOutbox({
      kind: "snooze",
      entityId: "task-2",
      payload: { rev: 2, until: "2026-07-15T09:00:00.000Z" },
    });
    release?.({});

    const result = await replayPromise;
    expect(result).toMatchObject({ replayed: 2, remaining: 0 });
    expect(
      apiMocks.apiFetch.mock.calls.map((call) => call[0]),
    ).toEqual(["/tasks/task-1/complete", "/tasks/task-2/snooze"]);
    expect(db.records.size).toBe(0);
  });

  /**
   * Arm a listener for the settle window: `setReplaying(false)` in the
   * runner's finally notifies synchronously after the dirty-flag loop has
   * broken out, but before the outer `.finally` clears `inFlightReplay`.
   * A listener that writes to the DB (FakeDb.add sets its map synchronously)
   * and calls `replayOutbox()` (sets `replayAgain` synchronously) therefore
   * lands its dirty flag exactly where an enqueue completing in that
   * microtask window would. `outboxIsReplaying()` flipping to false uniquely
   * identifies that dispatch among the many `morrow:outbox` events.
   */
  function armSettleWindowDirty(): { dirtied: () => boolean; disarm: () => void } {
    let dirtied = false;
    const onOutboxEvent = (): void => {
      if (dirtied || outboxIsReplaying()) return;
      dirtied = true;
      void db.add(
        "outbox",
        makeOutboxRecord({
          opId: "op-settle",
          kind: "snooze",
          entityId: "task-2",
          payload: { rev: 2, until: "2026-07-15T09:00:00.000Z" },
          createdAt: "2026-07-15T00:00:01.000Z",
        }),
      );
      void replayOutbox();
    };
    window.addEventListener("morrow:outbox", onOutboxEvent);
    return {
      dirtied: () => dirtied,
      disarm: () => window.removeEventListener("morrow:outbox", onOutboxEvent),
    };
  }

  it("replays an op dirtied in the settle window after the final drain check", async () => {
    await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: { rev: 1 },
    });

    let release: ((value: unknown) => void) | undefined;
    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    apiMocks.apiFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
          signalStarted?.();
        }),
    );

    const replayPromise = replayOutbox();
    await started;
    const settle = armSettleWindowDirty();
    try {
      release?.({});
      const result = await replayPromise;
      // The original callers still receive the first pass's result.
      expect(result).toMatchObject({ replayed: 1 });
      expect(settle.dirtied()).toBe(true);

      // Flush microtasks (the re-kick chain runs on already-resolved
      // promises) without issuing a new replay trigger: only the settle-
      // window re-kick can drain the dirtied op now.
      await flushMicrotasks();
      expect(
        apiMocks.apiFetch.mock.calls.map((call) => call[0]),
      ).toEqual(["/tasks/task-1/complete", "/tasks/task-2/snooze"]);
      expect(db.records.size).toBe(0);
    } finally {
      settle.disarm();
    }
  });

  it("does not re-kick from the settle window when the head is conflicted", async () => {
    await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: { rev: 1 },
    });

    let rejectFetch: ((error: unknown) => void) | undefined;
    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    apiMocks.apiFetch.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFetch = reject;
          signalStarted?.();
        }),
    );

    const replayPromise = replayOutbox();
    await started;
    const settle = armSettleWindowDirty();
    try {
      rejectFetch?.(
        new ApiError(412, { detail: "This changed on another device." }, "stale"),
      );
      const result = await replayPromise;
      expect(result).toMatchObject({ replayed: 0, stoppedBy: "conflict" });
      expect(settle.dirtied()).toBe(true);

      // Flush any erroneous re-kick microtasks: a settle-window re-kick on a
      // conflicted head would retry it and re-mark the attempt.
      await flushMicrotasks();
      expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);
      const records = await listOutbox();
      expect(records).toHaveLength(2);
      expect(records.find((r) => r.entityId === "task-1")?.attempts).toBe(1);
      expect(records.find((r) => r.entityId === "task-2")?.attempts).toBe(0);
    } finally {
      settle.disarm();
    }
  });

  it.each([
    {
      label: "task delete 410",
      record: {
        kind: "delete" as const,
        entityId: "task-gone",
        payload: { rev: 2 },
      },
      status: 410,
      firstPath: "/tasks/task-gone",
    },
    {
      label: "subtask delete 404",
      record: {
        kind: "subtask.delete" as const,
        entityId: "sub-gone",
        payload: {
          taskId: "task-1",
          subtaskId: "sub-gone",
          before: { id: "sub-gone", title: "Step" },
        },
      },
      status: 404,
      firstPath: "/subtasks/sub-gone",
    },
    {
      label: "tag delete 404",
      record: {
        kind: "tag.delete" as const,
        entityId: "tag-gone",
        payload: { rev: 2, before: { id: "tag-gone", name: "Old" } },
      },
      status: 404,
      firstPath: "/tags/tag-gone",
    },
    {
      label: "list delete 404",
      record: {
        kind: "list.delete" as const,
        entityId: "list-gone",
        payload: { rev: 2, before: { id: "list-gone", name: "Old" } },
      },
      status: 404,
      firstPath: "/lists/list-gone",
    },
    {
      label: "list clear-checked 404",
      record: {
        kind: "list.clear-checked" as const,
        entityId: "list-gone",
        payload: { rev: 2 },
      },
      status: 404,
      firstPath: "/lists/list-gone/clear-checked",
    },
  ])(
    "treats an already-applied $label as success and continues the queue",
    async ({ record, status, firstPath }) => {
      await enqueueOutbox(record);
      await enqueueOutbox({
        kind: "complete",
        entityId: "task-after",
        payload: { rev: 1 },
      });
      apiMocks.apiFetch
        .mockRejectedValueOnce(
          new ApiError(
            status,
            { detail: `gone ${status}` },
            status === 410 ? "Gone" : "Not Found",
          ),
        )
        .mockResolvedValueOnce({});
      apiMocks.get.mockResolvedValue(
        makeTask({ id: "task-after", rev: 5 }),
      );

      const result = await replayOutbox();

      expect(result).toMatchObject({
        replayed: 2,
        remaining: 0,
        conflicts: 0,
      });
      expect(result.stoppedBy).toBeUndefined();
      expect(db.records.size).toBe(0);
      expect(apiMocks.apiFetch.mock.calls[0]?.[0]).toBe(firstPath);
      expect(apiMocks.apiFetch.mock.calls[1]?.[0]).toBe(
        "/tasks/task-after/complete",
      );
    },
  );

  it("clears the account-scoped lastSyncedAt stamp on reset", async () => {
    apiMocks.apiFetch.mockResolvedValue({});
    await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: { rev: 1 },
    });
    await replayOutbox();
    expect(lastSyncedAt()).toBeTruthy();

    resetLaunchOutboxState();
    expect(lastSyncedAt()).toBeNull();
  });

  describe("backoff retry and background sync", () => {
    it("computes exponential backoff delays capped at 30s", () => {
      expect(outboxBackoffDelayMs(0, () => 0)).toBe(1_000);
      expect(outboxBackoffDelayMs(1, () => 0)).toBe(2_000);
      expect(outboxBackoffDelayMs(2, () => 0)).toBe(4_000);
      expect(outboxBackoffDelayMs(0, () => 1)).toBe(1_250);
      expect(outboxBackoffDelayMs(5, () => 0)).toBe(30_000);
      expect(outboxBackoffDelayMs(20, () => 1)).toBe(30_000);
    });

    it("retries an offline stop after backoff without a manual trigger", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      try {
        await enqueueOutbox({
          kind: "complete",
          entityId: "task-1",
          payload: { rev: 1 },
        });
        apiMocks.apiFetch.mockResolvedValue({});
        apiMocks.apiFetch.mockRejectedValueOnce(
          new TypeError("Failed to fetch"),
        );

        const first = await replayOutbox();
        expect(first).toMatchObject({ stoppedBy: "offline", remaining: 1 });
        expect(outboxBackoffPending()).toBe(true);
        expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(999);
        expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();
        expect(apiMocks.apiFetch).toHaveBeenCalledTimes(2);
        expect(db.records.size).toBe(0);
        expect(outboxBackoffPending()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("invalidates task queries when an in-page backoff replay succeeds", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      const invalidate = vi.spyOn(queryClient, "invalidateQueries");
      try {
        await enqueueOutbox({
          kind: "complete",
          entityId: "task-1",
          payload: { rev: 1 },
        });
        apiMocks.apiFetch.mockResolvedValue({});
        apiMocks.apiFetch.mockRejectedValueOnce(
          new TypeError("Failed to fetch"),
        );

        const first = await replayOutbox();
        expect(first).toMatchObject({ stoppedBy: "offline", remaining: 1 });
        invalidate.mockClear();

        await vi.advanceTimersByTimeAsync(1_000);
        await flushMicrotasks();
        expect(db.records.size).toBe(0);
        expect(
          invalidate.mock.calls.some(
            (call) =>
              JSON.stringify(
                (call[0] as { queryKey?: unknown })?.queryKey,
              ) === JSON.stringify(["tasks"]),
          ),
        ).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("retries a transient 429 error stop after backoff", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      try {
        await enqueueOutbox({
          kind: "complete",
          entityId: "task-1",
          payload: { rev: 1 },
        });
        apiMocks.apiFetch.mockResolvedValue({});
        apiMocks.apiFetch.mockRejectedValueOnce(
          new ApiError(429, { detail: "slow down" }, "rate limited"),
        );

        const first = await replayOutbox();
        expect(first).toMatchObject({ stoppedBy: "error", remaining: 1 });

        await vi.advanceTimersByTimeAsync(1_000);
        await flushMicrotasks();
        expect(apiMocks.apiFetch).toHaveBeenCalledTimes(2);
        expect(db.records.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not auto-retry a permanent 4xx validation error", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      try {
        await enqueueOutbox({
          kind: "complete",
          entityId: "task-1",
          payload: { rev: 1 },
        });
        apiMocks.apiFetch.mockRejectedValue(
          new ApiError(422, { detail: "bad payload" }, "failed"),
        );

        const first = await replayOutbox();
        expect(first).toMatchObject({ stoppedBy: "error", remaining: 1 });
        expect(outboxBackoffPending()).toBe(false);

        await vi.advanceTimersByTimeAsync(60_000);
        await flushMicrotasks();
        expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);
        const [record] = await listOutbox();
        expect(record).toMatchObject({
          lastError: "bad payload",
          attempts: 1,
        });
        expect(Boolean(record?.conflict)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not auto-retry a conflict stop", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      try {
        await enqueueOutbox({
          kind: "complete",
          entityId: "task-1",
          payload: { rev: 1 },
        });
        apiMocks.apiFetch.mockRejectedValue(
          new ApiError(412, { detail: "changed elsewhere" }, "stale"),
        );

        const first = await replayOutbox();
        expect(first).toMatchObject({ stoppedBy: "conflict", remaining: 1 });
        expect(outboxBackoffPending()).toBe(false);

        await vi.advanceTimersByTimeAsync(60_000);
        await flushMicrotasks();
        expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);
        const [record] = await listOutbox();
        expect(record?.attempts).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("clears the pending retry when a manual replay succeeds", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      try {
        await enqueueOutbox({
          kind: "complete",
          entityId: "task-1",
          payload: { rev: 1 },
        });
        apiMocks.apiFetch.mockResolvedValue({});
        apiMocks.apiFetch.mockRejectedValueOnce(
          new TypeError("Failed to fetch"),
        );
        const first = await replayOutbox();
        expect(first.stoppedBy).toBe("offline");
        expect(outboxBackoffPending()).toBe(true);

        const manual = await replayOutbox();
        expect(manual).toMatchObject({ replayed: 1, remaining: 0 });
        expect(outboxBackoffPending()).toBe(false);

        await vi.advanceTimersByTimeAsync(30_000);
        await flushMicrotasks();
        expect(apiMocks.apiFetch).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps a single timer and backs off exponentially across stops", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      try {
        await enqueueOutbox({
          kind: "complete",
          entityId: "task-1",
          payload: { rev: 1 },
        });
        apiMocks.apiFetch.mockRejectedValue(new TypeError("Failed to fetch"));

        await replayOutbox();
        expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);
        // Second manual stop reschedules (single timer) at the next step.
        await replayOutbox();
        expect(apiMocks.apiFetch).toHaveBeenCalledTimes(2);
        expect(outboxBackoffPending()).toBe(true);

        await vi.advanceTimersByTimeAsync(1_000);
        await flushMicrotasks();
        expect(apiMocks.apiFetch).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(1_000);
        await flushMicrotasks();
        expect(apiMocks.apiFetch).toHaveBeenCalledTimes(3);
        const [record] = await listOutbox();
        expect(record?.attempts).toBe(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it("registers one-shot background sync on enqueue when supported", async () => {
      const register = vi.fn(async () => undefined);
      vi.stubGlobal("navigator", {
        onLine: true,
        serviceWorker: { ready: Promise.resolve({ sync: { register } }) },
      });

      await enqueueOutbox({
        kind: "complete",
        entityId: "task-1",
        payload: { rev: 1 },
      });
      await flushMicrotasks();

      expect(OUTBOX_SYNC_TAG).toBe("morrow-outbox");
      expect(register).toHaveBeenCalledTimes(1);
      expect(register).toHaveBeenCalledWith("morrow-outbox");
    });

    it("background sync registration is a no-op without a SyncManager", async () => {
      vi.stubGlobal("navigator", {
        onLine: true,
        serviceWorker: { ready: Promise.resolve({}) },
      });

      await enqueueOutbox({
        kind: "complete",
        entityId: "task-1",
        payload: { rev: 1 },
      });
      await flushMicrotasks();
      await expect(registerOutboxBackgroundSync()).resolves.toBe(false);
    });

    it("swallows background sync registration failures", async () => {
      const register = vi.fn(async () => {
        throw new Error("permission denied");
      });
      vi.stubGlobal("navigator", {
        onLine: true,
        serviceWorker: { ready: Promise.resolve({ sync: { register } }) },
      });

      const record = await enqueueOutbox({
        kind: "complete",
        entityId: "task-1",
        payload: { rev: 1 },
      });
      expect(record.opId).toBeTruthy();
      await flushMicrotasks();
      await expect(registerOutboxBackgroundSync()).resolves.toBe(false);
    });

    it("does not register background sync for an empty queue", async () => {
      const register = vi.fn(async () => undefined);
      vi.stubGlobal("navigator", {
        onLine: true,
        serviceWorker: { ready: Promise.resolve({ sync: { register } }) },
      });

      await expect(registerOutboxBackgroundSync()).resolves.toBe(false);
      expect(register).not.toHaveBeenCalled();
    });

    it("replays when the service worker posts the outbox-sync message", async () => {
      let swHandler: ((event: MessageEvent) => void) | undefined;
      vi.stubGlobal("navigator", {
        onLine: true,
        serviceWorker: {
          ready: Promise.resolve({}),
          addEventListener: vi.fn(
            (_type: string, cb: (event: MessageEvent) => void) => {
              swHandler = cb;
            },
          ),
        },
      });
      vi.stubGlobal(
        "document",
        Object.assign(new EventTarget(), { visibilityState: "visible" }),
      );
      installOutboxTriggers();
      expect(swHandler).toBeTypeOf("function");

      await enqueueOutbox({
        kind: "complete",
        entityId: "task-1",
        payload: { rev: 1 },
      });
      apiMocks.apiFetch.mockResolvedValue({});

      swHandler?.(
        new MessageEvent("message", {
          data: { type: "morrow:outbox-sync" },
        }),
      );
      await flushMicrotasks();

      expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);
      expect(db.records.size).toBe(0);
    });
  });

  describe("launch workspace-reset abort", () => {
    function stubLaunchGlobals(): void {
      Object.assign(window, { localStorage: storage });
      vi.stubGlobal(
        "document",
        Object.assign(new EventTarget(), { visibilityState: "visible" }),
      );
    }

    it("aborts this launch's replay when the decided reset purge fails and the stamp still mismatches", async () => {
      stubLaunchGlobals();
      writeWorkspaceStamp({ userId: "user-1", epoch: 2 }, storage);
      vi.spyOn(api, "workspaceState").mockResolvedValue({
        user: { id: "user-1" } as User,
        workspaceEpoch: 3,
      });
      await enqueueOutbox({
        kind: "complete",
        entityId: "task-1",
        payload: { rev: 1, occurrenceKey: "2026-07-15" },
      });
      // The purge clearLocalTaskState attempts fails (blocked IDB).
      db.clear = vi.fn(async () => {
        throw new Error("database blocked");
      });

      const result = await replayOutboxBeforeBootstrap();

      expect(result).toMatchObject({
        replayed: 0,
        remaining: 1,
        stoppedBy: "aborted",
        workspaceReset: false,
      });
      // Previous workspace's op was NOT replayed under the new session...
      expect(apiMocks.apiFetch).not.toHaveBeenCalled();
      // ...and it stays queued for the next launch's purge retry.
      expect(db.records.size).toBe(1);

      // Later replay triggers in this tab session stay aborted too.
      const again = await replayOutbox();
      expect(again.stoppedBy).toBe("aborted");
      expect(apiMocks.apiFetch).not.toHaveBeenCalled();
    });

    it("replays normally on launch when the stamp matches the server", async () => {
      stubLaunchGlobals();
      writeWorkspaceStamp({ userId: "user-1", epoch: 3 }, storage);
      vi.spyOn(api, "workspaceState").mockResolvedValue({
        user: { id: "user-1" } as User,
        workspaceEpoch: 3,
      });
      await enqueueOutbox({
        kind: "complete",
        entityId: "task-1",
        payload: { rev: 1, occurrenceKey: "2026-07-15" },
      });

      const result = await replayOutboxBeforeBootstrap();

      expect(result).toMatchObject({ replayed: 1, remaining: 0, workspaceReset: false });
      expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);
      expect(db.records.size).toBe(0);
    });
  });

  describe("v3 write extension", () => {
    interface SeenCall {
      path: string;
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
    }

    function recordFetch(handler: (call: SeenCall) => unknown): SeenCall[] {
      const calls: SeenCall[] = [];
      apiMocks.apiFetch.mockImplementation(
        async (path: string, init: Record<string, unknown> = {}) => {
          const call: SeenCall = {
            path,
            method: init["method"] as string | undefined,
            body: init["body"],
            headers: init["headers"] as Record<string, string> | undefined,
          };
          calls.push(call);
          return handler(call);
        },
      );
      return calls;
    }

    it("replays list.create → task create → subtask.create → tag.create → task-tags.set in FIFO order with client ids", async () => {
      const order: string[] = [];
      const calls = recordFetch((call) => {
        order.push(`${call.method} ${call.path}`);
        if (call.path === "/lists") return { id: "list-1", rev: 1 };
        if (call.path === "/tags") return { id: "tag-1", rev: 1 };
        if (call.path.endsWith("/subtasks")) return { id: "sub-1", rev: 1 };
        if (call.path.endsWith("/tags")) return { tags: [] };
        return {};
      });
      let createdInput: Record<string, unknown> | undefined;
      apiMocks.create.mockImplementation(async (input: Record<string, unknown>) => {
        order.push(`create ${String(input["id"])}`);
        createdInput = input;
        return makeTask({ id: String(input["id"]), rev: 1 });
      });

      const listOp = await enqueueOutbox({
        kind: "list.create",
        entityId: "list-1",
        payload: { id: "list-1", name: "Launch" },
      });
      const tagOp = await enqueueOutbox({
        kind: "tag.create",
        entityId: "tag-1",
        payload: { tag: { id: "tag-1", name: "Work", color: null } },
      });
      const taskOp = await enqueueOutbox({
        kind: "create",
        entityId: "task-1",
        // References the queued list by its client-supplied id: the server
        // honors that id, so no remap is needed on replay.
        payload: { id: "task-1", title: "T", listId: "list-1" },
      });
      const subOp = await enqueueOutbox({
        kind: "subtask.create",
        entityId: "sub-1",
        payload: {
          taskId: "task-1",
          subtaskId: "sub-1",
          title: "Step",
          subtask: { id: "sub-1", taskId: "task-1", title: "Step", done: false },
        },
      });
      const setOp = await enqueueOutbox({
        kind: "task-tags.set",
        entityId: "task-1",
        payload: { taskId: "task-1", tagIds: ["tag-1"] },
      });

      const result = await replayOutbox();

      expect(result).toMatchObject({ replayed: 5, remaining: 0 });
      expect(order).toEqual([
        "POST /lists",
        "POST /tags",
        "create task-1",
        "POST /tasks/task-1/subtasks",
        "PUT /tasks/task-1/tags",
      ]);
      expect(createdInput).toMatchObject({ listId: "list-1" });
      expect(calls[0]?.body).toMatchObject({ id: "list-1", name: "Launch" });
      expect(calls[0]?.headers?.["Idempotency-Key"]).toBe(listOp.opId);
      expect(calls[1]?.headers?.["Idempotency-Key"]).toBe(tagOp.opId);
      expect(calls[2]?.body).toMatchObject({ id: "sub-1", title: "Step" });
      expect(calls[2]?.headers?.["Idempotency-Key"]).toBe(subOp.opId);
      expect(calls[3]?.body).toEqual({ tagIds: ["tag-1"] });
      expect(calls[3]?.headers?.["Idempotency-Key"]).toBe(setOp.opId);
      expect(taskOp.opId).toBeTruthy();
      expect(db.records.size).toBe(0);
    });

    it("replays subtask/tag updates and deletes; tags carry If-Match, subtasks do not", async () => {
      const calls = recordFetch(() => ({ rev: 6 }));
      const subUpd = await enqueueOutbox({
        kind: "subtask.update",
        entityId: "sub-1",
        payload: {
          taskId: "task-1",
          patch: { done: true },
          before: { title: "Step", done: false },
        },
      });
      const tagUpd = await enqueueOutbox({
        kind: "tag.update",
        entityId: "tag-1",
        payload: {
          patch: { name: "New" },
          rev: 4,
          before: { name: "Old", color: null },
        },
      });
      const subDel = await enqueueOutbox({
        kind: "subtask.delete",
        entityId: "sub-2",
        payload: { taskId: "task-1", before: { id: "sub-2" } },
      });
      const tagDel = await enqueueOutbox({
        kind: "tag.delete",
        entityId: "tag-2",
        payload: { rev: 5, before: { id: "tag-2", name: "Gone" } },
      });

      const result = await replayOutbox();

      expect(result).toMatchObject({ replayed: 4, remaining: 0 });
      expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
        "PATCH /subtasks/sub-1",
        "PATCH /tags/tag-1",
        "DELETE /subtasks/sub-2",
        "DELETE /tags/tag-2",
      ]);
      expect(calls[0]?.body).toEqual({ done: true });
      expect(calls[0]?.headers).not.toHaveProperty("If-Match");
      expect(calls[0]?.headers?.["Idempotency-Key"]).toBe(subUpd.opId);
      expect(calls[1]?.headers?.["If-Match"]).toBe('"rev-4"');
      expect(calls[1]?.headers?.["Idempotency-Key"]).toBe(tagUpd.opId);
      expect(calls[2]?.headers?.["Idempotency-Key"]).toBe(subDel.opId);
      expect(calls[3]?.headers?.["If-Match"]).toBe('"rev-5"');
      expect(calls[3]?.headers?.["Idempotency-Key"]).toBe(tagDel.opId);
    });

    it("stops on a list.update 412, then retryOutboxRecord re-bases on the current rev", async () => {
      let failedOnce = false;
      const calls = recordFetch((call) => {
        if (call.path === "/lists" && call.method === undefined) {
          return { lists: [{ id: "list-1", rev: 9 }] };
        }
        if (call.path === "/lists/list-1") {
          if (!failedOnce) {
            failedOnce = true;
            throw new ApiError(412, { detail: "changed elsewhere" }, "stale");
          }
          return { id: "list-1", rev: 10 };
        }
        if (call.path.endsWith("/subtasks")) return { id: "sub-1", rev: 1 };
        return {};
      });
      const listOp = await enqueueOutbox({
        kind: "list.update",
        entityId: "list-1",
        payload: {
          patch: { headerNote: "offline note" },
          rev: 1,
          before: { headerNote: null },
        },
      });
      await enqueueOutbox({
        kind: "subtask.create",
        entityId: "sub-1",
        payload: { taskId: "task-1", subtaskId: "sub-1", title: "Step" },
      });
      const stopped = await replayOutbox();
      expect(stopped).toMatchObject({
        replayed: 0,
        remaining: 2,
        conflicts: 1,
        stoppedBy: "conflict",
      });
      expect(calls).toHaveLength(1);

      const retried = await retryOutboxRecord(listOp.opId);
      expect(retried).toMatchObject({ replayed: 2, remaining: 0 });
      const patches = calls.filter(
        (call) => call.method === "PATCH" && call.path === "/lists/list-1",
      );
      expect(patches.map((call) => call.headers?.["If-Match"])).toEqual([
        '"rev-1"',
        '"rev-9"',
      ]);
      expect(db.records.size).toBe(0);
    });

    it("propagates rev from list.clear-checked to a queued list.delete", async () => {
      const calls = recordFetch((call) => {
        if (call.path.endsWith("/clear-checked")) {
          return { cleared: 2, taskIds: ["t1", "t2"], batchId: "b1", rev: 4 };
        }
        return {};
      });
      await enqueueOutbox({
        kind: "list.clear-checked",
        entityId: "list-1",
        payload: { rev: 3 },
      });
      await enqueueOutbox({
        kind: "list.delete",
        entityId: "list-1",
        payload: { rev: 3, before: { id: "list-1", name: "Launch" } },
      });

      const result = await replayOutbox();

      expect(result).toMatchObject({ replayed: 2, remaining: 0 });
      expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
        "POST /lists/list-1/clear-checked",
        "DELETE /lists/list-1",
      ]);
      expect(calls[0]?.headers?.["If-Match"]).toBe('"rev-3"');
      expect(calls[1]?.headers?.["If-Match"]).toBe('"rev-4"');
    });

    it("coalesces daily-note puts by date (latest wins, earliest beforeContent kept)", async () => {
      const calls = recordFetch(() => ({ rev: 2 }));
      const first = await enqueueOutbox({
        kind: "daily-note.put",
        entityId: "2026-07-15",
        payload: { date: "2026-07-15", content: "v1", beforeContent: "orig" },
      });
      const second = await enqueueOutbox({
        kind: "daily-note.put",
        entityId: "2026-07-15",
        payload: { date: "2026-07-15", content: "v2", beforeContent: "v1" },
      });
      await enqueueOutbox({
        kind: "daily-note.put",
        entityId: "2026-07-16",
        payload: { date: "2026-07-16", content: "other day", beforeContent: "" },
      });

      const listed = await listOutbox();
      expect(listed).toHaveLength(2);
      expect(second.opId).toBe(first.opId);
      expect(second.ord).toBe(first.ord);
      expect(listed[0]).toMatchObject({
        payload: { content: "v2", beforeContent: "orig" },
      });

      const result = await replayOutbox();
      expect(result).toMatchObject({ replayed: 2, remaining: 0 });
      expect(
        calls.map((call) => `${call.method} ${call.path}`),
      ).toEqual([
        "PUT /daily-notes/2026-07-15",
        "PUT /daily-notes/2026-07-16",
      ]);
      expect(calls[0]?.body).toEqual({ content: "v2" });
    });

    it("serializes concurrent cross-tab daily-note coalescing under the outbox lock", async () => {
      let tail: Promise<void> = Promise.resolve();
      const locks = {
        request: async <T,>(
          _name: string,
          fn: () => Promise<T>,
        ): Promise<T> => {
          const previous = tail;
          let release!: () => void;
          tail = new Promise<void>((resolve) => {
            release = resolve;
          });
          await previous;
          try {
            return await fn();
          } finally {
            release();
          }
        },
      };
      vi.stubGlobal("navigator", { onLine: true, locks });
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
      expect(second.ord).toBe(first.ord);
      const listed = await listOutbox();
      expect(listed).toHaveLength(1);
      expect(listed[0]?.payload).toMatchObject({
        content: "v2",
        beforeContent: "orig",
      });
    });

    it("stacks a daily-note put enqueued during an in-flight replay instead of rewriting the replaying op", async () => {
      await enqueueOutbox({
        kind: "daily-note.put",
        entityId: "2026-07-15",
        payload: { date: "2026-07-15", content: "v1", beforeContent: "orig" },
      });
      const bodies: Array<Record<string, unknown>> = [];
      let release: ((value: unknown) => void) | undefined;
      let signalStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      apiMocks.apiFetch
        .mockImplementationOnce(
          (_path: string, init: Record<string, unknown> = {}) =>
            new Promise((resolve) => {
              bodies.push(init["body"] as Record<string, unknown>);
              release = resolve;
              signalStarted?.();
            }),
        )
        .mockImplementation(async (_path: string, init: Record<string, unknown> = {}) => {
          bodies.push(init["body"] as Record<string, unknown>);
          return { rev: 3 };
        });

      const replayPromise = replayOutbox();
      await started;
      await enqueueOutbox({
        kind: "daily-note.put",
        entityId: "2026-07-15",
        payload: { date: "2026-07-15", content: "v2", beforeContent: "v1" },
      });
      release?.({ rev: 2 });

      const result = await replayPromise;
      expect(result).toMatchObject({ replayed: 2, remaining: 0 });
      expect(bodies).toEqual([{ content: "v1" }, { content: "v2" }]);
      expect(db.records.size).toBe(0);
    });

    it("never queues step-up/secret settings keys, and filters them again at replay", async () => {
      await expect(
        enqueueOutbox({
          kind: "settings.patch",
          entityId: "settings",
          payload: { target: "settings", patch: { hermesMode: "on" } },
        }),
      ).rejects.toThrowError(TypeError);
      await expect(
        enqueueOutbox({
          kind: "settings.patch",
          entityId: "settings",
          payload: { target: "settings", patch: { apiKey: "sk-secret" } },
        }),
      ).rejects.toThrowError(TypeError);
      await expect(
        enqueueOutbox({
          kind: "settings.patch",
          entityId: "settings",
          payload: { target: "settings", patch: { theme: { dark: true } } },
        }),
      ).rejects.toThrowError(TypeError);
      await expect(
        enqueueOutbox({
          kind: "settings.patch",
          entityId: "settings",
          payload: {
            target: "settings",
            patch: { theme: "dark", hermesGatewayUrl: "https://x" },
          },
        }),
      ).rejects.toThrowError(TypeError);
      expect(db.records.size).toBe(0);

      const calls = recordFetch(() => ({}));
      await enqueueOutbox({
        kind: "settings.patch",
        entityId: "settings",
        payload: {
          target: "settings",
          patch: { theme: "dark", defaultRemindTime: "08:30" },
        },
      });
      await enqueueOutbox({
        kind: "settings.patch",
        entityId: "me",
        payload: { target: "me", patch: { timezone: "Europe/Paris" } },
      });
      // A rogue record written bypassing enqueue (older build) is filtered
      // at replay so secret/step-up keys never reach the endpoints.
      await db.add("outbox", {
        opId: "op-rogue",
        kind: "settings.patch",
        entityId: "settings",
        payload: {
          target: "settings",
          patch: { theme: "light", hermesMode: "on", password: "hunter2" },
        },
        createdAt: new Date(Date.now() + 86_400_000).toISOString(),
        attempts: 0,
      });

      const result = await replayOutbox();
      expect(result).toMatchObject({ replayed: 3, remaining: 0 });
      expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
        "PATCH /settings",
        "PATCH /me",
        "PATCH /settings",
      ]);
      expect(calls[0]?.body).toEqual({
        theme: "dark",
        defaultRemindTime: "08:30",
      });
      expect(calls[1]?.body).toEqual({ timezone: "Europe/Paris" });
      expect(calls[2]?.body).toEqual({ theme: "light" });
    });

    it("rolls back optimistic list/subtask caches when a conflicted op is discarded", async () => {
      // Discard unblocks the queue by replaying what remains; keep that
      // replay failing (503) so the second op is still there to discard.
      apiMocks.apiFetch.mockRejectedValue(
        new ApiError(503, { detail: "down" }, "down"),
      );
      queryClient.setQueryData(["bootstrap"], {
        lists: [{ id: "list-1", name: "Launch", headerNote: "offline", rev: 1 }],
        tasks: [],
        dailyNotes: [],
        tags: [],
        taskTags: [],
        cursor: 1,
      });
      queryClient.setQueryData(["subtasks", "task-1"], []);
      try {
        const listOp = await enqueueOutbox({
          kind: "list.update",
          entityId: "list-1",
          payload: {
            patch: { headerNote: "offline" },
            rev: 1,
            before: { headerNote: null },
          },
        });
        const subOp = await enqueueOutbox({
          kind: "subtask.delete",
          entityId: "sub-1",
          payload: {
            taskId: "task-1",
            before: {
              id: "sub-1",
              taskId: "task-1",
              title: "Step",
              done: false,
            },
          },
        });

        await discardOutbox(listOp.opId);
        await discardOutbox(subOp.opId);

        const bootstrap = queryClient.getQueryData<{
          lists: Array<{ headerNote: string | null }>;
        }>(["bootstrap"]);
        expect(bootstrap?.lists[0]?.headerNote).toBeNull();
        expect(
          queryClient.getQueryData<Array<{ id: string }>>([
            "subtasks",
            "task-1",
          ]),
        ).toEqual([expect.objectContaining({ id: "sub-1", title: "Step" })]);
        expect(db.records.size).toBe(0);
      } finally {
        queryClient.clear();
      }
    });
  });
});
