// @vitest-environment jsdom
/**
 * End-to-end offline probe for outbox v3 (jsdom stand-in for a 390px
 * browser pass; no live server/Docker in this environment): real hooks +
 * real outbox queue over an in-memory IDB, with only the network layer
 * mocked. Offline subtask create + list create + daily note edit must grow
 * the queue (the count OfflineBanner renders), then drain in FIFO order
 * on reconnect with matching server calls. Offline undo of the queued
 * subtask create must leave nothing to replay.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxRecord } from "@/lib/idb";

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  subtaskCreate: vi.fn(),
  listCreate: vi.fn(),
  dailySave: vi.fn(),
}));

/** Minimal v3-shaped FakeDb (same emulation as outbox.test.ts). */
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
            direction === "prev" ? ordered[ordered.length - 1] : ordered[0];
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

const idbMocks = vi.hoisted(() => ({ db: null as FakeDb | null }));
vi.mock("@/lib/idb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/idb")>();
  return {
    ...actual,
    getDb: async () => idbMocks.db,
  };
});

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    apiFetch: mocks.apiFetch,
    subtaskApi: { ...actual.subtaskApi, create: mocks.subtaskCreate },
    listApi: { ...actual.listApi, create: mocks.listCreate },
    dailyNotesApi: { ...actual.dailyNotesApi, save: mocks.dailySave },
  };
});

vi.mock("sonner", () => {
  const toast = vi.fn();
  return {
    toast: Object.assign(toast, { success: vi.fn(), error: vi.fn() }),
  };
});

import {
  useCreateList,
  useSaveDailyNote,
} from "@/lib/queries";
import { useSubtaskMutations } from "@/lib/product";
import { queryClient as singletonClient, queryKeys } from "@/lib/query";
import {
  enqueueOutbox,
  getOutboxCount,
  listOutbox,
  outboxIsReplaying,
  replayOutbox,
  stopOutboxBackoffRetry,
} from "@/lib/outbox";
import { clearUndo, pushPendingUndo, undoLast } from "@/lib/undo";

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };
}

interface ServerCall {
  path: string;
  method?: string;
  body?: Record<string, unknown>;
}

