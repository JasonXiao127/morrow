import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { api } from "@/api";
import { MemoryStorage, fakeWindow } from "./helpers.js";
import { peekUndo, pushUndo } from "@/lib/undo";
import {
  getActiveHermesAsk,
  resetActiveHermesAsk,
  startActiveHermesAsk,
} from "@/lib/hermes-active";
import {
  HERMES_THREAD_STORAGE_KEY,
  saveHermesThread,
} from "@/lib/hermes-thread";
import {
  readWorkspaceStamp,
  writeWorkspaceStamp,
} from "@/lib/workspace-state";
import { reconcileWorkspaceState } from "@/lib/workspace-sync";

const storageMocks = vi.hoisted(() => ({
  clearLocalTaskState: vi.fn(),
}));

vi.mock("@/lib/storage", () => ({
  clearLocalTaskState: storageMocks.clearLocalTaskState,
}));

describe("workspace reconciliation", () => {
  let storage: MemoryStorage;

  beforeEach(() => {
    storage = new MemoryStorage();
    storageMocks.clearLocalTaskState.mockReset();
    storageMocks.clearLocalTaskState.mockResolvedValue(undefined);
  });

  afterEach(() => {
    resetActiveHermesAsk();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("adopts a first-run stamp without clearing local state", async () => {
    vi.spyOn(api, "workspaceState").mockResolvedValue({
      user: { id: "user-1" },
      workspaceEpoch: 3,
    });

    await expect(reconcileWorkspaceState(storage)).resolves.toBe(false);
    expect(storageMocks.clearLocalTaskState).not.toHaveBeenCalled();
    expect(readWorkspaceStamp(storage)).toEqual({
      userId: "user-1",
      epoch: 3,
    });
  });

  it("keeps state for the same owner and epoch", async () => {
    writeWorkspaceStamp({ userId: "user-1", epoch: 3 }, storage);
    vi.spyOn(api, "workspaceState").mockResolvedValue({
      user: { id: "user-1" },
      workspaceEpoch: 3,
    });

    await expect(reconcileWorkspaceState(storage)).resolves.toBe(false);
    expect(storageMocks.clearLocalTaskState).not.toHaveBeenCalled();
  });

  it("clears queued state when the workspace epoch changes", async () => {
    writeWorkspaceStamp({ userId: "user-1", epoch: 2 }, storage);
    vi.spyOn(api, "workspaceState").mockResolvedValue({
      user: { id: "user-1" },
      workspaceEpoch: 3,
    });

    await expect(reconcileWorkspaceState(storage)).resolves.toBe(true);
    expect(storageMocks.clearLocalTaskState).toHaveBeenCalledTimes(1);
    expect(readWorkspaceStamp(storage)).toEqual({
      userId: "user-1",
      epoch: 3,
    });
  });

  it("clears the persisted undo stack on workspace reset", async () => {
    const win = fakeWindow();
    vi.stubGlobal("window", win);
    try {
      pushUndo({ label: "pre-reset action", activityId: 7 });
      expect(peekUndo()).toMatchObject({ label: "pre-reset action" });
      writeWorkspaceStamp({ userId: "user-1", epoch: 2 }, storage);
      vi.spyOn(api, "workspaceState").mockResolvedValue({
        user: { id: "user-1" },
        workspaceEpoch: 3,
      });

      await expect(reconcileWorkspaceState(storage)).resolves.toBe(true);
      expect(peekUndo()).toBeUndefined();
      expect(win.sessionStorage.getItem("morrow.undo.v1")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("clears the persisted Hermes session thread on workspace reset", async () => {
    const win = fakeWindow();
    vi.stubGlobal("window", win);
    try {
      saveHermesThread(
        "user-1",
        {
          turns: [
            { role: "user", text: "pre-reset question" },
            { role: "assistant", text: "pre-reset answer" },
          ],
          exchange: null,
        },
        win.sessionStorage,
      );
      expect(win.sessionStorage.getItem(HERMES_THREAD_STORAGE_KEY)).not.toBeNull();
      writeWorkspaceStamp({ userId: "user-1", epoch: 2 }, storage);
      vi.spyOn(api, "workspaceState").mockResolvedValue({
        user: { id: "user-1" },
        workspaceEpoch: 3,
      });

      await expect(reconcileWorkspaceState(storage)).resolves.toBe(true);
      expect(win.sessionStorage.getItem(HERMES_THREAD_STORAGE_KEY)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("aborts an in-flight Hermes ask on workspace reset so a late reply cannot resurrect the thread", async () => {
    const win = fakeWindow();
    vi.stubGlobal("window", win);
    const deferred: {
      resolve: ((response: Response) => void) | null;
      signal: AbortSignal | null;
    } = { resolve: null, signal: null };
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        deferred.signal = init?.signal ?? null;
        return new Promise<Response>((resolve) => {
          deferred.resolve = resolve;
        });
      }),
    );
    try {
      const queryClient = new QueryClient();
      startActiveHermesAsk({
        ownerUserId: "user-1",
        input: {
          prompt: "pre-reset in-flight ask",
          context: { activeView: "today" },
        },
        priorTurns: [],
        queryClient,
      });
      expect(getActiveHermesAsk()).not.toBeNull();
      writeWorkspaceStamp({ userId: "user-1", epoch: 2 }, storage);
      vi.spyOn(api, "workspaceState").mockResolvedValue({
        user: { id: "user-1" },
        workspaceEpoch: 3,
      });

      await expect(reconcileWorkspaceState(storage)).resolves.toBe(true);
      expect(getActiveHermesAsk()).toBeNull();
      expect(deferred.signal?.aborted).toBe(true);

      deferred.resolve?.(
        new Response(
          JSON.stringify({
            reply: "stale late reply",
            proposal: null,
            mode: "direct_llm",
            persisted: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(win.sessionStorage.getItem(HERMES_THREAD_STORAGE_KEY)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("clears queued state when the owner changes", async () => {
    writeWorkspaceStamp({ userId: "user-1", epoch: 3 }, storage);
    vi.spyOn(api, "workspaceState").mockResolvedValue({
      user: { id: "user-2" },
      workspaceEpoch: 3,
    });

    await expect(reconcileWorkspaceState(storage)).resolves.toBe(true);
    expect(storageMocks.clearLocalTaskState).toHaveBeenCalledTimes(1);
    expect(readWorkspaceStamp(storage)).toEqual({
      userId: "user-2",
      epoch: 3,
    });
  });

  it("leaves the old stamp when the purge fails so the next launch retries", async () => {
    writeWorkspaceStamp({ userId: "user-1", epoch: 2 }, storage);
    vi.spyOn(api, "workspaceState").mockResolvedValue({
      user: { id: "user-1" },
      workspaceEpoch: 3,
    });
    storageMocks.clearLocalTaskState.mockRejectedValueOnce(
      new Error("database blocked"),
    );

    await expect(reconcileWorkspaceState(storage)).resolves.toBe(false);
    expect(readWorkspaceStamp(storage)).toEqual({
      userId: "user-1",
      epoch: 2,
    });
  });

  it("does not clear anything when the probe fails", async () => {
    writeWorkspaceStamp({ userId: "user-1", epoch: 2 }, storage);
    vi.spyOn(api, "workspaceState").mockRejectedValue(new Error("offline"));

    await expect(reconcileWorkspaceState(storage)).resolves.toBe(false);
    expect(storageMocks.clearLocalTaskState).not.toHaveBeenCalled();
    expect(readWorkspaceStamp(storage)).toEqual({
      userId: "user-1",
      epoch: 2,
    });
  });
});
