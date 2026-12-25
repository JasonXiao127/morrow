import { useEffect, useState } from "react";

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
