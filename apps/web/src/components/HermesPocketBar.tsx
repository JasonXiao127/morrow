import { useEffect, useRef, useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import { ArrowUp, Sparkles, X } from "lucide-react";
import { useAppData } from "@/lib/queries";
import { canUseMcpProposals } from "@/lib/mcp";
import { usePlanMyDay } from "@/lib/proposals";
import {
  useAskHermes,
  useHermesSettings,
  type HermesTurn,
} from "@/lib/hermes";
import { useShell } from "./shell-context";
import { ProposalCard } from "./ProposalCard";
import { useProposal } from "@/lib/proposals";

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
  const [reply, setReply] = useState<string | null>(null);
  const [proposalId, setProposalId] = useState<string | null>(null);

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

  const send = (text: string) => {
    const value = text.trim();
    if (!value || ask.isPending) return;
    const nextTurns = [...turns, { role: "user" as const, text: value }].slice(-3);
    setPrompt("");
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
          setReply(result.reply);
          setTurns(
            [
              ...nextTurns,
              { role: "assistant" as const, text: result.reply },
            ].slice(-3),
          );
          setProposalId(result.proposal?.proposalId ?? null);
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
        {turns.length > 0 || reply ? (
          <button
            type="button"
            className="chip ml-auto text-faint"
            onClick={() => {
              setTurns([]);
              setReply(null);
              setProposalId(null);
            }}
          >
            <X className="h-3 w-3" aria-hidden="true" /> Clear
          </button>
        ) : null}
      </div>

      {reply ? (
        <div className="mb-1.5 rounded-md border border-hairline bg-surface/70 px-2.5 py-2">
          <p className="text-12 leading-relaxed text-ink-soft">{reply}</p>
          {proposalId ? <InlineProposal proposalId={proposalId} /> : null}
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
