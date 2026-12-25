// @vitest-environment jsdom
import type { ReactNode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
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
import {
  MenuPickDateInput,
  TaskRow,
  cancelPendingCompleteToggleFocus,
  cancelPendingPickCommitFocus,
  deferCompleteToggleFocus,
  deferPickCommitFocus,
  focusCompleteToggleFallback,
  focusPickCommitFallback,
  handlePickDateCloseAutoFocus,
  isPointInRect,
  pickCommitFromPending,
  shouldPreventRadixCloseAutoFocus,
  type PickDateDismissalSource,
} from "@/components/TaskRow";
import { addDays, dateKey, parseDateKey, todayKeyInZone } from "@/lib/format";
import { makeTask } from "./helpers.js";

async function nextFrame(): Promise<void> {
  await new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });
}

afterEach(async () => {
  // Drain one frame before unmounting so a deferred pick-commit focus
  // callback scheduled by the finished test fires against its own DOM
  // instead of leaking into the next test's document (where its
  // fallback search would find that test's triggers).
  await nextFrame();
  // The pick-commit focus monitor is module-level (it must outlive a
  // triage row's unmount in the browser), so cancel any still-pending
  // retries here: left alone they would fire during the NEXT test and
  // focus into its DOM. Tests that detach a trigger drive their
  // monitor to its fallback finish before this runs.
  cancelPendingPickCommitFocus();
  cancelPendingCompleteToggleFocus();
  cleanup();
  mocks.complete.mockClear();
  mocks.reopen.mockClear();
  mocks.snooze.mockClear();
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

  it("restores focus to the title button on Escape-cancel", async () => {
    render(
      <TaskRow
        task={makeTask({ title: "Call Sam", notes: "Old note" })}
        lists={[]}
      />,
    );
    const titleButton = screen.getByRole("button", { name: "Call Sam" });

    fireEvent.click(
      screen.getByRole("button", { name: "Edit note: Call Sam" }),
    );
    const editor = screen.getByRole("textbox", {
      name: "Note for Call Sam",
    }) as HTMLTextAreaElement;
    expect(document.activeElement).toBe(editor);

    fireEvent.keyDown(editor, { key: "Escape" });

    expect(
      screen.queryByRole("textbox", { name: "Note for Call Sam" }),
    ).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(titleButton));
  });

  it("leaves focus alone on Escape-cancel when the user already tabbed away from the note editor", async () => {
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
    const checkbox = screen.getByRole("button", {
      name: "Complete: Call Sam",
    });
    checkbox.focus();
    expect(document.activeElement).toBe(checkbox);

    fireEvent.keyDown(editor, { key: "Escape" });

    expect(
      screen.queryByRole("textbox", { name: "Note for Call Sam" }),
    ).toBeNull();
    await nextFrame();
    expect(document.activeElement).toBe(checkbox);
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

  it("gives the selected row a visible accent-soft background without the base canvas class", () => {
    mocks.state.selectedTaskId = "task-1";
    render(<TaskRow task={makeTask({ title: "Call Sam" })} lists={[]} />);
    const row = document.querySelector('[data-task-id="task-1"]');
    expect(row?.className).toContain("bg-accent-soft/50");
    expect(row?.className).not.toContain("bg-canvas");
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

  it("restores focus to the title button on Escape-cancel", async () => {
    render(<TaskRow task={makeTask({ title: "Call Sam" })} lists={[]} />);

    fireEvent.doubleClick(screen.getByText("Call Sam"));
    const editor = screen.getByRole("textbox", {
      name: "Rename Call Sam",
    }) as HTMLInputElement;
    expect(document.activeElement).toBe(editor);

    fireEvent.keyDown(editor, { key: "Escape" });

    expect(
      screen.queryByRole("textbox", { name: "Rename Call Sam" }),
    ).toBeNull();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Call Sam" }),
      ).toBe(document.activeElement),
    );
  });

  it("leaves focus alone on Escape-cancel when the user already tabbed away from the title editor", async () => {
    render(<TaskRow task={makeTask({ title: "Call Sam" })} lists={[]} />);

    fireEvent.doubleClick(screen.getByText("Call Sam"));
    const editor = screen.getByRole("textbox", { name: "Rename Call Sam" });
    const checkbox = screen.getByRole("button", {
      name: "Complete: Call Sam",
    });
    checkbox.focus();
    expect(document.activeElement).toBe(checkbox);

    fireEvent.keyDown(editor, { key: "Escape" });

    expect(
      screen.queryByRole("textbox", { name: "Rename Call Sam" }),
    ).toBeNull();
    await nextFrame();
    expect(document.activeElement).toBe(checkbox);
  });

  it("reuses the latest revision for a second inline save after a stale parent echo", async () => {
    const task = makeTask({
      id: "task-1",
      title: "Call Sam",
      notes: "Old note",
      status: "open",
      rev: 1,
    });
    mocks.update.mutateAsync
      .mockResolvedValueOnce({ ...task, title: "Call Samir", rev: 2 })
      .mockResolvedValueOnce({
        ...task,
        title: "Call Samir",
        notes: "New note",
        rev: 3,
      });
    render(<TaskRow task={task} lists={[]} />);

    fireEvent.doubleClick(screen.getByText("Call Sam"));
    const titleEditor = screen.getByRole("textbox", {
      name: "Rename Call Sam",
    });
    fireEvent.change(titleEditor, { target: { value: "Call Samir" } });
    fireEvent.keyDown(titleEditor, { key: "Enter" });
    await waitFor(() =>
      expect(mocks.update.mutateAsync).toHaveBeenCalledTimes(1),
    );

    // The parent still hands back the pre-save task (stale rev 1) while the
    // first save already advanced the server row to rev 2.
    fireEvent.click(
      screen.getByRole("button", { name: "Edit note: Call Sam" }),
    );
    const noteEditor = screen.getByRole("textbox", {
      name: "Note for Call Sam",
    });
    fireEvent.change(noteEditor, { target: { value: "New note" } });
    fireEvent.keyDown(noteEditor, { key: "Enter" });
    await waitFor(() =>
      expect(mocks.update.mutateAsync).toHaveBeenCalledTimes(2),
    );
    const secondInput = mocks.update.mutateAsync.mock.calls[1]?.[0] as {
      task: { rev?: number };
      patch: Record<string, unknown>;
    };
    expect(secondInput.task.rev).toBe(2);
    expect(secondInput.patch).toEqual({ notes: "New note" });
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

describe("title press vs complete checkbox", () => {
  // Double-clicking the title to rename can have its second press land
  // on the checkbox once selecting the row shifts the layout. A complete
  // click within 400ms of a title mousedown on the same row is the
  // stray second half of that double-click and must not mutate.
  it("ignores a complete click 400ms after a title mousedown on the same row", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      render(<TaskRow task={makeTask({ title: "Call Sam" })} lists={[]} />);

      fireEvent.mouseDown(screen.getByText("Call Sam"));
      vi.setSystemTime(1_000_400);
      fireEvent.click(
        screen.getByRole("button", { name: "Complete: Call Sam" }),
      );

      expect(mocks.complete).not.toHaveBeenCalled();
      expect(mocks.reopen).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("completes when the checkbox click lands after the guard window", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      render(<TaskRow task={makeTask({ title: "Call Sam" })} lists={[]} />);

      fireEvent.mouseDown(screen.getByText("Call Sam"));
      vi.setSystemTime(1_000_401);
      fireEvent.click(
        screen.getByRole("button", { name: "Complete: Call Sam" }),
      );

      expect(mocks.complete).toHaveBeenCalledTimes(1);
      expect(mocks.reopen).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("mobile title measure", () => {
  it("wraps the title to two lines below md and demotes trailing meta", () => {
    const title = "Call the electrician about the kitchen fuse box";
    render(<TaskRow task={makeTask({ title })} lists={[]} />);

    const titleSpan = screen.getByText(title);
    expect(titleSpan.className).toContain("line-clamp-2");
    expect(titleSpan.className).toContain("break-words");
    // Desktop keeps the single-line behaviour.
    expect(titleSpan.className).toContain("md:truncate");
    expect(titleSpan.className).not.toMatch(/(^|\s)truncate(\s|$)/);

    const titleButton = titleSpan.closest("button") as HTMLButtonElement;
    // Title flex rescoped: flex-1 min-w-0 with no fixed basis (the old
    // basis-[9.5rem] / md:basis-auto pin is deliberately reversed; the
    // wrap and meta-demotion assertions below are unchanged).
    expect(titleButton.className).toContain("flex-1");
    expect(titleButton.className).toContain("min-w-0");
    expect(titleButton.className).not.toContain("basis-[9.5rem]");
    expect(titleButton.className).not.toContain("md:basis-auto");
    expect(titleButton.className).not.toContain("basis-full");

    // The row's inner flex wraps below md so meta drops to its own line
    // instead of squeezing the title; md+ stays on one line.
    const titleLine = titleButton.parentElement as HTMLElement;
    expect(titleLine.className).toContain("flex-wrap");
    expect(titleLine.className).toContain("md:flex-nowrap");

    const meta = titleLine.querySelector<HTMLElement>(":scope > div");
    expect(meta?.className).toContain("flex-wrap");
    expect(meta?.className).toContain("md:flex-nowrap");
  });

  it("gives the title edit input the same flex-1 min-w-0 classes with no fixed basis", () => {
    render(<TaskRow task={makeTask({ title: "Call Sam" })} lists={[]} />);

    fireEvent.doubleClick(screen.getByText("Call Sam"));
    const editor = screen.getByRole("textbox", { name: "Rename Call Sam" });
    expect(editor.className).toContain("flex-1");
    expect(editor.className).toContain("min-w-0");
    expect(editor.className).not.toContain("basis-[9.5rem]");
    expect(editor.className).not.toContain("md:basis-auto");
    expect(editor.className).not.toContain("basis-full");
  });

  it("still selects the reminder when the wrapped title is clicked", () => {
    const title = "A very long reminder title that wraps on phones";
    render(<TaskRow task={makeTask({ title })} lists={[]} />);

    fireEvent.click(screen.getByText(title));

    expect(mocks.selectTask).toHaveBeenCalledWith("task-1");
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

  it("preserves recurrence when scheduling a recurring reminder from the row menu", async () => {
    render(
      <TaskRow
        task={makeTask({
          title: "Meditate",
          allDay: false,
          dueAt: "2026-12-06T09:00:00.000Z",
          rrule: "RRULE:FREQ=DAILY",
          dtstartLocal: "2026-12-06T09:00:00",
        })}
        lists={[]}
        triage
      />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Schedule Meditate" }),
    );
    fireEvent.click(await screen.findByText("Tomorrow"));

    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
    const call = mocks.update.mutate.mock.calls[0]![0] as {
      label: string;
      patch: Record<string, unknown>;
    };
    expect(call.label).toBe("Scheduled.");
    // The timed -> all-day conversion still clears the instant, but the
    // recurrence survives and is re-anchored (DTSTART) on the chosen date
    // instead of silently becoming a one-off.
    expect(call.patch).toMatchObject({
      allDay: true,
      dueAt: null,
      rrule: "RRULE:FREQ=DAILY",
    });
    expect(call.patch.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(call.patch.dtstartLocal).toBe(call.patch.dueDate);
    // Timed -> all-day conversion goes through `scheduleFields`, which now
    // omits `timezone` for all-day payloads instead of stamping one.
    expect(call.patch).not.toHaveProperty("timezone");
  });

  it("preserves a custom recurrence when scheduling from the row menu", async () => {
    render(
      <TaskRow
        task={makeTask({
          title: "Water plants",
          allDay: true,
          dueDate: "2026-12-06",
          rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR",
          dtstartLocal: "2026-12-06",
        })}
        lists={[]}
        triage
      />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Schedule Water plants" }),
    );
    fireEvent.click(await screen.findByText("Today"));

    expect(mocks.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({
          allDay: true,
          dueAt: null,
          dueDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR",
          dtstartLocal: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        }),
        label: "Scheduled.",
      }),
    );
  });

  it("preserves inline COUNT bounds when rescheduling from the row menu", async () => {
    render(
      <TaskRow
        task={makeTask({
          title: "Practice",
          allDay: true,
          dueDate: "2026-12-06",
          rrule: "RRULE:FREQ=WEEKLY;COUNT=3",
          dtstartLocal: "2026-12-06",
        })}
        lists={[]}
        triage
      />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Schedule Practice" }),
    );
    fireEvent.click(await screen.findByText("Tomorrow"));

    const call = mocks.update.mutate.mock.calls[0]![0] as {
      patch: Record<string, unknown>;
    };
    expect(call.patch).toMatchObject({
      rrule: "RRULE:FREQ=WEEKLY",
      recurrenceCount: 3,
      recurrenceUntilDate: null,
      recurrenceUntilUtc: null,
    });
  });

  it("carries a stored UTC UNTIL into the all-day date bound when rescheduling", async () => {
    render(
      <TaskRow
        task={makeTask({
          title: "Standup",
          allDay: false,
          dueAt: "2026-12-06T09:00:00.000Z",
          rrule: "RRULE:FREQ=DAILY",
          recurrenceUntilUtc: "2026-12-31T23:59:59.000Z",
          dtstartLocal: "2026-12-06T09:00:00",
        })}
        lists={[]}
        triage
      />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Schedule Standup" }),
    );
    fireEvent.click(await screen.findByText("Tomorrow"));

    const call = mocks.update.mutate.mock.calls[0]![0] as {
      patch: Record<string, unknown>;
    };
    expect(call.patch).toMatchObject({
      allDay: true,
      rrule: "RRULE:FREQ=DAILY",
      recurrenceCount: null,
      recurrenceUntilDate: "2026-12-31",
      recurrenceUntilUtc: null,
    });
  });
});

describe("overflow schedule menu and title clamp", () => {
  // Schedule is flattened into the ⋯ root menu: opening Actions alone —
  // no submenu hover/pointerMove — must expose the plain schedule items.
  const openActions = async (title: string) => {
    fireEvent.pointerDown(
      screen.getByRole("button", { name: `Actions for ${title}` }),
    );
    await screen.findByRole("menuitem", { name: /Open details/ });
    // The Schedule section heading is a label, never a (sub)menuitem.
    expect(screen.queryByRole("menuitem", { name: /Schedule/ })).toBeNull();
    return screen.getByText("Schedule");
  };

  const openActionsSchedule = async (title: string) => {
    await openActions(title);
    return screen.findByRole("menuitem", { name: "Tomorrow" });
  };

  it("does not carry a bare display utility that would override line-clamp-2", () => {
    const title = "Call the electrician about the kitchen fuse box";
    render(<TaskRow task={makeTask({ title })} lists={[]} />);

    const titleSpan = screen.getByText(title);
    const classes = titleSpan.className.split(/\s+/).filter(Boolean);
    expect(classes).toContain("line-clamp-2");
    // `.block` sorts after `.line-clamp-2` in the built CSS (same
    // specificity), so a bare display utility silently disables the
    // clamp's `display:-webkit-box`. The md+ single-line behaviour is
    // restored by the variant utilities in the md media query instead.
    for (const display of [
      "block",
      "inline-block",
      "inline",
      "flex",
      "inline-flex",
      "grid",
      "inline-grid",
      "hidden",
      "contents",
      "table",
      "flow-root",
      "list-item",
    ]) {
      expect(classes).not.toContain(display);
    }
    expect(classes).toContain("md:block");
    expect(classes).toContain("md:truncate");
  });

  it("schedules a recurring reminder from the flattened overflow schedule section preserving RRULE and DTSTART", async () => {
    const tomorrow = dateKey(
      addDays(parseDateKey(todayKeyInZone("UTC"))!, 1),
    );
    render(
      <TaskRow
        task={makeTask({
          title: "Meditate",
          allDay: false,
          dueAt: "2026-12-06T09:00:00.000Z",
          rrule: "RRULE:FREQ=DAILY",
          dtstartLocal: "2026-12-06T09:00:00",
        })}
        lists={[]}
      />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Meditate" }),
    );
    await screen.findByRole("menuitem", { name: /Open details/ });

    // Flattened Schedule section: a plain label (no SubTrigger/menuitem
    // semantics) after Add note, then Today/Tomorrow/Next Week as plain
    // root-menu items. No hover step is needed to reach them.
    expect(screen.queryByRole("menuitem", { name: /Schedule/ })).toBeNull();
    const scheduleLabel = screen.getByText("Schedule");
    expect(scheduleLabel.closest('[role="menuitem"]')).toBeNull();
    for (const label of ["Today", "Tomorrow", "Next Week"] as const) {
      const item = screen.getByRole("menuitem", { name: label });
      expect(item.getAttribute("aria-haspopup")).toBeNull();
      expect(item.getAttribute("aria-expanded")).toBeNull();
    }
    // Section order: Add note -> Schedule label -> Tomorrow -> Snooze
    // label -> flat snooze items (no submenu trigger or portal).
    const addNote = screen.getByRole("menuitem", { name: /Add note/ });
    const tomorrowItem = screen.getByRole("menuitem", { name: "Tomorrow" });
    const following = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(addNote.compareDocumentPosition(scheduleLabel) & following).toBeTruthy();
    expect(scheduleLabel.compareDocumentPosition(tomorrowItem) & following).toBeTruthy();
    // Reversed deliberately: Snooze was the one submenu trigger
    // (`getByRole menuitem /Snooze/` with aria-haspopup="menu"); it is
    // now a plain label plus flat root-menu items like Schedule.
    expect(screen.queryByRole("menuitem", { name: /Snooze/ })).toBeNull();
    const snoozeLabel = screen.getByText("Snooze");
    expect(snoozeLabel.closest('[role="menuitem"]')).toBeNull();
    expect(tomorrowItem.compareDocumentPosition(snoozeLabel) & following).toBeTruthy();
    const snoozeItems = [
      screen.getByRole("menuitem", { name: /10 minutes/ }),
      screen.getByRole("menuitem", { name: /1 hour/ }),
      screen.getByRole("menuitem", { name: /Tomorrow, 9:00/ }),
    ];
    for (const item of snoozeItems) {
      expect(item.getAttribute("aria-haspopup")).toBeNull();
      expect(item.getAttribute("aria-expanded")).toBeNull();
    }
    expect(snoozeLabel.compareDocumentPosition(snoozeItems[0]!) & following).toBeTruthy();
    expect(snoozeItems[0]!.compareDocumentPosition(snoozeItems[1]!) & following).toBeTruthy();
    expect(snoozeItems[1]!.compareDocumentPosition(snoozeItems[2]!) & following).toBeTruthy();
    // Exactly one menu in the DOM: no submenu portal rendered.
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(
      document.querySelectorAll("[data-radix-dropdown-menu-sub-content]"),
    ).toHaveLength(0);

    fireEvent.click(tomorrowItem);

    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
    const call = mocks.update.mutate.mock.calls[0]![0] as {
      label: string;
      patch: Record<string, unknown>;
    };
    expect(call.label).toBe("Scheduled.");
    expect(call.patch).toMatchObject({
      allDay: true,
      dueAt: null,
      dueDate: tomorrow,
      rrule: "RRULE:FREQ=DAILY",
      dtstartLocal: tomorrow,
    });
    expect(call.patch.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(call.patch.dtstartLocal).toBe(call.patch.dueDate);
  });

  it("schedules a non-recurring reminder correctly from the overflow menu", async () => {
    render(
      <TaskRow
        task={makeTask({
          title: "Call Sam",
          allDay: false,
          dueAt: "2026-12-06T09:00:00.000Z",
          rrule: null,
        })}
        lists={[]}
      />,
    );

    fireEvent.click(await openActionsSchedule("Call Sam"));

    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
    expect(mocks.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        task: expect.objectContaining({ id: "task-1" }),
        patch: expect.objectContaining({
          allDay: true,
          dueAt: null,
          dueDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          rrule: null,
          dtstartLocal: null,
        }),
        label: "Scheduled.",
      }),
    );
  });

  it("picks a date from the overflow menu preserving recurrence", async () => {
    render(
      <TaskRow
        task={makeTask({
          title: "Water plants",
          allDay: true,
          dueDate: "2026-12-06",
          rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR",
          dtstartLocal: "2026-12-06",
        })}
        lists={[]}
      />,
    );

    await openActionsSchedule("Water plants");
    const input = screen.getByLabelText("Pick date") as HTMLInputElement;
    fireEvent.change(input, {
      target: { value: "2027-01-15" },
    });

    // `change` alone must never schedule: Chromium fires it for padded
    // partial values during segment typing, so the pick commits only on
    // Enter or blur.
    expect(input.value).toBe("2027-01-15");
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });

    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
    expect(mocks.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({
          allDay: true,
          dueAt: null,
          dueDate: "2027-01-15",
          rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR",
          dtstartLocal: "2027-01-15",
        }),
        label: "Scheduled.",
      }),
    );

    // The blur that follows an Enter commit must not schedule the same
    // pick a second time.
    fireEvent.blur(input);
    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
  });

  it("keeps the inbox triage schedule menu present exactly once", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    expect(
      screen.getAllByRole("button", { name: "Schedule Plan the week" }),
    ).toHaveLength(1);
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Schedule Plan the week" }),
    );

    expect(await screen.findByText("Tomorrow")).toBeTruthy();
    expect(screen.getAllByText("Tomorrow")).toHaveLength(1);
    expect(screen.getAllByLabelText("Pick date")).toHaveLength(1);
  });

  it("does not duplicate the schedule menu in the overflow menu on triage rows", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    // The standalone triage Schedule button is the one schedule menu.
    expect(
      screen.getAllByRole("button", { name: "Schedule Plan the week" }),
    ).toHaveLength(1);

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Plan the week" }),
    );
    await screen.findByText("Add note");

    // ⋯ on an open triage row has NO schedule section at all: no label,
    // no Today/Tomorrow/Next Week items, and no Pick date input. The
    // standalone Schedule dropdown (above) is the only schedule UI.
    expect(screen.queryByText("Schedule")).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Schedule/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Today" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Tomorrow" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Next Week" })).toBeNull();
    expect(screen.queryByLabelText("Pick date")).toBeNull();
    // Reversed deliberately: Snooze was asserted as a submenu trigger
    // (menuitem /Snooze/ with aria-haspopup="menu"); it is now a plain
    // label plus flat root-menu items, still present on triage rows
    // even though the Schedule section above is omitted here.
    expect(screen.queryByRole("menuitem", { name: /Snooze/ })).toBeNull();
    const snoozeLabel = screen.getByText("Snooze");
    expect(snoozeLabel.closest('[role="menuitem"]')).toBeNull();
    for (const name of [/10 minutes/, /1 hour/, /Tomorrow, 9:00/] as const) {
      const item = screen.getByRole("menuitem", { name });
      expect(item.getAttribute("aria-haspopup")).toBeNull();
      expect(item.getAttribute("aria-expanded")).toBeNull();
    }
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(
      document.querySelectorAll("[data-radix-dropdown-menu-sub-content]"),
    ).toHaveLength(0);
  });

  it("renders snooze as flat items at phone width with no submenu portal and snoozes on select", async () => {
    // jsdom has no layout, so the 390px assertion is DOM structure only:
    // at phone width the flattened items must already be in the single
    // root menu - no SubTrigger to hover and no submenu portal to open
    // off-screen.
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      value: 390,
      configurable: true,
    });
    // Freeze only Date so the menu's snooze timestamps and the assertion share
    // one clock, leaving timers/rAF real for Radix menu interactions.
    const fixedNow = Date.UTC(2026, 11, 16, 12, 0, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixedNow);
    try {
      render(<TaskRow task={makeTask({ title: "Call Sam" })} lists={[]} />);
      await openActions("Call Sam");

      expect(window.innerWidth).toBe(390);
      expect(screen.getAllByRole("menu")).toHaveLength(1);
      expect(
        document.querySelectorAll("[data-radix-dropdown-menu-sub-content]"),
      ).toHaveLength(0);
      expect(screen.queryByRole("menuitem", { name: /Snooze/ })).toBeNull();
      expect(screen.getByText("Snooze").closest('[role="menuitem"]')).toBeNull();
      for (const name of [/10 minutes/, /1 hour/, /Tomorrow, 9:00/] as const) {
        const item = screen.getByRole("menuitem", { name });
        expect(item.getAttribute("aria-haspopup")).toBeNull();
        expect(item.getAttribute("aria-expanded")).toBeNull();
      }

      const oneHour = screen.getByRole("menuitem", { name: /1 hour/ });
      fireEvent.click(oneHour);

      expect(mocks.snooze).toHaveBeenCalledTimes(1);
      const [taskArg, until] = mocks.snooze.mock.calls[0]! as [
        { id: string },
        Date,
      ];
      expect(taskArg).toEqual(expect.objectContaining({ id: "task-1" }));
      expect(until).toBeInstanceOf(Date);
      expect(until.getTime()).toBe(fixedNow + 60 * 60 * 1000);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(window, "innerWidth", {
        value: originalInnerWidth,
        configurable: true,
      });
    }
  });

  it("keeps the flattened schedule section in the overflow menu on done triage rows", async () => {
    render(
      <TaskRow
        task={makeTask({ title: "Done plan", status: "done" })}
        lists={[]}
        triage
      />,
    );

    // Done triage rows hide the standalone toolbar, so ⋯ is the only
    // schedule entry point and must carry the flattened section.
    expect(
      screen.queryByRole("button", { name: "Schedule Done plan" }),
    ).toBeNull();

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Done plan" }),
    );
    await screen.findByRole("menuitem", { name: /Open details/ });

    expect(screen.getByText("Schedule")).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /Schedule/ })).toBeNull();
    for (const label of ["Today", "Tomorrow", "Next Week"] as const) {
      const item = screen.getByRole("menuitem", { name: label });
      expect(item.getAttribute("aria-haspopup")).toBeNull();
    }
    expect(screen.getByLabelText("Pick date")).toBeTruthy();

    fireEvent.click(screen.getByRole("menuitem", { name: "Tomorrow" }));
    expect(mocks.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({
          allDay: true,
          dueAt: null,
          dueDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          rrule: null,
          dtstartLocal: null,
        }),
        label: "Scheduled.",
      }),
    );
  });

  it("caps the actions menu to the Radix available height with internal scroll", async () => {
    render(<TaskRow task={makeTask({ title: "Call Sam" })} lists={[]} />);

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Call Sam" }),
    );
    await screen.findByRole("menuitem", { name: /Open details/ });

    // The tall ⋯ menu (flattened Schedule section included) must never
    // exceed the Radix-computed available height: it scrolls internally
    // instead of clipping items off-screen on short viewports. Width and
    // shadow styling are unchanged.
    const classes = screen.getByRole("menu").className.split(/\s+/);
    expect(classes).toContain(
      "max-h-[var(--radix-dropdown-menu-content-available-height)]",
    );
    expect(classes).toContain("overflow-y-auto");
    expect(classes).toContain("min-w-52");
    expect(classes).toContain("shadow-lg");
    // Mobile CSS anchors menus carrying this class as bottom action sheets.
    expect(classes).toContain("task-menu-sheet");
  });

  it("caps the triage schedule menu to the Radix available height with internal scroll", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Schedule Plan the week" }),
    );
    await screen.findByText("Tomorrow");

    // Supersedes the earlier deliberate no-cap lock-in: the fixed ~230px
    // schedule menu can clip the Pick date input off-screen in short
    // landscape viewports when the trigger sits low, so it now caps to
    // the Radix available height and scrolls internally like the ⋯
    // actions menu. Width and shadow styling are unchanged.
    const classes = screen.getByRole("menu").className.split(/\s+/);
    expect(classes).toContain(
      "max-h-[var(--radix-dropdown-menu-content-available-height)]",
    );
    expect(classes).toContain("overflow-y-auto");
    expect(classes).toContain("min-w-44");
    expect(classes).toContain("shadow-lg");
  });

  it("caps the triage move-to-list menu to the Radix available height with internal scroll", async () => {
    render(
      <TaskRow
        task={makeTask({ title: "Plan the week" })}
        lists={[
          { id: "list-1", name: "Home" },
          { id: "list-2", name: "Work" },
        ]}
        triage
      />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Move Plan the week to a list" }),
    );
    await screen.findByRole("menuitem", { name: "Home" });

    // One min-h-10 item per list: Radix flips/shifts but never shrinks,
    // so without the cap lists past ~6 are off-screen/unreachable at
    // 320px-wide / short-landscape viewports. It must cap to the Radix
    // available height and scroll internally like the ⋯ actions menu.
    // Width and shadow styling are unchanged.
    const classes = screen.getByRole("menu").className.split(/\s+/);
    expect(classes).toContain(
      "max-h-[var(--radix-dropdown-menu-content-available-height)]",
    );
    expect(classes).toContain("overflow-y-auto");
    expect(classes).toContain("min-w-48");
    expect(classes).toContain("shadow-lg");
  });
});

