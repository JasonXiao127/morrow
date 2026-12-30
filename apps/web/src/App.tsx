import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { apiErrorMessage } from "@/api";
import { Announcer } from "@/components/Announcer";
import { BottomSheet } from "@/components/BottomSheet";
import { BrandMark } from "@/components/BrandMark";
import { CaptureSheet } from "@/components/CaptureSheet";
import { CommandPalette } from "@/components/CommandPalette";
import { ConflictDialog } from "@/components/ConflictDialog";
import { ContextualPanelHost } from "@/components/ContextualPanelHost";
import {
  MobileTabs,
  CaptureFab,
  shouldFabBeVisible,
} from "@/components/MobileTabs";
import { OfflineBanner } from "@/components/OfflineBanner";
import { Sidebar } from "@/components/Sidebar";
import { SlideOver } from "@/components/SlideOver";
import {
  TaskEditDraftProvider,
  type TaskEditDraft,
} from "@/components/TaskDetail";
import {
  captureDialogOpener,
  isPanelEscapeFocusEligible,
  restorePanelFocusOnEscape,
  type PanelFocusReturn,
} from "@/lib/dialog-focus";

// Re-exported so existing importers keep resolving the panel Escape
// restore helpers from the shell module; the canonical implementation
// lives in lib/dialog-focus.ts.
export {
  isPanelEscapeFocusEligible,
  restorePanelFocusOnEscape,
} from "@/lib/dialog-focus";
export type { PanelFocusReturn } from "@/lib/dialog-focus";
import { TopBar } from "@/components/TopBar";
import {
  ShellActionsProvider,
  focusQuickAdd,
  focusScratchpad,
  type PanelKind,
  type RailTab,
  type ShellActions,
} from "@/components/shell-context";
import { announce } from "@/lib/announce";
import { updateAppBadge } from "@/lib/badge";
import { subscribeConflict, type ConflictReport } from "@/lib/conflict";
import {
  connectActivityStream,
  isRelevantActivityEvent,
} from "@/lib/events";
import { isCompletedOccurrenceToday, isDoneTask, isOpenTaskForDisplay, sortTasks } from "@/lib/format";
import { canUseMcpProposals } from "@/lib/mcp";
import { useHermesSettings } from "@/lib/hermes";
import { useMediaQuery } from "@/lib/hooks";
import { invalidateTaskQueries } from "@/lib/query";
import {
  useBootstrapQuery,
  useTaskActions,
  useTaskDetail,
} from "@/lib/queries";
import { replayOutbox } from "@/lib/outbox";
import { endSession } from "@/lib/session";
import { focusTaskField } from "@/lib/shortcuts";
import { undoLast } from "@/lib/undo";
import { inMinutes } from "@/lib/schedule";
import { cn, isEditableTarget, isInteractiveTarget } from "@/lib/utils";

export function ShellSkeleton() {
  const rowWidths = ["w-2/3", "w-1/2", "w-3/4", "w-2/5", "w-3/5"];
  return (
    <div
      className="flex h-[100dvh] overflow-hidden bg-canvas"
      aria-busy="true"
      aria-live="polite"
    >
      <div className="hidden w-[236px] shrink-0 border-r border-hairline bg-surface p-4 md:block">
        <div className="flex items-center gap-2.5">
          <div className="skeleton h-8 w-8 rounded-lg" />
          <div className="skeleton h-4 w-20" />
        </div>
        <div className="mt-8 space-y-2">
          <div className="skeleton h-10 w-full" />
          <div className="skeleton h-10 w-full" />
          <div className="skeleton h-10 w-full" />
        </div>
        <div className="mt-8 skeleton h-3 w-16" />
        <div className="mt-3 space-y-2">
          <div className="skeleton h-9 w-full" />
          <div className="skeleton h-9 w-5/6" />
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-14 items-center gap-3 border-b border-hairline px-4 md:px-5">
          <div className="skeleton h-8 w-8 rounded-lg md:hidden" />
          <div className="skeleton h-9 w-44 rounded-md md:hidden" />
          <div className="skeleton hidden h-11 w-full max-w-sm rounded-md md:block" />
          <div className="ml-auto flex items-center gap-2">
            <div className="skeleton h-8 w-8 rounded-full" />
            <div className="skeleton h-8 w-8 rounded-full" />
            <div className="skeleton hidden h-8 w-8 rounded-full sm:block" />
          </div>
        </div>
        <div className="mx-auto w-full max-w-3xl px-4 py-8 md:px-8">
          <div className="skeleton h-4 w-44" />
          <div className="skeleton mt-4 h-9 w-72" />
          <div className="skeleton mt-3 h-4 w-56" />
          <div className="skeleton mt-8 h-12 w-full" />
          <div className="mt-8 border-t border-hairline">
            {rowWidths.map((width, index) => (
              <div
                key={index}
                className="flex min-h-14 items-center gap-3 border-b border-hairline px-2 py-3"
              >
                <div className="skeleton h-[18px] w-[18px] shrink-0 rounded-full" />
                <div className="min-w-0 flex-1 space-y-2">
                  <div className={cn("skeleton h-4", width)} />
                  <div className="skeleton h-3 w-24" />
                </div>
                <div className="skeleton h-3 w-16 shrink-0" />
              </div>
            ))}
          </div>
        </div>
        <span className="sr-only">Loading Morrow</span>
      </div>
    </div>
  );
}

