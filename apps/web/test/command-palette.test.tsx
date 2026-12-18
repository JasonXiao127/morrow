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
  role: "owner",
  mcpTenancy: "owner",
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
  remoteTasks: [] as Array<Record<string, unknown>>,
  localTasks: [] as Array<Record<string, unknown>>,
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => state.navigate,
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    lists: [
      { id: "list-work", name: "Work", headerNote: "Quarterly plan" },
    ],
    tasks: [state.task, ...state.localTasks],
    dailyNotes: [
      { date: "2026-12-01", content: "Call the dentist about the crown" },
    ],
    user: { role: state.role, timezone: "UTC" },
    bootstrap: {
      user: { role: state.role },
      mcpTenancy: state.mcpTenancy,
    },
  }),
  useSearchTasks: () => ({
    data: { tasks: [state.task, ...state.remoteTasks] },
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
    openCalendar: vi.fn(),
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
  state.role = "owner";
  state.mcpTenancy = "owner";
  state.remoteTasks = [];
  state.localTasks = [];
});

describe("command palette proposal tenancy", () => {
  it("shows proposal commands to a member in per-user tenancy", () => {
    state.role = "member";
    state.mcpTenancy = "per_user";
    render(<CommandPalette open onOpenChange={vi.fn()} />);

    expect(screen.getByText("Proposal inbox")).toBeTruthy();
    expect(screen.getByText("Plan my day")).toBeTruthy();
  });

  it("searches lists and daily scratchpads in their own groups", async () => {
    render(<CommandPalette open onOpenChange={vi.fn()} />);
    fireEvent.change(
      screen.getByLabelText("Search tasks or commands"),
      { target: { value: "dentist" } },
    );
    expect(await screen.findByText("Call the dentist about the crown")).toBeTruthy();
    expect(screen.getByText("Daily Scratchpads")).toBeTruthy();

    fireEvent.change(
      screen.getByLabelText("Search tasks or commands"),
      { target: { value: "quarterly" } },
    );
    expect(await screen.findByText("Work")).toBeTruthy();
    expect(screen.getByText("Quarterly plan")).toBeTruthy();
    expect(screen.getByText("Lists")).toBeTruthy();
  });

  it("offers the three quick actions", () => {
    render(<CommandPalette open onOpenChange={vi.fn()} />);
    expect(screen.getByText("New reminder")).toBeTruthy();
    expect(screen.getByText("Jump to date")).toBeTruthy();
    expect(screen.getByText("Open Today’s Scratchpad")).toBeTruthy();
  });

  it("hides proposal commands from a member in owner tenancy", () => {
    state.role = "member";
    state.mcpTenancy = "owner";
    render(<CommandPalette open onOpenChange={vi.fn()} />);

    expect(screen.queryByText("Proposal inbox")).toBeNull();
    expect(screen.queryByText("Plan my day")).toBeNull();
  });
});

describe("command palette search", () => {
  it("finds the quick-create command by its visible label", async () => {
    render(<CommandPalette open onOpenChange={vi.fn()} />);
    const input = screen.getByLabelText("Search tasks or commands");

    fireEvent.change(input, { target: { value: "add a task" } });

    await waitFor(() => {
      expect(
        screen.getByRole("option", { name: /Add a task/i }),
      ).toBeTruthy();
    });
    expect(screen.queryByText(/No matches/)).toBeNull();
  });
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

  it("filters pending recurring completions using the local task over the raw server row", async () => {
    // The local bootstrap row has the optimistic completion; GET /api/search
    // returns the raw server row (status open, completedAt null).
    state.localTasks = [
      {
        ...state.task,
        id: "task-pending-remote",
        title: "PaletteEcho pending",
        allDay: true,
        dueDate: "2026-12-01",
        nextOccurrenceLocal: "2026-12-01",
        rrule: "FREQ=DAILY",
        completedAt: "2026-12-01T11:00:00.000Z",
        completedOccurrenceKey: "2026-12-01",
        pendingSync: true,
      },
    ];
    state.remoteTasks = [
      {
        ...state.task,
        id: "task-pending-remote",
        title: "PaletteEcho pending",
        allDay: true,
        dueDate: "2026-12-01",
        nextOccurrenceLocal: "2026-12-01",
        rrule: "FREQ=DAILY",
        status: "open",
        completedAt: null,
      },
      {
        ...state.task,
        id: "task-open-remote",
        title: "PaletteEcho visible",
      },
    ];
    render(<CommandPalette open onOpenChange={vi.fn()} />);
    const input = screen.getByLabelText("Search tasks or commands");

    fireEvent.change(input, { target: { value: "PaletteEcho" } });

    expect(await screen.findByText("PaletteEcho visible")).toBeTruthy();
    expect(screen.queryByText("PaletteEcho pending")).toBeNull();
  });
});
