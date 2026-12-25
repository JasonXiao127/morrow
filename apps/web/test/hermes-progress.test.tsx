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
import {
  askHermesStream,
  hermesTurnsForRequest,
  HERMES_MAX_TURN_CHARS,
  HERMES_MAX_TURNS,
} from "@/lib/hermes";
import {
  clearHermesThread,
  HERMES_THREAD_STORAGE_KEY,
  loadHermesThread,
  saveHermesThread,
} from "@/lib/hermes-thread";
import {
  getActiveHermesAsk,
  resetActiveHermesAsk,
} from "@/lib/hermes-active";
import { MemoryStorage } from "./helpers.js";

const state = vi.hoisted(() => ({
  toast: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  // Mutable account/route for the mocked app data + router below (the
  // cross-account and fresh-retry-context tests flip these mid-test).
  pocketUserId: "user-1" as string | null,
  pocketRole: "owner" as "owner" | "member",
  pocketPathname: "/today",
  shellCloseRail: vi.fn(),
  hermesAvailable: true,
  planPending: false,
  planMutate: vi.fn(),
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
        available: state.hermesAvailable,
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
    user: state.pocketUserId
      ? { id: state.pocketUserId, role: state.pocketRole, timezone: "UTC" }
      : null,
    bootstrap: {
      user: { role: state.pocketRole },
      mcpTenancy: "owner",
    },
  }),
}));

vi.mock("@/lib/proposals", () => ({
  usePlanMyDay: () => ({
    mutate: state.planMutate,
    isPending: state.planPending,
  }),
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
  }) => select({ location: { pathname: state.pocketPathname } }),
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({
    selectedTaskId: null,
    openProposal: vi.fn(),
    closeRail: state.shellCloseRail,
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

/** Flush the two nested animation frames scheduled by the Escape restore. */
async function flushDeferredRestore(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => resolve());
      });
    });
  });
}

interface CapturedAskPayload {
  prompt: string;
  turns?: Array<{ role: string; text: string }>;
  context?: {
    activeView?: string;
    activeDate?: string | null;
    dailyNote?: string | null;
  };
}

/** JSON-fallback fake transport: captures each request body, replies in order. */
function installJsonFakeTransport(
  replies: string[],
  captured: CapturedAskPayload[],
): void {
  let call = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured.push(
        JSON.parse(String(init?.body ?? "{}")) as CapturedAskPayload,
      );
      const reply = replies[call] ?? "extra reply";
      call += 1;
      return new Response(
        JSON.stringify({
          reply,
          proposal: null,
          mode: "direct_llm",
          persisted: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }),
  );
}

interface DeferredTransport {
  resolve: (reply: string, proposal?: unknown) => void;
  reject: (error: unknown) => void;
  signal: () => AbortSignal | null;
}

