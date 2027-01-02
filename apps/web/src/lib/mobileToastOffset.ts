/**
 * Mobile toast clearance for open dialogs/sheets.
 *
 * Toasts are moved to the top on phones while a dialog is open, but a
 * full-height `.sheet-content`, a BottomSheet, a SlideOver, or a tall centered
 * dialog can place its header/close chrome inside that top band. Measure any
 * open dialog's close controls and header geometry and expose a CSS variable
 * with the clear offset below the lowest affected header; the stylesheet falls
 * back to the normal 12px inset.
 */
export const DIALOG_TOAST_TOP_VAR = "--morrow-dialog-toast-top";
export const MOBILE_TOAST_MEDIA_QUERY = "(max-width: 767px)";
/** A single toast from the 12px inset can reach into this top band. */
export const DIALOG_TOAST_ZONE_PX = 172;
/** Clearance below dialog header chrome (also leaves room for the
 * coarse-pointer toast close badge that protrudes above its toast). */
export const DIALOG_TOAST_GAP_PX = 24;
/** Standard centered-dialog header height (padding + title/subtitle) used
 * when a dialog has no close button whose bottom can be measured. */
export const DIALOG_HEADER_CLEARANCE_PX = 92;

export type RectLike = {
  top: number;
  bottom: number;
  width: number;
  height: number;
};

export type DialogToastGeometry = {
  rect: RectLike;
  closeRects: ReadonlyArray<RectLike>;
  headingRects: ReadonlyArray<RectLike>;
};

/** Case-insensitive "Close" / "Close capture" / "Close panel" labels. */
export function isCloseLabel(label: string | null): boolean {
  return label !== null && /\bclose\b/i.test(label);
}

function visible(rect: RectLike, min = 0.5): boolean {
  return rect.width > min && rect.height > min;
}

function toRect(rect: DOMRect): RectLike {
  return {
    top: rect.top,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  };
}

/** Lowest safe top offset below any affected dialog header geometry. */
export function dialogToastTopForDialogs(
  dialogs: ReadonlyArray<DialogToastGeometry>,
): number | null {
  let top: number | null = null;
  const consider = (candidate: number) => {
    top = top === null ? candidate : Math.max(top, candidate);
  };
  for (const dialog of dialogs) {
    const { rect } = dialog;
    if (!visible(rect) || rect.top >= DIALOG_TOAST_ZONE_PX) continue;

    const fallbackTop = Math.ceil(rect.top + DIALOG_HEADER_CLEARANCE_PX);
    const closeZoneLimit = Math.max(DIALOG_TOAST_ZONE_PX, fallbackTop);

    let candidate: number | null = null;
    for (const closeRect of dialog.closeRects) {
      if (!visible(closeRect)) continue;
      // Measure close controls inside the top toast band OR overlapping the
      // fallback header toast band, so the fallback can never land on a
      // dialog's close button just past DIALOG_TOAST_ZONE_PX.
      if (closeRect.top >= closeZoneLimit || closeRect.bottom <= rect.top) {
        continue;
      }
      const next = Math.ceil(closeRect.bottom + DIALOG_TOAST_GAP_PX);
      candidate = candidate === null ? next : Math.max(candidate, next);
    }

    let headingBottom: number | null = null;
    for (const headingRect of dialog.headingRects) {
      if (!visible(headingRect, 4)) continue;
      if (
        headingRect.top < rect.top - 1 ||
        headingRect.top > rect.top + 140
      ) {
        continue;
      }
      headingBottom =
        headingBottom === null
          ? headingRect.bottom
          : Math.max(headingBottom, headingRect.bottom);
    }
    const headingCandidate =
      headingBottom === null
        ? null
        : Math.ceil(headingBottom + DIALOG_TOAST_GAP_PX);

    // Dialogs with no close button (e.g. ConflictDialog, OutboxPanel,
    // rename/delete dialogs) still have a header row: clear the standard
    // header height and any visible heading that extends below it.
    if (candidate === null) {
      candidate = fallbackTop;
    }
    if (headingCandidate !== null) {
      candidate = Math.max(candidate, headingCandidate);
    }
    consider(candidate);
  }
  return top;
}

/** Sync the CSS offset variable from the currently open dialogs. */
export function syncMobileDialogToastOffset(
  doc: Document | undefined = typeof document === "undefined"
    ? undefined
    : document,
  win: Window | undefined = typeof window === "undefined" ? undefined : window,
): void {
  if (!doc || !win) return;
  const root = doc.documentElement;
  if (!root) return;
  if (
    typeof win.matchMedia !== "function" ||
    !win.matchMedia(MOBILE_TOAST_MEDIA_QUERY).matches
  ) {
    root.style.removeProperty(DIALOG_TOAST_TOP_VAR);
    return;
  }

  const dialogs: DialogToastGeometry[] = [];
  const openDialogs = doc.querySelectorAll<HTMLElement>(
    '[role="dialog"][data-state="open"]',
  );
  for (const dialog of openDialogs) {
    const rect = toRect(dialog.getBoundingClientRect());
    if (!visible(rect)) continue;

    const closeRects: RectLike[] = [];
    const controls = dialog.querySelectorAll<HTMLElement>(
      'button[aria-label], [role="button"][aria-label], [data-dialog-close]',
    );
    for (const control of controls) {
      if (
        !control.hasAttribute("data-dialog-close") &&
        !isCloseLabel(control.getAttribute("aria-label"))
      ) {
        continue;
      }
      const closeRect = toRect(control.getBoundingClientRect());
      if (visible(closeRect)) closeRects.push(closeRect);
    }

    const headingRects: RectLike[] = [];
    const headings = dialog.querySelectorAll<HTMLElement>(
      "h1, h2, h3, h4, h5, h6, [role='heading']",
    );
    for (const heading of headings) {
      const headingRect = toRect(heading.getBoundingClientRect());
      if (visible(headingRect, 4)) headingRects.push(headingRect);
    }

    dialogs.push({ rect, closeRects, headingRects });
  }

  const top = dialogToastTopForDialogs(dialogs);
  if (top === null) {
    root.style.removeProperty(DIALOG_TOAST_TOP_VAR);
  } else {
    root.style.setProperty(DIALOG_TOAST_TOP_VAR, `${top}px`);
  }
}
