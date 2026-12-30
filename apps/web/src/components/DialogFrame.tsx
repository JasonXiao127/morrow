import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { VisuallyHidden } from "@radix-ui/react-visually-hidden";
import { cn } from "@/lib/utils";
import { useVisualViewportKeyboard } from "@/lib/useVisualViewportKeyboard";

type DialogKind = "center" | "sheet" | "full";

const kindClass: Record<DialogKind, string> = {
  center: "center-dialog",
  sheet: "sheet-content",
  full: "full-sheet",
};

// Total vertical margins each kind leaves to the layout viewport in
// index.css, reused against the *visual* viewport while the keyboard is up:
//   center:        max-height calc(100dvh - 2rem)
//   sheet (md+):   max-height min(760px, calc(100dvh - 3rem))
//   sheet (small): max-height calc(100dvh - safe-area-top - 12px) — the
//                  safe-area term is subtracted from the visual height in
//                  the inline style below (as a calc), on top of the 12px
//                  minimum gap above the sheet.
//   full:          height/max-height 100dvh (no margins)
const CENTER_MARGIN_TOTAL = 32;
const SHEET_DESKTOP_MARGIN_TOTAL = 48;
const SHEET_DESKTOP_MAX_HEIGHT = 760;
const SHEET_MOBILE_MARGIN_TOTAL = 12;

/** Base `-50%, -50%` centering plus the vertical shift into the visible area. */
function centeredTransform(shiftY: number): string {
  return shiftY < 0
    ? `translate(-50%, calc(-50% - ${-shiftY}px))`
    : `translate(-50%, calc(-50% + ${shiftY}px))`;
}

// Most recently focused element outside any dialog. Updated on focusin so a
// programmatic dialog open can return focus even though autoFocus moves
// document.activeElement inside before mount effects run.
let lastOutsideFocus: HTMLElement | null = null;
let trackingOutsideFocus = false;

function trackOutsideFocus(): void {
  if (trackingOutsideFocus || typeof document === "undefined") return;
  trackingOutsideFocus = true;
  document.addEventListener("focusin", (event) => {
    const target = event.target;
    if (target instanceof HTMLElement && !target.closest('[role="dialog"]')) {
      lastOutsideFocus = target;
    }
  });
}

trackOutsideFocus();

