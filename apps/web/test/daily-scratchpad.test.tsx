// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  saveAsync: vi.fn(),
  openHermesWithPrompt: vi.fn(),
  create: {
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    isPending: false,
  },
}));

vi.mock("@/lib/queries", () => ({
  useAppData: () => ({
    user: { id: "u1", timezone: "UTC" },
    dailyNotes: [
      { date: "2026-12-06", content: "Existing note", rev: 2 },
    ],
  }),
  useSaveDailyNote: () => ({
    mutate: mocks.save,
    mutateAsync: mocks.saveAsync,
  }),
  useCreateTask: () => mocks.create,
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({ openHermesWithPrompt: mocks.openHermesWithPrompt }),
}));

vi.mock("@/components/Markdown", () => ({
  Markdown: ({ children }: { children: string }) => <div>{children}</div>,
}));

import { DailyScratchpad } from "@/components/DailyScratchpad";

/** Drain the awaited save-flush -> create microtask chain after a click. */
async function settle(): Promise<void> {
  await act(async () => {});
}

describe("DailyScratchpad", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.save.mockReset();
    // Simulate react-query invoking the caller's onSuccess (marks saved).
    mocks.save.mockImplementation(
      (
        _vars: unknown,
        options?: { onSuccess?: () => void },
      ) => {
        options?.onSuccess?.();
      },
    );
    mocks.saveAsync.mockReset();
    mocks.saveAsync.mockResolvedValue({});
    mocks.openHermesWithPrompt.mockReset();
    mocks.create.mutate.mockReset();
    mocks.create.mutateAsync.mockReset();
    mocks.create.mutateAsync.mockResolvedValue({});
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
    expect(mocks.saveAsync).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(mocks.saveAsync).toHaveBeenCalledTimes(1);
    expect(mocks.saveAsync.mock.calls[0]![0]).toEqual({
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

  describe("deterministic bullet-to-task actions", () => {
    const setup = (value: string) => {
      render(<DailyScratchpad date="2026-12-06" />);
      const input = screen.getByLabelText(
        "Scratchpad for 2026-12-06",
      ) as HTMLTextAreaElement;
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value } });
      return input;
    };

    it("creates an all-day task for the scratchpad date from a bullet line", async () => {
      setup("- Buy oat milk");
      const action = screen.getByRole("button", {
        name: "Add as task for 2026-12-06: Buy oat milk",
      });

      fireEvent.click(action);
      await settle();

      expect(mocks.create.mutateAsync).toHaveBeenCalledTimes(1);
      const created = mocks.create.mutateAsync.mock.calls[0]![0] as Record<
        string,
        unknown
      >;
      expect(created).toEqual(
        expect.objectContaining({
          id: expect.any(String),
          title: "Buy oat milk",
          dueAt: null,
          dueDate: "2026-12-06",
          allDay: true,
          rrule: null,
          dtstartLocal: null,
        }),
      );
      // All-day via `scheduleFields` omits `timezone` (account-inherited);
      // previously this asserted the pinned "UTC" stamp.
      expect(created).not.toHaveProperty("timezone");
      // Deterministic path: no Hermes prompt is opened for this action.
      expect(mocks.openHermesWithPrompt).not.toHaveBeenCalled();
    });

    it("prevents mousedown/mouse pointerdown from blurring the editor, but click still creates the task", async () => {
      setup("- Buy oat milk");
      const action = screen.getByRole("button", {
        name: "Add as task for 2026-12-06: Buy oat milk",
      });

      // false = the event was preventDefaulted. Without this, mousedown blur
      // switches editor -> preview and the chip shifts before mouseup, so
      // the real pointer click never lands (first click creates nothing).
      expect(fireEvent.mouseDown(action)).toBe(false);
      expect(fireEvent.pointerDown(action, { pointerType: "mouse" })).toBe(
        false,
      );
      // Touch pointerdown is left alone so scroll initiation is not blocked.
      expect(fireEvent.pointerDown(action, { pointerType: "touch" })).toBe(
        true,
      );

      // preventDefault on down must not swallow the subsequent click.
      fireEvent.click(action);
      await settle();
      expect(mocks.create.mutateAsync).toHaveBeenCalledTimes(1);
      expect(mocks.create.mutateAsync.mock.calls[0]![0]).toEqual(
        expect.objectContaining({ title: "Buy oat milk" }),
      );
    });

    it("still creates the task when the focused chip is activated by keyboard", async () => {
      setup("- Buy oat milk");
      const action = screen.getByRole("button", {
        name: "Add as task for 2026-12-06: Buy oat milk",
      });
      action.focus();
      expect(document.activeElement).toBe(action);

      // Browsers turn Enter/Space on a focused button into a synthetic click
      // (no mousedown/pointerdown precedes it); jsdom does not synthesise
      // that, so dispatch the click a keyboard activation would produce.
      fireEvent.click(action);
      await settle();

      expect(mocks.create.mutateAsync).toHaveBeenCalledTimes(1);
      expect(mocks.create.mutateAsync.mock.calls[0]![0]).toEqual(
        expect.objectContaining({ title: "Buy oat milk" }),
      );
    });

    it("offers no add-as-task action for non-bullet lines", () => {
      render(<DailyScratchpad date="2026-12-06" />);
      expect(
        screen.queryByRole("button", { name: /Add as task for 2026-12-06/ }),
      ).toBeNull();

      const input = screen.getByLabelText("Scratchpad for 2026-12-06");
      fireEvent.focus(input);
      fireEvent.change(input, {
        target: { value: "plain thought\nanother line\n- " },
      });
      expect(
        screen.queryByRole("button", { name: /Add as task for 2026-12-06/ }),
      ).toBeNull();
      expect(mocks.create.mutateAsync).not.toHaveBeenCalled();
    });

    it("strips bullet and continuation indent when forming the title", async () => {
      setup("- Buy milk\n  oat milk\nplain thought\n  - Call Sam");
      const buyMilk = screen.getByRole("button", {
        name: "Add as task for 2026-12-06: Buy milk oat milk",
      });
      const callSam = screen.getByRole("button", {
        name: "Add as task for 2026-12-06: Call Sam",
      });

      fireEvent.click(buyMilk);
      await settle();
      expect(mocks.create.mutateAsync.mock.calls[0]![0]).toEqual(
        expect.objectContaining({ title: "Buy milk oat milk" }),
      );

      fireEvent.click(callSam);
      await settle();
      expect(mocks.create.mutateAsync.mock.calls[1]![0]).toEqual(
        expect.objectContaining({ title: "Call Sam" }),
      );
      expect(mocks.create.mutateAsync).toHaveBeenCalledTimes(2);
    });

    it("flushes the pending note save before creating the task from a chip", async () => {
      setup("- bullet");
      const action = screen.getByRole("button", {
        name: "Add as task for 2026-12-06: bullet",
      });

      // Click inside the 500ms debounce window.
      fireEvent.click(action);
      await settle();

      expect(mocks.saveAsync).toHaveBeenCalledTimes(1);
      expect(mocks.saveAsync.mock.calls[0]![0]).toEqual({
        date: "2026-12-06",
        content: "- bullet",
      });
      expect(mocks.create.mutateAsync).toHaveBeenCalledTimes(1);
      // The note PUT is ordered before the task create, so the remount
      // triggered by the day's first task seeds the saved note.
      expect(mocks.saveAsync.mock.invocationCallOrder[0]!).toBeLessThan(
        mocks.create.mutateAsync.mock.invocationCallOrder[0]!,
      );

      // The debounce timer was consumed by the flush: no second save.
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(mocks.saveAsync).toHaveBeenCalledTimes(1);
      expect(mocks.save).not.toHaveBeenCalled();
    });

    it("still creates the task when the pre-create flush fails", async () => {
      mocks.saveAsync.mockRejectedValueOnce(new Error("offline"));
      setup("- bullet");
      const action = screen.getByRole("button", {
        name: "Add as task for 2026-12-06: bullet",
      });

      fireEvent.click(action);
      await settle();

      expect(mocks.saveAsync).toHaveBeenCalledTimes(1);
      expect(mocks.create.mutateAsync).toHaveBeenCalledTimes(1);
    });
  });

  describe("unmount flush", () => {
    it("saves the latest pending value on unmount and cancels the timer", () => {
      const { unmount } = render(<DailyScratchpad date="2026-12-06" />);
      const input = screen.getByLabelText("Scratchpad for 2026-12-06");
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "- loose end" } });
      expect(mocks.saveAsync).not.toHaveBeenCalled();

      unmount();

      expect(mocks.saveAsync).toHaveBeenCalledTimes(1);
      expect(mocks.saveAsync.mock.calls[0]![0]).toEqual({
        date: "2026-12-06",
        content: "- loose end",
      });
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(mocks.saveAsync).toHaveBeenCalledTimes(1);
    });

    it("does not save on unmount when nothing is pending", () => {
      const { unmount } = render(<DailyScratchpad date="2026-12-06" />);
      unmount();
      expect(mocks.save).not.toHaveBeenCalled();
      expect(mocks.saveAsync).not.toHaveBeenCalled();
    });

    it("does not save again on unmount after a successful debounce save", () => {
      const { unmount } = render(<DailyScratchpad date="2026-12-06" />);
      const input = screen.getByLabelText("Scratchpad for 2026-12-06");
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "- saved already" } });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(mocks.saveAsync).toHaveBeenCalledTimes(1);

      unmount();

      expect(mocks.saveAsync).toHaveBeenCalledTimes(1);
    });
  });

  describe("serialized overlapping saves", () => {
    // Controllable in-flight PUTs: each save lands on the fake server only
    // when its gate resolves, so test order fully decides completion order.
    function gatedServer() {
      const server = { content: "Existing note" };
      const gates: Array<{ content: string; resolve: () => void }> = [];
      mocks.saveAsync.mockImplementation(
        (vars: { date: string; content: string }) =>
          new Promise((resolve) => {
            gates.push({
              content: vars.content,
              resolve: () => {
                server.content = vars.content;
                resolve({});
              },
            });
          }),
      );
      return { server, gates };
    }

    it("serializes overlapping saves so the latest text lands last", async () => {
      const { server, gates } = gatedServer();
      render(<DailyScratchpad date="2026-12-06" />);
      const input = screen.getByLabelText("Scratchpad for 2026-12-06");
      fireEvent.focus(input);

      fireEvent.change(input, { target: { value: "v1 text" } });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(mocks.saveAsync).toHaveBeenCalledTimes(1);
      expect(gates[0]!.content).toBe("v1 text");

      // Typing more (and the debounce firing) must not issue a concurrent
      // PUT: a slow v1 landing after v2 would regress the server text.
      fireEvent.change(input, { target: { value: "v2 text" } });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(mocks.saveAsync).toHaveBeenCalledTimes(1);

      await act(async () => {
        gates[0]!.resolve();
      });
      // The pump coalesces to the latest draft and only now issues v2.
      expect(mocks.saveAsync).toHaveBeenCalledTimes(2);
      expect(mocks.saveAsync.mock.calls[1]![0]).toEqual({
        date: "2026-12-06",
        content: "v2 text",
      });
      // The first completion must not overwrite the newer save's status.
      expect(screen.getByRole("status").textContent).toBe("Saving…");

      await act(async () => {
        gates[1]!.resolve();
      });
      expect(server.content).toBe("v2 text");
      expect(screen.getByRole("status").textContent).toBe("Saved");
    });

    it("continues the in-flight pump after unmount with the latest text", async () => {
      const { server, gates } = gatedServer();
      const { unmount } = render(<DailyScratchpad date="2026-12-06" />);
      const input = screen.getByLabelText("Scratchpad for 2026-12-06");
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "v1 text" } });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      fireEvent.change(input, { target: { value: "v2 text" } });

      unmount();
      // Unmount joins the in-flight pump instead of firing a second PUT.
      expect(mocks.saveAsync).toHaveBeenCalledTimes(1);

      await act(async () => {
        gates[0]!.resolve();
      });
      expect(mocks.saveAsync).toHaveBeenCalledTimes(2);
      expect(mocks.saveAsync.mock.calls[1]![0]).toEqual({
        date: "2026-12-06",
        content: "v2 text",
      });

      await act(async () => {
        gates[1]!.resolve();
      });
      expect(server.content).toBe("v2 text");
    });

    it("flushes pending text to the previous date on a date switch", async () => {
      const { server, gates } = gatedServer();
      const view = render(<DailyScratchpad date="2026-12-06" />);
      const input = screen.getByLabelText("Scratchpad for 2026-12-06");
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "typed on the sixth" } });
      expect(mocks.saveAsync).not.toHaveBeenCalled();

      // Switch days on the same mounted instance before the debounce fires.
      view.rerender(<DailyScratchpad date="2026-12-07" />);

      expect(mocks.saveAsync).toHaveBeenCalledTimes(1);
      expect(mocks.saveAsync.mock.calls[0]![0]).toEqual({
        date: "2026-12-06",
        content: "typed on the sixth",
      });
      const nextDay = screen.getByLabelText("Scratchpad for 2026-12-07");
      expect((nextDay as HTMLTextAreaElement).value).toBe("");
      // The flushed save lands on the sixth, not the editor's new day.
      await act(async () => {
        gates[0]!.resolve();
      });
      expect(server.content).toBe("typed on the sixth");
    });
  });

  describe("same-origin serialization", () => {
    it("runs each date's PUT inside the shared daily-note Web Lock", async () => {
      const request = vi.fn(
        (_name: string, fn: () => Promise<unknown>) => fn(),
      );
      vi.stubGlobal("navigator", { onLine: true, locks: { request } });
      try {
        render(<DailyScratchpad date="2026-12-06" />);
        const input = screen.getByLabelText("Scratchpad for 2026-12-06");
        fireEvent.focus(input);
        fireEvent.change(input, { target: { value: "locked text" } });
        act(() => {
          vi.advanceTimersByTime(500);
        });
        await settle();
        expect(request).toHaveBeenCalledWith(
          "morrow-daily-note:2026-12-06",
          expect.any(Function),
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("Tab boundary handling (no focus trap)", () => {
    const setup = (value: string, caret: number) => {
      render(<DailyScratchpad date="2026-12-06" />);
      const input = screen.getByLabelText(
        "Scratchpad for 2026-12-06",
      ) as HTMLTextAreaElement;
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value } });
      input.setSelectionRange(caret, caret);
      return input;
    };

    it("Tab indents in the middle of a multi-line note", () => {
      const input = setup("one\ntwo\nthree", 4);
      // false = the keydown was preventDefaulted (indent applied).
      expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(false);
      expect(input.value).toBe("one\n  two\nthree");
    });

    it("Tab on the last line moves focus onward instead of indenting", () => {
      const input = setup("one\ntwo", 4);
      // true = not prevented, so the browser moves focus onward.
      expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(true);
      expect(input.value).toBe("one\ntwo");
    });

    it("Tab at the end of a one-line note moves focus onward", () => {
      const input = setup("one", 3);
      expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(true);
      expect(input.value).toBe("one");
    });

    it("Tab in the middle of a one-line note still indents", () => {
      const input = setup("one", 1);
      expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(false);
      expect(input.value).toBe("o  ne");
    });

    it("Shift+Tab dedents an indented interior line", () => {
      const input = setup("one\n  two\nthree", 8);
      expect(
        fireEvent.keyDown(input, { key: "Tab", shiftKey: true }),
      ).toBe(false);
      expect(input.value).toBe("one\ntwo\nthree");
    });

    it("Shift+Tab on an unindented first line moves focus backward", () => {
      const input = setup("one\ntwo", 1);
      expect(
        fireEvent.keyDown(input, { key: "Tab", shiftKey: true }),
      ).toBe(true);
      expect(input.value).toBe("one\ntwo");
    });

    it("Shift+Tab at the very start moves focus backward", () => {
      const input = setup("  one\ntwo", 0);
      expect(
        fireEvent.keyDown(input, { key: "Tab", shiftKey: true }),
      ).toBe(true);
      expect(input.value).toBe("  one\ntwo");
    });

    it("Escape blurs the textarea", () => {
      render(<DailyScratchpad date="2026-12-06" />);
      const input = screen.getByLabelText(
        "Scratchpad for 2026-12-06",
      ) as HTMLTextAreaElement;
      input.focus();
      expect(document.activeElement).toBe(input);
      fireEvent.keyDown(input, { key: "Escape" });
      expect(document.activeElement).not.toBe(input);
    });
  });
});
