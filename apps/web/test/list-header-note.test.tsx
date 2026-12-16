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
  update: vi.fn(),
  updateAsync: vi.fn(),
  openHermesWithPrompt: vi.fn(),
}));

vi.mock("@/lib/queries", () => ({
  useUpdateListNote: () => ({
    mutate: mocks.update,
    mutateAsync: mocks.updateAsync,
  }),
}));

vi.mock("@/components/shell-context", () => ({
  useShell: () => ({ openHermesWithPrompt: mocks.openHermesWithPrompt }),
}));

import { ListHeaderNote } from "@/components/ListHeaderNote";
import type { TaskList } from "@/api";

const list: TaskList = {
  id: "list-1",
  name: "Launch",
  headerNote: null,
  headerNoteCollapsed: false,
  rev: 1,
} as TaskList;

/** Drain the awaited save-flush microtask chain after a click. */
async function settle(): Promise<void> {
  await act(async () => {});
}

describe("ListHeaderNote", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.update.mockReset();
    mocks.updateAsync.mockReset();
    mocks.updateAsync.mockImplementation(
      async (vars: {
        list: TaskList;
        patch: { headerNote: string | null; headerNoteCollapsed: boolean };
      }) => ({
        ...vars.list,
        headerNote: vars.patch.headerNote,
        headerNoteCollapsed: vars.patch.headerNoteCollapsed,
        rev: (vars.list.rev ?? 0) + 1,
      }),
    );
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
    expect(mocks.updateAsync).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(mocks.updateAsync).toHaveBeenCalledTimes(1);
    expect(mocks.updateAsync.mock.calls[0]![0]).toEqual({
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
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(mocks.updateAsync.mock.calls[0]![0]).toMatchObject({
      patch: { headerNoteCollapsed: true },
    });
    expect(
      screen.getByRole("button", { name: /A long first line/ }),
    ).toBeTruthy();
  });

  it("expanded textarea has no fixed clip height (full text shows)", () => {
    render(
      <ListHeaderNote
        list={{
          ...list,
          headerNote: "Line one\nLine two\nLine three\nLine four",
        }}
        openCount={1}
      />,
    );
    const input = screen.getByLabelText("List note for Launch");
    // No capped height / internal scroll that severed the last wrapped
    // line mid-glyph; the auto-grow effect sizes it to content instead.
    expect(input.className).not.toContain("max-h-[220px]");
    expect(input.className).not.toContain("overflow-y-auto");
    expect(input.className).toContain("overflow-y-hidden");
  });

  it("offers Extract tasks for a populated note", async () => {
    render(
      <ListHeaderNote list={{ ...list, headerNote: "Pack the van" }} openCount={1} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Extract tasks/ }));
    await settle();
    expect(mocks.openHermesWithPrompt).toHaveBeenCalledWith(
      expect.stringContaining("Launch"),
    );
  });

  describe("serialized overlapping saves", () => {
    // Fake server with rev checking: a PATCH carrying a stale rev rejects
    // (412), exactly like the real API. Each accepted PATCH lands only
    // when its gate resolves.
    function gatedServer(initial: TaskList) {
      const server = { ...initial };
      const gates: Array<{
        vars: {
          list: TaskList;
          patch: { headerNote: string | null; headerNoteCollapsed: boolean };
        };
        resolve: () => void;
      }> = [];
      mocks.updateAsync.mockImplementation(
        (vars: {
          list: TaskList;
          patch: { headerNote: string | null; headerNoteCollapsed: boolean };
        }) => {
          if (vars.list.rev !== server.rev) {
            return Promise.reject(new Error("412 stale rev"));
          }
          return new Promise((resolve) => {
            gates.push({
              vars,
              resolve: () => {
                server.headerNote = vars.patch.headerNote;
                server.headerNoteCollapsed = vars.patch.headerNoteCollapsed;
                server.rev = (server.rev ?? 0) + 1;
                resolve({ ...server });
              },
            });
          });
        },
      );
      return { server, gates };
    }

    it("serializes overlapping saves with a fresh rev and the latest text", async () => {
      const { server, gates } = gatedServer(list);
      render(<ListHeaderNote list={list} openCount={1} />);
      fireEvent.click(screen.getByRole("button", { name: /Add list note/ }));
      const input = screen.getByLabelText("List note for Launch");
      fireEvent.focus(input);

      fireEvent.change(input, { target: { value: "first text" } });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(mocks.updateAsync).toHaveBeenCalledTimes(1);
      expect(mocks.updateAsync.mock.calls[0]![0].list.rev).toBe(1);

      // More typing while the first PATCH is in flight: no concurrent
      // PATCH with the stale pre-save rev may be issued.
      fireEvent.change(input, { target: { value: "second text" } });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(mocks.updateAsync).toHaveBeenCalledTimes(1);

      await act(async () => {
        gates[0]!.resolve();
      });
      // Coalesced second save fires now, carrying the rev from the first
      // success (no self-inflicted 412) and the latest text.
      expect(mocks.updateAsync).toHaveBeenCalledTimes(2);
      expect(mocks.updateAsync.mock.calls[1]![0].list.rev).toBe(2);
      expect(mocks.updateAsync.mock.calls[1]![0].patch).toEqual({
        headerNote: "second text",
        headerNoteCollapsed: false,
      });
      // First completion must not overwrite the newer save's status.
      expect(screen.getByRole("status").textContent).toBe("Saving…");

      await act(async () => {
        gates[1]!.resolve();
      });
      expect(server.headerNote).toBe("second text");
      expect(screen.getByRole("status").textContent).toBe("Saved");
    });

    it("flushes a pending debounced note on unmount", () => {
      const { gates } = gatedServer(list);
      const { unmount } = render(
        <ListHeaderNote list={list} openCount={1} />,
      );
      fireEvent.click(screen.getByRole("button", { name: /Add list note/ }));
      const input = screen.getByLabelText("List note for Launch");
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "pending text" } });
      expect(mocks.updateAsync).not.toHaveBeenCalled();

      unmount();

      expect(mocks.updateAsync).toHaveBeenCalledTimes(1);
      expect(mocks.updateAsync.mock.calls[0]![0].patch).toEqual({
        headerNote: "pending text",
        headerNoteCollapsed: false,
      });
      void gates;
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(mocks.updateAsync).toHaveBeenCalledTimes(1);
    });

    it("flushes to the outgoing list on a list switch and guards the new list's status", async () => {
      const { server, gates } = gatedServer(list);
      const other: TaskList = {
        ...list,
        id: "list-2",
        name: "Errands",
        headerNote: "Second list note",
        rev: 5,
      } as TaskList;
      const view = render(<ListHeaderNote list={list} openCount={1} />);
      fireEvent.click(screen.getByRole("button", { name: /Add list note/ }));
      const input = screen.getByLabelText("List note for Launch");
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "v1 for launch" } });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(mocks.updateAsync).toHaveBeenCalledTimes(1);
      // Type more while v1 is in flight, then switch lists.
      fireEvent.change(input, { target: { value: "v2 for launch" } });
      view.rerender(<ListHeaderNote list={other} openCount={1} />);

      const nextInput = screen.getByLabelText("List note for Errands");
      expect((nextInput as HTMLTextAreaElement).value).toBe(
        "Second list note",
      );
      expect(screen.queryByText("Saved")).toBeNull();

      // The outgoing pump finishes v1, then flushes v2 to list-1.
      await act(async () => {
        gates[0]!.resolve();
      });
      expect(mocks.updateAsync).toHaveBeenCalledTimes(2);
      expect(mocks.updateAsync.mock.calls[1]![0].list.id).toBe("list-1");
      expect(mocks.updateAsync.mock.calls[1]![0].patch.headerNote).toBe(
        "v2 for launch",
      );
      // Still no status pollution on the new list's editor.
      expect(screen.queryByText("Saved")).toBeNull();
      expect(screen.queryByText("Saving…")).toBeNull();
      expect((nextInput as HTMLTextAreaElement).value).toBe(
        "Second list note",
      );

      await act(async () => {
        gates[1]!.resolve();
      });
      expect(server.headerNote).toBe("v2 for launch");
      expect(screen.queryByText("Saved")).toBeNull();
      expect((nextInput as HTMLTextAreaElement).value).toBe(
        "Second list note",
      );
    });
  });
});
