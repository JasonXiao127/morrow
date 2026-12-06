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
  isDoneTask,
  isOpenTask,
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
        <PageHeader
          title="That date isn’t valid."
          description="Use YYYY-MM-DD in the address, or go back to Today."
          actions={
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
      (task) => isOpenTask(task) && taskDayKey(task, zone) === date,
    )
    .sort(sortTasks);
  const completed = tasks
    .filter((task) => {
      if (!isDoneTask(task)) return false;
      if (taskDayKey(task, zone) === date) return true;
      return Boolean(
        task.completedAt && dateKeyInZone(new Date(task.completedAt), zone) === date,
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
            ? `Nothing scheduled for ${date}.`
            : `${open.length} ${plural(open.length, "reminder")} on ${date}.`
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
            title={label}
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