function BootstrapFailure({
  error,
  onRetry,
  isRetrying,
}: {
  error: unknown;
  onRetry: () => void;
  isRetrying: boolean;
}) {
  return (
    <main className="desk-canvas safe-top flex min-h-[100dvh] items-center justify-center bg-canvas px-6 py-12">
      <div className="w-full max-w-md">
        <div className="mb-8 flex items-center gap-3">
          <BrandMark className="h-9 w-9" />
          <span className="serif text-22">Morrow</span>
        </div>
        <p className="label-caps">Connection</p>
        <h1 className="serif mt-2 text-28">Can’t reach Morrow.</h1>
        <p className="mt-3 text-15 leading-relaxed text-muted">
          {apiErrorMessage(error)}
        </p>
        <p className="mt-2 text-13 leading-relaxed text-muted">
          If you’re offline, this device will show saved data once it has loaded
          once. Nothing on the server was changed.
        </p>
        <div className="mt-7 flex flex-wrap gap-2">
          <button
            type="button"
            className="btn btn-primary"
            onClick={onRetry}
            disabled={isRetrying}
            aria-busy={isRetrying}
          >
            {isRetrying ? "Trying…" : "Try again"}
          </button>
          <Link to="/login" className="btn btn-secondary">
            Sign in again
          </Link>
        </div>
        <p className="safe-bottom mt-12 text-center text-12 text-faint">
          Morrow is software you run. Nothing here is a feed.
        </p>
      </div>
    </main>
  );
}

function routeTaskIdFrom(pathname: string): string | null {
  if (!pathname.startsWith("/tasks/")) return null;
  const raw = pathname.slice("/tasks/".length).split("/")[0] ?? "";
  return raw ? decodeURIComponent(raw) : null;
}

const PANEL_TITLES: Record<PanelKind, string> = {
  calendar: "Calendar",
  task: "Inspector",
  proposal: "Proposal review",
  hermes: "Hermes",
};

/**
 * Pure resolver for the right sidebar. Proposal review is a temporary
 * override; otherwise the selected tab is the panel (the Inspector renders an
 * empty prompt when no reminder is selected).
 */
export function resolvePanelKind(
  proposalId: string | null,
  railTab: RailTab,
  _selectedTaskId: string | null,
): PanelKind {
  if (proposalId) return "proposal";
  return railTab;
}

/**
 * Whether any menu is currently rendered (Radix dropdowns and the TopBar
 * overflow menu both use `role="menu"` and unmount when closed). The global
 * keydown handler ignores its shortcuts while a menu is open — Radix does
 * not stop propagation, so e.g. ArrowDown would otherwise also drive the
 * inspector selection behind the menu instead of menu navigation.
 */
export function hasOpenMenu(doc: Document): boolean {
  return doc.querySelector('[role="menu"]') !== null;
}

/**
 * Whether Cmd/Ctrl+J should open the Hermes pocket. It opens for
 * every account that may use proposals, including when Hermes itself
 * is off: the pocket then renders its existing off state (the same
 * sheet mobile More → Ask Hermes opens) instead of the shortcut
 * silently doing nothing. When Hermes is available this is exactly
 * the previous behaviour (open + focus the composer).
 */
export function shouldOpenHermesWithShortcut({
  canUseProposals,
}: {
  canUseProposals: boolean;
}): boolean {
  return canUseProposals;
}

/** A queued bootstrap-time ⌘J is only honored within this window. */
export const HERMES_SHORTCUT_QUEUE_TTL_MS = 10_000;

/**
 * Whether a Ctrl/Cmd+J press should be queued for later instead of opening
 * the pocket now: only while bootstrap data is still undefined. Once data
 * has landed, `canUseProposals === false` means the account itself cannot
 * use proposals (a member) — that path never queues, so a member's ⌘J can
 * never pop the pocket open later if the account's data changes.
 */
export function shouldQueueHermesShortcut({
  hasBootstrapData,
}: {
  hasBootstrapData: boolean;
}): boolean {
  return !hasBootstrapData;
}

export function isHermesShortcutQueueFresh(
  queuedAt: number | null | undefined,
  now: number,
): boolean {
  return (
    queuedAt != null &&
    now - queuedAt >= 0 &&
    now - queuedAt <= HERMES_SHORTCUT_QUEUE_TTL_MS
  );
}

/**
 * Whether a Ctrl/Cmd+J queued during bootstrap should open the pocket once
 * the bootstrap data lands, instead of the keypress having been a silent
 * no-op. The queue expires after {@link HERMES_SHORTCUT_QUEUE_TTL_MS}
 * (stale intent is dropped, never replayed), requires an account that may
 * use proposals, and never fires over an already-open dialog.
 */
export function shouldOpenQueuedHermesShortcut({
  queued,
  queuedAt,
  now = Date.now(),
  canUseProposals,
  hasBootstrapData,
  hasOpenDialog: dialogOpen = false,
}: {
  queued?: boolean;
  queuedAt?: number | null;
  now?: number;
  canUseProposals: boolean;
  hasBootstrapData: boolean;
  hasOpenDialog?: boolean;
}): boolean {
  const fresh =
    queuedAt !== undefined
      ? isHermesShortcutQueueFresh(queuedAt, now)
      : queued === true;
  return fresh && hasBootstrapData && canUseProposals && !dialogOpen;
}

/** Whether any Radix dialog is currently open (`data-state="open"`). */
export function hasOpenDialog(doc: Document): boolean {
  return (
    doc.querySelector('[role="dialog"][data-state="open"]') !== null
  );
}

/**
 * Move focus to the navigation toggle after the mobile drawer closes by
 * crossing into the desktop breakpoint (which unmounts the drawer). The
 * mobile "Open navigation" button is hidden at desktop widths, so prefer
 * any rendered candidate (its rects are non-empty) — the desktop
 * sidebar expand/collapse toggle — and fall back to the first candidate
 * in environments without layout (jsdom). Returns the focused element.
 */
