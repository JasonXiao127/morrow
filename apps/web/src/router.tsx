import { useEffect } from "react";
import { Outlet, createRootRouteWithContext, createRoute, createRouter, redirect, useNavigate } from "@tanstack/react-router";
import * as Tooltip from "@radix-ui/react-tooltip";
import type { QueryClient } from "@tanstack/react-query";
import { Toaster, toast } from "sonner";
import { ApiError } from "@/api";
import { App, ShellSkeleton } from "@/App";
import { ErrorPage, NotFoundPage } from "@/pages/ErrorPages";
import { DayPage } from "@/pages/DayPage";
import { InboxPage } from "@/pages/InboxPage";
import { InstallPage } from "@/pages/InstallPage";
import { ListPage } from "@/pages/ListPage";
import { ListsPage } from "@/pages/ListsPage";
import { LoginPage } from "@/pages/LoginPage";
import { ProposalPage } from "@/pages/ProposalPage";
import { ProposalsPage } from "@/pages/ProposalsPage";
import { RecentlyDeletedPage } from "@/pages/RecentlyDeletedPage";
import { SessionExpiredPage } from "@/pages/SessionExpiredPage";
import { SettingsPage } from "@/pages/SettingsPage";
import { TagPage } from "@/pages/TagPage";
import { SetupPage } from "@/pages/SetupPage";
import { TaskDetailPage } from "@/pages/TaskDetailPage";
import { TodayPage } from "@/pages/TodayPage";
import { UpcomingPage } from "@/pages/UpcomingPage";
import {
  bootstrapQueryOptions,
  queryClient,
  queryKeys,
  setupStatusQueryOptions,
} from "@/lib/query";
import { replayOutboxBeforeBootstrap } from "@/lib/outbox";
import { waitForQueryCacheRestore } from "@/lib/query-persistence";
import { applyServiceWorkerUpdate, onServiceWorkerUpdate } from "@/lib/pwa";
import { endSession, hasExplicitSignOut } from "@/lib/session";
import { useTheme } from "@/lib/theme";
import {
  DIALOG_TOAST_TOP_VAR,
  syncMobileDialogToastOffset,
} from "@/lib/mobileToastOffset";

export interface RouterContext {
  queryClient: QueryClient;
}

/** Max time the pre-bootstrap replay may pend before bootstrap proceeds. */
export const BOOTSTRAP_REPLAY_TIMEOUT_MS = 4_000;

function RootComponent() {
  const { resolved } = useTheme();

  // Prompt-based service worker update; never blind skipWaiting. Mounted at
  // the root so setup, login, and session-expired screens can also escape a
  // stale cached shell.
  useEffect(
    () =>
      onServiceWorkerUpdate(() => {
        toast("A new version of Morrow is ready.", {
          duration: Number.POSITIVE_INFINITY,
          action: {
            label: "Reload",
            onClick: () => {
              void applyServiceWorkerUpdate();
            },
          },
        });
      }),
    [],
  );

  // Keep mobile toasts clear of an open dialog/sheet header and close
  // button. Dialogs are portaled and can resize/rearrange with keyboard or
  // content changes, so re-measure on DOM mutations and viewport changes.
  useEffect(() => {
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        syncMobileDialogToastOffset();
      });
    };
    syncMobileDialogToastOffset();
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state"],
    });
    window.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule);
    document.addEventListener("animationend", schedule, true);
    document.addEventListener("transitionend", schedule, true);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule);
      document.removeEventListener("animationend", schedule, true);
      document.removeEventListener("transitionend", schedule, true);
      document.documentElement.style.removeProperty(DIALOG_TOAST_TOP_VAR);
    };
  }, []);

  return (
    <Tooltip.Provider delayDuration={350}>
      <Outlet />
      <Toaster
        theme={resolved}
        position="bottom-right"
        closeButton
        // Stacked toasts collapse behind the front one; on touch there is no
        // hover to expand them, which made an older toast's Undo unreachable.
        expand
        toastOptions={{
          duration: 5_000,
        }}
      />
    </Tooltip.Provider>
  );
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: RootComponent,
  errorComponent: ({ error }) => <ErrorPage error={error} />,
  notFoundComponent: NotFoundPage,
});

