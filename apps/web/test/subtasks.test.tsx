// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  update: {
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    isPending: false,
  },
  create: { mutateAsync: vi.fn(), mutate: vi.fn(), isPending: false },
  remove: { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false },
  subtask: {
    id: "sub-1",
    taskId: "task-1",
    title: "Draft subtask",
    done: false,
  },
}));

vi.mock("@/lib/product", () => ({
  useSubtasks: () => ({ data: [mocks.subtask] }),
  useSubtaskMutations: () => ({
    create: mocks.create,
    update: mocks.update,
    remove: mocks.remove,
    busy: false,
  }),
  useAttachments: () => ({ data: [] }),
  useAttachmentMutations: () => ({
    upload: { mutate: vi.fn(), isPending: false },
    remove: { mutate: vi.fn(), isPending: false },
  }),
  useCreateTag: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetTaskTags: () => ({ mutateAsync: vi.fn(), mutate: vi.fn(), isPending: false }),
  useTags: () => [],
  useTaskTags: () => [],
}));

import { SubtaskSection } from "@/components/TaskExtras";
import { makeTask } from "./helpers.js";

function renderSection() {
  render(<SubtaskSection task={makeTask({ id: "task-1" })} />);
}

function beginRename() {
  fireEvent.click(screen.getByRole("button", { name: "Rename Draft subtask" }));
  return screen.getByRole("textbox", { name: "Subtask title" });
}

describe("subtask inline rename", () => {
  beforeEach(() => {
    mocks.update.mutateAsync.mockResolvedValue({ ...mocks.subtask });
  });

  afterEach(() => {
    cleanup();
  });

  it("saves a trimmed title on Enter and leaves edit mode", async () => {
    renderSection();
    const input = beginRename();
    fireEvent.change(input, { target: { value: "  Renamed subtask  " } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(mocks.update.mutateAsync).toHaveBeenCalledWith({
        subtask: mocks.subtask,
        patch: { title: "Renamed subtask" },
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Subtask title" }),
      ).toBeNull(),
    );
  });

  it("saves from the explicit save button", async () => {
    renderSection();
    const input = beginRename();
    fireEvent.change(input, { target: { value: "Saved by button" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Draft subtask" }));

    await waitFor(() =>
      expect(mocks.update.mutateAsync).toHaveBeenCalledWith({
        subtask: mocks.subtask,
        patch: { title: "Saved by button" },
      }),
    );
  });

  it("cancels on Escape without updating", () => {
    renderSection();
    const input = beginRename();
    fireEvent.change(input, { target: { value: "Never saved" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(mocks.update.mutateAsync).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "Subtask title" })).toBeNull();
    expect(screen.getByText("Draft subtask")).toBeTruthy();
  });

  it("guards an empty or whitespace-only title", () => {
    renderSection();
    const input = beginRename();
    fireEvent.change(input, { target: { value: "   " } });

    expect(
      (screen.getByRole("button", { name: "Save Draft subtask" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });

    expect(mocks.update.mutateAsync).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Subtask title" })).toBeTruthy();
  });
});
