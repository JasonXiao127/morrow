import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { useNavigate } from "@tanstack/react-router";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  CalendarDays,
  Check,
  ChevronRight,
  Clock3,
  Cloud,
  FileText,
  Flag,
  ListPlus,
  MoreHorizontal,
  SkipForward,
  Trash2,
  Undo2,
} from "lucide-react";
import type { Task, TaskList } from "@/api";
import {
  addDays,
  dateKey,
  isCompletedOccurrenceToday,
  isDoneTask,
  isHighPriority,
  isPendingSyncTask,
  isTaskOverdue,
  isTaskSnoozed,
  listColorSlug,
  listDisplayName,
  parseDateKey,
  recurrenceLabel,
  snoozeUntilLabel,
  taskList,
  taskTimeLabel,
  todayKeyInZone,
} from "@/lib/format";
import {
  useDeleteTask,
  useSendTaskToScratchpad,
  useTaskActions,
  useUpdateTask,
  useAppData,
} from "@/lib/queries";
import {
  inMinutes,
  scheduleFields,
  scheduleForTask,
  snoozeLabel,
  tomorrowAtNine,
} from "@/lib/schedule";
import { cn } from "@/lib/utils";
import { DialogFrame } from "./DialogFrame";
import { useShell } from "./shell-context";

const SWIPE_THRESHOLD = 64;

/**
 * A complete-checkbox click within this window after a title press on the
 * same row is treated as the second half of an intended double-click: the
 * first click selects the row and the inspector/rail opening shifts the
 * layout, so the second press at the same coordinates can land on the
 * checkbox instead of the title and would complete the task. The guard
 * swallows that one stray activation; the title's own dblclick handler
 * still owns rename.
 */
const TITLE_PRESS_COMPLETE_GUARD_MS = 400;

/**
 * A date is committable only when it is a complete, real calendar date
 * with a full year. Chromium fires `change` with zero-padded partial
 * values while the user is still typing segments (month/day set, first
 * year digit `2` -> `0002-12-25`), so the year floor rejects those
 * partials and the `dateKey` round-trip rejects rollover dates such as
 * Feb 31 that `parseDateKey` would silently roll into March.
 */
function isCommittablePickDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  if (Number(value.slice(0, 4)) < 1900) return false;
  const parsed = parseDateKey(value);
  return parsed !== null && dateKey(parsed) === value;
}

/**
 * Flush decision for a parent-held pending pick value when its menu is
 * dismissed from outside (see `MenuPickDateInput`): a complete, valid
 * date commits exactly as Enter/blur would; `null` (nothing pending),
 * an empty string, and partials such as `0002-12-25` commit nothing.
 * Clearing the pending ref is the caller's job and must happen whether
 * or not this returns a date, so a stale pick can never flush later.
 */
export function pickCommitFromPending(value: string | null): string | null {
  if (value === null || !isCommittablePickDate(value)) return null;
  return value;
}

/**
 * Inclusive point-in-rect hit test (corners count as inside). Used to
 * recognise a click on a menu's own trigger by coordinates: under the
 * modal menu layer the trigger has `pointer-events: none`, so the
 * real click target is the page behind it and only the coordinates
 * still land inside the trigger's rect.
 */
export function isPointInRect(
  x: number,
  y: number,
  rect: { left: number; top: number; right: number; bottom: number },
): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/**
 * Why a pick-date-bearing menu is closing. Set by the dismissal path
 * that initiates the close and consumed by that menu's
 * `onCloseAutoFocus` handler: Radix DropdownMenu composes our handler
 * BEFORE its internal return-focus handler and skips the internal one
 * when ours preventDefaults, and FocusScope likewise skips focusing
 * the previously focused element. Pick-date paths therefore own focus
 * themselves (see below) instead of letting Radix steal it back to the
 * trigger, while paths whose natural outcome IS trigger focus keep
 * Radix's default.
 *
 * - `enter` / `tab`: keyboard pick commits (and Tab-partial dismiss,
 *   which records `tab`): the parent closes the menu programmatically
 *   and monitor-focuses the trigger — or a fallback if the commit
 *   unmounted the row (triage). Radix must not also focus the trigger.
 * - `blur`: mouse-context commit; focus already moved to whatever the
 *   user clicked/blurred to, so no focus steal at all.
 * - `outside`: outside-dismiss flush (with or without a commit); the
 *   outside click target keeps its natural focus. Without prevention
 *   Radix's modal internal handler refocuses the trigger on close
 *   (browser-proven steal when the click target is non-focusable).
 * - `escape` / `item` / `trigger`: allow Radix's default return to
 *   the trigger (Escape cancel, plain menu-item selects, and closing
 *   via the menu's own trigger all land focus on that same trigger).
 */
export type PickDateDismissalSource =
  | "enter"
  | "tab"
  | "blur"
  | "outside"
  | "escape"
  | "item"
  | "trigger";

export function shouldPreventRadixCloseAutoFocus(
  source: PickDateDismissalSource | null | undefined,
): boolean {
  return (
    source === "enter" ||
    source === "tab" ||
    source === "blur" ||
    source === "outside"
  );
}

/**
 * `onCloseAutoFocus` handler for a pick-date menu: reads and clears
 * the menu's dismissal source, preventDefaulting only for the
 * pick-date paths above. Clearing on consumption (plus resetting on
 * open) keeps a stale source from an earlier close from leaking into
 * the next one.
 */
