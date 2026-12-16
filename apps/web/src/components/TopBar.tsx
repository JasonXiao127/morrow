import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  CalendarDays,
  ClipboardCheck,
  Menu,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Search,
  Settings,
  Sparkles,
} from "lucide-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { formatRelativeTime } from "@/lib/format";
import { useNow, useOnline } from "@/lib/hooks";
import { usePushStatus } from "@/lib/push";
import { replayOutbox } from "@/lib/outbox";
import { canUseMcpProposals } from "@/lib/mcp";
import { useBootstrapQuery } from "@/lib/queries";
import { usePendingProposals } from "@/lib/proposals";
import { useHermesSettings } from "@/lib/hermes";
import { cn } from "@/lib/utils";
import { ActivityPopover } from "./ActivityPopover";
import { BrandMark } from "./BrandMark";
import { ThemeToggle } from "./ThemeToggle";
import { useShell } from "./shell-context";

function SyncStatus() {
  const online = useOnline();
  const now = useNow(30_000);
  const { dataUpdatedAt, isFetching, isError, refetch } = useBootstrapQuery();

  let dot = "bg-success";
  let label = dataUpdatedAt
    ? `Synced ${formatRelativeTime(dataUpdatedAt, now)}`
    : "Not synced yet";

  if (!online) {
    dot = "bg-faint";
    label = "Offline";
  } else if (isFetching) {
    dot = "bg-warning";
    label = "Syncing";
  } else if (isError) {
    dot = "bg-danger";
    label = "Couldn’t refresh";
  }

  return (
    <button
      type="button"
      onClick={() => {
        void (async () => {
          await replayOutbox();
          await refetch();
        })();
      }}
      className="hidden min-h-11 min-w-11 items-center justify-center gap-2 rounded-md px-2 text-12 text-muted hover:bg-selection sm:flex"
      title={label}
      aria-label={`${label}. Refresh now.`}
    >
      <span className={cn("h-1.5 w-1.5 rounded-full", dot)} aria-hidden="true" />
      <span className="hidden lg:inline" role="status" aria-live="polite">
        {label}
      </span>
    </button>
  );
}

/**
 * Accessible name for the mobile overflow button. The visual proposal dot
 * is `aria-hidden`, so a pending count must ride in the label itself —
 * mirroring the desktop proposal button's dynamic label.
 */
export function overflowButtonLabel(pendingCount: number): string {
  if (pendingCount <= 0) return "More actions";
  return `More actions, ${pendingCount} proposal${pendingCount === 1 ? "" : "s"} waiting`;
}

/** Viewport width at/above which the overflow button/panel are hidden. */
export const TOPBAR_OVERFLOW_MD_QUERY = "(min-width: 768px)";

/**
 * Pure predicate for the overflow auto-close: an open overflow panel must not
 * survive a resize to md+, where its trigger and panel are `md:hidden` and
 * the state would otherwise stay invisibly open (keeping the global
 * `[role="menu"]` shortcut guard engaged). Below md the panel is untouched.
 */
export function shouldCloseTopBarOverflow(
  matchesMd: boolean,
  overflowOpen: boolean,
): boolean {
  return overflowOpen && matchesMd;
}

/**
 * Index of the overflow menu item to focus for a menu navigation
 * key, wrapping at both ends. Returns `null` for keys the menu does
 * not own and for an empty item list.
 */
export function overflowMenuItemIndexForKey(
  key: string,
  currentIndex: number,
  itemCount: number,
): number | null {
  if (itemCount <= 0) return null;
  switch (key) {
    case "ArrowDown":
      return currentIndex >= itemCount - 1 ? 0 : currentIndex + 1;
    case "ArrowUp":
      return currentIndex <= 0 ? itemCount - 1 : currentIndex - 1;
    case "Home":
      return 0;
    case "End":
      return itemCount - 1;
    default:
      return null;
  }
}

