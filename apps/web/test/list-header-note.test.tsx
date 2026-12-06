// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  update: vi.fn(),
  openHermesWithPrompt: vi.fn(),
}));

vi.mock("@/lib/queries", () => ({
  useUpdateListNote: () => ({ mutate: mocks.update }),
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({ openHermesWithPrompt: mocks.openHermesWithPrompt }),
}));

import { ListHeaderNote } from "@/components/ListHeaderNote";

const list = {
  id: "list-1",
  name: "Launch",
  headerNote: null,
  headerNoteCollapsed: false,
  rev: 1,
};

describe("ListHeaderNote", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.update.mockReset();
    mocks.openHermesWithPrompt.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("starts as a quiet trigger and autosaves the first note", () => {
    render(<ListHeaderNote list={list} openCount={3} />);
    expect(screen.queryByLabelText("List note for Launch")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Add list note/ }));

    const input = screen.getByLabelText("List note for Launch");
    fireEvent.focus(input);
    fireEvent.change(input, {
      target: { value: "Agree the launch date with Sam." },
    });
    expect(mocks.update).not.toHaveBeenCalled();

    vi.advanceTimersByTime(500);
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.update.mock.calls[0]![0]).toEqual({
      list,
      patch: {
        headerNote: "Agree the launch date with Sam.",
        headerNoteCollapsed: false,
      },
    });
  });

  it("collapses to a one-line preview and persists the flag", () => {
    render(
      <ListHeaderNote
        list={{
          ...list,
          headerNote: "A long first line\nand a second line",
        }}
        openCount={2}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /List note/ }));
    vi.advanceTimersByTime(500);
    expect(mocks.update.mock.calls[0]![0]).toMatchObject({
      patch: { headerNoteCollapsed: true },
    });
    expect(
      screen.getByRole("button", { name: /A long first line/ }),
    ).toBeTruthy();
  });

  it("offers Extract tasks for a populated note", () => {
    render(
      <ListHeaderNote list={{ ...list, headerNote: "Pack the van" }} openCount={1} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Extract tasks/ }));
    expect(mocks.openHermesWithPrompt).toHaveBeenCalledWith(
      expect.stringContaining("Launch"),
    );
  });
});