export function focusNavigationToggle(
  ownerDocument: Document = document,
): HTMLElement | null {
  const candidates = [
    ...ownerDocument.querySelectorAll<HTMLElement>(
      '[aria-label="Open navigation"], [aria-label="Expand sidebar"], [aria-label="Collapse sidebar"]',
    ),
  ].filter((el) => !(el as HTMLButtonElement).disabled);
  if (candidates.length === 0) return null;
  const target =
    candidates.find((el) => el.getClientRects().length > 0) ?? candidates[0];
  if (!target) return null;
  target.focus({ preventScroll: true });
  return ownerDocument.activeElement === target ? target : null;
}

/**
 * Move focus to the desktop inspector's heading after it opens at
 * rail width (>=1100px, where the inspector is an inline panel, not
 * a dialog): keyboard users who opened it from a row (Enter on the
 * title) otherwise stay on the row with no signal the panel took
 * over. Returns the heading focused, if one is mounted yet.
 */
export function focusInspectorHeading(
  ownerDocument: Document = document,
): HTMLElement | null {
  const heading = ownerDocument.querySelector<HTMLElement>(
    "[data-inspector-heading]",
  );
  if (!heading) return null;
  if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
  return heading;
}

/**
 * Whether the month calendar is on screen (legacy `/calendar`, now a
 * redirect, or Upcoming's Month view), where the capture FAB stays hidden.
 * Extracted as a pure predicate so every router-state branch is unit-testable.
 */
export function isCalendarMonthViewPath(
  pathname: string,
  searchStr: string,
): boolean {
  return (
    pathname === "/calendar" ||
    (pathname === "/upcoming" &&
      new URLSearchParams(searchStr).get("view") === "month")
  );
}

/**
 * Arrival key for the default-collapsed rail: arriving at Today, Inbox, or
 * the Upcoming month view collapses the rail once per arrival. The key is
 * pathname plus the month-view search (via `isCalendarMonthViewPath`), so a
 * search-only change inside the same view is not a new arrival, while
 * leaving to another route (key `null`) and returning is.
 */
export function railCollapseArrivalKey(
  pathname: string,
  searchStr: string,
): string | null {
  if (pathname === "/today") return "today";
  if (pathname === "/inbox") return "inbox";
  if (isCalendarMonthViewPath(pathname, searchStr)) return "upcoming-month";
  return null;
}

/**
 * Whether the default-collapsed rail should collapse for `nextKey` now.
 * `appliedKey` is the arrival key the collapse was actually APPLIED for on
 * the desktop layout (not merely seen): a mobile arrival consumes nothing,
 * so the same key still collapses when the desktop layout arrives later.
 */
export function shouldCollapseRailOnArrival(
  appliedKey: string | null,
  nextKey: string | null,
  desktopLayout: boolean,
): boolean {
  return desktopLayout && nextKey !== null && appliedKey !== nextKey;
}

/** Seen-vs-applied rail arrival state (see the arrival layout effect). */
export interface RailCollapseArrivalState {
  seenKey: string | null;
  appliedKey: string | null;
}

/**
 * Advance the seen/applied arrival state for a route/layout observation.
 * A changed key is a new arrival and resets `appliedKey`; a continuing key
 * (e.g. a resize into the desktop layout) keeps it, so a collapse already
 * applied - or a manual expand after it - survives until the next arrival.
 */
export function advanceRailCollapseArrival(
  state: RailCollapseArrivalState,
  nextKey: string | null,
  desktopLayout: boolean,
): RailCollapseArrivalState & { shouldCollapse: boolean } {
  const isNewArrival = nextKey !== state.seenKey;
  let appliedKey = isNewArrival ? null : state.appliedKey;
  const shouldCollapse = shouldCollapseRailOnArrival(
    appliedKey,
    nextKey,
    desktopLayout,
  );
  if (shouldCollapse) appliedKey = nextKey;
  return { seenKey: nextKey, appliedKey, shouldCollapse };
}

/** Whether the >=1100px rail layout applies right now (checked at effect time). */
export function isRailDesktopLayoutAt(targetWindow?: Window): boolean {
  const win =
    targetWindow ??
    (typeof window !== "undefined" ? window : undefined);
  return (
    win !== undefined &&
    typeof win.matchMedia === "function" &&
    win.matchMedia("(min-width: 1100px)").matches
  );
}

/** Field-wise equality so re-reported drafts don't churn App state/renders. */
function isSameTaskEditDraft(
  a: TaskEditDraft,
  b: TaskEditDraft,
): boolean {
  return (Object.keys(a) as Array<keyof TaskEditDraft>).every((key) =>
    Object.is(a[key], b[key]),
  );
}

