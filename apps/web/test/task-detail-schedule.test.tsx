// @vitest-environment jsdom
import type { ReactNode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  update: {
    mutateAsync: vi.fn(async (input: unknown) => input),
    mutate: vi.fn(),
    isPending: false,
  },
  remove: {
    mutate: vi.fn(),
    isPending: false,
  },
  navigate: vi.fn(),
  settings: {} as Record<string, unknown>,
  actions: {
    complete: vi.fn(),
    reopen: vi.fn(),
    snooze: vi.fn(),
    skip: vi.fn(),
    completing: false,
    snoozing: false,
    skipping: false,
    reopening: false,
  },
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  Link: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    user: { id: "u1", timezone: "UTC" },
    lists: [],
    settings: mocks.settings,
  }),
  useDeleteTask: () => mocks.remove,
  useTaskActions: () => mocks.actions,
  useUpdateTask: () => mocks.update,
}));

vi.mock("@/lib/undo", () => ({
  useUndoState: () => ({ canUndo: false, undo: vi.fn() }),
}));

vi.mock("@/lib/shortcuts", () => ({
  TASK_FIELD_EVENT: "morrow:task-field",
}));

vi.mock("@/components/DeliveryLedger", () => ({
  DeliveryLedger: () => null,
}));

vi.mock("@/components/DialogFrame", () => ({
  DialogFrame: ({
    open,
    children,
  }: {
    open: boolean;
    children?: ReactNode;
  }) => (open ? <div>{children}</div> : null),
}));

vi.mock("@/components/Markdown", () => ({
  Markdown: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({ openHermesWithPrompt: vi.fn() }),
}));

vi.mock("@/components/TaskExtras", () => ({
  AttachmentSection: () => null,
  SubtaskSection: () => null,
  TaskTagsSection: () => null,
}));

vi.mock("@radix-ui/react-dropdown-menu", () => {
  const Root = ({ children }: { children?: ReactNode }) => <>{children}</>;
  const Trigger = ({
    children,
  }: {
    children?: ReactNode;
    asChild?: boolean;
  }) => <>{children}</>;
  const Portal = ({ children }: { children?: ReactNode }) => <>{children}</>;
  const Content = ({
    children,
    className,
  }: {
    children?: ReactNode;
    className?: string;
  }) => (
    <div role="menu" className={className}>
      {children}
    </div>
  );
  const Item = ({
    children,
    onSelect,
  }: {
    children?: ReactNode;
    onSelect?: () => void;
  }) => (
    <button type="button" onClick={onSelect}>
      {children}
    </button>
  );
  const Separator = () => <hr />;
  return { Root, Trigger, Portal, Content, Item, Separator };
});

import { useTaskNoteEditor } from "@/components/TaskDetailNotes";
import {
  TaskDetail,
  type TaskEditDraft,
} from "@/components/TaskDetail";
import type { Task } from "@/api";
import { todayKeyInZone } from "@/lib/format";
import { makeTask } from "./helpers.js";

const today = () => todayKeyInZone("UTC");

if (typeof globalThis.requestAnimationFrame !== "function") {
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    value: (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    },
    writable: true,
  });
}

function openEditor(title = "Undated task") {
  render(<TaskDetail task={makeTask({ title })} lists={[]} />);
  fireEvent.click(screen.getByRole("button", { name: "Edit task" }));
  return screen.getByLabelText("When") as HTMLInputElement;
}

function repeatSelect() {
  return screen.getByLabelText("Repeat") as HTMLSelectElement;
}

function savePatch(): Record<string, unknown> {
  return (
    mocks.update.mutateAsync.mock.calls[0]![0] as {
      patch: Record<string, unknown>;
    }
  ).patch;
}

async function saveChanges() {
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(mocks.update.mutateAsync).toHaveBeenCalledTimes(1),
  );
  return savePatch();
}

function makeDraft(
  task: ReturnType<typeof makeTask>,
  overrides: Partial<TaskEditDraft> = {},
): TaskEditDraft {
  return {
    editing: true,
    editingTask: task,
    title: "Draft title",
    notes: "Draft notes",
    listId: "",
    allDay: false,
    dateValue: "",
    recurrenceValue: "none",
    customRrule: "",
    priority: "0",
    repeatEndMode: "none",
    repeatUntilDate: "",
    repeatCount: "10",
    remindOffset: "none",
    customOffset: "",
    reminderTime: "09:00",
    formError: null,
    ...overrides,
  };
}

function lastDraftCall(
  spy: ReturnType<typeof vi.fn>,
): [string, TaskEditDraft | null] {
  const calls = spy.mock.calls;
  return calls[calls.length - 1] as [string, TaskEditDraft | null];
}

