// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { todayKeyInZone } from "@/lib/format";

const navigateMock = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigateMock,
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    user: { id: "u1", timezone: "UTC" },
    settings: {},
    dailyNotes: [],
  }),
}));

import { MiniCalendar } from "@/components/MiniCalendar";
import { makeTask } from "./helpers.js";
import { strictDayRouteDate } from "@/components/CalendarPanel";

afterEach(() => {
  cleanup();
  navigateMock.mockClear();
});

function dayButton(key: string): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>(
    `button[data-date-key="${key}"]`,
  );
  if (!button) throw new Error(`no day button for ${key}`);
  return button;
}

function allDayButtons(): HTMLButtonElement[] {
  return [
    ...document.querySelectorAll<HTMLButtonElement>("button[data-date-key]"),
  ];
}

function shiftKey(key: string, days: number): string {
  const date = new Date(`${key}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

describe("MiniCalendar grid keyboard", () => {
  it("renders the day area as a labelled group with one tab stop (today)", () => {
    render(<MiniCalendar tasks={[]} onSelectDate={vi.fn()} />);
    // Group, not grid: the day buttons have no gridcell semantics to honor.
    const grid = screen.getByRole("group", { name: "Calendar" });
    expect(grid).toBeTruthy();
    expect(screen.queryByRole("grid")).toBeNull();
    const buttons = allDayButtons();
    expect(buttons.length).toBe(42);
    expect(buttons.every((button) => button.tagName === "BUTTON")).toBe(true);
    const stops = buttons.filter((button) => button.tabIndex === 0);
    expect(stops).toHaveLength(1);
    expect(stops[0]?.dataset.dateKey).toBe(todayKeyInZone("UTC"));
    expect(stops[0]?.getAttribute("aria-current")).toBe("date");
  });

  it("ArrowRight/Left/Down move focus by day/week inside the grid", () => {
    render(<MiniCalendar tasks={[]} onSelectDate={vi.fn()} />);
    const today = todayKeyInZone("UTC");
    dayButton(today).focus();

    fireEvent.keyDown(dayButton(today), { key: "ArrowRight" });
    expect(document.activeElement).toBe(dayButton(shiftKey(today, 1)));

    fireEvent.keyDown(dayButton(shiftKey(today, 1)), { key: "ArrowLeft" });
    expect(document.activeElement).toBe(dayButton(today));

    fireEvent.keyDown(dayButton(today), { key: "ArrowDown" });
    expect(document.activeElement).toBe(dayButton(shiftKey(today, 7)));
  });

  it("Home/End jump to the row edges", () => {
    render(<MiniCalendar tasks={[]} onSelectDate={vi.fn()} />);
    const today = todayKeyInZone("UTC");
    const date = new Date(`${today}T00:00:00Z`);
    const offsetFromSunday = date.getUTCDay();
    const rowStart = shiftKey(today, -offsetFromSunday);
    const rowEnd = shiftKey(today, 6 - offsetFromSunday);
    dayButton(today).focus();

    fireEvent.keyDown(dayButton(today), { key: "Home" });
    expect(document.activeElement).toBe(dayButton(rowStart));

    fireEvent.keyDown(dayButton(rowStart), { key: "End" });
    expect(document.activeElement).toBe(dayButton(rowEnd));
  });

  it("stops ArrowUp/Down from reaching App's global task selection", () => {
    render(<MiniCalendar tasks={[]} onSelectDate={vi.fn()} />);
    const today = todayKeyInZone("UTC");
    const onWindowKeyDown = vi.fn();
    window.addEventListener("keydown", onWindowKeyDown);
    try {
      dayButton(today).focus();
      fireEvent.keyDown(dayButton(today), { key: "ArrowDown" });
      expect(document.activeElement).toBe(dayButton(shiftKey(today, 7)));
      expect(onWindowKeyDown).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", onWindowKeyDown);
    }
  });

  it("crossing the month boundary re-anchors and lands focus on the target day", () => {
    render(<MiniCalendar tasks={[]} onSelectDate={vi.fn()} />);
    const buttons = allDayButtons();
    const last = buttons[buttons.length - 1];
    if (!last?.dataset.dateKey) {
      throw new Error("expected a full 42-day grid");
    }
    const afterLast = shiftKey(last.dataset.dateKey, 1);
    last.focus();
    fireEvent.keyDown(last, { key: "ArrowRight" });
    expect(document.activeElement).toBe(dayButton(afterLast));

    // Re-read the first cell of the NEW grid (the old node is gone).
    const newFirst = allDayButtons()[0];
    if (!newFirst?.dataset.dateKey) throw new Error("expected a new grid");
    const beforeFirst = shiftKey(newFirst.dataset.dateKey, -1);
    newFirst.focus();
    fireEvent.keyDown(newFirst, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(dayButton(beforeFirst));
  });

  it("clicking (the Enter/Space button activation) still opens the day", () => {
    const onSelectDate = vi.fn();
    render(<MiniCalendar tasks={[]} onSelectDate={onSelectDate} />);
    const today = todayKeyInZone("UTC");
    fireEvent.click(dayButton(today));
    expect(onSelectDate).toHaveBeenCalledWith(today);
  });

  it("stops ArrowUp/Down on the month buttons but leaves Left/Right native", () => {
    render(<MiniCalendar tasks={[]} onSelectDate={vi.fn()} />);
    const onWindowKeyDown = vi.fn();
    window.addEventListener("keydown", onWindowKeyDown);
    try {
      const prev = screen.getByRole("button", { name: "Previous month" });
      const next = screen.getByRole("button", { name: "Next month" });
      prev.focus();
      fireEvent.keyDown(prev, { key: "ArrowDown" });
      fireEvent.keyDown(prev, { key: "ArrowUp" });
      next.focus();
      fireEvent.keyDown(next, { key: "ArrowDown" });
      expect(onWindowKeyDown).not.toHaveBeenCalled();
      // Left/Right on those buttons are untouched (native behavior).
      fireEvent.keyDown(next, { key: "ArrowRight" });
      expect(onWindowKeyDown).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", onWindowKeyDown);
    }
  });

  it("anchors the grid to the routed month from anchorDateKey", () => {
    render(
      <MiniCalendar tasks={[]} onSelectDate={vi.fn()} anchorDateKey="2031-07-15" />,
    );
    expect(screen.getByText("July 2031")).toBeTruthy();
    expect(dayButton("2031-07-15")).toBeTruthy();
    // Routed stop fallback: today is not in this grid, so the first
    // in-month day is the single tab stop.
    const stops = allDayButtons().filter((button) => button.tabIndex === 0);
    expect(stops).toHaveLength(1);
    expect(stops[0]?.dataset.dateKey).toBe("2031-07-01");
  });

  it("keeps today accent ink when today falls in an adjacent-month cell", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // 2026-04-30 appears in the leading row of the May 2026 grid.
      vi.setSystemTime(new Date("2026-04-30T12:00:00Z"));
      render(
        <MiniCalendar
          tasks={[]}
          onSelectDate={vi.fn()}
          anchorDateKey="2026-05-15"
        />,
      );
      const today = dayButton("2026-04-30");
      expect(today.classList.contains("bg-accent")).toBe(true);
      expect(today.classList.contains("text-accent-ink")).toBe(true);
      expect(today.classList.contains("text-faint")).toBe(false);
      expect(today.classList.contains("touch-min-44")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps today as the stop when the routed month is the current month", () => {
    const today = todayKeyInZone("UTC");
    render(<MiniCalendar tasks={[]} onSelectDate={vi.fn()} anchorDateKey={today} />);
    const stops = allDayButtons().filter((button) => button.tabIndex === 0);
    expect(stops).toHaveLength(1);
    expect(stops[0]?.dataset.dateKey).toBe(today);
  });
});

describe("strictDayRouteDate", () => {
  it("accepts only real calendar dates on /day/<date>", () => {
    expect(strictDayRouteDate("/day/2026-01-05")).toBe("2026-01-05");
    expect(strictDayRouteDate("/day/2024-02-29")).toBe("2024-02-29");
  });

  it("rejects rollover dates, partial shapes, and trailing segments", () => {
    // The parser rolls these over (Feb 30 -> Mar 2); round-trip equality
    // is what rejects them.
    expect(strictDayRouteDate("/day/2026-02-30")).toBeNull();
    expect(strictDayRouteDate("/day/2026-13-01")).toBeNull();
    expect(strictDayRouteDate("/day/2026-1-05")).toBeNull();
    expect(strictDayRouteDate("/day/2026-01-05/actions")).toBeNull();
    // No trailing-slash tolerance: the router does not match it either.
    expect(strictDayRouteDate("/day/2026-01-05/")).toBeNull();
    expect(strictDayRouteDate("/today")).toBeNull();
    expect(strictDayRouteDate("/day/")).toBeNull();
  });

  it("does not mark a day scheduled for a pending-completed recurring occurrence", () => {
    const today = todayKeyInZone("UTC");
    render(
      <MiniCalendar
        tasks={[
          makeTask({
            id: "routine",
            title: "Routine",
            allDay: true,
            dueDate: today,
            nextOccurrenceLocal: today,
            rrule: "FREQ=DAILY",
            completedAt: new Date().toISOString(),
            completedOccurrenceKey: today,
          }),
        ]}
        onSelectDate={vi.fn()}
      />,
    );
    expect(dayButton(today).getAttribute("aria-label")).toBe(today);
  });
});
