// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  openCapture: vi.fn(),
  complete: vi.fn(),
  reopen: vi.fn(),
  tasks: [] as unknown[],
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
}));

vi.mock("@/lib/queries", () => ({
  useTaskActions: () => ({
    complete: mocks.complete,
    reopen: mocks.reopen,
    snooze: vi.fn(),
    skip: vi.fn(),
    completing: false,
    snoozing: false,
    skipping: false,
    reopening: false,
  }),
  useAppData: () => ({
    tasks: mocks.tasks,
    lists: [],
    user: { id: "u1", timezone: "UTC" },
    settings: {},
  }),
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({ openCapture: mocks.openCapture }),
}));

import { MonthView } from "@/pages/CalendarPage";
import { makeTask } from "./helpers.js";

function currentMonthDay(dayOfMonth: number) {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(dayOfMonth).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function taskOn(dayOfMonth: number, title: string, id: string) {
  return makeTask({
    id,
    title,
    allDay: true,
    dueDate: currentMonthDay(dayOfMonth),
  });
}

describe("MonthView at phone widths", () => {
  afterEach(() => {
    cleanup();
    mocks.tasks = [];
    mocks.navigate.mockClear();
    mocks.openCapture.mockClear();
    window.sessionStorage.clear();
    window.history.pushState({}, "", "/");
  });

  it("keeps the month heading on one line with a number-only count below sm", () => {
    mocks.tasks = [taskOn(3, "One", "t1")];
    render(<MonthView embedded />);

    // Heading never wraps or truncates below sm: nowrap text at a
    // smaller size, shrink-free (flex-none) so the full month name
    // stays visible instead of being clipped.
    const heading = screen.getByRole("heading", { name: /\w+ \d{4}/ });
    expect(heading.className).toContain("whitespace-nowrap");
    expect(heading.className).toContain("flex-none");
    expect(heading.className).toContain("text-[17px]");
    expect(heading.className).toContain("sm:text-22");
    expect(heading.className).not.toContain("min-w-0");
    expect(heading.className).not.toContain("truncate");

    // The count word is sr-only below sm (number only on screen, full
    // "N scheduled" for assistive tech) and visible from sm up. The
    // count itself no longer truncates: it is shrink-0/nowrap.
    const word = screen.getByText("scheduled");
    expect(word.className).toContain("sr-only");
    expect(word.className).toContain("sm:not-sr-only");
    const count = word.parentElement;
    expect(count?.textContent).toContain("1");
    expect(count?.className).toContain("shrink-0");
    expect(count?.className).toContain("whitespace-nowrap");
    expect(count?.className).not.toContain("truncate");
  });

  it("keeps the +N overflow badge inside its own cell, clear of the next date", () => {
    mocks.tasks = [1, 2, 3, 4, 5].map((n) =>
      taskOn(3, `Task ${n}`, `t${n}`),
    );
    render(<MonthView embedded />);

    // The badge used to sit in flow after a fixed 44px date button in a
    // ~41px cell at 320px, so it spilled into the next cell and read as
    // part of that cell's date numeral. It is now absolutely positioned
    // at the top-right of its own (relative) header/cell wrapper, so its
    // right edge never crosses the cell boundary, and its background +
    // z-index keep it legible over the button's empty corner.
    const badge = screen.getByText("+2");
    const badgeClasses = badge.className.split(/\s+/);
    expect(badgeClasses).toContain("absolute");
    expect(badgeClasses).toContain("right-0");
    expect(badgeClasses).toContain("top-0");
    expect(badgeClasses).toContain("z-10");
    expect(badgeClasses).toContain("bg-surface");
    expect(badge.className).not.toContain("ml-1");
    expect(badge.className).not.toContain("mr-1");
    expect(badge.parentElement?.className).toContain("relative");
    expect(badge.parentElement?.parentElement?.className).toContain(
      "relative",
    );

    // The date button shrinks to the cell width instead of overflowing
    // it (still capped at 44px on wider viewports).
    const dateButton = screen.getByRole("button", { name: /, 5 tasks$/ });
    const buttonClasses = dateButton.className.split(/\s+/);
    expect(buttonClasses).toContain("w-full");
    expect(buttonClasses).toContain("max-w-11");
    expect(buttonClasses).toContain("mx-auto");
    expect(buttonClasses).toContain("h-11");
    expect(buttonClasses).not.toContain("w-11");
  });

  it("collapses task chips to dots below sm (no 1-letter title fragments)", () => {
    mocks.tasks = [taskOn(3, "Buy concert tickets", "t1")];
    render(<MonthView embedded />);

    const title = screen.getByRole("button", { name: "Buy concert tickets" });
    expect(title.className).toContain("max-sm:hidden");
    const complete = screen.getByRole("button", {
      name: "Complete: Buy concert tickets",
    });
    expect(complete.className).toContain("max-sm:hidden");
  });

  it("gives day cells no fixed min-height so empty weeks shrink to the date button", () => {
    mocks.tasks = [taskOn(3, "One", "t1")];
    render(<MonthView embedded />);

    // Class assertion is the layout contract here: jsdom has no layout,
    // so computed heights are unavailable. No cell may carry the old
    // fixed min-h classes; the h-11 date button drives row height.
    const dateButtons = screen.getAllByRole("button", {
      name: /^\d{4}-\d{2}-\d{2}, \d+ tasks?$/,
    });
    expect(dateButtons).toHaveLength(42);
    for (const button of dateButtons) {
      const cell = button.parentElement?.parentElement;
      expect(cell?.className).not.toContain("min-h-[92px]");
      expect(cell?.className).not.toContain("md:min-h-[120px]");
    }
    expect(dateButtons[0]?.className).toContain("h-11");
  });

  it("navigates to the day page when a busy day's date button is tapped", () => {
    mocks.tasks = [taskOn(3, "One", "t1")];
    render(<MonthView embedded />);

    const key = currentMonthDay(3);
    fireEvent.click(
      screen.getByRole("button", { name: `${key}, 1 task` }),
    );
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/day/$date",
      params: { date: key },
    });
    expect(mocks.openCapture).not.toHaveBeenCalled();
  });

  it("still opens capture for an empty day's date button", () => {
    mocks.tasks = [taskOn(3, "One", "t1")];
    render(<MonthView embedded />);

    const key = currentMonthDay(10);
    fireEvent.click(
      screen.getByRole("button", { name: `${key}, 0 tasks` }),
    );
    expect(mocks.openCapture).toHaveBeenCalledWith(null, { date: key });
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("renders a pending-completed recurring occurrence as done, not open", () => {
    const day = currentMonthDay(3);
    mocks.tasks = [
      makeTask({
        id: "routine",
        title: "Routine",
        allDay: true,
        dueDate: day,
        nextOccurrenceLocal: day,
        rrule: "FREQ=DAILY",
        completedAt: new Date().toISOString(),
        completedOccurrenceKey: day,
        pendingSync: true,
      }),
    ];
    render(<MonthView embedded />);

    const toggle = screen.getByRole("button", {
      name: "Mark incomplete: Routine",
    });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(
      screen.queryByRole("button", { name: "Complete: Routine" }),
    ).toBeNull();
  });

  it("initializes the anchor from the stored session month", () => {
    window.sessionStorage.setItem("morrow.month-anchor", "2031-07");
    render(<MonthView embedded />);
    expect(screen.getByRole("heading", { name: "July 2031" })).toBeTruthy();
  });

  it("writes the anchor to session storage on prev/next shifts", () => {
    render(<MonthView embedded />);
    const now = new Date();
    const pad2 = (value: number) => String(value).padStart(2, "0");
    const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const expectedNext = `${nextMonth.getFullYear()}-${pad2(nextMonth.getMonth() + 1)}`;

    fireEvent.click(screen.getByRole("button", { name: "Next month" }));
    expect(window.sessionStorage.getItem("morrow.month-anchor")).toBe(
      expectedNext,
    );

    const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const expectedPrev = `${prevMonth.getFullYear()}-${pad2(prevMonth.getMonth() + 1)}`;
    fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
    fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
    expect(window.sessionStorage.getItem("morrow.month-anchor")).toBe(
      expectedPrev,
    );
  });

  it("prefers a valid ?date= search month over the stored anchor", () => {
    window.sessionStorage.setItem("morrow.month-anchor", "2031-07");
    window.history.pushState({}, "", "/upcoming?view=month&date=2032-01-15");
    render(<MonthView embedded />);
    expect(screen.getByRole("heading", { name: "January 2032" })).toBeTruthy();
  });

  it("ignores an out-of-range stored month and falls back to today", () => {
    window.sessionStorage.setItem("morrow.month-anchor", "2031-13");
    render(<MonthView embedded />);
    const now = new Date();
    const label = now.toLocaleDateString(undefined, {
      month: "long",
      year: "numeric",
    });
    expect(screen.getByRole("heading", { name: label })).toBeTruthy();
  });
});