function installDeferredJsonTransport(
  options: { rejectOnAbort?: boolean } = {},
): DeferredTransport {
  let resolveResponse: ((response: Response) => void) | null = null;
  let rejectResponse: ((reason?: unknown) => void) | null = null;
  vi.stubGlobal(
    "fetch",
    vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      requestSignal = init?.signal ?? null;
      if (options.rejectOnAbort !== false) {
        init?.signal?.addEventListener("abort", () => {
          rejectResponse?.(new DOMException("Aborted", "AbortError"));
        });
      }
      return new Promise<Response>((resolve, reject) => {
        resolveResponse = resolve;
        rejectResponse = reject;
      });
    }),
  );
  return {
    resolve: (reply, proposal = null) => {
      resolveResponse?.(
        new Response(
          JSON.stringify({
            reply,
            proposal,
            mode: "direct_llm",
            persisted: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    },
    reject: (error) => {
      rejectResponse?.(error);
    },
    signal: () => requestSignal,
  };
}

function progressbar(): HTMLElement {
  return screen.getByRole("progressbar");
}

function progressFillWidth(): string {
  return (progressbar().firstElementChild as HTMLElement).style.width;
}

const originalMatchMedia = Object.getOwnPropertyDescriptor(
  window,
  "matchMedia",
);

afterEach(() => {
  cleanup();
  resetActiveHermesAsk();
  window.sessionStorage.clear();
  state.shellCloseRail.mockClear();
  state.planMutate.mockClear();
  requestSignal = null;
  state.pocketUserId = "user-1";
  state.pocketRole = "owner";
  state.pocketPathname = "/today";
  state.hermesAvailable = true;
  state.planPending = false;
  if (originalMatchMedia) {
    Object.defineProperty(window, "matchMedia", originalMatchMedia);
  } else {
    delete (window as unknown as Record<string, unknown>).matchMedia;
  }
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
    // Enter-during-pending hint: the draft is kept, sending is paused.
    expect(
      screen.getByText(/Sending paused while Hermes responds/),
    ).toBeTruthy();
    // No SSE frame yet (also the JSON-fallback pending state): the track is
    // rendered but indeterminate, so aria-valuenow must be absent.
    expect(progressbar().getAttribute("aria-valuenow")).toBeNull();
    expect(progressbar().getAttribute("aria-valuemin")).toBe("0");
    expect(progressbar().getAttribute("aria-valuemax")).toBe("100");

    await act(async () => {
      sendFrame("progress", {
        stage: "preparing",
        label: "Reading workspace context…",
        elapsedMs: 30,
      });
    });
    expect(await screen.findByText("Reading workspace context…")).toBeTruthy();
    expect(screen.getByText("Workspace context")).toBeTruthy();
    // Steps list is exposed to AT (browseable, labelled) and the pending
    // card lives OUTSIDE the thread aria-live region (sibling after the
    // scroll container), so progress does not re-announce through the
    // thread's polite live region.
    const stepsList =
      document.querySelector('ol[aria-label="Hermes progress steps"]');
    expect(stepsList).toBeTruthy();
    expect(stepsList?.getAttribute("aria-hidden")).toBeNull();
    expect(
      screen.getByRole("status").closest("[data-hermes-thread]"),
    ).toBeNull();
    expect(progressbar().getAttribute("aria-valuenow")).toBe("15");
    expect(progressFillWidth()).toBe("15%");

    await act(async () => {
      sendFrame("progress", {
        stage: "connecting",
        label: "Contacting gpt-test…",
        elapsedMs: 2_400,
      });
    });
    expect(await screen.findByText("Contacting gpt-test…")).toBeTruthy();
    expect(screen.getByText("Contacting Hermes")).toBeTruthy();
    expect(progressbar().getAttribute("aria-valuenow")).toBe("35");
    expect(progressFillWidth()).toBe("35%");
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
    // Waiting is indeterminate: fixed 55% base with a CSS sweep animation
    // (no width-creep with elapsed time), and aria-valuenow stays absent.
    expect(progressbar().getAttribute("aria-valuenow")).toBeNull();
    expect(progressFillWidth()).toBe("55%");
    const waitingFill = progressbar().firstElementChild as HTMLElement;
    expect(waitingFill.getAttribute("data-indeterminate")).toBe("true");
    expect(waitingFill.className).toContain("hermes-progress-indeterminate");
    expect(
      screen.getByRole("button", { name: "Stop waiting for Hermes" }),
    ).toBeTruthy();

    await act(async () => {
      sendFrame("progress", {
        stage: "waiting",
        label: "Waiting for Hermes…",
        elapsedMs: 90_000,
      });
    });
    expect(await screen.findByText("Waiting for Hermes…")).toBeTruthy();
    // No width-creep: still the fixed 55% indeterminate base at 90s.
    expect(progressbar().getAttribute("aria-valuenow")).toBeNull();
    expect(progressFillWidth()).toBe("55%");

    await act(async () => {
      sendFrame("progress", {
        stage: "proposal",
        label: "Preparing proposal…",
        elapsedMs: 91_000,
      });
    });
    expect(await screen.findByText("Preparing proposal…")).toBeTruthy();
    expect(progressbar().getAttribute("aria-valuenow")).toBe("92");
    expect(progressFillWidth()).toBe("92%");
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
    // Stop retains the user turn in-thread with a Retry action (no alert,
    // no error toast: stopping is not a failure).
    expect(screen.getByText("Take your time")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Retry" }),
    ).toBeTruthy();
    expect(screen.getByText(/Stopped before Hermes replied/)).toBeTruthy();
    expect(state.toastError).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    // Focus returns to the composer instead of dropping to <body> when the
    // focused Stop button unmounts.
    expect(document.activeElement).toBe(screen.getByLabelText("Ask Hermes"));
  });

  it("never regresses the progress label when an earlier-stage frame arrives late", async () => {
    installStream();
    renderPocket();

    submit("Monotonic check");
    expect(await screen.findByText("Monotonic check")).toBeTruthy();

    await act(async () => {
      sendFrame("progress", {
        stage: "waiting",
        label: "Waiting for Hermes…",
        elapsedMs: 2_500,
      });
    });
    expect(await screen.findByText("Waiting for Hermes…")).toBeTruthy();

    await act(async () => {
      sendFrame("progress", {
        stage: "preparing",
        label: "Reading workspace context…",
        elapsedMs: 9_999,
      });
    });
    // The late preparing frame must not replay the label or the determinate
    // bar value; only the elapsed clock may advance.
    expect(screen.getByText("Waiting for Hermes…")).toBeTruthy();
    expect(screen.queryByText("Reading workspace context…")).toBeNull();
    expect(progressbar().getAttribute("aria-valuenow")).toBeNull();
  });

  it("disables Clear while an ask is pending so its late reply cannot resurrect a cleared thread", async () => {
    let secondController: ReadableStreamDefaultController<Uint8Array> | null =
      null;
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        call += 1;
        if (call === 1) {
          return new Response(
            JSON.stringify({
              reply: "First answer.",
              proposal: null,
              mode: "direct_llm",
              persisted: false,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const body = new ReadableStream<Uint8Array>({
          start(source) {
            secondController = source;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      }),
    );
    renderPocket();

    submit("Question one");
    expect(await screen.findByText("First answer.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(
      (screen.getByRole("button", { name: "Clear" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    submit("Question two");
    expect(await screen.findByText("Question two")).toBeTruthy();
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Clear" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true),
    );

    await act(async () => {
      secondController?.enqueue(
        new TextEncoder().encode(
          `event: done\ndata: ${JSON.stringify({
            reply: "Second answer.",
            proposal: null,
            mode: "direct_llm",
            persisted: false,
          })}\n\n`,
        ),
      );
      secondController?.close();
    });
    expect(await screen.findByText("Second answer.")).toBeTruthy();
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Clear" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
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

describe("hermesTurnsForRequest", () => {
  it("slices the payload to the last HERMES_MAX_TURNS messages without mutating", () => {
    const turns = [
      { role: "user" as const, text: "u1" },
      { role: "assistant" as const, text: "a1" },
      { role: "user" as const, text: "u2" },
      { role: "assistant" as const, text: "a2" },
      { role: "user" as const, text: "u3" },
      { role: "assistant" as const, text: "a3" },
    ];

    expect(HERMES_MAX_TURNS).toBe(3);
    expect(hermesTurnsForRequest(turns)).toEqual(turns.slice(-3));
    expect(turns).toHaveLength(6);
  });

  it("clips outbound turns over HERMES_MAX_TURN_CHARS without mutating display turns", () => {
    expect(HERMES_MAX_TURN_CHARS).toBe(4000);
    const longReply = "r".repeat(8000);
    const atCap = "c".repeat(HERMES_MAX_TURN_CHARS);
    const turns = [
      { role: "user" as const, text: "question" },
      { role: "assistant" as const, text: longReply },
      { role: "assistant" as const, text: atCap },
    ];

    const sent = hermesTurnsForRequest(turns);

    expect(sent).toHaveLength(3);
    expect(sent[0]).toEqual(turns[0]);
    expect(sent[1]).toEqual({
      role: "assistant",
      text: longReply.slice(0, HERMES_MAX_TURN_CHARS),
    });
    expect(sent[1]?.text).toHaveLength(HERMES_MAX_TURN_CHARS);
    expect(sent[2]).toEqual({ role: "assistant", text: atCap });
    // Display/sessionStorage copies keep the full 8,000-char reply.
    expect(turns[1]?.text).toBe(longReply);
    expect(turns[1]?.text).toHaveLength(8000);
  });
});

describe("HermesPocketBar thread windowing", () => {
  it("keeps every bubble visible across four exchanges while sent turns respect the server cap", async () => {
    const captured: CapturedAskPayload[] = [];
    installJsonFakeTransport(
      ["Answer one", "Answer two", "Answer three", "Answer four"],
      captured,
    );
    renderPocket();

    submit("Question one");
    expect(await screen.findByText("Answer one")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());

    submit("Question two");
    expect(await screen.findByText("Answer two")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    // The first user bubble used to vanish here under the shared slice(-3).
    expect(screen.getByText("Question one")).toBeTruthy();

    submit("Question three");
    expect(await screen.findByText("Answer three")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(screen.getByText("Question one")).toBeTruthy();

    submit("Question four");
    expect(await screen.findByText("Answer four")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());

    // Display state is never windowed: all eight bubbles remain visible.
    for (const text of [
      "Question one",
      "Answer one",
      "Question two",
      "Answer two",
      "Question three",
      "Answer three",
      "Question four",
      "Answer four",
    ]) {
      expect(screen.getAllByText(text).length).toBeGreaterThanOrEqual(1);
    }

    expect(captured).toHaveLength(4);
    // Server-schema simulation (routesHermes `askSchema`): `turns` is an
    // array of individual {role, text} messages capped at 3 entries, each
    // text 1..4000 chars. Anything beyond that would be rejected with 400.
    for (const payload of captured) {
      const sent = payload.turns ?? [];
      expect(sent.length).toBeLessThanOrEqual(HERMES_MAX_TURNS);
      for (const turn of sent) {
        expect(["user", "assistant"]).toContain(turn.role);
        expect(turn.text.length).toBeGreaterThanOrEqual(1);
        expect(turn.text.length).toBeLessThanOrEqual(4000);
      }
    }
    expect(captured[0]?.turns).toEqual([]);
    expect(captured[1]?.turns).toEqual([
      { role: "user", text: "Question one" },
      { role: "assistant", text: "Answer one" },
    ]);
    // Only the last three messages are sent, even though all six prior
    // bubbles are still on screen.
    expect(captured[3]?.turns).toEqual([
      { role: "assistant", text: "Answer two" },
      { role: "user", text: "Question three" },
      { role: "assistant", text: "Answer three" },
    ]);
    expect(captured[3]?.prompt).toBe("Question four");
  });
});

describe("HermesPocketBar inline errors", () => {
  it("shows the gateway failure inline, clears it on the next send, and suppresses the duplicate toast", async () => {
    state.toastError.mockClear();
    let call = 0;
    let retryController: ReadableStreamDefaultController<Uint8Array> | null =
      null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        call += 1;
        if (call === 1) {
          const body = new ReadableStream<Uint8Array>({
            start(source) {
              source.enqueue(
                new TextEncoder().encode(
                  `event: error\ndata: ${JSON.stringify({
                    status: 503,
                    code: "hermes_upstream_error",
                    detail: "Hermes gateway unreachable.",
                  })}\n\n`,
                ),
              );
              source.close();
            },
          });
          return new Response(body, {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          });
        }
        const body = new ReadableStream<Uint8Array>({
          start(source) {
            retryController = source;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      }),
    );
    renderPocket();

    submit("Will fail");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Hermes gateway unreachable.");
    // The failed prompt stays visible in-thread with a Retry action.
    expect(screen.getByText("Will fail")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(state.toastError).not.toHaveBeenCalled();

    submit("Retry please");
    // Cleared as soon as the next send starts, while still pending.
    expect(await screen.findByText("Retry please")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    await act(async () => {
      retryController?.enqueue(
        new TextEncoder().encode(
          `event: done\ndata: ${JSON.stringify({
            reply: "Recovered answer.",
            proposal: null,
            mode: "direct_llm",
            persisted: false,
          })}\n\n`,
        ),
      );
      retryController?.close();
    });

    expect(await screen.findByText("Recovered answer.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(state.toastError).not.toHaveBeenCalled();
  });

  it("shows no inline error after a successful ask", async () => {
    state.toastError.mockClear();
    const captured: CapturedAskPayload[] = [];
    installJsonFakeTransport(["All good."], captured);
    renderPocket();

    submit("Just checking");
    expect(await screen.findByText("All good.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(state.toastError).not.toHaveBeenCalled();
  });

  it("keeps the failed prompt with Retry; retrying resends the same payload and commits one user turn", async () => {
    state.toastError.mockClear();
    const captured: CapturedAskPayload[] = [];
    let call = 0;
    let retryController: ReadableStreamDefaultController<Uint8Array> | null =
      null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        captured.push(
          JSON.parse(String(init?.body ?? "{}")) as CapturedAskPayload,
        );
        call += 1;
        if (call === 1) {
          return new Response(
            JSON.stringify({
              reply: "First answer.",
              proposal: null,
              mode: "direct_llm",
              persisted: false,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (call === 2) {
          // BADJSON-style failure: SSE error frame.
          const body = new ReadableStream<Uint8Array>({
            start(source) {
              source.enqueue(
                new TextEncoder().encode(
                  `event: error\ndata: ${JSON.stringify({
                    status: 502,
                    code: "hermes_bad_response",
                    detail: "The Hermes gateway returned an unreadable response.",
                  })}\n\n`,
                ),
              );
              source.close();
            },
          });
          return new Response(body, {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          });
        }
        const body = new ReadableStream<Uint8Array>({
          start(source) {
            retryController = source;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      }),
    );
    renderPocket();

    submit("Question one");
    expect(await screen.findByText("First answer.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());

    submit("BADJSON please");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("unreadable response");
    // Failed user bubble retained in-thread, with Retry; prior turns intact.
    expect(screen.getByText("BADJSON please")).toBeTruthy();
    expect(screen.getByText("Question one")).toBeTruthy();
    expect(screen.getByText("First answer.")).toBeTruthy();
    const retryButton = screen.getByRole("button", { name: "Retry" });

    // Double-clicking Retry must not submit twice while pending.
    fireEvent.click(retryButton);
    fireEvent.click(retryButton);
    expect(await screen.findByText("BADJSON please")).toBeTruthy();
    expect(captured).toHaveLength(3);
    expect(captured[2]?.prompt).toBe("BADJSON please");
    // Same payload turns as the failed attempt (prior exchange preserved).
    expect(captured[2]?.turns).toEqual(captured[1]?.turns);
    expect(captured[2]?.turns).toEqual([
      { role: "user", text: "Question one" },
      { role: "assistant", text: "First answer." },
    ]);

    await act(async () => {
      retryController?.enqueue(
        new TextEncoder().encode(
          `event: done\ndata: ${JSON.stringify({
            reply: "Recovered answer.",
            proposal: null,
            mode: "direct_llm",
            persisted: false,
          })}\n\n`,
        ),
      );
      retryController?.close();
    });

    expect(await screen.findByText("Recovered answer.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    // Design: exactly one committed user turn for the retried prompt (the
    // failed bubble is superseded by the successful exchange, not doubled).
    expect(screen.getAllByText("BADJSON please")).toHaveLength(1);
    expect(screen.getByText("Question one")).toBeTruthy();
    expect(screen.getByText("First answer.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(state.toastError).not.toHaveBeenCalled();
  });
});

describe("HermesPocketBar settle focus and proposal scroll", () => {
  it("returns focus to the composer after a successful ask settles", async () => {
    const captured: CapturedAskPayload[] = [];
    installJsonFakeTransport(["All good."], captured);
    renderPocket();

    submit("Focus check");
    expect(await screen.findByText("All good.")).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Ask Hermes")),
    );
  });

  it("does not steal focus on settle when the user focused elsewhere while waiting", async () => {
    installStream();
    renderPocket();
    const outside = document.createElement("button");
    outside.type = "button";
    outside.textContent = "Elsewhere";
    document.body.appendChild(outside);
    try {
      submit("Focus check two");
      expect(await screen.findByText("Focus check two")).toBeTruthy();
      outside.focus();
      expect(document.activeElement).toBe(outside);

      await act(async () => {
        sendFrame("done", {
          reply: "Done answer.",
          proposal: null,
          mode: "direct_llm",
          persisted: false,
        });
        controller.close();
      });
      expect(await screen.findByText("Done answer.")).toBeTruthy();
      await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it("scrolls the THREAD container (not the page) when the inline proposal mounts after settle", async () => {
    const scrollIntoView = vi.fn();
    const threadScrollTo = vi.fn();
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    proto["scrollIntoView"] = scrollIntoView;
    proto["scrollTo"] = threadScrollTo;
    try {
      installStream();
      renderPocket();

      submit("Plan with proposal");
      expect(await screen.findByText("Plan with proposal")).toBeTruthy();
      await act(async () => {
        sendFrame("done", {
          reply: "Here is the plan.",
          proposal: {
            proposalId: "prop-scroll",
            status: "pending",
            appliedImmediately: false,
            operationCount: 1,
            reviewUrl: "/?review=prop-scroll",
            summary: "Plan",
          },
          mode: "direct_llm",
          persisted: false,
        });
        controller.close();
      });

      expect(await screen.findByTestId("inline-proposal")).toBeTruthy();
      // The thread container scrolls to its bottom; scrollIntoView (which
      // would also scroll ancestors/the page) is not used when a thread
      // container exists.
      await waitFor(() => expect(threadScrollTo).toHaveBeenCalled());
      expect(threadScrollTo.mock.calls[0]?.[0]).toMatchObject({
        top: expect.any(Number),
      });
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      delete proto["scrollIntoView"];
      delete proto["scrollTo"];
    }
  });
});

/** First request fails (SSE error frame); later requests answer as JSON. */
function installFailThenJsonTransport(
  reply: string,
  captured: CapturedAskPayload[],
): void {
  let call = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured.push(
        JSON.parse(String(init?.body ?? "{}")) as CapturedAskPayload,
      );
      call += 1;
      if (call === 1) {
        const body = new ReadableStream<Uint8Array>({
          start(source) {
            source.enqueue(
              new TextEncoder().encode(
                `event: error\ndata: ${JSON.stringify({
                  status: 503,
                  code: "hermes_upstream_error",
                  detail: "Hermes gateway unreachable.",
                })}\n\n`,
              ),
            );
            source.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      }
      return new Response(
        JSON.stringify({ reply, proposal: null, mode: "direct_llm", persisted: false }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }),
  );
}

describe("HermesPocketBar failure bubble (U4)", () => {
  it("announces once (alert inside aria-live=off wrapper) and focuses Retry on failure settle", async () => {
    const captured: CapturedAskPayload[] = [];
    installFailThenJsonTransport("Recovered answer.", captured);
    renderPocket();

    submit("Will fail");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Hermes gateway unreachable.");
    // Single announcement: the bubble wrapper opts out of the thread's
    // polite live region; role=alert remains the assertive announcer.
    expect(alert.closest('[aria-live="off"]')).toBeTruthy();
    const thread = document.querySelector("[data-hermes-thread]");
    expect(thread?.getAttribute("aria-live")).toBe("polite");
    expect(thread?.contains(alert.closest('[aria-live="off"]'))).toBe(true);
    // Failure settle lands focus on Retry, not the composer.
    const retry = screen.getByRole("button", { name: "Retry" });
    await waitFor(() => expect(document.activeElement).toBe(retry));
  });

  it("Clear restores the failed prompt into the composer before clearing", async () => {
    const captured: CapturedAskPayload[] = [];
    installFailThenJsonTransport("Recovered answer.", captured);
    renderPocket();

    submit("Bring this text back");
    expect(await screen.findByRole("alert")).toBeTruthy();
    const composer = screen.getByLabelText(
      "Ask Hermes",
    ) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "unrelated draft" } });

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(composer.value).toBe("Bring this text back");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Bring this text back")).toBe(composer);
  });

  it("Retry resends prompt+prior turns with a FRESHLY built context", async () => {
    const captured: CapturedAskPayload[] = [];
    installFailThenJsonTransport("Recovered answer.", captured);
    const { rerender } = renderPocket();

    submit("Context check");
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(captured[0]?.context?.activeView).toBe("today");

    // The user navigates before retrying (router change re-renders the
    // pocket with the new view): the retry must read the new view, not
    // replay the failed attempt's captured context.
    state.pocketPathname = "/inbox";
    rerender(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false } },
          })
        }
      >
        <HermesPocketBar />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("Recovered answer.")).toBeTruthy();
    expect(captured).toHaveLength(2);
    expect(captured[1]?.prompt).toBe("Context check");
    expect(captured[1]?.turns).toEqual(captured[0]?.turns);
    expect(captured[1]?.context?.activeView).toBe("inbox");
  });
});

describe("HermesPocketBar coarse-pointer settle (U3)", () => {
  it("does not refocus the composer after settle on a coarse pointer (IME reshow guard)", async () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        media: query,
        matches: query.includes("pointer: coarse"),
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: () => true,
      }),
    });
    const captured: CapturedAskPayload[] = [];
    installJsonFakeTransport(["All good."], captured);
    renderPocket();

    submit("Coarse check");
    expect(await screen.findByText("All good.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    // <body> branch dropped: focus stays off the composer (no IME reshow).
    expect(document.activeElement).not.toBe(screen.getByLabelText("Ask Hermes"));
    expect(document.activeElement).toBe(document.body);
  });
});

describe("HermesPocketBar cross-account reset (U6)", () => {
  it("rerendering with a different user resets turns and composer", async () => {
    const captured: CapturedAskPayload[] = [];
    installJsonFakeTransport(["Account one answer"], captured);
    const { rerender } = renderPocket();

    submit("Account one question");
    expect(await screen.findByText("Account one answer")).toBeTruthy();
    await waitFor(() =>
      expect(
        window.sessionStorage.getItem(HERMES_THREAD_STORAGE_KEY),
      ).not.toBeNull(),
    );

    state.pocketUserId = "user-2";
    rerender(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false } },
          })
        }
      >
        <HermesPocketBar />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.queryByText("Account one answer")).toBeNull(),
    );
    expect(screen.queryByText("Account one question")).toBeNull();
    expect(
      (screen.getByLabelText("Ask Hermes") as HTMLTextAreaElement).value,
    ).toBe("");
    await waitFor(() =>
      expect(
        window.sessionStorage.getItem(HERMES_THREAD_STORAGE_KEY),
      ).toBeNull(),
    );
  });

  it("ignores a stored thread owned by another account and discards it", () => {
    saveHermesThread("user-1", {
      turns: [
        { role: "user", text: "user-1 secret" },
        { role: "assistant", text: "user-1 reply" },
      ],
      exchange: {
        prompt: "user-1 secret",
        reply: "user-1 reply",
        proposalId: null,
      },
    });
    state.pocketUserId = "user-2";
    renderPocket();

    expect(screen.queryByText("user-1 secret")).toBeNull();
    expect(screen.queryByText("user-1 reply")).toBeNull();
    expect(
      window.sessionStorage.getItem(HERMES_THREAD_STORAGE_KEY),
    ).toBeNull();
  });
});

describe("HermesPocketBar session persistence", () => {
  it("restores the same tab session's thread after leaving and sends prior turns as context", async () => {
    const captured: CapturedAskPayload[] = [];
    installJsonFakeTransport(["First answer.", "Second answer."], captured);
    const first = renderPocket();

    submit("Remember this");
    expect(await screen.findByText("First answer.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    first.unmount();

    renderPocket();
    expect(screen.getByText("Remember this")).toBeTruthy();
    expect(screen.getByText("First answer.")).toBeTruthy();

    submit("Follow up");
    expect(await screen.findByText("Second answer.")).toBeTruthy();
    expect(captured[1]?.prompt).toBe("Follow up");
    expect(captured[1]?.turns).toEqual([
      { role: "user", text: "Remember this" },
      { role: "assistant", text: "First answer." },
    ]);
  });

  it("restores the latest proposal card with the thread", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            reply: "I prepared that.",
            proposal: {
              proposalId: "prop-restored",
              status: "pending",
              appliedImmediately: false,
              operationCount: 1,
              reviewUrl: "/?review=prop-restored",
              summary: "Restored proposal",
            },
            mode: "direct_llm",
            persisted: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const first = renderPocket();
    submit("Plan with proposal");
    expect(await screen.findByText("I prepared that.")).toBeTruthy();
    expect(await screen.findByTestId("inline-proposal")).toBeTruthy();
    first.unmount();

    renderPocket();
    expect(screen.getByText("Plan with proposal")).toBeTruthy();
    expect(screen.getByText("I prepared that.")).toBeTruthy();
    expect(await screen.findByTestId("inline-proposal")).toBeTruthy();
  });

  it("Clear removes the persisted session thread so it does not come back", async () => {
    const captured: CapturedAskPayload[] = [];
    installJsonFakeTransport(["Clearable answer."], captured);
    const first = renderPocket();
    submit("Clear me");
    expect(await screen.findByText("Clearable answer.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByText("Clear me")).toBeNull();
    expect(
      window.sessionStorage.getItem(HERMES_THREAD_STORAGE_KEY),
    ).toBeNull();
    first.unmount();

    renderPocket();
    expect(screen.queryByText("Clear me")).toBeNull();
    expect(screen.queryByText("Clearable answer.")).toBeNull();
    expect(screen.getByText("Ask about the day.")).toBeTruthy();
  });

  it("restores a failed ask after unmount and can retry it", async () => {
    const captured: CapturedAskPayload[] = [];
    installFailThenJsonTransport("Recovered answer.", captured);
    const first = renderPocket();

    submit("Failed question");
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Hermes gateway unreachable.",
    );
    first.unmount();

    const view = renderPocket();
    expect(screen.getByText("Failed question")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "Hermes gateway unreachable.",
    );
    expect(loadHermesThread("user-1").failedAsk).toMatchObject({
      prompt: "Failed question",
    });

    // Retry after remount reads the NEW live context, not the old one.
    state.pocketPathname = "/inbox";
    view.rerender(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false } },
          })
        }
      >
        <HermesPocketBar />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Recovered answer.")).toBeTruthy();
    expect(captured).toHaveLength(2);
    expect(captured[1]?.prompt).toBe("Failed question");
    expect(captured[1]?.turns).toEqual([]);
    expect(captured[1]?.context?.activeView).toBe("inbox");
  });

  it("restores a stopped ask after unmount and Clear returns its prompt to the composer", async () => {
    installStream();
    const first = renderPocket();
    submit("Stop me after leaving");
    expect(await screen.findByRole("status")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Stop waiting for Hermes" }),
    );
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(screen.getByText("Stopped before Hermes replied.")).toBeTruthy();
    first.unmount();

    renderPocket();
    expect(screen.getByText("Stop me after leaving")).toBeTruthy();
    expect(screen.getByText("Stopped before Hermes replied.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    const composer = screen.getByLabelText(
      "Ask Hermes",
    ) as HTMLTextAreaElement;
    expect(composer.value).toBe("Stop me after leaving");
    expect(
      window.sessionStorage.getItem(HERMES_THREAD_STORAGE_KEY),
    ).toBeNull();
  });

  it("persists a reply and proposal that resolve after unmount", async () => {
    const transport = installDeferredJsonTransport();
    const first = renderPocket();
    submit("Unmounted pending question");
    expect(await screen.findByRole("status")).toBeTruthy();
    first.unmount();

    transport.resolve("Late answer from Hermes.", {
      proposalId: "prop-late",
      status: "pending",
      appliedImmediately: false,
      operationCount: 1,
      reviewUrl: "/?review=prop-late",
      summary: "Late proposal",
    });
    await waitFor(() =>
      expect(loadHermesThread("user-1").exchange).not.toBeNull(),
    );

    renderPocket();
    expect(screen.getByText("Unmounted pending question")).toBeTruthy();
    expect(screen.getByText("Late answer from Hermes.")).toBeTruthy();
    expect(await screen.findByTestId("inline-proposal")).toBeTruthy();
  });

  it("shows pending status, elapsed time, and a working Stop after remounting mid-request", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const transport = installDeferredJsonTransport();
      const first = renderPocket();
      submit("Still thinking");
      expect(await screen.findByRole("status")).toBeTruthy();
      first.unmount();

      nowSpy.mockReturnValue(1_005_000);
      renderPocket();
      expect(screen.getByText("Still thinking")).toBeTruthy();
      expect(screen.getByRole("status")).toBeTruthy();
      expect(screen.getByTestId("hermes-elapsed").textContent).toBe("0:05");
      expect(
        screen.getByRole("button", { name: "Stop waiting for Hermes" }),
      ).toBeTruthy();

      fireEvent.click(
        screen.getByRole("button", { name: "Stop waiting for Hermes" }),
      );
      await waitFor(() => expect(transport.signal()?.aborted).toBe(true));
      expect(await screen.findByRole("button", { name: "Retry" })).toBeTruthy();
      expect(screen.getByText("Stopped before Hermes replied.")).toBeTruthy();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("persists a rejection that arrives after unmount and shows Retry on remount", async () => {
    const transport = installDeferredJsonTransport();
    const first = renderPocket();
    submit("Will reject later");
    expect(await screen.findByRole("status")).toBeTruthy();
    first.unmount();

    transport.reject(new TypeError("Failed to fetch"));
    await waitFor(() =>
      expect(loadHermesThread("user-1").failedAsk).not.toBeNull(),
    );

    renderPocket();
    expect(screen.getByText("Will reject later")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "Can't reach Morrow",
    );
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("never resurrects a cleared thread when a late response arrives", async () => {
    const transport = installDeferredJsonTransport({ rejectOnAbort: false });
    const first = renderPocket();
    submit("Do not resurrect");
    expect(await screen.findByRole("status")).toBeTruthy();
    first.unmount();

    clearHermesThread();
    expect(getActiveHermesAsk()).toBeNull();
    expect(transport.signal()?.aborted).toBe(true);
    transport.resolve("Stale reply");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      window.sessionStorage.getItem(HERMES_THREAD_STORAGE_KEY),
    ).toBeNull();
    renderPocket();
    expect(screen.queryByText("Do not resurrect")).toBeNull();
    expect(screen.queryByText("Stale reply")).toBeNull();
  });

  it("drops a late reply after an account switch while pending", async () => {
    const transport = installDeferredJsonTransport({ rejectOnAbort: false });
    const view = renderPocket();
    submit("Old account pending");
    expect(await screen.findByRole("status")).toBeTruthy();

    state.pocketUserId = "user-2";
    view.rerender(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false } },
          })
        }
      >
        <HermesPocketBar />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(screen.queryByText("Old account pending")).toBeNull(),
    );
    expect(getActiveHermesAsk()).toBeNull();

    transport.resolve("Old account late reply");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      window.sessionStorage.getItem(HERMES_THREAD_STORAGE_KEY),
    ).toBeNull();
    expect(screen.queryByText("Old account late reply")).toBeNull();
  });

  it("does not abort an active ask when clearing a non-browser mock storage", async () => {
    const transport = installDeferredJsonTransport({ rejectOnAbort: false });
    renderPocket();
    submit("Mock storage check");
    expect(await screen.findByRole("status")).toBeTruthy();
    const activeBefore = getActiveHermesAsk();
    expect(activeBefore).not.toBeNull();

    clearHermesThread(new MemoryStorage());

    expect(getActiveHermesAsk()).toBe(activeBefore);
    expect(transport.signal()?.aborted).toBe(false);
  });

  it("does not wipe stored history on a transient null-user disallowed render", () => {
    saveHermesThread("user-1", {
      turns: [
        { role: "user", text: "Keep me" },
        { role: "assistant", text: "Kept reply" },
      ],
      exchange: null,
      failedAsk: null,
    });
    state.pocketUserId = "user-1";
    state.pocketRole = "member";
    const { rerender } = renderPocket();
    expect(screen.queryByLabelText("Ask Hermes")).toBeNull();
    expect(
      window.sessionStorage.getItem(HERMES_THREAD_STORAGE_KEY),
    ).not.toBeNull();

    state.pocketUserId = null;
    rerender(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false } },
          })
        }
      >
        <HermesPocketBar />
      </QueryClientProvider>,
    );
    expect(
      window.sessionStorage.getItem(HERMES_THREAD_STORAGE_KEY),
    ).not.toBeNull();
  });
});

describe("HermesPocketBar thread auto-scroll (U5)", () => {
  it("auto-scrolls only when already near the bottom (≤80px)", async () => {
    const captured: CapturedAskPayload[] = [];
    installJsonFakeTransport(["A1", "A2", "A3"], captured);
    renderPocket();

    submit("Q1");
    expect(await screen.findByText("A1")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());

    const thread = document.querySelector(
      "[data-hermes-thread]",
    ) as HTMLElement;
    expect(thread).toBeTruthy();
    Object.defineProperties(thread, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 200, configurable: true },
      scrollTop: { value: 0, writable: true, configurable: true },
    });
    const scrollTo = vi.fn();
    Object.defineProperty(thread, "scrollTo", {
      value: scrollTo,
      configurable: true,
      writable: true,
    });

    // Scrolled up reading history: new answers must not yank the thread.
    fireEvent.scroll(thread);
    submit("Q2");
    expect(await screen.findByText("A2")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(scrollTo).not.toHaveBeenCalled();

    // Back near the bottom (1000 - 760 - 200 = 40px ≤ 80px): auto-scroll resumes.
    Object.defineProperty(thread, "scrollTop", {
      value: 760,
      writable: true,
      configurable: true,
    });
    fireEvent.scroll(thread);
    submit("Q3");
    expect(await screen.findByText("A3")).toBeTruthy();
    await waitFor(() => expect(scrollTo).toHaveBeenCalled());
    expect(scrollTo).toHaveBeenCalledWith({ top: 1000 });
  });
});

describe("HermesPocketBar Escape close", () => {
  it("Escape inside the pocket closes it and restores focus to the opener", async () => {
    // Opener in its own root, focused before the pocket mounts (the
    // capture-on-mount path, as for a row/tab that opened the pocket).
    render(<button type="button">Opener row</button>);
    const opener = screen.getByRole("button", { name: "Opener row" });
    opener.focus();

    renderPocket();
    const composer = screen.getByLabelText("Ask Hermes");
    composer.focus();
    expect(document.activeElement).toBe(composer);

    fireEvent.keyDown(composer, { key: "Escape" });

    expect(state.shellCloseRail).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);
    // Flush the deferred second restore while the opener is still mounted
    // so it cannot leak into a later test.
    await flushDeferredRestore();
    expect(document.activeElement).toBe(opener);
  });

  it("does not steal focus on Escape when focus already moved elsewhere", async () => {
    render(<button type="button">Elsewhere</button>);
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    renderPocket();
    // Dispatch Escape from inside the pocket while real focus sits
    // outside it: the close still happens, the restore must not.
    fireEvent.keyDown(screen.getByLabelText("Ask Hermes"), { key: "Escape" });

    expect(state.shellCloseRail).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(elsewhere);
    await flushDeferredRestore();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("non-Escape keys inside the pocket do not close it", () => {
    renderPocket();
    const composer = screen.getByLabelText("Ask Hermes");
    composer.focus();
    fireEvent.keyDown(composer, { key: "a" });
    expect(state.shellCloseRail).not.toHaveBeenCalled();
  });

  it("falls back to the page heading when the desktop opener tab unmounted on collapse", async () => {
    // The opener (e.g. the Hermes rail tab) is captured at mount, then the
    // Escape close collapses the rail and unmounts it. The deferred App
    // restore chain must land on the page heading, not the first task row.
    render(
      <>
        <h1>Today heading</h1>
        <div data-task-id="t1">
          <button type="button">First task row</button>
        </div>
      </>,
    );
    const heading = screen.getByRole("heading", { name: "Today heading" });
    // Plain-DOM opener (outside any React root) so removing it here does
    // not fight RTL cleanup the way removing a rendered node would.
    const opener = document.createElement("button");
    opener.type = "button";
    opener.textContent = "Opener tab";
    document.body.appendChild(opener);
    opener.focus();

    renderPocket();
    const composer = screen.getByLabelText("Ask Hermes");
    // Collapse/unmount removes the opener before the deferred restore.
    opener.remove();
    composer.focus();

    fireEvent.keyDown(composer, { key: "Escape" });

    expect(state.shellCloseRail).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(heading);
    // Flush the deferred second restore.
    await flushDeferredRestore();
    expect(document.activeElement).toBe(heading);
    expect(
      screen.getByRole("button", { name: "First task row" }),
    ).not.toBe(document.activeElement);
  });
});

describe("HermesPocketBar Plan my day while pending (AI off state)", () => {
  it("stays focusable with aria-disabled while pending and ignores clicks", () => {
    state.hermesAvailable = false;
    state.planPending = true;
    renderPocket();

    const button = screen.getByRole("button", { name: "Planning…" });
    button.focus();
    // Focusable (not disabled): focus must not drop to <body> on pending.
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);
    expect(state.planMutate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);
  });

  it("dispatches the deterministic plan when not pending", () => {
    state.hermesAvailable = false;
    state.planPending = false;
    renderPocket();

    const button = screen.getByRole("button", { name: /Plan my day/ });
    expect(button.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(button);
    expect(state.planMutate).toHaveBeenCalledTimes(1);
    expect(state.planMutate).toHaveBeenCalledWith({
      timezone: "UTC",
    });
  });
});
