// @vitest-environment jsdom
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  reopen: vi.fn(),
  snooze: vi.fn(),
  skip: vi.fn(),
  navigate: vi.fn(),
  selectTask: vi.fn(),
  state: { selectedTaskId: null as string | null },
  update: {
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    isPending: false,
  },
  remove: {
    mutate: vi.fn(),
    isPending: false,
  },
  triage: {
    mutate: vi.fn(),
    isPending: false,
  },
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
}));

vi.mock("@/lib/queries", () => ({
  useTaskActions: () => ({
    complete: mocks.complete,
    reopen: mocks.reopen,
    snooze: mocks.snooze,
    skip: mocks.skip,
    completing: false,
    snoozing: false,
    skipping: false,
    reopening: false,
  }),
  useDeleteTask: () => mocks.remove,
  useUpdateTask: () => mocks.update,
  useSendTaskToScratchpad: () => mocks.triage,
  useAppData: () => ({
    user: { id: "u1", timezone: "UTC" },
    dailyNotes: [],
  }),
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({
    selectedTaskId: mocks.state.selectedTaskId,
    selectTask: mocks.selectTask,
  }),
}));

vi.mock("@/components/DialogFrame", () => ({
  DialogFrame: ({
    open,
    children,
  }: {
    open: boolean;
    children?: ReactNode;
  }) => (open ? <div role="dialog">{children}</div> : null),
}));

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(globalThis, "ResizeObserver", {
  value: ResizeObserverStub,
  writable: true,
});
Object.defineProperty(Element.prototype, "hasPointerCapture", {
  value: () => false,
  writable: true,
});
Object.defineProperty(Element.prototype, "setPointerCapture", {
  value: () => {},
  writable: true,
});
Object.defineProperty(Element.prototype, "releasePointerCapture", {
  value: () => {},
  writable: true,
});
Object.defineProperty(Element.prototype, "scrollIntoView", {
  value: () => {},
  writable: true,
});

import { CompletedGroup } from "@/components/TaskGroup";
import { TaskRow } from "@/components/TaskRow";
import { makeTask } from "./helpers.js";

afterEach(() => {
  cleanup();
  mocks.complete.mockClear();
  mocks.reopen.mockClear();
  mocks.navigate.mockClear();
  mocks.selectTask.mockClear();
  mocks.state.selectedTaskId = null;
  mocks.update.mutateAsync.mockReset();
  mocks.update.mutate.mockClear();
  mocks.triage.mutate.mockClear();
});

