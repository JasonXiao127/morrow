// @vitest-environment jsdom
/**
 * A locally/offline-completed recurring occurrence stays status-open until
 * the outbox advances the series. Day, Upcoming and the calendar rail agenda
 * must not render it as open (Today already hides it), and Day surfaces it in
 * Completed instead.
 */
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapData, Task } from "@/api";
import { DayPage } from "@/pages/DayPage";
import { UpcomingPage } from "@/pages/UpcomingPage";
import { CalendarPanel } from "@/components/CalendarPanel";

const state = vi.hoisted(() => ({
  tasks: [] as Task[],
  tasksInView: [] as Task[],
  zone: "UTC",
  dayDate: "2026-12-15",
  searchStr: "",
}));

function makeTask(overrides: Partial<Task>): Task {
  return {
    id: "task-1",
    title: "Task",
    status: "open",
    allDay: false,
    listId: null,
    dueAt: null,
    dueDate: null,
    nextOccurrenceAt: null,
    nextOccurrenceLocal: null,
    rrule: null,
    completedAt: null,
    ...overrides,
  };
}

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    ...props
  }: {
    children?: ReactNode;
    [key: string]: unknown;
  }) => <a {...props}>{children}</a>,
  useNavigate: () => vi.fn(),
  useParams: () => ({ date: state.dayDate }),
  useRouterState: ({
    select,
  }: {
    select: (arg: {
      location: { pathname: string; searchStr: string };
    }) => unknown;
  }) =>
    select({
      location: {
        pathname: `/day/${state.dayDate}`,
        searchStr: state.searchStr,
      },
    }),
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    lists: [],
    tasks: state.tasks,
    dailyNotes: [],
    tags: [],
    taskTags: [],
    settings: {},
    user: { id: "u1", timezone: state.zone },
    bootstrap: { lists: [], tasks: state.tasks } as BootstrapData,
    query: { isPending: false },
  }),
  useTaskListData: () => ({
    tasks: state.tasksInView,
    isPending: false,
    isError: false,
    error: null,
    isFetching: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
  }),
  useTaskActions: () => ({
    complete: vi.fn(),
    reopen: vi.fn(),
    snooze: vi.fn(),
    skip: vi.fn(),
    completing: false,
    snoozing: false,
    skipping: false,
    reopening: false,
  }),
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({
    openCapture: vi.fn(),
    selectTask: vi.fn(),
  }),
}));

vi.mock("@/components/DailyScratchpad", () => ({
  DailyScratchpad: () => null,
}));

vi.mock("@/components/EmptyState", () => ({
  EmptyState: () => <div data-testid="empty-state" />,
}));

vi.mock("@/components/InlineQuickAdd", () => ({
  InlineQuickAdd: () => null,
}));

vi.mock("@/components/PageHeader", () => ({
  PageHeader: ({ title }: { title?: ReactNode }) => (
    <h1 data-testid="page-title">{title}</h1>
  ),
}));

vi.mock("@/components/TaskGroup", () => ({
  TaskGroup: ({ tasks }: { tasks: Task[] }) => (
    <section data-testid="open-group">
      {tasks.map((task) => (
        <span key={task.id} data-testid={`open-${task.id}`}>
          {task.title}
        </span>
      ))}
    </section>
  ),
  CompletedGroup: ({ tasks }: { tasks: Task[] }) => (
    <section data-testid="completed-group">
      {tasks.map((task) => (
        <span key={task.id} data-testid={`completed-${task.id}`}>
          {task.title}
        </span>
      ))}
    </section>
  ),
}));

vi.mock("@/components/TaskListStates", () => ({
  LoadMoreButton: () => null,
  TaskListError: () => null,
  TaskListSkeleton: () => null,
}));

vi.mock("@/components/MiniCalendar", () => ({
  MiniCalendar: () => null,
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
  state.zone = "UTC";
  state.dayDate = "2026-12-15";
  state.searchStr = "";
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function pendingRoutine(): Task {
  return makeTask({
    id: "pending-routine",
    title: "Pending routine",
    allDay: true,
    dueDate: "2026-12-15",
    nextOccurrenceLocal: "2026-12-15",
    rrule: "FREQ=DAILY",
    completedAt: "2026-12-15T11:00:00.000Z",
    completedOccurrenceKey: "2026-12-15",
    pendingSync: true,
  });
}

describe("pending recurring completion across secondary views", () => {
  it("hides it from Day's open list and shows it under Completed", () => {
    const task = pendingRoutine();
    state.tasks = [task];
    state.tasksInView = [task];

    render(<DayPage />);

    expect(screen.queryByTestId("open-pending-routine")).toBeNull();
    expect(screen.getByTestId("completed-pending-routine")).toBeTruthy();
  });

  it("hides it from Upcoming's date-filtered bootstrap list", () => {
    const task = pendingRoutine();
    state.tasks = [task];
    state.tasksInView = [task];
    state.searchStr = "date=2026-12-15";

    render(<UpcomingPage />);

    expect(screen.queryByTestId("open-pending-routine")).toBeNull();
  });

  it("hides it from the calendar rail agenda", () => {
    const task = pendingRoutine();
    state.tasks = [task];
    state.tasksInView = [task];

    render(<CalendarPanel tasks={[task]} />);

    expect(
      screen.getByText("Nothing scheduled for this day."),
    ).toBeTruthy();
    expect(screen.queryByText("Pending routine")).toBeNull();
  });

  it("still renders a genuinely open task in these views", () => {
    const openTask = makeTask({
      id: "open-task",
      title: "Open task",
      allDay: true,
      dueDate: "2026-12-15",
      nextOccurrenceLocal: "2026-12-15",
      rrule: "FREQ=DAILY",
      completedAt: "2026-12-14T11:00:00.000Z",
    });
    state.tasks = [openTask];
    state.tasksInView = [openTask];

    render(<DayPage />);

    expect(screen.getByTestId("open-open-task")).toBeTruthy();
  });
});
