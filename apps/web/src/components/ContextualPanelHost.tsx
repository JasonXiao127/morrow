import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { Task, TaskList } from "@/api";
import {
  CalendarDays,
  PanelRight,
  PanelRightClose,
  Sparkles,
} from "lucide-react";
import { canUseMcpProposals } from "@/lib/mcp";
import { useAppData, useTaskDetail } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { useShell, type RailTab } from "./shell-context";
import { CalendarPanel } from "./CalendarPanel";
import { HermesPocketBar } from "./HermesPocketBar";
import { ProposalReviewPanel } from "./ProposalReviewPanel";
import { TaskDetail } from "./TaskDetail";
import { TaskListSkeleton } from "./TaskListStates";

const TABS = [
  { id: "calendar", label: "Calendar", icon: CalendarDays },
  { id: "hermes", label: "Hermes", icon: Sparkles },
  { id: "task", label: "Inspector", icon: PanelRight },
] as const;

/**
 * APG tabs navigation index for ArrowLeft/Right/Home/End (wrapping), or
 * null for keys that do not move tab focus. Arrows move FOCUS only -
 * activation is manual (Enter/Space), because activating steals focus
 * into the panel (Hermes composer, inspector heading).
 */
export function nextRailTabIndex(
  currentIndex: number,
  key: string,
  count: number,
): number | null {
  if (count <= 0) return null;
  if (key === "ArrowRight") return (currentIndex + 1) % count;
  if (key === "ArrowLeft") return (currentIndex + count - 1) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

export function isRailTabActivationKey(key: string): boolean {
  return key === "Enter" || key === " ";
}

function EmptyInspector() {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
      <PanelRight className="h-5 w-5 text-faint" aria-hidden="true" />
      <p className="text-13 font-medium text-ink-soft">No reminder selected.</p>
      <p className="text-12 leading-relaxed text-muted">
        Click any row to edit its title, schedule, list, and note here.
      </p>
    </div>
  );
}

/**
 * One full-height right panel switched by a compact tab header. Proposal
 * review temporarily overrides the selected tab; the previous tab returns
 * when it closes. Nothing is vertically stacked any more.
 */
