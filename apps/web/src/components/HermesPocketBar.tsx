import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowUp,
  Check,
  Loader2,
  RotateCcw,
  Sparkles,
  Wand2,
  X,
} from "lucide-react";
import { useAppData } from "@/lib/queries";
import { canUseMcpProposals } from "@/lib/mcp";
import { usePlanMyDay } from "@/lib/proposals";
import {
  buildHermesAskInput,
  isHermesThreadNearBottom,
  useHermesSettings,
  type HermesAskInput,
  type HermesProgressStage,
  type HermesTurn,
} from "@/lib/hermes";
import {
  cancelActiveHermesAsk,
  getActiveHermesAsk,
  startActiveHermesAsk,
  useActiveHermesAsk,
} from "@/lib/hermes-active";
import {
  clearHermesThread,
  loadHermesThread,
  saveHermesThread,
  type HermesExchange,
  type HermesFailedAsk,
} from "@/lib/hermes-thread";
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
 * the full thread for display (bubbles are never windowed away), scoped to
 * the current browser tab session in `sessionStorage` so closing the panel or
 * reloading restores the same chat, and sends only the last few messages as
 * context (see `hermesTurnsForRequest`). Quick actions stay above the thread,
 * the thread scrolls, and the composer is pinned to the bottom.
 */
