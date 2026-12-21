import { useEffect, useRef, useState, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { VisuallyHidden } from "@radix-ui/react-visually-hidden";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  captureDialogOpener,
  focusDialogOpener,
  isInnerEscapeEditorTarget,
} from "./dialog-focus";
import { useVisualViewportKeyboard } from "@/lib/useVisualViewportKeyboard";

/**
 * Accessible mobile bottom sheet used by the contextual panel host.
 *
 * Radix owns focus trapping, escape, and the dialog semantics. The drag handle
 * is an enhancement: pointer movement lowers the sheet and a short downward
 * flick dismisses it, while keyboard and screen-reader users get the close
 * button and Escape.
 */
export function BottomSheet({
  open,
  onOpenChange,
  title,
  hideHeader = false,
  children,
  className,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  hideHeader?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const [dragY, setDragY] = useState(0);
  const dragging = useRef(false);
  const startY = useRef(0);
  const currentDrag = useRef(0);
  // This dialog opens programmatically (no DialogTrigger), so Radix
  // has nothing to return focus to on close. Capture the opener
  // outside the dialog on open and hand focus back on close (see
  // `dialog-focus.ts`).
  const openerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open) openerRef.current = captureDialogOpener();
  }, [open]);

  // Keyboard / visual-viewport tracking (iOS Safari above all): opening
  // the software keyboard shrinks `visualViewport` but not the layout
  // viewport, so a `bottom-0` sheet with a `dvh` cap keeps its footer
  // behind the keyboard. While the sheet is open, track the visual
  // viewport; when it is shrunk, cap the panel to the visible height
  // (still honoring the normal 88dvh design cap) and lift its bottom
  // edge to the visual viewport's bottom edge, so the scrollable body
  // and any footer/submit action stay reachable above the keyboard.
  // No-ops where `visualViewport` is unavailable (older browsers, jsdom
  // without a mock) and on platforms where the keyboard already shrinks
  // the layout viewport (visualViewport height then equals innerHeight).
  const keyboardViewport = useVisualViewportKeyboard(open);

  // Reduced motion: the global stylesheet already collapses transitions
  // under `prefers-reduced-motion`, but read it explicitly so the panel
  // never animates its transform on request. Guarded: some jsdom setups
  // have no `matchMedia` (see TopBar).
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setPrefersReducedMotion(media.matches);
    update();
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, []);

  const keyboardLayout = keyboardViewport
    ? {
        // Visible height, capped at the sheet's normal 88% of the
        // layout viewport so a small keyboard inset never grows it.
        maxHeight: Math.min(
          keyboardViewport.height,
          keyboardViewport.innerHeight * 0.88,
        ),
        // Distance from the layout-viewport bottom to the visual
        // viewport's bottom edge (the keyboard top when it is open).
        inset: keyboardViewport.inset,
      }
    : null;

  const reset = () => {
    dragging.current = false;
    setDragY(0);
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        {/* Same stacking scale as SlideOver: panels (45) sit below
            DialogFrame dialogs (51) and dropdown menus (60) opened from
            inside them; z-[44] overrides .dialog-overlay's layered 50. */}
        <Dialog.Overlay className="dialog-overlay z-[44]" />
        <Dialog.Content
          onEscapeKeyDown={(event) => {
            if (isInnerEscapeEditorTarget(event.target)) {
              event.preventDefault();
            }
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const opener = openerRef.current;
            openerRef.current = null;
            focusDialogOpener(opener);
          }}
          className={cn(
            "fixed inset-x-0 bottom-0 z-[45] flex max-h-[88dvh] flex-col rounded-t-2xl border border-hairline bg-canvas shadow-2xl outline-none",
            "pb-[env(safe-area-inset-bottom,0px)]",
            className,
          )}
          style={{
            transform: dragY > 0 ? `translateY(${dragY}px)` : undefined,
            // No transition while the keyboard is animating the visual
            // viewport (or under reduced motion): the panel must track
            // each resize frame instead of lagging behind it.
            transition:
              dragging.current || keyboardLayout || prefersReducedMotion
                ? "none"
                : "transform 160ms ease",
            maxHeight: keyboardLayout?.maxHeight,
            bottom: keyboardLayout?.inset,
          }}
        >
          <VisuallyHidden>
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Description>{title}</Dialog.Description>
          </VisuallyHidden>
          <div
            className="flex touch-none items-center justify-center py-2"
            role="presentation"
            onPointerDown={(event) => {
              dragging.current = true;
              startY.current = event.clientY;
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              if (!dragging.current) return;
              const next = Math.max(0, event.clientY - startY.current);
              currentDrag.current = next;
              setDragY(next);
            }}
            onPointerUp={() => {
              if (currentDrag.current > 96) onOpenChange(false);
              currentDrag.current = 0;
              reset();
            }}
            onPointerCancel={reset}
          >
            <span
              className="h-1.5 w-10 rounded-full bg-hairline-strong"
              aria-hidden="true"
            />
          </div>
          {hideHeader ? null : (
            <div className="flex items-center justify-between gap-2 px-4 pb-2">
              {/* The visually-hidden Dialog.Title above already names
                  this dialog; hide the visible duplicate from AT. */}
              <h2 className="serif text-22 text-ink" aria-hidden="true">
                {title}
              </h2>
              <button
                type="button"
                className="icon-btn -mr-2"
                aria-label="Close panel"
                onClick={() => onOpenChange(false)}
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-5">
            {children}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
