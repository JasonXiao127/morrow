// @vitest-environment jsdom
import type { ReactNode } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HermesMcpPanel } from "@/components/settings/HermesMcpPanel";

const state = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  stepUp: vi.fn(),
  updateMutate: vi.fn(),
  tokens: [] as Array<{
    id: string;
    name: string;
    revokedAt: string | null;
    createdAt: string;
    lastUsedAt: string | null;
    scopes: string[];
    expiresAt: string | null;
  }>,
  settings: {
    hermesMode: "off",
    hermesApprovalPolicy: "always_review",
    hermesGatewayUrl: "",
  } as Record<string, unknown>,
}));

vi.mock("sonner", () => ({
  toast: { error: state.toastError, success: state.toastSuccess },
}));

vi.mock("@/api", () => ({
  apiErrorMessage: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
  authApi: { stepUp: state.stepUp },
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({ settings: state.settings }),
  useUpdateSettings: () => ({
    mutate: state.updateMutate,
    isPending: false,
  }),
}));

vi.mock("@/lib/mcp", () => ({
  copyToClipboard: vi.fn(async () => true),
  hermesConfigSnippet: () => "config-snippet",
  MCP_DEFAULT_URL: "http://127.0.0.1:3001/mcp",
  MCP_TOOL_NAMES: ["morrow_get_workspace"],
  useMcpStatus: () => ({
    data: { enabled: false, tokens: state.tokens },
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
  useRevokeMcpToken: () => ({
    mutate: vi.fn(),
    isPending: false,
    variables: undefined,
  }),
  useRotateMcpToken: () => ({ mutate: vi.fn(), isPending: false }),
  useToggleMcp: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    className,
  }: {
    children?: ReactNode;
    className?: string;
  }) => <a className={className}>{children}</a>,
}));

function renderPanel() {
  return render(<HermesMcpPanel isOwner />);
}

function fillPassword() {
  fireEvent.change(screen.getByLabelText(/Morrow password/), {
    target: { value: "correct-password" },
  });
}

function changeMode(value: string) {
  fireEvent.change(screen.getByLabelText("Hermes mode"), {
    target: { value },
  });
}

function clickSave() {
  fireEvent.click(
    screen.getByRole("button", { name: "Save Hermes settings" }),
  );
}

function proposalSwitch() {
  return screen.getByRole("switch", {
    name: "Notify me about Hermes proposals",
  });
}

function clickProposalSwitch() {
  fireEvent.click(proposalSwitch());
}

beforeEach(() => {
  vi.clearAllMocks();
  state.tokens = [];
  state.settings = {
    hermesMode: "off",
    hermesApprovalPolicy: "always_review",
    hermesGatewayUrl: "",
  };
  state.stepUp.mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
});

