/**
 * Focus target after a keyboard pick commit (driven by the bounded
 * monitor `deferPickCommitFocus`, so a late optimistic detachment is
 * still caught): the originating trigger if it is still in the
 * document (the usual
 * actions-menu case, where the row stays mounted); otherwise the
 * first remaining `[data-schedule-trigger]` — preferring the list
 * region captured before the close (the next triage row), then the
 * document — then the same for `[data-actions-trigger]`; then the
 * page heading (`[data-page-focus-target]`, else the first `h1`,
 * made programmatically focusable); otherwise `null` (focus stays
 * on `<body>`). Returns the element that was focused, if any.
 */
export function focusPickCommitFallback({
  trigger = null,
  scope = null,
  ownerDocument = document,
}: {
  trigger?: HTMLElement | null;
  /** List region captured before close, while the trigger was mounted. */
  scope?: HTMLElement | null;
  ownerDocument?: Document;
} = {}): HTMLElement | null {
  if (trigger && ownerDocument.contains(trigger)) {
    trigger.focus();
    return trigger;
  }
  const scopes: ParentNode[] = [];
  if (scope && ownerDocument.contains(scope)) scopes.push(scope);
  scopes.push(ownerDocument);
  for (const selector of ["[data-schedule-trigger]", "[data-actions-trigger]"]) {
    for (const scopeNode of scopes) {
      for (const candidate of scopeNode.querySelectorAll<HTMLElement>(selector)) {
        if (!ownerDocument.contains(candidate)) continue;
        if ((candidate as HTMLButtonElement).disabled) continue;
        candidate.focus();
        return candidate;
      }
    }
  }
  const heading =
    ownerDocument.querySelector<HTMLElement>("[data-page-focus-target]") ??
    ownerDocument.querySelector<HTMLElement>("h1");
  if (heading) {
    if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
    heading.focus();
    return heading;
  }
  return null;
}

/**
 * Run `callback` one frame later: `requestAnimationFrame` when
 * available, else a zero timer. Used only for the FIRST attempt of
 * `deferPickCommitFocus` below; later attempts are timed retries.
 */
export function deferOneFrame(callback: () => void): void {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(callback);
  } else {
    setTimeout(callback, 0);
  }
}

/**
 * Retry delays (ms) BETWEEN attempts of the pick-commit focus monitor:
 * attempts land at rAF, then ~60ms, ~180ms and ~400ms after the commit.
 */
export const PICK_COMMIT_FOCUS_RETRY_DELAYS_MS = [60, 120, 220] as const;

interface PendingPickCommitFocus {
  cancel: () => void;
}

/**
 * The one in-flight pick-commit focus monitor, if any (module scope on
 * purpose — see `deferPickCommitFocus`). A second commit supersedes
 * (cancels) the first so timers from an earlier commit can never steal
 * focus after a later one.
 */
let pendingPickCommitFocus: PendingPickCommitFocus | null = null;

/** Cancel the in-flight pick-commit focus monitor, if any. */
export function cancelPendingPickCommitFocus(): void {
  pendingPickCommitFocus?.cancel();
}

/**
 * Bounded retry monitor for focus after a keyboard pick commit
 * (Enter/Tab via `scheduleOn`'s `returnFocus` path, and the harmless
 * Tab-partial dismiss that reuses it).
 *
 * Why a monitor and not a single deferred frame: on triage rows the
 * optimistic schedule unmounts the row only AFTER `onMutate`'s
 * `cancelQueries` round-trip, so a one-frame defer can run while the
 * originating trigger is still mounted, focus it, and then lose focus
 * to `<body>` when the trigger unmounts a few dozen ms later — the
 * fallback chain never runs. Instead, attempts at rAF, ~60ms, ~180ms
 * and ~400ms re-check the captured trigger:
 *
 * - trigger still in the document: focus it and KEEP monitoring until
 *   the deadline (a late detach is caught by a later attempt);
 * - trigger detached (or absent/disabled): run
 *   `focusPickCommitFallback`'s chain immediately and stop;
 * - `document.activeElement` is some OTHER element (not `<body>`, not
 *   the captured trigger, and not inside the closing menu): the user
 *   deliberately moved focus during the window — abort without
 *   stealing it back.
 *
 * The monitor is module-level state holding only element refs and
 * timers, deliberately NOT tied to any `TaskRow` effect cleanup: on
 * triage the committing row's own unmount is exactly the event the
 * monitor must survive to catch. Cancellation happens only via
 * supersede (a newer commit), the user-moved-focus abort, the
 * fallback/deadline finish, or an explicit
 * `cancelPendingPickCommitFocus`.
 */
