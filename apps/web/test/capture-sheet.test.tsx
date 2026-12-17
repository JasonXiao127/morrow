// @vitest-environment jsdom
import type { ReactNode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  create: {
    mutateAsync: vi.fn(async (input: Record<string, unknown>) => input),
    isPending: false,
  },
  parse: vi.fn(),
  online: false,
  // Stable references across renders (matching the real query cache), so the
  // parse effect's dependency array does not churn and abort its own request.
  user: { id: "u1", timezone: "UTC" },
  lists: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    user: mocks.user,
    lists: mocks.lists,
  }),
  useCreateTask: () => mocks.create,
}));

vi.mock("@/lib/hooks", () => ({
  useOnline: () => mocks.online,
}));

vi.mock("@/api", () => ({
  captureApi: { parse: mocks.parse },
  apiErrorMessage: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
  isMissingRoute: () => false,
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

import { CaptureSheet } from "@/components/CaptureSheet";
import { todayKeyInZone } from "@/lib/format";

const today = () => todayKeyInZone("UTC");

// Mirrors the capture parser's 450ms debounce in CaptureSheet.
const PARSE_DEBOUNCE_MS = 450;

/** Flush chained promise continuations and React updates without timers. */
async function settle(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 10; turn += 1) {
      await Promise.resolve();
    }
  });
}

/** Fire the debounced parse timer and let its promise continuation settle. */
async function advanceParseDebounce(): Promise<void> {
  act(() => {
    vi.advanceTimersByTime(PARSE_DEBOUNCE_MS);
  });
  await settle();
}

function renderSheet() {
  const onOpenChange = vi.fn();
  render(<CaptureSheet open onOpenChange={onOpenChange} />);
  return onOpenChange;
}

function titleField() {
  return screen.getByLabelText("Task") as HTMLTextAreaElement;
}

function whenField() {
  return screen.getByLabelText("When") as HTMLInputElement;
}

function allDayCheckbox() {
  return screen.getByLabelText("All day") as HTMLInputElement;
}

async function submitCapture() {
  fireEvent.click(screen.getByRole("button", { name: /^Capture$/ }));
  await settle();
  expect(mocks.create.mutateAsync).toHaveBeenCalledTimes(1);
  return mocks.create.mutateAsync.mock.calls[0]![0] as Record<string, unknown>;
}

