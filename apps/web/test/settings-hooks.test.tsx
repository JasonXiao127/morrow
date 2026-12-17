// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PushStatus } from "@/lib/push";

const mocks = vi.hoisted(() => ({
  endSession: vi.fn(async (): Promise<void> => {}),
  stepUp: vi.fn(async () => ({ ok: true })),
  backupRuns: vi.fn(
    async (): Promise<{
      runs: Array<{
        id: string;
        name: string;
        createdAt: string;
        status: string;
      }>;
    }> => ({ runs: [] }),
  ),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  endSession: mocks.endSession,
}));

vi.mock("@/lib/queries", () => ({
  useUpdateAccountTimezone: () => ({
    mutateAsync: vi.fn(async () => undefined),
    mutate: vi.fn(),
    isPending: false,
  }),
  useUpdateSettings: () => ({
    mutateAsync: vi.fn(async () => undefined),
  }),
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    warning: vi.fn(),
  }),
}));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    authApi: {
      ...actual.authApi,
      stepUp: mocks.stepUp,
    },
    backupApi: {
      ...actual.backupApi,
      runs: mocks.backupRuns,
    },
  };
});

import { useSettingsAccount } from "@/components/settings/useSettingsAccount";
import { useSettingsBackup } from "@/components/settings/useSettingsBackup";
import { useSettingsPushActions } from "@/components/settings/useSettingsPushActions";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  delete (URL as { createObjectURL?: unknown }).createObjectURL;
  delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL;
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Settings hook lifecycle guards", () => {
  it("guards double sign-out and does not reset unsaved settings on an unrelated refetch", async () => {
    const pending = deferred<void>();
    mocks.endSession.mockImplementationOnce(() => pending.promise);
    const updateSettings = {
      mutateAsync: vi.fn(async () => undefined),
    } as never;
    const baseProps = {
      settings: { weekStartsOn: 0, defaultRemindTime: "09:00" },
      user: { timezone: "UTC" },
      detected: "UTC",
      updateSettings,
      navigate: vi.fn(),
    } as never;
    const { result, rerender } = renderHook(
      (props) => useSettingsAccount(props),
      { initialProps: baseProps },
    );

    act(() => {
      result.current.setWeekStartsOn(1);
    });
    expect(result.current.weekStartsOn).toBe(1);
    rerender({
      ...(baseProps as object),
      settings: { weekStartsOn: 0, defaultRemindTime: "09:00" },
    } as never);
    expect(result.current.weekStartsOn).toBe(1);

    let first: Promise<void>;
    let second: Promise<void>;
    act(() => {
      first = result.current.signOut();
      second = result.current.signOut();
    });
    expect(mocks.endSession).toHaveBeenCalledTimes(1);
    await act(async () => {
      pending.resolve();
      await Promise.all([first!, second!]);
    });
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Signed out.");

    rerender({
      ...(baseProps as object),
      settings: { weekStartsOn: 0, defaultRemindTime: "10:30" },
    } as never);
    expect(result.current.weekStartsOn).toBe(1);
    expect(result.current.defaultRemindTime).toBe("10:30");
  });

  it("updates only the saved settings field whose value changed", () => {
    const baseProps = {
      settings: { weekStartsOn: 0, defaultRemindTime: "09:00" },
      user: { timezone: "UTC" },
      detected: "UTC",
      updateSettings: { mutateAsync: vi.fn() } as never,
      navigate: vi.fn(),
    } as never;
    const { result, rerender } = renderHook(
      (props) => useSettingsAccount(props),
      { initialProps: baseProps },
    );
    act(() => {
      result.current.setDefaultRemindTime("18:00");
    });
    rerender({
      ...(baseProps as object),
      settings: { weekStartsOn: 1, defaultRemindTime: "09:00" },
    } as never);
    expect(result.current.weekStartsOn).toBe(1);
    expect(result.current.defaultRemindTime).toBe("18:00");
  });

  it("ignores a stale backup-runs response after the section changes", async () => {
    const first = deferred<{
      runs: Array<{
        id: string;
        name: string;
        createdAt: string;
        status: string;
      }>;
    }>();
    const second = deferred<{
      runs: Array<{
        id: string;
        name: string;
        createdAt: string;
        status: string;
      }>;
    }>();
    mocks.backupRuns
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const queryClient = {
      invalidateQueries: vi.fn(async () => undefined),
    } as never;
    const { result, rerender } = renderHook(
      ({ section }: { section: "backup" | "devices" }) =>
        useSettingsBackup({ isOwner: true, section, queryClient }),
      { initialProps: { section: "backup" as "backup" | "devices" } },
    );
    expect(mocks.backupRuns).toHaveBeenCalledTimes(1);
    rerender({ section: "devices" });
    expect(result.current.backupRunsPending).toBe(false);
    rerender({ section: "backup" });
    expect(mocks.backupRuns).toHaveBeenCalledTimes(2);
    await act(async () => {
      second.resolve({
        runs: [
          {
            id: "new",
            name: "new.json",
            createdAt: "2026-12-17T00:00:00.000Z",
            status: "ok",
          },
        ],
      });
    });
    await waitFor(() =>
      expect(result.current.backupRuns.map((run) => run.id)).toEqual(["new"]),
    );
    await act(async () => {
      first.resolve({
        runs: [
          {
            id: "old",
            name: "old.json",
            createdAt: "2026-12-16T00:00:00.000Z",
            status: "ok",
          },
        ],
      });
    });
    expect(result.current.backupRuns.map((run) => run.id)).toEqual(["new"]);
  });

  it("prevents overlapping backup downloads", async () => {
    const pending = deferred<{ ok: boolean }>();
    mocks.stepUp.mockImplementationOnce(() => pending.promise);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        blob: async () => new Blob(["{}"]),
      })),
    );
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:backup"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
    const queryClient = {
      invalidateQueries: vi.fn(async () => undefined),
    } as never;
    const { result } = renderHook(
      () =>
        useSettingsBackup({
          isOwner: true,
          section: "devices",
          queryClient,
        }),
    );
    act(() => {
      result.current.setSnapshotPassword("pw");
    });
    let first: Promise<void>;
    let second: Promise<void>;
    act(() => {
      first = result.current.downloadBackup();
      second = result.current.downloadBackup();
    });
    await waitFor(() => expect(mocks.stepUp).toHaveBeenCalledTimes(1));
    await act(async () => {
      pending.resolve({ ok: true });
      await Promise.all([first!, second!]);
    });
    expect(mocks.stepUp).toHaveBeenCalledWith("pw");
    expect(result.current.snapshotPassword).toBe("");
  });

  it("reads the latest push status error after async registration settles", async () => {
    const subscribed = deferred<PushSubscription | null>();
    const push: PushStatus = {
      loading: false,
      supported: true,
      configured: true,
      unconfigured: false,
      standalone: false,
      ios: false,
      busy: false,
      secureContext: true,
      permission: "granted",
      subscribed: false,
      error: null,
      requestPermission: vi.fn(async () => "granted" as const),
      subscribe: vi.fn(async () => null),
      unsubscribe: vi.fn(async () => false),
      refresh: vi.fn(async () => false),
      sendTest: vi.fn(async () => ({})),
    };
    const props: PushStatus = {
      ...push,
      subscribe: vi.fn(() => subscribed.promise),
    };
    const { result, rerender } = renderHook(
      (status) => useSettingsPushActions(status),
      { initialProps: props },
    );
    let pending: Promise<void>;
    act(() => {
      pending = result.current.finishRegistration();
    });
    rerender({ ...props, error: "Specific registration failure" });
    await act(async () => {
      subscribed.resolve(null);
      await pending!;
    });
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Registration failed",
        expect.objectContaining({
          description: "Specific registration failure",
        }),
      ),
    );
  });

  it("reads the latest push status error after async device removal settles", async () => {
    const removed = deferred<boolean>();
    const push: PushStatus = {
      loading: false,
      supported: true,
      configured: true,
      unconfigured: false,
      standalone: false,
      ios: false,
      busy: false,
      secureContext: true,
      permission: "granted",
      subscribed: true,
      error: null,
      requestPermission: vi.fn(async () => "granted" as const),
      subscribe: vi.fn(async () => null),
      unsubscribe: vi.fn(() => removed.promise),
      refresh: vi.fn(async () => false),
      sendTest: vi.fn(async () => ({})),
    };
    const { result, rerender } = renderHook(
      (status) => useSettingsPushActions(status),
      { initialProps: push },
    );
    let pending: Promise<void>;
    act(() => {
      pending = result.current.removeDevice();
    });
    rerender({ ...push, error: "Specific removal failure" });
    await act(async () => {
      removed.resolve(false);
      await pending!;
    });
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Could not remove this device.",
        expect.objectContaining({
          description: "Specific removal failure",
        }),
      ),
    );
  });
});