export function HermesPocketBar({
  variant = "rail",
}: {
  variant?: "rail" | "sheet";
}) {
  const { user, bootstrap, tasks, lists, dailyNotes } = useAppData();
  const allowed = canUseMcpProposals(bootstrap, user);
  const settings = useHermesSettings(allowed);
  const queryClient = useQueryClient();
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
  // without a remount. The coordinator is likewise keyed by ownerUserId.
  const userId = user?.id ?? null;
  const currentUserIdRef = useRef(userId);
  currentUserIdRef.current = userId;
  const previousUserIdRef = useRef<string | null | undefined>(undefined);
  const activeAsk = useActiveHermesAsk(userId);
  const isPending = activeAsk !== null;
  const pendingPrompt = activeAsk?.prompt ?? null;
  const progress = activeAsk?.progress ?? null;
  // Synchronous in-flight lock: `isPending` flips on render, so two submit
  // signals in the same tick (Enter keydown + form submit) could otherwise
  // both pass the pending check and dispatch twice.
  const sendLockRef = useRef(false);
  const wasPendingRef = useRef(false);
  const pendingOwnerRef = useRef<string | null>(null);
  const [prompt, setPrompt] = useState("");
  // Display state: every completed message in this browser-tab session, never
  // sliced. The owner id travels with the state so a cross-account render can
  // never persist or display the previous account's thread. The server cap
  // applies only to the copies sent with each request.
  const [thread, setThread] = useState<{
    ownerUserId: string | null;
    turns: HermesTurn[];
    exchange: HermesExchange | null;
    failedAsk: HermesFailedAsk | null;
  }>(() => {
    const restored = loadHermesThread(userId);
    return {
      ownerUserId: userId,
      turns: restored.turns,
      exchange: restored.exchange,
      failedAsk: restored.failedAsk,
    };
  });
  const turns = thread.ownerUserId === userId ? thread.turns : [];
  const exchange = thread.ownerUserId === userId ? thread.exchange : null;
  // A failed or stopped ask, kept visible in-thread with its Retry action.
  // `prompt` is the failed user text (Retry resends it with a freshly built
  // context, not the stale captured payload); `priorTurns` is the full
  // display thread from before the user turn, so a successful retry commits
  // exactly one user turn. `message` is null when the user pressed Stop
  // (not a failure to alert on).
  const failedAsk = thread.ownerUserId === userId ? thread.failedAsk : null;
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
  // on an actual id change, cancel any in-flight ask, clear the previous
  // session's stored thread, and reset the composer so nothing from the
  // previous account renders or is sent as context.
  useEffect(() => {
    const previous = previousUserIdRef.current;
    previousUserIdRef.current = userId;
    if (!previous || previous === userId) return;
    // A transient null user (bootstrap/logout teardown) is not an account
    // switch: do not wipe the stored tab-session thread here. Real session
    // boundaries clear it explicitly via session/workspace lifecycle.
    if (!userId) return;
    sendLockRef.current = false;
    focusRetryOnSettleRef.current = false;
    retryFocusEligibleRef.current = false;
    threadNearBottomRef.current = true;
    pendingOwnerRef.current = null;
    clearHermesThread();
    setPrompt("");
    setThread({
      ownerUserId: userId,
      turns: [],
      exchange: null,
      failedAsk: null,
    });
    setElapsedTick(0);
  }, [userId]);

  // Persist only the thread owned by the current account. On an account
  // switch the render still carries the old ownerUserId, so this effect skips
  // writing stale turns under the new account while the reset above runs. A
  // transient null user / disallowed render must never wipe stored history.
  useEffect(() => {
    if (!allowed || !userId || thread.ownerUserId !== userId) return;
    saveHermesThread(userId, {
      turns: thread.turns,
      exchange: thread.exchange,
      failedAsk: thread.failedAsk,
    });
  }, [allowed, thread, userId]);

  const activeStartedAt = activeAsk?.startedAt ?? null;
  useEffect(() => {
    if (!isPending || activeStartedAt === null || !userId) {
      setElapsedTick(0);
      return;
    }
    pendingOwnerRef.current = userId;
    setElapsedTick(Math.max(0, Date.now() - activeStartedAt));
    const timer = window.setInterval(() => {
      setElapsedTick(Math.max(0, Date.now() - activeStartedAt));
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [activeStartedAt, isPending, userId]);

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
    wasPendingRef.current = isPending;
    if (!isPending) sendLockRef.current = false;
    if (!wasPending || isPending) return;
    const settledOwner = pendingOwnerRef.current;
    pendingOwnerRef.current = null;
    if (!userId || settledOwner !== userId) return;
    // The coordinator writes the completed/reply-or-failed snapshot to
    // sessionStorage before clearing the active entry, so reload it even
    // when this component stayed mounted.
    const loaded = loadHermesThread(userId);
    setThread({
      ownerUserId: userId,
      turns: loaded.turns,
      exchange: loaded.exchange,
      failedAsk: loaded.failedAsk,
    });
    const composer = inputRef.current;
    if (!composer) return;
    const active = document.activeElement;
    const eligible =
      active === composer ||
      active === sendButtonRef.current ||
      (active === document.body && !isCoarsePointer());
    const failedWithError =
      loaded.failedAsk !== null && loaded.failedAsk.message !== null;
    if (failedWithError) {
      focusRetryOnSettleRef.current = true;
      retryFocusEligibleRef.current = eligible;
      if (!eligible) {
        focusRetryOnSettleRef.current = false;
        retryFocusEligibleRef.current = false;
        return;
      }
      // The failed bubble usually mounts after the state update above; if
      // it has not yet, the failedAsk effect below focuses Retry when it
      // appears.
      if (retryButtonRef.current) {
        retryButtonRef.current.focus({ preventScroll: true });
        focusRetryOnSettleRef.current = false;
        retryFocusEligibleRef.current = false;
      }
      return;
    }
    if (eligible) composer.focus({ preventScroll: true });
  }, [isPending, userId]);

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
  }, [exchange, turns, isPending, failedAsk]);

  // Dispatch one ask (fresh send or retry). The module-level coordinator owns
  // the request so completing/stopping/failing persists even if this panel
  // unmounts. Results arriving after an account switch/session boundary are
  // dropped by the coordinator's generation/owner guards.
  const startAsk = useCallback(
    (
      input: HermesAskInput,
      priorTurns: HermesTurn[],
      clearDraft: boolean,
    ) => {
      if (isPending || sendLockRef.current || getActiveHermesAsk()) return;
      const ownerUserId = currentUserIdRef.current;
      if (!ownerUserId) return;
      sendLockRef.current = true;
      focusRetryOnSettleRef.current = false;
      retryFocusEligibleRef.current = false;
      if (clearDraft) setPrompt("");
      pendingOwnerRef.current = ownerUserId;
      setThread((previous) =>
        previous.ownerUserId === ownerUserId
          ? { ...previous, exchange: null, failedAsk: null }
          : {
              ownerUserId,
              turns: [],
              exchange: null,
              failedAsk: null,
            },
      );
      startActiveHermesAsk({
        ownerUserId,
        input,
        priorTurns,
        queryClient,
      });
    },
    [isPending, queryClient],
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

  const elapsedMs = Math.max(
    elapsedTick,
    activeAsk ? Math.max(0, Date.now() - activeAsk.startedAt) : 0,
    progress?.elapsedMs ?? 0,
  );
  const progressBar = hermesProgressBarState(progress?.stage ?? null);
  const hasThread = turns.length > 0 || exchange !== null || failedAsk !== null;
  const failedAskMessage = failedAsk?.message ?? null;
  const failedAskNeedsSettings =
    failedAskMessage !== null &&
    /HERMES_LLM_API_KEY|OPENAI_API_KEY|SECRETS_DIR/.test(failedAskMessage);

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
          disabled={isPending}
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
          disabled={isPending}
        >
          Summarize
        </button>
        <button
          type="button"
          className="chip"
          onClick={() => send(EXTRACT_PROMPT)}
          disabled={isPending}
        >
          <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
          Extract tasks
        </button>
        {hasThread ? (
          <button
            type="button"
            className="chip ml-auto text-faint"
            disabled={isPending}
            onClick={() => {
              // Clearing a failed ask restores its prompt into the composer
              // first, so the text is not lost with the bubble; the draft
              // currently in the composer is replaced by that prompt.
              if (failedAsk) setPrompt(failedAsk.prompt);
              focusRetryOnSettleRef.current = false;
              retryFocusEligibleRef.current = false;
              pendingOwnerRef.current = null;
              sendLockRef.current = false;
              // Resets any active ask as well as removing the stored thread.
              clearHermesThread();
              setThread({
                ownerUserId: userId,
                turns: [],
                exchange: null,
                failedAsk: null,
              });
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
          "scroll-fade-top min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-3",
          variant === "sheet" && "max-h-[45dvh]",
        )}
        aria-live="polite"
      >
        {!hasThread && !isPending ? (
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
                  "text-12 font-semibold uppercase tracking-wide",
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
            <p className="text-12 font-semibold uppercase tracking-wide text-accent">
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

        {failedAsk && !isPending ? (
          // aria-live="off": the bubble lives inside the polite thread live
          // region, which would re-announce the prompt text; the role=alert
          // message inside stays the single assertive announcement.
          <div
            aria-live="off"
            className="rounded-md border border-hairline bg-canvas/70 px-2.5 py-2"
          >
            <p className="text-12 font-semibold uppercase tracking-wide text-faint">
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
            <div className="flex flex-wrap items-center gap-2">
              <button
                ref={retryButtonRef}
                type="button"
                className="btn btn-secondary mt-2 min-h-8 gap-1.5 px-2.5 py-1 text-12"
                onClick={retryFailed}
                disabled={isPending}
              >
                <RotateCcw
                  className="h-3.5 w-3.5"
                  aria-hidden="true"
                />
                Retry
              </button>
              {failedAskNeedsSettings ? (
                <Link
                  to="/settings"
                  search={{ section: "mcp" }}
                  className="btn btn-secondary mt-2 min-h-8 px-2.5 py-1 text-12"
                >
                  Open Hermes settings
                </Link>
              ) : null}
            </div>
          </div>
        ) : null}

        {isPending && pendingPrompt ? (
          <div className="rounded-md border border-hairline bg-canvas/70 px-2.5 py-2">
            <p className="text-12 font-semibold uppercase tracking-wide text-faint">
              You
            </p>
            <p className="mt-0.5 whitespace-pre-line text-12 leading-relaxed text-ink-soft">
              {pendingPrompt}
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
      {isPending ? (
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
                {progress?.label ?? "Sending to Hermes…"}
              </p>
              <span
                data-testid="hermes-elapsed"
                className="font-mono text-12 tabular-nums text-faint"
                aria-hidden="true"
              >
                {formatElapsed(elapsedMs)}
              </span>
              <button
                type="button"
                className="chip chip-active shrink-0"
                onClick={cancelActiveHermesAsk}
                aria-label="Stop waiting for Hermes"
              >
                <X className="h-3 w-3" aria-hidden="true" /> Stop
              </button>
            </div>
            <div
              role="progressbar"
              aria-label={progress?.label ?? "Sending to Hermes…"}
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
            {progress?.steps.length ? (
              <ol
                aria-label="Hermes progress steps"
                className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-12 text-faint"
              >
                {progress.steps.map((step, index) => (
                  <li
                    key={step.stage}
                    className="inline-flex items-center gap-1"
                  >
                    {index > 0 ? <span aria-hidden="true">→</span> : null}
                    {step.stage === progress?.stage ? (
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
        className="shrink-0 border-t border-hairline p-2 pb-[calc(0.5rem+env(safe-area-inset-bottom,0px))] md:pb-2"
        onSubmit={(event) => {
          event.preventDefault();
          send(prompt);
        }}
      >
        <div className="input-shell hermes-composer flex items-end gap-1 rounded-xl border border-hairline-strong border-accent/50 bg-raised p-1.5 pl-3 transition-colors focus-within:border-accent">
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
            disabled={isPending || !prompt.trim()}
            aria-label="Send to Hermes"
            aria-busy={isPending}
          >
            <ArrowUp className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        <p className="mt-1 px-1 text-12 leading-relaxed text-faint">
          {activeView === "list" && activeList
            ? `Context: ${listDisplayName(activeList)} list note`
            : activeView === "day"
              ? `Context: ${activeDate} scratchpad`
              : `Context: ${activeDate} scratchpad and open work`}
          {selectedTask ? ` · ${selectedTask.title}` : ""}
          {isPending ? " · Sending paused while Hermes responds" : ""}
        </p>
      </form>
    </div>
  );
}
