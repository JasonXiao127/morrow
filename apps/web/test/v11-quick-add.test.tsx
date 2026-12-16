// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  create: {
    mutateAsync: vi.fn(async (input: Record<string, unknown>) => input),
    isPending: false,
  },
  parse: vi.fn(),
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    user: { id: "u1", timezone: "UTC" },
    lists: [
      { id: "list-1", name: "Work", mode: "tasks" },
      { id: "list-2", name: "Groceries", mode: "checklist" },
    ],
    settings: { defaultRemindTime: "09:00", weekStartsOn: 1 },
  }),
  useCreateTask: () => mocks.create,
}));

vi.mock("@/api", () => ({
  captureApi: { parse: mocks.parse },
}));

import { InlineQuickAdd } from "@/components/InlineQuickAdd";

describe("InlineQuickAdd", () => {
  afterEach(() => {
    cleanup();
    mocks.create.mutateAsync.mockClear();
    mocks.parse.mockReset();
  });

  it("uses the deterministic parser title and date, with the list context", async () => {
    mocks.parse.mockResolvedValue({
      title: "Buy milk",
      dueDate: "2026-11-30",
      allDay: true,
    });
    render(<InlineQuickAdd listId="list-1" defaultDate="2026-11-28" />);
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Buy milk tomorrow" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["title"]).toBe("Buy milk");
    expect(input["listId"]).toBe("list-1");
    expect(input["dueDate"]).toBe("2026-11-30");
    expect(input["allDay"]).toBe(true);
    // Parsed all-day (dueDate, no dueAt) must not stamp a timezone, even
    // via the `parsed.timezone ?? timezone` fallback.
    expect(input).not.toHaveProperty("timezone");
  });

  it("turns an explicit date and time into an account-zone instant", async () => {
    mocks.parse.mockResolvedValue({ title: "Standup" });
    render(<InlineQuickAdd listId={null} showListChip={false} />);
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Standup" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Date/ }));
    fireEvent.change(screen.getByLabelText("Due date"), {
      target: { value: "2026-12-01" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Remind/ }));
    fireEvent.change(screen.getByLabelText("Reminder time"), {
      target: { value: "09:30" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["dueAt"]).toBe("2026-12-01T09:30:00.000Z");
    expect(input["allDay"]).toBe(false);
    expect(input["timezone"]).toBe("UTC");
  });

  it("ignores a second submit while the first capture is saving", async () => {
    let resolveSave: (value: Record<string, unknown>) => void = () => {};
    const saving = new Promise<Record<string, unknown>>((resolve) => {
      resolveSave = resolve;
    });
    const original = mocks.create.mutateAsync.getMockImplementation();
    mocks.create.mutateAsync.mockImplementationOnce(async () => saving);
    mocks.parse.mockResolvedValue({ title: "Once" });
    render(<InlineQuickAdd listId={null} showListChip={false} />);
    const input = screen.getByLabelText("Quick add title") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Once" } });
    const form = input.closest("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() =>
      expect(mocks.create.mutateAsync).toHaveBeenCalledTimes(1),
    );

    // Typing the next item while the first is in flight must not be erased
    // when the first save finishes.
    fireEvent.change(input, { target: { value: "Next item" } });
    resolveSave({});
    await waitFor(() => expect(input.value).toBe("Next item"));
    if (original) mocks.create.mutateAsync.mockImplementation(original);
  });

  it("keeps the input ready for continuous checklist capture", async () => {
    mocks.parse.mockResolvedValue({ title: "Item" });
    render(
      <InlineQuickAdd
        listId="list-2"
        showListChip={false}
        placeholder="Add an item"
      />,
    );
    const input = screen.getByLabelText("Quick add title") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Item one" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    expect(input.value).toBe("");
    expect(document.activeElement).not.toBe(input); // no blur is forced
  });

  it("preserves the parser instant for a typed daily routine when its time has passed", async () => {
    // The parser rolls a past 9:00 to tomorrow. That absolute dueAt must
    // win over the page defaultDate (mirroring CaptureSheet) instead of
    // being re-anchored to today at a time that is already past.
    mocks.parse.mockResolvedValue({
      title: "Meditate",
      dueAt: "2026-12-02T09:00:00.000Z",
      allDay: false,
      rrule: "RRULE:FREQ=DAILY",
      dtstartLocal: "2026-12-02T09:00:00",
      timezone: "UTC",
    });
    render(<InlineQuickAdd defaultDate="2026-12-01" />);
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Meditate every day at 9am" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["dueAt"]).toBe("2026-12-02T09:00:00.000Z");
    expect(input["dueDate"]).toBeNull();
    expect(input["allDay"]).toBe(false);
    expect(input["rrule"]).toBe("RRULE:FREQ=DAILY");
    expect(input["dtstartLocal"]).toBe("2026-12-02T09:00:00");
    expect(input["timezone"]).toBe("UTC");
  });

  it("does not re-anchor a time-only midnight parse to the default date", async () => {
    // "Call at midnight" typed after 00:00: the parser rolls to tomorrow
    // 00:00. Submitting today 00:00 (already past, "Overdue") was the bug;
    // the parsed absolute instant must be submitted verbatim.
    mocks.parse.mockResolvedValue({
      title: "Call",
      dueAt: "2026-12-02T00:00:00.000Z",
      dueDate: null,
      allDay: false,
      dtstartLocal: "2026-12-02T00:00:00",
      timezone: "UTC",
    });
    render(<InlineQuickAdd defaultDate="2026-12-01" />);
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Call at midnight" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["dueAt"]).toBe("2026-12-02T00:00:00.000Z");
    expect(input["dueDate"]).toBeNull();
    expect(input["allDay"]).toBe(false);
    // Timed parsed schedule keeps its explicit timezone.
    expect(input["timezone"]).toBe("UTC");
  });

  it("keeps an all-day parse all-day on the default date", async () => {
    // The parser stamps DTSTART 09:00 even for an all-day series. That must
    // not be mistaken for a typed time and converted into a timed task.
    mocks.parse.mockResolvedValue({
      title: "Water plants",
      dueDate: "2026-12-01",
      allDay: true,
      rrule: "RRULE:FREQ=DAILY",
      dtstartLocal: "2026-12-01T09:00:00",
      timezone: "UTC",
    });
    render(<InlineQuickAdd defaultDate="2026-12-01" />);
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Water plants every day" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["dueAt"]).toBeNull();
    expect(input["dueDate"]).toBe("2026-12-01");
    expect(input["allDay"]).toBe(true);
    expect(input["rrule"]).toBe("RRULE:FREQ=DAILY");
    // The parse carries timezone "UTC", but an all-day preserved schedule
    // must drop it (server stores null -> account zone, rebaseable).
    expect(input).not.toHaveProperty("timezone");
  });

  it("lets an explicit tomorrow beat the default date", async () => {
    mocks.parse.mockResolvedValue({
      title: "Standup",
      dueAt: "2026-12-02T09:00:00.000Z",
      allDay: false,
      dtstartLocal: "2026-12-02T09:00:00",
      timezone: "UTC",
    });
    render(<InlineQuickAdd defaultDate="2026-12-01" />);
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Standup tomorrow at 9am" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["dueAt"]).toBe("2026-12-02T09:00:00.000Z");
    expect(input["allDay"]).toBe(false);
  });

  it("anchors a plain title on a dated page to the default date, all-day", async () => {
    // G1: Today/Day/Upcoming pass a defaultDate and promise "for today/for
    // <date>" in the placeholder, so a bare title must land on that date
    // instead of silently becoming an undated task.
    mocks.parse.mockResolvedValue({ title: "Call dentist" });
    render(<InlineQuickAdd defaultDate="2026-12-01" />);
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Call dentist" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["title"]).toBe("Call dentist");
    expect(input["dueDate"]).toBe("2026-12-01");
    expect(input["dueAt"]).toBeNull();
    expect(input["allDay"]).toBe(true);
    // All-day via `scheduleFields` now omits `timezone` so the server
    // stores null and inherits the account zone (previously pinned to
    // "UTC" here). Timed creates above still assert an explicit timezone.
    expect(input).not.toHaveProperty("timezone");
  });

  it("keeps the No date chip as the escape hatch on a dated page", async () => {
    mocks.parse.mockResolvedValue({ title: "Call dentist" });
    render(<InlineQuickAdd defaultDate="2026-12-01" />);
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Call dentist" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Date|Today/ }));
    fireEvent.click(screen.getByRole("button", { name: "No date" }));
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["dueDate"]).toBeNull();
    expect(input["dueAt"]).toBeNull();
    expect(input["allDay"]).toBe(false);
  });

  it("leaves a plain title undated when the page has no default date", async () => {
    // Inbox/List pass defaultDate=null: capture there stays undated.
    mocks.parse.mockResolvedValue({ title: "Someday maybe" });
    render(
      <InlineQuickAdd listId={null} showListChip={false} defaultDate={null} />,
    );
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Someday maybe" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["dueDate"]).toBeNull();
    expect(input["dueAt"]).toBeNull();
    expect(input["allDay"]).toBe(false);
  });

  it("does not anchor an explicit date word to the default date when the parser returns no date", async () => {
    // "tomorrow" outranks the page date; with no parsed date to preserve,
    // the task stays undated rather than being pinned to defaultDate.
    mocks.parse.mockResolvedValue({ title: "Call dentist" });
    render(<InlineQuickAdd defaultDate="2026-12-01" />);
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Call dentist tomorrow" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["dueDate"]).toBeNull();
    expect(input["dueAt"]).toBeNull();
    expect(input["allDay"]).toBe(false);
  });

  it("applies parsed priority, @list and reminder offset", async () => {
    mocks.parse.mockResolvedValue({
      title: "Milk",
      dueAt: "2026-12-02T09:00:00.000Z",
      dueDate: null,
      allDay: false,
      priority: 3,
      listName: "groceries",
      remindOffsetMinutes: -15,
      remindAt: "2026-12-02T08:45:00.000Z",
      dtstartLocal: "2026-12-02T09:00:00",
      timezone: "UTC",
    });
    render(<InlineQuickAdd defaultDate={null} />);
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Milk @Groceries #p2 remind me 15m before" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["title"]).toBe("Milk");
    expect(input["priority"]).toBe(3);
    // Case-insensitive @list match against the available lists ("Groceries").
    expect(input["listId"]).toBe("list-2");
    expect(input["remindOffsetMinutes"]).toBe(-15);
    expect(input["dueAt"]).toBe("2026-12-02T09:00:00.000Z");
  });

  it("creates unfiled for an unknown parsed @list and omits absent parsed fields", async () => {
    mocks.parse.mockResolvedValue({
      title: "Milk",
      priority: null,
      listName: "Nope",
      remindOffsetMinutes: null,
    });
    render(<InlineQuickAdd listId={null} defaultDate={null} />);
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Milk @Nope" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["listId"]).toBeNull();
    expect(input["priority"]).toBeUndefined();
    expect(input["remindOffsetMinutes"]).toBeUndefined();
  });

  it("keeps the page list context over a parsed @list", async () => {
    mocks.parse.mockResolvedValue({
      title: "Milk",
      listName: "Groceries",
    });
    render(<InlineQuickAdd listId="list-1" defaultDate={null} />);
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Milk @Groceries" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["listId"]).toBe("list-1");
  });

  it("preserves note/date/time/list edited while a submit is in flight, and submits the snapshot", async () => {
    let resolveSave: (value: Record<string, unknown>) => void = () => {};
    const saving = new Promise<Record<string, unknown>>((resolve) => {
      resolveSave = resolve;
    });
    const original = mocks.create.mutateAsync.getMockImplementation();
    mocks.create.mutateAsync.mockImplementationOnce(async () => saving);
    mocks.parse.mockResolvedValue({ title: "First" });
    render(<InlineQuickAdd listId="list-1" defaultDate={null} />);

    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "First item" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Add note/ }));
    fireEvent.change(screen.getByLabelText("Quick add note"), {
      target: { value: "first note" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Date" }));
    fireEvent.change(screen.getByLabelText("Due date"), {
      target: { value: "2026-12-01" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Remind" }));
    fireEvent.change(screen.getByLabelText("Reminder time"), {
      target: { value: "09:00" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() =>
      expect(mocks.create.mutateAsync).toHaveBeenCalledTimes(1),
    );

    // While the first create is in flight, the user starts the next item:
    // new title, note, date, time, and list.
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Second item" },
    });
    fireEvent.change(screen.getByLabelText("Quick add note"), {
      target: { value: "second note" },
    });
    fireEvent.click(screen.getByRole("button", { name: "2026-12-01" }));
    fireEvent.change(screen.getByLabelText("Due date"), {
      target: { value: "2026-12-05" },
    });
    fireEvent.click(screen.getByRole("button", { name: "09:00" }));
    fireEvent.change(screen.getByLabelText("Reminder time"), {
      target: { value: "18:00" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Work" }));
    fireEvent.change(screen.getByLabelText("List"), {
      target: { value: "list-2" },
    });

    resolveSave({});

    // The submitted task used the snapshot taken at submit start...
    const submitted = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(submitted["title"]).toBe("First");
    expect(submitted["notes"]).toBe("first note");
    expect(submitted["dueAt"]).toBe("2026-12-01T09:00:00.000Z");
    expect(submitted["listId"]).toBe("list-1");

    // ...and every during-flight edit for the next item survived the
    // success cleanup (title was already preserved; note/date/time/list
    // now are too).
    await waitFor(() =>
      expect(
        (screen.getByLabelText("Quick add title") as HTMLInputElement).value,
      ).toBe("Second item"),
    );
    // The list panel opened during flight stays up (and the date panel is
    // closed), so reopen the date chip — its label already shows the
    // preserved during-flight date.
    fireEvent.click(screen.getByRole("button", { name: "2026-12-05" }));
    expect(
      (screen.getByLabelText("Due date") as HTMLInputElement).value,
    ).toBe("2026-12-05");
    // The note editor itself closes on success (pre-existing behaviour),
    // but the edited text is still there when reopened.
    fireEvent.click(screen.getByRole("button", { name: /Add note/ }));
    expect(
      (screen.getByLabelText("Quick add note") as HTMLTextAreaElement).value,
    ).toBe("second note");
    fireEvent.click(screen.getByRole("button", { name: "18:00" }));
    expect(
      (screen.getByLabelText("Reminder time") as HTMLInputElement).value,
    ).toBe("18:00");
    expect(
      (screen.getByRole("button", { name: "Groceries" }) as HTMLElement)
        .textContent,
    ).toContain("Groceries");
    if (original) mocks.create.mutateAsync.mockImplementation(original);
  });

  it("clears unchanged note/date/time after a successful submit", async () => {
    mocks.parse.mockResolvedValue({ title: "One" });
    render(<InlineQuickAdd listId={null} showListChip={false} />);
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "One" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Add note/ }));
    fireEvent.change(screen.getByLabelText("Quick add note"), {
      target: { value: "a note" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Date" }));
    fireEvent.change(screen.getByLabelText("Due date"), {
      target: { value: "2026-12-01" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        (screen.getByLabelText("Quick add title") as HTMLInputElement).value,
      ).toBe(""),
    );

    fireEvent.click(screen.getByRole("button", { name: /Add note/ }));
    expect(
      (screen.getByLabelText("Quick add note") as HTMLTextAreaElement).value,
    ).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Date" }));
    expect(
      (screen.getByLabelText("Due date") as HTMLInputElement).value,
    ).toBe("");
  });

  it("offers a note field and sends notes with the reminder", async () => {
    mocks.parse.mockResolvedValue({ title: "Book the room" });
    render(<InlineQuickAdd listId={null} showListChip={false} />);
    expect(screen.queryByLabelText("Quick add note")).toBeNull();

    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Book the room" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Add note/ }));
    fireEvent.change(screen.getByLabelText("Quick add note"), {
      target: { value: "Ask for the quiet side." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["notes"]).toBe("Ask for the quiet side.");
  });
});