describe("pick-date inputs inside dropdown menus vs Radix typeahead", () => {
  // Both pick-date inputs render inside Radix DropdownMenu.Content, whose
  // `onKeyDown` runs typeahead search for any single-character keydown
  // bubbling from a descendant (digits included) and moves focus to the
  // matching menu item. Raw digit entry in the date input must be stopped
  // at the input; Escape must NOT be stopped, so the menu can still close
  // while/if the user bails out of editing the date. Tab/Shift+Tab are
  // instead OWNED by the input (preventDefault + stopPropagation, then
  // commit-if-committable or dismiss): the modal menu layer itself
  // preventDefaults Tab, so a bubbling Tab never dismisses and traps
  // focus. Tab commit/dismiss behaviour is covered by the Tab tests
  // below and the direct MenuPickDateInput tests.
  const assertPickInputKeyIsolation = (input: HTMLElement) => {
    const stopSpy = vi.spyOn(Event.prototype, "stopPropagation");
    const bubbledToDocument: string[] = [];
    const onDocumentKeyDown = (event: Event) => {
      bubbledToDocument.push((event as KeyboardEvent).key);
    };
    document.addEventListener("keydown", onDocumentKeyDown);
    try {
      // Digits feed the native date segments, never the menu typeahead.
      fireEvent.keyDown(input, { key: "2" });
      expect(stopSpy).toHaveBeenCalled();
      expect(bubbledToDocument).toEqual([]);
      stopSpy.mockClear();

      // ArrowUp/ArrowDown adjust the native date segments; they must
      // not navigate the menu behind the input either.
      for (const key of ["ArrowDown", "ArrowUp"]) {
        fireEvent.keyDown(input, { key });
        expect(stopSpy).toHaveBeenCalled();
        expect(bubbledToDocument).toEqual([]);
        stopSpy.mockClear();
      }

      // Escape still bubbles so DismissableLayer can close the menu.
      fireEvent.keyDown(input, { key: "Escape" });
      expect(stopSpy).not.toHaveBeenCalled();
      expect(bubbledToDocument).toEqual(["Escape"]);
    } finally {
      document.removeEventListener("keydown", onDocumentKeyDown);
      stopSpy.mockRestore();
    }
  };

  it("stops digit keydowns on the triage Schedule menu pick-date input (Escape still bubbles)", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Schedule Plan the week" }),
    );
    const input = await screen.findByLabelText("Pick date");
    expect(input.id).toBe("pick-task-1");

    assertPickInputKeyIsolation(input);
    // The digit never closed or re-targeted the menu while it was typed.
    expect(mocks.update.mutate).not.toHaveBeenCalled();
  });

  it("stops digit keydowns on the overflow menu pick-date input (Escape still bubbles)", async () => {
    render(
      <TaskRow task={makeTask({ title: "Call Sam" })} lists={[]} />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Call Sam" }),
    );
    const input = await screen.findByLabelText("Pick date");
    expect(input.id).toBe("pick-actions-task-1");

    assertPickInputKeyIsolation(input);
    expect(mocks.update.mutate).not.toHaveBeenCalled();
  });

  // Tab is owned by the input in a real browser: the modal menu layer
  // preventDefaults Tab, so bubbling never dismisses anything. A
  // committable pending date commits on Tab (scheduleOn closes the
  // menu); anything else dismisses without committing and clears
  // pending, so no later outside-dismiss flush can resurrect it.
  it("commits a complete picked date on Tab in the triage Schedule menu and closes it", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Schedule Plan the week" }),
    );
    const input = await screen.findByLabelText(
      "Pick date",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "2027-01-15" } });
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    const stopSpy = vi.spyOn(Event.prototype, "stopPropagation");
    const preventSpy = vi.spyOn(Event.prototype, "preventDefault");
    try {
      fireEvent.keyDown(input, { key: "Tab" });
      expect(stopSpy).toHaveBeenCalled();
      expect(preventSpy).toHaveBeenCalled();
    } finally {
      stopSpy.mockRestore();
      preventSpy.mockRestore();
    }

    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
    expect(mocks.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({
          allDay: true,
          dueAt: null,
          dueDate: "2027-01-15",
          dtstartLocal: null,
        }),
        label: "Scheduled.",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByLabelText("Pick date")).toBeNull(),
    );
  });

  it("dismisses without committing on Shift+Tab when the pending pick is a padded partial in the actions menu, and never flushes it later", async () => {
    render(
      <TaskRow task={makeTask({ title: "Water plants" })} lists={[]} />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Water plants" }),
    );
    const input = await screen.findByLabelText(
      "Pick date",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "0002-12-25" } });
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    const stopSpy = vi.spyOn(Event.prototype, "stopPropagation");
    const preventSpy = vi.spyOn(Event.prototype, "preventDefault");
    try {
      fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
      expect(stopSpy).toHaveBeenCalled();
      expect(preventSpy).toHaveBeenCalled();
    } finally {
      stopSpy.mockRestore();
      preventSpy.mockRestore();
    }

    // Dismissed without committing: menu gone, nothing scheduled.
    await waitFor(() =>
      expect(screen.queryByLabelText("Pick date")).toBeNull(),
    );
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    // Pending was cleared before dismissing: reopening and dismissing
    // from outside must not resurrect the partial pick.
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Water plants" }),
    );
    await screen.findByLabelText("Pick date");
    fireEvent.pointerDown(document.body);
    expect(mocks.update.mutate).not.toHaveBeenCalled();
  });

  // Commit semantics: `change` only stages the date locally. Chromium
  // fires `change` with padded partials while segments are typed
  // (year `0002` after the first year digit), so scheduling happens on
  // Enter or blur with a complete valid date — never on change alone.
  const openTriageSchedulePick = async (title: string) => {
    fireEvent.pointerDown(
      screen.getByRole("button", { name: `Schedule ${title}` }),
    );
    return (await screen.findByLabelText("Pick date")) as HTMLInputElement;
  };

  const openActionsSchedulePick = async (title: string) => {
    fireEvent.pointerDown(
      screen.getByRole("button", { name: `Actions for ${title}` }),
    );
    return (await screen.findByLabelText("Pick date")) as HTMLInputElement;
  };

  it("does not schedule on change alone in the triage menu, then schedules on blur preserving recurrence", async () => {
    render(
      <TaskRow
        task={makeTask({
          title: "Water plants",
          allDay: true,
          dueDate: "2026-12-06",
          rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR",
          dtstartLocal: "2026-12-06",
        })}
        lists={[]}
        triage
      />,
    );

    const input = await openTriageSchedulePick("Water plants");
    fireEvent.change(input, { target: { value: "2027-01-15" } });

    expect(input.value).toBe("2027-01-15");
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    fireEvent.blur(input);

    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
    expect(mocks.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({
          allDay: true,
          dueAt: null,
          dueDate: "2027-01-15",
          rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR",
          dtstartLocal: "2027-01-15",
        }),
        label: "Scheduled.",
      }),
    );

    // A second blur must not re-commit the same pick.
    fireEvent.blur(input);
    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
  });

  it("schedules nothing when Escape cancels a picked date before blur", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    const input = await openTriageSchedulePick("Plan the week");
    fireEvent.change(input, { target: { value: "2027-01-15" } });
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.blur(input);

    expect(mocks.update.mutate).not.toHaveBeenCalled();
  });

  it("does not schedule a padded partial year on Enter or blur", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    const input = await openTriageSchedulePick("Plan the week");
    // The value Chromium reports after month/day are set and only the
    // first year digit (`2`) has been typed.
    fireEvent.change(input, { target: { value: "0002-12-25" } });
    expect(input.value).toBe("0002-12-25");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    fireEvent.blur(input);
    expect(mocks.update.mutate).not.toHaveBeenCalled();
  });

  it("schedules a complete year-1900 date on blur", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    const input = await openTriageSchedulePick("Plan the week");
    fireEvent.change(input, { target: { value: "1900-01-15" } });
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    fireEvent.blur(input);

    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
    expect(mocks.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({
          allDay: true,
          dueAt: null,
          dueDate: "1900-01-15",
        }),
        label: "Scheduled.",
      }),
    );
  });

  // Outside dismiss: Radix DismissableLayer closes and unmounts the
  // menu content on outside pointerdown BEFORE the input's blur can
  // fire, so a complete typed date must flush from `onInteractOutside`
  // instead of being lost with the unmount. In jsdom an outside
  // pointerdown on <body> exercises the same layer dismissal as
  // clicking a page heading in a browser.
  it("flushes a complete picked date when the triage menu is dismissed from outside", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    const input = await openTriageSchedulePick("Plan the week");
    fireEvent.change(input, { target: { value: "2027-01-15" } });
    // Staged only: `change` alone never schedules.
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    fireEvent.pointerDown(document.body);

    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
    expect(mocks.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        task: expect.objectContaining({ id: "task-1" }),
        patch: expect.objectContaining({
          allDay: true,
          dueAt: null,
          dueDate: "2027-01-15",
          dtstartLocal: null,
        }),
        label: "Scheduled.",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByLabelText("Pick date")).toBeNull(),
    );
  });

  it("flushes a complete picked date when the overflow actions menu is dismissed from outside", async () => {
    render(
      <TaskRow
        task={makeTask({
          title: "Water plants",
          allDay: true,
          dueDate: "2026-12-06",
          rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR",
          dtstartLocal: "2026-12-06",
        })}
        lists={[]}
      />,
    );

    const input = await openActionsSchedulePick("Water plants");
    fireEvent.change(input, { target: { value: "2027-01-15" } });
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    fireEvent.pointerDown(document.body);

    // The flush goes through the same `scheduleOn`, so recurrence and
    // the re-anchored DTSTART survive exactly as on Enter/blur.
    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
    expect(mocks.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({
          allDay: true,
          dueAt: null,
          dueDate: "2027-01-15",
          rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR",
          dtstartLocal: "2027-01-15",
        }),
        label: "Scheduled.",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByLabelText("Pick date")).toBeNull(),
    );
  });

  it("schedules nothing on outside dismiss when the pending pick is a padded partial", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    const input = await openTriageSchedulePick("Plan the week");
    fireEvent.change(input, { target: { value: "0002-12-25" } });
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    fireEvent.pointerDown(document.body);

    // The dismiss really happened (menu gone) but the partial year
    // must not schedule, and the cleared pending must not resurface.
    await waitFor(() =>
      expect(screen.queryByLabelText("Pick date")).toBeNull(),
    );
    expect(mocks.update.mutate).not.toHaveBeenCalled();
  });

  it("does not flush an Escape-cancelled pick on a later outside dismiss", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    const input = await openTriageSchedulePick("Plan the week");
    fireEvent.change(input, { target: { value: "2027-01-15" } });
    fireEvent.keyDown(input, { key: "Escape" });

    // Whatever path closes the menu after Escape, the cancelled pick
    // was already cleared from pending and must never flush.
    fireEvent.pointerDown(document.body);
    fireEvent.blur(input);
    expect(mocks.update.mutate).not.toHaveBeenCalled();
  });

  it("lets a menu-item click win over a pending pick without flushing it", async () => {
    const tomorrow = dateKey(
      addDays(parseDateKey(todayKeyInZone("UTC"))!, 1),
    );
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    const input = await openTriageSchedulePick("Plan the week");
    fireEvent.change(input, { target: { value: "2027-01-15" } });
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    // Inside-menu clicks are not outside interactions: no flush, the
    // Tomorrow item's own `scheduleOn` is the only schedule.
    fireEvent.click(screen.getByRole("menuitem", { name: "Tomorrow" }));

    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
    expect(mocks.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({
          allDay: true,
          dueAt: null,
          dueDate: tomorrow,
        }),
        label: "Scheduled.",
      }),
    );

    // Closing via the item unmounted the input, which cleared the
    // stale pending pick: reopening and dismissing from outside with
    // nothing typed must not resurrect the earlier date.
    await waitFor(() =>
      expect(screen.queryByLabelText("Pick date")).toBeNull(),
    );
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Schedule Plan the week" }),
    );
    await screen.findByLabelText("Pick date");
    fireEvent.pointerDown(document.body);
    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
  });

  // Trigger-click commits: clicking the menu's own ⋯/Schedule trigger to
  // close it also fires `onInteractOutside`, whose original target is
  // that trigger. A toggle-click reads as cancel, so pending must be
  // cleared without committing (Radix still toggles the menu closed);
  // outside clicks elsewhere still flush (covered above).
  it("clears a pending pick without scheduling when the triage Schedule trigger closes its menu", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    // Capture the trigger before opening: while the modal menu is open
    // Radix aria-hides everything outside its content, so the trigger
    // is no longer findable by role.
    const trigger = screen.getByRole("button", {
      name: "Schedule Plan the week",
    });
    expect(trigger.getAttribute("data-schedule-trigger")).toBe("task-1");

    const input = await openTriageSchedulePick("Plan the week");
    fireEvent.change(input, { target: { value: "2027-01-15" } });
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    fireEvent.pointerDown(trigger);

    await waitFor(() =>
      expect(screen.queryByLabelText("Pick date")).toBeNull(),
    );
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    // Pending was cleared: reopening and dismissing from outside must
    // not resurface the earlier date.
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Schedule Plan the week" }),
    );
    await screen.findByLabelText("Pick date");
    fireEvent.pointerDown(document.body);
    expect(mocks.update.mutate).not.toHaveBeenCalled();
  });

  it("clears a pending pick without scheduling when the Actions trigger closes its menu", async () => {
    render(
      <TaskRow task={makeTask({ title: "Water plants" })} lists={[]} />,
    );

    // Capture the trigger before opening: while the modal menu is open
    // Radix aria-hides everything outside its content, so the trigger
    // is no longer findable by role.
    const trigger = screen.getByRole("button", {
      name: "Actions for Water plants",
    });
    expect(trigger.getAttribute("data-actions-trigger")).toBe("task-1");

    const input = await openActionsSchedulePick("Water plants");
    fireEvent.change(input, { target: { value: "2027-01-15" } });
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    fireEvent.pointerDown(trigger);

    await waitFor(() =>
      expect(screen.queryByLabelText("Pick date")).toBeNull(),
    );
    expect(mocks.update.mutate).not.toHaveBeenCalled();

    // Pending was cleared: reopening and dismissing from outside must
    // not resurface the earlier date.
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Water plants" }),
    );
    await screen.findByLabelText("Pick date");
    fireEvent.pointerDown(document.body);
    expect(mocks.update.mutate).not.toHaveBeenCalled();
  });

  // Real-browser toggle-click: the trigger sits under the modal menu
  // layer with pointer-events:none, so clicking it to close actually
  // targets the page behind it and the data-attribute check above
  // never matches. The flush must instead cancel when the interaction
  // coordinates land inside the trigger's rect. jsdom rects are
  // zero-area (skipped by the flush), so stub a real rect here; the
  // pure `isPointInRect` geometry is unit-tested separately.
  const stubTriggerRect = (trigger: HTMLElement) =>
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 10,
      y: 20,
      width: 44,
      height: 44,
      top: 20,
      left: 10,
      right: 54,
      bottom: 64,
      toJSON: () => ({}),
    } as unknown as DOMRect);

  it("clears a pending pick without scheduling when an outside pointerdown lands inside the triage Schedule trigger rect", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    const trigger = screen.getByRole("button", {
      name: "Schedule Plan the week",
    });
    const rectSpy = stubTriggerRect(trigger);
    try {
      const input = await openTriageSchedulePick("Plan the week");
      fireEvent.change(input, { target: { value: "2027-01-15" } });
      expect(mocks.update.mutate).not.toHaveBeenCalled();

      // Target is <body> (as in a browser, where the click falls
      // through the pointer-events:none trigger), but the coordinates
      // are inside the stubbed trigger rect: cancel, do not commit.
      fireEvent.pointerDown(document.body, { clientX: 32, clientY: 42 });

      await waitFor(() =>
        expect(screen.queryByLabelText("Pick date")).toBeNull(),
      );
      expect(mocks.update.mutate).not.toHaveBeenCalled();

      // Pending was cleared: reopening and dismissing from outside
      // (0,0 is outside the stubbed rect) must not resurface it.
      fireEvent.pointerDown(
        screen.getByRole("button", { name: "Schedule Plan the week" }),
      );
      await screen.findByLabelText("Pick date");
      fireEvent.pointerDown(document.body);
      expect(mocks.update.mutate).not.toHaveBeenCalled();
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("still flushes a pending pick when an outside pointerdown lands outside the Actions trigger rect", async () => {
    render(
      <TaskRow task={makeTask({ title: "Water plants" })} lists={[]} />,
    );

    const trigger = screen.getByRole("button", {
      name: "Actions for Water plants",
    });
    const rectSpy = stubTriggerRect(trigger);
    try {
      const input = await openActionsSchedulePick("Water plants");
      fireEvent.change(input, { target: { value: "2027-01-15" } });
      expect(mocks.update.mutate).not.toHaveBeenCalled();

      // Genuine outside click: coordinates far outside the trigger
      // rect, so the flush commits exactly as before.
      fireEvent.pointerDown(document.body, { clientX: 500, clientY: 500 });

      expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
      expect(mocks.update.mutate).toHaveBeenCalledWith(
        expect.objectContaining({
          task: expect.objectContaining({ id: "task-1" }),
          patch: expect.objectContaining({ dueDate: "2027-01-15" }),
          label: "Scheduled.",
        }),
      );
      await waitFor(() =>
        expect(screen.queryByLabelText("Pick date")).toBeNull(),
      );
    } finally {
      rectSpy.mockRestore();
    }
  });

  // Focus return on commit (browser-proven defect): Enter/Tab commits
  // close the menu programmatically via `scheduleOn`, bypassing Radix's
  // own focus return, so focus was left on <body>. Keyboard commits
  // must return focus to the scheduling menu's trigger; blur commits
  // (mouse context) and the outside-dismiss flush (user clicked
  // elsewhere) must not steal focus back to the trigger. Triggers are
  // captured before opening because Radix aria-hides them while open.
  // jsdom masking: Radix's FocusScope returns focus to the trigger on
  // unmount regardless of commit source (in a browser the outside
  // click's default focus moves after that cleanup, which is why the
  // defect report sees <body> there), so `activeElement` alone cannot
  // tell who focused the trigger. Recording the caller stack of
  // `trigger.focus()` calls distinguishes `scheduleOn`'s explicit
  // return-focus (the behaviour under test, now deferred one frame
  // via `scheduleOnDeferredFocus` → `focusPickCommitFallback`) from
  // Radix's own return. Positives must `waitFor` the deferred frame.
  const trackScheduleOnFocus = (trigger: HTMLElement) => {
    const scheduleOnFocusStacks: string[] = [];
    const originalFocus = trigger.focus.bind(trigger);
    const focusSpy = vi.spyOn(trigger, "focus").mockImplementation(() => {
      const stack = new Error().stack ?? "";
      if (stack.includes("scheduleOn")) scheduleOnFocusStacks.push(stack);
      originalFocus();
    });
    return { focusSpy, scheduleOnFocusStacks };
  };

  it("returns focus to the Schedule trigger after an Enter commit in the triage menu", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    const trigger = screen.getByRole("button", {
      name: "Schedule Plan the week",
    });
    const { focusSpy, scheduleOnFocusStacks } = trackScheduleOnFocus(trigger);
    try {
      const input = await openTriageSchedulePick("Plan the week");
      fireEvent.change(input, { target: { value: "2027-01-15" } });

      fireEvent.keyDown(input, { key: "Enter" });

      expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(screen.queryByLabelText("Pick date")).toBeNull(),
      );
      // Focus return is deferred one frame (the triage unmount
      // fallback ordering), so wait for the deferred focus itself.
      await waitFor(() =>
        expect(scheduleOnFocusStacks.length).toBeGreaterThan(0),
      );
      expect(document.activeElement).toBe(trigger);
    } finally {
      focusSpy.mockRestore();
    }
  });

  it("returns focus to the Actions trigger after a Tab commit in the overflow menu", async () => {
    render(
      <TaskRow task={makeTask({ title: "Water plants" })} lists={[]} />,
    );

    const trigger = screen.getByRole("button", {
      name: "Actions for Water plants",
    });
    const { focusSpy, scheduleOnFocusStacks } = trackScheduleOnFocus(trigger);
    try {
      const input = await openActionsSchedulePick("Water plants");
      fireEvent.change(input, { target: { value: "2027-01-15" } });

      fireEvent.keyDown(input, { key: "Tab" });

      expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(screen.queryByLabelText("Pick date")).toBeNull(),
      );
      await waitFor(() =>
        expect(scheduleOnFocusStacks.length).toBeGreaterThan(0),
      );
      expect(document.activeElement).toBe(trigger);
    } finally {
      focusSpy.mockRestore();
    }
  });

  it("does not steal focus to the trigger on a blur commit", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    const trigger = screen.getByRole("button", {
      name: "Schedule Plan the week",
    });
    const { focusSpy, scheduleOnFocusStacks } = trackScheduleOnFocus(trigger);
    try {
      const input = await openTriageSchedulePick("Plan the week");
      fireEvent.change(input, { target: { value: "2027-01-15" } });

      fireEvent.blur(input);

      // The blur commit still schedules, but `scheduleOn` must not
      // focus the trigger: focus stays where the user's click/blur
      // left it instead of jumping back.
      expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(screen.queryByLabelText("Pick date")).toBeNull(),
      );
      expect(scheduleOnFocusStacks).toEqual([]);
    } finally {
      focusSpy.mockRestore();
    }
  });

  it("does not steal focus to the trigger when an outside dismiss flushes the pick", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    const trigger = screen.getByRole("button", {
      name: "Schedule Plan the week",
    });
    const { focusSpy, scheduleOnFocusStacks } = trackScheduleOnFocus(trigger);
    try {
      const input = await openTriageSchedulePick("Plan the week");
      fireEvent.change(input, { target: { value: "2027-01-15" } });

      // The user clicked elsewhere on the page: the flush schedules but
      // must not pull focus back to the trigger.
      fireEvent.pointerDown(document.body);

      expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(screen.queryByLabelText("Pick date")).toBeNull(),
      );
      expect(scheduleOnFocusStacks).toEqual([]);
    } finally {
      focusSpy.mockRestore();
    }
  });

  // The dismissal-source wiring behind those negatives: pick-date
  // closes (enter/tab/blur/outside) preventDefault Radix's
  // onCloseAutoFocus return so our own focus logic is the only one
  // acting (deferred focus for keyboard paths, deliberate no-focus
  // for blur/outside); item/escape/trigger closes keep Radix's
  // default return to the trigger. jsdom can drive the real Radix
  // handlers here because FocusScope unmount dispatch is a plain
  // zero timer whose composed internal handler focuses the trigger
  // unless our handler preventDefaults first — so total trigger.focus
  // calls (spy installed after open) discriminate the two paths.
  it("deferred-focuses its own trigger on a Tab-partial dismiss without committing", async () => {
    render(
      <TaskRow task={makeTask({ title: "Water plants" })} lists={[]} />,
    );

    const trigger = screen.getByRole("button", {
      name: "Actions for Water plants",
    });
    const { focusSpy, scheduleOnFocusStacks } = trackScheduleOnFocus(trigger);
    try {
      const input = await openActionsSchedulePick("Water plants");
      fireEvent.change(input, { target: { value: "0002-12-25" } });

      fireEvent.keyDown(input, { key: "Tab" });

      expect(mocks.update.mutate).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(screen.queryByLabelText("Pick date")).toBeNull(),
      );
      // Tab-partial records source `tab`: Radix return is prevented
      // and the deferred manual focus lands on the own trigger.
      await waitFor(() =>
        expect(scheduleOnFocusStacks.length).toBeGreaterThan(0),
      );
      expect(document.activeElement).toBe(trigger);
    } finally {
      focusSpy.mockRestore();
    }
  });

  it("prevents Radix from refocusing the trigger after an outside-dismiss flush", async () => {
    render(
      <TaskRow task={makeTask({ title: "Water plants" })} lists={[]} />,
    );

    const trigger = screen.getByRole("button", {
      name: "Actions for Water plants",
    });
    const input = await openActionsSchedulePick("Water plants");
    // Spy only from now on: opening the menu may legitimately move
    // focus, but the close must not focus the trigger at all.
    const focusSpy = vi.spyOn(trigger, "focus");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.change(input, { target: { value: "2027-01-15" } });
      fireEvent.pointerDown(document.body);

      expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
      // Flush React's close and FocusScope's zero-timer unmount dispatch
      // deterministically instead of racing a real setTimeout(0).
      await act(async () => {
        await vi.runAllTimersAsync();
      });
      expect(screen.queryByLabelText("Pick date")).toBeNull();
      expect(focusSpy).not.toHaveBeenCalled();
      expect(document.activeElement).not.toBe(trigger);
    } finally {
      focusSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("lets Radix return focus to the trigger after a plain menu-item click", async () => {
    render(
      <TaskRow task={makeTask({ title: "Water plants" })} lists={[]} />,
    );

    const trigger = screen.getByRole("button", {
      name: "Actions for Water plants",
    });
    await openActionsSchedulePick("Water plants");
    const focusSpy = vi.spyOn(trigger, "focus");
    try {
      fireEvent.click(screen.getByRole("menuitem", { name: "Tomorrow" }));

      expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
      // Item closes keep source `item`: onCloseAutoFocus allows
      // Radix's internal handler, which focuses the trigger.
      await waitFor(() => expect(document.activeElement).toBe(trigger));
      expect(focusSpy).toHaveBeenCalled();
    } finally {
      focusSpy.mockRestore();
    }
  });

  it("returns focus to the trigger on Escape from the pick-date input", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    const trigger = screen.getByRole("button", {
      name: "Schedule Plan the week",
    });
    const input = await openTriageSchedulePick("Plan the week");
    fireEvent.change(input, { target: { value: "2027-01-15" } });

    fireEvent.keyDown(input, { key: "Escape" });

    expect(mocks.update.mutate).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.queryByLabelText("Pick date")).toBeNull(),
    );
    // Escape records source `escape`: Radix's default return applies.
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});

