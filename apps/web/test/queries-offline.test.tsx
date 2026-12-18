// @vitest-environment jsdom
/**
 * Offline fast-path for the complete/snooze mutations: when the browser
 * already knows it is offline, queue the outbox write immediately instead of
 * waiting for a network TypeError.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  enqueueOutbox: vi.fn(),
  replayOutbox: vi.fn(),
  complete: vi.fn(),
  snooze: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@/lib/outbox", () => ({
  enqueueOutbox: mocks.enqueueOutbox,
  replayOutbox: mocks.replayOutbox,
}));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    taskApi: {
      ...actual.taskApi,
      complete: mocks.complete,
      snooze: mocks.snooze,
      update: mocks.update,
    },
  };
});

vi.mock("sonner", () => {
  const toast = vi.fn();
  return {
    toast: Object.assign(toast, { success: vi.fn(), error: vi.fn() }),
  };
});

import { completedTodayTasks, todayKeyInZone } from "@/lib/format";
import { queryKeys } from "@/lib/query";
import { useCompleteTask, useSnoozeTask, useUpdateTask } from "@/lib/queries";
import { addDaysToDateKey } from "@/lib/schedule";
import { makeTask, makePage } from "./helpers.js";

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };
}

describe("offline mutation fast path", () => {
  beforeEach(() => {
    vi.stubGlobal("navigator", { onLine: false });
    mocks.enqueueOutbox.mockReset().mockResolvedValue(undefined);
    mocks.replayOutbox.mockReset().mockResolvedValue({
      replayed: 0,
      remaining: 0,
      conflicts: 0,
    });
    mocks.complete.mockReset();
    mocks.snooze.mockReset();
    mocks.update.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("queues a completion without calling the network", async () => {
    const task = makeTask({ id: "task-complete", rev: 4, title: "Water" });
    const client = new QueryClient();
    const { result } = renderHook(() => useCompleteTask(), {
      wrapper: makeWrapper(client),
    });

    let optimistic: Awaited<ReturnType<typeof result.current.mutateAsync>>;
    await act(async () => {
      optimistic = await result.current.mutateAsync({
        task,
        occurrenceKey: "2026-07-15",
      });
    });

    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.enqueueOutbox).toHaveBeenCalledWith({
      kind: "complete",
      entityId: "task-complete",
      payload: {
        rev: 4,
        occurrenceKey: "2026-07-15",
        taskTitle: "Water",
        before: { status: "open", completedAt: null },
      },
    });
    expect(optimistic!).toMatchObject({
      id: "task-complete",
      status: "done",
      pendingSync: true,
    });
    expect(optimistic!.completedAt).toEqual(expect.any(String));
  });

  it("keeps a recurring task open in the optimistic completion", async () => {
    const task = makeTask({
      id: "task-recurring",
      rev: 2,
      title: "Water plants",
      rrule: "FREQ=DAILY",
    });
    const client = new QueryClient();
    const { result } = renderHook(() => useCompleteTask(), {
      wrapper: makeWrapper(client),
    });

    let optimistic: Awaited<ReturnType<typeof result.current.mutateAsync>>;
    await act(async () => {
      optimistic = await result.current.mutateAsync({ task });
    });

    expect(mocks.enqueueOutbox).toHaveBeenCalledWith({
      kind: "complete",
      entityId: "task-recurring",
      payload: {
        rev: 2,
        occurrenceKey: undefined,
        taskTitle: "Water plants",
        before: { status: "open", completedAt: null },
      },
    });
    expect(optimistic!).toMatchObject({
      status: "open",
      pendingSync: true,
    });
  });

  it("removes a recurring task from open lists after an optimistic completion", async () => {
    const nowIso = new Date().toISOString();
    const task = makeTask({
      id: "task-recurring-list",
      title: "Daily review",
      rrule: "FREQ=DAILY",
      dueAt: nowIso,
      nextOccurrenceAt: nowIso,
      completedAt: null,
    });
    const client = new QueryClient();
    const todayKey = queryKeys.taskList({ view: "today" });
    client.setQueryData(queryKeys.bootstrap, {
      lists: [],
      tasks: [task],
      user: { id: "u1", timezone: "UTC" },
      cursor: 1,
    });
    client.setQueryData(todayKey, {
      pages: [makePage([task])],
      pageParams: [null],
    });
    const { result } = renderHook(() => useCompleteTask(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync({ task });
    });

    const page = client.getQueryData<{
      pages: Array<{ tasks: Array<{ id: string }> }>;
    }>(todayKey);
    expect(page?.pages[0]?.tasks).toEqual([]);
    const bootstrap = client.getQueryData<{
      tasks: Parameters<typeof completedTodayTasks>[0];
    }>(queryKeys.bootstrap);
    expect(completedTodayTasks(bootstrap!.tasks, "UTC")).toEqual([
      expect.objectContaining({ id: "task-recurring-list" }),
    ]);
  });

  it("hides a future recurring occurrence from open caches after offline completion", async () => {
    const futureIso = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const task = makeTask({
      id: "task-recurring-future",
      title: "Tomorrow review",
      rrule: "FREQ=DAILY",
      dueAt: futureIso,
      nextOccurrenceAt: futureIso,
      completedAt: null,
    });
    const client = new QueryClient();
    const upcomingKey = queryKeys.taskList({ view: "upcoming" });
    client.setQueryData(queryKeys.bootstrap, {
      lists: [],
      tasks: [task],
      user: { id: "u1", timezone: "UTC" },
      cursor: 1,
    });
    client.setQueryData(upcomingKey, {
      pages: [makePage([task])],
      pageParams: [null],
    });
    const { result } = renderHook(() => useCompleteTask(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync({ task });
    });

    const page = client.getQueryData<{
      pages: Array<{ tasks: Array<{ id: string }> }>;
    }>(upcomingKey);
    expect(page?.pages[0]?.tasks).toEqual([]);
    const bootstrap = client.getQueryData<{
      tasks: Array<{ id: string; completedOccurrenceKey?: string | null }>;
    }>(queryKeys.bootstrap);
    expect(bootstrap?.tasks[0]?.completedOccurrenceKey).toBe(futureIso);
  });

  it("clears stale next-occurrence fields on an offline recurring reschedule", async () => {
    const today = todayKeyInZone("UTC");
    const tomorrow = addDaysToDateKey(today, 1);
    const task = makeTask({
      id: "task-recurring-move",
      title: "Weekly reset",
      allDay: true,
      dueDate: today,
      rrule: "FREQ=WEEKLY",
      dtstartLocal: today,
      nextOccurrenceLocal: today,
      nextOccurrenceAt: "2026-12-01T00:00:00.000Z",
    });
    const client = new QueryClient();
    const todayKey = queryKeys.taskList({ view: "today" });
    const upcomingKey = queryKeys.taskList({ view: "upcoming" });
    client.setQueryData(queryKeys.bootstrap, {
      lists: [],
      tasks: [task],
      user: { id: "u1", timezone: "UTC" },
      cursor: 1,
    });
    client.setQueryData(todayKey, {
      pages: [makePage([task])],
      pageParams: [null],
    });
    client.setQueryData(upcomingKey, {
      pages: [makePage([])],
      pageParams: [null],
    });
    const { result } = renderHook(() => useUpdateTask(), {
      wrapper: makeWrapper(client),
    });

    let optimistic: Awaited<ReturnType<typeof result.current.mutateAsync>>;
    await act(async () => {
      optimistic = await result.current.mutateAsync({
        task,
        patch: {
          dueAt: null,
          dueDate: tomorrow,
          allDay: true,
          rrule: "RRULE:FREQ=WEEKLY",
          dtstartLocal: tomorrow,
        },
      });
    });

    expect(optimistic!).toMatchObject({
      dueDate: tomorrow,
      nextOccurrenceAt: null,
      nextOccurrenceLocal: null,
      pendingSync: true,
    });
    const todayPage = client.getQueryData<{
      pages: Array<{ tasks: Array<{ id: string }> }>;
    }>(todayKey);
    const upcomingPage = client.getQueryData<{
      pages: Array<{ tasks: Array<{ id: string }> }>;
    }>(upcomingKey);
    expect(todayPage?.pages[0]?.tasks).toEqual([]);
    expect(upcomingPage?.pages[0]?.tasks.map((entry) => entry.id)).toEqual([
      "task-recurring-move",
    ]);
    const enqueued = mocks.enqueueOutbox.mock.calls.at(-1)?.[0] as {
      payload: { patch: Record<string, unknown> };
    };
    expect(enqueued.payload.patch).not.toHaveProperty("nextOccurrenceAt");
  });

  it("sends timezone null when an update converts a task to all-day", async () => {
    const task = makeTask({
      id: "task-all-day-update",
      title: "Timed task",
      allDay: false,
      dueAt: "2026-12-01T14:00:00.000Z",
      timezone: "America/New_York",
    });
    vi.stubGlobal("navigator", { onLine: true });
    mocks.update.mockResolvedValueOnce({
      ...task,
      allDay: true,
      dueDate: "2026-12-01",
      dueAt: null,
      timezone: null,
    });
    const client = new QueryClient();
    const { result } = renderHook(() => useUpdateTask(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync({
        task,
        patch: {
          dueAt: null,
          dueDate: "2026-12-01",
          allDay: true,
          rrule: null,
          dtstartLocal: null,
        },
      });
    });

    expect(mocks.update).toHaveBeenCalledWith(task, {
      dueAt: null,
      dueDate: "2026-12-01",
      allDay: true,
      rrule: null,
      dtstartLocal: null,
      timezone: null,
    });
  });

  it("queues an all-day update timezone reset offline", async () => {
    const task = makeTask({
      id: "task-all-day-queued",
      title: "Timed task",
      allDay: false,
      dueAt: "2026-12-01T14:00:00.000Z",
      timezone: "America/New_York",
    });
    const client = new QueryClient();
    const { result } = renderHook(() => useUpdateTask(), {
      wrapper: makeWrapper(client),
    });

    let optimistic: Awaited<ReturnType<typeof result.current.mutateAsync>>;
    await act(async () => {
      optimistic = await result.current.mutateAsync({
        task,
        patch: {
          dueAt: null,
          dueDate: "2026-12-01",
          allDay: true,
          rrule: null,
          dtstartLocal: null,
        },
      });
    });

    expect(optimistic!.timezone).toBeNull();
    const enqueued = mocks.enqueueOutbox.mock.calls.at(-1)?.[0] as {
      payload: { patch: Record<string, unknown> };
    };
    expect(enqueued.payload.patch.timezone).toBeNull();
  });

  it("queues a snooze without calling the network", async () => {
    const task = makeTask({ id: "task-snooze", rev: 6, title: "Stretch" });
    const client = new QueryClient();
    const { result } = renderHook(() => useSnoozeTask(), {
      wrapper: makeWrapper(client),
    });

    let optimistic: Awaited<ReturnType<typeof result.current.mutateAsync>>;
    await act(async () => {
      optimistic = await result.current.mutateAsync({
        task,
        until: "2026-07-15T09:00:00.000Z",
      });
    });

    expect(mocks.snooze).not.toHaveBeenCalled();
    expect(mocks.enqueueOutbox).toHaveBeenCalledWith({
      kind: "snooze",
      entityId: "task-snooze",
      payload: {
        rev: 6,
        until: "2026-07-15T09:00:00.000Z",
        taskTitle: "Stretch",
        before: { snoozedUntil: null },
      },
    });
    expect(optimistic!).toMatchObject({
      id: "task-snooze",
      snoozedUntil: "2026-07-15T09:00:00.000Z",
      pendingSync: true,
    });
  });

  it("kicks an outbox replay after an online network TypeError fallback", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    const task = makeTask({ id: "task-offline-fallback", rev: 2, title: "Pay" });
    mocks.complete.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const client = new QueryClient();
    const { result } = renderHook(() => useCompleteTask(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync({ task });
    });

    expect(mocks.complete).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueOutbox).toHaveBeenCalledTimes(1);
    expect(mocks.replayOutbox).toHaveBeenCalledTimes(1);
  });
});
