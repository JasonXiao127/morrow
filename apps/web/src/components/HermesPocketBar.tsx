import { useCallback, useEffect, useRef, useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import {
  ArrowUp,
  Check,
  Loader2,
  Sparkles,
  Wand2,
  X,
} from "lucide-react";
import { useAppData } from "@/lib/queries";
import { canUseMcpProposals } from "@/lib/mcp";
import { usePlanMyDay } from "@/lib/proposals";
import {
  useAskHermes,
  useHermesSettings,
  type HermesProgressStage,
  type HermesTurn,
} from "@/lib/hermes";
import { listDisplayName, todayKeyInZone } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useShell } from "./shell-context";
import { ProposalCard } from "./ProposalCard";
import { useProposal } from "@/lib/proposals";

const STEP_TITLES: Record<HermesProgressStage, string> = {
  preparing: "Workspace context",
  connecting: "Contacting Hermes",
  waiting: "Generating response",
  proposal: "Preparing proposal",
};

const EXTRACT_PROMPT =
  "Extract concrete reminders from my current scratchpad or note. Preserve the note text exactly; propose create_item operations only, with dates and times only when the note states them.";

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
  const shell = useShell();
  if (!query.data?.proposal) return null;
  return (
    <div className="mt-2">
      <ProposalCard
        proposal={query.data.proposal}
        compact
        onReview={() => shell.openProposal(proposalId)}
      />
    </div>
  );
}

/**
 * Full-height Hermes panel. The server stays stateless; this component keeps
 * at most three ephemeral turns. Quick actions stay above the thread, the
 * thread scrolls, and the composer is pinned to the bottom.
 */
