// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CommandPalette } from "@/components/CommandPalette";

// cmdk observes the list size; jsdom has no ResizeObserver.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(globalThis, "ResizeObserver", {
  value: ResizeObserverStub,
  writable: true,
});
Object.defineProperty(Element.prototype, "scrollIntoView", {
  value: () => {},
  writable: true,
});

const state = vi.hoisted(() => ({
  undo: vi.fn(),
  navigate: vi.fn(),
  task: {
    id: "task-palette",
    title: "QAWV-palette-probe",
    notes: "",
    status: "open",
    allDay: false,
    listId: null,
    dueAt: null,
    dueDate: null,
    nextOccurrenceAt: null,
    nextOccurrenceLocal: null,
    rrule: null,
  },
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => state.navigate,
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    lists: [],
    tasks: [state.task],
    user: { role: "owner", timezone: "UTC" },
  }),
  useSearchTasks: () => ({
    data: { tasks: [state.task] },
    isFetching: false,
    isError: false,
  }),
  useTaskActions: () => ({
    complete: vi.fn(),
    snooze: vi.fn(),
    skip: vi.fn(),
  }),
  useTaskDetail: () => ({ data: null }),
}));

vi.mock("@/lib/undo", () => ({
  useUndoState: () => ({
    canUndo: true,
    label: `capture of “${state.task.title}”`,
    undo: state.undo,
  }),
}));

vi.mock("@/lib/theme", () => ({
  useTheme: () => ({ toggle: vi.fn() }),
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({
    selectedTaskId: null,
    openCapture: vi.fn(),
    openAssistant: vi.fn(),
  }),
}));

vi.mock("@/components/DialogFrame", () => ({
  DialogFrame: ({ children }: { children?: ReactNode }) => (
    <div role="dialog">{children}</div>
  ),
}));

afterEach(() => {
  cleanup();
  state.undo.mockClear();
  state.navigate.mockClear();
});

describe("command palette undo ranking", () => {
  it("does not surface the destructive undo action in a task-title search", async () => {
    render(<CommandPalette open onOpenChange={vi.fn()} />);
    const input = screen.getByLabelText("Search tasks or commands");

    fireEvent.change(input, { target: { value: state.task.title } });

    await waitFor(() => {
      expect(screen.getAllByText(state.task.title).length).toBeGreaterThan(0);
    });
    // The undo label embeds the task title via `keywords`; without the fix
    // cmdk ranked "Undo capture of …" above the task result, so pressing Enter
    // deleted the just-captured task.
    expect(screen.queryByText(/Undo/)).toBeNull();
    expect(state.undo).not.toHaveBeenCalled();
  });

  it("still finds the undo command when searching for 'undo'", async () => {
    render(<CommandPalette open onOpenChange={vi.fn()} />);
    const input = screen.getByLabelText("Search tasks or commands");

    fireEvent.change(input, { target: { value: "undo" } });

    await waitFor(() => {
      expect(screen.getByText(/Undo/)).toBeTruthy();
    });
  });
});
