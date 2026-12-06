/**
 * In-app Hermes Pocket client (v1.1).
 *
 * The server is stateless: this client keeps at most three ephemeral turns in
 * component memory for context and never persists a chat thread.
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
  gatewayUrl: string | null;
  llmConfigured: boolean;
  model: string;
  available: boolean;
}

export interface HermesTurn {
  role: "user" | "assistant";
  text: string;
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

function isAbortError(error: unknown): boolean {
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

export function useAskHermes() {
  const queryClient = useQueryClient();
  const [progress, setProgress] = useState<HermesProgress | null>(null);
  const [pendingPrompt, setPendingPrompt] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  const mutation = useMutation({
    mutationFn: async (input: HermesAskInput) => {
      setPendingPrompt(input.prompt);
      setProgress(null);
      const controller = new AbortController();
      controllerRef.current = controller;
      try {
        return await askHermesStream(input, {
          signal: controller.signal,
          onProgress: (event) => {
            setProgress((previous) => ({
              ...event,
              steps: mergeHermesSteps(previous?.steps ?? [], event),
            }));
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
      toast.error(apiErrorMessage(error));
    },
  });

  const cancel = useCallback(() => {
    controllerRef.current?.abort();
    setPendingPrompt(null);
    setProgress(null);
  }, []);

  return { ...mutation, progress, pendingPrompt, cancel };
}
