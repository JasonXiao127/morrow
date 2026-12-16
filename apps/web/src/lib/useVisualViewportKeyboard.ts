import { useEffect, useState } from "react";

export interface VisualViewportKeyboardLayout {
  /** Visual viewport height in px. */
  height: number;
  /** Visual viewport top offset from the layout viewport top, in px. */
  offsetTop: number;
  /** Layout viewport height (`window.innerHeight`) at the last update. */
  innerHeight: number;
  /**
   * Distance from the layout-viewport bottom to the visual viewport's
   * bottom edge (the keyboard top when the keyboard is open), clamped at 0.
   */
  inset: number;
}

/** Minimal visual-viewport shape the layout math reads. */
export interface VisualViewportLike {
  height: number;
  offsetTop: number;
  /** Pinch-zoom scale; anything other than 1 is not a keyboard shrink. */
  scale?: number;
}

/**
 * Pure layout derivation: `null` unless the visual viewport is shrunk by a
 * software keyboard. A pinch-zoomed viewport (`scale !== 1`) also reports a
 * height below `innerHeight`, but that shrink is the user's zoom, not the
 * keyboard — treating it as a keyboard inset would wrongly lift/cap panels.
 */
export function visualViewportKeyboardLayout(
  viewport: VisualViewportLike,
  innerHeight: number,
): VisualViewportKeyboardLayout | null {
  if (viewport.scale !== undefined && viewport.scale !== 1) return null;
  if (!(viewport.height < innerHeight)) return null;
  return {
    height: viewport.height,
    offsetTop: viewport.offsetTop,
    innerHeight,
    inset: Math.max(0, innerHeight - viewport.offsetTop - viewport.height),
  };
}

function layoutsEqual(
  a: VisualViewportKeyboardLayout | null,
  b: VisualViewportKeyboardLayout | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.height === b.height &&
    a.offsetTop === b.offsetTop &&
    a.innerHeight === b.innerHeight &&
    a.inset === b.inset
  );
}

/**
 * Track a shrunken visual viewport (software keyboard open) while `active`.
 *
 * iOS Safari shrinks `visualViewport` when the keyboard opens but not the
 * layout viewport, so fixed panels laid out against `100dvh`/`innerHeight`
 * keep their lower actions behind the keyboard. While active this
 * subscribes to visualViewport `resize` + `scroll` and returns the shrunk
 * geometry; it returns `null` when inactive, when `visualViewport` is
 * unavailable (older browsers, jsdom without a mock), whenever the visual
 * viewport is not shrunk (`height >= innerHeight`, e.g. desktop or a
 * platform where the keyboard already shrinks the layout viewport), and
 * while the viewport is pinch-zoomed (`scale !== 1`).
 *
 * Event-driven updates are rAF-throttled (a burst of resize/scroll events
 * within one frame collapses into a single layout computation against the
 * latest geometry) and deduped: an update whose layout is field-identical
 * to the current one keeps the previous object, so consumers do not
 * re-render for no-op viewport events. The initial measurement on
 * activation stays synchronous. Listeners (and any pending frame) are
 * removed on deactivation and unmount.
 */
export function useVisualViewportKeyboard(
  active: boolean,
): VisualViewportKeyboardLayout | null {
  const [layout, setLayout] = useState<VisualViewportKeyboardLayout | null>(
    null,
  );
  useEffect(() => {
    if (!active) {
      setLayout((prev) => (prev === null ? prev : null));
      return;
    }
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () => {
      const next = visualViewportKeyboardLayout(viewport, window.innerHeight);
      setLayout((prev) => (layoutsEqual(prev, next) ? prev : next));
    };
    let rafId: number | null = null;
    const scheduleUpdate = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        update();
      });
    };
    update();
    viewport.addEventListener("resize", scheduleUpdate);
    viewport.addEventListener("scroll", scheduleUpdate);
    return () => {
      viewport.removeEventListener("resize", scheduleUpdate);
      viewport.removeEventListener("scroll", scheduleUpdate);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };
  }, [active]);
  return layout;
}
