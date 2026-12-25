import { useSyncExternalStore } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { apiErrorMessage } from "@/api";
import { invalidateTaskQueries } from "./query";
import {
  advanceHermesProgress,
  askHermesStream,
  isAbortError,
  type HermesAskInput,
  type HermesProgress,
  type HermesProgressEvent,
  type HermesProgressStage,
  type HermesTurn,
} from "./hermes";
import { saveHermesThread } from "./hermes-thread";

/**
 * Single-flight coordinator for the pocket's in-flight Hermes ask.
 *
 * The pocket unmounts when the rail closes, switches tabs, or crosses the
 * desktop/sheet breakpoint. This module keeps at most one ask alive for the
 * current browser tab session, tracks its monotonic progress, and writes the
 * result (or failed/stopped bubble) straight to sessionStorage even if the
 * component is gone. Mounted pockets subscribe via `useActiveHermesAsk`.
 *
 * Every session boundary (`clearHermesThread`, account switch, sign-out,
 * fresh login, workspace reset, Clear) bumps the generation and aborts the
 * controller, so a late response can never resurrect cleared storage.
 */
export interface HermesActiveAsk {
  generation: number;
  ownerUserId: string;
  prompt: string;
  priorTurns: HermesTurn[];
  progress: HermesProgress;
  startedAt: number;
}

interface ActiveEntry extends HermesActiveAsk {
  controller: AbortController;
  furthestStage: HermesProgressStage | null;
}

let generation = 0;
let active: ActiveEntry | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // A subscriber failure must never strand another subscriber.
    }
  }
}

export function subscribeActiveHermesAsk(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getActiveHermesAsk(): HermesActiveAsk | null {
  return active;
}

/**
 * React subscription for the pocket. Returns only the active ask owned by
 * `userId`; progress updates replace the object reference so external-store
 * consumers re-render.
 */
export function useActiveHermesAsk(
  userId: string | null,
): HermesActiveAsk | null {
  return useSyncExternalStore(
    subscribeActiveHermesAsk,
    () => {
      const current = getActiveHermesAsk();
      return current && current.ownerUserId === userId ? current : null;
    },
    () => null,
  );
}

function isCurrent(entry: ActiveEntry): boolean {
  return (
    generation === entry.generation &&
    active !== null &&
    active.controller === entry.controller
  );
}

function cloneTurns(turns: readonly HermesTurn[]): HermesTurn[] {
  return turns.map((turn) => ({ role: turn.role, text: turn.text }));
}

export interface StartActiveHermesAskOptions {
  ownerUserId: string;
  input: HermesAskInput;
  priorTurns: readonly HermesTurn[];
  queryClient: QueryClient;
}

/**
 * Start an ask or replace an existing one under a fresh generation. The
 * returned promise is intentionally detached: callers observe state through
 * `getActiveHermesAsk` / `useActiveHermesAsk` and sessionStorage.
 */
export function startActiveHermesAsk({
  ownerUserId,
  input,
  priorTurns,
  queryClient,
}: StartActiveHermesAskOptions): HermesActiveAsk | null {
  if (!ownerUserId) return null;
  if (active) {
    const previous = active;
    active = null;
    previous.controller.abort();
    generation += 1;
  }
  const askGeneration = ++generation;
  const controller = new AbortController();
  const entry: ActiveEntry = {
    generation: askGeneration,
    ownerUserId,
    prompt: input.prompt,
    priorTurns: cloneTurns(priorTurns),
    progress: {
      stage: "waiting",
      label: "Sending to Hermes…",
      elapsedMs: 0,
      steps: [],
    },
    startedAt: Date.now(),
    controller,
    furthestStage: null,
  };
  active = entry;
  emit();
  void runActiveAsk(entry, input, queryClient);
  return entry;
}

async function runActiveAsk(
  entry: ActiveEntry,
  input: HermesAskInput,
  queryClient: QueryClient,
): Promise<void> {
  try {
    const result = await askHermesStream(input, {
      signal: entry.controller.signal,
      onProgress: (event: HermesProgressEvent) => {
        if (!isCurrent(entry)) return;
        const current = active;
        if (!current) return;
        const next = advanceHermesProgress(
          current.progress,
          current.furthestStage,
          event,
        );
        active = {
          ...current,
          progress: next.progress,
          furthestStage: next.furthestStage,
        };
        emit();
      },
    });
    if (!isCurrent(entry)) return;
    const ownerUserId = entry.ownerUserId;
    const prompt = entry.prompt;
    const priorTurns = entry.priorTurns;
    active = null;
    saveHermesThread(ownerUserId, {
      turns: [
        ...priorTurns,
        { role: "user", text: prompt },
        { role: "assistant", text: result.reply },
      ],
      exchange: {
        prompt,
        reply: result.reply,
        proposalId: result.proposal?.proposalId ?? null,
      },
      failedAsk: null,
    });
    emit();
    void finishSuccessfulAsk(result, queryClient);
  } catch (error) {
    if (!isCurrent(entry)) return;
    active = null;
    saveHermesThread(entry.ownerUserId, {
      turns: entry.priorTurns,
      exchange: null,
      failedAsk: {
        prompt: entry.prompt,
        priorTurns: entry.priorTurns,
        message: isAbortError(error) ? null : apiErrorMessage(error),
      },
    });
    emit();
  }
}

async function finishSuccessfulAsk(
  result: Awaited<ReturnType<typeof askHermesStream>>,
  queryClient: QueryClient,
): Promise<void> {
  try {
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
  } catch {
    // Proposal/task cache refresh is best-effort; the persisted reply stands.
  }
  if (result.proposal?.appliedImmediately) {
    toast.success("Hermes applied your changes.", {
      description: "Undo is available in the proposal receipt.",
    });
  } else if (result.proposal) {
    toast("Hermes prepared a proposal", {
      description: result.proposal.summary,
    });
  }
}

/**
 * Abort the active ask WITHOUT bumping the generation, so its abort error
 * settles into a stopped failedAsk bubble with Retry (matching Stop).
 */
export function cancelActiveHermesAsk(): void {
  active?.controller.abort();
}

/**
 * Bump the generation, abort any active ask, and clear the public active
 * entry. Late responses/errors from the old generation are dropped silently.
 */
export function resetActiveHermesAsk(): void {
  generation += 1;
  const current = active;
  active = null;
  if (current) {
    current.controller.abort();
    emit();
  }
}

/** Alias kept for plan/API clarity at session boundaries. */
export function invalidateActiveHermesAsk(): void {
  resetActiveHermesAsk();
}