function RailTrigger({
  active,
  label,
  title,
  onClick,
  className,
  children,
}: {
  active: boolean;
  label: string;
  title: string;
  onClick: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={cn("icon-btn", active && "text-accent", className)}
      aria-label={label}
      aria-pressed={active}
      title={title}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

export function TopBar() {
  const {
    openPalette,
    openSidebar,
    openProposal,
    openCalendar,
    openHermes,
    openInspector,
    railTab,
    railVisible,
    sidebarCollapsed,
    sidebarOpen,
    toggleSidebar,
    selectedTaskId,
  } = useShell();
  const { data: bootstrap } = useBootstrapQuery();
  const canUseProposals = canUseMcpProposals(bootstrap);
  const { data: hermesSettings } = useHermesSettings(canUseProposals);
  const pending = usePendingProposals(canUseProposals);
  const pendingCount = pending.data?.proposals.length ?? 0;
  const firstPending = pending.data?.proposals[0] ?? null;
  const navigate = useNavigate();
  const push = usePushStatus();
  const notificationsNeedAttention =
    !push.loading &&
    push.supported &&
    push.secureContext &&
    !(push.permission === "granted" && push.subscribed);
  const hermesAvailable = canUseProposals && hermesSettings?.available;

  // Below md the secondary rail actions collapse into this overflow
  // panel (see the cluster below) so Settings and the theme toggle stay
  // reachable on a 320px viewport; at md+ the panel button is hidden and
  // the inline triggers render exactly as before. A plain disclosure
  // panel (not a Radix menu) hosts ActivityPopover, which owns its own
  // Radix dropdown and cannot be nested inside another menu.
  const [overflowOpen, setOverflowOpen] = useState(false);
  const overflowButtonRef = useRef<HTMLButtonElement>(null);
  const overflowPanelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!overflowOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (overflowPanelRef.current?.contains(target) ||
          overflowButtonRef.current?.contains(target))
      ) {
        return;
      }
      setOverflowOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // An Escape originating inside an open Radix menu content (the
      // ActivityPopover hosted in this panel) closes only that popover
      // via DismissableLayer; closing the overflow too would swallow
      // the whole stack on one keypress. The overflow panel itself is
      // a plain role="menu" div without `data-radix-menu-content`, so
      // Escape from its own items still closes it below.
      const target = event.target as HTMLElement | null;
      if (target?.closest?.("[data-radix-menu-content]")) return;
      setOverflowOpen(false);
      overflowButtonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);

    // Auto-close when the viewport reaches md+, where the overflow button
    // and panel are hidden — otherwise the open state persists invisibly
    // across the breakpoint (and resurfaces on shrinking back). Guarded for
    // environments without a usable matchMedia (e.g. some jsdom setups);
    // portrait behaviour is unchanged.
    let media: MediaQueryList | null = null;
    try {
      media =
        typeof window.matchMedia === "function"
          ? window.matchMedia(TOPBAR_OVERFLOW_MD_QUERY)
          : null;
    } catch {
      media = null;
    }
    const onMediaChange = () => {
      if (
        media &&
        shouldCloseTopBarOverflow(media.matches, true)
      ) {
        setOverflowOpen(false);
      }
    };
    if (media) {
      onMediaChange();
      if (typeof media.addEventListener === "function") {
        media.addEventListener("change", onMediaChange);
      } else if (typeof media.addListener === "function") {
        media.addListener(onMediaChange);
      }
    }

    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      if (media) {
        if (typeof media.removeEventListener === "function") {
          media.removeEventListener("change", onMediaChange);
        }
        if (typeof media.removeListener === "function") {
          media.removeListener(onMediaChange);
        }
      }
    };
  }, [overflowOpen]);

  const runOverflowAction = (action: () => void) => () => {
    setOverflowOpen(false);
    action();
  };

  // Keyboard-open focus: a mouse click leaves focus on the trigger
  // (unchanged), but a keyboard open (Enter/Space activation has
  // `detail === 0`, as does ArrowDown/ArrowUp on the trigger) moves
  // focus to the first (or last) menu item once the panel mounts.
  const pendingOverflowFocus = useRef<"first" | "last" | null>(null);
  const overflowMenuItems = (): HTMLElement[] =>
    overflowPanelRef.current
      ? [
          ...overflowPanelRef.current.querySelectorAll<HTMLElement>(
            '[role="menuitem"]',
          ),
        ].filter((item) => !(item as HTMLButtonElement).disabled)
      : [];
  const focusOverflowItem = (position: "first" | "last") => {
    const items = overflowMenuItems();
    const target =
      position === "last" ? items[items.length - 1] : items[0];
    target?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!overflowOpen) return;
    const position = pendingOverflowFocus.current;
    if (!position) return;
    pendingOverflowFocus.current = null;
    focusOverflowItem(position);
  }, [overflowOpen]);

  const onOverflowTriggerKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const position = event.key === "ArrowDown" ? "first" : "last";
    if (overflowOpen) {
      focusOverflowItem(position);
    } else {
      pendingOverflowFocus.current = position;
      setOverflowOpen(true);
    }
  };

  const onOverflowPanelKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    const target = event.target as HTMLElement;
    // An open Radix menu inside the panel (ActivityPopover) owns
    // its keyboard handling; the overflow must not steal it.
    if (target.closest?.("[data-radix-menu-content]")) return;
    if (event.key === "Tab") {
      // Standard menu behaviour: Tab closes the menu and focus
      // continues from the trigger in the page tab order (the
      // panel unmounts on close, which would otherwise drop focus
      // to <body> before the browser's own Tab move runs).
      event.preventDefault();
      setOverflowOpen(false);
      pendingOverflowFocus.current = null;
      const focusables = [
        ...document.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ].filter(
        (el) =>
          el.isConnected && !overflowPanelRef.current?.contains(el),
      );
      const triggerIndex = overflowButtonRef.current
        ? focusables.indexOf(overflowButtonRef.current)
        : -1;
      const next = event.shiftKey
        ? focusables[triggerIndex - 1]
        : focusables[triggerIndex + 1];
      (next ?? overflowButtonRef.current)?.focus({
        preventScroll: true,
      });
      return;
    }
    const items = overflowMenuItems();
    const activeItem = overflowPanelRef.current?.contains(
      document.activeElement,
    )
      ? (document.activeElement as HTMLElement)
      : target.closest<HTMLElement>('[role="menuitem"]');
    const currentIndex = activeItem ? items.indexOf(activeItem) : -1;
    const nextIndex = overflowMenuItemIndexForKey(
      event.key,
      currentIndex,
      items.length,
    );
    if (nextIndex === null) return;
    if (
      !target.closest('[role="menuitem"]') &&
      event.currentTarget !== target
    ) {
      return;
    }
    event.preventDefault();
    items[nextIndex]?.focus({ preventScroll: true });
  };

  return (
    <header className="safe-top relative flex min-h-14 shrink-0 items-center gap-1 border-b border-hairline bg-canvas px-2 md:gap-3 md:px-5">
      <button
        type="button"
        className="icon-btn min-[1180px]:hidden"
        aria-label="Open navigation"
        aria-haspopup="dialog"
        aria-expanded={sidebarOpen}
        aria-controls="primary-navigation-drawer"
        onClick={openSidebar}
      >
        <Menu className="h-[18px] w-[18px]" aria-hidden="true" />
      </button>

      <button
        type="button"
        className="icon-btn hidden min-[1180px]:inline-flex"
        aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
        aria-pressed={!sidebarCollapsed}
        title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
        onClick={toggleSidebar}
      >
        {sidebarCollapsed ? (
          <PanelLeftOpen className="h-[18px] w-[18px]" aria-hidden="true" />
        ) : (
          <PanelLeftClose className="h-[18px] w-[18px]" aria-hidden="true" />
        )}
      </button>

      <Link
        to="/today"
        className="flex min-h-11 items-center gap-2 rounded-md pl-1 md:hidden"
        aria-label="Morrow — Today"
      >
        <BrandMark className="h-7 w-7" />
        <span className="serif text-17 leading-none max-[399px]:hidden">
          Morrow
        </span>
      </Link>

      <button
        type="button"
        onClick={openPalette}
        className="ml-1 hidden h-11 w-full max-w-sm items-center gap-2 rounded-md border border-hairline bg-surface px-3 text-left text-13 text-muted transition-colors hover:border-hairline-strong md:flex lg:ml-3"
        aria-label="Search or jump to. Open command palette."
      >
        <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="truncate">Search or jump to…</span>
        <kbd className="kbd ml-auto">⌘K</kbd>
      </button>

      <div className="ml-auto flex items-center gap-0.5">
        <SyncStatus />
        <button
          type="button"
          className="icon-btn md:hidden"
          aria-label="Search and commands"
          onClick={openPalette}
        >
          <Search className="h-[18px] w-[18px]" aria-hidden="true" />
        </button>
        {canUseProposals ? (
          <button
            type="button"
            className="icon-btn relative hidden md:inline-flex"
            aria-label={
              firstPending
                ? `Review proposal: ${firstPending.summary}`
                : "Open proposal inbox"
            }
            title="Proposal inbox"
            onClick={() => {
              if (firstPending) openProposal(firstPending.id);
              else void navigate({ to: "/proposals" });
            }}
          >
            <ClipboardCheck className="h-[18px] w-[18px]" aria-hidden="true" />
            {firstPending ? (
              <span
                className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-accent"
                aria-hidden="true"
              />
            ) : null}
          </button>
        ) : null}

        <RailTrigger
          active={railVisible && railTab === "calendar"}
          label="Calendar panel"
          title="Calendar"
          onClick={openCalendar}
          className="hidden md:inline-flex"
        >
          <CalendarDays className="h-[18px] w-[18px]" aria-hidden="true" />
        </RailTrigger>
        {hermesAvailable ? (
          <RailTrigger
            active={railVisible && railTab === "hermes"}
            label="Ask Hermes"
            title="Ask Hermes (⌘J)"
            onClick={openHermes}
            className="hidden md:inline-flex"
          >
            <Sparkles className="h-[18px] w-[18px]" aria-hidden="true" />
          </RailTrigger>
        ) : null}
        <RailTrigger
          active={railVisible && railTab === "task" && Boolean(selectedTaskId)}
          label={
            selectedTaskId ? "Open inspector" : "Inspector: select a reminder"
          }
          title={
            selectedTaskId ? "Inspector" : "Select a reminder to inspect it"
          }
          onClick={openInspector}
          className="hidden md:inline-flex"
        >
          <PanelRight className="h-[18px] w-[18px]" aria-hidden="true" />
        </RailTrigger>

        <span className="hidden md:inline-flex">
          <ActivityPopover />
        </span>

        <button
          ref={overflowButtonRef}
          type="button"
          className="icon-btn relative md:hidden"
          aria-label={overflowButtonLabel(pendingCount)}
          aria-haspopup="menu"
          aria-expanded={overflowOpen}
          aria-controls="topbar-overflow-menu"
          title={overflowButtonLabel(pendingCount)}
          onKeyDown={onOverflowTriggerKeyDown}
          onClick={(event) => {
            // Keyboard activation (Enter/Space) reports detail 0;
            // mouse clicks keep focus on the trigger.
            if (!overflowOpen && event.detail === 0)
              pendingOverflowFocus.current = "first";
            setOverflowOpen((open) => !open);
          }}
        >
          <MoreHorizontal className="h-[18px] w-[18px]" aria-hidden="true" />
          {firstPending ? (
            <span
              className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-accent"
              aria-hidden="true"
            />
          ) : null}
        </button>

        {overflowOpen ? (
          <div
            ref={overflowPanelRef}
            id="topbar-overflow-menu"
            role="menu"
            aria-label="More actions"
            onKeyDown={onOverflowPanelKeyDown}
            className="absolute right-2 top-full z-[60] mt-1 w-64 max-w-[calc(100vw-1rem)] rounded-md border border-hairline bg-canvas p-1 text-ink shadow-lg md:hidden"
          >
            {canUseProposals ? (
              <button
                type="button"
                role="menuitem"
                className="flex min-h-11 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-13 hover:bg-selection focus-visible:bg-selection"
                onClick={runOverflowAction(() => {
                  if (firstPending) openProposal(firstPending.id);
                  else void navigate({ to: "/proposals" });
                })}
              >
                <ClipboardCheck
                  className="h-[18px] w-[18px] shrink-0 text-muted"
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">Proposal inbox</span>
                  {firstPending ? (
                    <span className="block truncate text-12 text-muted">
                      {firstPending.summary}
                    </span>
                  ) : null}
                </span>
                {firstPending ? (
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent"
                    aria-hidden="true"
                  />
                ) : null}
              </button>
            ) : null}
            <button
              type="button"
              role="menuitem"
              className={cn(
                "flex min-h-11 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-13 hover:bg-selection focus-visible:bg-selection",
                railVisible && railTab === "calendar" && "text-accent",
              )}
              onClick={runOverflowAction(openCalendar)}
            >
              <CalendarDays
                className="h-[18px] w-[18px] shrink-0 text-muted"
                aria-hidden="true"
              />
              <span className="flex-1 truncate">Calendar</span>
            </button>
            {/* Always listed (unlike the md+ rail trigger, which is
                gated on availability): the Hermes panel tab on desktop
                always opens the pocket, which itself shows the off
                state, so mobile must not hide the only entry point. */}
            <button
              type="button"
              role="menuitem"
              className={cn(
                "flex min-h-11 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-13 hover:bg-selection focus-visible:bg-selection",
                railVisible && railTab === "hermes" && "text-accent",
              )}
              onClick={runOverflowAction(openHermes)}
            >
              <Sparkles
                className="h-[18px] w-[18px] shrink-0 text-muted"
                aria-hidden="true"
              />
              <span className="flex-1 truncate">Ask Hermes</span>
            </button>
            <button
              type="button"
              role="menuitem"
              aria-label={
                selectedTaskId
                  ? "Open inspector"
                  : "Inspector: select a reminder"
              }
              className={cn(
                "flex min-h-11 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-13 hover:bg-selection focus-visible:bg-selection",
                railVisible &&
                  railTab === "task" &&
                  Boolean(selectedTaskId) &&
                  "text-accent",
              )}
              onClick={runOverflowAction(openInspector)}
            >
              <PanelRight
                className="h-[18px] w-[18px] shrink-0 text-muted"
                aria-hidden="true"
              />
              <span className="flex-1 truncate">Inspector</span>
            </button>
            <div className="flex items-center gap-1 rounded-md px-1">
              <ActivityPopover />
              <span className="text-13">Recent activity</span>
            </div>
          </div>
        ) : null}

        <Link
          to="/settings"
          className="icon-btn relative min-[1180px]:hidden"
          aria-label={
            notificationsNeedAttention
              ? "Settings. Notifications need attention."
              : "Settings"
          }
          title="Settings"
        >
          <Settings className="h-[18px] w-[18px]" aria-hidden="true" />
          {notificationsNeedAttention ? (
            <span
              className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-warning"
              aria-hidden="true"
            />
          ) : null}
        </Link>
        <ThemeToggle />
      </div>
    </header>
  );
}