export function deferPickCommitFocus({
  trigger = null,
  scope = null,
  ownerDocument = document,
  retryDelaysMs,
}: {
  trigger?: HTMLElement | null;
  /** List region captured before close, while the trigger was mounted. */
  scope?: HTMLElement | null;
  ownerDocument?: Document;
  /** Delays between attempts; defaults to rAF, ~60ms, ~180ms, ~400ms. */
  retryDelaysMs?: readonly number[];
} = {}): void {
  pendingPickCommitFocus?.cancel();
  const retryDelays = retryDelaysMs ?? PICK_COMMIT_FOCUS_RETRY_DELAYS_MS;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let nextRetryIndex = 0;

  function cancel() {
    cancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pendingPickCommitFocus === record) pendingPickCommitFocus = null;
  }
  const record: PendingPickCommitFocus = { cancel };
  pendingPickCommitFocus = record;

  function finish() {
    cancel();
  }

  // Named for the frame so trigger.focus() calls from this path stay
  // attributable to the schedule-on commit in test stack spies.
  function scheduleOnDeferredFocus() {
    if (cancelled || pendingPickCommitFocus !== record) return;
    timer = null;
    const active = ownerDocument.activeElement;
    const insideClosingMenu =
      active !== null &&
      active.closest?.('[role="menu"]') != null;
    const userMovedFocus =
      active !== null &&
      active !== ownerDocument.body &&
      (active as HTMLElement) !== trigger &&
      !insideClosingMenu;
    if (userMovedFocus) {
      finish();
      return;
    }
    const focused = focusPickCommitFallback({
      trigger,
      scope,
      ownerDocument,
    });
    // Anything other than refocusing the captured trigger means the
    // fallback chain landed (or gave up to <body>): done. The same
    // holds once the retry budget is exhausted.
    if (focused !== trigger || nextRetryIndex >= retryDelays.length) {
      finish();
      return;
    }
    // Trigger still mounted and focused: keep monitoring until the
    // deadline so a late optimistic-removal detach still falls back.
    timer = setTimeout(scheduleOnDeferredFocus, retryDelays[nextRetryIndex++]);
  }

  deferOneFrame(scheduleOnDeferredFocus);
}

/**
 * Retry delays (ms) BETWEEN attempts of the complete-toggle focus
 * monitor (`deferCompleteToggleFocus`): attempts land at rAF, then
 * ~60ms, ~180ms and ~400ms after the toggle, mirroring the pick-date
 * monitor's budget.
 */
export const COMPLETE_TOGGLE_FOCUS_RETRY_DELAYS_MS = [60, 120, 220] as const;

interface PendingCompleteToggleFocus {
  cancel: () => void;
}

/**
 * The one in-flight complete-toggle focus monitor, if any (module
 * scope, like the pick-commit monitor: the confirming row's unmount
 * is exactly the event the monitor must survive). A second toggle
 * supersedes (cancels) the first.
 */
let pendingCompleteToggleFocus: PendingCompleteToggleFocus | null = null;

/** Cancel the in-flight complete-toggle focus monitor, if any. */
export function cancelPendingCompleteToggleFocus(): void {
  pendingCompleteToggleFocus?.cancel();
}

function isBodyOrMainElement(
  element: Element | null,
  ownerDocument: Document,
): boolean {
  return (
    element === ownerDocument.body ||
    element?.tagName === "MAIN" ||
    element?.id === "main"
  );
}

/**
 * Focus target after a complete-toggle drops focus: the next row's
 * complete-toggle captured before the mutation (`nextToggle`), else
 * the first remaining complete-toggle in the captured list `scope`,
 * else the captured next row's title button, else `scope`'s heading
 * (made programmatically focusable), else the page heading. Returns
 * the element focused, if any. Does nothing when the captured toggle
 * is still mounted (the label simply flipped to "Mark incomplete").
 */