describe("completed reminder reopen", () => {
  it("enables the row checkbox for a done task and reopens it", () => {
    render(
      <TaskRow task={makeTask({ status: "done", title: "Done task" })} lists={[]} />,
    );
    const checkbox = screen.getByRole("button", {
      name: "Mark incomplete: Done task",
    }) as HTMLButtonElement;
    expect(checkbox.disabled).toBe(false);
    fireEvent.click(checkbox);
    expect(mocks.reopen).toHaveBeenCalledTimes(1);
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("keeps the checkbox completing an open task", () => {
    render(<TaskRow task={makeTask({ title: "Open task" })} lists={[]} />);
    fireEvent.click(
      screen.getByRole("button", { name: "Complete: Open task" }),
    );
    expect(mocks.complete).toHaveBeenCalledTimes(1);
    expect(mocks.reopen).not.toHaveBeenCalled();
  });

  it("treats a recurring routine completed today as done in the Completed group and reopens it", () => {
    render(
      <CompletedGroup
        tasks={[
          makeTask({
            title: "Meditate",
            status: "open",
            rrule: "RRULE:FREQ=DAILY",
            completedAt: new Date().toISOString(),
          }),
        ]}
        lists={[]}
      />,
    );
    const checkbox = screen.getByRole("button", {
      name: "Mark incomplete: Meditate",
    });
    expect(checkbox.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(checkbox);
    expect(mocks.reopen).toHaveBeenCalledTimes(1);
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("keeps tomorrow's occurrence of that routine open outside the Completed group", () => {
    render(
      <TaskRow
        task={makeTask({
          title: "Meditate",
          status: "open",
          rrule: "RRULE:FREQ=DAILY",
          completedAt: new Date().toISOString(),
        })}
        lists={[]}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Complete: Meditate" }),
    ).toBeTruthy();
  });

  it("allows reopening from the Completed group used by Today and lists", () => {
    render(
      <CompletedGroup
        tasks={[makeTask({ status: "done", title: "Grouped done" })]}
        lists={[]}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Mark incomplete: Grouped done" }),
    );
    expect(mocks.reopen).toHaveBeenCalledTimes(1);
  });
});

describe("single-line reminder rows", () => {
  it("selects the reminder when the row body is clicked", () => {
    render(<TaskRow task={makeTask({ title: "Water plants" })} lists={[]} />);

    fireEvent.click(screen.getByText("Water plants"));

    expect(mocks.selectTask).toHaveBeenCalledWith("task-1");
  });

  it("omits an implied All day badge and keeps recurrence inline", () => {
    render(
      <TaskRow
        task={makeTask({
          title: "Meditate",
          allDay: true,
          dueDate: "2026-12-06",
          rrule: "RRULE:FREQ=DAILY",
        })}
        lists={[]}
      />,
    );

    expect(screen.queryByText("All day")).toBeNull();
    expect(screen.getByText(/Every day/)).toBeTruthy();
  });

  it("shows the list dot and short name only when showList is set", () => {
    const lists = [
      { id: "list-1", name: "A very long project name", color: "moss" },
    ];
    const { rerender } = render(
      <TaskRow
        task={makeTask({ title: "With list", listId: "list-1" })}
        lists={lists}
        showList
      />,
    );
    expect(screen.getByText("A very long project name")).toBeTruthy();

    rerender(
      <TaskRow
        task={makeTask({ title: "With list", listId: "list-1" })}
        lists={lists}
      />,
    );
    expect(screen.queryByText("A very long project name")).toBeNull();
  });
});

describe("note indicator on reminders", () => {
  it("shows no note icon when the note is empty", () => {
    render(
      <TaskRow task={makeTask({ title: "No note", notes: "   " })} lists={[]} />,
    );
    expect(screen.queryByRole("button", { name: "Edit note: No note" })).toBeNull();
  });

  it("shows a note icon whose tooltip is the first 120 characters", () => {
    const notes = `${"a".repeat(120)}REST-OF-THE-NOTE`;
    render(<TaskRow task={makeTask({ title: "Packed bag", notes })} lists={[]} />);

    const indicator = screen.getByRole("button", {
      name: "Edit note: Packed bag",
    });
    expect(indicator.getAttribute("title")).toBe("a".repeat(120));
    expect(screen.queryByText("REST-OF-THE-NOTE")).toBeNull();
  });

  it("opens an inline editor from the note icon", () => {
    render(
      <TaskRow
        task={makeTask({
          title: "Packed bag",
          notes: "Passport and charger\nSecond line",
        })}
        lists={[]}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Edit note: Packed bag" }),
    );

    const editor = screen.getByRole("textbox", {
      name: "Note for Packed bag",
    }) as HTMLTextAreaElement;
    expect(editor.value).toBe("Passport and charger\nSecond line");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("saves on Enter without Shift", async () => {
    mocks.update.mutateAsync.mockResolvedValue({});
    render(
      <TaskRow
        task={makeTask({ title: "Call Sam", notes: "Old note" })}
        lists={[]}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Edit note: Call Sam" }),
    );
    const editor = screen.getByRole("textbox", { name: "Note for Call Sam" });
    fireEvent.change(editor, { target: { value: "Ask about Saturday" } });
    fireEvent.keyDown(editor, { key: "Enter" });

    await waitFor(() =>
      expect(mocks.update.mutateAsync).toHaveBeenCalledWith({
        task: expect.objectContaining({ id: "task-1" }),
        patch: { notes: "Ask about Saturday" },
        label: "Note saved.",
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Note for Call Sam" }),
      ).toBeNull(),
    );
  });

  it("cancels on Escape without saving", () => {
    render(<TaskRow task={makeTask({ title: "Call Sam" })} lists={[]} />);

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Call Sam" }),
    );
    fireEvent.click(screen.getByText("Add note"));
    const editor = screen.getByRole("textbox", { name: "Note for Call Sam" });
    fireEvent.change(editor, { target: { value: "Draft only" } });
    fireEvent.keyDown(editor, { key: "Escape" });

    expect(
      screen.queryByRole("textbox", { name: "Note for Call Sam" }),
    ).toBeNull();
    expect(mocks.update.mutateAsync).not.toHaveBeenCalled();
  });

  it("clears the note when saving only whitespace", async () => {
    mocks.update.mutateAsync.mockResolvedValue({});
    render(
      <TaskRow
        task={makeTask({ title: "Call Sam", notes: "Old note" })}
        lists={[]}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Edit note: Call Sam" }),
    );
    const editor = screen.getByRole("textbox", { name: "Note for Call Sam" });
    fireEvent.change(editor, { target: { value: "   " } });
    fireEvent.keyDown(editor, { key: "Enter" });

    await waitFor(() =>
      expect(mocks.update.mutateAsync).toHaveBeenCalledWith({
        task: expect.objectContaining({ id: "task-1" }),
        patch: { notes: null },
        label: "Note cleared.",
      }),
    );
  });

  it("opens the same inline editor from the actions menu", async () => {
    render(
      <TaskRow
        task={makeTask({ title: "Call Sam", notes: "Old note" })}
        lists={[]}
      />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Call Sam" }),
    );
    fireEvent.click(await screen.findByText("Edit note"));

    const editor = (await screen.findByRole("textbox", {
      name: "Note for Call Sam",
    })) as HTMLTextAreaElement;
    expect(editor.value).toBe("Old note");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("inline quick rename", () => {
  it("renames from a double-click on the title with Enter", async () => {
    mocks.update.mutateAsync.mockResolvedValue({});
    render(<TaskRow task={makeTask({ title: "Call Sam" })} lists={[]} />);

    fireEvent.doubleClick(screen.getByText("Call Sam"));
    const editor = screen.getByRole("textbox", {
      name: "Rename Call Sam",
    }) as HTMLInputElement;
    expect(editor.value).toBe("Call Sam");

    fireEvent.change(editor, { target: { value: "Call Samir" } });
    fireEvent.keyDown(editor, { key: "Enter" });

    await waitFor(() =>
      expect(mocks.update.mutateAsync).toHaveBeenCalledWith({
        task: expect.objectContaining({ id: "task-1" }),
        patch: { title: "Call Samir" },
        label: "Renamed.",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("textbox", { name: "Rename Call Sam" })).toBeNull(),
    );
  });

  it("opens quick rename with E on the selected row", () => {
    mocks.state.selectedTaskId = "task-1";
    render(<TaskRow task={makeTask({ title: "Call Sam" })} lists={[]} />);

    fireEvent.keyDown(document, { key: "e" });

    expect(
      screen.getByRole("textbox", { name: "Rename Call Sam" }),
    ).toBeTruthy();
  });

  it("cancels quick rename on Escape without saving", () => {
    render(<TaskRow task={makeTask({ title: "Call Sam" })} lists={[]} />);

    fireEvent.doubleClick(screen.getByText("Call Sam"));
    const editor = screen.getByRole("textbox", { name: "Rename Call Sam" });
    fireEvent.change(editor, { target: { value: "Draft title" } });
    fireEvent.keyDown(editor, { key: "Escape" });

    expect(
      screen.queryByRole("textbox", { name: "Rename Call Sam" }),
    ).toBeNull();
    expect(mocks.update.mutateAsync).not.toHaveBeenCalled();
  });

  it("keeps the editor and error for an empty title", async () => {
    render(<TaskRow task={makeTask({ title: "Call Sam" })} lists={[]} />);

    fireEvent.doubleClick(screen.getByText("Call Sam"));
    const editor = screen.getByRole("textbox", { name: "Rename Call Sam" });
    fireEvent.change(editor, { target: { value: "   " } });
    fireEvent.keyDown(editor, { key: "Enter" });

    expect(screen.getByRole("alert").textContent).toContain(
      "A reminder needs a title.",
    );
    expect(mocks.update.mutateAsync).not.toHaveBeenCalled();
  });
});

describe("Inbox triage actions", () => {
  it("sends a reminder and its note to today's scratchpad", () => {
    render(
      <TaskRow
        task={makeTask({
          title: "Sort mail",
          notes: "Keep the stamped envelope",
        })}
        lists={[]}
        triage
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Send Sort mail to today’s scratchpad",
      }),
    );

    expect(mocks.triage.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        existing: "",
        date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        task: expect.objectContaining({ id: "task-1" }),
      }),
    );
  });

  it("schedules from the quick calendar menu", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Schedule Plan the week" }),
    );
    fireEvent.click(await screen.findByText("Tomorrow"));

    expect(mocks.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        task: expect.objectContaining({ id: "task-1" }),
        patch: expect.objectContaining({
          allDay: true,
          dueDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        }),
        label: "Scheduled.",
      }),
    );
  });
});