/** null means the probe failed; callers fall back to the previous behaviour. */
async function setupRequired(
  context: RouterContext,
): Promise<boolean | null> {
  try {
    const status = await context.queryClient.ensureQueryData(
      setupStatusQueryOptions,
    );
    return status.setupRequired;
  } catch {
    return null;
  }
}

const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/setup",
  beforeLoad: async ({ context }) => {
    if ((await setupRequired(context)) === false) {
      throw redirect({ to: "/login", replace: true });
    }
  },
  component: SetupPage,
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  validateSearch: (
    search: Record<string, unknown>,
  ): { next?: string } => ({
    next: typeof search["next"] === "string" ? search["next"] : undefined,
  }),
  beforeLoad: async ({ context }) => {
    if ((await setupRequired(context)) === true) {
      throw redirect({ to: "/setup", replace: true });
    }
  },
  component: LoginPage,
});

const sessionExpiredRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/session-expired",
  beforeLoad: async ({ context }) => {
    if ((await setupRequired(context)) === true) {
      throw redirect({ to: "/setup", replace: true });
    }
  },
  component: SessionExpiredPage,
});

/**
 * `/logout` is a convenience deep link (and the URL QA tools reach for). The
 * account menu remains the primary action; this route performs the same
 * session purge and lands on sign-in instead of the SPA not-found page.
 */
function LogoutRouteComponent() {
  const navigate = useNavigate();
  useEffect(() => {
    let active = true;
    void endSession().finally(() => {
      if (active) void navigate({ to: "/login", replace: true });
    });
    return () => {
      active = false;
    };
  }, [navigate]);
  return (
    <div
      className="flex min-h-40 items-center justify-center px-4 py-16 text-13 text-muted"
      role="status"
    >
      Signing out…
    </div>
  );
}

const logoutRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/logout",
  component: LogoutRouteComponent,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: async ({ context, location }) => {
    const required = await setupRequired(context);
    const review = new URLSearchParams(location.searchStr).get("review");
    throw redirect({
      to: required === true ? "/setup" : "/today",
      ...(review && required !== true ? { search: { review } } : {}),
      replace: true,
    });
  },
});

const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "_app",
  component: App,
  pendingComponent: ShellSkeleton,
  beforeLoad: async ({ context }) => {
    // An explicit sign-out on this browser (including one performed offline
    // whose server logout could not complete) must stay signed out until a
    // fresh successful login replaces the cookie and clears this marker.
    if (
      typeof hasExplicitSignOut === "function" &&
      hasExplicitSignOut()
    ) {
      throw redirect({ to: "/login", replace: true });
    }
    // Persisted bootstrap lives in IndexedDB and is restored by a provider
    // effect. Wait for that restore before `ensureQueryData` can decide the
    // query is empty and fetch (which is guaranteed to fail on a cold offline
    // launch).
    await waitForQueryCacheRestore();
    // Replay unacked offline operations BEFORE bootstrap can replace the
    // cached snapshot (plan §7). A failure here must not block login; the
    // outbox banner keeps the queued work visible.
    let workspaceReset = false;
    try {
      // Blocked-open escape: a stale tab holding an older IndexedDB version
      // can pend the replay forever (its connection never closes). Race the
      // replay against a timeout and proceed to bootstrap on timeout — the
      // queued ops remain and the background replay continues under the
      // morrow-outbox WebLock; the shell must never pend forever on IDB.
      const replay = await Promise.race([
        replayOutboxBeforeBootstrap(),
        new Promise<null>((resolve) => {
          setTimeout(() => resolve(null), BOOTSTRAP_REPLAY_TIMEOUT_MS);
        }),
      ]);
      if (replay === null) {
        console.warn(
          "[morrow] timed out waiting for outbox replay before bootstrap; proceeding (queued changes remain and background sync continues)",
        );
      } else {
        workspaceReset = replay.workspaceReset === true;
      }
    } catch {
      // IndexedDB/Lock failures fall through to bootstrap.
    }
    if (workspaceReset) {
      // The persisted snapshot belonged to a previous owner or a pre-restore
      // workspace; never paint it over the freshly fetched data.
      context.queryClient.clear();
    }
    try {
      await context.queryClient.ensureQueryData(bootstrapQueryOptions);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        await endSession({ expired: true });
        context.queryClient.removeQueries({ queryKey: queryKeys.bootstrap });
        // A cold visit without a session is a sign-in, not an expiry story.
        // The mounted shell still routes real expiries to /session-expired
        // through the morrow:session-expired event.
        const required = await setupRequired(context);
        throw redirect({
          to: required === true ? "/setup" : "/login",
          replace: true,
        });
      }
      // Network/5xx: let the shell render its honest connection state so the
      // retry button and persisted cache can do their job.
    }
  },
});

const todayRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/today",
  validateSearch: (
    search: Record<string, unknown>,
  ): { review?: string } => ({
    review: typeof search["review"] === "string" ? search["review"] : undefined,
  }),
  component: TodayPage,
});

const upcomingRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/upcoming",
  validateSearch: (
    search: Record<string, unknown>,
  ): { view?: "list" | "month"; date?: string } => ({
    view:
      search["view"] === "month"
        ? "month"
        : search["view"] === "list"
          ? "list"
          : undefined,
    date: typeof search["date"] === "string" ? search["date"] : undefined,
  }),
  component: UpcomingPage,
});

const inboxRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/inbox",
  component: InboxPage,
});

const dayRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/day/$date",
  component: DayPage,
});

/** v1.1 merges the calendar into Upcoming's Month mode. */
const calendarRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/calendar",
  beforeLoad: () => {
    throw redirect({
      to: "/upcoming",
      search: { view: "month" },
      replace: true,
    });
  },
});

const listsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/lists",
  component: ListsPage,
});

const listRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/lists/$listId",
  component: ListPage,
});

const taskRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/tasks/$taskId",
  component: TaskDetailPage,
});

const tagRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/tags/$tagId",
  component: function TagRoute() {
    const { tagId } = tagRoute.useParams();
    return <TagPage tagId={tagId} />;
  },
});

const proposalsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/proposals",
  validateSearch: (
    search: Record<string, unknown>,
  ): { plan?: string } => ({
    plan: typeof search["plan"] === "string" ? search["plan"] : undefined,
  }),
  component: ProposalsPage,
});

// Old chat links keep working (ADR-02): the inbox is the only conversation
// surface left, and Hermes sends /proposal/:id links directly.
const assistantRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/assistant",
  beforeLoad: () => {
    throw redirect({ to: "/proposals", replace: true });
  },
});

const proposalRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/proposal/$proposalId",
  component: ProposalPage,
});

const settingsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/settings",
  validateSearch: (
    search: Record<string, unknown>,
  ): { section?: string } => ({
    section:
      typeof search["section"] === "string" ? search["section"] : undefined,
  }),
  component: SettingsPage,
});

const trashRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/trash",
  component: RecentlyDeletedPage,
});

const installRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/install",
  component: InstallPage,
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  setupRoute,
  loginRoute,
  sessionExpiredRoute,
  logoutRoute,
  appRoute.addChildren([
    todayRoute,
    upcomingRoute,
    inboxRoute,
    dayRoute,
    calendarRoute,
    listsRoute,
    listRoute,
    taskRoute,
    tagRoute,
    proposalsRoute,
    assistantRoute,
    proposalRoute,
    settingsRoute,
    trashRoute,
    installRoute,
  ]),
]);

export const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: "intent",
  defaultPreloadStaleTime: 15_000,
  scrollRestoration: true,
  defaultErrorComponent: ({ error }) => <ErrorPage error={error} />,
  defaultNotFoundComponent: NotFoundPage,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
