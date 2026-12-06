// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  openHermesWithPrompt: vi.fn(),
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    user: { id: "u1", timezone: "UTC" },
    dailyNotes: [
      { date: "2026-12-06", content: "Existing note", rev: 2 },
    ],
  }),
  useSaveDailyNote: () => ({ mutate: mocks.save }),
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({ openHermesWithPrompt: mocks.openHermesWithPrompt }),
}));

vi.mock("@/components/Markdown", () => ({
  Markdown: ({ children }: { children: string }) => <div>{children}</div>,
}));

import { DailyScratchpad } from "@/components/DailyScratchpad";

describe("DailyScratchpad", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.save.mockReset();
    mocks.openHermesWithPrompt.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("autosaves the whole note after a 500ms debounce", () => {
    render(<DailyScratchpad date="2026-12-06" />);
    const input = screen.getByLabelText("Scratchpad for 2026-12-06");
    expect((input as HTMLTextAreaElement).value).toBe("Existing note");

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "Existing note\n- loose end" } });
    expect(mocks.save).not.toHaveBeenCalled();

    vi.advanceTimersByTime(500);
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save.mock.calls[0]![0]).toEqual({
      date: "2026-12-06",
      content: "Existing note\n- loose end",
    });
  });

  it("shows Extract tasks only when the note has content and opens Hermes", () => {
    render(<DailyScratchpad date="2026-12-06" />);
    const extract = screen.getByRole("button", { name: /Extract tasks/ });
    fireEvent.click(extract);
    expect(mocks.openHermesWithPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.openHermesWithPrompt.mock.calls[0]![0]).toContain(
      "2026-12-06",
    );
  });

  it("continues a bullet on Enter", () => {
    render(<DailyScratchpad date="2026-12-06" />);
    const input = screen.getByLabelText(
      "Scratchpad for 2026-12-06",
    ) as HTMLTextAreaElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "- first" } });
    input.setSelectionRange(7, 7);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("- first\n- ");
  });
});
