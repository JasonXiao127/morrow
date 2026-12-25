/**
 * In-app Hermes Pocket client (v1.1).
 *
 * The server is stateless: this client keeps the full thread for display,
 * persisted per browser tab session in `sessionStorage` (see
 * `hermes-thread.ts`), and windows only the request payload
 * (see `HERMES_MAX_TURNS`).
 *
 * `askHermesStream` consumes the live-progress SSE twin of `/hermes/ask` and
 * falls back to the plain JSON contract if a proxy or an older server answers
 * without a stream.
 */
import { useCallback, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  ApiError,
  apiErrorMessage,
  apiFetch,
  dispatchSessionExpired,
  readProblem,
} from "@/api";
import { invalidateTaskQueries } from "./query";

export type HermesMode = "off" | "direct_llm" | "hermes_gateway";
export type HermesApprovalPolicy =
  | "always_review"
  | "auto_apply_simple_adds";

export interface HermesSettings {
  mode: HermesMode;
  approvalPolicy: HermesApprovalPolicy;
  /**
   * Push-notify the owner when Hermes creates a proposal. Optional because
   * older servers omit it; absent means ON (the effective default).
   */
  hermesNotifyProposals?: boolean;
  gatewayUrl: string | null;
  llmConfigured: boolean;
  /**
   * Null for non-owner per-user members: the server withholds the owner's
   * gateway/model details from them (web consumers read only `available`).
   */
  model: string | null;
  available: boolean;
}

export interface HermesTurn {
  role: "user" | "assistant";
  text: string;
}

/**
 * Server cap for the `turns` array on `/hermes/ask` (routesHermes
 * `askSchema`: `z.array(turnSchema).max(3)`), counted in individual
 * messages — one entry per bubble, not per exchange. The pocket keeps every
 * message for display and slices only the request payload to this cap.
 */
export const HERMES_MAX_TURNS = 3;

/**
 * Server cap for each `turns[].text` on `/hermes/ask` (`routesHermes`
 * `turnSchema`: `z.string().min(1).max(4000)`). Assistant replies can be up
 * to 8,000 chars and stay fully visible locally; outbound request copies are
 * clipped to this cap so a long prior reply cannot make every follow-up fail
 * with `400 invalid_request`.
 */
export const HERMES_MAX_TURN_CHARS = 4000;

/**
 * The last `HERMES_MAX_TURNS` messages, for the request payload only. Each
 * outbound text is clipped to {@link HERMES_MAX_TURN_CHARS} without mutating
 * the caller's display turns.
 */
export function hermesTurnsForRequest(
  turns: readonly HermesTurn[],
): HermesTurn[] {
  return turns.slice(-HERMES_MAX_TURNS).map((turn) => ({
    role: turn.role,
    text:
      turn.text.length > HERMES_MAX_TURN_CHARS
        ? turn.text.slice(0, HERMES_MAX_TURN_CHARS)
        : turn.text,
  }));
}

/**
 * Threads within this many px of the bottom count as "at the bottom" for
 * the pocket's auto-scroll policy (see `isHermesThreadNearBottom`).
 */
export const HERMES_THREAD_NEAR_BOTTOM_PX = 80;

export function isHermesThreadNearBottom(metrics: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}): boolean {
  return (
    metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <=
    HERMES_THREAD_NEAR_BOTTOM_PX
  );
}

export interface HermesProposal {
  proposalId: string;
  status: "pending" | "applied" | "dismissed" | "expired";
  appliedImmediately: boolean;
  operationCount: number;
  reviewUrl: string;
  summary: string;
  preview?: Array<{
    operationId: string;
    kind: string;
    title: string | null;
    detail: string;
  }>;
}

export interface HermesAskResult {
  reply: string;
  proposal: HermesProposal | null;
  mode: HermesMode;
  persisted: false;
}

