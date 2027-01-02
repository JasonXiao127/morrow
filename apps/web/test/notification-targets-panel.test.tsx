// @vitest-environment jsdom
/**
 * Workstream 3 — External notification channels UI.
 *
 * Renders the real panel + TanStack Query hooks against a stubbed fetch API
 * (so the lib client's normalization, invalidation, and secret masking are
 * exercised end to end), plus the Devices section's honest plain-HTTP copy.
 */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsDevicesSection } from "@/components/settings/SettingsDevicesSection";
import { SettingsNotificationTargetsPanel } from "@/components/settings/SettingsNotificationTargetsPanel";
import type {
  CreateNotificationTargetInput,
  NotificationTarget,
  NotificationTargetCapabilities,
  UpdateNotificationTargetInput,
} from "@/lib/notifications";
import type { PushStatus } from "@/lib/push";

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}));

// Radix Switch's bubble input observes its control size; jsdom has no
// ResizeObserver (cf. command-palette / sidebar tests).
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(globalThis, "ResizeObserver", {
  value: ResizeObserverStub,
  writable: true,
});

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), toastMocks),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    className,
  }: {
    children?: ReactNode;
    to?: string;
    className?: string;
  }) => (
    <a href={typeof to === "string" ? to : "#"} className={className}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/InstallHelp", () => ({
  InstallHelp: () => <div>Install help stub</div>,
}));

vi.mock("@/components/SettingsExtras", () => ({
  DigestPanel: () => null,
  QuietHoursPanel: () => null,
}));

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type":
        status >= 400 ? "application/problem+json" : "application/json",
    },
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeTarget(
  overrides: Partial<NotificationTarget> = {},
): NotificationTarget {
  return {
    id: "target-1",
    kind: "ntfy",
    label: "Phone ntfy",
    enabled: true,
    privacyMode: false,
    config: {
      baseUrl: "https://ntfy.sh",
      topic: "morrow-home",
      priority: 3,
    },
    hasSecret: false,
    failCount: 0,
    lastStatus: "sent",
    lastError: null,
    lastSuccessAt: "2026-12-19T10:00:00.000Z",
    rev: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-19T10:00:00.000Z",
    ...overrides,
  };
}

interface ApiCall {
  method: string;
  path: string;
  body: unknown;
}

interface ApiFailure {
  status: number;
  body: Record<string, unknown>;
}

class FakeNotificationApi {
  targets: NotificationTarget[];
  capabilities: NotificationTargetCapabilities = {
    allowHttp: false,
    allowPrivate: false,
  };
  calls: ApiCall[] = [];
  leakedSecret: string | null = null;
  createError: ApiFailure | null = null;
  updateError: ApiFailure | null = null;
  deleteError: ApiFailure | null = null;
  testError: ApiFailure | null = null;
  testResponse: {
    ok: boolean;
    status: string;
    statusCode?: number;
    error?: string;
  } | null = null;
  updateGate: Promise<void> | null = null;
  testGate: Promise<void> | null = null;
  private nextId: number;

  constructor(targets: NotificationTarget[] = []) {
    this.targets = targets;
    this.nextId = targets.length + 1;
  }

  fetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const path = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      let body: unknown;
      if (typeof init?.body === "string" && init.body) {
        body = JSON.parse(init.body) as unknown;
      }
      this.calls.push({ method, path, body });

      if (path === "/api/notification-targets" && method === "GET") {
        const targets = this.targets.map((target) =>
          this.leakedSecret
            ? {
                ...target,
                secret: this.leakedSecret,
                secret_value: this.leakedSecret,
              }
            : target,
        );
        return jsonResponse(200, { targets, capabilities: this.capabilities });
      }

      if (path === "/api/notification-targets" && method === "POST") {
        if (this.createError) {
          const failure = this.createError;
          this.createError = null;
          return jsonResponse(failure.status, failure.body);
        }
        const payload = body as CreateNotificationTargetInput;
        const created: NotificationTarget = {
          id: `target-${this.nextId++}`,
          kind: payload.kind,
          label: payload.label,
          enabled: payload.enabled ?? true,
          privacyMode: payload.privacyMode ?? false,
          config: { ...payload.config },
          hasSecret: Boolean(payload.secret),
          failCount: 0,
          lastStatus: null,
          lastError: null,
          lastSuccessAt: null,
          rev: 1,
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        };
        this.targets = [...this.targets, created];
        return jsonResponse(201, { target: created });
      }

