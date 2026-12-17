// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PushStatus } from "@/lib/push";

const mocks = vi.hoisted(() => ({
  endSession: vi.fn(async (): Promise<void> => {}),
  stepUp: vi.fn(async () => ({ ok: true })),
  backupRuns: vi.fn(async () => ({ runs: [] })),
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
    expect(result.current.weekStartsOn).toBe(0);
    expect(result.current.defaultRemindTime).toBe("10:30");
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
});
