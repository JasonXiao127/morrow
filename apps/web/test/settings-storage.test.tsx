// @vitest-environment jsdom
/**
 * Settings → Devices offline-storage readout: persisted yes/no plus
 * storage.estimate() usage/quota, refreshed when the section opens
 * (with a silent persist() retry). Heavy sibling panels and data
 * hooks are stubbed; the Devices section itself renders for real.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requestPersistentStorage: vi.fn(async () => true),
  getStoragePersistenceState: vi.fn(
    async (): Promise<{
      persisted: boolean | null;
      usage: number | null;
      quota: number | null;
    }> => ({
      persisted: true,
      usage: 1536,
      quota: 1_048_576,
    }),
  ),
  getSnapshotPersistStatus: vi.fn(
    (): { status: "ok" | "cap" | "error"; bytes: number | null; at: number | null } => ({
      status: "ok",
      bytes: 2048,
      at: 1_700_000_000_000,
    }),
  ),
  getPersistedSnapshotTimestamp: vi.fn((): number | null => 1_700_000_000_000),
  backupRun: vi.fn(async () => ({})),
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
  toastWarning: vi.fn(),
  stepUp: vi.fn(async () => ({ ok: true })),
  section: "devices",
  bootstrap: {
    mcpTenancy: "workspace",
    tasksTruncated: false,
    tasksTotal: 3,
  } as { mcpTenancy: string; tasksTruncated: boolean; tasksTotal: number },
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    ...rest
  }: {
    children?: React.ReactNode;
    to?: string;
    className?: string;
  }) => (
    <a href={typeof to === "string" ? to : "#"} {...rest}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(async () => undefined),
  useRouterState: ({
    select,
  }: {
    select: (state: { location: { searchStr: string } }) => unknown;
  }) => select({ location: { searchStr: `?section=${mocks.section}` } }),
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    warning: mocks.toastWarning,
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
      run: mocks.backupRun,
      runs: mocks.backupRuns,
    },
  };
});

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    user: { id: "u1", username: "owner", role: "owner", timezone: "UTC" },
    settings: {},
    bootstrap: mocks.bootstrap,
  }),
  useUpdateSettings: () => ({ mutateAsync: vi.fn(async () => undefined) }),
  useUpdateAccountTimezone: () => ({
    mutateAsync: vi.fn(async () => undefined),
    mutate: vi.fn(),
    isPending: false,
  }),
}));

vi.mock("@/lib/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage")>();
  return {
    ...actual,
    requestPersistentStorage: mocks.requestPersistentStorage,
    getStoragePersistenceState: mocks.getStoragePersistenceState,
    getSnapshotPersistStatus: mocks.getSnapshotPersistStatus,
    getPersistedSnapshotTimestamp: mocks.getPersistedSnapshotTimestamp,
  };
});

vi.mock("@/components/SettingsExtras", () => {
  const nullPanel = () => null;
  return {
    BackupRestorePanel: nullPanel,
    CalendarIntegrationPanel: nullPanel,
    CaptureTokensPanel: nullPanel,
    DigestPanel: nullPanel,
    PasswordPanel: nullPanel,
    PeoplePanel: nullPanel,
    QuietHoursPanel: nullPanel,
    SessionsPanel: nullPanel,
    TagsSettingsPanel: nullPanel,
  };
});

vi.mock("@/components/settings/HermesMcpPanel", () => ({
  HermesMcpPanel: () => null,
}));

import { SettingsPage } from "@/pages/SettingsPage";

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: () => true,
    }),
  });
});

afterEach(() => {
  cleanup();
  mocks.section = "devices";
  mocks.bootstrap = {
    mcpTenancy: "workspace",
    tasksTruncated: false,
    tasksTotal: 3,
  };
  vi.clearAllMocks();
  mocks.requestPersistentStorage.mockResolvedValue(true);
  mocks.getStoragePersistenceState.mockResolvedValue({
    persisted: true,
    usage: 1536,
    quota: 1_048_576,
  });
  mocks.getSnapshotPersistStatus.mockReturnValue({
    status: "ok",
    bytes: 2048,
    at: 1_700_000_000_000,
  });
  mocks.getPersistedSnapshotTimestamp.mockReturnValue(1_700_000_000_000);
  mocks.backupRun.mockResolvedValue({});
  mocks.backupRuns.mockResolvedValue({ runs: [] });
  mocks.stepUp.mockResolvedValue({ ok: true });
  vi.unstubAllGlobals();
});

describe("Settings Devices storage rows", () => {
  it("shows persisted state and formatted usage/quota on section open", async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPage />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Offline storage")).toBeTruthy();
    expect(await screen.findByText("Protected from automatic clearing")).toBeTruthy();
    expect(await screen.findByText("persisted")).toBeTruthy();
    expect(await screen.findByText(/Last saved/)).toBeTruthy();
    expect(await screen.findByText("1.5 KiB of 1.0 MiB")).toBeTruthy();
    expect(
      screen.queryAllByText(/Offline snapshot includes/).length,
    ).toBe(0);
    expect(mocks.requestPersistentStorage).toHaveBeenCalled();
    expect(mocks.getStoragePersistenceState).toHaveBeenCalled();
  });

  it("shows the eviction warning when persistence is denied", async () => {
    mocks.getStoragePersistenceState.mockResolvedValueOnce({
      persisted: false,
      usage: 512,
      quota: 2048,
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPage />
      </QueryClientProvider>,
    );
    expect(
      await screen.findByText("May be cleared by the browser"),
    ).toBeTruthy();
    expect(await screen.findByText("not persisted")).toBeTruthy();
    expect(await screen.findByText("512 B of 2.0 KiB")).toBeTruthy();
  });

  it("shows an unavailable pill (not 'not persisted') when the Storage API is missing", async () => {
    mocks.getStoragePersistenceState.mockResolvedValueOnce({
      persisted: null,
      usage: null,
      quota: null,
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPage />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Unavailable in this browser")).toBeTruthy();
    expect(await screen.findByText("unavailable")).toBeTruthy();
    expect(screen.queryByText("not persisted")).toBeNull();
  });

  it("warns on the snapshot row when persistence hit the size cap", async () => {
    mocks.getSnapshotPersistStatus.mockReturnValue({
      status: "cap",
      bytes: 20_000_000,
      at: 1_700_000_000_000,
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPage />
      </QueryClientProvider>,
    );
    expect(
      await screen.findByText(/Snapshot too large — offline copy may be stale/),
    ).toBeTruthy();
    expect(await screen.findByText("too large")).toBeTruthy();
  });

  it("Snapshot now errors when the server reports restorability:false, succeeds otherwise", async () => {
    mocks.section = "backup";
    mocks.backupRun.mockResolvedValue({
      restorability: { restorable: false },
    });
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPage />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /Snapshot now/ }));
    expect(
      await screen.findByRole("button", { name: /Snapshot now/ }),
    ).toBeTruthy();
    // Wait for the async run to settle into its toast.
    await vi.waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith(
        expect.stringContaining("cannot be restored"),
        expect.objectContaining({ description: expect.any(String) }),
      );
    });
    expect(mocks.toastSuccess).not.toHaveBeenCalledWith(
      "Snapshot saved.",
      expect.anything(),
    );
    view.unmount();

    mocks.toastError.mockClear();
    mocks.backupRun.mockResolvedValue({});
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPage />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /Snapshot now/ }));
    await vi.waitFor(() => {
      expect(mocks.toastSuccess).toHaveBeenCalledWith("Snapshot saved.", {
        description: "Backup recorded.",
      });
    });
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("warns (and still downloads) when the export header reports an unrestorable backup", async () => {
    mocks.section = "backup";
    let restorabilityHeader: string | null = "false";
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name === "x-morrow-backup-restorable" ? restorabilityHeader : null,
      },
      blob: async () => new Blob(["{}"], { type: "application/json" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const createObjectURL = vi.fn(() => "blob:mock-download");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectURL,
    });
    try {
      const view = render(
        <QueryClientProvider client={new QueryClient()}>
          <SettingsPage />
        </QueryClientProvider>,
      );
      fireEvent.change(await screen.findByLabelText("Password", { exact: true }), {
        target: { value: "pw" },
      });
      fireEvent.click(await screen.findByRole("button", { name: /Download JSON/ }));
      await vi.waitFor(() => {
        expect(mocks.toastError).toHaveBeenCalledWith(
          "Backup downloaded, but it exceeds the restore limits",
          expect.objectContaining({
            description: expect.stringContaining("BACKUP_MAX_MB"),
          }),
        );
      });
      expect(mocks.toastWarning).not.toHaveBeenCalled();
      // Download still proceeds: the blob is handed to an object URL.
      await vi.waitFor(() => {
        expect(createObjectURL).toHaveBeenCalled();
      });
      expect(mocks.stepUp).toHaveBeenCalledWith("pw");
      expect(fetchMock).toHaveBeenCalledWith("/api/backup/export", {
        credentials: "same-origin",
        cache: "no-store",
      });
      view.unmount();

      // Absent header is the normal restorable export path: no warning/error.
      mocks.toastError.mockClear();
      mocks.toastWarning.mockClear();
      restorabilityHeader = null;
      render(
        <QueryClientProvider client={new QueryClient()}>
          <SettingsPage />
        </QueryClientProvider>,
      );
      fireEvent.change(await screen.findByLabelText("Password", { exact: true }), {
        target: { value: "pw" },
      });
      fireEvent.click(await screen.findByRole("button", { name: /Download JSON/ }));
      await vi.waitFor(() => {
        expect(createObjectURL).toHaveBeenCalledTimes(2);
      });
      await Promise.resolve();
      expect(mocks.toastError).not.toHaveBeenCalled();
      expect(mocks.toastWarning).not.toHaveBeenCalled();
    } finally {
      delete (URL as { createObjectURL?: unknown }).createObjectURL;
      delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL;
    }
  });

  it("shows the backup format from the last run name suffix", async () => {
    mocks.section = "backup";
    mocks.backupRuns.mockResolvedValue({
      runs: [
        {
          id: "run-plain",
          name: "morrow-backup-2026-07-15.json",
          createdAt: "2026-07-15T00:00:00.000Z",
          status: "ok",
        },
      ],
    });
    const plainView = render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPage />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("JSON (plain text)")).toBeTruthy();
    const backupFormatNote = await screen.findByText(
      /Downloads are plain JSON unless/,
    );
    expect(backupFormatNote.textContent).toBe(
      "Downloads are plain JSON unless BACKUP_AGE_RECIPIENT is set on the server.",
    );
    expect(backupFormatNote.querySelector("code")?.textContent).toBe(
      "BACKUP_AGE_RECIPIENT",
    );
    plainView.unmount();

    mocks.backupRuns.mockResolvedValue({
      runs: [
        {
          id: "run-encrypted",
          name: "morrow-backup-2026-07-15.json.age",
          createdAt: "2026-07-15T00:00:00.000Z",
          status: "ok",
        },
      ],
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPage />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("JSON (encrypted)")).toBeTruthy();
    expect(screen.queryByText("JSON (plain text)")).toBeNull();
  });

  it("puts the backup password above the buttons with an honest label and server-side row name", async () => {
    mocks.section = "backup";
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPage />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Last server-side backup")).toBeTruthy();
    expect(screen.queryByText("Last backup")).toBeNull();
    // No backup runs recorded: the format label stays neutral instead of
    // asserting the (unknown) stored format is plain text.
    expect(await screen.findByText("JSON", { exact: true })).toBeTruthy();
    expect(screen.queryByText("JSON (plain text)")).toBeNull();
    const password = screen.getByLabelText("Password", { exact: true });
    expect(screen.queryByText("Password (for Snapshot now)")).toBeNull();
    const download = screen.getByRole("button", { name: /Download JSON/ });
    const snapshot = screen.getByRole("button", { name: /Snapshot now/ });
    // Password comes before both buttons in the panel (both step up from it).
    expect(
      password.compareDocumentPosition(download) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      password.compareDocumentPosition(snapshot) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("notes the capped offline snapshot when bootstrap reports truncation", async () => {
    mocks.bootstrap = {
      mcpTenancy: "workspace",
      tasksTruncated: true,
      tasksTotal: 6001,
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPage />
      </QueryClientProvider>,
    );
    const notes = await screen.findAllByText(
      /Offline snapshot includes first 5,000 of 6,001 tasks/,
    );
    expect(notes.length).toBeGreaterThan(0);
  });
});