describe("outbox v3 offline probe (real queue, mocked network)", () => {
  let client: QueryClient;
  let serverCalls: ServerCall[];

  beforeEach(() => {
    idbMocks.db = new FakeDb();
    serverCalls = [];
    client = new QueryClient();
    client.setQueryData(queryKeys.bootstrap, {
      user: { id: "u1", timezone: "UTC" },
      settings: {},
      lists: [],
      tasks: [],
      dailyNotes: [{ date: "2026-07-15", content: "before", rev: 1 }],
      tags: [],
      taskTags: [],
      cursor: 1,
    });
    client.setQueryData(["subtasks", "task-1"], []);
    mocks.apiFetch.mockReset().mockImplementation(
      async (path: string, init: Record<string, unknown> = {}) => {
        const body = init["body"] as Record<string, unknown> | undefined;
        serverCalls.push({ path, method: init["method"] as string, body });
        if (path === "/lists") return { ...(body ?? {}), rev: 1 };
        if (path.endsWith("/subtasks")) return { ...(body ?? {}), rev: 1 };
        if (path === "/tasks/task-1" && !init["method"]) {
          return { id: "task-1", title: "Task", status: "open", rev: 2 };
        }
        if (path.startsWith("/daily-notes/")) {
          return { date: "2026-07-15", content: body?.["content"], rev: 2 };
        }
        return {};
      },
    );
    // Direct online calls must never happen while the probe is offline.
    mocks.subtaskCreate.mockReset().mockRejectedValue(new TypeError("offline"));
    mocks.listCreate.mockReset().mockRejectedValue(new TypeError("offline"));
    mocks.dailySave.mockReset().mockRejectedValue(new TypeError("offline"));
    clearUndo();
    singletonClient.clear();
    vi.stubGlobal("navigator", { onLine: false });
  });

  afterEach(() => {
    stopOutboxBackoffRetry();
    clearUndo();
    singletonClient.clear();
    vi.unstubAllGlobals();
  });

  function renderProbeHooks() {
    return renderHook(
      () => ({
        subtasks: useSubtaskMutations("task-1"),
        createList: useCreateList(),
        saveDaily: useSaveDailyNote(),
      }),
      { wrapper: makeWrapper(client) },
    );
  }

  it("queues offline edits, then drains them in order on reconnect", async () => {
    const { result } = renderProbeHooks();

    let subtaskId = "";
    await act(async () => {
      const created = await result.current.subtasks.create.mutateAsync(
        "Offline step",
      );
      subtaskId = created.id;
      await result.current.createList.mutateAsync({
        id: "11111111-1111-7111-8111-111111111111",
        name: "Offline list",
      });
      await result.current.saveDaily.mutateAsync({
        date: "2026-07-15",
        content: "offline daily text",
      });
    });

    // OfflineBanner count = queued ops on this device.
    await expect(getOutboxCount()).resolves.toBe(3);
    expect((await listOutbox()).map((record) => record.kind)).toEqual([
      "subtask.create",
      "list.create",
      "daily-note.put",
    ]);
    expect(serverCalls).toEqual([]);
    expect(mocks.subtaskCreate).not.toHaveBeenCalled();
    expect(mocks.listCreate).not.toHaveBeenCalled();
    expect(mocks.dailySave).not.toHaveBeenCalled();

    vi.stubGlobal("navigator", { onLine: true });
    const drained = await replayOutbox();

    expect(drained).toMatchObject({ replayed: 3, remaining: 0 });
    expect(serverCalls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /tasks/task-1/subtasks",
      "POST /lists",
      "PUT /daily-notes/2026-07-15",
    ]);
    expect(serverCalls[0]?.body).toMatchObject({
      id: subtaskId,
      title: "Offline step",
    });
    expect(serverCalls[1]?.body).toMatchObject({
      id: "11111111-1111-7111-8111-111111111111",
      name: "Offline list",
    });
    expect(serverCalls[2]?.body).toEqual({ content: "offline daily text" });
    await expect(getOutboxCount()).resolves.toBe(0);
  });

  it("offline undo of a queued subtask create leaves nothing to replay", async () => {
    const { result } = renderProbeHooks();
    let subtaskId = "";
    await act(async () => {
      const created =
        await result.current.subtasks.create.mutateAsync("Undo me");
      subtaskId = created.id;
      await result.current.saveDaily.mutateAsync({
        date: "2026-07-15",
        content: "kept daily",
      });
    });
    await expect(getOutboxCount()).resolves.toBe(2);

    // The app singleton is the client undo patches (hooks in prod share it).
    singletonClient.setQueryData(["subtasks", "task-1"], [
      {
        id: subtaskId,
        taskId: "task-1",
        title: "Undo me",
        done: false,
        pendingSync: true,
      },
    ]);

    // Undo is LIFO: the first undo cancels the daily-note put (top of
    // stack), the second cancels the subtask create.
    await act(async () => {
      await expect(undoLast()).resolves.toBe(true);
    });
    await expect(getOutboxCount()).resolves.toBe(1);
    await act(async () => {
      await expect(undoLast()).resolves.toBe(true);
    });

    expect(singletonClient.getQueryData(["subtasks", "task-1"])).toEqual([]);
    await expect(getOutboxCount()).resolves.toBe(0);

    vi.stubGlobal("navigator", { onLine: true });
    const drained = await replayOutbox();
    expect(drained).toMatchObject({ replayed: 0, remaining: 0 });
    // Neither change ever reached the server.
    expect(serverCalls).toEqual([]);
    await expect(getOutboxCount()).resolves.toBe(0);
  });

  it("undo during an in-flight replay that applies the op uses the FIFO inverse, not cancel+rollback", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    singletonClient.setQueryData(["bootstrap"], {
      user: { id: "u1" },
      settings: {},
      lists: [],
      tasks: [{ id: "task-1", title: "Task", status: "done", rev: 1 }],
      dailyNotes: [],
      tags: [],
      taskTags: [],
    });
    const source = await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: {
        rev: 1,
        occurrenceKey: "2026-07-15",
        taskTitle: "Task",
        before: { status: "open" },
      },
    });
    pushPendingUndo(
      "Completed task",
      {
        kind: "update",
        entityId: "task-1",
        payload: { rev: 1, patch: { status: "open" } },
      },
      source.opId,
    );

    // Hold the complete replay in flight, then undo underneath it.
    let release: ((value: unknown) => void) | undefined;
    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    mocks.apiFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
          signalStarted?.();
        }),
    );
    const replayPromise = replayOutbox();
    await started;
    expect(outboxIsReplaying()).toBe(true);

    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    let undoDone = false;
    try {
      const undoPromise = undoLast();
      undoPromise.then(
        () => {
          undoDone = true;
        },
        () => {
          undoDone = true;
        },
      );
      // Advance to the next scheduled timer rather than hardcoding the poll
      // interval: fake-timer microtasks let undo reach its settle poll while
      // the replay is held, and the poll must keep waiting.
      await vi.advanceTimersToNextTimerAsync();
      expect(undoDone).toBe(false);

      release?.({ rev: 2 });
      // Drive timers/microtasks until undo settles; no fixed poll count.
      // 50 is only a safety cap against an endless loop, not the expected
      // number of poll turns (normal completion takes 1-2 turns).
      for (let turn = 0; turn < 50 && !undoDone; turn += 1) {
        await vi.advanceTimersToNextTimerAsync();
      }
      expect(undoDone).toBe(true);
      await expect(undoPromise).resolves.toBe(true);
    } finally {
      stopOutboxBackoffRetry();
      vi.useRealTimers();
    }
    await replayPromise;
    // Drain the inverse undo enqueued after the source applied.
    await replayOutbox();
    await expect(getOutboxCount()).resolves.toBe(0);
    // The held complete reached the network once; undo then enqueued the
    // FIFO inverse (PATCH) instead of cancelling + rolling back locally. The
    // inverse dropped its stale parked rev, so replay reads the current task
    // revision before PATCHing.
    expect(
      mocks.apiFetch.mock.calls.map(
        (call) =>
          `${String((call[1] as { method?: string } | undefined)?.method ?? "GET")} ${String(call[0])}`,
      ),
    ).toEqual([
      "POST /tasks/task-1/complete",
      "GET /tasks/task-1",
      "PATCH /tasks/task-1",
    ]);
    expect(serverCalls.map((call) => `${call.method ?? "GET"} ${call.path}`)).toEqual([
      "GET /tasks/task-1",
      "PATCH /tasks/task-1",
    ]);
  });

  it("undo during an in-flight replay that leaves the op queued still cancels it in place", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    const source = await enqueueOutbox({
      kind: "complete",
      entityId: "task-1",
      payload: {
        rev: 1,
        occurrenceKey: "2026-07-15",
        taskTitle: "Task",
        before: { status: "open" },
      },
    });
    pushPendingUndo(
      "Completed task",
      {
        kind: "update",
        entityId: "task-1",
        payload: { rev: 1, patch: { status: "open" } },
      },
      source.opId,
    );

    let rejectFetch: ((error: unknown) => void) | undefined;
    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    mocks.apiFetch.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFetch = reject;
          signalStarted?.();
        }),
    );
    const replayPromise = replayOutbox();
    await started;
    expect(outboxIsReplaying()).toBe(true);

    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    let undoDone = false;
    try {
      const undoPromise = undoLast();
      undoPromise.then(
        () => {
          undoDone = true;
        },
        () => {
          undoDone = true;
        },
      );
      // Advance to the next scheduled timer rather than hardcoding the poll
      // interval: fake-timer microtasks let undo reach its settle poll while
      // the replay is held.
      await vi.advanceTimersToNextTimerAsync();
      expect(undoDone).toBe(false);

      // Replay fails offline and stops with the op still queued; undo then
      // re-reads, finds it queued with no dependents, and cancels in place.
      rejectFetch?.(new TypeError("Failed to fetch"));
      // Safety-capped timer drive (normal completion takes 1-2 turns).
      for (let turn = 0; turn < 50 && !undoDone; turn += 1) {
        await vi.advanceTimersToNextTimerAsync();
      }
      expect(undoDone).toBe(true);
      await expect(undoPromise).resolves.toBe(true);
    } finally {
      stopOutboxBackoffRetry();
      vi.useRealTimers();
    }
    await expect(replayPromise).resolves.toMatchObject({ stoppedBy: "offline" });
    await expect(getOutboxCount()).resolves.toBe(0);
    // Only the failed complete attempt reached the network layer; no inverse.
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
  });
});
