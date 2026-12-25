import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { CalendarDays } from "lucide-react";
import { dateKey, parseDateKey } from "@/lib/format";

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
    <div className="pick-date-field relative mt-1">
      <CalendarDays
        className="pointer-events-none absolute top-1/2 left-3 z-[1] h-4 w-4 -translate-y-1/2 text-muted"
        aria-hidden="true"
      />
      <input
        id={id}
        ref={inputRef}
        type="date"
        className="input date-input min-h-10 w-full min-w-0 text-13"
        value={value}
        onChange={(event) => {
          updateValue(event.target.value);
          onPendingChange?.(event.target.value);
        }}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
      />
      {value === "" ? (
        <span
          className="pointer-events-none absolute inset-y-0 right-9 left-9 flex items-center text-13 text-faint"
          aria-hidden="true"
        >
          Select date
        </span>
      ) : null}
    </div>
  );
}