export interface HermesAskInput {
  prompt: string;
  context: {
    activeView: string;
    activeListId?: string | null;
    activeDate?: string | null;
    selectedItemId?: string | null;
    selectedItemNotes?: string | null;
    /** Live scratchpad text for the active date (unsaved edits included). */
    dailyNote?: string | null;
    /** Active list's header note, if the current view is a list. */
    listHeaderNote?: string | null;
  };
  turns?: HermesTurn[];
}

/**
 * Assemble one ask payload from a prompt, a freshly built context, and the
 * prior display turns (windowed to the request cap). Normal sends and
 * failure retries share this builder so a retry resends the same prompt and
 * prior turns but with the *current* context, never the stale snapshot
 * captured when the failed attempt was first sent.
 */
export function buildHermesAskInput({
  prompt,
  context,
  turns,
}: {
  prompt: string;
  context: HermesAskInput["context"];
  turns?: readonly HermesTurn[];
}): HermesAskInput {
  return { prompt, context, turns: hermesTurnsForRequest(turns ?? []) };
}

export type HermesProgressStage =
  | "preparing"
  | "connecting"
  | "waiting"
  | "proposal";

export interface HermesProgressEvent {
  stage: HermesProgressStage;
  label: string;
  elapsedMs: number;
}

/** Latest server frame plus every stage reached so far, in order. */
export interface HermesProgress extends HermesProgressEvent {
  steps: HermesProgressEvent[];
}

export interface AskHermesStreamOptions {
  onProgress?: (event: HermesProgressEvent) => void;
  signal?: AbortSignal;
}

const STAGE_LABELS: Record<HermesProgressStage, string> = {
  preparing: "Reading workspace context…",
  connecting: "Contacting Hermes…",
  waiting: "Waiting for Hermes…",
  proposal: "Preparing proposal…",
};

export const hermesKeys = {
  settings: ["hermes", "settings"] as const,
};

export function useHermesSettings(enabled = true) {
  return useQuery({
    queryKey: hermesKeys.settings,
    queryFn: () => apiFetch<HermesSettings>("/hermes/settings"),
    staleTime: 30_000,
    retry: false,
    enabled,
  });
}

export function isAbortError(error: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" &&
      error instanceof DOMException &&
      error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function parseProgressEvent(data: unknown): HermesProgressEvent | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const row = data as Record<string, unknown>;
  const stage = row["stage"];
  if (
    stage !== "preparing" &&
    stage !== "connecting" &&
    stage !== "waiting" &&
    stage !== "proposal"
  ) {
    return null;
  }
  const label =
    typeof row["label"] === "string" && row["label"].trim()
      ? row["label"].trim()
      : STAGE_LABELS[stage];
  const elapsedMs =
    typeof row["elapsedMs"] === "number" && Number.isFinite(row["elapsedMs"])
      ? Math.max(0, row["elapsedMs"])
      : 0;
  return { stage, label, elapsedMs };
}

function parseAskResult(data: unknown): HermesAskResult {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new ApiError(502, null, "Hermes ended the stream without an answer.");
  }
  const row = data as Record<string, unknown>;
  if (typeof row["reply"] !== "string" || row["reply"].trim() === "") {
    throw new ApiError(502, null, "Hermes ended the stream without an answer.");
  }
  const mode = row["mode"];
  return {
    reply: row["reply"],
    proposal: (row["proposal"] as HermesProposal | null | undefined) ?? null,
    mode:
      mode === "direct_llm" || mode === "hermes_gateway" ? mode : "off",
    persisted: false,
  };
}

function parseStreamError(data: unknown): ApiError {
  const row =
    data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};
  const status = typeof row["status"] === "number" ? row["status"] : 502;
  const code =
    typeof row["code"] === "string" ? row["code"] : "hermes_upstream_error";
  const detail =
    typeof row["detail"] === "string" ? row["detail"] : "Hermes failed.";
  return new ApiError(status, { status, code, detail }, detail);
}