export function HermesPocketBar({
  variant = "rail",
}: {
  variant?: "rail" | "sheet";
}) {
  const { user, bootstrap, tasks, lists, dailyNotes } = useAppData();
  const allowed = canUseMcpProposals(bootstrap, user);
  const settings = useHermesSettings(allowed);
  const ask = useAskHermes();
  const plan = usePlanMyDay();
  const shell = useShell();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const [prompt, setPrompt] = useState("");
  const [turns, setTurns] = useState<HermesTurn[]>([]);
  const [exchange, setExchange] = useState<HermesExchange | null>(null);
  const [elapsedTick, setElapsedTick] = useState(0);

  const detailDate = pathname.startsWith("/day/")
    ? pathname.slice("/day/".length)
    : null;
  const activeListId = pathname.startsWith("/lists/")
    ? pathname.split("/")[2] ?? null
    : null;
  const activeList = lists.find((list) => list.id === activeListId) ?? null;
  const activeView = pathname.startsWith("/lists/")
    ? "list"
    : pathname.startsWith("/day/")
      ? "day"
      : pathname === "/inbox"
        ? "inbox"
        : pathname === "/upcoming"
          ? "upcoming"
          : "today";
  const activeDate =
    detailDate && /^\d{4}-\d{2}-\d{2}$/.test(detailDate)
      ? detailDate
      : todayKeyInZone(user?.timezone ?? undefined);
  const activeNote =
    dailyNotes.find((note) => note.date === activeDate)?.content ?? null;
  const selectedTask =
    tasks.find((task) => task.id === shell.selectedTaskId) ?? null;

  useEffect(() => {
    const focus = () => inputRef.current?.focus();
    window.addEventListener("morrow:focus-hermes", focus);
    return () => window.removeEventListener("morrow:focus-hermes", focus);
  }, []);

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

  useEffect(() => {
    threadRef.current?.scrollTo?.({ top: threadRef.current.scrollHeight });
  }, [exchange, turns, ask.isPending]);

  const send = useCallback(
    (text: string) => {
      const value = text.trim();
      if (!value || ask.isPending) return;
      const nextTurns = [
        ...turns,
        { role: "user" as const, text: value },
      ].slice(-3);
      setPrompt("");
      setExchange(null);
      ask.mutate(
        {
          prompt: value,
          context: {
            activeView,
            activeListId,
            activeDate,
            selectedItemId: shell.selectedTaskId,
            selectedItemNotes: selectedTask?.notes ?? null,
            dailyNote: activeNote,
            listHeaderNote: activeList?.headerNote ?? null,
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
    },
    [
      activeDate,
      activeList?.headerNote,
      activeListId,
      activeNote,
      activeView,
      ask,
      selectedTask?.notes,
      shell.selectedTaskId,
      turns,
    ],
  );

  // Other panels request extraction or a summary without prop-drilling.
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    const onPrompt = (event: Event) => {
      const detail = (event as CustomEvent<{ prompt?: string }>).detail;
      sendRef.current(detail?.prompt ?? EXTRACT_PROMPT);
    };
    window.addEventListener("morrow:hermes-prompt", onPrompt);
    return () => window.removeEventListener("morrow:hermes-prompt", onPrompt);
  }, []);

  if (!allowed) return null;

  const available = settings.data?.available === true;

  if (!available) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        <Sparkles className="h-5 w-5 text-accent" aria-hidden="true" />
        <p className="serif text-17 text-ink">Hermes is off.</p>
        <p className="text-13 leading-relaxed text-muted">
          Reminders, notes, calendar, and search keep working. Turn Hermes on
          in Settings, or use the deterministic day plan now.
        </p>
        <button
          type="button"
          className="btn btn-secondary"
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
  const hasThread = turns.length > 0 || exchange !== null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-hairline px-2.5 py-2">
        <button
          type="button"
          className="chip"
          onClick={() =>
            send(
              "Plan my day. Use my daily scratchpad, list notes, Inbox, overdue reminders, and upcoming deadlines. Propose the smallest useful set of changes and explain the shape of the day.",
            )
          }
          disabled={ask.isPending}
        >
          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          Plan my day
        </button>
        <button
          type="button"
          className="chip"
          onClick={() =>
            send(
              "Summarize my workspace: what needs attention today, what is overdue, what is coming up this week, and anything useful from my scratchpad and list notes.",
            )
          }
          disabled={ask.isPending}
        >
          Summarize
        </button>
        <button
          type="button"
          className="chip"
          onClick={() => send(EXTRACT_PROMPT)}
          disabled={ask.isPending}
        >
          <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
          Extract tasks
        </button>
        {hasThread ? (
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

      <div
        ref={threadRef}
        className={cn(
          "min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-3",
          variant === "sheet" && "max-h-[45dvh]",
        )}
        aria-live="polite"
      >
        {!hasThread && !ask.isPending ? (
          <div className="mt-6 space-y-2 px-1 text-center">
            <p className="serif text-17 text-ink">Ask about the day.</p>
            <p className="text-12 leading-relaxed text-muted">
              Hermes reads the current view, your scratchpad, list notes, and
              open reminders. Changes arrive as a proposal you can approve;
              raw note text is never rewritten.
            </p>
          </div>
        ) : null}

        {turns.map((turn, index) => {
          // The latest assistant turn is rendered with its proposal card below.
          if (
            exchange &&
            index === turns.length - 1 &&
            turn.role === "assistant"
          ) {
            return null;
          }
          return (
            <div
              key={`${turn.role}-${index}`}
              className={cn(
                "rounded-md border px-2.5 py-2",
                turn.role === "user"
                  ? "border-hairline bg-canvas/70"
                  : "border-hairline bg-surface/70",
              )}
            >
              <p
                className={cn(
                  "text-11 font-semibold uppercase tracking-wide",
                  turn.role === "user" ? "text-faint" : "text-accent",
                )}
              >
                {turn.role === "user" ? "You" : "Hermes"}
              </p>
              <p className="mt-0.5 whitespace-pre-line text-12 leading-relaxed text-ink-soft">
                {turn.text}
              </p>
            </div>
          );
        })}

        {exchange ? (
          <div className="rounded-md border border-hairline bg-surface/70 px-2.5 py-2">
            <p className="text-11 font-semibold uppercase tracking-wide text-accent">
              Hermes
            </p>
            <p className="mt-0.5 whitespace-pre-line text-12 leading-relaxed text-ink-soft">
              {exchange.reply}
            </p>
            {exchange.proposalId ? (
              <InlineProposal proposalId={exchange.proposalId} />
            ) : null}
          </div>
        ) : null}

        {ask.isPending && ask.pendingPrompt ? (
          <div className="rounded-md border border-hairline bg-canvas/70 px-2.5 py-2">
            <p className="text-11 font-semibold uppercase tracking-wide text-faint">
              You
            </p>
            <p className="mt-0.5 whitespace-pre-line text-12 leading-relaxed text-ink-soft">
              {ask.pendingPrompt}
            </p>
          </div>
        ) : null}

        {ask.isPending ? (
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
        ) : null}
      </div>

      <form
        className="shrink-0 border-t border-hairline p-2"
        onSubmit={(event) => {
          event.preventDefault();
          send(prompt);
        }}
      >
        <div className="flex items-end gap-1 rounded-md border border-hairline bg-canvas/80 px-1.5 py-1 focus-within:border-hairline-strong">
          <span className="pb-1.5 pl-0.5 text-accent" aria-hidden="true">
            ✨
          </span>
          <textarea
            ref={inputRef}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                send(prompt);
              }
            }}
            placeholder="Ask Hermes…"
            aria-label="Ask Hermes"
            rows={1}
            className="max-h-28 min-h-9 min-w-0 flex-1 resize-none bg-transparent px-1 py-1.5 text-13 text-ink outline-none placeholder:text-faint"
          />
          <kbd className="kbd mb-1.5 hidden lg:inline-flex">⌘J</kbd>
          <button
            type="submit"
            className="icon-btn mb-0.5 h-9 w-9 shrink-0"
            disabled={ask.isPending || !prompt.trim()}
            aria-label="Send to Hermes"
            aria-busy={ask.isPending}
          >
            <ArrowUp className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        <p className="mt-1 px-1 text-[10px] leading-relaxed text-faint">
          {activeView === "list" && activeList
            ? `Context: ${listDisplayName(activeList)} list note`
            : activeView === "day"
              ? `Context: ${activeDate} scratchpad`
              : `Context: ${activeDate} scratchpad and open work`}
          {selectedTask ? ` · ${selectedTask.title}` : ""}
        </p>
      </form>
    </div>
  );
}
