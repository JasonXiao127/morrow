import { useMemo } from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { CalendarDays, FileText } from "lucide-react";
import type { Task } from "@/api";
import {
  dateKey,
  formatGroupDate,
  isOpenTaskForDisplay,
  parseDateKey,
  sortTasks,
  taskDayKey,
  todayKeyInZone,
} from "@/lib/format";
import { useAppData } from "@/lib/queries";
import { MiniCalendar } from "./MiniCalendar";
import { useShell } from "./shell-context";

/**
 * Strict `/day/<date>` route date: the shared parser plus a round-trip
 * equality check, so impossible calendar dates the parser rolls over
 * (2026-02-30) and partial shapes are rejected, not shape-matched. No
 * trailing-slash tolerance: the router treats a trailing slash as an
 * index path and does not match `/day/$date`, so accepting it here would
 * show an agenda for a route the router 404s.
 */
export function strictDayRouteDate(pathname: string): string | null {
  if (!pathname.startsWith("/day/")) return null;
  const raw = pathname.slice("/day/".length);
  const parsed = parseDateKey(raw);
  return parsed && dateKey(parsed) === raw ? raw : null;
}

/**
 * Calendar tab: the month grid plus an "On this day" preview. Selecting a day
 * opens `/day/YYYY-MM-DD`; task titles open the Inspector without leaving the
 * calendar.
 */
export function CalendarPanel({ tasks }: { tasks: Task[] }) {
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { dailyNotes, user } = useAppData();
  const { selectTask } = useShell();
  const zone = user?.timezone ?? undefined;
  const routeDate = strictDayRouteDate(pathname);
  const selectedDate = routeDate ?? todayKeyInZone(zone);
  // Agenda gate: the "On this day" preview only belongs on a strict
  // /day/<date> route. A manually opened rail elsewhere shows the
  // mini-calendar only (the fallback-today agenda would otherwise always
  // ride along).
  const showAgenda = routeDate !== null;
  const note = dailyNotes.find((candidate) => candidate.date === selectedDate);
  const dayTasks = useMemo(
    () =>
      tasks
        .filter(
          (task) =>
            isOpenTaskForDisplay(task, zone) &&
            taskDayKey(task, zone) === selectedDate,
        )
        .sort(sortTasks),
    [selectedDate, tasks, zone],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 px-2 pb-2 pt-3">
        <MiniCalendar
          // Remount keyed by the routed month so the grid anchor follows
          // /day/* navigation; browsing inside one routed month keeps its
          // anchor because the key does not change.
          key={showAgenda ? selectedDate.slice(0, 7) : "default-month"}
          anchorDateKey={showAgenda ? selectedDate : null}
          selectedDateKey={showAgenda ? selectedDate : null}
          tasks={tasks}
          onSelectDate={(date) => {
            void navigate({ to: "/day/$date", params: { date } });
          }}
        />
      </div>
      {showAgenda ? (
      <div className="min-h-0 flex-1 overflow-y-auto border-t border-hairline px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <p className="label-caps">On this day</p>
          <button
            type="button"
            className="btn btn-ghost min-h-8 px-2 text-12 text-accent hover:bg-accent-soft/60"
            onClick={() =>
              void navigate({
                to: "/day/$date",
                params: { date: selectedDate },
              })
            }
          >
            Open day
          </button>
        </div>
        <p className="serif mt-1 text-17 text-ink">
          {formatGroupDate(selectedDate, new Date(), zone)}
        </p>

        {note?.content.trim() ? (
          <div className="mt-3 rounded-md border border-hairline bg-canvas/60 px-3 py-2">
            <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-faint">
              <FileText className="h-3 w-3" aria-hidden="true" />
              Scratchpad
            </p>
            <p className="mt-1 line-clamp-2 whitespace-pre-line text-12 leading-relaxed text-ink-soft">
              {note.content.trim()}
            </p>
          </div>
        ) : null}

        {dayTasks.length === 0 ? (
          <p className="mt-4 flex items-center gap-2 text-13 text-muted">
            <CalendarDays className="h-4 w-4 text-faint" aria-hidden="true" />
            Nothing scheduled for this day.
          </p>
        ) : (
          <ul className="mt-3 border-t border-hairline">
            {dayTasks.map((task) => (
              <li key={task.id} className="border-b border-hairline last:border-b-0">
                <button
                  type="button"
                  className="touch-min-44 flex min-h-10 w-full items-center gap-2 py-2 text-left text-13 text-ink-soft hover:text-ink"
                  onClick={() => selectTask(task.id)}
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{task.title}</span>
                  {task.notes?.trim() ? (
                    <FileText className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden="true" />
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      ) : null}
    </div>
  );
}