export function handlePickDateCloseAutoFocus(
  sourceRef: { current: PickDateDismissalSource | null },
  event: { preventDefault: () => void },
): void {
  const source = sourceRef.current;
  sourceRef.current = null;
  if (shouldPreventRadixCloseAutoFocus(source)) event.preventDefault();
}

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
function deferOneFrame(callback: () => void): void {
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

/**
 * Pick-date `<input type="date">` rendered inside Radix DropdownMenu
 * content (both the triage Schedule menu and the ⋯ actions menu).
 *
 * Commit semantics: `change` only updates local state — it NEVER
 * schedules. Chromium date inputs fire `change` for every completed
 * segment with padded partials (`…-12-25` after month/day, year `0002`
 * after the first year digit), so committing on change closed the menu
 * mid-typing and lost the remaining year digits (and stray digits could
 * hit app shortcuts). The date commits on Enter, or on blur when it is
 * complete and valid at that point (for example after picking from the
 * native calendar popup and clicking away).
 *
 * - `committedRef` makes a blur that follows an Enter commit a no-op,
 *   so the same pick can never schedule twice.
 * - Escape marks `cancelledRef` and clears the value BEFORE bubbling
 *   (see the keydown handler), so the blur caused by the menu closing
 *   cannot commit. Escape is deliberately not stopped: it must bubble
 *   so DismissableLayer can close the menu.
 * - Tab / Shift+Tab are OWNED by this input (preventDefault +
 *   stopPropagation): the modal menu's FocusScope/DismissableLayer
 *   preventDefaults Tab itself, so a bubbling Tab never dismisses
 *   anything and traps focus in the date input. A committable pending
 *   date commits via `onCommit` (the parent's `scheduleOn` closes the
 *   menu); otherwise pending/value are cleared with cancelled
 *   semantics and `onDismiss` closes the menu without committing, so
 *   no later flush can resurrect the pick.
 * - Every other keydown (digits included) is stopped at the input:
 *   Radix MenuContent otherwise runs typeahead for single-character
 *   keydowns bubbling from descendants and steals focus/digits from
 *   the date segments. This preserves the previous behaviour.
 *
 * Radix unmounts menu content while closed, so each open remounts this
 * input with empty state. The value is also cleared on commit, cancel,
 * and blur (after the commit attempt), so a still-mounted instance has
 * nothing stale to commit on a later blur. A blur commit racing a menu
 * item click is harmless: the item's own `scheduleOn` runs afterwards
 * and is the final state.
 *
 * Outside-dismiss flush: clicking outside the menu dismisses (and
 * unmounts) the content on pointerdown BEFORE this input's blur fires,
 * so a blur commit alone loses a complete typed date. To cover that,
 * every `change` also reports the raw value via `onPendingChange`, and
 * pending is cleared with `null` on an Enter commit, on Escape-cancel,
 * when a blur attempt completes, and on unmount (menu closed by any
 * path, e.g. a menu-item click). The parent keeps the pending value in
 * a ref and flushes it from the menu's `onInteractOutside`. Escape
 * never reaches that handler, and inside-menu item clicks are not
 * outside interactions, so neither flushes.
 *
 * Focus return is source-based: `onCommit` receives the commit
 * `source`. Enter and Tab are keyboard commits whose parent closes the
 * menu programmatically via `scheduleOn`, bypassing Radix's own
 * focus-return-on-close, so without help focus would be left on
 * `<body>`; those sources ask the parent to return focus to the menu
 * trigger — via a bounded retry monitor (rAF, ~60/180/400ms), with a
 * fallback chain the moment the trigger detaches (an optimistic
 * triage schedule removes the row, possibly after the first frame;
 * see `deferPickCommitFocus`). Blur is a mouse-context commit
 * (focus already moved to whatever the user clicked), so it must not
 * pull focus back. The parent records the dismissal source (this
 * callback's source, the outside flush, Escape, item, trigger) and
 * its menus' `onCloseAutoFocus` preventDefaults Radix's return-focus
 * for the pick-date paths (enter/tab/blur/outside) so Radix cannot
 * steal focus back to a trigger the parent has deliberately left.
 * Cancel paths keep Radix's default return to the trigger (Escape,
 * trigger-click), except Tab-partial-dismiss, which records `tab`
 * and monitor-focuses its own trigger like a keyboard commit.
 */
export type MenuPickDateCommitSource = "enter" | "tab" | "blur";

export function MenuPickDateInput({
  id,
  onCommit,
  onPendingChange,
  onDismiss,
  inputRef,
}: {
  id: string;
  onCommit: (date: string, source: MenuPickDateCommitSource) => void;
  onPendingChange?: (value: string | null) => void;
  /** Close the owning menu without committing (Tab with no committable date). */
  onDismiss?: () => void;
  /** Lets the owning menu move keyboard focus into this input ("Pick a date…"). */
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const [value, setValue] = useState("");
  const valueRef = useRef("");
  const committedRef = useRef(false);
  const cancelledRef = useRef(false);
  // Latest pending callback for the unmount cleanup, so an inline parent
  // callback re-created on re-render never triggers a spurious clear.
  const onPendingChangeRef = useRef(onPendingChange);
  useEffect(() => {
    onPendingChangeRef.current = onPendingChange;
  }, [onPendingChange]);
  useEffect(() => {
    return () => {
      onPendingChangeRef.current?.(null);
    };
  }, []);

  const updateValue = (next: string) => {
    valueRef.current = next;
    setValue(next);
  };

  const tryCommit = (source: MenuPickDateCommitSource): boolean => {
    if (committedRef.current || cancelledRef.current) return false;
    const candidate = valueRef.current;
    if (!isCommittablePickDate(candidate)) return false;
    committedRef.current = true;
    updateValue("");
    onCommit(candidate, source);
    return true;
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      cancelledRef.current = true;
      updateValue("");
      onPendingChange?.(null);
      return;
    }
    if (event.key === "Tab") {
      // Own the dismissal: the modal menu layer preventDefaults Tab,
      // so bubbling never reaches onInteractOutside and focus traps
      // here. Commit a committable pending date (parent scheduleOn
      // closes the menu); otherwise clear pending with cancelled
      // semantics BEFORE dismissing, so no later flush can commit it.
      event.preventDefault();
      event.stopPropagation();
      if (tryCommit("tab")) {
        onPendingChange?.(null);
        return;
      }
      cancelledRef.current = true;
      updateValue("");
      onPendingChange?.(null);
      onDismiss?.();
      return;
    }
    event.stopPropagation();
    if (event.key === "Enter") {
      event.preventDefault();
      if (tryCommit("enter")) onPendingChange?.(null);
    }
  };

  const onBlur = () => {
    tryCommit("blur");
    updateValue("");
    committedRef.current = false;
    cancelledRef.current = false;
    onPendingChange?.(null);
  };

  return (
    <input
      id={id}
      ref={inputRef}
      type="date"
      className="input mt-1 min-h-9 text-12"
      value={value}
      onChange={(event) => {
        updateValue(event.target.value);
        onPendingChange?.(event.target.value);
      }}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
    />
  );
}

export function TaskRow({
  task,
  lists,
  showList = false,
  completedOccurrence = false,
  triage = false,
}: {
  task: Task;
  lists: TaskList[];
  showList?: boolean;
  /** Show a recurring task's completed-today occurrence as checked. */
  completedOccurrence?: boolean;
  /** Inbox quick actions: schedule, move to list, send to scratchpad. */
  triage?: boolean;
}) {
  const navigate = useNavigate();
  const {
    complete,
    reopen,
    snooze,
    skip,
    completing,
    snoozing,
    reopening,
  } = useTaskActions();
  const deleteTask = useDeleteTask();
  const updateTask = useUpdateTask();
  const sendToScratchpad = useSendTaskToScratchpad();
  const { user, dailyNotes } = useAppData();
  const { selectedTaskId, selectTask } = useShell();
  const timezone =
    user?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = todayKeyInZone(timezone);
  const todayNote = dailyNotes.find((note) => note.date === today);
  const baseDate = parseDateKey(today) ?? new Date();
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const done =
    isDoneTask(task) ||
    (completedOccurrence &&
      isCompletedOccurrenceToday(task, user?.timezone ?? undefined));
  const overdue = isTaskOverdue(task, new Date(), user?.timezone ?? undefined);
  const snoozed = isTaskSnoozed(task);
  const list = taskList(task, lists);
  const selected = selectedTaskId === task.id;
  const time = taskTimeLabel(task, user?.timezone ?? undefined);
  const recurrence = recurrenceLabel(task.rrule);
  const highPriority = isHighPriority(task.priority);
  const pendingSync = isPendingSyncTask(task);
  const notePreview = task.notes?.trim() ? task.notes.trim() : null;
  const noteTooltip = notePreview ? notePreview.slice(0, 120) : null;
  const timeBadge = time && time !== "All day" ? time : null;
  const [swipeX, setSwipeX] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [noteEditing, setNoteEditing] = useState(false);
  const [noteDraft, setNoteDraft] = useState(task.notes ?? "");
  const [noteError, setNoteError] = useState<string | null>(null);
  const [titleEditing, setTitleEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [titleError, setTitleError] = useState<string | null>(null);
  const noteInputRef = useRef<HTMLTextAreaElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const titleButtonRef = useRef<HTMLButtonElement>(null);
  const touch = useRef<{ x: number; y: number; active: boolean } | null>(null);
  const suppressClick = useRef(false);
  // Timestamp of the latest title press on THIS row (mousedown/click);
  // see TITLE_PRESS_COMPLETE_GUARD_MS. Null once a stray complete click
  // has consumed the guard, so the next deliberate click completes.
  const lastTitlePressAt = useRef<number | null>(null);
  // Raw pick-date values reported by each menu's `MenuPickDateInput`,
  // kept separately per menu so an outside-dismiss flush can commit a
  // complete typed date that Radix would otherwise unmount before blur.
  const triagePickPendingRef = useRef<string | null>(null);
  const actionsPickPendingRef = useRef<string | null>(null);
  // Each menu's own trigger button, for the trigger-rect cancel in
  // `flushPendingPick` (a real toggle-click lands on the page behind
  // the pointer-events:none trigger, at trigger coordinates).
  const scheduleTriggerRef = useRef<HTMLButtonElement>(null);
  const actionsTriggerRef = useRef<HTMLButtonElement>(null);
  // Each menu's pick-date input, so its "Pick a date…" item can move
  // keyboard focus into the input (Radix traps Tab/arrows among menu
  // items only; the input itself is not a menu item and is otherwise
  // unreachable by keyboard).
  const triagePickInputRef = useRef<HTMLInputElement>(null);
  const actionsPickInputRef = useRef<HTMLInputElement>(null);
  // Why each pick-date menu last closed (see PickDateDismissalSource),
  // consumed by that menu's onCloseAutoFocus. Reset on open and on
  // consumption so cycles cannot leak sources into each other.
  const scheduleDismissSourceRef =
    useRef<PickDateDismissalSource | null>(null);
  const actionsDismissSourceRef =
    useRef<PickDateDismissalSource | null>(null);

  useEffect(() => {
    if (noteEditing) return;
    setNoteDraft(task.notes ?? "");
  }, [noteEditing, task.notes]);

  useEffect(() => {
    if (titleEditing) return;
    setTitleDraft(task.title);
  }, [task.title, titleEditing]);

  useEffect(() => {
    if (!noteEditing) return;
    const input = noteInputRef.current;
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, [noteEditing]);

  useEffect(() => {
    if (!titleEditing) return;
    const input = titleInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [titleEditing]);

  // Escape-cancel of either inline editor (title input or note
  // textarea) returns focus to the row title button instead of dropping
  // it to <body> when the editor unmounts. Guarded: only refocus when
  // focus is still on <body> or on the editor being cancelled - if the
  // user tabbed or clicked away intentionally, leave focus where it is.
  // Deferred one frame so the title editor unmounts and the title
  // button remounts before `.focus()` runs; the note editor's title
  // button is already mounted, so the same defer is harmless there.
  const restoreTitleFocusAfterEscape = (
    editor: HTMLElement | null | undefined,
  ) => {
    const activeAtEscape = document.activeElement;
    if (activeAtEscape !== document.body && activeAtEscape !== editor) {
      return;
    }
    deferOneFrame(() => {
      const activeNow = document.activeElement;
      if (activeNow !== document.body && activeNow !== editor) return;
      titleButtonRef.current?.focus();
    });
  };

  const beginTitleEdit = () => {
    setTitleDraft(task.title);
    setTitleError(null);
    setTitleEditing(true);
  };

  const cancelTitleEdit = () => {
    setTitleEditing(false);
    setTitleDraft(task.title);
    setTitleError(null);
  };

  const saveTitle = async () => {
    const next = titleDraft.trim();
    if (!next) {
      setTitleError("A reminder needs a title.");
      return;
    }
    if (next === task.title) {
      setTitleEditing(false);
      return;
    }
    setTitleError(null);
    try {
      await updateTask.mutateAsync({
        task,
        patch: { title: next },
        label: "Renamed.",
      });
      setTitleEditing(false);
    } catch (err) {
      setTitleError(err instanceof Error ? err.message : "Could not rename it.");
    }
  };

  // `E` opens the same quick rename on the selected row. Typing inside an
  // editor or another field must never be swallowed.
  useEffect(() => {
    if (!selected || titleEditing || noteEditing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.key.toLowerCase() !== "e"
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target?.closest?.(
          "input, textarea, select, [contenteditable='true']",
        )
      ) {
        return;
      }
      event.preventDefault();
      beginTitleEdit();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [selected, titleEditing, noteEditing, task.title]);

  const beginNoteEdit = () => {
    setNoteDraft(task.notes ?? "");
    setNoteError(null);
    setNoteEditing(true);
  };

  const cancelNoteEdit = () => {
    setNoteEditing(false);
    setNoteDraft(task.notes ?? "");
    setNoteError(null);
  };

  const saveNote = async () => {
    const next = noteDraft.trim() ? noteDraft : null;
    if (next === (task.notes ?? null)) {
      setNoteEditing(false);
      return;
    }
    setNoteError(null);
    try {
      await updateTask.mutateAsync({
        task,
        patch: { notes: next },
        label: next ? "Note saved." : "Note cleared.",
      });
      setNoteEditing(false);
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : "Could not save the note.");
    }
  };

  const openDetails = () => {
    void navigate({ to: "/tasks/$taskId", params: { taskId: task.id } });
  };

  const onTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (done) return;
    const point = event.touches[0];
    if (!point) return;
    touch.current = { x: point.clientX, y: point.clientY, active: true };
  };

  const onTouchMove = (event: ReactTouchEvent<HTMLDivElement>) => {
    const start = touch.current;
    const point = event.touches[0];
    if (!start?.active || !point) return;
    const dx = point.clientX - start.x;
    const dy = point.clientY - start.y;
    if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 12) {
      touch.current = null;
      setSwipeX(0);
      return;
    }
    if (Math.abs(dx) > 8) {
      setSwipeX(Math.max(-140, Math.min(140, dx)));
    }
  };

  const onTouchEnd = () => {
    const start = touch.current;
    touch.current = null;
    if (!start?.active) return;
    const dx = swipeX;
    setSwipeX(0);
    if (Math.abs(dx) >= SWIPE_THRESHOLD) {
      // A completed swipe must not also count as a tap/selection.
      suppressClick.current = true;
      window.setTimeout(() => {
        suppressClick.current = false;
      }, 400);
      if (dx > 0) complete(task);
      else snooze(task, inMinutes(60));
    }
  };

  const toggleDone = (button?: HTMLElement | null) => {
    // Capture the focus repair targets BEFORE mutating: completing can
    // unmount this row (optimistic removal), dropping keyboard focus
    // to <main>/<body>. The module-level monitor (see
    // `deferCompleteToggleFocus`) refocuses the next row's toggle once
    // the captured button detaches — but only while focus actually
    // fell to <body>/<main>; a button that stays mounted (reopen
    // flips its label) is left alone.
    if (button) {
      const scopeEl =
        button.closest<HTMLElement>("section, ul, main") ?? null;
      const toggles = scopeEl
        ? [...scopeEl.querySelectorAll<HTMLElement>(".task-check")]
        : [];
      const nextToggle = toggles[toggles.indexOf(button) + 1] ?? null;
      deferCompleteToggleFocus({
        button,
        nextToggle,
        nextRow: nextToggle?.closest<HTMLElement>("[data-task-id]") ?? null,
        scope: scopeEl,
      });
    }
    if (done) reopen(task);
    else complete(task);
  };

  /**
   * Focus for a keyboard pick commit/cancel: captures the trigger
   * element and its list region NOW, while both are mounted, then
   * hands them to the module-level bounded monitor
   * (`deferPickCommitFocus`), which refocuses the trigger while it
   * survives and runs `focusPickCommitFallback` the moment it
   * detaches (next triage row's trigger / an actions trigger / the
   * page heading) — or aborts if the user moved focus themselves.
   * Module-level on purpose: on triage this very row unmounts when
   * the optimistic removal lands, and the monitor must outlive it.
   */
  const deferFocusToTrigger = (triggerEl: HTMLElement | null) => {
    const scopeEl =
      triggerEl?.closest<HTMLElement>("section, ul, main") ?? null;
    deferPickCommitFocus({ trigger: triggerEl, scope: scopeEl });
  };

  const scheduleOn = (
    date: string,
    options?: {
      /**
       * Return focus (bounded retry monitor, with fallback) to the
       * scheduling menu's trigger after closing. Only keyboard
       * commits (Enter/Tab from `MenuPickDateInput`, see
       * `MenuPickDateCommitSource`) pass this: their programmatic
       * `setOpen(false)` close bypasses Radix's own focus return and
       * would otherwise leave focus on `<body>` — and on triage rows
       * the optimistic schedule unmounts the trigger tens of ms
       * later, collapsing even an immediate focus to `<body>`, hence
       * the monitor (see `deferPickCommitFocus`). Menu-item clicks
       * leave it unset (Radix
       * returns focus itself on item select), and blur/outside paths
       * pass `false` explicitly — the user clicked elsewhere, so
       * focus must not be stolen back (their dismissal source also
       * makes `onCloseAutoFocus` preventDefaults Radix's return).
       */
      returnFocus?: boolean;
      /** Trigger of the menu that was open; defaults by open state. */
      triggerRef?: { current: HTMLElement | null };
    },
  ) => {
    const trigger =
      options?.triggerRef?.current ??
      (scheduleOpen
        ? scheduleTriggerRef.current
        : actionsTriggerRef.current);
    // Record this close's source for onCloseAutoFocus. Pick commits
    // and the outside flush preset their menu's ref before calling;
    // anything else reaching here is a plain menu-item select.
    const sourceRef =
      options?.triggerRef === scheduleTriggerRef
        ? scheduleDismissSourceRef
        : options?.triggerRef === actionsTriggerRef
          ? actionsDismissSourceRef
          : scheduleOpen
            ? scheduleDismissSourceRef
            : actionsDismissSourceRef;
    if (sourceRef.current === null) sourceRef.current = "item";
    setScheduleOpen(false);
    setActionsOpen(false);
    if (options?.returnFocus) deferFocusToTrigger(trigger);
    // Carry the existing recurrence through the all-day conversion, or
    // rescheduling a recurring reminder here would silently turn it into a
    // one-off. `scheduleForTask` (as in TaskDetail) derives the preset/custom
    // recurrence; `scheduleFields` then re-anchors DTSTART to the chosen date
    // while clearing the timed fields.
    const existing = scheduleForTask(task, timezone);
    updateTask.mutate({
      task,
      patch: scheduleFields({
        dateLocal: date,
        allDay: true,
        timezone,
        rrule: existing.recurrence,
        customRrule: existing.customRrule,
      }),
      label: "Scheduled.",
    });
  };

  /**
   * Outside-dismiss flush for a pick-date input: Radix dismisses and
   * unmounts the menu content on outside pointerdown before the input's
   * blur can fire, so a complete typed date is committed here instead.
   * The pending ref is cleared first (a repeat pointer/focus-outside
   * notification then finds nothing and cannot double-schedule); a
   * partial or invalid pending value commits nothing and the dismiss
   * proceeds normally. Escape never triggers this handler (the input
   * already cleared pending), and inside-menu item clicks are not
   * outside interactions, so neither path flushes.
   *
   * One exception: an interaction whose original target is this menu's
   * OWN trigger (identified by the trigger's stable
   * `data-…-trigger={task.id}` attribute, matched by value so another
   * row's trigger still counts as outside) is a toggle-click to close,
   * which reads as cancel intent — pending is cleared without
   * committing and Radix toggles the menu closed normally. In a real
   * browser the trigger sits under the modal layer with
   * `pointer-events: none`, so a toggle-click actually targets the
   * page behind it and the attribute check never matches; the same
   * cancel therefore also fires when the interaction coordinates land
   * inside this menu's own trigger rect (`triggerRef`). The attribute
   * check stays first as the fallback for synthetic/unit events whose
   * target really is the trigger. A zero-area rect (jsdom, or a hidden
   * trigger) cannot be a real click target and is skipped, leaving
   * the attribute check in charge there.
   *
   * Also records the dismissal source for `onCloseAutoFocus`:
   * `trigger` for an own-trigger toggle-click (Radix keeps its
   * default return to that same trigger), `outside` for a genuine
   * outside interaction (Radix's return is prevented, committed or
   * not, so the click target keeps its natural focus).
   */
  const flushPendingPick = (
    pendingRef: { current: string | null },
    event?: {
      detail?: {
        originalEvent?: {
          target?: EventTarget | null;
          clientX?: unknown;
          clientY?: unknown;
        };
      };
    },
    triggerAttribute?: string,
    triggerRef?: { current: HTMLElement | null },
    dismissSourceRef?: { current: PickDateDismissalSource | null },
  ) => {
    const originalEvent = event?.detail?.originalEvent;
    const target = originalEvent?.target;
    if (
      triggerAttribute &&
      target instanceof Element &&
      target.closest(`[${triggerAttribute}]`)?.getAttribute(triggerAttribute) ===
        task.id
    ) {
      pendingRef.current = null;
      if (dismissSourceRef) dismissSourceRef.current = "trigger";
      return;
    }
    const trigger = triggerRef?.current;
    const clientX = originalEvent?.clientX;
    const clientY = originalEvent?.clientY;
    if (
      trigger &&
      typeof clientX === "number" &&
      typeof clientY === "number"
    ) {
      const rect = trigger.getBoundingClientRect();
      if (
        rect.width > 0 &&
        rect.height > 0 &&
        isPointInRect(clientX, clientY, rect)
      ) {
        pendingRef.current = null;
        if (dismissSourceRef) dismissSourceRef.current = "trigger";
        return;
      }
    }
    if (dismissSourceRef) dismissSourceRef.current = "outside";
    const pending = pendingRef.current;
    pendingRef.current = null;
    const commit = pickCommitFromPending(pending);
    // Explicitly no focus return: an outside dismiss means the user
    // clicked elsewhere, so the flush must not steal focus back to
    // the trigger.
    if (commit !== null) scheduleOn(commit, { returnFocus: false });
  };

  const moveToList = (listId: string | null) => {
    updateTask.mutate({
      task,
      patch: { listId },
      label: "Moved.",
    });
  };

  const sendToToday = () => {
    sendToScratchpad.mutate({
      task,
      date: today,
      existing: todayNote?.content ?? "",
    });
  };

  return (
    <>
      <div className="relative overflow-hidden border-b border-hairline last:border-b-0">
        <div
          className="pointer-events-none absolute inset-0 flex items-center justify-between px-4 text-12 font-medium"
          aria-hidden="true"
        >
          <span
            className={cn(
              "flex items-center gap-1.5 text-success transition-opacity",
              swipeX > 12 ? "opacity-100" : "opacity-0",
            )}
          >
            <Check className="h-4 w-4" /> Done
          </span>
          <span
            className={cn(
              "flex items-center gap-1.5 text-warning transition-opacity",
              swipeX < -12 ? "opacity-100" : "opacity-0",
            )}
          >
            <Clock3 className="h-4 w-4" /> Snooze 1h
          </span>
        </div>
        <div
          data-task-id={task.id}
          data-selected={selected || undefined}
          className={cn(
            "task-row group flex min-h-12 touch-pan-y items-center gap-0.5 bg-canvas px-1 transition-colors",
            selected ? "bg-accent-soft/50" : "hover:bg-selection/60",
            // Triage rows demote their action cluster to a second line
            // below 480px (same pattern as the title/meta demotion
            // below): at 320px the checkbox + title + 3 triage buttons
            // + actions button otherwise squeeze the title to 1-2 words
            // on one line. At 480px and up the cluster fits on the title
            // line, so the row stays single-line (as it already did at
            // md and up).
            triage && !done && "flex-wrap min-[480px]:flex-nowrap",
          )}
          style={
            swipeX !== 0
              ? {
                  transform: `translateX(${swipeX}px)`,
                  transition: "none",
                }
              : { transform: "translateX(0)", transition: "transform 160ms ease" }
          }
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={onTouchEnd}
          onTouchCancel={() => {
            touch.current = null;
            setSwipeX(0);
          }}
          onClickCapture={(event) => {
            if (!suppressClick.current) return;
            event.preventDefault();
            event.stopPropagation();
            suppressClick.current = false;
          }}
          onClick={(event) => {
            const target = event.target as HTMLElement;
            if (target.closest("button, a, input, textarea, [role='menu']")) {
              return;
            }
            selectTask(task.id);
          }}
        >
          <button
            type="button"
            className="task-check"
            aria-label={
              done
                ? `Mark incomplete: ${task.title}`
                : `Complete: ${task.title}`
            }
            aria-pressed={done}
            disabled={completing || (done && reopening)}
            aria-busy={done ? reopening : completing}
            onClick={(event) => {
              event.stopPropagation();
              if (
                lastTitlePressAt.current !== null &&
                Date.now() - lastTitlePressAt.current <=
                  TITLE_PRESS_COMPLETE_GUARD_MS
              ) {
                // Stray second half of a double-click on the title:
                // swallow it (without mutating) and consume the guard.
                lastTitlePressAt.current = null;
                return;
              }
              toggleDone(event.currentTarget);
            }}
          >
            <span
              className={
                done ? "border-accent bg-accent text-accent-ink" : undefined
              }
            >
              {done ? (
                <Check className="h-3 w-3" strokeWidth={2.5} aria-hidden="true" />
              ) : null}
            </span>
          </button>

          <div
            className={cn(
              "min-w-0 flex-1 py-1.5 pr-1",
              // Below 480px on triage rows the title block claims the
              // rest of the first line after the 44px checkbox, so the
              // triage cluster (and actions button) wrap to the line
              // below instead of competing with the title. At 480px and
              // up the basis override drops away and flex-1 lets the
              // title share the line with the triage cluster; md+ was
              // already single-line and is unchanged.
              triage && !done && "max-[479px]:basis-[calc(100%-2.875rem)]",
            )}
          >
            {/* The title is flex-1 min-w-0 with no fixed basis: it
                wraps to two lines below md while trailing meta demotes
                to the next line via the flex-wrap container; md+ stays
                a single-line row. */}
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 md:flex-nowrap">
              {highPriority ? (
                <Flag
                  className="h-3 w-3 shrink-0 fill-accent text-accent"
                  aria-label="High priority"
                />
              ) : null}

              {titleEditing ? (
                <input
                  ref={titleInputRef}
                  className="input h-8 min-w-0 flex-1 text-15"
                  aria-label={`Rename ${task.title}`}
                  value={titleDraft}
                  maxLength={500}
                  onChange={(event) => setTitleDraft(event.target.value)}
                  onClick={(event) => event.stopPropagation()}
                  onDoubleClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.key === "Escape") {
                      event.preventDefault();
                      restoreTitleFocusAfterEscape(titleInputRef.current);
                      cancelTitleEdit();
                    } else if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      void saveTitle();
                    }
                  }}
                />
              ) : (
                <button
                  type="button"
                  ref={titleButtonRef}
                  className="task-title-btn min-w-0 flex-1 text-left"
                  onMouseDown={() => {
                    lastTitlePressAt.current = Date.now();
                  }}
                  onClick={() => {
                    lastTitlePressAt.current = Date.now();
                    selectTask(task.id);
                  }}
                  onDoubleClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    beginTitleEdit();
                  }}
                  aria-current={selected ? "true" : undefined}
                  title="Double-click to rename"
                >
                  {/* No bare `block` here: `.block` sorts after
                      `.line-clamp-2` in the built CSS and would override
                      line-clamp's `display:-webkit-box`, disabling the
                      2-line clamp below md. `md:block` (in the md media
                      query, later in the sheet) restores block display
                      for the single-line truncate at md+. */}
                  <span
                    className={cn(
                      "text-15 line-clamp-2 break-words md:block md:truncate",
                      done ? "text-faint line-through" : "text-ink",
                    )}
                  >
                    {task.title}
                  </span>
                </button>
              )}

              <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-x-2 gap-y-0.5 overflow-hidden text-12 text-muted md:flex-nowrap">
                {notePreview ? (
                  <button
                    type="button"
                    className="icon-btn h-8 w-8 shrink-0 text-muted hover:text-ink-soft focus-visible:opacity-100"
                    aria-label={`Edit note: ${task.title}`}
                    title={noteTooltip ?? undefined}
                    onClick={(event) => {
                      event.stopPropagation();
                      beginNoteEdit();
                    }}
                  >
                    <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                ) : null}

                {timeBadge || recurrence ? (
                  <span
                    className={cn(
                      "md:whitespace-nowrap",
                      overdue && !done && "text-danger",
                    )}
                  >
                    {timeBadge ? (
                      <span className="mono">{timeBadge}</span>
                    ) : null}
                    {timeBadge && recurrence ? <span> · </span> : null}
                    {recurrence ? <span>↻ {recurrence}</span> : null}
                  </span>
                ) : null}

                {snoozed ? (
                  <span
                    className="inline-flex items-center gap-1 text-warning md:whitespace-nowrap"
                    title={`Snoozed until ${snoozeUntilLabel(
                      task,
                      user?.timezone ?? undefined,
                    )}`}
                  >
                    <Clock3 className="h-3 w-3" aria-hidden="true" />
                    <span>Snoozed</span>
                  </span>
                ) : null}

                {overdue && !done ? (
                  <span className="font-medium text-danger md:whitespace-nowrap">
                    Overdue
                  </span>
                ) : null}

                {pendingSync ? (
                  <Cloud
                    className="h-3.5 w-3.5 shrink-0 text-warning"
                    aria-label="Saved on this device, not synced yet"
                  />
                ) : null}

                {showList && list ? (
                  <span
                    className="inline-flex min-w-0 items-center gap-1"
                    data-list-color={listColorSlug(list.color)}
                  >
                    <span className="list-dot" aria-hidden="true" />
                    <span className="hidden max-w-24 truncate md:inline">
                      {listDisplayName(list)}
                    </span>
                  </span>
                ) : null}
              </div>
            </div>

            {titleError ? (
              <p role="alert" className="mt-1 text-12 text-danger">
                {titleError}
              </p>
            ) : null}

            {noteEditing ? (
              <div
                className="mt-2 rounded-md border border-hairline bg-canvas p-2"
                data-note-editor
                onClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => event.stopPropagation()}
                onTouchStart={(event) => event.stopPropagation()}
                onTouchMove={(event) => event.stopPropagation()}
                onTouchEnd={(event) => event.stopPropagation()}
              >
                <textarea
                  ref={noteInputRef}
                  className="textarea min-h-16 w-full resize-y text-13"
                  aria-label={`Note for ${task.title}`}
                  value={noteDraft}
                  maxLength={100_000}
                  autoFocus
                  placeholder="A thought, place, or detail…"
                  onChange={(event) => setNoteDraft(event.target.value)}
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.key === "Escape") {
                      event.preventDefault();
                      restoreTitleFocusAfterEscape(noteInputRef.current);
                      cancelNoteEdit();
                    } else if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      void saveNote();
                    }
                  }}
                />
                {noteError ? (
                  <p role="alert" className="mt-1 text-12 text-danger">
                    {noteError}
                  </p>
                ) : null}
                <div className="mt-1.5 flex items-center justify-end gap-1.5">
                  <button
                    type="button"
                    className="btn btn-ghost min-h-8 px-2 text-12"
                    onClick={cancelNoteEdit}
                    disabled={updateTask.isPending}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary min-h-8 px-2.5 text-12"
                    onClick={() => void saveNote()}
                    disabled={updateTask.isPending}
                    aria-busy={updateTask.isPending}
                  >
                    {updateTask.isPending ? "Saving…" : "Save"}
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          {triage && !done ? (
            <div className="flex shrink-0 items-center opacity-100 transition-opacity focus-within:opacity-100 md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100 max-md:ml-auto">
              <DropdownMenu.Root
                open={scheduleOpen}
                onOpenChange={(open) => {
                  if (open) scheduleDismissSourceRef.current = null;
                  setScheduleOpen(open);
                }}
              >
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    ref={scheduleTriggerRef}
                    className="icon-btn h-10 w-10 max-md:h-11 max-md:w-11"
                    data-schedule-trigger={task.id}
                    aria-label={`Schedule ${task.title}`}
                    title="Schedule"
                  >
                    <CalendarDays className="h-4 w-4" aria-hidden="true" />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    align="end"
                    sideOffset={4}
                    onEscapeKeyDown={() => {
                      scheduleDismissSourceRef.current = "escape";
                    }}
                    onCloseAutoFocus={(event) =>
                      handlePickDateCloseAutoFocus(
                        scheduleDismissSourceRef,
                        event,
                      )
                    }
                    onInteractOutside={(event) =>
                      flushPendingPick(
                        triagePickPendingRef,
                        event,
                        "data-schedule-trigger",
                        scheduleTriggerRef,
                        scheduleDismissSourceRef,
                      )
                    }
                    className="z-[60] max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-44 overflow-y-auto rounded-md border border-hairline bg-canvas p-1 text-13 text-ink shadow-lg"
                  >
                    <DropdownMenu.Item
                      className="min-h-10 cursor-pointer rounded-sm px-2.5 py-2 outline-none data-[highlighted]:bg-selection"
                      onSelect={() => scheduleOn(today)}
                    >
                      Today
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      className="min-h-10 cursor-pointer rounded-sm px-2.5 py-2 outline-none data-[highlighted]:bg-selection"
                      onSelect={() => scheduleOn(dateKey(addDays(baseDate, 1)))}
                    >
                      Tomorrow
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      className="min-h-10 cursor-pointer rounded-sm px-2.5 py-2 outline-none data-[highlighted]:bg-selection"
                      onSelect={() => scheduleOn(dateKey(addDays(baseDate, 7)))}
                    >
                      Next Week
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      className="min-h-10 cursor-pointer rounded-sm px-2.5 py-2 outline-none data-[highlighted]:bg-selection"
                      onSelect={(event) => {
                        // Keep the menu open and move keyboard focus
                        // into the date input below: Radix traps
                        // Tab/arrows among the presets, so without
                        // this item the input is keyboard-unreachable.
                        event.preventDefault();
                        triagePickInputRef.current?.focus();
                      }}
                    >
                      Pick a date…
                    </DropdownMenu.Item>
                    <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
                    <div className="px-2.5 py-1.5">
                      <label className="field-label" htmlFor={`pick-${task.id}`}>
                        Pick date
                      </label>
                      <MenuPickDateInput
                        id={`pick-${task.id}`}
                        inputRef={triagePickInputRef}
                        onCommit={(date, source) => {
                          scheduleDismissSourceRef.current = source;
                          scheduleOn(date, {
                            returnFocus: source !== "blur",
                            triggerRef: scheduleTriggerRef,
                          });
                        }}
                        onPendingChange={(value) => {
                          triagePickPendingRef.current = value;
                        }}
                        onDismiss={() => {
                          scheduleDismissSourceRef.current = "tab";
                          setScheduleOpen(false);
                          deferFocusToTrigger(scheduleTriggerRef.current);
                        }}
                      />
                    </div>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>

              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="icon-btn h-10 w-10 max-md:h-11 max-md:w-11"
                    aria-label={`Move ${task.title} to a list`}
                    title="Move to list"
                  >
                    <ListPlus className="h-4 w-4" aria-hidden="true" />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    align="end"
                    sideOffset={4}
                    className="z-[60] max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-48 overflow-y-auto rounded-md border border-hairline bg-canvas p-1 text-13 text-ink shadow-lg"
                  >
                    <DropdownMenu.Item
                      className="min-h-10 cursor-pointer rounded-sm px-2.5 py-2 outline-none data-[highlighted]:bg-selection"
                      onSelect={() => moveToList(null)}
                    >
                      Inbox (no list)
                    </DropdownMenu.Item>
                    {lists
                      .filter((candidate) => !candidate.isInbox)
                      .map((candidate) => (
                        <DropdownMenu.Item
                          key={candidate.id}
                          className="min-h-10 cursor-pointer rounded-sm px-2.5 py-2 outline-none data-[highlighted]:bg-selection"
                          onSelect={() => moveToList(candidate.id)}
                        >
                          {listDisplayName(candidate)}
                        </DropdownMenu.Item>
                      ))}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>

              <button
                type="button"
                className="icon-btn h-10 w-10 max-md:h-11 max-md:w-11"
                aria-label={`Send ${task.title} to today’s scratchpad`}
                title="Send to today’s scratchpad"
                disabled={sendToScratchpad.isPending}
                aria-busy={sendToScratchpad.isPending}
                onClick={(event) => {
                  event.stopPropagation();
                  sendToToday();
                }}
              >
                <FileText className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          ) : null}

          <DropdownMenu.Root
            open={actionsOpen}
            onOpenChange={(open) => {
              if (open) actionsDismissSourceRef.current = null;
              setActionsOpen(open);
            }}
          >
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                ref={actionsTriggerRef}
                className="icon-btn h-11 w-11 shrink-0 opacity-100 transition-opacity focus-visible:opacity-100 data-[state=open]:opacity-100 md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100"
                data-actions-trigger={task.id}
                aria-label={`Actions for ${task.title}`}
              >
                <MoreHorizontal className="h-[18px] w-[18px]" aria-hidden="true" />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                align="end"
                sideOffset={4}
                onEscapeKeyDown={() => {
                  actionsDismissSourceRef.current = "escape";
                }}
                onCloseAutoFocus={(event) =>
                  handlePickDateCloseAutoFocus(
                    actionsDismissSourceRef,
                    event,
                  )
                }
                onInteractOutside={(event) =>
                  flushPendingPick(
                    actionsPickPendingRef,
                    event,
                    "data-actions-trigger",
                    actionsTriggerRef,
                    actionsDismissSourceRef,
                  )
                }
                className="z-[60] max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-52 overflow-y-auto rounded-md border border-hairline bg-canvas p-1 text-13 text-ink shadow-lg"
              >
                <DropdownMenu.Item
                  onSelect={openDetails}
                  className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                >
                  <ChevronRight className="h-4 w-4 text-muted" aria-hidden="true" />
                  Open details
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  onSelect={beginNoteEdit}
                  className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                >
                  <FileText className="h-4 w-4 text-muted" aria-hidden="true" />
                  {task.notes ? "Edit note" : "Add note"}
                </DropdownMenu.Item>
                {/* Schedule lives here on non-triage rows (Today/List/
                    Calendar) so recurring tasks — which always derive a
                    sort day and never reach Inbox triage — can still be
                    rescheduled with their RRULE preserved via
                    `scheduleOn`. Triage rows already show the standalone
                    Schedule dropdown above, so omit it here to avoid a
                    duplicate/conflicting menu (`!triage || done` mirrors
                    when that toolbar is not rendered).
                    Flattened into this root menu (no submenu): a
                    DropdownMenu.Sub opened off-screen at phone widths,
                    so the Today/Tomorrow/Next Week items and the Pick
                    date input are plain root-menu entries here instead,
                    after Add/Edit note and before Snooze. `scheduleOn`
                    still closes this controlled menu via `actionsOpen`. */}
                {!triage || done ? (
                  <>
                    <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
                    <DropdownMenu.Label className="flex items-center gap-2 px-2.5 pt-1.5 pb-1 text-12 font-medium text-muted">
                      <CalendarDays className="h-4 w-4 text-muted" aria-hidden="true" />
                      Schedule
                    </DropdownMenu.Label>
                    <DropdownMenu.Item
                      className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                      onSelect={() => scheduleOn(today)}
                    >
                      Today
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                      onSelect={() => scheduleOn(dateKey(addDays(baseDate, 1)))}
                    >
                      Tomorrow
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                      onSelect={() => scheduleOn(dateKey(addDays(baseDate, 7)))}
                    >
                      Next Week
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                      onSelect={(event) => {
                        // Keep the menu open and move keyboard focus
                        // into the date input below (see the triage
                        // Schedule menu for why).
                        event.preventDefault();
                        actionsPickInputRef.current?.focus();
                      }}
                    >
                      Pick a date…
                    </DropdownMenu.Item>
                    <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
                    <div className="px-2.5 py-1.5">
                      <label
                        className="field-label"
                        htmlFor={`pick-actions-${task.id}`}
                      >
                        Pick date
                      </label>
                      <MenuPickDateInput
                        id={`pick-actions-${task.id}`}
                        inputRef={actionsPickInputRef}
                        onCommit={(date, source) => {
                          actionsDismissSourceRef.current = source;
                          scheduleOn(date, {
                            returnFocus: source !== "blur",
                            triggerRef: actionsTriggerRef,
                          });
                        }}
                        onPendingChange={(value) => {
                          actionsPickPendingRef.current = value;
                        }}
                        onDismiss={() => {
                          actionsDismissSourceRef.current = "tab";
                          setActionsOpen(false);
                          deferFocusToTrigger(actionsTriggerRef.current);
                        }}
                      />
                    </div>
                  </>
                ) : null}
                {/* Snooze flattened into this root menu (no submenu): a
                    DropdownMenu.Sub opened off-screen at phone widths,
                    so the 10 minutes / 1 hour / Tomorrow 9:00 items are
                    plain root-menu entries here instead, after the
                    Schedule section (or after Add/Edit note on triage
                    rows, which omit that section). `snooze` still closes
                    this controlled menu via Radix item select. */}
                <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
                <DropdownMenu.Label className="flex items-center gap-2 px-2.5 pt-1.5 pb-1 text-12 font-medium text-muted">
                  <Clock3 className="h-4 w-4 text-muted" aria-hidden="true" />
                  Snooze
                </DropdownMenu.Label>
                {[
                  { label: "10 minutes", until: inMinutes(10) },
                  { label: "1 hour", until: inMinutes(60) },
                  { label: "Tomorrow, 9:00", until: tomorrowAtNine(new Date(), user?.timezone ?? undefined) },
                ].map((option) => (
                  <DropdownMenu.Item
                    key={option.label}
                    className="min-h-11 cursor-pointer rounded-sm px-2.5 py-2 outline-none data-[highlighted]:bg-selection"
                    onSelect={() => snooze(task, option.until)}
                    disabled={snoozing}
                  >
                    <span>{option.label}</span>
                    <span className="mono ml-3 text-12 text-faint">
                      {snoozeLabel(option.until, user?.timezone ?? undefined)}
                    </span>
                  </DropdownMenu.Item>
                ))}
                {task.rrule ? (
                  <DropdownMenu.Item
                    onSelect={() => skip(task)}
                    className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection"
                  >
                    <SkipForward className="h-4 w-4 text-muted" aria-hidden="true" />
                    Skip this occurrence
                  </DropdownMenu.Item>
                ) : null}
                {done ? (
                  <DropdownMenu.Item
                    onSelect={() => reopen(task)}
                    disabled={reopening}
                    className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50"
                  >
                    <Undo2 className="h-4 w-4 text-muted" aria-hidden="true" />
                    Mark incomplete
                  </DropdownMenu.Item>
                ) : (
                  <DropdownMenu.Item
                    onSelect={() => complete(task)}
                    disabled={completing}
                    className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 outline-none data-[highlighted]:bg-selection data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50"
                  >
                    <Check className="h-4 w-4 text-muted" aria-hidden="true" />
                    Mark done
                  </DropdownMenu.Item>
                )}
                <DropdownMenu.Separator className="my-1 h-px bg-hairline" />
                <DropdownMenu.Item
                  onSelect={() => setConfirmDelete(true)}
                  className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2.5 text-danger outline-none data-[highlighted]:bg-danger-soft"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                  Delete
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
      </div>

      <DialogFrame
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${task.title}`}
        description="The task is soft-deleted on the server."
      >
        <div className="p-5 md:p-6">
          <h2 className="serif text-22">Delete this task?</h2>
          <p className="mt-2 text-13 leading-relaxed text-muted">
            “{task.title}” will be removed from every view. It is soft-deleted,
            but restore it from Recently deleted within 30 days.
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setConfirmDelete(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={deleteTask.isPending}
              aria-busy={deleteTask.isPending}
              onClick={() => {
                deleteTask.mutate(task, {
                  onSuccess: () => setConfirmDelete(false),
                });
              }}
            >
              {deleteTask.isPending ? "Deleting…" : "Delete task"}
            </button>
          </div>
        </div>
      </DialogFrame>
    </>
  );
}