      const match = /^\/api\/notification-targets\/([^/]+)(\/test)?$/.exec(
        path,
      );
      if (!match) {
        return jsonResponse(404, {
          title: "Not found",
          detail: `Unhandled ${method} ${path}`,
        });
      }
      const id = decodeURIComponent(match[1] ?? "");
      const isTest = match[2] === "/test";
      const existing = this.targets.find((target) => target.id === id);
      if (!existing) {
        return jsonResponse(404, {
          title: "Not found",
          detail: "Notification target not found.",
          code: "not_found",
        });
      }

      if (method === "PATCH" && !isTest) {
        if (this.updateGate) {
          const gate = this.updateGate;
          this.updateGate = null;
          await gate;
        }
        if (this.updateError) {
          const failure = this.updateError;
          this.updateError = null;
          return jsonResponse(failure.status, failure.body);
        }
        const patch = body as UpdateNotificationTargetInput;
        const updated: NotificationTarget = {
          ...existing,
          label: patch.label ?? existing.label,
          enabled: patch.enabled ?? existing.enabled,
          privacyMode: patch.privacyMode ?? existing.privacyMode,
          config: patch.config ? { ...patch.config } : existing.config,
          hasSecret: patch.clearSecret
            ? false
            : patch.secret
              ? true
              : existing.hasSecret,
          rev: existing.rev + 1,
          updatedAt: "2026-12-20T00:00:01.000Z",
        };
        this.targets = this.targets.map((target) =>
          target.id === id ? updated : target,
        );
        return jsonResponse(200, { target: updated });
      }

      if (method === "POST" && isTest) {
        if (this.testGate) {
          const gate = this.testGate;
          this.testGate = null;
          await gate;
        }
        if (this.testError) {
          const failure = this.testError;
          this.testError = null;
          return jsonResponse(failure.status, failure.body);
        }
        const response = this.testResponse ?? {
          ok: true,
          status: "sent",
          statusCode: 200,
        };
        const updated: NotificationTarget = response.ok
          ? {
              ...existing,
              lastStatus: response.status,
              lastError: null,
              lastSuccessAt: "2026-12-20T00:00:02.000Z",
              failCount: 0,
            }
          : {
              ...existing,
              lastStatus: response.status,
              lastError: response.error ?? null,
              failCount:
                existing.failCount + (response.status === "retry" ? 1 : 0),
            };
        this.targets = this.targets.map((target) =>
          target.id === id ? updated : target,
        );
        return jsonResponse(200, { ...response, target: updated });
      }

      if (method === "DELETE" && !isTest) {
        if (this.deleteError) {
          const failure = this.deleteError;
          this.deleteError = null;
          return jsonResponse(failure.status, failure.body);
        }
        this.targets = this.targets.filter((target) => target.id !== id);
        return jsonResponse(200, { deleted: true, id });
      }

      return jsonResponse(404, {
        title: "Not found",
        detail: `Unhandled ${method} ${path}`,
      });
    },
  );
}

