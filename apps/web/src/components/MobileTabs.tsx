import { Link, useRouterState } from "@tanstack/react-router";
import { CalendarDays, Inbox, List, Plus, Sun } from "lucide-react";
import { cn } from "@/lib/utils";
import { useShell } from "./shell-context";

function tabClass(active: boolean): string {
  return cn(
    "flex min-h-14 flex-1 flex-col items-center justify-center gap-1 text-12 font-medium transition-colors",
    active ? "text-accent" : "text-muted hover:text-ink",
  );
}

/** Four-tab mobile bottom bar (v1.1). Settings and Hermes live in the top bar. */
export function MobileTabs() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const listsActive = pathname === "/lists" || pathname.startsWith("/lists/");

  return (
    <nav
      className="mobile-tabbar flex shrink-0 border-t border-hairline bg-surface md:hidden"
      aria-label="Primary"
    >
      <Link
        to="/today"
        className={tabClass(pathname === "/today")}
        aria-current={pathname === "/today" ? "page" : undefined}
      >
        <Sun className="h-5 w-5" aria-hidden="true" />
        <span>Today</span>
      </Link>
      <Link
        to="/upcoming"
        className={tabClass(pathname === "/upcoming")}
        aria-current={pathname === "/upcoming" ? "page" : undefined}
      >
        <CalendarDays className="h-5 w-5" aria-hidden="true" />
        <span>Upcoming</span>
      </Link>
      <Link
        to="/lists"
        className={tabClass(listsActive)}
        aria-current={listsActive ? "page" : undefined}
      >
        <List className="h-5 w-5" aria-hidden="true" />
        <span>Lists</span>
      </Link>
      <Link
        to="/inbox"
        className={tabClass(pathname === "/inbox")}
        aria-current={pathname === "/inbox" ? "page" : undefined}
      >
        <Inbox className="h-5 w-5" aria-hidden="true" />
        <span>Inbox</span>
      </Link>
    </nav>
  );
}

/**
 * Scroll position (px from the top of the main scroll container) beyond
 * which the capture FAB hides. The fixed FAB overlays the bottom-right of
 * the list and can fully cover the bottom-most visible row's ⋯ button at
 * scroll-top; once the user has scrolled past this threshold the list is
 * at rest mid-scroll, so the FAB steps aside. Near the top (and whenever
 * the list returns there) it is visible again, one tap away.
 */
export const FAB_SCROLL_THRESHOLD_PX = 160;

/** Pure scroll rule for the FAB: visible only near the top of the list. */
export function shouldFabBeVisible(scrollTop: number): boolean {
  return scrollTop < FAB_SCROLL_THRESHOLD_PX;
}

export function CaptureFab({ visible = true }: { visible?: boolean } = {}) {
  const { openCapture } = useShell();

  return (
    <button
      type="button"
      onClick={() => openCapture()}
      className={cn(
        "fixed bottom-[calc(76px+env(safe-area-inset-bottom,0px))] right-4 z-30 flex h-14 w-14 items-center justify-center rounded-full border border-accent-strong bg-accent text-accent-ink shadow-lg transition-all active:scale-95 md:hidden",
        visible
          ? "translate-y-0 opacity-100"
          : "pointer-events-none translate-y-16 opacity-0",
      )}
      aria-label="Add a reminder"
      aria-hidden={visible ? undefined : true}
      tabIndex={visible ? undefined : -1}
    >
      <Plus className="h-6 w-6" strokeWidth={2.2} aria-hidden="true" />
    </button>
  );
}
