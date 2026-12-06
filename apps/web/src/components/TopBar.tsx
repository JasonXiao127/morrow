import type { ReactNode } from "react";
import {
  CalendarDays,
  ClipboardCheck,
  Menu,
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

function RailTrigger({
  active,
  label,
  title,
  onClick,
  children,
}: {
  active: boolean;
  label: string;
  title: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={cn("icon-btn", active && "text-accent")}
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
    toggleSidebar,
    selectedTaskId,
  } = useShell();
  const { data: bootstrap } = useBootstrapQuery();
  const canUseProposals = canUseMcpProposals(bootstrap);
  const { data: hermesSettings } = useHermesSettings(canUseProposals);
  const pending = usePendingProposals(canUseProposals);
  const firstPending = pending.data?.proposals[0] ?? null;
  const navigate = useNavigate();
  const push = usePushStatus();
  const notificationsNeedAttention =
    !push.loading &&
    push.supported &&
    push.secureContext &&
    !(push.permission === "granted" && push.subscribed);
  const hermesAvailable = canUseProposals && hermesSettings?.available;

  return (
    <header className="safe-top flex min-h-14 shrink-0 items-center gap-1 border-b border-hairline bg-canvas px-2 md:gap-3 md:px-5">
      <button
        type="button"
        className="icon-btn min-[1180px]:hidden"
        aria-label="Open navigation"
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
        <span className="serif text-17 leading-none">Morrow</span>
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
            className="icon-btn relative"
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
        >
          <CalendarDays className="h-[18px] w-[18px]" aria-hidden="true" />
        </RailTrigger>
        {hermesAvailable ? (
          <RailTrigger
            active={railVisible && railTab === "hermes"}
            label="Ask Hermes"
            title="Ask Hermes (⌘J)"
            onClick={openHermes}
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
        >
          <PanelRight className="h-[18px] w-[18px]" aria-hidden="true" />
        </RailTrigger>

        <ActivityPopover />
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
