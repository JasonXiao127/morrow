import { useState } from "react";
import { CalendarDays, FileText, List, Plus, X } from "lucide-react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { EmptyState } from "@/components/EmptyState";
import { InlineQuickAdd } from "@/components/InlineQuickAdd";
import { PageHeader } from "@/components/PageHeader";
import { TaskGroup } from "@/components/TaskGroup";
import { LoadMoreButton, TaskListError, TaskListSkeleton } from "@/components/TaskListStates";
import { useShell } from "@/components/shell-context";
import {
  formatGroupDate,
  formatMonthYear,
  formatShortDate,
  groupTasksByDay,
  isOpenTaskForDisplay,
  parseDateKey,
  plural,
  sortTasks,
  taskDayKey,
} from "@/lib/format";
import { useAppData, useTaskListData } from "@/lib/queries";
import { MonthView } from "./CalendarPage";
import { cn } from "@/lib/utils";

function UpcomingDayGroup({
  date,
  label,
  tasks,
  lists,
  hasNote,
}: {
  date: string;
  label: string;
  tasks: Parameters<typeof TaskGroup>[0]["tasks"];
  lists: Parameters<typeof TaskGroup>[0]["lists"];
  hasNote: boolean;
}) {
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  return (
    <div className="group/day">
      <TaskGroup
        title={label}
        tasks={tasks}
        lists={lists}
        showList
        variant="day"
        headerExtra={
          <>
            <button
              type="button"
              className="icon-btn touch-reveal-action h-11 w-11 text-faint opacity-100 transition-opacity focus-visible:opacity-100 md:h-8 md:w-8 md:opacity-0 md:group-focus-within/day:opacity-100 md:group-hover/day:opacity-100"
              aria-label={`Add a reminder for ${label}`}
              title="Add a reminder"
              onClick={() => setAdding(true)}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            {hasNote ? (
              <button
                type="button"
                className="icon-btn h-8 w-8 text-faint hover:text-ink-soft"
                aria-label={`Open the daily note for ${date}`}
                title="Open daily note"
                onClick={() =>
                  void navigate({ to: "/day/$date", params: { date } })
                }
              >
                <FileText className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </>
        }
        beforeRows={
          adding ? (
            <div className="pb-2">
              <InlineQuickAdd
                defaultDate={date}
                autoFocusOnMount
                onDismiss={() => setAdding(false)}
                placeholder={`Add a reminder for ${label}…`}
                className="border-hairline bg-surface/60"
              />
            </div>
          ) : null
        }
      />
    </div>
  );
}

export function UpcomingPage() {
  const { lists, user, tasks, dailyNotes } = useAppData();
  const view = useTaskListData({ view: "upcoming" });
  const { openCapture } = useShell();
  const navigate = useNavigate();
  const searchStr = useRouterState({
    select: (state) => state.location.searchStr,
  });
  const params = new URLSearchParams(searchStr);
  const mode = params.get("view") === "month" ? "month" : "list";
  const dateFilter = params.get("date");
  const filterDate = dateFilter ? parseDateKey(dateFilter) : null;
  const now = new Date();
  const zone = user?.timezone ?? undefined;
  const upcoming = view.tasks
    .filter((task) => isOpenTaskForDisplay(task, zone))
    .sort(sortTasks);
  // A date filter may point at the past (the utility calendar shows dots for
  // those days), so read the full bootstrap set rather than the future-only
  // Upcoming page during a filter.
  const visible = dateFilter
    ? tasks
        .filter(
          (task) =>
            isOpenTaskForDisplay(task, zone) &&
            taskDayKey(task, zone) === dateFilter,
        )
        .sort(sortTasks)
    : upcoming;
  const groups = groupTasksByDay(visible, zone);

  const setMode = (next: "list" | "month") => {
    void navigate({
      to: "/upcoming",
      search: { view: next, ...(dateFilter ? { date: dateFilter } : {}) },
    });
  };

  return (
    <div className="mx-auto w-full max-w-[820px] px-4 pb-36 pt-6 md:px-8 md:pb-10 md:pt-8">
      <PageHeader
        eyebrow={
          <span className="serif text-17 text-muted">
            {mode === "month" ? "Calendar" : formatMonthYear(now, zone)}
          </span>
        }
        title="Upcoming"
        description={
          dateFilter
            ? `Showing ${formatGroupDate(dateFilter, now, zone)}.`
            : upcoming.length > 0
              ? `${upcoming.length} ${plural(upcoming.length, "reminder")} ahead.`
              : "Just what’s next. Switch to Month for the wider shape."
        }
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="segmented" role="group" aria-label="Upcoming view">
              <button
                type="button"
                aria-pressed={mode === "list"}
                className={cn("segmented-item", mode === "list" && "is-active")}
                onClick={() => setMode("list")}
              >
                <List className="h-3.5 w-3.5" aria-hidden="true" />
                List
              </button>
              <button
                type="button"
                aria-pressed={mode === "month"}
                className={cn("segmented-item", mode === "month" && "is-active")}
                onClick={() => setMode("month")}
              >
                <CalendarDays className="h-3.5 w-3.5" aria-hidden="true" />
                Month
              </button>
            </div>
          </div>
        }
      />

      {mode === "month" ? (
        <div className="mt-5">
          <MonthView embedded />
        </div>
      ) : (
        <>
          <div className="mt-5">
            <InlineQuickAdd
              defaultDate={dateFilter ?? null}
              autoFocusKey
              placeholder={
                dateFilter
                  ? `Add a reminder for ${formatGroupDate(dateFilter, now, zone)}…`
                  : "Add something upcoming…"
              }
            />
          </div>

          {dateFilter ? (
            <button
              type="button"
              className="btn btn-secondary mt-2 min-h-8 gap-1.5 rounded-full px-2.5 text-12"
              onClick={() =>
                void navigate({ to: "/upcoming", search: { view: "list" } })
              }
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              Clear filter:{" "}
              {filterDate ? formatShortDate(filterDate, zone) : dateFilter}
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
          ) : groups.length === 0 ? (
            <div className="mt-8">
              <EmptyState
                icon={<CalendarDays className="h-5 w-5" aria-hidden="true" />}
                title="Nothing ahead."
                description="A clear horizon. When something appears, it will show up here."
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
              {groups.map((group) => (
                <UpcomingDayGroup
                  key={group.key}
                  date={group.key}
                  label={formatGroupDate(group.key, now, zone)}
                  tasks={group.tasks}
                  lists={lists}
                  hasNote={dailyNotes.some(
                    (note) =>
                      note.date === group.key && note.content.trim() !== "",
                  )}
                />
              ))}
              <LoadMoreButton
                hasNextPage={view.hasNextPage}
                isFetching={view.isFetchingNextPage}
                onClick={view.fetchNextPage}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}
