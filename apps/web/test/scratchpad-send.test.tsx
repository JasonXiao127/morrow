// @vitest-environment jsdom
/**
 * "Send to today's scratchpad" must compose from the freshest cached note
 * and revision inside the shared daily-note lock (so an unmount autosave
 * flush cannot be overwritten by a render-time snapshot), and its task-
 * delete failure compensation must CAS against the revision it wrote so a
 * later edit on another tab/device is never erased.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  get: vi.fn(),
  remove: vi.fn(),
  request: vi.fn(
    (_name: string, fn: () => Promise<unknown>) => fn(),
  ),
}));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    dailyNotesApi: {
      ...actual.dailyNotesApi,
      save: mocks.save,
      get: mocks.get,
    },
    taskApi: { ...actual.taskApi, remove: mocks.remove },
  };
});

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

import { ApiError } from "@/api";
import { useSendTaskToScratchpad } from "@/lib/queries";
import { queryKeys } from "@/lib/query";
import { clearUndo } from "@/lib/undo";
import { makeTask } from "./helpers.js";

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

beforeEach(() => {
  localStorage.clear();
  clearUndo();
  mocks.save.mockReset();
  mocks.get.mockReset();
  mocks.remove.mockReset();
  mocks.request.mockClear();
  vi.stubGlobal("navigator", {
    onLine: true,
    locks: { request: mocks.request },
  });
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
    clear: () => undefined,
    key: () => null,
    length: 0,
  });
});

afterEach(() => {
  clearUndo();
  vi.unstubAllGlobals();
});

describe("useSendTaskToScratchpad concurrency", () => {
  it("reads the latest cached content/rev under the lock instead of the stale input snapshot", async () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.bootstrap, {
      user: { id: "u1", timezone: "UTC" },
      lists: [],
      tasks: [makeTask({ id: "t1", title: "Buy milk" })],
      dailyNotes: [
        { date: "2026-12-06", content: "hello world", rev: 4 },
      ],
    });
    mocks.save.mockResolvedValue({
      date: "2026-12-06",
      content: "hello world\n- Buy milk",
      rev: 5,
      updatedAt: null,
    });
    mocks.remove.mockResolvedValue(undefined);
    const { result } = renderHook(() => useSendTaskToScratchpad(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync({
        task: makeTask({ id: "t1", title: "Buy milk" }),
        date: "2026-12-06",
        existing: "hello",
      });
    });

    expect(mocks.request.mock.calls[0]?.[0]).toBe(
      "morrow-daily-note:2026-12-06",
    );
    expect(mocks.save).toHaveBeenCalledWith(
      "2026-12-06",
      "hello world\n- Buy milk",
      undefined,
      4,
    );
    expect(mocks.remove).toHaveBeenCalledTimes(1);
  });

  it("compensates only against the revision it wrote when archiving fails", async () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.bootstrap, {
      user: { id: "u1", timezone: "UTC" },
      lists: [],
      tasks: [],
      dailyNotes: [{ date: "2026-12-06", content: "hello", rev: 2 }],
    });
    mocks.save
      .mockResolvedValueOnce({
        date: "2026-12-06",
        content: "hello\n- Buy milk",
        rev: 3,
        updatedAt: null,
      })
      .mockRejectedValueOnce(new Error("412 stale"));
    mocks.remove.mockRejectedValueOnce(new Error("delete failed"));
    const { result } = renderHook(() => useSendTaskToScratchpad(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await expect(
        result.current.mutateAsync({
          task: makeTask({ id: "t1", title: "Buy milk" }),
          date: "2026-12-06",
          existing: "stale",
        }),
      ).rejects.toThrow("delete failed");
    });

    expect(mocks.save).toHaveBeenCalledTimes(2);
    expect(mocks.save.mock.calls[1]).toEqual([
      "2026-12-06",
      "hello",
      undefined,
      3,
    ]);
  });

  it("refreshes the note and retries once when a stale 412 rejects the save", async () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.bootstrap, {
      user: { id: "u1", timezone: "UTC" },
      lists: [],
      tasks: [makeTask({ id: "t1", title: "Buy milk" })],
      dailyNotes: [{ date: "2026-12-06", content: "hello", rev: 2 }],
    });
    mocks.save
      .mockRejectedValueOnce(
        new ApiError(
          412,
          { code: "stale_revision", detail: "Stale revision." },
          "stale",
        ),
      )
      .mockResolvedValueOnce({
        date: "2026-12-06",
        content: "fresh from other tab\n- Buy milk",
        rev: 6,
        updatedAt: null,
      });
    mocks.get.mockResolvedValue({
      date: "2026-12-06",
      content: "fresh from other tab",
      rev: 5,
      updatedAt: null,
    });
    mocks.remove.mockResolvedValue(undefined);
    const { result } = renderHook(() => useSendTaskToScratchpad(), {
      wrapper: makeWrapper(client),
    });

    let outcome: { content: string } | undefined;
    await act(async () => {
      outcome = await result.current.mutateAsync({
        task: makeTask({ id: "t1", title: "Buy milk" }),
        date: "2026-12-06",
        existing: "hello",
      });
    });

    expect(mocks.save).toHaveBeenNthCalledWith(
      1,
      "2026-12-06",
      "hello\n- Buy milk",
      undefined,
      2,
    );
    expect(mocks.get).toHaveBeenCalledWith("2026-12-06");
    expect(mocks.save).toHaveBeenNthCalledWith(
      2,
      "2026-12-06",
      "fresh from other tab\n- Buy milk",
      undefined,
      5,
    );
    expect(outcome?.content).toBe("fresh from other tab\n- Buy milk");
    expect(mocks.remove).toHaveBeenCalledTimes(1);
  });
});