interface SseFrame {
  event: string;
  data: string;
}

function parseSseFrame(block: string): SseFrame | null {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).trimStart());
    }
  }
  if (data.length === 0) return null;
  return { event, data: data.join("\n") };
}

async function readJsonResult(response: Response): Promise<HermesAskResult> {
  try {
    return parseAskResult((await response.json()) as unknown);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, null, "Hermes returned an unreadable response.");
  }
}

/**
 * POST `/hermes/ask/stream` and resolve with the final `HermesAskResult`.
 * Progress frames are delivered through `options.onProgress`; the request is
 * aborted with the caller's signal (the Stop button). A non-SSE JSON response
 * is accepted as a clean fallback, and non-2xx responses throw `ApiError`
 * exactly like `apiFetch`, including the shared session-expired dispatch.
 */
export async function askHermesStream(
  input: HermesAskInput,
  options: AskHermesStreamOptions = {},
): Promise<HermesAskResult> {
  let response: Response;
  try {
    response = await fetch("/api/hermes/ask/stream", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        Accept: "text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
      signal: options.signal,
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new TypeError("Can't reach Morrow. Check the server and try again.", {
      cause: error,
    });
  }

  if (!response.ok) {
    const problem = await readProblem(response);
    if (response.status === 401) dispatchSessionExpired();
    throw new ApiError(
      response.status,
      problem,
      `Request failed with status ${response.status}.`,
    );
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    return readJsonResult(response);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new ApiError(502, null, "Hermes returned an unreadable stream.");
  }
  const decoder = new TextDecoder();
  let buffer = "";
  let result: HermesAskResult | null = null;

  const handleFrame = (
    block: string,
    current: HermesAskResult | null,
  ): HermesAskResult | null => {
    const frame = parseSseFrame(block);
    if (!frame) return current;
    let data: unknown;
    try {
      data = JSON.parse(frame.data) as unknown;
    } catch {
      return current;
    }
    if (frame.event === "progress") {
      const event = parseProgressEvent(data);
      if (event) options.onProgress?.(event);
      return current;
    }
    if (frame.event === "done") {
      return parseAskResult(data);
    }
    if (frame.event === "error") {
      const error = parseStreamError(data);
      if (error.status === 401) dispatchSessionExpired();
      throw error;
    }
    return current;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.search(/\r?\n\r?\n/);
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, "");
        if (block.trim()) result = handleFrame(block, result);
        boundary = buffer.search(/\r?\n\r?\n/);
      }
    }
  } catch (error) {
    if (error instanceof ApiError || isAbortError(error)) throw error;
    throw new ApiError(502, null, "The Hermes stream was interrupted.");
  }

  buffer += decoder.decode();
  if (buffer.trim()) result = handleFrame(buffer, result);
  if (!result) {
    throw new ApiError(502, null, "Hermes ended the stream without an answer.");
  }
  return result;
}

/** Keep one entry per stage, in first-reached order, with the newest label. */
export function mergeHermesSteps(
  steps: HermesProgressEvent[],
  event: HermesProgressEvent,
): HermesProgressEvent[] {
  const index = steps.findIndex((step) => step.stage === event.stage);
  if (index === -1) return [...steps, event];
  const next = steps.slice();
  next[index] = event;
  return next;
}

export interface UseAskHermesOptions {
  /**
   * When true, failures do not fire the error toast; the caller renders the
   * error inline instead (the pocket). Defaults to false so any other
   * caller keeps the toast behavior.
   */
  suppressErrorToast?: boolean;
}

const STAGE_ORDER: Record<HermesProgressStage, number> = {
  preparing: 0,
  connecting: 1,
  waiting: 2,
  proposal: 3,
};

/**
 * Advance the monotonic stage display for one ask. Server frames can land
 * back-to-back (or an earlier stage can arrive late after a reconnect), so a
 * late/replayed earlier-stage event may only refresh the elapsed clock and
 * must never regress the label/stage. Shared by `useAskHermes` and the
 * session-scoped active-ask coordinator.
 */
