import { useEffect, useRef, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { VisuallyHidden } from "@radix-ui/react-visually-hidden";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  captureDialogOpener,
  focusDialogOpener,
  isInnerEscapeEditorTarget,
} from "./dialog-focus";

/**
 * Touch targets that opt out of the swipe-to-close gesture: text entry
 * surfaces (where a horizontal touch is a caret/selection drag) and any
 * element explicitly marked `data-no-swipe`. Buttons are intentionally
 * NOT blocked — the drawer's nav rows are buttons, and a flick starting
 * on one must still close the drawer.
 */
export const SWIPE_BLOCKED_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [data-no-swipe]';

export function isSwipeBlockedTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(SWIPE_BLOCKED_SELECTOR) !== null
  );
}

/**
 * Accessible tablet slide-over for the navigation and the right rail.
 * `hideHeader` drops the title band (the VisuallyHidden dialog title
 * remains) for panels that carry their own header — the primary-nav
 * drawer, whose sidebar header owns the single close affordance.
 */
export function SlideOver({
  open,
  onOpenChange,
  title,
  side = "left",
  hideHeader = false,
  id,
  children,
  className,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  side?: "left" | "right";
  hideHeader?: boolean;
  /** Dialog element id, referenced by the opener's aria-controls. */
  id?: string;
  children: ReactNode;
  className?: string;
}) {
  // Same controlled-dialog focus return as BottomSheet (see
  // `dialog-focus.ts`): no DialogTrigger exists to return to.
  const openerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open) openerRef.current = captureDialogOpener();
  }, [open ]);
  // Swipe-left-to-close (left panel only): the inner nav scrolls
  // vertically, so a horizontal-dominant flick never fights it.
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        {/* Stacking scale: FAB 30 < sheet panels 45 < DialogFrame dialogs
            51 < dropdown menus 60 < tooltips 70 < skip-link 100 < toasts.
            Panels sit BELOW dialogs/menus so anything opened from inside
            the drawer (owner menu, New-list, rename/delete) paints above
            it instead of invisibly underneath; the z-[44] utility (in the
            utilities layer) overrides .dialog-overlay's layered z-50. */}
        <Dialog.Overlay className="dialog-overlay z-[44]" />
        <Dialog.Content
          id={id}
          data-side={side}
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
          onTouchStart={
            side === "left"
              ? (event) => {
                  // Gestures starting on a text-entry surface (or a
                  // `data-no-swipe` region) never arm the swipe-close.
                  if (isSwipeBlockedTarget(event.target)) {
                    touchStart.current = null;
                    return;
                  }
                  const touch = event.touches[0];
                  touchStart.current = touch
                    ? { x: touch.clientX, y: touch.clientY }
                    : null;
                }
              : undefined
          }
          onTouchEnd={
            side === "left"
              ? (event) => {
                  const start = touchStart.current;
                  touchStart.current = null;
                  const touch = event.changedTouches[0];
                  if (!start || !touch) return;
                  const dx = touch.clientX - start.x;
                  const dy = touch.clientY - start.y;
                  if (dx < -60 && Math.abs(dy) < Math.abs(dx)) {
                    onOpenChange(false);
                  }
                }
              : undefined
          }
          className={cn(
            "slideover-panel fixed inset-y-0 z-[45] flex flex-col border-hairline bg-canvas shadow-2xl outline-none",
            // The left (primary-nav) panel matches the sidebar's own 236px
            // width so no blank bg-canvas strip sits inside the dialog
            // right of the sidebar; the right rail keeps its wider panel.
            side === "left"
              ? "left-0 w-[min(236px,85vw)] border-r"
              : "right-0 w-[min(360px,92vw)] border-l",
            className,
          )}
        >
          <VisuallyHidden>
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Description>{title}</Dialog.Description>
          </VisuallyHidden>
          {hideHeader ? null : (
            <div className="safe-top flex min-h-12 items-center justify-between border-b border-hairline px-3">
              <span className="label-caps">{title}</span>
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
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
            {children}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
