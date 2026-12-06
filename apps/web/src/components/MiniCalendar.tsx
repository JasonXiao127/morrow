import { useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { Task } from "@/api";
import {
  dateKey,
  parseDateKey,
  taskDayKey,
  todayKeyInZone,
} from "@/lib/format";
import { useAppData } from "@/lib/queries";
import { cn } from "@/lib/utils";

const WEEKDAYS = ["S", "M", "T", "W", "T", "F", "S"];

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
}: {
  tasks: Task[];
  onSelectDate?: (date: string) => void;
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
  const [anchor, setAnchor] = useState(
    () => new Date(today.getFullYear(), today.getMonth(), 1),
  );

  const scheduled = useMemo(() => {
    const map = new Map<string, number>();
    for (const task of tasks) {
      if ((task.status ?? "open") !== "open") continue;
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

  const select = (key: string) => {
    if (onSelectDate) {
      onSelectDate(key);
      return;
    }
    void navigate({ to: "/upcoming", search: { date: key } });
  };

  return (
    <section className="px-1" aria-label="Mini calendar">
      <div className="flex items-center justify-between gap-1 px-1">
        <button
          type="button"
          className="icon-btn h-9 w-9"
          aria-label="Previous month"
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
          className="icon-btn h-9 w-9"
          aria-label="Next month"
          onClick={() =>
            setAnchor(new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1))
          }
        >
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="mt-1 grid grid-cols-7 gap-0.5 text-center">
        {weekdays.map((day, index) => (
          <span key={`${day}-${index}`} className="py-1 text-[10px] text-faint">
            {day}
          </span>
        ))}
        {days.map((date) => {
          const key = dateKey(date);
          const inMonth = date.getMonth() === month;
          const isToday = key === todayKey;
          const count = scheduled.get(key) ?? 0;
          const hasNote = noteDates.has(key);
          return (
            <button
              key={key}
              type="button"
              onClick={() => select(key)}
              aria-label={`${key}${count ? `, ${count} scheduled` : ""}${
                hasNote ? ", has scratchpad note" : ""
              }`}
              aria-current={isToday ? "date" : undefined}
              className={cn(
                "relative flex h-9 items-center justify-center rounded-md text-[11px] tabular-nums transition-colors hover:bg-selection",
                !inMonth && "text-faint/70",
                isToday && "bg-accent font-semibold text-accent-ink",
                !isToday && inMonth && "text-ink-soft",
              )}
            >
              {date.getDate()}
              {count > 0 ? (
                <span
                  className={cn(
                    "absolute bottom-1.5 h-1 w-1 rounded-full",
                    isToday ? "bg-accent-ink" : "bg-accent",
                  )}
                  aria-hidden="true"
                />
              ) : null}
              {hasNote ? (
                <span
                  className={cn(
                    "absolute bottom-0.5 h-0.5 w-2 rounded-full",
                    isToday ? "bg-accent-ink/60" : "bg-ink/30",
                  )}
                  aria-hidden="true"
                />
              ) : null}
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
