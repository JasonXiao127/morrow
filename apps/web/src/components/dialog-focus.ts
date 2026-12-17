/**
 * Focus return for controlled Radix Dialogs that open without a
 * `DialogTrigger` (the mobile `BottomSheet` / tablet `SlideOver`
 * hosting the contextual panel): Radix has no trigger to return to,
 * so closing drops focus to `<body>`. `DialogFrame` already solves
 * this for the centered dialogs it hosts; these helpers copy that
 * pattern for the sheet/slide-over shells:
 *
 * - track the most recently focused element outside any dialog
 *   (`focusin`), because by the time a dialog's mount effect runs,
 *   Radix autofocus has already moved `document.activeElement`
 *   inside the dialog;
 * - capture that opener when the dialog opens;
 * - on close (`onCloseAutoFocus`), focus the captured opener when
 *   it is still in the document, else fall back to the TopBar
 *   "More actions" trigger (the opener for sheets opened from the
 *   mobile overflow menu, whose menuitem has unmounted), else the
 *   first task row's control, else `<main>`.
 */

let lastOutsideFocus: HTMLElement | null = null;
let trackingOutsideFocus = false;

export function trackOutsideDialogFocus(): void {
  if (trackingOutsideFocus || typeof document === "undefined") return;
  trackingOutsideFocus = true;
  document.addEventListener("focusin", (event) => {
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      !target.closest('[role="dialog"]')
    ) {
      lastOutsideFocus = target;
    }
  });
}

trackOutsideDialogFocus();

/**
 * Escape handling for inner editors (task edit form, note textarea, inline
 * subtask rename): Radix Dialog's document capture listener runs before React
 * keydown handlers, so the dialog must yield when the event targets an editor
 * marked data-escape-handled or the sheet would unmount before the editor
 * can cancel/persist its edit.
 */
export function isInnerEscapeEditorTarget(
  target: EventTarget | null,
): boolean {
  return (
    typeof Element !== "undefined" &&
    target instanceof Element &&
    target.closest("[data-escape-handled]") !== null
  );
}

/** The element to return focus to when a dialog opens right now. */
export function captureDialogOpener(
  ownerDocument: Document = document,
): HTMLElement | null {
  trackOutsideDialogFocus();
  // `<body>` is never an opener: a menuitem that unmounted to open
  // this sheet leaves focus on <body> by mount time, and capturing
  // it would short-circuit the More-actions fallback on close.
  const usable = (el: Element | null): el is HTMLElement =>
    el instanceof HTMLElement &&
    el !== ownerDocument.body &&
    el !== ownerDocument.documentElement;
  const active = ownerDocument.activeElement;
  return usable(active) && !active.closest('[role="dialog"]')
    ? active
    : usable(lastOutsideFocus)
      ? lastOutsideFocus
      : null;
}

function focusIfConnected(
  candidate: HTMLElement | null,
  ownerDocument: Document,
): boolean {
  if (!candidate || candidate === ownerDocument.body) return false;
  if (!ownerDocument.contains(candidate)) return false;
  if ((candidate as HTMLButtonElement).disabled) return false;
  candidate.focus({ preventScroll: true });
  return ownerDocument.activeElement === candidate;
}

/**
 * Return focus after a controlled dialog closes. `onCloseAutoFocus`
 * callers preventDefault Radix's own handling and call this instead.
 * Returns the element focused, if any.
 */
export function focusDialogOpener(
  opener: HTMLElement | null,
  ownerDocument: Document = document,
): HTMLElement | null {
  if (focusIfConnected(opener, ownerDocument)) return opener;
  // Prefix match: the TopBar trigger's label is dynamic
  // (`More actions, N proposals waiting` when proposals are pending), so an
  // exact match would miss it exactly when a proposal opened the sheet.
  const moreActions = ownerDocument.querySelector<HTMLElement>(
    '[aria-label^="More actions"]',
  );
  // The overflow trigger is `md:hidden`: only use it where it is
  // actually rendered (its rects are empty when display:none).
  if (
    moreActions &&
    moreActions.getClientRects().length > 0 &&
    focusIfConnected(moreActions, ownerDocument)
  ) {
    return moreActions;
  }
  const firstRowControl = ownerDocument.querySelector<HTMLElement>(
    "[data-task-id] button",
  );
  if (focusIfConnected(firstRowControl, ownerDocument))
    return firstRowControl;
  const main = ownerDocument.querySelector<HTMLElement>("#main, main");
  if (focusIfConnected(main, ownerDocument)) return main;
  return null;
}