export function advanceHermesProgress(
  previous: HermesProgress | null,
  furthestStage: HermesProgressStage | null,
  event: HermesProgressEvent,
): {
  progress: HermesProgress;
  furthestStage: HermesProgressStage | null;
} {
  if (furthestStage && STAGE_ORDER[event.stage] < STAGE_ORDER[furthestStage]) {
    return {
      furthestStage,
      progress: previous
        ? {
            ...previous,
            elapsedMs: Math.max(previous.elapsedMs, event.elapsedMs),
          }
        : { ...event, steps: [event] },
    };
  }
  return {
    furthestStage: event.stage,
    progress: {
      ...event,
      steps: mergeHermesSteps(previous?.steps ?? [], event),
    },
  };
}

export function useAskHermes(options: UseAskHermesOptions = {}) {
  const queryClient = useQueryClient();
  const [progress, setProgress] = useState<HermesProgress | null>(null);
  const progressRef = useRef<HermesProgress | null>(null);
  const [pendingPrompt, setPendingPrompt] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  // Furthest server stage seen in the current mutation. Server frames can
  // land back-to-back (and a reset must never replay an earlier label), so
  // the displayed stage is monotonic within one ask.
  const furthestServerStageRef = useRef<HermesProgressStage | null>(null);

  const mutation = useMutation({
    mutationFn: async (input: HermesAskInput) => {
      setPendingPrompt(input.prompt);
      // Initialize progress on submit instead of flashing the null-progress
      // fallback: the first pending render already carries a stable label,
      // and the synthetic `waiting` stage keeps the bar indeterminate until
      // the first real server frame replaces it.
      furthestServerStageRef.current = null;
      progressRef.current = {
        stage: "waiting",
        label: "Sending to Hermes…",
        elapsedMs: 0,
        steps: [],
      };
      setProgress(progressRef.current);
      const controller = new AbortController();
      controllerRef.current = controller;
      try {
        return await askHermesStream(input, {
          signal: controller.signal,
          onProgress: (event) => {
            const next = advanceHermesProgress(
              progressRef.current,
              furthestServerStageRef.current,
              event,
            );
            furthestServerStageRef.current = next.furthestStage;
            progressRef.current = next.progress;
            setProgress(next.progress);
          },
        });
      } finally {
        if (controllerRef.current === controller) controllerRef.current = null;
      }
    },
    onSuccess: async (result) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["proposals"] }),
        result.proposal
          ? queryClient.invalidateQueries({
              queryKey: ["proposal", result.proposal.proposalId],
            })
          : Promise.resolve(),
        result.proposal?.appliedImmediately
          ? invalidateTaskQueries(queryClient)
          : Promise.resolve(),
      ]);
      if (result.proposal?.appliedImmediately) {
        toast.success("Hermes applied your changes.", {
          description: "Undo is available in the proposal receipt.",
        });
      } else if (result.proposal) {
        toast("Hermes prepared a proposal", {
          description: result.proposal.summary,
        });
      }
    },
    onError: (error) => {
      // A user pressing Stop is not a failure worth a red toast.
      if (isAbortError(error)) return;
      // The pocket passes suppressErrorToast and renders failures inline in
      // the thread area, where they persist until the next send.
      if (options.suppressErrorToast) return;
      toast.error(apiErrorMessage(error));
    },
  });

  const cancel = useCallback(() => {
    // Abort only. Clearing the pending prompt/progress here would flash the
    // null-progress "Sending…" fallback while the mutation is still settling;
    // the pending UI unmounts when the abort error lands (fast: the abort
    // propagates through the fetch/stream immediately).
    controllerRef.current?.abort();
  }, []);

  return { ...mutation, progress, pendingPrompt, cancel };
}
