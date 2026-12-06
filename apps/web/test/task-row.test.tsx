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
  update: {
    mutateAsync: vi.fn(),
    isPending: false,
  },
  remove: {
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
  useAppData: () => ({ user: { id: "u1", timezone: "UTC" } }),
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({
    selectedTaskId: null,
    selectTask: vi.fn(),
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
  mocks.update.mutateAsync.mockReset();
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

describe("inline notes on reminders", () => {
  it("renders a note preview and opens an inline editor when clicked", () => {
    render(
      <TaskRow
        task={makeTask({
          title: "Packed bag",
          notes: "Passport and charger\nSecond line is visible",
        })}
        lists={[]}
      />,
    );

    const preview = screen.getByRole("button", {
      name: "Edit note preview: Packed bag",
    });
    expect(preview.textContent).toContain("Passport and charger");
    expect(preview.textContent).toContain("Second line is visible");

    fireEvent.click(preview);

    const editor = screen.getByRole("textbox", {
      name: "Note for Packed bag",
    }) as HTMLTextAreaElement;
    expect(editor.value).toBe("Passport and charger\nSecond line is visible");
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
      screen.getByRole("button", { name: "Edit note preview: Call Sam" }),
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

    fireEvent.click(
      screen.getByRole("button", { name: "Add note: Call Sam" }),
    );
    const editor = screen.getByRole("textbox", { name: "Note for Call Sam" });
    fireEvent.change(editor, { target: { value: "Draft only" } });
    fireEvent.keyDown(editor, { key: "Escape" });

    expect(
      screen.queryByRole("textbox", { name: "Note for Call Sam" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Add note: Call Sam" })).toBeTruthy();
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
      screen.getByRole("button", { name: "Edit note preview: Call Sam" }),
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
