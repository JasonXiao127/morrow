import { useRef, useState, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { VisuallyHidden } from "@radix-ui/react-visually-hidden";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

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
  children,
  className,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: ReactNode;
  className?: string;
}) {
  const [dragY, setDragY] = useState(0);
  const dragging = useRef(false);
  const startY = useRef(0);
  const currentDrag = useRef(0);

  const reset = () => {
    dragging.current = false;
    setDragY(0);
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className={cn(
            "fixed inset-x-0 bottom-0 z-[70] flex max-h-[88dvh] flex-col rounded-t-2xl border border-hairline bg-canvas shadow-2xl outline-none",
            "pb-[env(safe-area-inset-bottom,0px)]",
            className,
          )}
          style={{
            transform: dragY > 0 ? `translateY(${dragY}px)` : undefined,
            transition: dragging.current ? "none" : "transform 160ms ease",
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
          <div className="flex items-center justify-between gap-2 px-4 pb-2">
            <h2 className="serif text-22 text-ink">{title}</h2>
            <button
              type="button"
              className="icon-btn -mr-2"
              aria-label="Close panel"
              onClick={() => onOpenChange(false)}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-5">
            {children}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
