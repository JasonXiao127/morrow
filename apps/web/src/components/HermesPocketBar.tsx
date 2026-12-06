import { useEffect, useRef, useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import { ArrowUp, Check, Loader2, Sparkles, X } from "lucide-react";
import { useAppData } from "@/lib/queries";
import { canUseMcpProposals } from "@/lib/mcp";
import { usePlanMyDay } from "@/lib/proposals";
import {
  useAskHermes,
  useHermesSettings,
  type HermesProgressStage,
  type HermesTurn,
} from "@/lib/hermes";
import { useShell } from "./shell-context";
import { ProposalCard } from "./ProposalCard";
import { useProposal } from "@/lib/proposals";

const STEP_TITLES: Record<HermesProgressStage, string> = {
  preparing: "Workspace context",
  connecting: "Contacting Hermes",
  waiting: "Generating response",
  proposal: "Preparing proposal",
};

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

interface HermesExchange {
  prompt: string;
  reply: string;
  proposalId: string | null;
}

function InlineProposal({ proposalId }: { proposalId: string }) {
  const query = useProposal(proposalId);
  if (!query.data?.proposal) return null;
  return (
    <div className="mt-2">
      <ProposalCard proposal={query.data.proposal} compact />
    </div>
  );
}

/**
 * Docked one-line Hermes Pocket for the desktop utility rail. The server is
 * stateless; only this component keeps up to three ephemeral turns.
 *
 * While a request is in flight the bar shows the sent prompt immediately, the
 * live server stage, a locally ticking elapsed clock, the reached steps, and a
 * Stop button that aborts the upstream call.
 */
export function HermesPocketBar() {
  const { user, bootstrap } = useAppData();
  const allowed = canUseMcpProposals(bootstrap, user);
  const settings = useHermesSettings(allowed);
  const ask = useAskHermes();
  const plan = usePlanMyDay();
  const shell = useShell();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [prompt, setPrompt] = useState("");
  const [turns, setTurns] = useState<HermesTurn[]>([]);
  const [exchange, setExchange] = useState<HermesExchange | null>(null);
  const [elapsedTick, setElapsedTick] = useState(0);

  const activeView = pathname.startsWith("/lists/")
    ? "list"
    : pathname.replace("/", "") || "today";
  const activeListId = pathname.startsWith("/lists/")
    ? pathname.split("/")[2]
    : null;

  useEffect(() => {
    const focus = () => inputRef.current?.focus();
    window.addEventListener("morrow:focus-hermes", focus);
    return () => window.removeEventListener("morrow:focus-hermes", focus);
  }, []);

  // The local tick keeps the clock responsive before the first server frame;
  // server `elapsedMs` wins when it is newer (for example after a slow guard).
  useEffect(() => {
    if (!ask.isPending) {
      setElapsedTick(0);
      return;
    }
    setElapsedTick(0);
    const timer = window.setInterval(() => {
      setElapsedTick((value) => value + 1_000);
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [ask.isPending]);

  const send = (text: string) => {
    const value = text.trim();
    if (!value || ask.isPending) return;
    const nextTurns = [...turns, { role: "user" as const, text: value }].slice(-3);
    setPrompt("");
    setExchange(null);
    ask.mutate(
      {
        prompt: value,
        context: {
          activeView,
          activeListId,
          selectedItemId: shell.selectedTaskId,
        },
        turns: turns.slice(-3),
      },
      {
        onSuccess: (result) => {
          setExchange({
            prompt: value,
            reply: result.reply,
            proposalId: result.proposal?.proposalId ?? null,
          });
          setTurns(
            [
              ...nextTurns,
              { role: "assistant" as const, text: result.reply },
            ].slice(-3),
          );
        },
      },
    );
  };

  if (!allowed) return null;

  const available = settings.data?.available === true;

  if (!available) {
    return (
      <div className="border-t border-hairline p-2">
        <button
          type="button"
          className="btn btn-secondary min-h-10 w-full justify-start text-12"
          onClick={() =>
            plan.mutate({
              timezone:
                user?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
            })
          }
          disabled={plan.isPending}
          aria-busy={plan.isPending}
          title="Deterministic plan; no model involved"
        >
          <Sparkles className="h-4 w-4 text-accent" aria-hidden="true" />
          {plan.isPending ? "Planning…" : "Plan my day"}
        </button>
      </div>
    );
  }

  const elapsedMs = Math.max(elapsedTick, ask.progress?.elapsedMs ?? 0);

  return (
    <div className="border-t border-hairline bg-canvas/95 p-2">
      <div className="flex flex-wrap items-center gap-1 px-0.5 pb-1.5">
        <button
          type="button"
          className="chip"
          onClick={() =>
            plan.mutate({
              timezone:
                user?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
            })
          }
          disabled={plan.isPending}
        >
          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          {plan.isPending ? "Planning…" : "Plan my day"}
        </button>
        <button
          type="button"
          className="chip"
          onClick={() =>
            send("Summarize my workspace and what needs attention today.")
          }
          disabled={ask.isPending}
        >
          Summarize
        </button>
        {turns.length > 0 || exchange ? (
          <button
            type="button"
            className="chip ml-auto text-faint"
            onClick={() => {
              setTurns([]);
              setExchange(null);
            }}
          >
            <X className="h-3 w-3" aria-hidden="true" /> Clear
          </button>
        ) : null}
      </div>

      {exchange ? (
        <div className="mb-1.5 space-y-1.5">
          <div className="rounded-md border border-hairline bg-canvas/70 px-2.5 py-1.5">
            <p className="text-11 font-semibold uppercase tracking-wide text-faint">
              You
            </p>
            <p className="text-12 leading-relaxed text-ink-soft">
              {exchange.prompt}
            </p>
          </div>
          <div className="rounded-md border border-hairline bg-surface/70 px-2.5 py-2">
            <p className="text-11 font-semibold uppercase tracking-wide text-accent">
              Hermes
            </p>
            <p className="text-12 leading-relaxed text-ink-soft">
              {exchange.reply}
            </p>
            {exchange.proposalId ? (
              <InlineProposal proposalId={exchange.proposalId} />
            ) : null}
          </div>
        </div>
      ) : null}

      {ask.isPending ? (
        <div className="mb-1.5 space-y-1.5">
          {ask.pendingPrompt ? (
            <div className="rounded-md border border-hairline bg-canvas/70 px-2.5 py-1.5">
              <p className="text-11 font-semibold uppercase tracking-wide text-faint">
                You
              </p>
              <p className="text-12 leading-relaxed text-ink-soft">
                {ask.pendingPrompt}
              </p>
            </div>
          ) : null}
          <div
            role="status"
            aria-live="polite"
            aria-busy="true"
            className="rounded-md border border-hairline bg-surface/70 px-2.5 py-2"
          >
            <div className="flex items-center gap-2">
              <Loader2
                className="h-3.5 w-3.5 shrink-0 animate-spin text-accent"
                aria-hidden="true"
              />
              <p className="min-w-0 flex-1 truncate text-12 text-ink-soft">
                {ask.progress?.label ?? "Sending to Hermes…"}
              </p>
              <span
                data-testid="hermes-elapsed"
                className="font-mono text-11 tabular-nums text-faint"
                aria-hidden="true"
              >
                {formatElapsed(elapsedMs)}
              </span>
              <button
                type="button"
                className="chip chip-active shrink-0"
                onClick={ask.cancel}
                aria-label="Stop waiting for Hermes"
              >
                <X className="h-3 w-3" aria-hidden="true" /> Stop
              </button>
            </div>
            {ask.progress?.steps.length ? (
              <ol
                className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-11 text-faint"
                aria-label="Hermes progress steps"
              >
                {ask.progress.steps.map((step, index) => (
                  <li
                    key={step.stage}
                    className="inline-flex items-center gap-1"
                  >
                    {index > 0 ? <span aria-hidden="true">→</span> : null}
                    {step.stage === ask.progress?.stage ? (
                      <span className="font-medium text-ink-soft">
                        {STEP_TITLES[step.stage]}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-0.5">
                        <Check
                          className="h-2.5 w-2.5 text-accent"
                          aria-hidden="true"
                        />
                        {STEP_TITLES[step.stage]}
                      </span>
                    )}
                  </li>
                ))}
              </ol>
            ) : null}
          </div>
        </div>
      ) : null}

      <form
        className="flex items-center gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          send(prompt);
        }}
      >
        <span className="pl-1 text-accent" aria-hidden="true">
          ✨
        </span>
        <input
          ref={inputRef}
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          placeholder="Ask Hermes…"
          aria-label="Ask Hermes"
          className="min-h-9 min-w-0 flex-1 bg-transparent px-1 text-12 text-ink outline-none placeholder:text-faint"
        />
        <kbd className="kbd hidden lg:inline-flex">⌘J</kbd>
        <button
          type="submit"
          className="icon-btn h-9 w-9"
          disabled={ask.isPending || !prompt.trim()}
          aria-label="Send to Hermes"
          aria-busy={ask.isPending}
        >
          <ArrowUp className="h-4 w-4" aria-hidden="true" />
        </button>
      </form>
    </div>
  );
}
