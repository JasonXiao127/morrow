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
import { QuickNoteDialog, TaskRow } from "@/components/TaskRow";
import { makeTask } from "./helpers.js";

afterEach(() => {
  cleanup();
  mocks.complete.mockClear();
  mocks.reopen.mockClear();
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

describe("small notes on reminders", () => {
  it("renders only a compact first-line note preview", () => {
    render(
      <TaskRow
        task={makeTask({
          title: "Packed bag",
          notes: "Passport and charger\nSecond line is hidden",
        })}
        lists={[]}
      />,
    );
    expect(screen.getByText("Passport and charger")).toBeTruthy();
    expect(screen.queryByText("Second line is hidden")).toBeNull();
  });

  it("edits a note from the row action menu", async () => {
    mocks.update.mutateAsync.mockResolvedValue({});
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

    expect(await screen.findByRole("dialog")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Note"), {
      target: { value: "Ask about Saturday" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save note" }));

    await waitFor(() =>
      expect(mocks.update.mutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          patch: { notes: "Ask about Saturday" },
        }),
      ),
    );
  });

  it("saves a note from the standalone quick editor", async () => {
    mocks.update.mutateAsync.mockResolvedValue({});
    const onOpenChange = vi.fn();
    render(
      <QuickNoteDialog
        task={makeTask({ id: "task-note", title: "Note task" })}
        open
        onOpenChange={onOpenChange}
      />,
    );
    fireEvent.change(screen.getByLabelText("Note"), {
      target: { value: "Bring the blue folder" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save note" }));
    await waitFor(() =>
      expect(mocks.update.mutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          patch: { notes: "Bring the blue folder" },
        }),
      ),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
