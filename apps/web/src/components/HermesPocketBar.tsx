import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { useRouterState } from "@tanstack/react-router";
import {
  ArrowUp,
  Check,
  Loader2,
  Sparkles,
  Wand2,
  X,
} from "lucide-react";
import { apiErrorMessage } from "@/api";
import { useAppData } from "@/lib/queries";
import { canUseMcpProposals } from "@/lib/mcp";
import { usePlanMyDay } from "@/lib/proposals";
import {
  buildHermesAskInput,
  isAbortError,
  isHermesThreadNearBottom,
  useAskHermes,
  useHermesSettings,
  type HermesAskInput,
  type HermesProgressStage,
  type HermesTurn,
} from "@/lib/hermes";
import { listDisplayName, todayKeyInZone } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
  captureDialogOpener,
  isPanelEscapeFocusEligible,
  restorePanelFocusOnEscape,
} from "@/lib/dialog-focus";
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

/**
 * Visual fill + honest ARIA value for the pending progressbar. The early
 * stages and the proposal stage are determinate by contract; `waiting` (and
 * the frameless JSON-fallback pending state, where no stage has arrived) is
 * not — its total duration is unknown, so the fill holds a fixed 55% base
 * and sweeps with an indeterminate CSS animation while `valueNow` stays
 * null and the `aria-valuenow` attribute is omitted. The width never creeps
 * with elapsed time: a growing bar would fake progress that has not happened.
 */
function hermesProgressBarState(
  stage: HermesProgressStage | null,
): { percent: number; valueNow: number | null; indeterminate: boolean } {
  if (stage === "preparing")
    return { percent: 15, valueNow: 15, indeterminate: false };
  if (stage === "connecting")
    return { percent: 35, valueNow: 35, indeterminate: false };
  if (stage === "proposal")
    return { percent: 92, valueNow: 92, indeterminate: false };
  return { percent: 55, valueNow: null, indeterminate: true };
}

/**
 * True on coarse-pointer devices (touch phones/tablets). Used by the settle
 * focus logic: refocusing the composer after an Android keyboard-driven
 * send would reshow the IME the user just dismissed, so the `<body>`
 * fallback branch is skipped there (explicit composer/send-button focus
 * still returns).
 */
export function isCoarsePointer(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(pointer: coarse)").matches
    );
  } catch {
    return false;
  }
}

interface HermesExchange {
  prompt: string;
  reply: string;
  proposalId: string | null;
}

function InlineProposal({ proposalId }: { proposalId: string }) {
  const query = useProposal(proposalId);
  const shell = useShell();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const proposal = query.data?.proposal;
  // The thread scroll effect fires when the exchange settles, but the card
  // itself mounts later, once its query resolves — without this the card can
  // land half below the fold. Scroll the *thread container* to its bottom
  // on mount (the card is the thread's last content); only when no thread
  // container exists fall back to scrollIntoView, which would otherwise
  // also scroll every ancestor scroller (the page) to chase the card.
  const proposalKey = proposal?.id;
  useEffect(() => {
    if (!proposalKey) return;
    const card = cardRef.current;
    if (!card) return;
    const thread = card.closest<HTMLElement>("[data-hermes-thread]");
    if (thread) {
      if (typeof thread.scrollTo === "function") {
        thread.scrollTo({ top: thread.scrollHeight });
      } else {
        thread.scrollTop = thread.scrollHeight;
      }
      return;
    }
    card.scrollIntoView?.({ block: "nearest" });
  }, [proposalKey]);
  if (!proposal) return null;
  return (
    <div ref={cardRef} className="mt-2">
      <ProposalCard
        proposal={proposal}
        compact
        onReview={() => shell.openProposal(proposalId)}
      />
    </div>
  );
}

/**
 * Full-height Hermes panel. The server stays stateless; this component keeps
 * the full ephemeral thread for display (bubbles are never windowed away)
 * and sends only the last few messages as context (see
 * `hermesTurnsForRequest`). Quick actions stay above the thread, the thread
 * scrolls, and the composer is pinned to the bottom.
 */