describe("CaptureSheet scheduling defaults", () => {
  beforeEach(() => {
    // Only the component's debounce timers matter here; leaving framework
    // internals (setImmediate/interval) real keeps getTimerCount scoped to them.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    cleanup();
    try {
      // Unmounting must clear the debounce timer; no fake timer may leak.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      mocks.create.mutateAsync.mockClear();
      mocks.parse.mockReset();
      mocks.online = false;
    }
  });

  it("sets Today (no time) to an all-day date in one click", async () => {
    const onOpenChange = renderSheet();
    fireEvent.change(titleField(), {
      target: { value: "Call the dentist" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Today (no time)" }));

    expect(whenField().type).toBe("date");
    expect(whenField().value).toBe(today());
    expect(allDayCheckbox().checked).toBe(true);

    const input = await submitCapture();
    expect(input["dueDate"]).toBe(today());
    expect(input["dueAt"]).toBeNull();
    expect(input["allDay"]).toBe(true);
    expect(input["rrule"]).toBeNull();
    // No explicit remindAt:null — that would mean "no reminder" to the
    // server and leave the all-day task armless. Omitting the key lets the
    // server derive the reminder (creation-time defaultRemindTime applies).
    expect("remindAt" in input).toBe(false);
    // Manual all-day creates carry no timezone at all (scheduleFields omits
    // it; the payload shorthand must not re-stamp the creation zone).
    expect("timezone" in input).toBe(false);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("anchors a repeat chosen without a date to today, all day", async () => {
    renderSheet();
    fireEvent.change(titleField(), {
      target: { value: "Water the plants" },
    });

    fireEvent.change(screen.getByLabelText("Repeat"), {
      target: { value: "daily" },
    });

    expect(whenField().type).toBe("date");
    expect(whenField().value).toBe(today());
    expect(allDayCheckbox().checked).toBe(true);

    const input = await submitCapture();
    expect(input["dueDate"]).toBe(today());
    expect(input["dueAt"]).toBeNull();
    expect(input["allDay"]).toBe(true);
    expect(input["rrule"]).toBe("RRULE:FREQ=DAILY");
    expect(input["dtstartLocal"]).toBe(today());
    // The repeat-without-start fallback is all-day today: no timezone key.
    expect("timezone" in input).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("anchors a custom repeat chosen without a date to today, all day", async () => {
    renderSheet();
    fireEvent.change(titleField(), {
      target: { value: "Review the month" },
    });

    fireEvent.change(screen.getByLabelText("Repeat"), {
      target: { value: "custom" },
    });

    expect(whenField().value).toBe(today());
    expect(allDayCheckbox().checked).toBe(true);

    fireEvent.change(screen.getByLabelText("Custom recurrence rule"), {
      target: { value: "RRULE:FREQ=MONTHLY;BYMONTHDAY=1" },
    });

    const input = await submitCapture();
    expect(input["dueDate"]).toBe(today());
    expect(input["allDay"]).toBe(true);
    expect(input["rrule"]).toBe("RRULE:FREQ=MONTHLY;BYMONTHDAY=1");
  });

  it("falls back to today when the date is cleared after picking a repeat", async () => {
    renderSheet();
    fireEvent.change(titleField(), {
      target: { value: "Take vitamins" },
    });
    fireEvent.change(screen.getByLabelText("Repeat"), {
      target: { value: "daily" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(whenField().value).toBe("");

    const input = await submitCapture();
    expect(input["dueDate"]).toBe(today());
    expect(input["dueAt"]).toBeNull();
    expect(input["allDay"]).toBe(true);
    expect(input["rrule"]).toBe("RRULE:FREQ=DAILY");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // The parser runs only while online (debounced 450ms). Mock a parse with
  // a reminder offset + priority and wait for it to populate the When field.
  function mockParsedWithOffset() {
    mocks.online = true;
    mocks.parse.mockResolvedValue({
      title: "Call Sam",
      dueAt: "2026-12-02T09:00:00.000Z",
      dueDate: null,
      allDay: false,
      remindAt: "2026-12-02T08:45:00.000Z",
      reminderTimeLocal: null,
      remindOffsetMinutes: -15,
      priority: 3,
      listName: null,
      rrule: null,
      dtstartLocal: "2026-12-02T09:00:00",
      timezone: "UTC",
    });
  }

  async function parseSchedule() {
    fireEvent.change(titleField(), {
      target: { value: "Call Sam tomorrow at 9am remind me 15m before #p2" },
    });
    await advanceParseDebounce();
    expect(whenField().value).toBe("2026-12-02T09:00");
  }

  it("sends an exact UTC recurrenceUntilUtc for a parsed timed series", async () => {
    mocks.online = true;
    mocks.parse.mockResolvedValue({
      title: "Stand up",
      dueAt: "2026-12-02T09:00:00.000Z",
      dueDate: null,
      allDay: false,
      remindAt: null,
      reminderTimeLocal: null,
      remindOffsetMinutes: null,
      priority: 0,
      listName: null,
      rrule: "RRULE:FREQ=DAILY;UNTIL=20261231T235959Z",
      dtstartLocal: "2026-12-02T09:00:00",
      timezone: "UTC",
    });
    renderSheet();
    fireEvent.change(titleField(), {
      target: { value: "Stand up every day until Dec 31" },
    });
    await advanceParseDebounce();

    const input = await submitCapture();
    expect(input["rrule"]).toBe("RRULE:FREQ=DAILY");
    expect(input["recurrenceUntilUtc"]).toBe("2026-12-31T23:59:59.000Z");
    expect(input["recurrenceUntilDate"]).toBeNull();
    expect(input["recurrenceCount"]).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("applies the parsed reminder offset and priority when the schedule is untouched", async () => {
    mockParsedWithOffset();
    renderSheet();
    await parseSchedule();

    const input = await submitCapture();
    expect(input["dueAt"]).toBe("2026-12-02T09:00:00.000Z");
    expect(input["remindAt"]).toBe("2026-12-02T08:45:00.000Z");
    expect(input["remindOffsetMinutes"]).toBe(-15);
    expect(input["priority"]).toBe(3);
    // Timed outcomes keep an explicit timezone (the parsed one here).
    expect(input["timezone"]).toBe("UTC");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("drops the parsed reminder offset once the schedule is touched manually", async () => {
    mockParsedWithOffset();
    renderSheet();
    await parseSchedule();

    // Touching a manual schedule field (markScheduleManual) means the
    // parsed absolute/relative reminder fields no longer apply; priority
    // from the sentence still does.
    fireEvent.click(allDayCheckbox());

    const input = await submitCapture();
    expect(input["remindOffsetMinutes"]).toBeNull();
    // Manual edits drop the parsed reminder entirely: remindAt is omitted
    // (not sent as null) so the server derives a fresh armed reminder.
    expect("remindAt" in input).toBe(false);
    expect(input["priority"]).toBe(3);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("omits remindAt for a manually timed create so the server derives it", async () => {
    renderSheet();
    fireEvent.change(titleField(), {
      target: { value: "Timed manual task" },
    });
    fireEvent.change(whenField(), {
      target: { value: "2026-12-02T09:00" },
    });

    const input = await submitCapture();
    expect(input["dueAt"]).toBe("2026-12-02T09:00:00.000Z");
    expect(input["allDay"]).toBe(false);
    expect("remindAt" in input).toBe(false);
    // Manual timed creates keep the explicit account timezone.
    expect(input["timezone"]).toBe("UTC");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("omits remindAt for a parsed all-day create (parser reminder stays derived)", async () => {
    mocks.online = true;
    mocks.parse.mockResolvedValue({
      title: "Dentist",
      dueAt: null,
      dueDate: "2026-12-02",
      allDay: true,
      remindAt: null,
      reminderTimeLocal: "09:00:00",
      remindOffsetMinutes: null,
      priority: null,
      listName: null,
      rrule: null,
      dtstartLocal: "2026-12-02",
      timezone: "UTC",
    });
    renderSheet();
    fireEvent.change(titleField(), {
      target: { value: "Dentist tomorrow" },
    });
    await advanceParseDebounce();
    expect(whenField().value).toBe("2026-12-02");

    const input = await submitCapture();
    expect(input["dueDate"]).toBe("2026-12-02");
    expect(input["allDay"]).toBe(true);
    expect(input["reminderTimeLocal"]).toBe("09:00:00");
    // The parsed all-day remindAt is null (no explicit instant in the
    // sentence); sending it would disarm the task server-side.
    expect("remindAt" in input).toBe(false);
    // Parsed all-day must not stamp parsed.timezone either — no timezone
    // key at all in the payload.
    expect("timezone" in input).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("leaves a non-recurring task without a date in the Inbox", async () => {
    renderSheet();
    fireEvent.change(titleField(), {
      target: { value: "Someday idea" },
    });

    const input = await submitCapture();
    expect(input["dueDate"]).toBeNull();
    expect(input["dueAt"]).toBeNull();
    expect(input["allDay"]).toBe(false);
    expect(input["rrule"]).toBeNull();
  });

  // Phase-2 repro: parse lands for the first title, the user edits it, and
  // saves inside the 450ms debounce window. The task must use the NEW
  // title's date, not the stale suggestion computed for the old text.
  it("uses the new title/date when edited and submitted inside the debounce window", async () => {
    mocks.online = true;
    mocks.parse.mockImplementation(async (text: string) =>
      text.includes("Friday")
        ? {
            title: "Buy milk",
            dueAt: null,
            dueDate: "2026-12-04",
            allDay: true,
            rrule: null,
            dtstartLocal: "2026-12-04",
            timezone: "UTC",
          }
        : {
            title: "Buy milk",
            dueAt: null,
            dueDate: "2026-12-02",
            allDay: true,
            rrule: null,
            dtstartLocal: "2026-12-02",
            timezone: "UTC",
          },
    );
    renderSheet();
    fireEvent.change(titleField(), {
      target: { value: "Buy milk tomorrow" },
    });
    // Prove the debounce boundary: nothing at 449ms, parse at 450ms.
    act(() => {
      vi.advanceTimersByTime(PARSE_DEBOUNCE_MS - 1);
    });
    await settle();
    expect(mocks.parse).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    await settle();
    expect(mocks.parse).toHaveBeenCalledTimes(1);
    expect(whenField().value).toBe("2026-12-02");

    // Edit and submit just inside the debounce window: the re-parse has not
    // fired at 449ms.
    fireEvent.change(titleField(), {
      target: { value: "Buy milk Friday" },
    });
    act(() => {
      vi.advanceTimersByTime(PARSE_DEBOUNCE_MS - 1);
    });
    await settle();
    expect(mocks.parse).toHaveBeenCalledTimes(1);
    const input = await submitCapture();

    expect(mocks.parse.mock.calls.map((call) => call[0])).toContain(
      "Buy milk Friday",
    );
    expect(input["title"]).toBe("Buy milk");
    expect(input["dueDate"]).toBe("2026-12-04");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("awaits an in-flight parse for the current title instead of submitting the previous suggestion", async () => {
    mocks.online = true;
    let resolveSecond: (value: Record<string, unknown>) => void = () => {};
    const second = new Promise<Record<string, unknown>>((resolve) => {
      resolveSecond = resolve;
    });
    mocks.parse.mockImplementation((text: string) =>
      text.includes("Friday")
        ? second
        : Promise.resolve({
            title: "Buy milk",
            dueAt: null,
            dueDate: "2026-12-02",
            allDay: true,
            rrule: null,
            dtstartLocal: "2026-12-02",
            timezone: "UTC",
          }),
    );
    renderSheet();
    fireEvent.change(titleField(), {
      target: { value: "Buy milk tomorrow" },
    });
    await advanceParseDebounce();
    expect(whenField().value).toBe("2026-12-02");

    // Edit and let the debounce fire so the new parse is in flight, then
    // submit while it is still pending.
    fireEvent.change(titleField(), {
      target: { value: "Buy milk Friday" },
    });
    act(() => {
      vi.advanceTimersByTime(PARSE_DEBOUNCE_MS - 1);
    });
    await settle();
    expect(mocks.parse).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    await settle();
    expect(mocks.parse).toHaveBeenCalledTimes(2);
    expect(mocks.parse).toHaveBeenLastCalledWith(
      "Buy milk Friday",
      expect.any(String),
      expect.anything(),
    );
    expect(mocks.create.mutateAsync).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /^Capture$/ }));
    // The create must wait for the current-title parse, not fire with the
    // stale suggestion, even after all async continuations and timers flush.
    await settle();
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    await settle();
    expect(mocks.create.mutateAsync).not.toHaveBeenCalled();
    // Submitting must reuse the in-flight parse instead of racing a second.
    expect(mocks.parse).toHaveBeenCalledTimes(2);

    resolveSecond({
      title: "Buy milk",
      dueAt: null,
      dueDate: "2026-12-04",
      allDay: true,
      rrule: null,
      dtstartLocal: "2026-12-04",
      timezone: "UTC",
    });
    await settle();
    expect(mocks.create.mutateAsync).toHaveBeenCalledTimes(1);
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["title"]).toBe("Buy milk");
    expect(input["dueDate"]).toBe("2026-12-04");
  });

  it("submits unparsed with the new title (and no stale date) when the re-parse fails", async () => {
    mocks.online = true;
    mocks.parse.mockImplementation(async (text: string) => {
      if (text.includes("Friday")) throw new Error("parser down");
      return {
        title: "Buy milk",
        dueAt: null,
        dueDate: "2026-12-02",
        allDay: true,
        rrule: null,
        dtstartLocal: "2026-12-02",
        timezone: "UTC",
      };
    });
    renderSheet();
    fireEvent.change(titleField(), {
      target: { value: "Buy milk tomorrow" },
    });
    await advanceParseDebounce();
    expect(whenField().value).toBe("2026-12-02");

    fireEvent.change(titleField(), {
      target: { value: "Buy milk Friday" },
    });
    const input = await submitCapture();

    expect(input["title"]).toBe("Buy milk Friday");
    expect(input["dueDate"]).toBeNull();
    expect(input["dueAt"]).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