function renderWithClient(ui: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

function renderPanel(api: FakeNotificationApi) {
  vi.stubGlobal("fetch", api.fetch);
  return renderWithClient(<SettingsNotificationTargetsPanel />);
}

function makePush(overrides: Partial<PushStatus> = {}): PushStatus {
  return {
    supported: false,
    permission: "unsupported",
    subscribed: false,
    configured: false,
    unconfigured: true,
    standalone: false,
    ios: false,
    secureContext: false,
    loading: false,
    busy: false,
    error: null,
    refresh: vi.fn(async () => false),
    requestPermission: vi.fn(async () => "unsupported" as const),
    subscribe: vi.fn(async () => null),
    unsubscribe: vi.fn(async () => false),
    sendTest: vi.fn(async () => ({})),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SettingsNotificationTargetsPanel", () => {
  it("renders saved targets with kind, privacy, health, and never leaks a secret", async () => {
    const api = new FakeNotificationApi([
      makeTarget({
        id: "t-ntfy",
        label: "Phone ntfy",
        hasSecret: true,
        config: {
          baseUrl: "https://ntfy.sh",
          topic: "morrow-home",
          priority: 4,
        },
        lastStatus: "sent",
        lastSuccessAt: "2026-12-19T10:00:00.000Z",
      }),
      makeTarget({
        id: "t-hook",
        kind: "webhook",
        label: "Ops hook",
        enabled: false,
        privacyMode: true,
        config: { url: "http://hook.local/notify", authMode: "bearer" },
        failCount: 2,
        lastStatus: "dead",
        lastError: "HTTP 500 from hook",
        lastSuccessAt: null,
      }),
    ]);
    api.leakedSecret = "super-secret-value";

    renderPanel(api);

    const rows = await screen.findAllByTestId("notification-target-row");
    expect(rows).toHaveLength(2);
    const ntfyRow = rows[0]!;
    const hookRow = rows[1]!;

    expect(within(ntfyRow).getByText("Phone ntfy")).toBeTruthy();
    expect(within(ntfyRow).getByText("ntfy")).toBeTruthy();
    expect(within(ntfyRow).getByText("full content")).toBeTruthy();
    expect(within(ntfyRow).getByText("ok")).toBeTruthy();
    expect(within(ntfyRow).getByText(/Last success/)).toBeTruthy();
    expect(within(ntfyRow).getByText(/secret stored \(hidden\)/)).toBeTruthy();
    expect(within(ntfyRow).getByText(/priority high/)).toBeTruthy();

    expect(within(hookRow).getByText("Ops hook")).toBeTruthy();
    expect(within(hookRow).getByText("webhook")).toBeTruthy();
    expect(within(hookRow).getByText("privacy mode")).toBeTruthy();
    expect(within(hookRow).getByText("error")).toBeTruthy();
    expect(within(hookRow).getByText(/2 failures/)).toBeTruthy();
    expect(
      within(hookRow).getByText(/Last error: HTTP 500 from hook/),
    ).toBeTruthy();
    expect(within(hookRow).getByText("Disabled")).toBeTruthy();

    expect(
      screen.getByTestId("notification-capabilities").textContent,
    ).toContain(
      "This server requires public HTTPS URLs. Set NOTIFY_ALLOW_HTTP=1 / NOTIFY_ALLOW_PRIVATE=1 on the server for trusted LAN relays.",
    );
    expect(document.body.textContent).not.toContain("super-secret-value");
  });

  it("adds an ntfy channel with a write-only bearer token and privacy mode", async () => {
    const api = new FakeNotificationApi();
    renderPanel(api);

    fireEvent.click(await screen.findByRole("button", { name: "Add channel" }));

    expect((screen.getByLabelText("Kind") as HTMLSelectElement).value).toBe(
      "ntfy",
    );
    expect(screen.getByLabelText("Label")).toBeTruthy();
    expect(screen.getByLabelText("Server URL")).toBeTruthy();
    expect(screen.getByLabelText("Topic")).toBeTruthy();
    expect(
      (screen.getByLabelText("Priority") as HTMLSelectElement).value,
    ).toBe("3");
    expect(screen.queryByLabelText("Target URL")).toBeNull();

    const token = screen.getByLabelText(
      "Bearer token (optional)",
    ) as HTMLInputElement;
    expect(token.type).toBe("password");
    expect(token.getAttribute("autocomplete")).toBe("new-password");

    const privacy = screen.getByRole("switch", {
      name: "Privacy mode (hide task titles and details)",
    });
    expect(privacy.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(privacy);
    expect(privacy.getAttribute("aria-checked")).toBe("true");
    expect(
      screen
        .getByRole("switch", { name: "Channel enabled" })
        .getAttribute("aria-checked"),
    ).toBe("true");

    fireEvent.change(screen.getByLabelText("Label"), {
      target: { value: "Home ntfy" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "http://ntfy:80" },
    });
    fireEvent.change(screen.getByLabelText("Topic"), {
      target: { value: "morrow-home" },
    });
    fireEvent.change(screen.getByLabelText("Priority"), {
      target: { value: "5" },
    });
    fireEvent.change(token, { target: { value: "tk_secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Create channel" }));

    await waitFor(() => {
      const post = api.calls.find(
        (call) =>
          call.method === "POST" && call.path === "/api/notification-targets",
      );
      expect(post?.body).toEqual({
        kind: "ntfy",
        label: "Home ntfy",
        enabled: true,
        privacyMode: true,
        config: {
          baseUrl: "http://ntfy:80",
          topic: "morrow-home",
          priority: 5,
        },
        secret: "tk_secret",
      });
    });

    expect(await screen.findByText("Home ntfy")).toBeTruthy();
    expect(screen.queryByLabelText("Topic")).toBeNull();
    expect(screen.queryByDisplayValue("tk_secret")).toBeNull();
    expect(toastMocks.success).toHaveBeenCalledWith(
      "Notification channel added.",
      expect.objectContaining({ description: "Home ntfy" }),
    );
    const row = screen.getByTestId("notification-target-row");
    expect(within(row).getByText("privacy mode")).toBeTruthy();
    expect(within(row).getByText(/secret stored \(hidden\)/)).toBeTruthy();
    expect(within(row).getByText(/priority urgent/)).toBeTruthy();
  });

  it("switches to webhook fields with bearer/HMAC secret labeling and sends config", async () => {
    const api = new FakeNotificationApi();
    renderPanel(api);

    fireEvent.click(await screen.findByRole("button", { name: "Add channel" }));
    fireEvent.change(screen.getByLabelText("Kind"), {
      target: { value: "webhook" },
    });

    expect(screen.getByLabelText("Target URL")).toBeTruthy();
    expect(
      (screen.getByLabelText("Auth mode") as HTMLSelectElement).value,
    ).toBe("none");
    expect(screen.queryByLabelText("Server URL")).toBeNull();
    expect(screen.queryByLabelText("Bearer token (optional)")).toBeNull();

    fireEvent.change(screen.getByLabelText("Auth mode"), {
      target: { value: "bearer" },
    });
    const bearer = screen.getByLabelText(
      "Bearer token (optional)",
    ) as HTMLInputElement;
    expect(bearer.type).toBe("password");
    expect(bearer.getAttribute("autocomplete")).toBe("new-password");

    fireEvent.change(screen.getByLabelText("Auth mode"), {
      target: { value: "hmac" },
    });
    expect(screen.queryByLabelText("Bearer token (optional)")).toBeNull();
    const signing = screen.getByLabelText(
      "Signing secret (optional)",
    ) as HTMLInputElement;
    expect(signing.type).toBe("password");

    fireEvent.change(screen.getByLabelText("Label"), {
      target: { value: "Ops hook" },
    });
    fireEvent.change(screen.getByLabelText("Target URL"), {
      target: { value: "https://hooks.example.com/morrow" },
    });
    fireEvent.change(signing, { target: { value: "hmac-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Create channel" }));

    await waitFor(() => {
      const post = api.calls.find(
        (call) =>
          call.method === "POST" && call.path === "/api/notification-targets",
      );
      expect(post?.body).toEqual({
        kind: "webhook",
        label: "Ops hook",
        enabled: true,
        privacyMode: false,
        config: {
          url: "https://hooks.example.com/morrow",
          authMode: "hmac",
        },
        secret: "hmac-secret",
      });
    });
  });

  it("shows server detail and the NOTIFY_ALLOW hint when a URL is rejected", async () => {
    const api = new FakeNotificationApi();
    api.createError = {
      status: 400,
      body: {
        title: "Invalid notification target",
        detail:
          "Notification target URL must use https://; plain HTTP is blocked.",
        code: "notify_url_blocked",
      },
    };
    renderPanel(api);

    fireEvent.click(await screen.findByRole("button", { name: "Add channel" }));
    fireEvent.change(screen.getByLabelText("Label"), {
      target: { value: "LAN ntfy" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "http://ntfy:80" },
    });
    fireEvent.change(screen.getByLabelText("Topic"), {
      target: { value: "morrow" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create channel" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "Notification target URL must use https://; plain HTTP is blocked.",
    );
    expect(alert.textContent).toContain(
      "Set NOTIFY_ALLOW_HTTP=1 / NOTIFY_ALLOW_PRIVATE=1 on the server for trusted LAN relays.",
    );
    expect(screen.getByLabelText("Topic")).toBeTruthy();
    expect(toastMocks.error).toHaveBeenCalledWith(
      "Notification target URL must use https://; plain HTTP is blocked.",
    );
  });

  it("does not show the allow hint for unrelated server validation errors", async () => {
    const api = new FakeNotificationApi();
    api.createError = {
      status: 400,
      body: {
        title: "Invalid",
        detail: "Label is too long.",
        code: "validation_error",
      },
    };
    renderPanel(api);

    fireEvent.click(await screen.findByRole("button", { name: "Add channel" }));
    fireEvent.change(screen.getByLabelText("Label"), {
      target: { value: "Too long" },
    });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://ntfy.sh" },
    });
    fireEvent.change(screen.getByLabelText("Topic"), {
      target: { value: "morrow" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create channel" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Label is too long.");
    expect(alert.textContent).not.toContain("NOTIFY_ALLOW_HTTP");
  });

  it("edits a target with its stored secret hidden, preserves it when blank, then clears it on request", async () => {
    const api = new FakeNotificationApi([
      makeTarget({
        id: "target-ntfy",
        label: "Phone ntfy",
        hasSecret: true,
        config: {
          baseUrl: "https://ntfy.sh",
          topic: "morrow-home",
          priority: 4,
        },
        rev: 3,
      }),
    ]);
    api.leakedSecret = "never-render-this";
    renderPanel(api);

    await screen.findByText("Phone ntfy");
    expect(document.body.textContent).not.toContain("never-render-this");

    fireEvent.click(screen.getByRole("button", { name: "Edit Phone ntfy" }));
    expect((screen.getByLabelText("Label") as HTMLInputElement).value).toBe(
      "Phone ntfy",
    );
    expect(
      (screen.getByLabelText("Server URL") as HTMLInputElement).value,
    ).toBe("https://ntfy.sh");
    expect((screen.getByLabelText("Topic") as HTMLInputElement).value).toBe(
      "morrow-home",
    );
    expect(
      (screen.getByLabelText("Priority") as HTMLSelectElement).value,
    ).toBe("4");
    const kind = screen.getByLabelText("Kind") as HTMLSelectElement;
    expect(kind.value).toBe("ntfy");
    expect(kind.disabled).toBe(true);

    const secretInput = screen.getByLabelText(
      "Bearer token (optional)",
    ) as HTMLInputElement;
    expect(secretInput.type).toBe("password");
    expect(secretInput.value).toBe("");
    expect(secretInput.placeholder).toBe("Stored (hidden)");
    expect(secretInput.getAttribute("autocomplete")).toBe("new-password");
    expect(document.body.textContent).not.toContain("never-render-this");

    const enabledSwitch = screen.getByRole("switch", {
      name: "Channel enabled",
    });
    expect(enabledSwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(enabledSwitch);
    expect(enabledSwitch.getAttribute("aria-checked")).toBe("false");

    fireEvent.change(screen.getByLabelText("Label"), {
      target: { value: "Phone ntfy 2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      const patch = api.calls.find((call) => call.method === "PATCH");
      expect(patch?.path).toBe("/api/notification-targets/target-ntfy");
      expect(patch?.body).toEqual({
        label: "Phone ntfy 2",
        enabled: false,
        privacyMode: false,
        config: {
          baseUrl: "https://ntfy.sh",
          topic: "morrow-home",
          priority: 4,
        },
        rev: 3,
      });
    });

    expect(await screen.findByText("Phone ntfy 2")).toBeTruthy();

    // Re-open after the save preserved hasSecret, then explicitly clear it.
    fireEvent.click(screen.getByRole("button", { name: "Edit Phone ntfy 2" }));
    const stored = screen.getByLabelText(
      "Bearer token (optional)",
    ) as HTMLInputElement;
    expect(stored.placeholder).toBe("Stored (hidden)");
    expect(
      screen
        .getByRole("switch", { name: "Channel enabled" })
        .getAttribute("aria-checked"),
    ).toBe("false");
    fireEvent.click(screen.getByLabelText("Clear stored secret on save"));
    expect(stored.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      const patches = api.calls.filter((call) => call.method === "PATCH");
      expect(patches).toHaveLength(2);
      expect(patches[1]?.body).toEqual({
        label: "Phone ntfy 2",
        enabled: false,
        privacyMode: false,
        config: {
          baseUrl: "https://ntfy.sh",
          topic: "morrow-home",
          priority: 4,
        },
        rev: 4,
        clearSecret: true,
      });
    });

    await waitFor(() => {
      expect(screen.queryByText(/secret stored \(hidden\)/)).toBeNull();
    });
  });

  it("toggles a channel off with a busy switch while PATCH is in flight", async () => {
    const api = new FakeNotificationApi([makeTarget({ rev: 2 })]);
    const gate = deferred();
    api.updateGate = gate.promise;
    renderPanel(api);

    await screen.findByText("Phone ntfy");
    const toggle = screen.getByRole("switch", { name: "Enable Phone ntfy" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(
        screen
          .getByRole("switch", { name: "Enable Phone ntfy" })
          .hasAttribute("disabled"),
      ).toBe(true);
    });
    const patch = api.calls.find((call) => call.method === "PATCH");
    expect(patch?.body).toEqual({ enabled: false, rev: 2 });

    gate.resolve();
    expect(await screen.findByText("Disabled")).toBeTruthy();
    expect(
      screen
        .getByRole("switch", { name: "Enable Phone ntfy" })
        .getAttribute("aria-checked"),
    ).toBe("false");
    expect(toastMocks.success).toHaveBeenCalledWith(
      "Notification channel saved.",
      expect.objectContaining({ description: "Phone ntfy" }),
    );
  });

  it("sends a test with busy state, reports an honest failure, then deletes the channel", async () => {
    const api = new FakeNotificationApi([
      makeTarget({ id: "target-1", label: "Phone ntfy" }),
    ]);
    const gate = deferred();
    api.testGate = gate.promise;
    api.testResponse = {
      ok: false,
      status: "retry",
      statusCode: 429,
      error: "ntfy rate limited",
    };
    renderPanel(api);

    await screen.findByText("Phone ntfy");
    const testButton = screen.getByRole("button", {
      name: "Send test notification to Phone ntfy",
    });
    fireEvent.click(testButton);
    await waitFor(() => {
      expect(testButton.textContent).toContain("Sending…");
      expect(testButton.hasAttribute("disabled")).toBe(true);
    });
    gate.resolve();

    const result = await screen.findByText(
      /Test retry \(HTTP 429\): ntfy rate limited/,
    );
    expect(result.getAttribute("role")).toBe("alert");
    expect(toastMocks.error).toHaveBeenCalledWith(
      "Test notification failed.",
      expect.objectContaining({ description: "ntfy rate limited" }),
    );
    expect(
      api.calls.some(
        (call) =>
          call.method === "POST" &&
          call.path === "/api/notification-targets/target-1/test",
      ),
    ).toBe(true);

    fireEvent.click(
      screen.getByRole("button", { name: "Delete Phone ntfy" }),
    );
    await waitFor(() => {
      expect(
        api.calls.some(
          (call) =>
            call.method === "DELETE" &&
            call.path === "/api/notification-targets/target-1",
        ),
      ).toBe(true);
    });
    expect(await screen.findByText("No external channels yet.")).toBeTruthy();
    expect(toastMocks.success).toHaveBeenCalledWith(
      "Notification channel removed.",
    );
  });

  it("shows the plain-HTTP note and renders external channels for members too", async () => {
    const api = new FakeNotificationApi();
    api.capabilities = { allowHttp: true, allowPrivate: true };
    vi.stubGlobal("fetch", api.fetch);

    renderWithClient(
      <SettingsDevicesSection
        devices={{
          storageState: null,
          snapshotPersistStatus: null,
          snapshotSavedAt: null,
          isLocalhost: false,
        }}
        pushActions={
          {
            testBusy: false,
            enableNotifications: vi.fn(),
            finishRegistration: vi.fn(),
            removeDevice: vi.fn(),
            sendTestPing: vi.fn(),
          } as never
        }
        push={makePush({ secureContext: false })}
        online
        bootstrap={{ tasksTruncated: false } as never}
        isOwner={false}
      />,
    );

    const note = screen.getByText(
      /Browser Web Push, Service Worker offline precache, and Home Screen install require HTTPS/,
    );
    expect(note.textContent?.replace(/\s+/g, " ")).toContain(
      "External notification channels below (ntfy / webhook) work over plain HTTP.",
    );
    expect(
      screen.getByRole("heading", { name: "External notification channels" }),
    ).toBeTruthy();
    expect(
      await screen.findByRole("button", { name: "Add channel" }),
    ).toBeTruthy();
    expect(
      await screen.findByText(
        "This server allows plain-HTTP and private/LAN notification URLs.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        /Your own push devices and external channels above still work normally/,
      ),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain(
      "Push needs a secure HTTPS origin",
    );
  });
});
