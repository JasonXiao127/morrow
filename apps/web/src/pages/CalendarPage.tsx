import { useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { CalendarDays, Check, ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { useShell } from "@/components/shell-context";
import type { Task, TaskList } from "@/api";
import {
  isDoneTask,
  listColorSlug,
  parseDateKey,
  taskDayKey,
  taskList,
  todayKeyInZone,
} from "@/lib/format";
import { useAppData, useTaskActions } from "@/lib/queries";
import { cn } from "@/lib/utils";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function monthLabel(date: Date): string {
  return date.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

function monthGrid(anchor: Date, weekStartsOn = 0): Date[] {
  const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
  const start = new Date(first);
  start.setDate(
    first.getDate() - ((first.getDay() - weekStartsOn + 7) % 7),
  );
  return Array.from({ length: 42 }, (_, index) => {
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    return date;
  });
}

function CalendarTask({
  task,
  lists,
  onOpen,
}: {
  task: Task;
  lists: TaskList[];
  onOpen: () => void;
}) {
  const list = taskList(task, lists);
  const done = isDoneTask(task);
  const { complete, reopen } = useTaskActions();
  return (
    <div
      className={cn(
        "group flex max-w-full items-center gap-1 rounded-sm px-1 py-0.5 text-left text-[11px] leading-tight",
        done ? "text-faint" : "text-ink-soft",
      )}
    >
      <button
        type="button"
        className={cn(
          "flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border",
          done
            ? "border-accent bg-accent text-accent-ink"
            : "border-hairline-strong text-transparent hover:border-success hover:bg-success-soft hover:text-success",
        )}
        aria-label={
          done ? `Mark incomplete: ${task.title}` : `Complete: ${task.title}`
        }
        aria-pressed={done}
        onClick={(event) => {
          event.stopPropagation();
          if (done) reopen(task);
          else complete(task);
        }}
      >
        <Check className="h-2.5 w-2.5" strokeWidth={3} aria-hidden="true" />
      </button>
      <span
        className="h-1.5 w-1.5 shrink-0 rounded-full bg-current opacity-70"
        data-list-color={listColorSlug(list?.color)}
        aria-hidden="true"
      />
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onOpen();
        }}
        onKeyDown={(event) => {
          // The day cell is also an interactive capture target; keep Enter/Space
          // on a task from bubbling into it and opening both surfaces.
          event.stopPropagation();
        }}
        className={cn(
          "min-w-0 truncate text-left transition-colors hover:bg-selection",
          done && "line-through",
        )}
        title={task.title}
      >
        {task.title}
      </button>
    </div>
  );
}

export function MonthView({ embedded = false }: { embedded?: boolean } = {}) {
  const navigate = useNavigate();
  const { openCapture } = useShell();
  const { tasks, lists, user, settings } = useAppData();
  const zone = user?.timezone ?? undefined;
  const weekStartsOn = settings["weekStartsOn"] === 1 ? 1 : 0;
  const weekdays =
    weekStartsOn === 1
      ? ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
      : WEEKDAYS;
  // Build the wall-calendar month from the account's current day, not the
  // browser's. Around midnight the two can be different dates.
  const today = parseDateKey(todayKeyInZone(zone)) ?? new Date();
  const [anchor, setAnchor] = useState(
    () => new Date(today.getFullYear(), today.getMonth(), 1),
  );

  const byDay = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const task of tasks) {
      const key = taskDayKey(task, zone);
      if (!key) continue;
      const bucket = map.get(key);
      if (bucket) bucket.push(task);
      else map.set(key, [task]);
    }
    for (const bucket of map.values()) {
      bucket.sort((a, b) => {
        const aDone = isDoneTask(a) ? 1 : 0;
        const bDone = isDoneTask(b) ? 1 : 0;
        if (aDone !== bDone) return aDone - bDone;
        return a.title.localeCompare(b.title);
      });
    }
    return map;
  }, [tasks, zone]);

  const days = monthGrid(anchor, weekStartsOn);
  const todayKey = dayKey(today);
  const month = anchor.getMonth();

  const shift = (amount: number) => {
    setAnchor(new Date(anchor.getFullYear(), anchor.getMonth() + amount, 1));
  };

  return (
    <div className={embedded ? "w-full" : "mx-auto w-full max-w-5xl px-4 pb-36 pt-6 md:px-8 md:pb-10 md:pt-8"}>
      {!embedded ? (
      <PageHeader
        eyebrow={<span className="label-caps">Month view</span>}
        title="Calendar"
        description="See the shape of the month. Click a day to capture; click a task to open it."
        actions={
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="icon-btn border border-hairline-strong"
              aria-label="Previous month"
              onClick={() => shift(-1)}
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              className="btn btn-secondary min-h-11 px-3 text-12"
              onClick={() => setAnchor(new Date(today.getFullYear(), today.getMonth(), 1))}
            >
              Today
            </button>
            <button
              type="button"
              className="icon-btn border border-hairline-strong"
              aria-label="Next month"
              onClick={() => shift(1)}
            >
              <ChevronRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              className="btn btn-primary ml-1"
              onClick={() => openCapture()}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              Add
            </button>
          </div>
        }
      />
      ) : null}

      <div className={embedded ? "mt-0 flex items-center justify-between" : "mt-6 flex items-center justify-between"}>
        <h2 className="serif text-22">{monthLabel(anchor)}</h2>
        <div className="flex items-center gap-1">
          {embedded ? (
            <>
              <button
                type="button"
                className="icon-btn h-9 w-9"
                aria-label="Previous month"
                onClick={() => shift(-1)}
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                className="btn btn-ghost min-h-9 px-2 text-[11px]"
                onClick={() =>
                  setAnchor(new Date(today.getFullYear(), today.getMonth(), 1))
                }
              >
                Today
              </button>
              <button
                type="button"
                className="icon-btn h-9 w-9"
                aria-label="Next month"
                onClick={() => shift(1)}
              >
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </>
          ) : null}
          <span className="mono text-11 text-faint">
          {[...byDay.values()]
            .flat()
            .filter((task) => {
              const key = taskDayKey(task, zone);
              return key?.startsWith(
                `${anchor.getFullYear()}-${pad(anchor.getMonth() + 1)}`,
              );
            }).length}{" "}
          scheduled
          </span>
        </div>
      </div>

      <div className="mt-3 overflow-hidden rounded-lg border border-hairline bg-surface">
        <div className="grid grid-cols-7 border-b border-hairline bg-canvas">
          {weekdays.map((day) => (
            <div
              key={day}
              className="px-1 py-2 text-center text-[10px] font-semibold uppercase tracking-wide text-faint"
            >
              {day}
            </div>
          ))}
        </div>
        <div className="grid grid-cols-7">
          {days.map((date) => {
            const key = dayKey(date);
            const inMonth = date.getMonth() === month;
            const isToday = key === todayKey;
            const dayTasks = byDay.get(key) ?? [];
            return (
              <div
                key={key}
                className={cn(
                  "min-h-[92px] border-b border-r border-hairline p-0 align-top transition-colors last:border-r-0 md:min-h-[120px] md:p-1.5",
                  !inMonth && "bg-canvas/60 text-faint",
                )}
              >
                <div className="mb-1 flex items-center justify-between">
                  <button
                    type="button"
                    onClick={() => openCapture(null, { date: key })}
                    className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    aria-label={`${key}, ${dayTasks.length} task${dayTasks.length === 1 ? "" : "s"}`}
                  >
                    <span
                      className={cn(
                        "flex h-6 w-6 items-center justify-center rounded-full text-12 tabular-nums",
                        isToday
                          ? "bg-accent font-semibold text-accent-ink"
                          : inMonth
                            ? "text-ink-soft"
                            : "text-faint",
                      )}
                    >
                      {date.getDate()}
                    </span>
                  </button>
                  {dayTasks.length > 3 ? (
                    <span className="mono text-[10px] text-faint">
                      +{dayTasks.length - 3}
                    </span>
                  ) : null}
                </div>
                <div className="space-y-0.5">
                  {dayTasks.slice(0, 3).map((task) => (
                    <CalendarTask
                      key={task.id}
                      task={task}
                      lists={lists}
                      onOpen={() =>
                        navigate({
                          to: "/tasks/$taskId",
                          params: { taskId: task.id },
                        })
                      }
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="mt-4 flex items-center gap-2 text-12 text-muted">
        <CalendarDays className="h-4 w-4" aria-hidden="true" />
        <span>
          Tasks without a date stay in Inbox and do not appear on the calendar.
        </span>
      </div>
    </div>
  );
}

/** Legacy route component; `/calendar` redirects to `/upcoming?view=month`. */
export function CalendarPage() {
  return <MonthView />;
}
