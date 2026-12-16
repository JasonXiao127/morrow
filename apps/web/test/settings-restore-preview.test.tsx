// @vitest-environment jsdom
/**
 * Settings → Restore from backup preview: server dry-run warnings
 * (activityTruncated / warnings) must reach the user before they confirm.
 * Sibling panels/hooks are stubbed; BackupRestorePanel renders for real.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackupRestorePanel } from "@/components/SettingsExtras";

const state = vi.hoisted(() => ({
  stepUp: vi.fn(async () => ({ ok: true })),
  importMutate: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("@/api", () => ({
  authApi: { stepUp: state.stepUp },
  userApi: {},
  apiErrorMessage: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
}));

vi.mock("@/lib/mcp", () => ({
  copyToClipboard: vi.fn(async () => true),
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({ settings: {} }),
  useUpdateSettings: () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn(async () => undefined),
    isPending: false,
  }),
}));

vi.mock("@/lib/product", () => {
  const unusedMutation = () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn(async () => undefined),
    isPending: false,
  });
  return {
    useBackupImport: () => ({
      mutateAsync: state.importMutate,
      isPending: false,
    }),
    useCaptureTokenMutations: unusedMutation,
    useCaptureTokens: () => ({ data: [], isPending: false }),
    useCreateTag: unusedMutation,
    useDeleteTag: unusedMutation,
    useSessionMutations: () => ({
      revoke: unusedMutation(),
      changePassword: unusedMutation(),
    }),
    useSessions: () => ({ data: [], isPending: false }),
    useTags: () => ({ data: [], isPending: false }),
    useUpdateTag: unusedMutation,
  };
});

const COUNTS = {
  lists: 2,
  tasks: 5,
  taskCompletions: 3,
  settings: 4,
  activity: 10,
};

async function runPreview(result: Record<string, unknown>) {
  state.importMutate.mockResolvedValue(result);
  const { container } = render(<BackupRestorePanel />);
  const fileInput = container.querySelector<HTMLInputElement>(
    'input[type="file"]',
  );
  expect(fileInput).toBeTruthy();
  const file = new File(["{}"], "backup.json", { type: "application/json" });
  Object.defineProperty(fileInput, "files", {
    configurable: true,
    value: [file],
  });
  fireEvent.change(fileInput!);
  fireEvent.change(screen.getByLabelText(/Morrow password/), {
    target: { value: "correct-password" },
  });
  fireEvent.click(screen.getByRole("button", { name: /Preview restore/ }));
  expect(await screen.findByText("Preview")).toBeTruthy();
  return container;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.stepUp.mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
});

describe("BackupRestorePanel restore preview warnings", () => {
  it("renders server warnings in the preview", async () => {
    const container = await runPreview({
      dryRun: true,
      counts: COUNTS,
      activityTruncated: true,
      warnings: [
        "activity_truncated: this backup contains 10 of 25 activity rows (oldest retained seq 42); older activity history is not in the backup, and undoing a batch that straddles the cut may restore only part of it",
        "Another restore warning.",
      ],
    });
    expect(
      await screen.findByText(/activity_truncated: this backup contains 10 of 25/),
    ).toBeTruthy();
    expect(screen.getByText("Another restore warning.")).toBeTruthy();
    expect(screen.getByText("Restore warnings")).toBeTruthy();
    // The warnings container is a polite status, not an assertive alert
    // (the diff block below keeps its own alert as the origin).
    expect(
      screen.getByText("Restore warnings").parentElement?.getAttribute("role"),
    ).toBe("status");
    // The server warning already calls out truncation; no derived duplicate.
    expect(
      screen.queryByText(/Activity history in this backup was truncated/),
    ).toBeNull();
    expect(container.textContent).toContain("2 lists");
    expect(container.textContent).toContain("5 tasks");
  });

  it("renders generic warnings even without activityTruncated", async () => {
    await runPreview({
      dryRun: true,
      counts: COUNTS,
      warnings: ["Something to check before restoring."],
    });
    expect(
      await screen.findByText("Something to check before restoring."),
    ).toBeTruthy();
    expect(
      screen.queryByText(/Activity history in this backup was truncated/),
    ).toBeNull();
  });

  it("leaves the preview unchanged when warnings fields are absent (older server)", async () => {
    const container = await runPreview({
      dryRun: true,
      counts: COUNTS,
    });
    expect(container.textContent).toContain("2 lists · 5 tasks · 3 completions · 4 settings");
    expect(screen.queryByText("Restore warnings")).toBeNull();
    expect(screen.queryByText(/activity_truncated|was truncated/)).toBeNull();
  });

  it("shows a derived truncation notice when activityTruncated is true without warnings", async () => {
    await runPreview({
      dryRun: true,
      counts: COUNTS,
      activityTruncated: true,
    });
    expect(
      await screen.findByText(/Activity history in this backup was truncated/),
    ).toBeTruthy();
    expect(
      screen.getByText(/10 activity rows included/),
    ).toBeTruthy();
    expect(
      screen.getByText(/undoing a batch that straddles the cut may restore only part of it/),
    ).toBeTruthy();
  });

  it("keeps the diff block as the single assertive alert when both render", async () => {
    await runPreview({
      dryRun: true,
      counts: COUNTS,
      warnings: ["Something to check before restoring."],
      diff: {
        totals: { deleted: 1, updated: 2, added: 3 },
        settings: { removed: [] },
        conflicts: [],
      },
    });
    expect(
      screen.getByText("Restore warnings").parentElement?.getAttribute("role"),
    ).toBe("status");
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.textContent).toContain("will be deleted");
  });

  it("shows no warning box for empty warnings with activityTruncated false", async () => {
    await runPreview({
      dryRun: true,
      counts: COUNTS,
      activityTruncated: false,
      warnings: [],
    });
    expect(screen.queryByText("Restore warnings")).toBeNull();
    expect(screen.queryByText(/was truncated/)).toBeNull();
  });
});
