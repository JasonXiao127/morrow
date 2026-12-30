import { Link, useParams } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, CalendarDays, Sun } from "lucide-react";
import { DailyScratchpad } from "@/components/DailyScratchpad";
import { EmptyState } from "@/components/EmptyState";
import { InlineQuickAdd } from "@/components/InlineQuickAdd";
import { PageHeader } from "@/components/PageHeader";
import { CompletedGroup, TaskGroup } from "@/components/TaskGroup";
import {
  addDays,
  dateKey,
  dateKeyInZone,
  formatGroupDate,
  isCompletedRecurringOccurrence,
  isDoneTask,
  isOpenTaskForDisplay,
  parseDateKey,
  plural,
  sortTasks,
  taskDayKey,
  todayKeyInZone,
} from "@/lib/format";
import { useAppData } from "@/lib/queries";

/**
 * `/day/YYYY-MM-DD`: a dated slice of the workspace with a scratchpad. The
 * same view is reachable from the calendar tab and from applied Hermes notes.
 */
export function DayPage() {
  const { date } = useParams({ from: "/_app/day/$date" });
  const { tasks, lists, user } = useAppData();
  const zone = user?.timezone ?? undefined;
  const today = todayKeyInZone(zone);
  const parsed = parseDateKey(date);

  if (!parsed) {
    return (
      <div className="mx-auto w-full max-w-3xl px-4 pb-36 pt-6 md:px-8 md:pb-10 md:pt-8">
        <EmptyState
          icon={<CalendarDays className="h-5 w-5" aria-hidden="true" />}
          title="That date isn’t valid."
          description="Use YYYY-MM-DD in the address, or go back to Today."
          action={
            <Link to="/today" className="btn btn-secondary">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              Back to Today
            </Link>
          }
        />
      </div>
    );
  }

  const open = tasks
    .filter(
      (task) =>
        isOpenTaskForDisplay(task, zone) && taskDayKey(task, zone) === date,
    )
    .sort(sortTasks);
  const completedOnDate = (task: (typeof tasks)[number]): boolean => {
    if (!task.completedAt) return false;
    const completed = new Date(task.completedAt);
    return (
      !Number.isNaN(completed.getTime()) &&
      dateKeyInZone(completed, zone) === date
    );
  };
  const completed = tasks
    .filter((task) => {
      if (isDoneTask(task)) {
        return taskDayKey(task, zone) === date || completedOnDate(task);
      }
      if (!task.rrule || !task.completedAt) return false;
      // A recurring task completed for its current occurrence stays
      // status-open until the outbox advances it; surface it in Completed on
      // its completion day / occurrence day, matching Today's behavior.
      return (
        completedOnDate(task) ||
        (isCompletedRecurringOccurrence(task, zone) &&
          taskDayKey(task, zone) === date)
      );
    })
    .sort((left, right) =>
      (right.completedAt ?? "").localeCompare(left.completedAt ?? ""),
    );
  const previous = dateKey(addDays(parsed, -1));
  const next = dateKey(addDays(parsed, 1));
  const label = formatGroupDate(date, new Date(), zone);

  return (
    <div className="mx-auto w-full max-w-[820px] px-4 pb-36 pt-6 md:px-8 md:pb-10 md:pt-8">
      <PageHeader
        bordered={false}
        eyebrow={<span className="label-caps">Day</span>}
        title={label}
        description={
          open.length === 0
            ? `Nothing scheduled for ${label}.`
            : `${open.length} ${plural(open.length, "reminder")} on ${label}.`
        }
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <Link
              to="/day/$date"
              params={{ date: previous }}
              className="icon-btn border border-hairline-strong"
              aria-label={`Previous day: ${previous}`}
              title={previous}
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            </Link>
            {date !== today ? (
              <Link to="/today" className="btn btn-secondary min-h-10 px-3">
                <Sun className="h-4 w-4 text-accent" aria-hidden="true" />
                Back to Today
              </Link>
            ) : null}
            <Link
              to="/day/$date"
              params={{ date: next }}
              className="icon-btn border border-hairline-strong"
              aria-label={`Next day: ${next}`}
              title={next}
            >
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </div>
        }
      />

      <div className="mt-5">
        <InlineQuickAdd
          defaultDate={date}
          placeholder={`Add a reminder for ${label}…`}
        />
      </div>

      {open.length === 0 && completed.length === 0 ? (
        <div className="mt-8">
          <EmptyState
            icon={<CalendarDays className="h-5 w-5" aria-hidden="true" />}
            title="A clear day."
            description="Add a reminder above, or leave the space open."
          />
        </div>
      ) : (
        <div className="mt-7">
          <TaskGroup
            title="Scheduled"
            tasks={open}
            lists={lists}
            showList
            variant="day"
          />
          <DailyScratchpad date={date} />
          <CompletedGroup tasks={completed} lists={lists} showList />
        </div>
      )}

      {open.length === 0 && completed.length === 0 ? (
        <DailyScratchpad date={date} />
      ) : null}
    </div>
  );
}
