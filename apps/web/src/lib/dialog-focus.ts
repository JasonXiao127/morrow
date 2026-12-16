/**
 * Canonical focus helpers shared by the App shell and panel components.
 * The dialog opener tracking and generic close restore live in
 * `components/dialog-focus.ts` (used by the sheet/slide-over shells);
 * the panel Escape restore chain lives here so both `App` and the
 * Hermes pocket can reuse it without a cycle back into `App`.
 */
export {
  captureDialogOpener,
  focusDialogOpener,
  trackOutsideDialogFocus,
} from "@/components/dialog-focus";

/** Where focus returns when the desktop panel is dismissed with Escape. */
export interface PanelFocusReturn {
  opener: HTMLElement | null;
  taskId: string | null;
}

/**
 * Escape restore is only eligible while focus is on <body> or inside the
 * closing panel (the desktop rail aside, or a sheet/slide-over dialog) -
 * never steal focus the user deliberately moved elsewhere.
 */
export function isPanelEscapeFocusEligible(
  ownerDocument: Document = document,
): boolean {
  const active = ownerDocument.activeElement;
  if (!active || active === ownerDocument.body) return true;
  if (!(active instanceof HTMLElement)) return false;
  return (
    active.closest('aside[aria-label="Contextual panel"], [role="dialog"]') !==
    null
  );
}

/**
 * Restore focus after an Escape close, in order: the captured opener if it
 * is still connected, else the same task's row button, else the page focus
 * target / first heading, else <main>. Returns the element focused.
 */
export function restorePanelFocusOnEscape(
  target: PanelFocusReturn,
  ownerDocument: Document = document,
): HTMLElement | null {
  const usable = (candidate: HTMLElement | null): candidate is HTMLElement =>
    candidate !== null &&
    candidate !== ownerDocument.body &&
    candidate !== ownerDocument.documentElement &&
    ownerDocument.contains(candidate) &&
    !(candidate as HTMLButtonElement).disabled;

  if (usable(target.opener)) {
    target.opener.focus({ preventScroll: true });
    if (ownerDocument.activeElement === target.opener) return target.opener;
  }

  if (target.taskId) {
    const row = [
      ...ownerDocument.querySelectorAll<HTMLElement>("[data-task-id]"),
    ].find((el) => el.getAttribute("data-task-id") === target.taskId);
    if (row) {
      const rowButton =
        [...row.querySelectorAll<HTMLElement>("button")].find(
          (button) => !(button as HTMLButtonElement).disabled,
        ) ??
        (row instanceof HTMLButtonElement && usable(row) ? row : null);
      if (usable(rowButton)) {
        rowButton.focus({ preventScroll: true });
        if (ownerDocument.activeElement === rowButton) return rowButton;
      }
    }
  }

  const heading = ownerDocument.querySelector<HTMLElement>(
    "[data-page-focus-target], h1",
  );
  if (usable(heading)) {
    if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    if (ownerDocument.activeElement === heading) return heading;
  }

  const main = ownerDocument.querySelector<HTMLElement>("#main, main");
  if (usable(main)) {
    main.focus({ preventScroll: true });
    if (ownerDocument.activeElement === main) return main;
  }
  return null;
}
