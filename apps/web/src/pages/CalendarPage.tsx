import { useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { CalendarDays, Check, ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { useShell } from "@/components/shell-context";
import type { Task, TaskList } from "@/api";
import {
  isCompletedRecurringOccurrence,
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

/** Session-storage key for the browsed Month anchor (YYYY-MM). */
export const MONTH_ANCHOR_STORAGE_KEY = "morrow.month-anchor";

export function monthAnchorKey(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, "0")}-${pad(date.getMonth() + 1)}`;
}

/**
 * Parse a stored YYYY-MM month anchor, or null when the shape or the
 * month range is invalid.
 */
export function parseMonthAnchorKey(
  value: string | null | undefined,
): Date | null {
  const match = /^(\d{4})-(\d{2})$/.exec(value ?? "");
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  const date = new Date(0);
  date.setFullYear(year, month - 1, 1);
  date.setHours(0, 0, 0, 0);
  return date;
}

/**
 * Initial Month anchor: a valid `?date=` search month wins (that is the
 * Upcoming route's date parameter), then the stored session anchor, then
 * the fallback month (today). Storage reads that throw (private mode)
 * are ignored.
 */
export function initialMonthAnchor(
  fallbackMonth: Date,
  search: string,
  storage: Pick<Storage, "getItem"> | null,
): Date {
  try {
    const rawDate = new URLSearchParams(search).get("date");
    if (rawDate) {
      const parsed = parseDateKey(rawDate);
      if (parsed && dayKey(parsed) === rawDate) {
        return new Date(parsed.getFullYear(), parsed.getMonth(), 1);
      }
    }
  } catch {
    // Malformed search text falls through to the stored anchor.
  }
  try {
    const stored = parseMonthAnchorKey(storage?.getItem(MONTH_ANCHOR_STORAGE_KEY));
    if (stored) return stored;
  } catch {
    // Storage unavailable (private mode): today remains the anchor.
  }
  return fallbackMonth;
}

/** Persist the Month anchor for this session; storage errors are ignored. */
export function storeMonthAnchor(
  date: Date,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target =
      storage === undefined
        ? typeof window !== "undefined"
          ? window.sessionStorage
          : null
        : storage;
    target?.setItem(MONTH_ANCHOR_STORAGE_KEY, monthAnchorKey(date));
  } catch {
    // Private mode / quota: the browsed month simply does not persist.
  }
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

// Below sm a month cell is ~41px wide, so a chip's checkbox + title
// rendered as 1-letter fragments. There the chip collapses to its
// coloured dot only (the day button's label still carries the task
// count); sm+ keeps the full checkbox + truncated title chip.
function CalendarTask({
  task,
  lists,
  onOpen,
  timeZone,
}: {
  task: Task;
  lists: TaskList[];
  onOpen: () => void;
  timeZone?: string;
}) {
  const list = taskList(task, lists);
  const done =
    isDoneTask(task) || isCompletedRecurringOccurrence(task, timeZone);
  const { complete, reopen } = useTaskActions();
  return (
    <div
      data-list-color={listColorSlug(list?.color)}
      className={cn(
        "calendar-task-pill group flex max-w-full items-center gap-1 py-0.5 text-left text-[11px] leading-tight",
        done ? "text-faint" : "text-ink-soft",
      )}
    >
      <button
        type="button"
        className={cn(
          "touch-icon-44 flex h-3 w-3 shrink-0 items-center justify-center rounded-full border transition-colors max-sm:hidden",
          done
            ? "border-[color:var(--list-color,var(--accent))] bg-[var(--list-color,var(--accent))] text-accent-ink"
            : "border-[color:var(--list-color,var(--accent))] text-transparent hover:bg-[var(--list-color,var(--accent))] hover:text-accent-ink",
        )}
        data-list-color={listColorSlug(list?.color)}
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
        <Check className="h-2 w-2" strokeWidth={3} aria-hidden="true" />
      </button>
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
          "touch-min-44 min-w-0 truncate text-left transition-colors hover:bg-selection max-sm:hidden",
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
  const [anchor, setAnchor] = useState(() => {
    const fallbackMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    let storage: Storage | null = null;
    try {
      storage = typeof window !== "undefined" ? window.sessionStorage : null;
    } catch {
      storage = null;
    }
    return initialMonthAnchor(
      fallbackMonth,
      typeof window !== "undefined" ? window.location.search : "",
      storage,
    );
  });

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
        const aDone =
          isDoneTask(a) || isCompletedRecurringOccurrence(a, zone) ? 1 : 0;
        const bDone =
          isDoneTask(b) || isCompletedRecurringOccurrence(b, zone) ? 1 : 0;
        if (aDone !== bDone) return aDone - bDone;
        return a.title.localeCompare(b.title);
      });
    }
    return map;
  }, [tasks, zone]);

  const days = monthGrid(anchor, weekStartsOn);
  const todayKey = dayKey(today);
  const month = anchor.getMonth();

  const applyAnchor = (next: Date) => {
    setAnchor(next);
    storeMonthAnchor(next);
  };

  const shift = (amount: number) => {
    applyAnchor(new Date(anchor.getFullYear(), anchor.getMonth() + amount, 1));
  };

  return (
    <div className={embedded ? "w-full" : "mx-auto w-full max-w-5xl px-4 pb-36 pt-6 md:px-8 md:pb-10 md:pt-8"}>
      {!embedded ? (
      <PageHeader
        eyebrow={<span className="label-caps">Month view</span>}
        title="Calendar"
        description="See the shape of the month. Click a busy day to open its list; click an empty day to capture; click a task to open it."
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
              onClick={() => applyAnchor(new Date(today.getFullYear(), today.getMonth(), 1))}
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

      <div className={embedded ? "mt-0 flex items-center justify-between gap-2" : "mt-6 flex items-center justify-between gap-2"}>
        <h2 className="serif flex-none whitespace-nowrap text-[17px] leading-6 sm:text-22 sm:leading-7">{monthLabel(anchor)}</h2>
        <div className="flex min-w-0 items-center gap-1">
          {embedded ? (
            <>
              <button
                type="button"
                className="icon-btn min-h-11 min-w-11"
                aria-label="Previous month"
                onClick={() => shift(-1)}
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                className="btn btn-ghost min-h-11 px-2 text-[11px]"
                onClick={() =>
                  applyAnchor(new Date(today.getFullYear(), today.getMonth(), 1))
                }
              >
                Today
              </button>
              <button
                type="button"
                className="icon-btn min-h-11 min-w-11"
                aria-label="Next month"
                onClick={() => shift(1)}
              >
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </>
          ) : null}
          <span className="shrink-0 whitespace-nowrap text-12 font-medium text-faint tabular">
          {[...byDay.values()]
            .flat()
            .filter((task) => {
              const key = taskDayKey(task, zone);
              return key?.startsWith(
                `${anchor.getFullYear()}-${pad(anchor.getMonth() + 1)}`,
              );
            }).length}{" "}
          <span className="sr-only hidden sm:not-sr-only sm:inline">scheduled</span>
          <span className="sm:hidden">due</span>
          </span>
        </div>
      </div>

      <div className="mt-3 overflow-hidden rounded-lg border border-hairline bg-surface">
        <div className="grid grid-cols-7 border-b border-hairline bg-canvas">
          {weekdays.map((day) => (
            <div
              key={day}
              className={cn(
                "px-1 py-2 text-center text-[10px] font-semibold uppercase tracking-wide text-faint",
                (day === "Sat" || day === "Sun") && "bg-surface/75",
              )}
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
            const isWeekend = date.getDay() === 0 || date.getDay() === 6;
            const dayTasks = byDay.get(key) ?? [];
            return (
              <div
                key={key}
                className={cn(
                  "relative border-b border-r border-hairline p-0 align-top transition-colors last:border-r-0 md:p-1.5",
                  !inMonth
                    ? "bg-surface-sunken/70 text-faint"
                    : isWeekend
                      ? "bg-surface/75"
                      : "bg-canvas",
                )}
              >
                <div className="relative mb-1">
                  <button
                    type="button"
                    onClick={() => {
                      if (dayTasks.length > 0) {
                        navigate({
                          to: "/day/$date",
                          params: { date: key },
                        });
                      } else {
                        openCapture(null, { date: key });
                      }
                    }}
                    className="mx-auto flex h-11 w-full max-w-11 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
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
                    <span className="absolute right-0 top-0 z-10 mono shrink-0 rounded-full bg-surface px-0.5 text-[10px] leading-tight text-faint">
                      +{dayTasks.length - 3}
                    </span>
                  ) : null}
                </div>
                {dayTasks.length > 0 ? (
                  <div
                    className="flex items-center justify-center gap-1 sm:hidden"
                    aria-hidden="true"
                  >
                    {dayTasks.slice(0, 3).map((task) => (
                      <span
                        key={task.id}
                        className="h-[5px] w-[5px] shrink-0 rounded-full bg-[var(--list-color,var(--accent))]"
                        data-list-color={listColorSlug(
                          taskList(task, lists)?.color,
                        )}
                      />
                    ))}
                  </div>
                ) : null}
                <div className="hidden space-y-0.5 sm:block">
                  {dayTasks.slice(0, 3).map((task) => (
                    <CalendarTask
                      key={task.id}
                      task={task}
                      lists={lists}
                      timeZone={zone}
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