export function focusCompleteToggleFallback({
  button = null,
  nextToggle = null,
  nextRow = null,
  scope = null,
  ownerDocument = document,
}: {
  button?: HTMLElement | null;
  nextToggle?: HTMLElement | null;
  nextRow?: HTMLElement | null;
  scope?: HTMLElement | null;
  ownerDocument?: Document;
} = {}): HTMLElement | null {
  if (button && ownerDocument.contains(button)) return null;
  const scopes: ParentNode[] = [];
  if (scope && ownerDocument.contains(scope)) scopes.push(scope);
  scopes.push(ownerDocument);
  const focusCandidate = (candidate: HTMLElement | null) => {
    if (!candidate || !ownerDocument.contains(candidate)) return null;
    if ((candidate as HTMLButtonElement).disabled) return null;
    candidate.focus({ preventScroll: true });
    return candidate;
  };
  const fromNext = focusCandidate(nextToggle);
  if (fromNext) return fromNext;
  // Remaining toggles are searched only in the captured list scope:
  // jumping to an unrelated list's first row when the whole scope
  // unmounted would land the user somewhere they never were.
  if (scopes.length > 1) {
    const focused = focusCandidate(
      scopes[0]!.querySelector<HTMLElement>(".task-check"),
    );
    if (focused) return focused;
  }
  if (nextRow && ownerDocument.contains(nextRow)) {
    const titleButton = [
      ...nextRow.querySelectorAll<HTMLElement>("button"),
    ].find((candidate) => !candidate.classList.contains("task-check"));
    const focused = focusCandidate(titleButton ?? null);
    if (focused) return focused;
  }
  for (const scopeNode of scopes) {
    const heading = scopeNode.querySelector<HTMLElement>(
      scopeNode === ownerDocument
        ? "[data-page-focus-target], h1"
        : "[data-page-focus-target], h1, h2, h3",
    );
    if (heading) {
      if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
      const focused = focusCandidate(heading);
      if (focused) return focused;
    }
  }
  return null;
}

/**
 * Bounded retry monitor for focus after a complete-toggle (the row
 * checkbox). Completing a task can unmount/move its row (Today's open
 * list) only AFTER the optimistic mutation round-trip, dropping
 * keyboard focus to `<main>`/`<body>`; a one-frame defer can run
 * while the button is still mounted and then lose focus anyway.
 * Attempts at rAF, ~60ms, ~180ms and ~400ms re-check the captured
 * button: still mounted -> keep monitoring to the deadline and do
 * nothing; detached while focus sits on `<body>`/`<main>` -> run
 * `focusCompleteToggleFallback` and stop; focus deliberately moved
 * elsewhere by the user during the window -> abort without stealing.
 */
export function deferCompleteToggleFocus({
  button = null,
  nextToggle = null,
  nextRow = null,
  scope = null,
  ownerDocument = document,
  retryDelaysMs,
}: {
  button?: HTMLElement | null;
  nextToggle?: HTMLElement | null;
  nextRow?: HTMLElement | null;
  scope?: HTMLElement | null;
  ownerDocument?: Document;
  retryDelaysMs?: readonly number[];
} = {}): void {
  pendingCompleteToggleFocus?.cancel();
  const retryDelays = retryDelaysMs ?? COMPLETE_TOGGLE_FOCUS_RETRY_DELAYS_MS;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let nextRetryIndex = 0;

  function cancel() {
    cancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pendingCompleteToggleFocus === record)
      pendingCompleteToggleFocus = null;
  }
  const record: PendingCompleteToggleFocus = { cancel };

  function attempt() {
    if (cancelled || pendingCompleteToggleFocus !== record) return;
    timer = null;
    const active = ownerDocument.activeElement;
    const stillMounted = button !== null && ownerDocument.contains(button);
    if (!stillMounted) {
      const userMovedFocus =
        active !== null &&
        active !== button &&
        !isBodyOrMainElement(active, ownerDocument);
      if (userMovedFocus) {
        cancel();
        return;
      }
      focusCompleteToggleFallback({
        button,
        nextToggle,
        nextRow,
        scope,
        ownerDocument,
      });
      cancel();
      return;
    }
    // Button stayed mounted (e.g. reopen flips its label): nothing to
    // repair. Keep monitoring until the deadline in case a late
    // optimistic removal detaches it after all.
    if (nextRetryIndex >= retryDelays.length) {
      cancel();
      return;
    }
    timer = setTimeout(attempt, retryDelays[nextRetryIndex++]);
  }
  pendingCompleteToggleFocus = record;
  deferOneFrame(attempt);
}