describe("MenuPickDateInput pending reporting", () => {
  it("shows a calendar cue and placeholder while empty, hiding it once a date is staged", () => {
    const { container } = render(
      <MenuPickDateInput id="pick-cue" onCommit={() => undefined} />,
    );
    const input = container.querySelector<HTMLInputElement>("input")!;
    expect(input.closest(".pick-date-field")).toBeTruthy();
    const classes = input.className.split(/\s+/);
    expect(classes).toEqual(
      expect.arrayContaining([
        "input",
        "date-input",
        "min-h-10",
        "w-full",
        "min-w-0",
      ]),
    );
    expect(container.querySelector("svg")).toBeTruthy();
    expect(screen.getByText("Select date")).toBeTruthy();

    fireEvent.change(input, { target: { value: "2027-01-15" } });
    expect(screen.queryByText("Select date")).toBeNull();
  });

  // The parent flushes from `onPendingChange` when Radix dismisses the
  // menu from outside (before blur can fire), so the contract is:
  // raw value on every `change`; `null` on Enter-commit, Escape-cancel,
  // blur-attempt completion, and unmount. Tab additionally owns
  // dismissal: committable commits, anything else clears pending and
  // calls `onDismiss` without committing.
  const renderPick = () => {
    const onCommit = vi.fn();
    const onPendingChange = vi.fn();
    const onDismiss = vi.fn();
    const { container, unmount } = render(
      <MenuPickDateInput
        id="pick-direct"
        onCommit={onCommit}
        onPendingChange={onPendingChange}
        onDismiss={onDismiss}
      />,
    );
    const input = container.querySelector<HTMLInputElement>("input")!;
    return { input, onCommit, onPendingChange, onDismiss, unmount };
  };

  it("reports the raw value on change, including padded partials, without committing", () => {
    const { input, onCommit, onPendingChange } = renderPick();

    fireEvent.change(input, { target: { value: "2027-01-15" } });
    expect(onPendingChange).toHaveBeenCalledWith("2027-01-15");
    expect(onCommit).not.toHaveBeenCalled();

    // Reported verbatim: committability is the parent/helper's call.
    fireEvent.change(input, { target: { value: "0002-12-25" } });
    expect(onPendingChange).toHaveBeenLastCalledWith("0002-12-25");
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("clears pending on an Enter commit, but keeps it when Enter hits a partial", () => {
    const { input, onCommit, onPendingChange } = renderPick();

    fireEvent.change(input, { target: { value: "0002-12-25" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCommit).not.toHaveBeenCalled();
    expect(onPendingChange).not.toHaveBeenCalledWith(null);
    expect(onPendingChange).toHaveBeenLastCalledWith("0002-12-25");

    fireEvent.change(input, { target: { value: "2027-01-15" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith("2027-01-15", "enter");
    expect(onPendingChange).toHaveBeenLastCalledWith(null);
  });

  for (const shiftKey of [false, true] as const) {
    it(`commits a complete pending date on ${shiftKey ? "Shift+Tab" : "Tab"} exactly once and does not dismiss`, () => {
      const { input, onCommit, onPendingChange, onDismiss } = renderPick();

      fireEvent.change(input, { target: { value: "2027-01-15" } });
      const stopSpy = vi.spyOn(Event.prototype, "stopPropagation");
      const preventSpy = vi.spyOn(Event.prototype, "preventDefault");
      try {
        fireEvent.keyDown(input, { key: "Tab", shiftKey });
        // Tab is owned here, never bubbled to the trapping modal layer.
        expect(stopSpy).toHaveBeenCalled();
        expect(preventSpy).toHaveBeenCalled();
      } finally {
        stopSpy.mockRestore();
        preventSpy.mockRestore();
      }

      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit).toHaveBeenCalledWith("2027-01-15", "tab");
      expect(onDismiss).not.toHaveBeenCalled();
      expect(onPendingChange).toHaveBeenLastCalledWith(null);

      // The blur that follows still cannot double-commit.
      fireEvent.blur(input);
      expect(onCommit).toHaveBeenCalledTimes(1);
    });
  }

  it("dismisses without committing on Tab with a padded partial, clears pending, and a later blur cannot commit", () => {
    const { input, onCommit, onPendingChange, onDismiss } = renderPick();

    fireEvent.change(input, { target: { value: "0002-12-25" } });
    const stopSpy = vi.spyOn(Event.prototype, "stopPropagation");
    const preventSpy = vi.spyOn(Event.prototype, "preventDefault");
    try {
      fireEvent.keyDown(input, { key: "Tab" });
      expect(stopSpy).toHaveBeenCalled();
      expect(preventSpy).toHaveBeenCalled();
    } finally {
      stopSpy.mockRestore();
      preventSpy.mockRestore();
    }

    expect(onCommit).not.toHaveBeenCalled();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onPendingChange).toHaveBeenLastCalledWith(null);
    expect(input.value).toBe("");

    // Cancelled semantics: pending was cleared before dismissing, so
    // neither the blur from closing nor any later flush can commit.
    fireEvent.blur(input);
    expect(onCommit).not.toHaveBeenCalled();
    expect(onPendingChange).toHaveBeenLastCalledWith(null);
  });

  it("dismisses without committing on Shift+Tab when nothing is pending", () => {
    const { input, onCommit, onPendingChange, onDismiss } = renderPick();

    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });

    expect(onCommit).not.toHaveBeenCalled();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onPendingChange).toHaveBeenLastCalledWith(null);
  });

  it("clears pending on Escape-cancel and never commits that pick on blur", () => {
    const { input, onCommit, onPendingChange } = renderPick();

    fireEvent.change(input, { target: { value: "2027-01-15" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onPendingChange).toHaveBeenLastCalledWith(null);
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.blur(input);
    expect(onCommit).not.toHaveBeenCalled();
    expect(onPendingChange).toHaveBeenLastCalledWith(null);
  });

  it("clears pending when a blur attempt commits a complete date", () => {
    const { input, onCommit, onPendingChange } = renderPick();

    fireEvent.change(input, { target: { value: "2027-01-15" } });
    fireEvent.blur(input);

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith("2027-01-15", "blur");
    expect(onPendingChange).toHaveBeenLastCalledWith(null);
  });

  it("clears pending when a blur attempt completes without a committable date", () => {
    const { input, onCommit, onPendingChange } = renderPick();

    fireEvent.change(input, { target: { value: "0002-12-25" } });
    fireEvent.blur(input);

    expect(onCommit).not.toHaveBeenCalled();
    expect(onPendingChange).toHaveBeenLastCalledWith(null);
  });

  it("clears pending on unmount so a closed menu cannot flush a stale pick later", () => {
    const { input, onPendingChange, unmount } = renderPick();

    fireEvent.change(input, { target: { value: "2027-01-15" } });
    expect(onPendingChange).toHaveBeenLastCalledWith("2027-01-15");

    unmount();
    expect(onPendingChange).toHaveBeenLastCalledWith(null);
  });
});

describe("pickCommitFromPending", () => {
  it("returns a complete valid pending date for flushing", () => {
    expect(pickCommitFromPending("2027-01-15")).toBe("2027-01-15");
    expect(pickCommitFromPending("1900-01-15")).toBe("1900-01-15");
  });

  it("returns null for a padded partial year", () => {
    expect(pickCommitFromPending("0002-12-25")).toBeNull();
  });

  it("returns null when nothing is pending", () => {
    expect(pickCommitFromPending(null)).toBeNull();
    expect(pickCommitFromPending("")).toBeNull();
  });

  it("returns null for a rollover date that is not a real calendar date", () => {
    expect(pickCommitFromPending("2027-02-31")).toBeNull();
  });
});

describe("isPointInRect", () => {
  const rect = { left: 10, top: 20, right: 110, bottom: 70 };

  it("contains interior points, edge midpoints, and all four corners (inclusive)", () => {
    expect(isPointInRect(60, 45, rect)).toBe(true);
    expect(isPointInRect(10, 45, rect)).toBe(true);
    expect(isPointInRect(110, 45, rect)).toBe(true);
    expect(isPointInRect(60, 20, rect)).toBe(true);
    expect(isPointInRect(60, 70, rect)).toBe(true);
    expect(isPointInRect(10, 20, rect)).toBe(true);
    expect(isPointInRect(110, 20, rect)).toBe(true);
    expect(isPointInRect(10, 70, rect)).toBe(true);
    expect(isPointInRect(110, 70, rect)).toBe(true);
  });

  it("excludes points just outside each edge and diagonal outside points", () => {
    expect(isPointInRect(9, 45, rect)).toBe(false);
    expect(isPointInRect(111, 45, rect)).toBe(false);
    expect(isPointInRect(60, 19, rect)).toBe(false);
    expect(isPointInRect(60, 71, rect)).toBe(false);
    expect(isPointInRect(9, 19, rect)).toBe(false);
    expect(isPointInRect(111, 71, rect)).toBe(false);
  });
});

describe("triage row demotion below 480px", () => {
  it("wraps the triage cluster below the title below 480px and keeps it on the title line at 480px and up", () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    // Row: wrap below 480px, nowrap (single line) at 480px and up
    // (md+ was already nowrap and is unchanged).
    const row = screen.getByText("Plan the week").closest("[data-task-id]");
    expect(row?.className).toContain("flex-wrap");
    expect(row?.className).toContain("min-[480px]:flex-nowrap");
    expect(row?.className).not.toContain("md:flex-nowrap");

    // Title block claims the rest of line 1 after the checkbox below
    // 480px only.
    const titleBlock = screen
      .getByRole("button", { name: "Plan the week" })
      .closest("div")?.parentElement;
    // 100% minus the 44px checkbox and the 2px row gap, so check +
    // title exactly fill line 1 and the triage cluster wraps below at
    // 320px, exactly as before. At 480px and up the override drops
    // away so flex-1 shares the line with the triage cluster.
    expect(titleBlock?.className).toContain(
      "max-[479px]:basis-[calc(100%-2.875rem)]",
    );
    expect(titleBlock?.className).not.toContain(
      "max-md:basis-[calc(100%-2.875rem)]",
    );

    // Triage cluster drops to the second line below 480px,
    // right-aligned, with 44px mobile targets (unchanged at all
    // widths below md).
    const schedule = screen.getByRole("button", {
      name: "Schedule Plan the week",
    });
    expect(schedule.className).toContain("max-md:h-11");
    expect(schedule.className).toContain("max-md:w-11");
    expect(schedule.parentElement?.className).toContain("max-md:ml-auto");
  });

  it("keeps non-triage rows single-line (no wrap demotion)", () => {
    render(<TaskRow task={makeTask({ title: "Water plants" })} lists={[]} />);

    const row = screen.getByText("Water plants").closest("[data-task-id]");
    expect(row?.className).not.toContain("flex-wrap");
  });
});

describe("pick-date dismissal close-auto-focus decision", () => {
  // The handler itself, driven with a fake event: pick-date paths
  // preventDefault (manual logic owns focus); escape/item/trigger
  // keep Radix's default. The ref is always consumed/cleared.
  it.each([
    ["enter", true],
    ["tab", true],
    ["blur", true],
    ["outside", true],
    ["escape", false],
    ["item", false],
    ["trigger", false],
    [null, false],
  ] as Array<[PickDateDismissalSource | null, boolean]>)(
    "source %s preventDefaults=%s and clears the ref",
    (source, prevented) => {
      const ref = { current: source };
      const event = { preventDefault: vi.fn() };

      handlePickDateCloseAutoFocus(ref, event);

      expect(event.preventDefault).toHaveBeenCalledTimes(
        prevented ? 1 : 0,
      );
      expect(ref.current).toBeNull();
      expect(shouldPreventRadixCloseAutoFocus(source)).toBe(prevented);
    },
  );
});

describe("focusPickCommitFallback", () => {
  // The deferred one-frame-after-commit chain. A real triage row
  // unmount is driven by the mutation cache, which the component
  // tests mock away, so the unmounted-trigger branches are proven
  // here against stub DOM with the exported helper.
  const detachedTrigger = () => document.createElement("button");

  it("focuses the trigger itself when it is still in the document", () => {
    render(
      <>
        <button type="button" data-schedule-trigger="other">
          Other schedule
        </button>
        <button type="button" aria-label="own trigger">
          Own
        </button>
      </>,
    );
    const own = screen.getByRole("button", { name: "own trigger" });

    expect(focusPickCommitFallback({ trigger: own })).toBe(own);
    expect(document.activeElement).toBe(own);
  });

  it("focuses the first schedule trigger in the captured list region when the trigger unmounted", () => {
    render(
      <>
        <button type="button" data-schedule-trigger="outside-region">
          Outside schedule
        </button>
        <section>
          <button type="button" data-actions-trigger="in-actions">
            In-region actions
          </button>
          <button type="button" data-schedule-trigger="next-row">
            Next schedule
          </button>
          <button type="button" data-schedule-trigger="later-row">
            Later schedule
          </button>
        </section>
      </>,
    );
    const scope = screen
      .getByRole("button", { name: "Next schedule" })
      .closest("section") as HTMLElement;
    const next = screen.getByRole("button", { name: "Next schedule" });

    const result = focusPickCommitFallback({
      trigger: detachedTrigger(),
      scope,
    });

    // Same-region schedule triggers win over the document-earlier
    // outside one and over in-region actions triggers.
    expect(result).toBe(next);
    expect(document.activeElement).toBe(next);
  });

  it("falls back to a schedule trigger elsewhere in the document before actions triggers", () => {
    render(
      <>
        <section>
          <button type="button" data-actions-trigger="in-actions">
            In-region actions
          </button>
        </section>
        <button type="button" data-schedule-trigger="elsewhere">
          Elsewhere schedule
        </button>
      </>,
    );
    const scope = screen
      .getByRole("button", { name: "In-region actions" })
      .closest("section") as HTMLElement;
    const elsewhere = screen.getByRole("button", {
      name: "Elsewhere schedule",
    });

    expect(
      focusPickCommitFallback({ trigger: detachedTrigger(), scope }),
    ).toBe(elsewhere);
    expect(document.activeElement).toBe(elsewhere);
  });

  it("focuses the first actions trigger when no schedule triggers remain", () => {
    render(
      <button type="button" data-actions-trigger="only-actions">
        Only actions
      </button>,
    );
    const actions = screen.getByRole("button", { name: "Only actions" });

    expect(focusPickCommitFallback({ trigger: detachedTrigger() })).toBe(
      actions,
    );
    expect(document.activeElement).toBe(actions);
  });

  it("focuses the page-focus-target heading when no triggers remain", () => {
    render(
      <h1>
        <span data-page-focus-target tabIndex={-1}>
          Inbox
        </span>
      </h1>,
    );
    const heading = screen.getByText("Inbox");

    expect(focusPickCommitFallback({ trigger: detachedTrigger() })).toBe(
      heading,
    );
    expect(document.activeElement).toBe(heading);
  });

  it("focuses the first h1 (making it focusable) when unmarked", () => {
    render(<h1>Inbox</h1>);
    const heading = screen.getByRole("heading", { name: "Inbox" });

    expect(focusPickCommitFallback({ trigger: null })).toBe(heading);
    expect(heading.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(heading);
  });

  it("gives up to <body> when nothing focusable remains", () => {
    render(<p>Empty list</p>);

    expect(focusPickCommitFallback({ trigger: detachedTrigger() })).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });
});

describe("deferPickCommitFocus retry monitor", () => {
  // Browser-proven race (R12 @390px): on a triage Enter/Tab commit the
  // first deferred frame focused the row's own Schedule trigger while
  // it was still mounted, then the async optimistic removal unmounted
  // the row ~35ms later and focus collapsed to <body> — the fallback
  // chain never ran. The monitor must keep watching after the first
  // focus and fall back the moment the trigger detaches, without
  // stealing focus the user deliberately moved in the meantime. Short
  // retry delays keep these fast; production defaults are the rAF +
  // ~60/180/400ms cadence.
  const SHORT_DELAYS = [30, 30] as const;

  it("falls back to the next schedule trigger when the own trigger detaches after the first frame", async () => {
    const { rerender } = render(
      <section>
        <button type="button" key="own" data-schedule-trigger="own">
          Own schedule
        </button>
        <button type="button" key="next" data-schedule-trigger="next-row">
          Next schedule
        </button>
      </section>,
    );
    const own = screen.getByRole("button", { name: "Own schedule" });
    const next = screen.getByRole("button", { name: "Next schedule" });
    const scope = own.closest("section") as HTMLElement;

    deferPickCommitFocus({ trigger: own, scope, retryDelaysMs: SHORT_DELAYS });

    // First attempt lands on the still-mounted own trigger...
    await waitFor(() => expect(document.activeElement).toBe(own));
    // ...then the optimistic removal detaches it (rerender-unmount,
    // as React would). The captured element ref is now detached.
    rerender(
      <section>
        <button
          type="button"
          key="next"
          data-schedule-trigger="next-row"
        >
          Next schedule
        </button>
      </section>,
    );

    await waitFor(() => expect(document.activeElement).toBe(next));
  });

  it("falls back to the page-focus-target heading on the last row when the own trigger detaches", async () => {
    const { rerender } = render(
      <>
        <h1>
          <span data-page-focus-target tabIndex={-1}>
            Inbox
          </span>
        </h1>
        <button type="button" data-schedule-trigger="own">
          Own schedule
        </button>
      </>,
    );
    const own = screen.getByRole("button", { name: "Own schedule" });
    const heading = screen.getByText("Inbox");

    deferPickCommitFocus({ trigger: own, retryDelaysMs: SHORT_DELAYS });

    await waitFor(() => expect(document.activeElement).toBe(own));
    rerender(
      <h1>
        <span data-page-focus-target tabIndex={-1}>
          Inbox
        </span>
      </h1>,
    );

    await waitFor(() => expect(document.activeElement).toBe(heading));
  });

  it("aborts without stealing when the user deliberately moved focus during the monitor window", async () => {
    const { rerender } = render(
      <>
        <button type="button" key="own" data-schedule-trigger="own">
          Own schedule
        </button>
        <button type="button" key="next" data-schedule-trigger="next-row">
          Next schedule
        </button>
        <button type="button" key="user">
          User target
        </button>
      </>,
    );
    const own = screen.getByRole("button", { name: "Own schedule" });
    const userTarget = screen.getByRole("button", { name: "User target" });

    vi.useFakeTimers();
    try {
      deferPickCommitFocus({ trigger: own, retryDelaysMs: SHORT_DELAYS });
      // First attempt lands on the animation frame.
      await vi.advanceTimersByTimeAsync(20);
      expect(document.activeElement).toBe(own);
      // The user moves focus themselves, then the optimistic removal
      // detaches the own trigger: the next attempt must abort, not
      // fall back and steal focus away from the user target.
      userTarget.focus();
      rerender(
        <>
          <button type="button" key="next" data-schedule-trigger="next-row">
            Next schedule
          </button>
          <button type="button" key="user">
            User target
          </button>
        </>,
      );

      // Outlast every retry (rAF + 30ms + 30ms) and confirm no steal.
      await vi.advanceTimersByTimeAsync(200);
      expect(document.activeElement).toBe(userTarget);
    } finally {
      cancelPendingPickCommitFocus();
      vi.useRealTimers();
    }
  });

  it("is superseded by a second commit so the first monitor never falls back", async () => {
    const { rerender } = render(
      <>
        <button type="button" key="a" data-schedule-trigger="own-a">
          Own A
        </button>
        <button type="button" key="next-a" data-schedule-trigger="next-a">
          Next A
        </button>
        <button type="button" key="b" data-schedule-trigger="own-b">
          Own B
        </button>
      </>,
    );
    const ownB = screen.getByRole("button", { name: "Own B" });

    vi.useFakeTimers();
    try {
      deferPickCommitFocus({
        trigger: screen.getByRole("button", { name: "Own A" }),
        retryDelaysMs: [40, 40],
      });
      deferPickCommitFocus({ trigger: ownB, retryDelaysMs: [40, 40] });

      await vi.advanceTimersByTimeAsync(20);
      expect(document.activeElement).toBe(ownB);
      // Detaching the superseded commit's trigger must do nothing now.
      rerender(
        <>
          <button type="button" key="next-a" data-schedule-trigger="next-a">
            Next A
          </button>
          <button type="button" key="b" data-schedule-trigger="own-b">
            Own B
          </button>
        </>,
      );

      await vi.advanceTimersByTimeAsync(200);
      expect(document.activeElement).toBe(ownB);
    } finally {
      cancelPendingPickCommitFocus();
      vi.useRealTimers();
    }
  });

  it("falls back to the next triage row after a real Enter commit when the row is removed after the first focus", async () => {
    // Component-level version of the race: a real triage Enter commit
    // starts the monitor; the mocked mutation does not unmount the
    // row, so simulate the optimistic removal by removing the row
    // node after the first focus has landed.
    render(
      <section>
        <TaskRow
          task={makeTask({ id: "task-1", title: "Alpha" })}
          lists={[]}
          triage
        />
        <TaskRow
          task={makeTask({ id: "task-2", title: "Beta" })}
          lists={[]}
          triage
        />
      </section>,
    );
    const alphaTrigger = screen.getByRole("button", {
      name: "Schedule Alpha",
    });
    const betaTrigger = screen.getByRole("button", {
      name: "Schedule Beta",
    });

    fireEvent.pointerDown(alphaTrigger);
    const input = await screen.findByLabelText(
      "Pick date",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "2027-01-15" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.queryByLabelText("Pick date")).toBeNull(),
    );
    // First monitor attempt focuses the own (still mounted) trigger.
    await waitFor(() => expect(document.activeElement).toBe(alphaTrigger));

    // Optimistic removal lands late: whole Alpha row leaves the DOM.
    alphaTrigger.closest("[data-task-id]")?.remove();

    await waitFor(
      () => expect(document.activeElement).toBe(betaTrigger),
      { timeout: 2000 },
    );
  });
});

describe("Pick a date… keyboard entry into the pick-date input", () => {
  // Radix traps Tab/arrows among the preset menu items; the date
  // input below them is not a menu item, so keyboard users could
  // never reach it. Each pick-bearing menu now carries a real
  // "Pick a date…" item after the presets whose select
  // preventDefaults (menu stays open) and moves focus into the
  // input, after which the input's own Enter/Tab semantics apply.
  it("exists after Next Week in the triage Schedule menu, focuses the input, and keeps the menu open", async () => {
    render(
      <TaskRow task={makeTask({ title: "Plan the week" })} lists={[]} triage />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Schedule Plan the week" }),
    );
    const pickItem = await screen.findByRole("menuitem", {
      name: "Pick a date…",
    });
    const nextWeek = screen.getByRole("menuitem", { name: "Next Week" });
    expect(
      nextWeek.compareDocumentPosition(pickItem) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
    try {
      fireEvent.click(pickItem);
      const input = await screen.findByLabelText("Pick date");
      // Menu stayed open and focus moved into the date input.
      expect(screen.getByRole("menu")).toBeTruthy();
      expect(document.activeElement).toBe(input);
      expect(focusSpy).toHaveBeenCalled();
    } finally {
      focusSpy.mockRestore();
    }

    // From there the existing input semantics commit on Enter.
    const input = screen.getByLabelText("Pick date") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "2027-01-15" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
    expect(mocks.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({ dueDate: "2027-01-15" }),
        label: "Scheduled.",
      }),
    );
  });

  it("exists after Next Week in the overflow actions menu and commits on Tab from the focused input", async () => {
    render(
      <TaskRow task={makeTask({ title: "Water plants" })} lists={[]} />,
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Water plants" }),
    );
    const pickItem = await screen.findByRole("menuitem", {
      name: "Pick a date…",
    });
    const nextWeek = screen.getByRole("menuitem", { name: "Next Week" });
    expect(
      nextWeek.compareDocumentPosition(pickItem) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(pickItem);
    const input = screen.getByLabelText("Pick date") as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole("menu")).toBeTruthy();

    fireEvent.change(input, { target: { value: "2027-01-15" } });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(mocks.update.mutate).toHaveBeenCalledTimes(1);
    expect(mocks.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({ dueDate: "2027-01-15" }),
        label: "Scheduled.",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByLabelText("Pick date")).toBeNull(),
    );
  });
});

describe("complete-toggle focus repair", () => {
  // Completing from the focused checkbox can unmount/move the row
  // (open lists), collapsing focus to <main>/<body>. The monitor
  // keeps watching the captured button and, once it detaches while
  // focus fell to <body>/<main>, moves focus to the next row's
  // toggle — unless the user deliberately moved focus meanwhile.
  it("focuses the next row's toggle after a real complete click when the row is removed", async () => {
    render(
      <section>
        <TaskRow
          task={makeTask({ id: "task-1", title: "Alpha" })}
          lists={[]}
        />
        <TaskRow
          task={makeTask({ id: "task-2", title: "Beta" })}
          lists={[]}
        />
      </section>,
    );
    const alphaToggle = screen.getByRole("button", {
      name: "Complete: Alpha",
    });
    const betaToggle = screen.getByRole("button", {
      name: "Complete: Beta",
    });

    alphaToggle.focus();
    fireEvent.click(alphaToggle);
    expect(mocks.complete).toHaveBeenCalledTimes(1);

    // Optimistic removal lands after the click: Alpha's row leaves
    // the DOM, taking the focused button with it.
    alphaToggle.closest("[data-task-id]")?.remove();

    await waitFor(
      () => expect(document.activeElement).toBe(betaToggle),
      { timeout: 2000 },
    );
  });

  it("does nothing while the captured button stays mounted (reopen label flip)", async () => {
    render(
      <TaskRow task={makeTask({ title: "Alpha" })} lists={[]} />,
    );
    const toggle = screen.getByRole("button", { name: "Complete: Alpha" });
    toggle.focus();

    expect(focusCompleteToggleFallback({ button: toggle })).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  it("falls back to the first toggle in scope when the captured next toggle is gone", () => {
    render(
      <section>
        <button type="button" className="task-check" aria-label="First toggle">
          1
        </button>
        <button type="button" className="task-check" aria-label="Later toggle">
          2
        </button>
      </section>,
    );
    const first = screen.getByRole("button", { name: "First toggle" });
    const scope = first.closest("section") as HTMLElement;

    const result = focusCompleteToggleFallback({
      button: document.createElement("button"),
      nextToggle: document.createElement("button"),
      scope,
    });

    expect(result).toBe(first);
    expect(document.activeElement).toBe(first);
  });

  it("falls back to the next row's title button when no toggles remain usable", () => {
    render(
      <div data-task-id="next-row">
        <button
          type="button"
          className="task-check"
          aria-label="Disabled toggle"
          disabled
        >
          <span />
        </button>
        <button type="button">Next title</button>
      </div>,
    );
    const row = screen.getByText("Next title").closest("[data-task-id]") as HTMLElement;
    const scope = row;

    const result = focusCompleteToggleFallback({
      button: document.createElement("button"),
      nextRow: row,
      scope,
    });

    expect(screen.getByRole("button", { name: "Next title" })).toBe(result);
    expect(document.activeElement).toBe(result);
  });

  it("aborts without stealing when the user moved focus during the monitor window", async () => {
    const { rerender } = render(
      <section>
        <button type="button" key="own" className="task-check" aria-label="Own toggle">
          own
        </button>
        <button type="button" key="next" className="task-check" aria-label="Next toggle">
          next
        </button>
        <button type="button" key="user" aria-label="User target">
          user
        </button>
      </section>,
    );
    const own = screen.getByRole("button", { name: "Own toggle" });
    const userTarget = screen.getByRole("button", { name: "User target" });
    const scope = own.closest("section") as HTMLElement;
    const next = screen.getByRole("button", { name: "Next toggle" });

    vi.useFakeTimers();
    try {
      deferCompleteToggleFocus({
        button: own,
        nextToggle: next,
        scope,
        retryDelaysMs: [30, 30],
      });
      userTarget.focus();
      rerender(
        <section>
          <button type="button" key="next" className="task-check" aria-label="Next toggle">
            next
          </button>
          <button type="button" key="user" aria-label="User target">
            user
          </button>
        </section>,
      );

      // First rAF attempt sees the deliberate focus move and aborts; run
      // past every retry window to prove no later attempt steals focus.
      await vi.advanceTimersByTimeAsync(20);
      expect(document.activeElement).toBe(userTarget);
      await vi.advanceTimersByTimeAsync(200);
      expect(document.activeElement).toBe(userTarget);
    } finally {
      cancelPendingCompleteToggleFocus();
      vi.useRealTimers();
    }
  });
});
