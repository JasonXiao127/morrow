import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { useNavigate } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { Task } from "@/api";
import {
  dateKey,
  isOpenTaskForDisplay,
  parseDateKey,
  taskDayKey,
  todayKeyInZone,
} from "@/lib/format";
import { useAppData } from "@/lib/queries";
import { cn } from "@/lib/utils";

const WEEKDAYS = ["S", "M", "T", "W", "T", "F", "S"];

/**
 * Date-key target for a mini-calendar grid key: arrows move by day/week,
 * Home/End jump to the row edges (respecting the week start). Returns null
 * for other keys (Enter/Space keep their native button activation).
 */
export function moveMiniCalendarDateKey(
  fromKey: string,
  key: string,
  weekStartsOn = 0,
): string | null {
  const date = parseDateKey(fromKey);
  if (!date) return null;
  let delta: number;
  if (key === "ArrowRight") delta = 1;
  else if (key === "ArrowLeft") delta = -1;
  else if (key === "ArrowDown") delta = 7;
  else if (key === "ArrowUp") delta = -7;
  else if (key === "Home" || key === "End") {
    const offset = (date.getDay() - weekStartsOn + 7) % 7;
    delta = key === "Home" ? -offset : 6 - offset;
  } else {
    return null;
  }
  const next = new Date(date);
  next.setDate(date.getDate() + delta);
  return dateKey(next);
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

/**
 * Compact month calendar for the default utility rail. Dots mark days with at
 * least one scheduled task; clicking a day opens Upcoming filtered to it.
 */
export function MiniCalendar({
  tasks,
  onSelectDate,
  anchorDateKey,
  selectedDateKey,
}: {
  tasks: Task[];
  onSelectDate?: (date: string) => void;
  /**
   * Initial anchor date (mount-only): its month is the first displayed
   * month. The calendar panel keys this by the routed month so `/day/*`
   * routes anchor the grid there; the roving stop still falls back to
   * today when that month is the current month.
   */
  anchorDateKey?: string | null;
  /** Optional active day highlight (e.g. the routed `/day/<date>` route). */
  selectedDateKey?: string | null;
}) {
  const navigate = useNavigate();
  const { user, settings, dailyNotes } = useAppData();
  const zone = user?.timezone ?? undefined;
  const weekStartsOn = settings["weekStartsOn"] === 1 ? 1 : 0;
  const weekdays =
    weekStartsOn === 1
      ? ["M", "T", "W", "T", "F", "S", "S"]
      : WEEKDAYS;
  const today = parseDateKey(todayKeyInZone(zone)) ?? new Date();
  const [anchor, setAnchor] = useState(() => {
    const routed = anchorDateKey ? parseDateKey(anchorDateKey) : null;
    const base = routed ?? today;
    return new Date(base.getFullYear(), base.getMonth(), 1);
  });
  // Roving tabindex: one tab stop into the grid. Follows focus; when the
  // roving date is not in the displayed month, today (or the first
  // in-month day) is the stop instead.
  const [rovingKey, setRovingKey] = useState<string | null>(null);
  // Month-boundary arrow crossing remounts the day buttons: remember the
  // target date and focus its button after the anchor change renders.
  const pendingFocusKeyRef = useRef<string | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);

  const scheduled = useMemo(() => {
    const map = new Map<string, number>();
    for (const task of tasks) {
      if (!isOpenTaskForDisplay(task, zone)) continue;
      const key = taskDayKey(task, zone);
      if (!key) continue;
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
  }, [tasks, zone]);

  const noteDates = useMemo(
    () =>
      new Set(
        dailyNotes
          .filter((note) => note.content.trim() !== "")
          .map((note) => note.date),
      ),
    [dailyNotes],
  );
  const days = monthGrid(anchor, weekStartsOn);
  const month = anchor.getMonth();
  const todayKey = dateKey(today);
  const dayKeys = days.map((date) => dateKey(date));
  const activeRovingKey =
    rovingKey && dayKeys.includes(rovingKey)
      ? rovingKey
      : dayKeys.includes(todayKey)
        ? todayKey
        : dateKey(
            days.find((date) => date.getMonth() === month) ?? days[0] ?? today,
          );

  // Land pending focus after a month-boundary move (see above).
  useEffect(() => {
    const pending = pendingFocusKeyRef.current;
    if (!pending) return;
    const button = gridRef.current?.querySelector<HTMLButtonElement>(
      `button[data-date-key="${pending}"]`,
    );
    if (button) {
      pendingFocusKeyRef.current = null;
      button.focus({ preventScroll: true });
    }
  }, [anchor, rovingKey]);

  const onGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
      "button[data-date-key]",
    );
    const fromKey = button?.dataset.dateKey;
    if (!fromKey) return;
    const targetKey = moveMiniCalendarDateKey(fromKey, event.key, weekStartsOn);
    if (!targetKey) return;
    // Focus stays in the grid, and App's global ArrowUp/Down task
    // selection must not also fire for arrows/week jumps here.
    event.preventDefault();
    event.stopPropagation();
    pendingFocusKeyRef.current = targetKey;
    setRovingKey(targetKey);
    if (!dayKeys.includes(targetKey)) {
      const targetDate = parseDateKey(targetKey);
      if (targetDate) {
        setAnchor(
          new Date(targetDate.getFullYear(), targetDate.getMonth(), 1),
        );
      }
    }
  };

  const select = (key: string) => {
    if (onSelectDate) {
      onSelectDate(key);
      return;
    }
    void navigate({ to: "/upcoming", search: { date: key } });
  };

  // ArrowUp/Down on the month buttons must not reach App's global task
  // selection while focus sits there (the grid handler already stops its
  // own arrows). Left/Right keep their native button behavior untouched.
  const onMonthNavKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.stopPropagation();
    }
  };

  return (
    <section className="px-1" aria-label="Mini calendar">
      <div className="flex items-center justify-between gap-1 px-1">
        <button
          type="button"
          className="icon-btn touch-icon-44 h-9 w-9"
          aria-label="Previous month"
          onKeyDown={onMonthNavKeyDown}
          onClick={() =>
            setAnchor(new Date(anchor.getFullYear(), anchor.getMonth() - 1, 1))
          }
        >
          <ChevronLeft className="h-4 w-4" aria-hidden="true" />
        </button>
        <span className="text-12 font-semibold text-ink-soft">
          {anchor.toLocaleDateString(undefined, {
            month: "long",
            year: "numeric",
          })}
        </span>
        <button
          type="button"
          className="icon-btn touch-icon-44 h-9 w-9"
          aria-label="Next month"
          onKeyDown={onMonthNavKeyDown}
          onClick={() =>
            setAnchor(new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1))
          }
        >
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div
        className="mt-1 grid grid-cols-7 gap-0.5 text-center"
        aria-hidden="true"
      >
        {weekdays.map((day, index) => (
          <span key={`${day}-${index}`} className="py-1 text-[10px] text-faint">
            {day}
          </span>
        ))}
      </div>
      <div
        ref={gridRef}
        role="group"
        aria-label="Calendar"
        className="grid grid-cols-7 gap-0.5 text-center"
        onKeyDown={onGridKeyDown}
      >
        {days.map((date) => {
          const key = dateKey(date);
          const inMonth = date.getMonth() === month;
          const isToday = key === todayKey;
          const isSelected = selectedDateKey === key;
          const count = scheduled.get(key) ?? 0;
          const hasNote = noteDates.has(key);
          return (
            <button
              key={key}
              type="button"
              data-date-key={key}
              tabIndex={key === activeRovingKey ? 0 : -1}
              onFocus={() => setRovingKey(key)}
              onClick={() => select(key)}
              aria-label={`${key}${count ? `, ${count} scheduled` : ""}${
                hasNote ? ", has scratchpad note" : ""
              }`}
              aria-current={isToday ? "date" : undefined}
              className={cn(
                "touch-min-44 relative flex h-9 flex-col items-center justify-center gap-0.5 rounded-md text-[11px] tabular-nums transition-colors hover:bg-selection",
                isToday
                  ? "bg-accent font-semibold text-accent-ink"
                  : !inMonth
                    ? "text-faint"
                    : "text-ink-soft",
                !isToday &&
                  isSelected &&
                  "bg-accent-soft font-semibold text-accent ring-1 ring-inset ring-accent",
                isToday &&
                  isSelected &&
                  "ring-2 ring-accent/40 ring-offset-1 ring-offset-surface",
              )}
            >
              <span className="flex h-4 items-center leading-none">
                {date.getDate()}
              </span>
              <span
                className="flex h-1 items-center justify-center gap-0.5"
                aria-hidden="true"
              >
                {count > 0 ? (
                  <span
                    className={cn(
                      "h-1 w-1 rounded-full",
                      isToday ? "bg-accent-ink" : "bg-accent",
                    )}
                  />
                ) : null}
                {hasNote ? (
                  <span
                    className={cn(
                      "h-0.5 w-2.5 rounded-full",
                      isToday ? "bg-accent-ink/60" : "bg-ink/30",
                    )}
                  />
                ) : null}
              </span>
            </button>
          );
        })}
      </div>
      <p className="mt-1 px-1 text-[10px] leading-relaxed text-faint">
        Dots mark scheduled days; bars mark scratchpads. Click a day to open it.
      </p>
    </section>
  );
}
