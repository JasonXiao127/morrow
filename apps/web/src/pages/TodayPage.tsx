import { Plus, Sparkles, Sun } from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { InlineQuickAdd } from "@/components/InlineQuickAdd";
import { PageHeader } from "@/components/PageHeader";
import { CompletedGroup, TaskGroup } from "@/components/TaskGroup";
import { LoadMoreButton, TaskListError, TaskListSkeleton } from "@/components/TaskListStates";
import { useShell } from "@/components/shell-context";
import {
  dateKeyInZone,
  formatLongDate,
  isDoneTask,
  isOpenTask,
  isTaskBeforeToday,
  isTaskDueToday,
  isTaskOverdue,
  plural,
  sortTasks,
  todayKeyInZone,
} from "@/lib/format";
import { canUseMcpProposals } from "@/lib/mcp";
import { useAppData, useTaskListData } from "@/lib/queries";
import { usePendingProposals, usePlanMyDay } from "@/lib/proposals";

export function TodayPage() {
  const { tasks: bootstrapTasks, lists, user, bootstrap } = useAppData();
  const canUseProposals = canUseMcpProposals(bootstrap, user);
  const zone = user?.timezone ?? undefined;
  const view = useTaskListData({ view: "today" });
  const { openCapture, openProposal } = useShell();
  const plan = usePlanMyDay();
  const pendingProposals = usePendingProposals(canUseProposals);
  const pending = pendingProposals.data?.proposals ?? [];
  const now = new Date();

  const open = view.tasks.filter(isOpenTask).sort(sortTasks);
  const overdue = open.filter((task) => isTaskBeforeToday(task, now, zone));
  const dueToday = open.filter(
    (task) =>
      isTaskDueToday(task, now, zone) &&
      !isTaskBeforeToday(task, now, zone),
  );
  const completedToday = bootstrapTasks
    .filter((task) => {
      if (!isDoneTask(task) || !task.completedAt) return false;
      const completed = new Date(task.completedAt);
      return (
        !Number.isNaN(completed.getTime()) &&
        dateKeyInZone(completed, zone) === todayKeyInZone(zone, now)
      );
    })
    .sort((a, b) => (b.completedAt ?? "").localeCompare(a.completedAt ?? ""));

  const total = overdue.length + dueToday.length;
  const overdueCount = open.filter((task) =>
    isTaskOverdue(task, now, zone),
  ).length;
  const summary =
    total === 0
      ? "No reminders due. Enjoy the clear list."
      : `${total} ${plural(total, "reminder")}${
          overdueCount > 0 ? ` · ${overdueCount} overdue` : ""
        }`;

  const planMyDay = () => {
    plan.mutate({
      timezone: zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  };

  return (
    <div className="mx-auto w-full max-w-[820px] px-4 pb-36 pt-6 md:px-8 md:pb-10 md:pt-8">
      <PageHeader
        bordered={false}
        eyebrow={
          <span className="serif text-17 text-muted">
            {formatLongDate(now, zone)}
          </span>
        }
        title="Today"
        description={summary}
        actions={
          <>
            {canUseProposals ? (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={planMyDay}
                disabled={plan.isPending}
                aria-busy={plan.isPending}
                title="Propose a plan for today without changing anything"
              >
                <Sparkles className="h-4 w-4 text-accent" aria-hidden="true" />
                <span className="hidden sm:inline">
                  {plan.isPending ? "Planning…" : "Plan my day"}
                </span>
                <span className="sm:hidden">
                  {plan.isPending ? "…" : "Plan"}
                </span>
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => openCapture()}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              Add
            </button>
          </>
        }
      />

      <div className="mt-5">
        <InlineQuickAdd
          defaultDate={todayKeyInZone(zone, now)}
          autoFocusKey
          placeholder="Add a reminder for today…"
        />
      </div>

      {pending.length > 0 ? (
        <button
          type="button"
          className="mt-3 flex w-full items-center gap-2 rounded-md border border-hairline bg-surface/60 px-3 py-2 text-left text-12 text-muted hover:border-hairline-strong hover:bg-selection/50"
          onClick={() => openProposal(pending[0]!.id)}
        >
          <Sparkles className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
          <span className="font-medium text-ink-soft">
            {pending.length} proposal{pending.length === 1 ? "" : "s"} waiting
          </span>
          <span className="ml-auto text-faint">Review in the rail →</span>
        </button>
      ) : null}

      {view.isPending ? (
        <TaskListSkeleton rows={4} />
      ) : view.isError && view.tasks.length === 0 ? (
        <TaskListError
          error={view.error}
          onRetry={view.refetch}
          isRetrying={view.isFetching}
        />
      ) : total === 0 && completedToday.length === 0 ? (
        <div className="mt-8">
          <EmptyState
            icon={<Sun className="h-5 w-5" aria-hidden="true" />}
            title="No reminders today."
            description="Add one above to get started."
            action={
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => openCapture()}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                Add reminder
              </button>
            }
          />
        </div>
      ) : (
        <div className="mt-7">
          <TaskGroup
            title="Overdue"
            tasks={overdue}
            lists={lists}
            showList
            tone="overdue"
          />
          <TaskGroup title="Today" tasks={dueToday} lists={lists} showList />
          <CompletedGroup tasks={completedToday} lists={lists} showList />
          <LoadMoreButton
            hasNextPage={view.hasNextPage}
            isFetching={view.isFetchingNextPage}
            onClick={view.fetchNextPage}
          />
        </div>
      )}
    </div>
  );
}
