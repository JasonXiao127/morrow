// @vitest-environment jsdom
/**
 * Checklist lists: "Clear checked (n)" lives in the header under the
 * list title (not buried in the Checked details), only for checklist
 * lists with completed items, and activating it moves focus to the
 * list title because the button unmounts as the clear lands.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskList } from "@/api";
import { ListPage } from "@/pages/ListPage";

const state = vi.hoisted(() => ({
  mode: "checklist" as string,
  tasks: [] as Task[],
  isPending: false,
  isError: false,
  error: null as unknown,
  clearMutate: vi.fn(),
  complete: vi.fn(),
  reopen: vi.fn(),
}));

function makeTask(overrides: Partial<Task>): Task {
  return {
    id: "task-1",
    title: "Task",
    status: "open",
    listId: "list-1",
    completedAt: null,
    ...overrides,
  } as Task;
}

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock("@/api", () => ({
  apiErrorMessage: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
  authApi: { stepUp: vi.fn(async () => ({ ok: true })) },
  listApi: { members: vi.fn(async () => []) },
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    params: _params,
    ...props
  }: {
    children?: React.ReactNode;
    params?: unknown;
    [key: string]: unknown;
  }) => <a {...props}>{children}</a>,
  useNavigate: () => vi.fn(async () => undefined),
  useParams: () => ({ listId: "list-1" }),
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({ openCapture: vi.fn(), selectTask: vi.fn() }),
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    lists: [
      {
        id: "list-1",
        name: "Groceries",
        title: "Groceries",
        color: "persimmon",
        mode: state.mode,
        pinned: false,
        shared: false,
        rev: 1,
      } as unknown as TaskList,
    ],
    tasks: state.tasks,
    query: { isPending: false },
  }),
  useTaskListData: () => ({
    tasks: state.tasks,
    isPending: state.isPending,
    isError: state.isError,
    error: state.error,
    refetch: vi.fn(),
    hasNextPage: false,
    isFetching: false,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
  }),
  useUpdateList: () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn(async () => ({ id: "list-1" })),
    isPending: false,
  }),
  useDeleteList: () => ({ mutate: vi.fn(), isPending: false }),
  useClearCheckedList: () => ({
    mutate: state.clearMutate,
    isPending: false,
  }),
  useTaskActions: () => ({ complete: state.complete, reopen: state.reopen }),
}));

vi.mock("@/components/DialogFrame", () => ({
  DialogFrame: () => null,
}));

vi.mock("@/components/InlineQuickAdd", () => ({
  InlineQuickAdd: () => null,
}));

vi.mock("@/components/ListHeaderNote", () => ({
  ListHeaderNote: () => null,
}));

vi.mock("@/components/TaskGroup", () => ({
  TaskGroup: () => null,
  CompletedGroup: () => null,
}));

vi.mock("@/components/TaskListStates", () => ({
  LoadMoreButton: () => null,
  TaskListError: () => <div>list-error-state</div>,
  TaskListSkeleton: () => <div>list-skeleton-state</div>,
}));

beforeEach(() => {
  vi.clearAllMocks();
  state.mode = "checklist";
  state.isPending = false;
  state.isError = false;
  state.error = null;
  state.tasks = [
    makeTask({ id: "t-open", title: "Buy milk", status: "open" }),
    makeTask({
      id: "t-done-1",
      title: "Eggs",
      status: "done",
      completedAt: "2026-07-02T00:00:00.000Z",
    }),
    makeTask({
      id: "t-done-2",
      title: "Bread",
      status: "done",
      completedAt: "2026-07-01T00:00:00.000Z",
    }),
  ];
});

afterEach(() => {
  cleanup();
});

describe("ListPage checklist clear-checked header button", () => {
  it("renders Clear checked (n) in the header, not inside Checked details, and focuses the title on activate", () => {
    render(<ListPage />);
    const button = screen.getByRole("button", {
      name: "Clear checked (2)",
    });
    expect(button.className).toContain("min-h-11");
    // Exactly one clear-checked control, and it precedes the Checked group.
    expect(
      screen.getAllByRole("button", { name: /^Clear checked/ }),
    ).toHaveLength(1);
    const checkedSummary = screen.getByText("Checked (2)");
    expect(
      button.compareDocumentPosition(checkedSummary) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(button);
    expect(state.clearMutate).toHaveBeenCalledTimes(1);
    expect(state.clearMutate.mock.calls[0]?.[0]).toMatchObject({
      id: "list-1",
    });
    // Focus moved to the list title target, not dropped on <body>.
    const active = document.activeElement as HTMLElement | null;
    expect(active?.getAttribute("data-list-focus-target")).not.toBeNull();
    expect(active?.textContent).toContain("Groceries");
  });

  it("does not render the header clear button for task lists", () => {
    state.mode = "tasks";
    render(<ListPage />);
    expect(
      screen.queryByRole("button", { name: /^Clear checked/ }),
    ).toBeNull();
  });

  it("shows loading and error states for checklist lists instead of a false empty state", () => {
    state.tasks = [];
    state.isPending = true;
    const view = render(<ListPage />);
    expect(screen.getByText("list-skeleton-state")).toBeTruthy();
    expect(screen.queryByText(/Nothing here yet/)).toBeNull();
    view.rerender(<ListPage />);

    cleanup();
    state.isPending = false;
    state.isError = true;
    state.error = new Error("offline");
    render(<ListPage />);
    expect(screen.getByText("list-error-state")).toBeTruthy();
    expect(screen.queryByText(/Nothing here yet/)).toBeNull();
  });
});
