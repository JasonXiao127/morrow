import { useCallback, useEffect, useRef, useState } from "react";

export const MOBILE_VIEWPORT_QUERY = "(max-width: 767px)";

/**
 * Phone-width viewport probe with a safe desktop default when `matchMedia`
 * is unavailable (SSR and some jsdom setups).
 */
export function useMobileViewport(): boolean {
  const [matches, setMatches] = useState(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia(MOBILE_VIEWPORT_QUERY).matches;
  });

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const media = window.matchMedia(MOBILE_VIEWPORT_QUERY);
    const update = () => setMatches(media.matches);
    update();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", update);
      return () => media.removeEventListener("change", update);
    }
    media.addListener?.(update);
    return () => media.removeListener?.(update);
  }, []);

  return matches;
}

/**
 * Radix collision padding for task action menus: reserve room for the mobile
 * bottom tab bar / safe area even when the menu renders as a dropdown
 * fallback (older browsers without :has bottom-sheet styling).
 */
export function useMenuCollisionPadding() {
  const mobile = useMobileViewport();
  return { top: 12, right: 12, bottom: mobile ? 84 : 16, left: 12 };
}

/**
 * Guards mobile bottom-sheet menus against the pointerup/click paired with
 * the pointerdown that opened them. The opening menu carries
 * `data-sheet-opening="true"` (CSS disables pointer-events) until the
 * initiating gesture's pointerup/pointercancel has finished, so the click
 * cannot land on a menuitem that just appeared under the finger/cursor.
 * Keyboard and programmatic opens never set the attribute.
 */
export function useMenuSheetOpenGuard() {
  const pointerOriginRef = useRef(false);
  const [opening, setOpening] = useState(false);
  const teardownRef = useRef<(() => void) | null>(null);

  const release = useCallback(() => {
    teardownRef.current?.();
    teardownRef.current = null;
  }, []);

  useEffect(() => release, [release]);

  const onTriggerPointerDown = useCallback(() => {
    pointerOriginRef.current = true;
  }, []);

  const onOpenChange = useCallback(
    (open: boolean, setter: (open: boolean) => void) => {
      const fromPointer = open && pointerOriginRef.current;
      pointerOriginRef.current = false;
      setter(open);
      if (!open) {
        release();
        setOpening(false);
        return;
      }
      if (!fromPointer || typeof window === "undefined") {
        release();
        setOpening(false);
        return;
      }

      release();
      setOpening(true);

      let listenersActive = true;
      let clearTimer: ReturnType<typeof setTimeout> | undefined;
      let safetyTimer: ReturnType<typeof setTimeout> | undefined;

      const teardown = () => {
        if (listenersActive) {
          listenersActive = false;
          window.removeEventListener("pointerup", handlePointerEnd, true);
          window.removeEventListener("pointercancel", handlePointerEnd, true);
        }
        if (safetyTimer !== undefined) {
          clearTimeout(safetyTimer);
          safetyTimer = undefined;
        }
        if (clearTimer !== undefined) {
          clearTimeout(clearTimer);
          clearTimer = undefined;
        }
        if (teardownRef.current === teardown) teardownRef.current = null;
      };

      const scheduleClear = () => {
        if (!listenersActive) return;
        listenersActive = false;
        window.removeEventListener("pointerup", handlePointerEnd, true);
        window.removeEventListener("pointercancel", handlePointerEnd, true);
        if (safetyTimer !== undefined) {
          clearTimeout(safetyTimer);
          safetyTimer = undefined;
        }
        // Defer clearing to the next macrotask so the paired mouseup/click
        // still sees pointer-events: none and cannot activate a menuitem.
        clearTimer = setTimeout(() => {
          clearTimer = undefined;
          if (teardownRef.current === teardown) teardownRef.current = null;
          setOpening(false);
        }, 0);
      };

      function handlePointerEnd() {
        scheduleClear();
      }

      teardownRef.current = teardown;
      window.addEventListener("pointerup", handlePointerEnd, true);
      window.addEventListener("pointercancel", handlePointerEnd, true);
      safetyTimer = setTimeout(scheduleClear, 400);
    },
    [release],
  );

  return {
    onTriggerPointerDown,
    onOpenChange,
    openingProps: { "data-sheet-opening": opening || undefined },
  };
}
