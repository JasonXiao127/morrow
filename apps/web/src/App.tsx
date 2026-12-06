import { useEffect, useRef, useState } from "react";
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
import { MobileTabs, CaptureFab } from "@/components/MobileTabs";
import { OfflineBanner } from "@/components/OfflineBanner";
import { Sidebar } from "@/components/Sidebar";
import { SlideOver } from "@/components/SlideOver";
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
import { connectActivityStream } from "@/lib/events";
import { isCompletedOccurrenceToday, isDoneTask, isOpenTask, sortTasks } from "@/lib/format";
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
import { isEditableTarget, isInteractiveTarget } from "@/lib/utils";

export function ShellSkeleton() {
  return (
    <div
      className="flex h-[100dvh] overflow-hidden bg-canvas"
      aria-busy="true"
      aria-live="polite"
    >
      <div className="hidden w-[236px] shrink-0 border-r border-hairline bg-surface p-4 md:block">
        <div className="skeleton h-8 w-32" />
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
        <div className="flex h-14 items-center border-b border-hairline px-5">
          <div className="skeleton h-9 w-64" />
        </div>
        <div className="mx-auto w-full max-w-3xl px-4 py-8 md:px-8">
          <div className="skeleton h-4 w-44" />
          <div className="skeleton mt-4 h-9 w-72" />
          <div className="skeleton mt-3 h-4 w-56" />
          <div className="skeleton mt-8 h-12 w-full" />
          <div className="mt-8 space-y-2">
            <div className="skeleton h-14 w-full" />
            <div className="skeleton h-14 w-full" />
            <div className="skeleton h-14 w-full" />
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
    <main className="safe-top flex min-h-[100dvh] items-center justify-center bg-canvas px-6 py-12">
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
  const [conflict, setConflict] = useState<ConflictReport | null>(null);
  const canUseProposals = canUseMcpProposals(data, data?.user);
  const hermesSettings = useHermesSettings(canUseProposals);
  const activePanel = resolvePanelKind(proposalId, railTab, selectedTaskId);
  const railVisible = railDesktop ? !railCollapsed : overlayOpen;
  const previousRailTab = useRef<RailTab>("calendar");
  const previousPath = useRef(pathname);
  const previousSearch = useRef(searchStr);

  const tasks = data?.tasks ?? [];
  const lists = data?.lists ?? [];
  const openTasks = tasks.filter(isOpenTask).sort(sortTasks);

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
        const relevant =
          kind === "task" ||
          kind === "list" ||
          kind === "subtask" ||
          kind === "attachment" ||
          kind === "delivery" ||
          kind === "tag" ||
          event.type.startsWith("task.") ||
          event.type.startsWith("list.") ||
          event.type.startsWith("subtask.") ||
          event.type.startsWith("attachment.") ||
          event.type.startsWith("delivery.") ||
          event.type.startsWith("tag.");
        if (!relevant) return;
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

  const openRail = () => {
    setRailCollapsed(false);
    setOverlayOpen(true);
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
    setProposalId(null);
    setRailTab("calendar");
    openRail();
  };

  const openHermes = () => {
    setProposalId(null);
    setRailTab("hermes");
    openRail();
    window.requestAnimationFrame(() => {
      window.dispatchEvent(new CustomEvent("morrow:focus-hermes"));
    });
  };

  const openHermesWithPrompt = (prompt: string) => {
    setProposalId(null);
    setRailTab("hermes");
    openRail();
    window.requestAnimationFrame(() => {
      window.dispatchEvent(
        new CustomEvent("morrow:hermes-prompt", { detail: { prompt } }),
      );
    });
  };

  const selectTask = (taskId: string) => {
    if (railTab !== "task") previousRailTab.current = railTab;
    setProposalId(null);
    setSelectedTaskId(taskId);
    setRailTab("task");
    openRail();
  };

  const openInspector = () => {
    setProposalId(null);
    setRailTab("task");
    openRail();
  };

  // Keyboard path: N quick add, Cmd+K palette, Cmd+J Hermes, Cmd+\ sidebar,
  // 1–4 navigation, arrows select, Space complete, Esc closes panels.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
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
        if (canUseProposals && hermesSettings.data?.available) openHermes();
        return;
      }

      if (command && (key === "\\" || event.code === "Backslash")) {
        event.preventDefault();
        if (desktop) setCollapsed((value) => !value);
        else setSidebarOpen((value) => !value);
        return;
      }

      if (document.querySelector('[role="dialog"][data-state="open"]')) return;

      if (command && key === "z" && !isEditableTarget(event.target)) {
        event.preventDefault();
        void undoLast();
        return;
      }

      if (command || event.altKey || event.repeat) return;
      if (paletteOpen || captureOpen) return;

      if (key === "escape") {
        if (proposalId) {
          closePanel();
          return;
        }
        if (railTab === "task" && selectedTaskId) {
          closeInspector();
          return;
        }
        if (railVisible) {
          if (railDesktop) setRailCollapsed(true);
          else setOverlayOpen(false);
          return;
        }
        setSidebarOpen(false);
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

  const railContent = (
    <ContextualPanelHost tasks={tasks} lists={lists} variant="rail" />
  );

  return (
    <ShellActionsProvider value={actions}>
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
              tabIndex={-1}
              className="min-w-0 flex-1 overflow-y-auto focus:outline-none"
            >
              <Outlet />
            </main>

            {railDesktop && !railCollapsed ? (
              <aside
                className="flex w-[360px] shrink-0 flex-col overflow-hidden border-l border-hairline bg-surface"
                aria-label="Contextual panel"
              >
                {railContent}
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
        >
          <ContextualPanelHost tasks={tasks} lists={lists} variant="sheet" />
        </BottomSheet>
      ) : null}

      {pathname.startsWith("/tasks/") || pathname === "/settings" ? null : (
        <CaptureFab />
      )}

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />

      <CaptureSheet
        open={captureOpen}
        onOpenChange={setCaptureOpen}
        initialListId={captureListId}
        initialDate={captureSeed.date}
        initialTitle={captureSeed.title}
      />

      <ConflictDialog report={conflict} onClose={() => setConflict(null)} />
    </ShellActionsProvider>
  );
}