export function ContextualPanelHost({
  tasks,
  lists,
  variant = "rail",
  showClose = true,
}: {
  tasks: Task[];
  lists: TaskList[];
  variant?: "rail" | "sheet";
  /** When false, the host header omits its collapse/close button (desktop
   * inline rail, where the TopBar owns the single panel toggle). */
  showClose?: boolean;
}) {
  const shell = useShell();
  // Keying the pocket by account (below) remounts it on a user switch, so
  // one account's ephemeral Hermes thread can never bleed into another's —
  // the server thread is stateless, this client state is the only copy.
  const { user, bootstrap } = useAppData();
  // Same gate as the pocket itself and Ctrl+J: accounts that may not use
  // proposals get no Hermes tab (the pocket would render nothing for
  // them, leaving a blank tabpanel behind a tab they cannot use).
  const canUseHermes = canUseMcpProposals(bootstrap, user);
  const visibleTabs = TABS.filter(
    (tab) => tab.id !== "hermes" || canUseHermes,
  );
  // A stale hermes selection (e.g. after an account switch) falls back to
  // the calendar panel instead of an empty Hermes tabpanel.
  const effectivePanel =
    shell.activePanel === "hermes" && !canUseHermes
      ? "calendar"
      : shell.activePanel;
  const detail = useTaskDetail(
    effectivePanel === "task" ? shell.selectedTaskId : null,
  );
  const proposalActive = shell.activePanel === "proposal" && shell.proposalId;

  // Roving tabindex: exactly one tab is in the tab order. It follows the
  // SELECTED tab on external activation, but follows FOCUS while arrowing
  // (manual activation), so `aria-selected` and the tab stop diverge until
  // Enter/Space activates the focused tab.
  const [focusedTabId, setFocusedTabId] = useState<RailTab>(shell.railTab);
  useEffect(() => {
    setFocusedTabId(shell.railTab);
  }, [shell.railTab]);
  // The single tab stop: the focused tab when it is rendered, else the
  // selected (effective) panel's tab, else the first visible tab.
  const rovingTabId = visibleTabs.some((tab) => tab.id === focusedTabId)
    ? focusedTabId
    : visibleTabs.some((tab) => tab.id === effectivePanel)
      ? (effectivePanel as RailTab)
      : visibleTabs[0]!.id;
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const activateTab = (tabId: RailTab) => {
    if (tabId === "calendar") shell.openCalendar();
    else if (tabId === "hermes") shell.openHermes();
    else shell.openInspector();
  };

  const onTabKeyDown = (event: KeyboardEvent, index: number) => {
    const tab = visibleTabs[index];
    if (!tab) return;
    if (isRailTabActivationKey(event.key)) {
      // preventDefault also suppresses the native button click, so the
      // tab activates exactly once.
      event.preventDefault();
      setFocusedTabId(tab.id);
      activateTab(tab.id);
      return;
    }
    const nextIndex = nextRailTabIndex(index, event.key, visibleTabs.length);
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = visibleTabs[nextIndex];
    if (!nextTab) return;
    setFocusedTabId(nextTab.id);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      <div className="flex h-12 shrink-0 items-center gap-0.5 border-b border-hairline px-1.5">
        <div
          role="tablist"
          aria-label="Right sidebar"
          className="flex min-w-0 flex-1 items-center gap-0.5"
        >
          {visibleTabs.map((tab, index) => {
            const Icon = tab.icon;
            const active = !proposalActive && effectivePanel === tab.id;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[index] = el;
                }}
                id={`rail-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={active}
                // Only the active tab owns a mounted tabpanel; inactive
                // tabs (and every tab during a proposal override) omit
                // aria-controls instead of pointing at an unmounted panel.
                aria-controls={active ? `rail-panel-${tab.id}` : undefined}
                tabIndex={rovingTabId === tab.id ? 0 : -1}
                onKeyDown={(event) => onTabKeyDown(event, index)}
                className={cn(
                  "rail-tab-btn inline-flex min-h-9 items-center gap-1.5 rounded-md px-2 text-12 transition-colors",
                  active
                    ? "bg-selection font-medium text-ink"
                    : "text-muted hover:bg-selection/60 hover:text-ink-soft",
                )}
                onClick={() => {
                  setFocusedTabId(tab.id);
                  activateTab(tab.id);
                }}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                {tab.label}
              </button>
            );
          })}
        </div>
        {showClose ? (
          <button
            type="button"
            className="icon-btn touch-icon-44 h-9 w-9 shrink-0"
            aria-label="Collapse right sidebar"
            title="Collapse panel"
            onClick={shell.closeRail}
          >
            <PanelRightClose className="h-4 w-4" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {proposalActive ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline bg-accent-soft/40 px-3 py-1.5 text-12">
          <span className="font-medium text-accent">Reviewing proposal</span>
          <span className="text-faint">Returns to tab on close</span>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {proposalActive ? (
          <div id="rail-panel-proposal" className="flex min-h-0 flex-1 flex-col">
            <ProposalReviewPanel
              proposalId={shell.proposalId as string}
              onClose={shell.closePanel}
            />
          </div>
        ) : effectivePanel === "task" ? (
          <div
            id="rail-panel-task"
            role="tabpanel"
            aria-labelledby="rail-tab-task"
            className="flex min-h-0 flex-1 flex-col"
          >
            {shell.selectedTaskId ? (
              (() => {
                const task =
                  detail.data ??
                  tasks.find((item) => item.id === shell.selectedTaskId);
                if (!task) {
                  return (
                    <div className="px-3 py-4">
                      <TaskListSkeleton rows={3} />
                    </div>
                  );
                }
                return (
                  <TaskDetail
                    task={task}
                    lists={lists}
                    onClose={
                      variant === "sheet" ? shell.closePanel : shell.closeInspector
                    }
                  />
                );
              })()
            ) : (
              <EmptyInspector />
            )}
          </div>
        ) : effectivePanel === "hermes" ? (
          <div
            id="rail-panel-hermes"
            role="tabpanel"
            aria-labelledby="rail-tab-hermes"
            className="flex min-h-0 flex-1 flex-col"
          >
            <HermesPocketBar key={user?.id ?? "anonymous"} variant={variant} />
          </div>
        ) : (
          <div
            id="rail-panel-calendar"
            role="tabpanel"
            aria-labelledby="rail-tab-calendar"
            className="flex min-h-0 flex-1 flex-col"
          >
            <CalendarPanel tasks={tasks} />
          </div>
        )}
      </div>
    </div>
  );
}
