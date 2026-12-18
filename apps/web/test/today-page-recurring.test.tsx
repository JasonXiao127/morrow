// @vitest-environment jsdom
/**
 * Multi-occurrence routines: after completing an earlier occurrence today,
 * the server advances nextOccurrenceAt to a later same-day occurrence and
 * returns the task open. Today must keep that next occurrence in the open
 * list instead of filtering every recurring task with completedAt today.
 */
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapData, Task } from "@/api";
import { TodayPage } from "@/pages/TodayPage";

const state = vi.hoisted(() => ({
  tasks: [] as Task[],
  bootstrapTasks: [] as Task[],
  zone: "UTC",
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

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    lists: [],
    tasks: state.bootstrapTasks,
    dailyNotes: [],
    tags: [],
    taskTags: [],
    settings: {},
    user: { id: "u1", timezone: state.zone },
    bootstrap: { lists: [], tasks: state.bootstrapTasks } as BootstrapData,
  }),
  useTaskListData: () => ({
    tasks: state.tasks,
    isPending: false,
    isError: false,
    error: null,
    isFetching: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
  }),
}));

vi.mock("@/lib/mcp", () => ({
  canUseMcpProposals: () => false,
}));

vi.mock("@/lib/hermes", () => ({
  useHermesSettings: () => ({ data: { available: false } }),
}));

vi.mock("@/lib/proposals", () => ({
  usePendingProposals: () => ({ data: { proposals: [] } }),
  usePlanMyDay: () => ({ isPending: false, mutate: vi.fn() }),
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({
    openCapture: vi.fn(),
    openProposal: vi.fn(),
    openHermesWithPrompt: vi.fn(),
    openCalendar: vi.fn(),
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
  TaskGroup: ({
    title,
    tasks,
  }: {
    title?: ReactNode;
    tasks: Task[];
  }) => (
    <section data-testid={`open-group-${String(title)}`}>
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

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
  state.zone = "UTC";
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("TodayPage recurring multi-occurrence completion", () => {
  it("keeps the next same-day occurrence open after an earlier completion", () => {
    const task = makeTask({
      id: "multi-today",
      title: "Check messages",
      rrule: "RRULE:FREQ=DAILY;BYHOUR=9,17",
      dueAt: "2026-12-15T17:00:00.000Z",
      nextOccurrenceAt: "2026-12-15T17:00:00.000Z",
      completedAt: "2026-12-15T09:05:00.000Z",
    });
    state.tasks = [task];
    state.bootstrapTasks = [task];

    render(<TodayPage />);

    expect(screen.getByTestId("open-multi-today")).toBeTruthy();
    expect(screen.getByTestId("open-group-Today").textContent).toContain(
      "Check messages",
    );
  });

  it("hides a locally completed occurrence from the open list", () => {
    const task = makeTask({
      id: "pending-today",
      title: "Pending routine",
      rrule: "FREQ=DAILY",
      dueAt: "2026-12-15T17:00:00.000Z",
      nextOccurrenceAt: "2026-12-15T17:00:00.000Z",
      completedAt: "2026-12-15T11:00:00.000Z",
      completedOccurrenceKey: "2026-12-15T17:00:00.000Z",
      pendingSync: true,
    });
    state.tasks = [task];
    state.bootstrapTasks = [task];

    render(<TodayPage />);

    expect(screen.queryByTestId("open-pending-today")).toBeNull();
  });
});
