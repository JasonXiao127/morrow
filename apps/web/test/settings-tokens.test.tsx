// @vitest-environment jsdom
/**
 * Settings token rows: revoke buttons carry distinct accessible names
 * (session device + last seen, capture token name/kind), and the fresh
 * capture/CalDAV token box snapshots the minted kind/name - it survives
 * both name edits and purpose (kind) changes, badged with the minted kind.
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CaptureTokensPanel,
  SessionsPanel,
} from "@/components/SettingsExtras";

const state = vi.hoisted(() => ({
  stepUp: vi.fn(async () => ({ ok: true })),
  createToken: vi.fn(async () => ({ token: "fresh-secret" })),
  revokeToken: vi.fn(),
  revokeSession: vi.fn(),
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
    useBackupImport: unusedMutation,
    useCaptureTokenMutations: () => ({
      create: { mutateAsync: state.createToken, isPending: false },
      revoke: { mutate: state.revokeToken, isPending: false },
    }),
    useCaptureTokens: () => ({
      data: [
        {
          id: "tok-capture",
          name: "Phone shortcuts",
          kind: "capture",
          lastUsedAt: "2026-07-01T00:00:00.000Z",
          expiresAt: null,
        },
        {
          id: "tok-caldav",
          name: "Apple Calendar",
          kind: "caldav",
          lastUsedAt: null,
          expiresAt: null,
        },
      ],
      isPending: false,
    }),
    useCreateTag: unusedMutation,
    useDeleteTag: unusedMutation,
    useSessionMutations: () => ({
      revoke: { mutate: state.revokeSession, isPending: false },
      changePassword: unusedMutation(),
    }),
    useSessions: () => ({
      data: [
        {
          id: "sess-other",
          current: false,
          userAgent: "Pixel phone",
          lastSeenAt: "2026-07-02T00:00:00.000Z",
          expiresAt: "2026-08-02T00:00:00.000Z",
        },
        {
          id: "sess-current",
          current: true,
          userAgent: "Laptop",
          lastSeenAt: "2026-07-03T00:00:00.000Z",
          expiresAt: "2026-08-03T00:00:00.000Z",
        },
      ],
      isPending: false,
    }),
    useTags: () => ({ data: [], isPending: false }),
    useUpdateTag: unusedMutation,
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  state.stepUp.mockResolvedValue({ ok: true });
  state.createToken.mockResolvedValue({ token: "fresh-secret" });
});

afterEach(() => {
  cleanup();
});

describe("Settings token revoke labels", () => {
  it("labels session revoke with the row device and last-seen", () => {
    render(<SessionsPanel />);
    const revoke = screen.getByRole("button", {
      name: /Revoke session for Pixel phone \(last seen .+\)/,
    });
    expect(revoke.textContent?.trim()).toBe("Revoke");
    // The current session has no revoke button.
    expect(
      screen.queryByRole("button", { name: /Revoke session for This device/ }),
    ).toBeNull();
  });

  it("labels capture token revoke with token name and kind", () => {
    render(<CaptureTokensPanel />);
    const capture = screen.getByRole("button", {
      name: "Revoke Capture token Phone shortcuts",
    });
    const caldav = screen.getByRole("button", {
      name: "Revoke CalDAV token Apple Calendar",
    });
    expect(capture.textContent?.trim()).toBe("Revoke");
    expect(caldav.textContent?.trim()).toBe("Revoke");
  });
});

describe("CaptureTokensPanel fresh-token box", () => {
  it("snapshots kind/name and survives both name edits and kind changes", async () => {
    render(<CaptureTokensPanel />);
    const nameInput = screen.getByPlaceholderText("Token name");
    fireEvent.change(nameInput, { target: { value: "My phone" } });
    fireEvent.click(screen.getByRole("button", { name: /Create token/ }));

    const freshInput = await screen.findByDisplayValue("fresh-secret");
    const box = freshInput.parentElement?.parentElement;
    expect(box).toBeTruthy();
    expect(within(box!).getByText("Capture")).toBeTruthy();
    expect(
      within(box!).getByText(/Capture token - Shortcuts, Siri and email/),
    ).toBeTruthy();
    expect(within(box!).getByText(/My phone/)).toBeTruthy();
    expect(state.createToken).toHaveBeenCalledWith({
      name: "My phone",
      kind: "capture",
    });

    // Typing a new name must not clear or relabel the fresh token.
    fireEvent.change(nameInput, { target: { value: "Renamed later" } });
    expect(screen.getByDisplayValue("fresh-secret")).toBeTruthy();
    expect(
      within(box!).getByText(/Capture token - Shortcuts, Siri and email/),
    ).toBeTruthy();

    // Changing the purpose (kind) for the next token must NOT destroy the
    // uncopied fresh token: the box persists, still badged with the
    // minted Capture kind.
    fireEvent.change(screen.getByLabelText("Token purpose"), {
      target: { value: "caldav" },
    });
    expect(screen.getByDisplayValue("fresh-secret")).toBeTruthy();
    expect(within(box!).getByText("Capture")).toBeTruthy();
    expect(
      within(box!).getByText(/Capture token - Shortcuts, Siri and email/),
    ).toBeTruthy();
    expect(within(box!).getByText(/My phone/)).toBeTruthy();
  });

  it("badges a freshly minted CalDAV token as a calendar password token", async () => {
    render(<CaptureTokensPanel />);
    fireEvent.change(screen.getByPlaceholderText("Token name"), {
      target: { value: "Thunderbird" },
    });
    fireEvent.change(screen.getByLabelText("Token purpose"), {
      target: { value: "caldav" },
    });
    fireEvent.change(
      screen.getByLabelText("Password step-up for CalDAV token"),
      { target: { value: "correct-password" } },
    );
    fireEvent.click(screen.getByRole("button", { name: /Create token/ }));

    const freshInput = await screen.findByDisplayValue("fresh-secret");
    const box = freshInput.parentElement?.parentElement;
    expect(box).toBeTruthy();
    expect(within(box!).getByText("CalDAV")).toBeTruthy();
    expect(
      within(box!).getByText(/CalDAV token - paste as calendar password/),
    ).toBeTruthy();
    expect(within(box!).getByText(/Thunderbird/)).toBeTruthy();
  });
});