describe("TaskDetail scheduling defaults", () => {
  afterEach(() => {
    cleanup();
    mocks.settings = {};
    mocks.update.mutateAsync.mockClear();
    mocks.update.mutate.mockClear();
    mocks.navigate.mockClear();
  });

  it("sets Today (no time) to an all-day date in one click", async () => {
    const when = openEditor("Call the dentist");

    fireEvent.click(screen.getByRole("button", { name: "Today (no time)" }));

    expect(when.type).toBe("date");
    expect(when.value).toBe(today());
    expect(
      (screen.getByLabelText("All day") as HTMLInputElement).checked,
    ).toBe(true);

    const patch = await saveChanges();
    expect(patch["dueDate"]).toBe(today());
    expect(patch["dueAt"]).toBeNull();
    expect(patch["allDay"]).toBe(true);
    expect(patch["rrule"]).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("anchors a repeat chosen without a date to today, all day", async () => {
    const when = openEditor("Water the plants");

    fireEvent.change(repeatSelect(), { target: { value: "daily" } });

    expect(when.type).toBe("date");
    expect(when.value).toBe(today());
    expect(
      (screen.getByLabelText("All day") as HTMLInputElement).checked,
    ).toBe(true);
    expect(
      screen.queryByText("Add a date first; recurrence needs a start."),
    ).toBeNull();

    const patch = await saveChanges();
    expect(patch["dueDate"]).toBe(today());
    expect(patch["dueAt"]).toBeNull();
    expect(patch["allDay"]).toBe(true);
    expect(patch["rrule"]).toBe("RRULE:FREQ=DAILY");
    expect(patch["dtstartLocal"]).toBe(today());
  });

  it("keeps the repeat anchored to today after clearing the date", async () => {
    const when = openEditor("Take vitamins");
    fireEvent.change(repeatSelect(), { target: { value: "daily" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear date" }));

    expect(when.value).toBe("");
    expect(
      screen.getByText("Starts today (no specific time)."),
    ).toBeTruthy();

    const patch = await saveChanges();
    expect(patch["dueDate"]).toBe(today());
    expect(patch["dueAt"]).toBeNull();
    expect(patch["allDay"]).toBe(true);
    expect(patch["rrule"]).toBe("RRULE:FREQ=DAILY");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps an undated non-recurring task undated", async () => {
    openEditor("Someday idea");

    const patch = await saveChanges();
    expect(patch["dueDate"]).toBeUndefined();
    expect(patch["dueAt"]).toBeUndefined();
    expect(patch["allDay"]).toBeUndefined();
    expect(patch["rrule"]).toBeUndefined();
  });

  function openAllDayEditor(task: ReturnType<typeof makeTask>) {
    render(<TaskDetail task={task} lists={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit task" }));
    return screen.getByLabelText("Reminder time") as HTMLInputElement;
  }

  it("initializes the reminder-time field from defaultRemindTime when nothing is stored", () => {
    mocks.settings = { defaultRemindTime: "07:30" };
    const reminderTime = openAllDayEditor(
      makeTask({
        title: "All-day no stored time",
        allDay: true,
        dueDate: "2026-12-02",
        reminderTimeLocal: null,
      }),
    );
    expect(reminderTime.value).toBe("07:30");
  });

  it("preserves a stored reminder time on open, even a stored 09:00", () => {
    mocks.settings = { defaultRemindTime: "07:30" };
    const reminderTime = openAllDayEditor(
      makeTask({
        title: "All-day stored time",
        allDay: true,
        dueDate: "2026-12-02",
        reminderTimeLocal: "09:00:00",
      }),
    );
    expect(reminderTime.value).toBe("09:00");
  });

  it("falls back to 09:00 when defaultRemindTime is unset", () => {
    const reminderTime = openAllDayEditor(
      makeTask({
        title: "All-day unset setting",
        allDay: true,
        dueDate: "2026-12-02",
        reminderTimeLocal: null,
      }),
    );
    expect(reminderTime.value).toBe("09:00");
  });

  it("sends an explicitly chosen reminder time on save", async () => {
    mocks.settings = { defaultRemindTime: "07:30" };
    const reminderTime = openAllDayEditor(
      makeTask({
        title: "All-day explicit time",
        allDay: true,
        dueDate: "2026-12-02",
        reminderTimeLocal: null,
        remindAt: "2026-12-02T12:30:00.000Z",
      }),
    );
    expect(reminderTime.value).toBe("07:30");

    fireEvent.change(screen.getByLabelText("Reminder"), {
      target: { value: "0" },
    });
    fireEvent.change(reminderTime, { target: { value: "21:00" } });

    const patch = await saveChanges();
    expect(patch["reminderTimeLocal"]).toBe("21:00:00");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not write reminderTimeLocal back when the field is untouched", async () => {
    mocks.settings = { defaultRemindTime: "07:30" };
    openAllDayEditor(
      makeTask({
        title: "All-day untouched time",
        allDay: true,
        dueDate: "2026-12-02",
        reminderTimeLocal: null,
        remindAt: "2026-12-02T12:30:00.000Z",
      }),
    );

    const patch = await saveChanges();
    expect(patch["reminderTimeLocal"]).toBeUndefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("TaskDetail edit draft preservation", () => {
  afterEach(() => {
    cleanup();
    mocks.update.mutateAsync.mockClear();
    mocks.update.mutate.mockClear();
    mocks.navigate.mockClear();
  });

  it("restores an editing draft on mount without entering edit manually", () => {
    const task = makeTask({ title: "Original title" });
    const draft = makeDraft(task, {
      title: "Restored title",
      notes: "Restored notes",
      priority: "4",
      allDay: true,
      dateValue: "2026-01-02",
    });
    const onDraftChange = vi.fn();

    const { container } = render(
      <TaskDetail
        task={task}
        lists={[]}
        draft={draft}
        onDraftChange={onDraftChange}
      />,
    );

    expect(
      (screen.getByLabelText("Title") as HTMLInputElement).value,
    ).toBe("Restored title");
    // Two "Notes" label associations exist (form field + section heading).
    expect(
      container.querySelector<HTMLTextAreaElement>("#task-notes")?.value,
    ).toBe("Restored notes");
    expect(
      (screen.getByLabelText("Priority") as HTMLSelectElement).value,
    ).toBe("4");
    const when = screen.getByLabelText("When") as HTMLInputElement;
    expect(when.type).toBe("date");
    expect(when.value).toBe("2026-01-02");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Title"), {
      target: { value: "Edited after restore" },
    });
    expect(lastDraftCall(onDraftChange)).toEqual([
      task.id,
      expect.objectContaining({
        editing: true,
        title: "Edited after restore",
        priority: "4",
      }),
    ]);
  });

  it("carries the draft across an unmount/remount (breakpoint resize)", () => {
    const task = makeTask({ title: "Original title" });
    let captured: TaskEditDraft | null = null;
    let capturedId: string | null = null;
    const onDraftChange = vi.fn(
      (taskId: string, draft: TaskEditDraft | null) => {
        capturedId = taskId;
        captured = draft;
      },
    );

    render(
      <TaskDetail task={task} lists={[]} onDraftChange={onDraftChange} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit task" }));
    fireEvent.change(screen.getByLabelText("Title"), {
      target: { value: "Typed at phone width" },
    });
    fireEvent.change(screen.getByLabelText("Priority"), {
      target: { value: "2" },
    });

    expect(capturedId).toBe(task.id);
    expect(captured).toEqual(
      expect.objectContaining({
        editing: true,
        title: "Typed at phone width",
        priority: "2",
      }),
    );
    const draftAfterTyping = captured;

    cleanup();
    render(
      <TaskDetail
        task={task}
        lists={[]}
        draft={draftAfterTyping}
        onDraftChange={onDraftChange}
      />,
    );

    expect(
      (screen.getByLabelText("Title") as HTMLInputElement).value,
    ).toBe("Typed at phone width");
    expect(
      (screen.getByLabelText("Priority") as HTMLSelectElement).value,
    ).toBe("2");
  });

  it("clears the draft on save", async () => {
    const task = makeTask({ title: "Original title" });
    const onDraftChange = vi.fn();
    render(
      <TaskDetail task={task} lists={[]} onDraftChange={onDraftChange} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit task" }));
    fireEvent.change(screen.getByLabelText("Title"), {
      target: { value: "Saved title" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(mocks.update.mutateAsync).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(lastDraftCall(onDraftChange)).toEqual([task.id, null]),
    );
    expect(screen.queryByLabelText("Title")).toBeNull();
  });

  it("clears the draft on cancel", () => {
    const task = makeTask({ title: "Original title" });
    const onDraftChange = vi.fn();
    render(
      <TaskDetail task={task} lists={[]} onDraftChange={onDraftChange} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit task" }));
    fireEvent.change(screen.getByLabelText("Title"), {
      target: { value: "Discarded title" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(lastDraftCall(onDraftChange)).toEqual([task.id, null]);
    expect(screen.queryByLabelText("Title")).toBeNull();
  });

  it("restores the incoming task's draft on switch and never leaks fields", () => {
    const taskA = makeTask({ id: "task-a", title: "Alpha" });
    const taskB = makeTask({ id: "task-b", title: "Beta" });
    const draftA = makeDraft(taskA, { title: "Alpha draft" });
    const draftB = makeDraft(taskB, { title: "Beta draft", priority: "3" });
    const onDraftChange = vi.fn();

    const { rerender } = render(
      <TaskDetail
        task={taskA}
        lists={[]}
        draft={draftA}
        onDraftChange={onDraftChange}
      />,
    );
    expect(
      (screen.getByLabelText("Title") as HTMLInputElement).value,
    ).toBe("Alpha draft");

    rerender(
      <TaskDetail
        task={taskB}
        lists={[]}
        draft={draftB}
        onDraftChange={onDraftChange}
      />,
    );
    expect(
      (screen.getByLabelText("Title") as HTMLInputElement).value,
    ).toBe("Beta draft");
    expect(
      (screen.getByLabelText("Priority") as HTMLSelectElement).value,
    ).toBe("3");

    rerender(
      <TaskDetail
        task={taskA}
        lists={[]}
        draft={draftA}
        onDraftChange={onDraftChange}
      />,
    );
    expect(
      (screen.getByLabelText("Title") as HTMLInputElement).value,
    ).toBe("Alpha draft");

    // No draft for the incoming task: the editor closes on its own task
    // instead of showing the previous task's draft fields.
    rerender(
      <TaskDetail
        task={taskB}
        lists={[]}
        draft={null}
        onDraftChange={onDraftChange}
      />,
    );
    expect(screen.queryByLabelText("Title")).toBeNull();
    expect(screen.getByText("Beta")).toBeTruthy();
  });
});

describe("TaskDetail action bar and notes header at phone widths", () => {
  afterEach(() => {
    cleanup();
  });

  it("keeps the bottom action bar on one scrollable row", () => {
    render(
      <TaskDetail
        task={makeTask({ title: "Call Sam", notes: "Ring twice" })}
        lists={[]}
        variant="page"
      />,
    );

    const done = screen.getByRole("button", { name: /Mark done/ });
    const bar = done.parentElement;
    expect(bar?.className).toContain("flex-nowrap");
    expect(bar?.className).toContain("overflow-x-auto");
    expect(bar?.className).not.toContain("flex-wrap");

    // Scroll container carries bottom padding so the last rows clear
    // the action bar at scroll-bottom.
    const scroller = bar?.previousElementSibling;
    expect(scroller?.className).toContain("pb-24");
  });

  it("caps every dropdown menu to the Radix available height with internal scroll", () => {
    render(
      <TaskDetail
        task={makeTask({ title: "Call Sam", notes: "Ring twice" })}
        lists={[]}
        variant="page"
      />,
    );

    // Both TaskDetail menus (Snooze and the ⋯ "More task actions" menu
    // whose Delete item clipped off-screen in short landscape viewports)
    // must cap to the Radix available height and scroll internally,
    // like the TaskRow menus. The mock renders every Content at once,
    // so assert on all of them: no uncapped menu remains.
    const menus = screen.getAllByRole("menu");
    expect(menus).toHaveLength(2);
    for (const menu of menus) {
      const classes = menu.className.split(/\s+/);
      expect(classes).toContain(
        "max-h-[var(--radix-dropdown-menu-content-available-height)]",
      );
      expect(classes).toContain("overflow-y-auto");
      expect(classes).toContain("min-w-52");
      expect(classes).toContain("shadow-lg");
    }
    // The second menu is the ⋯ actions menu carrying Delete.
    expect(
      screen.getByRole("button", { name: /Delete/ }),
    ).toBeTruthy();
  });

  it("marks the inspector heading as the desktop focus target, but not the page heading", () => {
    // Inspector variant (rail): App focuses this heading when the
    // panel opens at rail width, so it carries tabIndex -1 + marker.
    const { unmount } = render(
      <TaskDetail task={makeTask({ title: "Inspector task" })} lists={[]} />,
    );
    const inspectorHeading = screen.getByRole("heading", {
      name: "Inspector task",
    });
    expect(inspectorHeading.getAttribute("data-inspector-heading")).toBe(
      "true",
    );
    expect(inspectorHeading.getAttribute("tabindex")).toBe("-1");
    unmount();

    // Page variant: a full route navigation, not the inspector —
    // no marker, no forced focusability.
    render(
      <TaskDetail
        task={makeTask({ title: "Page task" })}
        lists={[]}
        variant="page"
      />,
    );
    const pageHeading = screen.getByRole("heading", { name: "Page task" });
    expect(pageHeading.hasAttribute("data-inspector-heading")).toBe(false);
    expect(pageHeading.hasAttribute("tabindex")).toBe(false);
  });

  it("wraps the notes header actions instead of scrolling them off-screen", () => {
    render(
      <TaskDetail
        task={makeTask({ title: "Call Sam", notes: "Ring twice" })}
        lists={[]}
        variant="page"
      />,
    );

    // Semantic change from the previous nowrap + overflow-x-auto strip: at
    // 390px that left "Edit note" past the viewport edge at rest (requiring
    // a horizontal scroll of the header), even though nothing was clipped
    // once scrolled. Wrapping keeps every action fully visible at rest at
    // 320/390px; on wide viewports the same row still fits on one line.
    const editNote = screen.getByRole("button", { name: /Edit note/ });
    const actions = editNote.parentElement;
    expect(actions?.className).toContain("flex-wrap");
    expect(actions?.className).toContain("ml-auto");
    expect(actions?.className).toContain("min-w-0");
    expect(actions?.className).not.toContain("flex-nowrap");
    expect(actions?.className).not.toContain("shrink-0");
    const headerRow = actions?.parentElement;
    expect(headerRow?.className).toContain("flex-wrap");
    expect(headerRow?.className).not.toContain("flex-nowrap");
    expect(headerRow?.className).not.toContain("overflow-x-auto");
  });
});

describe("TaskDetail inline note autosave races", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    mocks.update.mutateAsync.mockReset();
    mocks.update.mutateAsync.mockImplementation(async (input: unknown) => input);
    mocks.update.mutate.mockClear();
    mocks.navigate.mockClear();
    mocks.settings = {};
  });

  // Fake server task with rev checking: a PATCH carrying a stale rev
  // rejects (412), exactly like the real API. An accepted PATCH lands
  // (notes applied, rev bumped) only when its gate resolves.
  function gatedNoteServer(initial: Task) {
    const server = { ...initial };
    const gates: Array<{ resolve: () => void }> = [];
    mocks.update.mutateAsync.mockImplementation(async (input: unknown) => {
      const vars = input as {
        task: Task;
        patch: { notes?: string | null };
      };
      if (vars.task.rev !== server.rev) {
        throw new Error("This task changed elsewhere (412).");
      }
      return new Promise<Task>((resolve) => {
        gates.push({
          resolve: () => {
            server.notes = vars.patch.notes ?? null;
            server.rev = (server.rev ?? 0) + 1;
            resolve({ ...server });
          },
        });
      });
    });
    return { server, gates };
  }

  function noteCalls(): Array<{
    task: Task;
    patch: { notes?: string | null };
  }> {
    return mocks.update.mutateAsync.mock.calls.map(
      (call) => call[0] as { task: Task; patch: { notes?: string | null } },
    );
  }

  function openPageNoteEditor(task: Task) {
    const view = render(
      <TaskDetail task={task} lists={[]} variant="page" />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: /Add note|Edit note/ }),
    );
    const input = screen.getByLabelText(
      `Note for ${task.title}`,
    ) as HTMLTextAreaElement;
    return { view, input };
  }

  it("keeps the inspector open on note Escape until the save succeeds", async () => {
    const task = makeTask({
      id: "task-1",
      title: "Call Sam",
      notes: null,
      rev: 1,
    });
    const { server, gates } = gatedNoteServer(task);
    const onClose = vi.fn();
    render(
      <TaskDetail task={task} lists={[]} variant="inspector" onClose={onClose} />,
    );
    const input = screen.getByLabelText(
      "Note for Call Sam",
    ) as HTMLTextAreaElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "persisted on escape" } });

    const onDocumentKeyDown = vi.fn();
    document.addEventListener("keydown", onDocumentKeyDown);
    try {
      fireEvent.keyDown(input, { key: "Escape" });
    } finally {
      document.removeEventListener("keydown", onDocumentKeyDown);
    }

    expect(onDocumentKeyDown).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(noteCalls()).toHaveLength(1);
    await act(async () => {
      gates[0]!.resolve();
    });
    expect(server.notes).toBe("persisted on escape");
    await act(async () => {
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("serializes overlapping note saves and persists the latest text with a fresh rev", async () => {
    const task = makeTask({
      id: "task-1",
      title: "Call Sam",
      notes: null,
      rev: 1,
    });
    const { server, gates } = gatedNoteServer(task);
    const { input } = openPageNoteEditor(task);

    fireEvent.change(input, { target: { value: "first draft" } });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(noteCalls()).toHaveLength(1);
    expect(noteCalls()[0]!.task.rev).toBe(1);
    expect(noteCalls()[0]!.patch.notes).toBe("first draft");

    // More typing while the first PATCH is in flight: no concurrent PATCH
    // with the stale pre-save rev may be issued.
    fireEvent.change(input, { target: { value: "second draft" } });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(noteCalls()).toHaveLength(1);

    await act(async () => {
      gates[0]!.resolve();
    });
    // Coalesced second save fires now with the rev from the first success
    // (no self-inflicted 412) and the latest text.
    expect(noteCalls()).toHaveLength(2);
    expect(noteCalls()[1]!.task.rev).toBe(2);
    expect(noteCalls()[1]!.patch.notes).toBe("second draft");
    // The first completion must not overwrite the newer save's status.
    expect(screen.getByText("Saving…")).toBeTruthy();
    expect(screen.queryByText("Saved")).toBeNull();

    await act(async () => {
      gates[1]!.resolve();
    });
    expect(server.notes).toBe("second draft");
    expect(screen.getByText("Saved")).toBeTruthy();
  });

  it("does not trust an optimistic-echo prop rev for the coalesced save", async () => {
    const task = makeTask({
      id: "task-1",
      title: "Call Sam",
      notes: null,
      rev: 1,
    });
    const { server, gates } = gatedNoteServer(task);
    const view = render(
      <TaskDetail task={task} lists={[]} variant="page" />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Add note/ }));
    const input = screen.getByLabelText(
      "Note for Call Sam",
    ) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "first draft" } });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(noteCalls()).toHaveLength(1);
    fireEvent.change(input, { target: { value: "second draft" } });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(noteCalls()).toHaveLength(1);

    // The first PATCH lands; between its resolution and the pump's next
    // iteration the parent re-renders with the mutation's optimistic echo
    // (new notes, pre-save rev) instead of the server task. The coalesced
    // save must still carry the rev from the first success, not rev 1.
    gates[0]!.resolve();
    view.rerender(
      <TaskDetail
        task={makeTask({
          id: "task-1",
          title: "Call Sam",
          notes: "first draft",
          rev: 1,
        })}
        lists={[]}
        variant="page"
      />,
    );
    await act(async () => {});
    expect(noteCalls()).toHaveLength(2);
    expect(noteCalls()[1]!.task.rev).toBe(2);
    expect(noteCalls()[1]!.patch.notes).toBe("second draft");

    await act(async () => {
      gates[1]!.resolve();
    });
    expect(server.notes).toBe("second draft");
  });

  it("flushes a pending debounced note on unmount", () => {
    const task = makeTask({
      id: "task-1",
      title: "Call Sam",
      notes: null,
      rev: 1,
    });
    gatedNoteServer(task);
    const { view, input } = openPageNoteEditor(task);
    fireEvent.change(input, { target: { value: "unsaved words" } });
    expect(mocks.update.mutateAsync).not.toHaveBeenCalled();

    view.unmount();

    expect(noteCalls()).toHaveLength(1);
    expect(noteCalls()[0]!.patch.notes).toBe("unsaved words");
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(noteCalls()).toHaveLength(1);
  });

  it("keeps the in-flight pump going after unmount with the latest text", async () => {
    const task = makeTask({
      id: "task-1",
      title: "Call Sam",
      notes: null,
      rev: 1,
    });
    const { server, gates } = gatedNoteServer(task);
    const { view, input } = openPageNoteEditor(task);
    fireEvent.change(input, { target: { value: "first draft" } });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(noteCalls()).toHaveLength(1);
    fireEvent.change(input, { target: { value: "second draft" } });

    view.unmount();
    // Unmount joins the in-flight pump instead of firing a second PATCH.
    expect(noteCalls()).toHaveLength(1);

    await act(async () => {
      gates[0]!.resolve();
    });
    expect(noteCalls()).toHaveLength(2);
    expect(noteCalls()[1]!.patch.notes).toBe("second draft");
    expect(noteCalls()[1]!.task.rev).toBe(2);

    await act(async () => {
      gates[1]!.resolve();
    });
    expect(server.notes).toBe("second draft");
  });

  it("keeps the editor open with the draft and error on an external-change 412", async () => {
    const task = makeTask({
      id: "task-1",
      title: "Call Sam",
      notes: "base note",
      rev: 1,
    });
    const { server } = gatedNoteServer(task);
    const { input } = openPageNoteEditor(task);
    fireEvent.change(input, { target: { value: "my conflicting edit" } });

    // A genuine external change lands on the server before our save fires.
    server.notes = "external edit";
    server.rev = 2;

    fireEvent.click(screen.getByRole("button", { name: "Save note" }));
    await act(async () => {});

    // Editor stays open: draft intact, error visible, Save still offered.
    expect(input.value).toBe("my conflicting edit");
    expect(screen.getByRole("alert").textContent).toContain("412");
    expect(screen.getByRole("button", { name: "Save note" })).toBeTruthy();
    expect(server.notes).toBe("external edit");
  });

  it("closes the note editor only after a successful explicit save", async () => {
    const task = makeTask({
      id: "task-1",
      title: "Call Sam",
      notes: null,
      rev: 1,
    });
    const { server, gates } = gatedNoteServer(task);
    const { input } = openPageNoteEditor(task);
    fireEvent.change(input, { target: { value: "explicit words" } });

    fireEvent.click(screen.getByRole("button", { name: "Save note" }));
    // The PATCH is issued immediately, without waiting out the debounce.
    expect(noteCalls()).toHaveLength(1);
    expect(noteCalls()[0]!.patch.notes).toBe("explicit words");

    await act(async () => {
      gates[0]!.resolve();
    });
    expect(server.notes).toBe("explicit words");
    // Editor closed on success: back to the read-only trigger. (The mock
    // parent never re-renders with the saved notes, so the trigger reads
    // "Add note" here rather than "Edit note".)
    expect(screen.queryByLabelText("Note for Call Sam")).toBeNull();
    expect(screen.getByRole("button", { name: /Add note/ })).toBeTruthy();
  });

  it("flushes the outgoing task's pending note on a task switch without polluting the new task", async () => {
    const taskA = makeTask({
      id: "task-1",
      title: "Call Sam",
      notes: null,
      rev: 1,
    });
    const taskB = makeTask({
      id: "task-2",
      title: "Water plants",
      notes: "b note",
      rev: 3,
    });
    const { server, gates } = gatedNoteServer(taskA);
    const { view, input } = openPageNoteEditor(taskA);
    fireEvent.change(input, { target: { value: "note for sam" } });
    expect(mocks.update.mutateAsync).not.toHaveBeenCalled();

    view.rerender(
      <TaskDetail task={taskB} lists={[]} variant="page" />,
    );

    // Pending text flushed to task A immediately, on switch (not debounced).
    expect(noteCalls()).toHaveLength(1);
    expect(noteCalls()[0]!.task.id).toBe("task-1");
    expect(noteCalls()[0]!.patch.notes).toBe("note for sam");
    // The new task renders its own note state, not A's draft.
    expect(
      screen.getByRole("button", { name: /Edit note/ }),
    ).toBeTruthy();
    expect(screen.queryByText("Saved")).toBeNull();

    await act(async () => {
      gates[0]!.resolve();
    });
    expect(server.notes).toBe("note for sam");
    // A's completion must not write status onto B's editor.
    expect(screen.queryByText("Saved")).toBeNull();
    expect(
      screen.getByRole("button", { name: /Edit note/ }),
    ).toBeTruthy();
  });

  it("discards the draft on Cancel without blur auto-save", async () => {
    const task = makeTask({
      id: "task-1",
      title: "Call Sam",
      notes: "old note",
      rev: 1,
    });
    const { server } = gatedNoteServer(task);
    const { input } = openPageNoteEditor(task);
    fireEvent.change(input, { target: { value: "discard me" } });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    fireEvent.mouseDown(cancel);
    fireEvent.blur(input, { relatedTarget: cancel });
    fireEvent.click(cancel);
    expect(noteCalls()).toHaveLength(0);
    expect(server.notes).toBe("old note");
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(noteCalls()).toHaveLength(0);
    expect(screen.getByRole("button", { name: /Edit note/ })).toBeTruthy();
  });

  it("clears a Save mousedown blur guard after the textarea was already blurred", async () => {
    const task = makeTask({
      id: "task-1",
      title: "Call Sam",
      notes: "old note",
      rev: 1,
    });
    const server = { ...task };
    mocks.update.mutateAsync.mockImplementation(async (input: unknown) => {
      const vars = input as {
        task: Task;
        patch: { notes?: string | null };
      };
      server.notes = vars.patch.notes ?? null;
      server.rev = (server.rev ?? 0) + 1;
      return { ...server };
    });
    const { view, input } = openPageNoteEditor(task);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "explicit words" } });
    // Tab moved focus to Cancel before the pointer reaches Save; the textarea
    // is already blurred, so Save's mousedown sets the guard with no blur to
    // consume it.
    fireEvent.blur(input, {
      relatedTarget: screen.getByRole("button", { name: "Cancel" }),
    });
    expect(noteCalls()).toHaveLength(0);
    const save = screen.getByRole("button", { name: "Save note" });
    fireEvent.mouseDown(save);
    await act(async () => {
      fireEvent.click(save);
    });
    expect(noteCalls()).toHaveLength(1);
    expect(server.notes).toBe("explicit words");

    view.rerender(
      <TaskDetail
        task={{ ...task, notes: server.notes, rev: server.rev }}
        lists={[]}
        variant="page"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Edit note/ }));
    const nextInput = screen.getByLabelText(
      "Note for Call Sam",
    ) as HTMLTextAreaElement;
    fireEvent.change(nextInput, { target: { value: "must flush on blur" } });
    // Do not run timers: the guard must not survive save/open/close.
    fireEvent.blur(nextInput, { relatedTarget: document.body });
    await act(async () => {});
    expect(noteCalls()).toHaveLength(2);
    expect(noteCalls()[1]!.patch.notes).toBe("must flush on blur");
  });

  it("preserves an inline inspector note across rev bumps and flushes on blur", async () => {
    const task = makeTask({
      id: "task-1",
      title: "Call Sam",
      notes: "old",
      rev: 1,
    });
    mocks.update.mutateAsync.mockImplementation(async (input: unknown) => {
      const vars = input as { patch: { notes?: string | null } };
      return { ...task, ...vars.patch, rev: 2 };
    });
    const shell = { openHermesWithPrompt: vi.fn() };
    const { result, rerender, unmount } = renderHook(
      ({ t }) =>
        useTaskNoteEditor({
          task: t,
          updateTask: mocks.update as never,
          shell: shell as never,
        }),
      { initialProps: { t: task } },
    );
    act(() => {
      result.current.setNoteFocused(true);
      result.current.scheduleNoteSave("my new text");
    });
    // An external revision bump (complete/snooze/SSE) must not wipe the dirty
    // inline draft.
    rerender({
      t: makeTask({ id: "task-1", title: "Call Sam", notes: "old", rev: 2 }),
    });
    expect(result.current.noteDraft).toBe("my new text");

    await act(async () => {
      result.current.handleNoteBlur();
    });
    expect(mocks.update.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ patch: { notes: "my new text" } }),
    );
    await act(async () => {});
    expect(result.current.noteStatus).toBe("saved");
    unmount();
  });

  it("flushes a pending inline note before opening Edit task and seeds the fresh note/rev", async () => {
    const task = makeTask({
      id: "task-1",
      title: "Call Sam",
      notes: "old note",
      rev: 1,
    });
    const { server, gates } = gatedNoteServer(task);
    const { input } = openPageNoteEditor(task);
    fireEvent.change(input, { target: { value: "fresh note" } });

    // Open the full form before the 500ms debounce fires.
    fireEvent.click(screen.getByRole("button", { name: "Edit task" }));
    // The pending note save is started immediately, and the form waits for it.
    expect(noteCalls()).toHaveLength(1);
    expect(noteCalls()[0]!.patch.notes).toBe("fresh note");
    expect(document.getElementById("task-title")).toBeNull();

    await act(async () => {
      gates[0]!.resolve();
    });
    await act(async () => {});

    const titleInput = document.getElementById("task-title") as HTMLInputElement;
    const notesInput = document.getElementById(
      "task-notes",
    ) as HTMLTextAreaElement;
    expect(titleInput).toBeTruthy();
    expect(notesInput.value).toBe("fresh note");

    fireEvent.change(titleInput, { target: { value: "Call Sam now" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(noteCalls()).toHaveLength(2);
    expect(noteCalls()[1]!.task.rev).toBe(2);
    expect(noteCalls()[1]!.patch).toMatchObject({
      title: "Call Sam now",
      notes: "fresh note",
    });

    await act(async () => {
      gates[1]!.resolve();
    });
    expect(server.notes).toBe("fresh note");
  });

  it("stops the pump when Cancel is clicked during an in-flight note save", async () => {
    const task = makeTask({
      id: "task-1",
      title: "Call Sam",
      notes: "old note",
      rev: 1,
    });
    const { server, gates } = gatedNoteServer(task);
    const { input } = openPageNoteEditor(task);

    fireEvent.change(input, { target: { value: "first draft" } });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(noteCalls()).toHaveLength(1);
    expect(noteCalls()[0]!.patch.notes).toBe("first draft");

    // Type more while the PATCH is in flight, then Cancel before its debounce.
    fireEvent.change(input, {
      target: { value: "first draft plus later text" },
    });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    fireEvent.mouseDown(cancel);
    fireEvent.blur(input, { relatedTarget: cancel });
    fireEvent.click(cancel);
    expect(screen.queryByLabelText("Note for Call Sam")).toBeNull();

    await act(async () => {
      gates[0]!.resolve();
    });
    await act(async () => {});
    act(() => {
      vi.advanceTimersByTime(2_000);
    });

    // Only the already-sent PATCH landed; the later draft was discarded.
    expect(noteCalls()).toHaveLength(1);
    expect(server.notes).toBe("first draft");
    expect(screen.queryByText("Saved")).toBeNull();
  });
});

describe("TaskDetail summary rows, panel-footer save actions, and editor Escape", () => {
  afterEach(() => {
    cleanup();
    mocks.update.mutateAsync.mockClear();
    mocks.update.mutate.mockClear();
    mocks.navigate.mockClear();
    mocks.settings = {};
  });

  const rowLists = [{ id: "list-1", name: "Home" }];

  function rowTask(overrides: Parameters<typeof makeTask>[0] = {}) {
    return makeTask({
      title: "Row task",
      listId: "list-1",
      priority: 3,
      ...overrides,
    });
  }

  // Deterministic rAF queue for the date/repeat entry points (they focus
  // through requestAnimationFrame, unlike the microtask list path).
  function stubRequestAnimationFrameQueue() {
    const callbacks: FrameRequestCallback[] = [];
    const original = window.requestAnimationFrame;
    window.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      callbacks.push(callback);
      return callbacks.length;
    }) as typeof window.requestAnimationFrame;
    return {
      flush() {
        act(() => {
          for (const callback of callbacks.splice(0)) callback(0);
        });
      },
      restore() {
        window.requestAnimationFrame = original;
      },
    };
  }

  it("renders explicit edit buttons for when, repeat, list, priority, and reminder in read view", () => {
    render(<TaskDetail task={rowTask()} lists={rowLists} />);

    const whenButton = screen.getByRole("button", {
      name: "Edit when, currently No date",
    });
    const repeatButton = screen.getByRole("button", {
      name: "Edit repeat, currently Doesn’t repeat",
    });
    const listButton = screen.getByRole("button", {
      name: "Edit list, currently Home",
    });
    const priorityButton = screen.getByRole("button", {
      name: "Edit priority, currently High",
    });
    const reminderButton = screen.getByRole("button", {
      name: "Edit reminder, currently No reminder set",
    });
    // Per-row buttons inside the dd, never a whole-row button.
    for (const button of [
      whenButton,
      repeatButton,
      listButton,
      priorityButton,
      reminderButton,
    ]) {
      expect(button.closest("dd")).toBeTruthy();
      expect(button.parentElement?.tagName).not.toBe("DT");
    }
    expect(
      screen.getByRole("button", { name: "Edit list, currently Home" }),
    ).toBe(listButton);
  });

  it("names the when and repeat buttons with their current values", () => {
    render(
      <TaskDetail
        task={rowTask({
          allDay: true,
          dueDate: "2026-03-04",
          rrule: "RRULE:FREQ=WEEKLY",
          recurrenceCount: 3,
        })}
        lists={rowLists}
      />,
    );
    expect(
      screen.getByRole("button", { name: /Edit when, currently All day/ }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: "Edit repeat, currently Every week · 3 times",
      }),
    ).toBeTruthy();
  });

  it("shows inline COUNT and UTC UNTIL bounds in the repeat summary", () => {
    render(
      <TaskDetail
        task={rowTask({
          allDay: true,
          dueDate: "2026-03-04",
          rrule: "RRULE:FREQ=WEEKLY;COUNT=4",
        })}
        lists={rowLists}
      />,
    );
    expect(
      screen.getByRole("button", {
        name: "Edit repeat, currently Every week · 4 times",
      }),
    ).toBeTruthy();
    cleanup();

    render(
      <TaskDetail
        task={rowTask({
          allDay: true,
          dueDate: "2026-03-04",
          rrule: "RRULE:FREQ=DAILY",
          recurrenceUntilUtc: "2026-12-31T23:59:59.000Z",
        })}
        lists={rowLists}
      />,
    );
    expect(
      screen.getByRole("button", {
        name: "Edit repeat, currently Every day · until 2026-12-31",
      }),
    ).toBeTruthy();
  });

  it("enters edit mode and focuses the date/repeat fields from their row buttons", () => {
    const dateRaf = stubRequestAnimationFrameQueue();
    try {
      render(<TaskDetail task={rowTask()} lists={rowLists} />);
      fireEvent.click(
        screen.getByRole("button", { name: "Edit when, currently No date" }),
      );
      const dateInput = screen.getByLabelText("When") as HTMLInputElement;
      dateRaf.flush();
      expect(document.activeElement).toBe(dateInput);
    } finally {
      dateRaf.restore();
    }
    cleanup();

    const repeatRaf = stubRequestAnimationFrameQueue();
    try {
      render(<TaskDetail task={rowTask()} lists={rowLists} />);
      fireEvent.click(
        screen.getByRole("button", {
          name: "Edit repeat, currently Doesn’t repeat",
        }),
      );
      const repeatSelect = screen.getByLabelText(
        "Repeat",
      ) as HTMLSelectElement;
      repeatRaf.flush();
      expect(document.activeElement).toBe(repeatSelect);
    } finally {
      repeatRaf.restore();
    }
  });

  it("keeps the snooze clear button a sibling of the reminder edit button", () => {
    render(
      <TaskDetail
        task={rowTask({
          snoozedUntil: new Date(Date.now() + 3_600_000).toISOString(),
        })}
        lists={rowLists}
      />,
    );

    const clearSnooze = screen.getByRole("button", { name: "Clear snooze" });
    const editReminder = screen.getByRole("button", {
      name: /Edit reminder, currently Snoozed until/,
    });
    expect(editReminder.contains(clearSnooze)).toBe(false);
    expect(clearSnooze.contains(editReminder)).toBe(false);
    expect(editReminder.closest("dd")).toBeTruthy();
  });

  it("enters edit mode and focuses the list select from the list row button", async () => {
    render(<TaskDetail task={rowTask()} lists={rowLists} />);

    fireEvent.click(
      screen.getByRole("button", { name: "Edit list, currently Home" }),
    );

    expect(screen.getByRole("button", { name: "Save changes" })).toBeTruthy();
    const select = screen.getByLabelText("List") as HTMLSelectElement;
    await waitFor(() => expect(document.activeElement).toBe(select));
    expect(select.value).toBe("list-1");
    // Row buttons are read-view only: hidden while editing.
    expect(
      screen.queryByRole("button", { name: "Edit list, currently Home" }),
    ).toBeNull();
  });

  it("focuses the priority and reminder selects from their row buttons", async () => {
    const cases = [
      { button: "Edit priority, currently High", label: "Priority" },
      {
        button: "Edit reminder, currently No reminder set",
        label: "Reminder",
      },
    ] as const;
    for (const entry of cases) {
      render(<TaskDetail task={rowTask()} lists={rowLists} />);
      fireEvent.click(screen.getByRole("button", { name: entry.button }));
      const select = screen.getByLabelText(entry.label) as HTMLSelectElement;
      await waitFor(() => expect(document.activeElement).toBe(select));
      cleanup();
    }
  });

  it("puts Cancel and Save in the panel footer while editing, with no sticky in-form bar", () => {
    render(<TaskDetail task={rowTask()} lists={rowLists} />);

    // Read view: the normal footer actions are present.
    expect(screen.getByRole("button", { name: "Mark done" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Snooze task" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "More task actions" }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Edit task" }));

    const saveButton = screen.getByRole("button", { name: "Save changes" });
    const cancelButton = screen.getByRole("button", { name: "Cancel" });
    // Both actions live in the out-of-scroll panel footer (the bordered
    // shrink-0 bar after the scroll region), not inside the form.
    const footer = saveButton.parentElement;
    expect(footer?.className).toContain("border-t");
    expect(footer?.className).toContain("shrink-0");
    expect(cancelButton.parentElement).toBe(footer);
    expect(saveButton.closest("form")).toBeNull();

    // No sticky bar and no extra form end-padding remain in the form.
    const form = screen.getByLabelText("Title").closest("form");
    expect(form?.className).not.toContain("pb-16");
    expect(form?.querySelector(".sticky")).toBeNull();

    // Normal footer actions are hidden while editing.
    expect(screen.queryByRole("button", { name: "Mark done" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Snooze task" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "More task actions" }),
    ).toBeNull();

    // Cancel restores the normal footer actions.
    fireEvent.click(cancelButton);
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(screen.getByRole("button", { name: "Mark done" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Snooze task" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "More task actions" }),
    ).toBeTruthy();
  });

  it("cancels editing on Escape inside the form, stops propagation, and restores row focus", async () => {
    render(<TaskDetail task={rowTask()} lists={rowLists} />);
    fireEvent.click(
      screen.getByRole("button", { name: "Edit list, currently Home" }),
    );
    const select = screen.getByLabelText("List") as HTMLSelectElement;
    await waitFor(() => expect(document.activeElement).toBe(select));

    const onOuterKeyDown = vi.fn();
    document.addEventListener("keydown", onOuterKeyDown);
    try {
      fireEvent.keyDown(select, { key: "Escape" });
    } finally {
      document.removeEventListener("keydown", onOuterKeyDown);
    }

    // Stopped here: the shell-level Escape handler never fires, so the
    // panel stays open with the edit cancelled.
    expect(onOuterKeyDown).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    const restored = screen.getByRole("button", {
      name: "Edit list, currently Home",
    });
    await waitFor(() => expect(document.activeElement).toBe(restored));
  });

  it("restores focus to the when/repeat row buttons on Escape from those fields", async () => {
    const cases = [
      {
        button: "Edit when, currently No date",
        label: "When",
      },
      {
        button: "Edit repeat, currently Doesn’t repeat",
        label: "Repeat",
      },
    ] as const;
    for (const entry of cases) {
      const raf = stubRequestAnimationFrameQueue();
      let field!: HTMLElement;
      try {
        render(<TaskDetail task={rowTask()} lists={rowLists} />);
        fireEvent.click(screen.getByRole("button", { name: entry.button }));
        field = screen.getByLabelText(entry.label) as HTMLElement;
        raf.flush();
      } finally {
        raf.restore();
      }
      expect(document.activeElement).toBe(field);

      fireEvent.keyDown(field, { key: "Escape" });

      expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
      const restored = screen.getByRole("button", { name: entry.button });
      await waitFor(() => expect(document.activeElement).toBe(restored));
      cleanup();
    }
  });

  it("focuses the title field through rAF from the Edit task entry point", () => {
    render(<TaskDetail task={rowTask()} lists={rowLists} />);
    // Capture rAF callbacks instead of letting them run, to prove the
    // title entry point focuses only after the frame flush - no fake
    // timers involved in this harness.
    const rafCallbacks: FrameRequestCallback[] = [];
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      rafCallbacks.push(callback);
      return rafCallbacks.length;
    }) as typeof window.requestAnimationFrame;
    try {
      fireEvent.click(screen.getByRole("button", { name: "Edit task" }));
      const title = screen.getByLabelText("Title") as HTMLInputElement;
      expect(title).toBeTruthy();
      expect(document.activeElement).not.toBe(title);
      act(() => {
        for (const callback of rafCallbacks.splice(0)) callback(0);
      });
      expect(document.activeElement).toBe(title);
    } finally {
      window.requestAnimationFrame = originalRaf;
    }
  });

  it("restores focus to Edit task on Escape when the edited field has no row button", async () => {
    render(<TaskDetail task={rowTask()} lists={rowLists} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit task" }));
    const title = screen.getByLabelText("Title") as HTMLInputElement;
    title.focus();
    expect(document.activeElement).toBe(title);

    fireEvent.keyDown(title, { key: "Escape" });

    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    const editTask = screen.getByRole("button", { name: "Edit task" });
    await waitFor(() => expect(document.activeElement).toBe(editTask));
  });

  it("lets Escape bubble in read view so the shell handler can act", () => {
    render(<TaskDetail task={rowTask()} lists={rowLists} />);
    const onOuterKeyDown = vi.fn();
    document.addEventListener("keydown", onOuterKeyDown);
    try {
      fireEvent.keyDown(screen.getByRole("button", { name: "Edit task" }), {
        key: "Escape",
      });
    } finally {
      document.removeEventListener("keydown", onOuterKeyDown);
    }
    expect(onOuterKeyDown).toHaveBeenCalledTimes(1);
    // Still in read view: nothing was cancelled or closed here.
    expect(
      screen.getByRole("button", { name: "Edit list, currently Home" }),
    ).toBeTruthy();
  });
});

describe("TaskDetail recurrence end bounds", () => {
  beforeEach(() => {
    mocks.update.mutateAsync.mockReset();
    mocks.update.mutateAsync.mockImplementation(async (input: unknown) => input);
  });

  afterEach(() => {
    cleanup();
    mocks.update.mutateAsync.mockReset();
    mocks.update.mutateAsync.mockImplementation(async (input: unknown) => input);
    mocks.update.mutate.mockClear();
    mocks.navigate.mockClear();
    mocks.settings = {};
  });

  it("hydrates Ends from a UTC recurrenceUntilUtc and preserves it across schedule edits", async () => {
    const task = makeTask({
      id: "task-utc-until",
      title: "Pay rent",
      allDay: true,
      dueDate: "2026-12-01",
      rrule: "RRULE:FREQ=MONTHLY",
      recurrenceUntilUtc: "2026-12-31T23:59:59.000Z",
      dtstartLocal: "2026-12-01",
    });
    render(<TaskDetail task={task} lists={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit task" }));

    expect((screen.getByLabelText("Ends") as HTMLSelectElement).value).toBe(
      "date",
    );
    expect(
      (screen.getByLabelText("Repeat end date") as HTMLInputElement).value,
    ).toBe("2026-12-31");

    fireEvent.change(screen.getByLabelText("When"), {
      target: { value: "2026-12-02" },
    });
    const patch = await saveChanges();
    expect(patch["recurrenceUntilUtc"]).toBe("2026-12-31T23:59:59.000Z");
    expect(patch["recurrenceUntilDate"]).toBeNull();
    expect(patch["recurrenceCount"]).toBeNull();
  });

  it("hydrates inline UNTIL bounds and keeps the exact UTC instant on save", async () => {
    const task = makeTask({
      id: "task-inline-until",
      title: "Standup",
      allDay: false,
      dueAt: "2026-12-01T09:00:00.000Z",
      rrule: "RRULE:FREQ=DAILY;UNTIL=20261231T235959Z",
      dtstartLocal: "2026-12-01T09:00:00",
    });
    render(<TaskDetail task={task} lists={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit task" }));

    expect((screen.getByLabelText("Ends") as HTMLSelectElement).value).toBe(
      "date",
    );
    expect(
      (screen.getByLabelText("Repeat end date") as HTMLInputElement).value,
    ).toBe("2026-12-31");

    fireEvent.change(screen.getByLabelText("When"), {
      target: { value: "2026-12-02T09:00" },
    });
    const patch = await saveChanges();
    expect(patch["rrule"]).toBe("RRULE:FREQ=DAILY");
    expect(patch["recurrenceUntilUtc"]).toBe("2026-12-31T23:59:59.000Z");
    expect(patch["recurrenceUntilDate"]).toBeNull();
    expect(patch["recurrenceCount"]).toBeNull();
  });

  it("persists a newly typed inline UTC UNTIL as an exact recurrenceUntilUtc", async () => {
    const task = makeTask({
      id: "task-typed-until",
      title: "Standup",
      allDay: false,
      dueAt: "2026-12-01T09:00:00.000Z",
      rrule: "RRULE:FREQ=DAILY",
      dtstartLocal: "2026-12-01T09:00:00",
    });
    render(<TaskDetail task={task} lists={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit task" }));

    fireEvent.change(screen.getByLabelText("Repeat"), {
      target: { value: "custom" },
    });
    fireEvent.change(screen.getByLabelText("Custom recurrence rule"), {
      target: { value: "RRULE:FREQ=DAILY;UNTIL=20261231T235959Z" },
    });
    const patch = await saveChanges();
    expect(patch["rrule"]).toBe("RRULE:FREQ=DAILY");
    expect(patch["recurrenceUntilUtc"]).toBe("2026-12-31T23:59:59.000Z");
    expect(patch["recurrenceUntilDate"]).toBeNull();
    expect(patch["recurrenceCount"]).toBeNull();
  });

  it("persists a changed same-date inline UNTIL time", async () => {
    const task = makeTask({
      id: "task-edited-until-time",
      title: "Yoga",
      allDay: false,
      dueAt: "2026-12-01T09:00:00.000Z",
      rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20261231T235959Z",
      dtstartLocal: "2026-12-01T09:00:00",
    });
    render(<TaskDetail task={task} lists={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit task" }));

    fireEvent.change(screen.getByLabelText("Custom recurrence rule"), {
      target: {
        value: "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20261231T120000Z",
      },
    });
    const patch = await saveChanges();
    expect(patch["rrule"]).toBe("RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR");
    expect(patch["recurrenceUntilUtc"]).toBe("2026-12-31T12:00:00.000Z");
    expect(patch["recurrenceUntilDate"]).toBeNull();
    expect(patch["recurrenceCount"]).toBeNull();
  });

  it("hydrates an inline COUNT and rewrites it into the column on schedule edits", async () => {
    const task = makeTask({
      id: "task-inline-count",
      title: "Practice",
      allDay: false,
      dueAt: "2026-12-01T09:00:00.000Z",
      rrule: "RRULE:FREQ=DAILY;COUNT=3",
      dtstartLocal: "2026-12-01T09:00:00",
    });
    render(<TaskDetail task={task} lists={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit task" }));

    expect((screen.getByLabelText("Ends") as HTMLSelectElement).value).toBe(
      "count",
    );
    expect(
      (screen.getByLabelText("Repeat count") as HTMLInputElement).value,
    ).toBe("3");

    fireEvent.change(screen.getByLabelText("When"), {
      target: { value: "2026-12-02T09:00" },
    });
    const patch = await saveChanges();
    expect(patch["rrule"]).toBe("RRULE:FREQ=DAILY");
    expect(patch["recurrenceCount"]).toBe(3);
    expect(patch["recurrenceUntilUtc"]).toBeNull();
    expect(patch["recurrenceUntilDate"]).toBeNull();
  });
});
