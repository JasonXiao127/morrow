// @vitest-environment jsdom
import { TextEncoder } from "node:util";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HermesPocketBar } from "@/components/HermesPocketBar";
import { askHermesStream } from "@/lib/hermes";

const state = vi.hoisted(() => ({
  toast: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: Object.assign(state.toast, {
    error: state.toastError,
    success: state.toastSuccess,
  }),
}));

// Keep the real streaming hook/parser; only pin the settings query.
vi.mock("@/lib/hermes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/hermes")>();
  return {
    ...actual,
    useHermesSettings: () => ({
      data: {
        mode: "direct_llm",
        approvalPolicy: "always_review",
        gatewayUrl: null,
        llmConfigured: true,
        model: "gpt-test",
        available: true,
      },
      isLoading: false,
    }),
  };
});

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    lists: [],
    tasks: [],
    dailyNotes: [],
    user: { id: "user-1", role: "owner", timezone: "UTC" },
    bootstrap: { user: { role: "owner" }, mcpTenancy: "owner" },
  }),
}));

vi.mock("@/lib/proposals", () => ({
  usePlanMyDay: () => ({ mutate: vi.fn(), isPending: false }),
  useProposal: (proposalId: string) => ({
    data: {
      proposal: {
        id: proposalId,
        summary: "Test proposal",
        status: "pending",
        operations: [],
        preview: [],
      },
    },
  }),
}));

vi.mock("@/components/ProposalCard", () => ({
  ProposalCard: ({ proposal }: { proposal: { id: string } }) => (
    <div data-testid="inline-proposal">Proposal {proposal.id}</div>
  ),
}));

vi.mock("@tanstack/react-router", () => ({
  useRouterState: ({
    select,
  }: {
    select: (state: { location: { pathname: string } }) => unknown;
  }) => select({ location: { pathname: "/today" } }),
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({
    selectedTaskId: null,
    openProposal: vi.fn(),
  }),
}));

let controller: ReadableStreamDefaultController<Uint8Array>;
let requestSignal: AbortSignal | null = null;

function installStream(): void {
  const body = new ReadableStream<Uint8Array>({
    start(source) {
      controller = source;
    },
  });
  const fetchMock = vi.fn(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestSignal = init?.signal ?? null;
      requestSignal?.addEventListener("abort", () => {
        try {
          controller.error(new DOMException("Aborted", "AbortError"));
        } catch {
          // The stream may already be closed.
        }
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    },
  );
  vi.stubGlobal("fetch", fetchMock);
}

function sendFrame(event: string, data: unknown): void {
  controller.enqueue(
    new TextEncoder().encode(
      `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
    ),
  );
}

function renderPocket() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <HermesPocketBar />
    </QueryClientProvider>,
  );
}

function submit(message: string): void {
  const input = screen.getByLabelText("Ask Hermes");
  fireEvent.change(input, { target: { value: message } });
  fireEvent.submit(input.closest("form") as HTMLFormElement);
}

afterEach(() => {
  cleanup();
  requestSignal = null;
  vi.unstubAllGlobals();
});

describe("HermesPocketBar composer", () => {
  it("uses the accent border on the whole textbox and drops the sparkle", () => {
    renderPocket();

    const input = screen.getByLabelText("Ask Hermes");
    const composer = input.parentElement;

    expect(composer).not.toBeNull();
    expect(composer?.className).toContain("border-accent/50");
    expect(composer?.className).toContain("focus-within:border-accent");
    expect(composer?.textContent).not.toContain("✨");
  });
});

describe("HermesPocketBar live progress", () => {
  it("shows the sent prompt immediately and updates stages live", async () => {
    installStream();
    renderPocket();

    submit("Plan my afternoon");

    expect(await screen.findByText("Plan my afternoon")).toBeTruthy();
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.getByText("Sending to Hermes…")).toBeTruthy();

    await act(async () => {
      sendFrame("progress", {
        stage: "preparing",
        label: "Reading workspace context…",
        elapsedMs: 30,
      });
    });
    expect(await screen.findByText("Reading workspace context…")).toBeTruthy();
    expect(screen.getByText("Workspace context")).toBeTruthy();

    await act(async () => {
      sendFrame("progress", {
        stage: "connecting",
        label: "Contacting gpt-test…",
        elapsedMs: 2_400,
      });
    });
    expect(await screen.findByText("Contacting gpt-test…")).toBeTruthy();
    expect(screen.getByText("Contacting Hermes")).toBeTruthy();
    const elapsedText = screen.getByTestId("hermes-elapsed").textContent ?? "";
    const [minutes = 0, seconds = 0] = elapsedText.split(":").map(Number);
    expect(minutes * 60 + seconds).toBeGreaterThanOrEqual(2);

    await act(async () => {
      sendFrame("progress", {
        stage: "waiting",
        label: "Waiting for Hermes…",
        elapsedMs: 2_500,
      });
    });
    expect(await screen.findByText("Waiting for Hermes…")).toBeTruthy();
    expect(screen.getByText("Generating response")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Stop waiting for Hermes" }),
    ).toBeTruthy();
  });

  it("aborts the request without an error toast when Stop is pressed", async () => {
    installStream();
    renderPocket();

    submit("Take your time");

    expect(await screen.findByText("Take your time")).toBeTruthy();
    await act(async () => {
      sendFrame("progress", {
        stage: "waiting",
        label: "Waiting for Hermes…",
        elapsedMs: 1_200,
      });
    });
    expect(await screen.findByText("Waiting for Hermes…")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Stop waiting for Hermes" }),
    );

    await waitFor(() => expect(requestSignal?.aborted).toBe(true));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(screen.queryByText("Take your time")).toBeNull();
    expect(state.toastError).not.toHaveBeenCalled();
  });

  it("renders the completed exchange and inline proposal", async () => {
    installStream();
    renderPocket();

    submit("Plan my afternoon");

    expect(await screen.findByText("Plan my afternoon")).toBeTruthy();
    await act(async () => {
      sendFrame("progress", {
        stage: "preparing",
        label: "Reading workspace context…",
        elapsedMs: 20,
      });
      sendFrame("progress", {
        stage: "connecting",
        label: "Contacting gpt-test…",
        elapsedMs: 90,
      });
      sendFrame("progress", {
        stage: "waiting",
        label: "Waiting for Hermes…",
        elapsedMs: 120,
      });
      sendFrame("progress", {
        stage: "proposal",
        label: "Preparing proposal…",
        elapsedMs: 3_200,
      });
      sendFrame("done", {
        reply: "Here is the plan.",
        proposal: {
          proposalId: "prop-1",
          status: "pending",
          appliedImmediately: false,
          operationCount: 1,
          reviewUrl: "/?review=prop-1",
          summary: "Plan",
        },
        mode: "direct_llm",
        persisted: false,
        elapsedMs: 3_300,
      });
      controller.close();
    });

    expect(await screen.findByText("Here is the plan.")).toBeTruthy();
    expect(screen.getByText("Plan my afternoon")).toBeTruthy();
    expect(screen.getByText("Hermes")).toBeTruthy();
    expect((await screen.findByTestId("inline-proposal")).textContent).toContain(
      "prop-1",
    );
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("accepts a plain JSON fallback when the endpoint does not stream", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              reply: "Fallback answer.",
              proposal: null,
              mode: "direct_llm",
              persisted: false,
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          ),
      ),
    );

    await expect(
      askHermesStream({
        prompt: "Hello",
        context: { activeView: "today" },
      }),
    ).resolves.toMatchObject({
      reply: "Fallback answer.",
      mode: "direct_llm",
      persisted: false,
    });
  });
});