export function App() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const searchStr = useRouterState({
    select: (state) => state.location.searchStr,
  });
  const { data, isPending, isError, error, refetch, isFetching } = useBootstrapQuery();
  const { complete, reopen, snooze } = useTaskActions();

  const desktop = useMediaQuery("(min-width: 1180px)");
  // Below 1100px the right sidebar slides over the centre column instead of
  // compressing it. The left sidebar keeps its own 1180px breakpoint.
  const railDesktop = useMediaQuery("(min-width: 1100px)");
  const mobile = useMediaQuery("(max-width: 767px)");
  const [collapsed, setCollapsed] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [captureListId, setCaptureListId] = useState<string | null>(null);
  const [captureSeed, setCaptureSeed] = useState<{ date?: string; title?: string }>({});
  // One full-height right panel with Calendar | Hermes | Inspector tabs. A
  // proposal review is a temporary override, not another stacked panel.
  const [railTab, setRailTab] = useState<RailTab>("calendar");
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [proposalId, setProposalId] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  // In-memory-only inspector edit drafts, keyed by task id. `App` is the
  // ancestor that does not remount when the viewport crosses 1100px (the
  // panel swaps BottomSheet <-> inline rail, remounting `TaskDetail`), so
  // lifting drafts here lets an in-progress edit survive that remount — and
  // a panel close/reopen — within this SPA session. `TaskDetail` clears its
  // entry on Save/Cancel; nothing here is persisted to storage, so a fresh
  // load never resurrects a stale draft.
  const [taskEditDrafts, setTaskEditDrafts] = useState<
    Record<string, TaskEditDraft>
  >({});
  const handleTaskEditDraftChange = useCallback(
    (taskId: string, draft: TaskEditDraft | null) => {
      setTaskEditDrafts((prev) => {
        if (!draft) {
          if (!(taskId in prev)) return prev;
          const next = { ...prev };
          delete next[taskId];
          return next;
        }
        const existing = prev[taskId];
        if (existing && isSameTaskEditDraft(existing, draft)) return prev;
        return { ...prev, [taskId]: draft };
      });
    },
    [],
  );
  const [conflict, setConflict] = useState<ConflictReport | null>(null);
  // Scroll-aware capture FAB: hidden once the main list is scrolled past
  // the threshold (see `shouldFabBeVisible` in MobileTabs), shown again
  // back near the top. Visual state only — the route/panel exclusion
  // below still decides whether the FAB is mounted at all.
  const mainRef = useRef<HTMLElement | null>(null);
  const [fabScrollVisible, setFabScrollVisible] = useState(true);
  const canUseProposals = canUseMcpProposals(data, data?.user);
  const hermesSettings = useHermesSettings(canUseProposals);
  const activePanel = resolvePanelKind(proposalId, railTab, selectedTaskId);
  const railVisible = railDesktop ? !railCollapsed : overlayOpen;
  // Keep desktop Sonner toasts clear of the open 360px rail (index.css
  // targets body[data-rail-open="true"] at >=1100px). Remove the flag on
  // collapse, layout change, and unmount so it never leaks.
  const shellVisible = Boolean(data) || (!isPending && !isError);
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (railDesktop && !railCollapsed && shellVisible) {
      document.body.dataset.railOpen = "true";
    } else {
      delete document.body.dataset.railOpen;
    }
    return () => {
      delete document.body.dataset.railOpen;
    };
  }, [isError, isPending, railDesktop, railCollapsed, shellVisible]);
  const previousRailTab = useRef<RailTab>("calendar");
  // Ctrl/Cmd+J pressed while bootstrap data is still undefined: queued
  // intent (stamped with the press time; expires after 10s), opened once
  // the data resolves (see the effect below).
  const hermesShortcutQueuedAtRef = useRef<number | null>(null);
  const previousPath = useRef(pathname);
  const previousSearch = useRef(searchStr);
  // Rail-collapse seen-vs-applied arrival state: `seenKey` tracks the
  // current continuous stay at a collapse route, `appliedKey` only records
  // a key once the collapse was actually applied on the desktop layout -
  // so a mobile arrival does not consume the collapse a later desktop
  // crossing should apply, and a manual expand survives until the next
  // arrival. See `advanceRailCollapseArrival`.
  const railArrivalStateRef = useRef<RailCollapseArrivalState>({
    seenKey: null,
    appliedKey: null,
  });
  // Opener captured when a panel opens, for Escape focus restore.
  const panelFocusReturnRef = useRef<PanelFocusReturn>({
    opener: null,
    taskId: null,
  });

  const tasks = data?.tasks ?? [];
  const lists = data?.lists ?? [];
  const openTasks = tasks
    .filter((task) => isOpenTaskForDisplay(task, data?.user?.timezone ?? undefined))
    .sort(sortTasks);

  useEffect(() => {
    if (data) {
      void updateAppBadge(
        data.tasks,
        new Date(),
        data.user?.timezone ?? undefined,
      );
    }
  }, [data]);

  const selectedDetail = useTaskDetail(selectedTaskId);
  const selectedTask =
    selectedDetail.data ??
    tasks.find((task) => task.id === selectedTaskId) ??
    null;

  const routeTaskId = routeTaskIdFrom(pathname);
  const routeDetail = useTaskDetail(routeTaskId);
  const routeTask =
    routeDetail.data ??
    (routeTaskId ? tasks.find((task) => task.id === routeTaskId) : undefined) ??
    null;
  const keyboardTask = routeTaskId ? routeTask : selectedTask;

  // Default-collapsed rail on ARRIVAL at Today / Inbox / month view: once
  // per arrival, never continuous enforcement, so a manual expand (or any
  // auto-open path below) survives until the next arrival. The collapse is
  // only recorded as applied when the desktop layout actually applies it
  // (see `advanceRailCollapseArrival`): a mobile arrival leaves the key
  // unapplied, and this effect rerunning on the `railDesktop` flip applies
  // it then. A layout effect (not a passive effect) so the collapse lands
  // before paint instead of flashing the expanded rail for one frame from
  // the initial `railCollapsed=false` state.
  // Declared before the ?review= effect so a review deep link wins.
  useLayoutEffect(() => {
    const nextKey = railCollapseArrivalKey(pathname, searchStr);
    const advanced = advanceRailCollapseArrival(
      railArrivalStateRef.current,
      nextKey,
      railDesktop,
    );
    railArrivalStateRef.current = advanced;
    if (advanced.shouldCollapse) {
      setRailCollapsed(true);
    }
  }, [pathname, searchStr, railDesktop]);

  // Deep links: `?review=<proposalId>` opens review over the active view.
  useEffect(() => {
    const params = new URLSearchParams(searchStr);
    const review = params.get("review");
    if (review) {
      setProposalId(review);
      setRailCollapsed(false);
      setOverlayOpen(true);
      previousSearch.current = searchStr;
      return;
    }
    // A search-only change (for example Upcoming's List/Month toggle) must not
    // close the inspector; real navigation or dropping `?review=` does.
    const hadReview = new URLSearchParams(previousSearch.current).has(
      "review",
    );
    if (previousPath.current !== pathname || hadReview) {
      previousPath.current = pathname;
      previousSearch.current = searchStr;
      setProposalId(null);
      setSelectedTaskId(null);
      setRailTab("calendar");
      setSidebarOpen(false);
      setOverlayOpen(false);
    }
  }, [pathname, searchStr]);

  // Crossing into the desktop breakpoint unmounts the drawer (the rail
  // renders instead); clear its open state so crossing back to mobile
  // does not resurrect the drawer (and steal focus into it). When the
  // drawer was open, unmounting it drops focus to <body> — restore it to
  // the nav toggle (two frames: state commit + portal removal) unless
  // the user already moved focus outside the drawer.
  useEffect(() => {
    if (!desktop || !sidebarOpen) return;
    setSidebarOpen(false);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const active = document.activeElement;
        if (
          active === document.body ||
          active === null ||
          active instanceof HTMLElement && active.closest('[role="dialog"]')
        ) {
          focusNavigationToggle(document);
        }
      });
    });
  }, [desktop, sidebarOpen]);

  // Clear a selected task when it disappears (completed elsewhere, deleted).
  useEffect(() => {
    if (
      selectedTaskId &&
      data &&
      !selectedTask &&
      !selectedDetail.isPending
    ) {
      setSelectedTaskId(null);
    }
  }, [data, selectedDetail.isPending, selectedTask, selectedTaskId]);

  // PWA share target / capture shortcut.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const sharedTitle = params.get("title") ?? "";
    const sharedText = params.get("text") ?? "";
    const sharedUrl = params.get("url") ?? "";
    const shared = [sharedTitle, sharedText, sharedUrl]
      .filter((value) => value.trim() !== "")
      .join(" ")
      .trim();
    if (params.get("capture") === "1" || shared !== "") {
      setCaptureSeed(shared ? { title: shared.slice(0, 2000) } : {});
      setCaptureOpen(true);
      for (const key of ["capture", "title", "text", "url"]) params.delete(key);
      const query = params.toString();
      window.history.replaceState(
        {},
        "",
        `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`,
      );
    }
  }, []);

  // SSE: coalesce bursts; proposals invalidate their own caches.
  const activityTimer = useRef<number | null>(null);
  const hasBootstrapData = Boolean(data);
  useEffect(() => {
    if (!hasBootstrapData) return;
    const handle = connectActivityStream({
      onEvent: (event) => {
        const kind = event.entity.kind;
        if (kind === "proposal" || event.type.startsWith("proposal.")) {
          void queryClient.invalidateQueries({ queryKey: ["proposals"] });
          void queryClient.invalidateQueries({
            queryKey: ["proposal", event.entity.id],
          });
          return;
        }
        if (!isRelevantActivityEvent(event)) return;
        if (activityTimer.current !== null) return;
        activityTimer.current = window.setTimeout(() => {
          activityTimer.current = null;
          void invalidateTaskQueries(queryClient);
          void queryClient.invalidateQueries({ queryKey: ["subtasks"] });
          void queryClient.invalidateQueries({ queryKey: ["attachments"] });
          void queryClient.invalidateQueries({ queryKey: ["tasks", "ledger"] });
        }, 400);
      },
    });
    return () => {
      handle.close();
      if (activityTimer.current !== null) {
        window.clearTimeout(activityTimer.current);
        activityTimer.current = null;
      }
    };
  }, [hasBootstrapData, queryClient]);

  // Replay the outbox before refreshing bootstrap on reconnect/visibility.
  useEffect(() => {
    let cancelled = false;

    const flush = async () => {
      if (typeof navigator !== "undefined" && !navigator.onLine) return;
      try {
        const result = await replayOutbox();
        if (cancelled) return;
        if (result.stoppedBy === "conflict") {
          announce("Some queued changes need a decision.");
        }
        if (
          result.replayed > 0 ||
          result.stoppedBy === "conflict" ||
          result.stoppedBy === "error"
        ) {
          await invalidateTaskQueries(queryClient);
        }
      } catch {
        // The outbox banner owns the visible failure state.
      }
    };

    const onOnline = () => void flush();
    const onVisible = () => {
      if (document.visibilityState === "visible") void flush();
    };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [queryClient]);

  useEffect(
    () =>
      subscribeConflict((report) => {
        setConflict(report);
        announce(report.title ?? report.message ?? "A change needs your decision.");
      }),
    [],
  );

  useEffect(() => {
    let handled = false;
    const onExpired = () => {
      if (handled) return;
      handled = true;
      void (async () => {
        await endSession({ expired: true });
        void navigate({ to: "/session-expired", replace: true });
      })();
    };
    window.addEventListener("morrow:session-expired", onExpired);
    return () => window.removeEventListener("morrow:session-expired", onExpired);
  }, [navigate]);

  // Track the main scroll container for the capture FAB: passive scroll
  // listener, rAF-throttled into a boolean. Re-syncs when the shell-main
  // mounts (after bootstrap) and on navigation, when the retained <main>
  // may have been clamped to a new scrollTop without a scroll event.
  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    setFabScrollVisible(shouldFabBeVisible(main.scrollTop));
    let raf: number | null = null;
    const onScroll = () => {
      if (raf !== null) return;
      raf = window.requestAnimationFrame(() => {
        raf = null;
        setFabScrollVisible(shouldFabBeVisible(main.scrollTop));
      });
    };
    main.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      main.removeEventListener("scroll", onScroll);
      if (raf !== null) window.cancelAnimationFrame(raf);
    };
  }, [isPending, isError, pathname]);

  const openRail = () => {
    setRailCollapsed(false);
    setOverlayOpen(true);
  };

  // Capture the opener (element + task) before a panel takes over, for the
  // Escape restore in `restorePanelFocusOnEscape`. `captureDialogOpener`
  // reuses the dialog-focus tracking (last outside-dialog focus) so an
  // opener inside a sheet still resolves after Radix moves focus.
  const capturePanelOpener = (taskId: string | null) => {
    panelFocusReturnRef.current = {
      opener: captureDialogOpener(),
      taskId,
    };
  };

  // Two frames: the close state must commit (and unmount a rail/sheet)
  // before probing connectedness, mirroring the drawer-close restore.
  const restorePanelFocusSoon = () => {
    const snapshot = panelFocusReturnRef.current;
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        restorePanelFocusOnEscape(snapshot);
      });
    });
  };

  const closePanel = () => {
    setProposalId(null);
    setSelectedTaskId(null);
    setRailTab("calendar");
    setOverlayOpen(false);
    // A stale `?review=` would reopen an applied or dismissed proposal on the
    // next refresh; closing the panel also clears the deep link through the
    // router so its search state stays in sync.
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      if (url.searchParams.has("review")) {
        url.searchParams.delete("review");
        void navigate({
          href: `${url.pathname}${url.search}${url.hash}`,
          replace: true,
        });
      }
    }
  };

  const closeInspector = () => {
    setSelectedTaskId(null);
    setRailTab(
      previousRailTab.current === "task" ? "calendar" : previousRailTab.current,
    );
  };

  const openCalendar = () => {
    capturePanelOpener(null);
    setProposalId(null);
    setRailTab("calendar");
    openRail();
  };

  const openHermes = () => {
    capturePanelOpener(null);
    setProposalId(null);
    setRailTab("hermes");
    openRail();
    window.requestAnimationFrame(() => {
      window.dispatchEvent(new CustomEvent("morrow:focus-hermes"));
    });
  };

  const openHermesWithPrompt = (prompt: string) => {
    capturePanelOpener(null);
    setProposalId(null);
    setRailTab("hermes");
    openRail();
    window.requestAnimationFrame(() => {
      window.dispatchEvent(
        new CustomEvent("morrow:hermes-prompt", { detail: { prompt } }),
      );
    });
  };

  // Flush a Ctrl/Cmd+J queued during bootstrap: open the pocket once the
  // bootstrap resolves instead of the keypress having been lost. The queue
  // is consumed either way; stale (>10s), member-account, and
  // dialog-already-open flushes are dropped by the predicate.
  useEffect(() => {
    const queuedAt = hermesShortcutQueuedAtRef.current;
    if (!data || queuedAt === null) return;
    hermesShortcutQueuedAtRef.current = null;
    if (
      shouldOpenQueuedHermesShortcut({
        queuedAt,
        now: Date.now(),
        canUseProposals,
        hasBootstrapData: true,
        hasOpenDialog: hasOpenDialog(document),
      })
    ) {
      openHermes();
    }
  }, [canUseProposals, data]);

  // At rail width the inspector is an inline panel (not a dialog),
  // so nothing moves focus into it on open. Defer two frames: the
  // heading mounts with the panel content committed after this
  // state update. Mobile/tablet sheets are Radix dialogs that trap
  // and restore focus themselves, so they are left alone. Arrow-key
  // selection below does not go through `selectTask`/`openInspector`
  // and deliberately keeps its focus on the list.
  const focusInspectorHeadingSoon = () => {
    if (!railDesktop) return;
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => focusInspectorHeading());
    });
  };

  const selectTask = (taskId: string) => {
    capturePanelOpener(taskId);
    if (railTab !== "task") previousRailTab.current = railTab;
    setProposalId(null);
    setSelectedTaskId(taskId);
    setRailTab("task");
    openRail();
    focusInspectorHeadingSoon();
  };

  const openInspector = () => {
    capturePanelOpener(selectedTaskId);
    setProposalId(null);
    setRailTab("task");
    openRail();
    focusInspectorHeadingSoon();
  };

  // Keyboard path: N quick add, Cmd+K palette, Cmd+J Hermes, Cmd+\ sidebar,
  // 1–4 navigation, arrows select, Space complete, Esc closes panels.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // An open menu owns the keyboard — including the Cmd-modified
      // shortcuts below: Radix does not stop propagation, so without
      // this guard they would open the palette/Hermes/sidebar over the
      // still-mounted menu. Escape is unaffected (Radix closes the
      // menu); no other shortcut is needed while a menu is open.
      if (hasOpenMenu(document)) return;
      const key = event.key.toLowerCase();
      const command = event.metaKey || event.ctrlKey;

      if (command && key === "k") {
        const dialogOpen = document.querySelector(
          '[role="dialog"][data-state="open"]',
        );
        if (dialogOpen && !paletteOpen) return;
        event.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }

      if (command && key === "j") {
        event.preventDefault();
        // Open even when Hermes is off: the pocket renders its off
        // state instead of the shortcut silently doing nothing.
        if (shouldOpenHermesWithShortcut({ canUseProposals })) {
          openHermes();
        } else if (shouldQueueHermesShortcut({ hasBootstrapData })) {
          // Bootstrap data is still undefined: queue the stamped intent
          // so the pocket still opens once the data lands (10s expiry in
          // the flush predicate). A loaded member account
          // (`!canUseProposals` with data present) never queues.
          hermesShortcutQueuedAtRef.current = Date.now();
        }
        return;
      }

      if (command && (key === "\\" || event.code === "Backslash")) {
        event.preventDefault();
        if (desktop) setCollapsed((value) => !value);
        else setSidebarOpen((value) => !value);
        return;
      }

      if (document.querySelector('[role="dialog"][data-state="open"]'))
        return;

      if (command && key === "z" && !isEditableTarget(event.target)) {
        event.preventDefault();
        void undoLast();
        return;
      }

      if (command || event.altKey || event.repeat) return;
      if (paletteOpen || captureOpen) return;

      if (key === "escape") {
        // Fallback only: a TaskDetail-internal Escape/edit-cancel handles
        // itself first (stopPropagation, and defaultPrevented for handlers
        // that only cancel without stopping), so this never fights it.
        // Restore focus only when it is still in the closing panel (or on
        // <body>) - never steal a deliberate focus move.
        if (event.defaultPrevented) return;
        const restoreEligible = isPanelEscapeFocusEligible(document);
        if (proposalId) {
          closePanel();
        } else if (railTab === "task" && selectedTaskId) {
          closeInspector();
        } else if (railVisible) {
          if (railDesktop) setRailCollapsed(true);
          else setOverlayOpen(false);
        } else {
          setSidebarOpen(false);
          return;
        }
        if (restoreEligible) restorePanelFocusSoon();
        return;
      }

      if (isEditableTarget(event.target)) return;

      if (key === "n") {
        event.preventDefault();
        focusQuickAdd();
        return;
      }

      if (
        key === "s" &&
        document.querySelector("[data-daily-scratchpad]")
      ) {
        event.preventDefault();
        focusScratchpad();
        return;
      }

      if (key === "1") {
        event.preventDefault();
        void navigate({ to: "/today" });
        return;
      }
      if (key === "2") {
        event.preventDefault();
        void navigate({ to: "/upcoming" });
        return;
      }
      if (key === "3") {
        event.preventDefault();
        void navigate({ to: "/inbox" });
        return;
      }
      if (key === "4") {
        event.preventDefault();
        void navigate({ to: "/lists" });
        return;
      }

      if (key === "arrowdown" || key === "arrowup") {
        if (openTasks.length === 0) return;
        event.preventDefault();
        const currentIndex = selectedTaskId
          ? openTasks.findIndex((task) => task.id === selectedTaskId)
          : -1;
        const delta = key === "arrowdown" ? 1 : -1;
        const nextIndex =
          currentIndex < 0
            ? delta > 0
              ? 0
              : openTasks.length - 1
            : Math.max(0, Math.min(openTasks.length - 1, currentIndex + delta));
        const next = openTasks[nextIndex];
        if (next) {
          // Keep the newly selected row as the Escape fallback; only keep
          // the live opener element when focus is already on that row.
          const activeEl = document.activeElement;
          const activeRowId =
            activeEl instanceof HTMLElement
              ? (activeEl.closest("[data-task-id]")?.getAttribute("data-task-id") ??
                null)
              : null;
          panelFocusReturnRef.current = {
            opener:
              activeRowId === next.id && activeEl instanceof HTMLElement
                ? activeEl
                : null,
            taskId: next.id,
          };
          if (railTab !== "task") previousRailTab.current = railTab;
          setSelectedTaskId(next.id);
          setRailTab("task");
          openRail();
        }
        return;
      }

      if (!keyboardTask) {
        if (key === " " || key === "d" || key === "r" || key === "s") {
          toast("Select a task first", {
            description: "Click a task row to open its details.",
          });
        }
        return;
      }

      if (key === " ") {
        if (isInteractiveTarget(event.target)) return;
        event.preventDefault();
        if (isDoneTask(keyboardTask)) reopen(keyboardTask);
        else if (
          isCompletedOccurrenceToday(keyboardTask, data?.user?.timezone ?? undefined)
        ) {
          reopen(keyboardTask);
        } else complete(keyboardTask);
        return;
      }

      if (key === "d") {
        event.preventDefault();
        focusTaskField(keyboardTask.id, "date");
        return;
      }

      if (key === "r") {
        event.preventDefault();
        focusTaskField(keyboardTask.id, "repeat");
        return;
      }

      if (key === "s") {
        event.preventDefault();
        snooze(keyboardTask, inMinutes(60));
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    canUseProposals,
    captureOpen,
    complete,
    data?.user?.timezone,
    desktop,
    hasBootstrapData,
    hermesSettings.data?.available,
    keyboardTask,
    navigate,
    openTasks,
    paletteOpen,
    proposalId,
    railDesktop,
    railTab,
    railVisible,
    reopen,
    selectedTaskId,
    snooze,
  ]);

  const actions: ShellActions = {
    openCapture: (listId, seed) => {
      setCaptureListId(listId ?? null);
      setCaptureSeed(seed ?? {});
      setCaptureOpen(true);
    },
    openPalette: () => setPaletteOpen(true),
    selectTask,
    closeInspector,
    selectedTaskId,
    activePanel,
    railTab,
    railVisible,
    proposalId,
    openProposal: (id) => {
      capturePanelOpener(null);
      setProposalId(id);
      openRail();
    },
    openHermes,
    openHermesWithPrompt,
    openCalendar,
    openInspector,
    closeRail: () => {
      if (railDesktop) setRailCollapsed(true);
      else setOverlayOpen(false);
    },
    closePanel,
    toggleRail: () => {
      if (railDesktop) setRailCollapsed((value) => !value);
      else setOverlayOpen((value) => !value);
    },
    sidebarCollapsed: collapsed,
    sidebarOpen,
    toggleSidebar: () => setCollapsed((value) => !value),
    openSidebar: () => setSidebarOpen(true),
  };

  if (isPending && !data) return <ShellSkeleton />;

  if (isError && !data) {
    return (
      <BootstrapFailure
        error={error}
        onRetry={() => void refetch()}
        isRetrying={isFetching}
      />
    );
  }

  const panelOpen = Boolean(proposalId) || railVisible;
  const panelTitle = panelOpen ? PANEL_TITLES[activePanel] : undefined;
  // /calendar redirects to /upcoming?view=month (v1.1); keep the FAB hidden
  // on that month view, as it was on the old /calendar route.
  const isCalendarMonthView = isCalendarMonthViewPath(pathname, searchStr);
  // Capture FAB visibility (rendered below). When it is on screen the
  // fixed FAB overlays the bottom-right of the scroll area, so <main>
  // gets bottom padding on mobile to let end-of-scroll content clear
  // the FAB zone; routes where the FAB is hidden are unchanged.
  const fabVisible = !(
    pathname.startsWith("/tasks/") ||
    pathname === "/settings" ||
    pathname === "/install" ||
    pathname === "/trash" ||
    pathname === "/proposals" ||
    pathname.startsWith("/proposal/") ||
    isCalendarMonthView ||
    // Hidden behind the mobile BottomSheet / tablet SlideOver (both
    // driven by `panelOpen`) while the contextual panel is open.
    panelOpen
  );

  // TaskDetail and ProposalReviewPanel render their own close ×; omit the
  // host header close button for those overlays to avoid a duplicate, but
  // keep it for Calendar, Hermes, and the empty inspector so mobile/tablet
  // users always have a reachable way out.
  const panelOwnsClose =
    activePanel === "proposal" ||
    (activePanel === "task" && selectedTask !== null);

  const railContent = (
    <ContextualPanelHost
      tasks={tasks}
      lists={lists}
      variant="rail"
      showClose={!panelOwnsClose}
    />
  );

  return (
    <ShellActionsProvider value={actions}>
      <TaskEditDraftProvider
        drafts={taskEditDrafts}
        onDraftChange={handleTaskEditDraftChange}
      >
      <a href="#main" className="skip-link">
        Skip to content
      </a>

      <Announcer />

      <div className="safe-x flex h-[100dvh] overflow-hidden bg-canvas">
        {desktop ? (
          <Sidebar
            collapsed={collapsed}
            onToggle={() => setCollapsed((value) => !value)}
          />
        ) : null}

        <div className="flex min-w-0 flex-1 flex-col">
          <TopBar />
          <OfflineBanner />

          <div className="relative flex min-h-0 flex-1">
            <main
              id="main"
              ref={mainRef}
              tabIndex={-1}
              // Belt-and-suspenders with the modal Dialog's focus/pointer
              // trap: background content is inert while the nav drawer is
              // open. TopBar (outside <main>) stays live so the opener can
              // reclaim focus on close.
              inert={sidebarOpen ? true : undefined}
              className={cn(
                "desk-canvas min-w-0 flex-1 overflow-y-auto focus:outline-none",
                fabVisible && "pb-28 md:pb-0",
              )}
            >
              <Outlet />
            </main>

            {railDesktop && !railCollapsed ? (
              <aside
                className="flex w-[360px] shrink-0 flex-col overflow-hidden border-l border-hairline bg-surface"
                aria-label="Contextual panel"
              >
                <ContextualPanelHost
                  tasks={tasks}
                  lists={lists}
                  variant="rail"
                  showClose={false}
                />
              </aside>
            ) : null}
          </div>

          <MobileTabs />
        </div>
      </div>

      {!desktop ? (
        <SlideOver
          open={sidebarOpen}
          onOpenChange={setSidebarOpen}
          title="Navigation"
          side="left"
          hideHeader
          id="primary-navigation-drawer"
        >
          <Sidebar
            collapsed={false}
            overlay
            onToggle={() => setSidebarOpen(false)}
          />
        </SlideOver>
      ) : null}

      {!railDesktop && !mobile ? (
        <SlideOver
          open={panelOpen}
          onOpenChange={(open) => {
            if (!open) closePanel();
          }}
          title={panelTitle ?? "Overview"}
          side="right"
          hideHeader
        >
          {railContent}
        </SlideOver>
      ) : null}

      {mobile ? (
        <BottomSheet
          open={panelOpen}
          onOpenChange={(open) => {
            if (!open) closePanel();
          }}
          title={panelTitle ?? "Details"}
          hideHeader
        >
          <ContextualPanelHost
            tasks={tasks}
            lists={lists}
            variant="sheet"
            showClose={!panelOwnsClose}
          />
        </BottomSheet>
      ) : null}

      {fabVisible ? <CaptureFab visible={fabScrollVisible} /> : null}

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />

      <CaptureSheet
        open={captureOpen}
        onOpenChange={setCaptureOpen}
        initialListId={captureListId}
        initialDate={captureSeed.date}
        initialTitle={captureSeed.title}
      />

      <ConflictDialog report={conflict} onClose={() => setConflict(null)} />
      </TaskEditDraftProvider>
    </ShellActionsProvider>
  );
}
