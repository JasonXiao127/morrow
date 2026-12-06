import type { Task, TaskList } from "@/api";
import {
  CalendarDays,
  PanelRight,
  PanelRightClose,
  Sparkles,
} from "lucide-react";
import { useTaskDetail } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { useShell } from "./shell-context";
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
}: {
  tasks: Task[];
  lists: TaskList[];
  variant?: "rail" | "sheet";
}) {
  const shell = useShell();
  const detail = useTaskDetail(
    shell.activePanel === "task" ? shell.selectedTaskId : null,
  );
  const proposalActive = shell.activePanel === "proposal" && shell.proposalId;

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      <div className="flex h-12 shrink-0 items-center gap-0.5 border-b border-hairline px-1.5">
        <div
          role="tablist"
          aria-label="Right sidebar"
          className="flex min-w-0 flex-1 items-center gap-0.5"
        >
          {TABS.map((tab) => {
            const Icon = tab.icon;
            const active = !proposalActive && shell.railTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={`rail-panel-${tab.id}`}
                className={cn(
                  "inline-flex min-h-9 items-center gap-1.5 rounded-md px-2 text-12 transition-colors",
                  active
                    ? "bg-selection font-medium text-ink"
                    : "text-muted hover:bg-selection/60 hover:text-ink-soft",
                )}
                onClick={() => {
                  if (tab.id === "calendar") shell.openCalendar();
                  else if (tab.id === "hermes") shell.openHermes();
                  else shell.openInspector();
                }}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                {tab.label}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="icon-btn h-9 w-9 shrink-0"
          aria-label="Collapse right sidebar"
          title="Collapse panel"
          onClick={shell.closeRail}
        >
          <PanelRightClose className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {proposalActive ? (
          <div id="rail-panel-proposal" className="flex min-h-0 flex-1 flex-col">
            <ProposalReviewPanel
              proposalId={shell.proposalId as string}
              onClose={shell.closePanel}
            />
          </div>
        ) : shell.activePanel === "task" ? (
          <div id="rail-panel-task" className="flex min-h-0 flex-1 flex-col">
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
                    onClose={shell.closeInspector}
                  />
                );
              })()
            ) : (
              <EmptyInspector />
            )}
          </div>
        ) : shell.activePanel === "hermes" ? (
          <div id="rail-panel-hermes" className="flex min-h-0 flex-1 flex-col">
            <HermesPocketBar variant={variant} />
          </div>
        ) : (
          <div id="rail-panel-calendar" className="flex min-h-0 flex-1 flex-col">
            <CalendarPanel tasks={tasks} />
          </div>
        )}
      </div>
    </div>
  );
}
