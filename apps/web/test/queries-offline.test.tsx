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
  complete: vi.fn(),
  snooze: vi.fn(),
}));

vi.mock("@/lib/outbox", () => ({ enqueueOutbox: mocks.enqueueOutbox }));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    taskApi: {
      ...actual.taskApi,
      complete: mocks.complete,
      snooze: mocks.snooze,
    },
  };
});

vi.mock("sonner", () => {
  const toast = vi.fn();
  return {
    toast: Object.assign(toast, { success: vi.fn(), error: vi.fn() }),
  };
});

import { useCompleteTask, useSnoozeTask } from "@/lib/queries";
import { makeTask } from "./helpers.js";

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
    mocks.enqueueOutbox.mockResolvedValue(undefined);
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
});
