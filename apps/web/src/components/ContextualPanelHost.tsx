import type { Task, TaskList } from "@/api";
import { Sparkles } from "lucide-react";
import { useTaskDetail } from "@/lib/queries";
import { useShell } from "./shell-context";
import { DefaultUtilityRail } from "./DefaultUtilityRail";
import { HermesPocketBar } from "./HermesPocketBar";
import { ProposalReviewPanel } from "./ProposalReviewPanel";
import { TaskDetail } from "./TaskDetail";
import { TaskListSkeleton } from "./TaskListStates";

/**
 * Right-rail / bottom-sheet priority state machine:
 * proposal_review -> hermes_pocket -> task_inspector -> default.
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

  if (shell.activePanel === "proposal" && shell.proposalId) {
    return (
      <ProposalReviewPanel
        proposalId={shell.proposalId}
        onClose={shell.closePanel}
      />
    );
  }

  if (shell.activePanel === "task" && shell.selectedTaskId) {
    const task = detail.data ?? tasks.find((item) => item.id === shell.selectedTaskId);
    if (!task) {
      return (
        <div className="px-3 py-4">
          <TaskListSkeleton rows={3} />
        </div>
      );
    }
    return <TaskDetail task={task} lists={lists} onClose={shell.closePanel} />;
  }

  if (shell.activePanel === "hermes") {
    if (variant === "sheet") return <HermesPocketBar />;
    return (
      <div className="space-y-4 px-4 py-5">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-accent" aria-hidden="true" />
          <h2 className="serif text-22 text-ink">Hermes</h2>
        </div>
        <p className="text-13 leading-relaxed text-muted">
          Ask for a plan or a summary. Answers stream live with the current
          step and elapsed time, and you can stop a slow request. Turns are
          ephemeral and never stored on the server; changes always arrive as a
          proposal you can review.
        </p>
        <div className="rounded-md border border-dashed border-hairline-strong bg-surface/60 p-3 text-12 leading-relaxed text-muted">
          Use the bar below, or press <kbd className="kbd">⌘J</kbd>. Try
          “Plan my afternoon” or “Summarize this list”.
        </div>
        <HermesPocketBar />
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <DefaultUtilityRail tasks={tasks} />
    </div>
  );
}