describe("HermesMcpPanel Hermes settings step-up", () => {
  it("steps up before saving a changed Hermes mode", async () => {
    renderPanel();
    fillPassword();
    changeMode("direct_llm");
    clickSave();

    await waitFor(() => expect(state.stepUp).toHaveBeenCalledTimes(1));
    expect(state.stepUp).toHaveBeenCalledWith("correct-password");
    await waitFor(() => expect(state.updateMutate).toHaveBeenCalledTimes(1));
    expect(state.updateMutate).toHaveBeenCalledWith({
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
      hermesGatewayUrl: "",
    });
    const stepUpOrder = state.stepUp.mock.invocationCallOrder[0];
    const updateOrder = state.updateMutate.mock.invocationCallOrder[0];
    if (stepUpOrder === undefined || updateOrder === undefined) {
      throw new Error("expected both step-up and save to have been called");
    }
    expect(stepUpOrder).toBeLessThan(updateOrder);
  });

  it("does not step up or save a changed mode without a password", async () => {
    renderPanel();
    changeMode("direct_llm");
    clickSave();

    await waitFor(() => expect(state.toastError).toHaveBeenCalled());
    expect(state.toastError).toHaveBeenCalledWith(
      "Enter your Morrow password first.",
      expect.objectContaining({
        description: expect.stringContaining("step-up"),
      }),
    );
    expect(state.stepUp).not.toHaveBeenCalled();
    expect(state.updateMutate).not.toHaveBeenCalled();
  });

  it("does not save when the step-up confirmation fails", async () => {
    state.stepUp.mockRejectedValue(new Error("Step-up failed."));
    renderPanel();
    fillPassword();
    changeMode("direct_llm");
    clickSave();

    await waitFor(() => expect(state.toastError).toHaveBeenCalled());
    expect(state.toastError).toHaveBeenCalledWith("Step-up failed.");
    expect(state.stepUp).toHaveBeenCalledTimes(1);
    expect(state.updateMutate).not.toHaveBeenCalled();
  });

  it("shows proposal notifications on when the setting is absent (effective default)", () => {
    state.settings = {
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
      hermesGatewayUrl: "",
    };
    renderPanel();
    expect(proposalSwitch().getAttribute("aria-checked")).toBe("true");
    expect(proposalSwitch().hasAttribute("disabled")).toBe(false);
  });

  it("shows proposal notifications off when the stored setting is false", () => {
    state.settings = {
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
      hermesGatewayUrl: "",
      hermesNotifyProposals: false,
    };
    renderPanel();
    expect(proposalSwitch().getAttribute("aria-checked")).toBe("false");
  });

  it("disables the proposal switch while Hermes mode is off", () => {
    renderPanel();
    // Default fixture is mode "off"; absent setting still shows ON.
    expect(proposalSwitch().getAttribute("aria-checked")).toBe("true");
    expect(proposalSwitch().hasAttribute("disabled")).toBe(true);
    changeMode("direct_llm");
    expect(proposalSwitch().hasAttribute("disabled")).toBe(false);
  });

  it("steps up and writes false when toggling notifications off from the absent default", async () => {
    state.settings = {
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
      hermesGatewayUrl: "",
    };
    renderPanel();
    fillPassword();
    clickProposalSwitch();
    expect(proposalSwitch().getAttribute("aria-checked")).toBe("false");
    clickSave();

    await waitFor(() => expect(state.stepUp).toHaveBeenCalledTimes(1));
    expect(state.stepUp).toHaveBeenCalledWith("correct-password");
    await waitFor(() => expect(state.updateMutate).toHaveBeenCalledTimes(1));
    expect(state.updateMutate).toHaveBeenCalledWith({
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
      hermesGatewayUrl: "",
      hermesNotifyProposals: false,
    });
    const stepUpOrder = state.stepUp.mock.invocationCallOrder[0];
    const updateOrder = state.updateMutate.mock.invocationCallOrder[0];
    if (stepUpOrder === undefined || updateOrder === undefined) {
      throw new Error("expected both step-up and save to have been called");
    }
    expect(stepUpOrder).toBeLessThan(updateOrder);
  });

  it("writes true when toggling notifications on from a stored false", async () => {
    state.settings = {
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
      hermesGatewayUrl: "",
      hermesNotifyProposals: false,
    };
    renderPanel();
    fillPassword();
    clickProposalSwitch();
    clickSave();

    await waitFor(() => expect(state.updateMutate).toHaveBeenCalledTimes(1));
    expect(state.updateMutate).toHaveBeenCalledWith({
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
      hermesGatewayUrl: "",
      hermesNotifyProposals: true,
    });
    expect(state.stepUp).toHaveBeenCalledTimes(1);
  });

  it("omits the key and skips step-up when the absent default is untouched", async () => {
    state.settings = {
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
      hermesGatewayUrl: "",
    };
    renderPanel();
    fillPassword();
    clickSave();

    await waitFor(() => expect(state.updateMutate).toHaveBeenCalledTimes(1));
    const payload = state.updateMutate.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(payload).not.toHaveProperty("hermesNotifyProposals");
    expect(payload).toEqual({
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
      hermesGatewayUrl: "",
    });
    expect(state.stepUp).not.toHaveBeenCalled();
  });

  it("does not save a notification toggle without a password (step-up required)", async () => {
    state.settings = {
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
      hermesGatewayUrl: "",
    };
    renderPanel();
    clickProposalSwitch();
    clickSave();

    await waitFor(() => expect(state.toastError).toHaveBeenCalled());
    expect(state.toastError).toHaveBeenCalledWith(
      "Enter your Morrow password first.",
      expect.objectContaining({
        description: expect.stringContaining("step-up"),
      }),
    );
    expect(state.stepUp).not.toHaveBeenCalled();
    expect(state.updateMutate).not.toHaveBeenCalled();
  });

  it("labels each MCP token revoke button with the token name", () => {
    state.tokens = [
      {
        id: "tok-1",
        name: "Laptop Hermes",
        revokedAt: null,
        createdAt: "2026-07-01T00:00:00.000Z",
        lastUsedAt: null,
        scopes: ["propose"],
        expiresAt: null,
      },
    ];
    renderPanel();
    const revoke = screen.getByRole("button", {
      name: "Revoke MCP token Laptop Hermes",
    });
    expect(revoke.textContent?.trim()).toBe("Revoke");
  });

  it("saves without stepping up when nothing changed", async () => {
    renderPanel();
    fillPassword();
    clickSave();

    await waitFor(() => expect(state.updateMutate).toHaveBeenCalledTimes(1));
    expect(state.updateMutate).toHaveBeenCalledWith({
      hermesMode: "off",
      hermesApprovalPolicy: "always_review",
      hermesGatewayUrl: "",
    });
    expect(state.stepUp).not.toHaveBeenCalled();
  });
});