export function HermesPocketBar({
  variant = "rail",
}: {
  variant?: "rail" | "sheet";
}) {
  const { user, bootstrap, tasks, lists, dailyNotes } = useAppData();
  const allowed = canUseMcpProposals(bootstrap, user);
  const settings = useHermesSettings(allowed);
  // Pocket asks render failures inline (below), so the hook's error toast is
  // suppressed for this caller only.
  const ask = useAskHermes({ suppressErrorToast: true });
  const plan = usePlanMyDay();
  const shell = useShell();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  // Opener captured when the pocket mounts, for the Escape close below.
  // Reuses the dialog-focus tracking (last outside-dialog focus), which
  // also resolves sheet openers whose menuitem already unmounted.
  const pocketOpenerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (pocketOpenerRef.current === null) {
      pocketOpenerRef.current = captureDialogOpener();
    }
  }, []);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const sendButtonRef = useRef<HTMLButtonElement | null>(null);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  // Whether the thread was at (or near) the bottom before the latest
  // content arrived; tracked on scroll so auto-scroll never yanks a user
  // who scrolled up to re-read history.
  const threadNearBottomRef = useRef(true);
  // Set on a non-abort failure so the settle transition focuses Retry
  // instead of the composer; `retryFocusEligibleRef` records whether the
  // settle-time focus position allowed a focus move at all (the failed
  // bubble may mount one commit after the settle effect runs).
  const focusRetryOnSettleRef = useRef(false);
  const retryFocusEligibleRef = useRef(false);
  // Cross-account guard: the host keys this bar by user.id (remount), and
  // this ref+effect are the belt-and-suspenders reset if the id changes
  // without a remount. Callbacks from a previous account's ask check the
  // owner id captured at dispatch and drop their result.
  const userId = user?.id ?? null;
  const currentUserIdRef = useRef(userId);
  currentUserIdRef.current = userId;
  const previousUserIdRef = useRef<string | null | undefined>(undefined);
  const askCancelRef = useRef(ask.cancel);
  askCancelRef.current = ask.cancel;
  // Synchronous in-flight lock: `ask.isPending` flips on render, so two
  // submit signals in the same tick (Enter keydown + form submit) could
  // otherwise both pass the pending check and dispatch twice.
  const sendLockRef = useRef(false);
  const wasPendingRef = useRef(false);
  const [prompt, setPrompt] = useState("");
  // Display state: every message in this pocket session, never sliced. The
  // server cap applies only to the copies sent with each request.
  const [turns, setTurns] = useState<HermesTurn[]>([]);
  const [exchange, setExchange] = useState<HermesExchange | null>(null);
  // A failed or stopped ask, kept visible in-thread with its Retry action.
  // `prompt` is the failed user text (Retry resends it with a freshly built
  // context, not the stale captured payload); `priorTurns` is the full
  // display thread from before the user turn, so a successful retry commits
  // exactly one user turn. `message` is null when the user pressed Stop
  // (not a failure to alert on).
  const [failedAsk, setFailedAsk] = useState<{
    prompt: string;
    priorTurns: HermesTurn[];
    message: string | null;
  } | null>(null);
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
    // preventScroll: opening the pocket (e.g. a queued ⌘J flushing after
    // bootstrap) must focus the composer without scrolling the page to it.
    const focus = () => inputRef.current?.focus({ preventScroll: true });
    window.addEventListener("morrow:focus-hermes", focus);
    return () => window.removeEventListener("morrow:focus-hermes", focus);
  }, []);

  // Cross-account reset (defense in depth behind the host's user key):
  // on an actual id change, cancel any in-flight ask and drop every piece
  // of ephemeral thread state so nothing from the previous account renders.
  useEffect(() => {
    const previous = previousUserIdRef.current;
    previousUserIdRef.current = userId;
    if (!previous || previous === userId) return;
    askCancelRef.current?.();
    sendLockRef.current = false;
    focusRetryOnSettleRef.current = false;
    retryFocusEligibleRef.current = false;
    threadNearBottomRef.current = true;
    setPrompt("");
    setTurns([]);
    setExchange(null);
    setFailedAsk(null);
    setElapsedTick(0);
  }, [userId]);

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

  // On settle (success, error, or Stop) focus would otherwise drop to
  // <body>: the focused element is the Stop button (unmounted) or the send
  // button (disabled once the prompt clears). Return focus only when focus
  // is on <body>, the composer, or the send button — if the user
  // intentionally moved focus elsewhere while waiting, never steal it.
  // On a failure (not Stop) the Retry button takes the focus instead of
  // the composer. On coarse-pointer devices the <body> branch is dropped:
  // refocusing the composer there reshows the Android IME the user just
  // dismissed (composer/send-button branches still apply).
  useEffect(() => {
    const wasPending = wasPendingRef.current;
    wasPendingRef.current = ask.isPending;
    if (!ask.isPending) sendLockRef.current = false;
    if (!wasPending || ask.isPending) return;
    const composer = inputRef.current;
    if (!composer) return;
    const active = document.activeElement;
    const eligible =
      active === composer ||
      active === sendButtonRef.current ||
      (active === document.body && !isCoarsePointer());
    if (focusRetryOnSettleRef.current) {
      retryFocusEligibleRef.current = eligible;
      if (!eligible) {
        focusRetryOnSettleRef.current = false;
        retryFocusEligibleRef.current = false;
        return;
      }
      // The failed bubble usually mounts in this same commit; if it has
      // not yet, the failedAsk effect below focuses Retry when it appears.
      if (retryButtonRef.current) {
        retryButtonRef.current.focus({ preventScroll: true });
        focusRetryOnSettleRef.current = false;
        retryFocusEligibleRef.current = false;
      }
      return;
    }
    if (eligible) composer.focus({ preventScroll: true });
  }, [ask.isPending]);

  // Late-mount half of the failure focus move (see the settle effect).
  useEffect(() => {
    if (
      !failedAsk ||
      !focusRetryOnSettleRef.current ||
      !retryFocusEligibleRef.current
    ) {
      return;
    }
    retryButtonRef.current?.focus({ preventScroll: true });
    focusRetryOnSettleRef.current = false;
    retryFocusEligibleRef.current = false;
  }, [failedAsk]);

  // Auto-scroll only when the user was already near the bottom (tracked on
  // scroll into `threadNearBottomRef`, ≤80px): new content must not yank
  // the scroll position of someone reading history above.
  useEffect(() => {
    const thread = threadRef.current;
    if (!thread || !threadNearBottomRef.current) return;
    thread.scrollTo?.({ top: thread.scrollHeight });
  }, [exchange, turns, ask.isPending, failedAsk]);

  // Dispatch one ask (fresh send or retry). On failure or Stop the user turn
  // stays visible in-thread via `failedAsk` with a Retry action; on success
  // the exchange commits exactly one user turn plus the assistant reply,
  // superseding the failed bubble. Results arriving after an account switch
  // are dropped (owner-id guard) so a previous account's late reply can
  // never commit into the new account's thread.
  const startAsk = useCallback(
    (
      input: HermesAskInput,
      priorTurns: HermesTurn[],
      clearDraft: boolean,
    ) => {
      if (ask.isPending || sendLockRef.current) return;
      sendLockRef.current = true;
      focusRetryOnSettleRef.current = false;
      retryFocusEligibleRef.current = false;
      if (clearDraft) setPrompt("");
      setExchange(null);
      setFailedAsk(null);
      const ownerUserId = currentUserIdRef.current;
      ask.mutate(input, {
        onSuccess: (result) => {
          if (currentUserIdRef.current !== ownerUserId) return;
          focusRetryOnSettleRef.current = false;
          setFailedAsk(null);
          setExchange({
            prompt: input.prompt,
            reply: result.reply,
            proposalId: result.proposal?.proposalId ?? null,
          });
          setTurns([
            ...priorTurns,
            { role: "user" as const, text: input.prompt },
            { role: "assistant" as const, text: result.reply },
          ]);
        },
        onError: (error) => {
          if (currentUserIdRef.current !== ownerUserId) return;
          if (isAbortError(error)) {
            // Stopped by the user: keep the prompt with Retry, but no alert
            // and no Retry-focus steal (settle returns to the composer).
            focusRetryOnSettleRef.current = false;
            setFailedAsk({ prompt: input.prompt, priorTurns, message: null });
            return;
          }
          // Failure: settle focuses the Retry button (see settle effect).
          focusRetryOnSettleRef.current = true;
          setFailedAsk({
            prompt: input.prompt,
            priorTurns,
            message: apiErrorMessage(error),
          });
        },
      });
    },
    [ask],
  );

  // The one context builder every send/retry uses, evaluated at dispatch
  // time from the live view/task/note values.
  const buildContext = useCallback(
    (): HermesAskInput["context"] => ({
      activeView,
      activeListId,
      activeDate,
      selectedItemId: shell.selectedTaskId,
      selectedItemNotes: selectedTask?.notes ?? null,
      dailyNote: activeNote,
      listHeaderNote: activeList?.headerNote ?? null,
    }),
    [
      activeDate,
      activeList?.headerNote,
      activeListId,
      activeNote,
      activeView,
      selectedTask?.notes,
      shell.selectedTaskId,
    ],
  );

  const send = useCallback(
    (text: string) => {
      const value = text.trim();
      if (!value) return;
      startAsk(
        buildHermesAskInput({
          prompt: value,
          context: buildContext(),
          // Payload only: last few prior messages (server cap unit is
          // individual messages). Display state above keeps the full thread.
          turns,
        }),
        turns,
        true,
      );
    },
    [buildContext, startAsk, turns],
  );

  const retryFailed = useCallback(() => {
    if (!failedAsk) return;
    // Resend the failed prompt + prior turns, but rebuild the context
    // FRESH through the same builder a normal send uses — the view, list,
    // scratchpad, and selected reminder may all have changed since the
    // failed attempt. The composer draft is not cleared by a retry.
    startAsk(
      buildHermesAskInput({
        prompt: failedAsk.prompt,
        context: buildContext(),
        turns: failedAsk.priorTurns,
      }),
      failedAsk.priorTurns,
      false,
    );
  }, [buildContext, failedAsk, startAsk]);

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

  // Escape closes the pocket from inside it, instead of relying on the
  // App-level handler (which never sees Escape while a sheet dialog is
  // open). Closing is idempotent via `closeRail`: on mobile the sheet
  // unmounts too, and its own close-autofocus restore runs harmlessly
  // alongside this one (a connected opener is the target either way, so
  // the two restores converge). Focus restore reuses the App Escape
  // chain (opener, then same-task row, then page focus target / heading,
  // then <main>) and runs only while focus is still inside the pocket or
  // the shared eligibility helper allows it - a deliberate move elsewhere
  // is never stolen. The deferred second
  // restore covers an opener (e.g. a desktop rail tab) that the close
  // itself unmounts by collapsing the rail: the chain then falls back to
  // the page heading/main instead of the generic first-row landing.
  const onPocketKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    const active = document.activeElement;
    const insidePocket =
      active === null ||
      active === document.body ||
      (active instanceof HTMLElement &&
        event.currentTarget.contains(active));
    const restoreEligible =
      insidePocket || isPanelEscapeFocusEligible(document);
    const opener = pocketOpenerRef.current;
    pocketOpenerRef.current = null;
    shell.closeRail?.();
    if (!restoreEligible) return;
    restorePanelFocusOnEscape({ opener, taskId: null });
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() =>
        restorePanelFocusOnEscape({ opener, taskId: null }),
      );
    });
  };

  if (!allowed) return null;

  const available = settings.data?.available === true;

  if (!available) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
        onKeyDown={onPocketKeyDown}
      >
        <Sparkles className="h-5 w-5 text-accent" aria-hidden="true" />
        <p className="serif text-17 text-ink">Hermes is off.</p>
        <p className="text-13 leading-relaxed text-muted">
          Reminders, notes, calendar, and search keep working. Turn Hermes on
          in Settings, or use the deterministic day plan now.
        </p>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => {
            // aria-disabled (not disabled) keeps the button focusable
            // while pending so focus does not drop to <body>; the guard
            // makes Enter/Space/click a no-op in that state.
            if (plan.isPending) return;
            plan.mutate({
              timezone:
                user?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
            });
          }}
          aria-disabled={plan.isPending ? true : undefined}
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
  const progressBar = hermesProgressBarState(ask.progress?.stage ?? null);
  const hasThread = turns.length > 0 || exchange !== null || failedAsk !== null;

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={onPocketKeyDown}>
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
            disabled={ask.isPending}
            onClick={() => {
              // Clearing a failed ask restores its prompt into the composer
              // first, so the text is not lost with the bubble; the draft
              // currently in the composer is replaced by that prompt.
              if (failedAsk) setPrompt(failedAsk.prompt);
              focusRetryOnSettleRef.current = false;
              retryFocusEligibleRef.current = false;
              setTurns([]);
              setExchange(null);
              setFailedAsk(null);
            }}
          >
            <X className="h-3 w-3" aria-hidden="true" /> Clear
          </button>
        ) : null}
      </div>

      <div
        ref={threadRef}
        data-hermes-thread="true"
        onScroll={(event) => {
          threadNearBottomRef.current = isHermesThreadNearBottom(
            event.currentTarget,
          );
        }}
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

        {failedAsk && !ask.isPending ? (
          // aria-live="off": the bubble lives inside the polite thread live
          // region, which would re-announce the prompt text; the role=alert
          // message inside stays the single assertive announcement.
          <div
            aria-live="off"
            className="rounded-md border border-hairline bg-canvas/70 px-2.5 py-2"
          >
            <p className="text-11 font-semibold uppercase tracking-wide text-faint">
              You
            </p>
            <p className="mt-0.5 whitespace-pre-line text-12 leading-relaxed text-ink-soft">
              {failedAsk.prompt}
            </p>
            {failedAsk.message ? (
              <p
                role="alert"
                className="mt-1 text-12 leading-relaxed text-danger"
              >
                {failedAsk.message}
              </p>
            ) : (
              <p className="mt-1 text-12 leading-relaxed text-muted">
                Stopped before Hermes replied.
              </p>
            )}
            <button
              ref={retryButtonRef}
              type="button"
              className="chip mt-1.5"
              onClick={retryFailed}
              disabled={ask.isPending}
            >
              Retry
            </button>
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

      </div>

      {/* The pending card renders as a sibling AFTER the thread scroll
          container (outside its aria-live region): inside the thread, the
          polite live region re-announced every progress label/step change.
          Out here the card's own status region announces the label once,
          and the steps list stays browseable by screen-reader/virtual
          cursor instead of being hidden from AT. */}
      {ask.isPending ? (
        <div className="shrink-0 px-3 pb-2">
          {progressBar.indeterminate ? (
            <style>{`@keyframes hermes-progress-indeterminate { 0% { transform: translateX(-110%); } 100% { transform: translateX(210%); } } .hermes-progress-indeterminate { animation: hermes-progress-indeterminate 1.6s ease-in-out infinite; }`}</style>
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
            <div
              role="progressbar"
              aria-label={ask.progress?.label ?? "Sending to Hermes…"}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressBar.valueNow ?? undefined}
              className="mt-2 h-1.5 overflow-hidden rounded-full bg-hairline"
            >
              <div
                aria-hidden="true"
                data-indeterminate={progressBar.indeterminate || undefined}
                className={cn(
                  "h-full rounded-full bg-accent",
                  progressBar.indeterminate
                    ? "hermes-progress-indeterminate"
                    : "transition-[width]",
                )}
                style={{ width: `${progressBar.percent}%` }}
              />
            </div>
            {ask.progress?.steps.length ? (
              <ol
                aria-label="Hermes progress steps"
                className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-11 text-faint"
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
        className="shrink-0 border-t border-hairline p-2"
        onSubmit={(event) => {
          event.preventDefault();
          send(prompt);
        }}
      >
        <div className="flex items-end gap-1 rounded-md border border-accent/50 bg-canvas/80 px-1.5 py-1 transition-colors focus-within:border-accent">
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
            className="touch-min-44 max-h-28 min-h-9 min-w-0 flex-1 resize-none bg-transparent px-1.5 py-1.5 text-13 text-ink outline-none placeholder:text-faint"
          />
          <kbd className="kbd mb-1.5 hidden lg:inline-flex">⌘J</kbd>
          <button
            ref={sendButtonRef}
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
          {ask.isPending ? " · Sending paused while Hermes responds" : ""}
        </p>
      </form>
    </div>
  );
}
