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

  it("attaches a small note without leaving quick add", async () => {
    mocks.parse.mockResolvedValue({ title: "Book the room" });
    render(<InlineQuickAdd listId={null} showListChip={false} />);
    fireEvent.change(screen.getByLabelText("Quick add title"), {
      target: { value: "Book the room" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Add note/ }));
    fireEvent.change(screen.getByLabelText("Quick note"), {
      target: { value: "Ask for the quiet side" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(mocks.create.mutateAsync).toHaveBeenCalled());
    const input = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(input["notes"]).toBe("Ask for the quiet side");
    expect(screen.getByRole("button", { name: /Add note/ })).toBeTruthy();
  });
});