export function DialogFrame({
  open,
  onOpenChange,
  title,
  description,
  kind = "center",
  children,
  className,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  kind?: DialogKind;
  children: ReactNode;
  className?: string;
}) {
  // Radix returns focus to a Dialog.Trigger; these dialogs open
  // programmatically (N/C, Cmd+K, conflict reports), so the trigger ref is
  // empty and focus is dropped to <body> on close. Return to the opener when
  // the dialog closes and nothing else took focus.
  //
  // The snapshot cannot be document.activeElement on open: dialog autoFocus
  // moves focus inside before mount effects run. Track the last element
  // focused outside any dialog instead.
  const openerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open) {
      const active = document.activeElement;
      openerRef.current =
        active instanceof HTMLElement && !active.closest('[role="dialog"]')
          ? active
          : lastOutsideFocus;
      return;
    }
    const target = openerRef.current;
    openerRef.current = null;
    // Radix Presence unmounts the portal after this effect runs, so focus
    // may still be inside the closing dialog here. Decide after two frames,
    // once removal (and the browser's drop to <body>) has happened — but
    // never steal focus the user already moved elsewhere. If the opener was
    // an unmounted menu item, fall back to the main landmark rather than
    // leaving focus on <body>.
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active !== document.body && active !== null) return;
        if (target?.isConnected) {
          target.focus({ preventScroll: true });
          return;
        }
        document.getElementById("main")?.focus({ preventScroll: true });
      });
    });
  }, [open]);

  // Keyboard / visual-viewport tracking (same proven pattern as
  // BottomSheet, via the shared `useVisualViewportKeyboard` hook): on iOS
  // the layout `dvh` does not shrink when the keyboard opens, so a tall
  // centered dialog's lower actions sit behind the keyboard (scrollable,
  // but hidden initially). While open and the visual viewport is shrunk,
  // cap the panel to the visible height (keeping the kind's normal
  // margins) and reposition it into the visible region:
  //   center / sheet-desktop: already centered via `top: 50%` +
  //     `translate(-50%, -50%)`, so shift by the difference between the
  //     visual viewport's center and the layout viewport's center
  //     (`offsetTop - (innerHeight - height) / 2`; with no page scroll
  //     that is the usual `-inset / 2` upward).
  //   sheet (small screens): bottom-anchored like BottomSheet — lift its
  //     bottom edge to the visual viewport's bottom (`bottom: inset`).
  //   full: re-anchor to the visual viewport (`top: offsetTop`, height =
  //     visual height).
  // No-ops where `visualViewport` is unavailable; `null` whenever it is
  // not shrunk, so stylesheet defaults (incl. dvh caps) apply untouched.
  const keyboardViewport = useVisualViewportKeyboard(open);

  // The `sheet` kind is bottom-anchored below the md breakpoint and
  // centered at/above it (index.css); track that breakpoint only while a
  // sheet is open. Guarded: some jsdom setups have no `matchMedia`
  // (see BottomSheet).
  const [sheetIsDesktop, setSheetIsDesktop] = useState(false);
  useEffect(() => {
    if (!open || kind !== "sheet") return;
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(min-width: 768px)");
    const update = () => setSheetIsDesktop(media.matches);
    update();
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, [open, kind]);

  // Reduced motion: the global stylesheet already collapses animations
  // under `prefers-reduced-motion`, but read it explicitly (as BottomSheet
  // does) so the panel never animates on request.
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setPrefersReducedMotion(media.matches);
    update();
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, []);

  // Suppress the open animation for the rest of this open session once
  // the keyboard has shrunk the viewport: the keyframed transform would
  // override the keyboard-tracking inline transform while it runs, and
  // re-enabling it when the keyboard closes would replay the pop-in.
  // Reset on close so the next open animates normally.
  const [openAnimationSuppressed, setOpenAnimationSuppressed] = useState(false);
  useEffect(() => {
    if (!open) {
      setOpenAnimationSuppressed((prev) => (prev ? false : prev));
      return;
    }
    if (keyboardViewport) setOpenAnimationSuppressed(true);
  }, [open, keyboardViewport]);

  const suppressMotion =
    keyboardViewport !== null ||
    openAnimationSuppressed ||
    prefersReducedMotion;

  let panelStyle: CSSProperties | undefined;
  if (keyboardViewport) {
    const { height, offsetTop, innerHeight, inset } = keyboardViewport;
    const visibleCenterShift = offsetTop - (innerHeight - height) / 2;
    if (kind === "center") {
      panelStyle = {
        maxHeight: Math.max(0, height - CENTER_MARGIN_TOTAL),
        transform: centeredTransform(visibleCenterShift),
      };
    } else if (kind === "sheet" && sheetIsDesktop) {
      panelStyle = {
        maxHeight: Math.max(
          0,
          Math.min(
            SHEET_DESKTOP_MAX_HEIGHT,
            height - SHEET_DESKTOP_MARGIN_TOTAL,
          ),
        ),
        transform: centeredTransform(visibleCenterShift),
      };
    } else if (kind === "sheet") {
      panelStyle = {
        // Keep the stylesheet's safe-area term (`100dvh - env(safe-area-
        // inset-top) - 12px`) against the visual height: a plain px cap
        // would slide the sheet's top under a landscape notch.
        maxHeight: `calc(${Math.max(0, height - SHEET_MOBILE_MARGIN_TOTAL)}px - env(safe-area-inset-top, 0px))`,
        bottom: inset,
      };
    } else {
      panelStyle = { height, maxHeight: height, top: offsetTop };
    }
  }
  if (suppressMotion) {
    // No transition/animation while the keyboard is animating the visual
    // viewport (or under reduced motion): the panel must track each
    // resize frame instead of lagging behind it.
    panelStyle = { ...panelStyle, transition: "none", animation: "none" };
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          style={panelStyle}
          className={cn("dialog-content", kindClass[kind], className)}
          onOpenAutoFocus={(event) => {
            // Radix focuses the first focusable element (often a close X
            // rendered before the form), overriding React autoFocus on the
            // name input. Prefer an explicit [data-autofocus] target, else
            // the first field, so text dialogs open ready to type.
            const root = event.currentTarget;
            if (!(root instanceof HTMLElement)) return;
            const target =
              root.querySelector<HTMLElement>("[data-autofocus]") ??
              root.querySelector<HTMLElement>("input, textarea, select");
            if (target) {
              event.preventDefault();
              target.focus();
            }
          }}
        >
          <VisuallyHidden>
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Description>{description ?? title}</Dialog.Description>
          </VisuallyHidden>
          {kind === "sheet" ? (
            <div className="sheet-handle md:hidden" aria-hidden="true" />
          ) : null}
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
