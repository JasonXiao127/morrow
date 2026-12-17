// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
  attachments: [] as Array<Record<string, unknown>>,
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
  useAttachments: () => ({ data: mocks.attachments }),
  useAttachmentMutations: () => ({
    upload: { mutate: vi.fn(), isPending: false },
    remove: { mutate: vi.fn(), isPending: false },
  }),
  useCreateTag: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetTaskTags: () => ({ mutateAsync: vi.fn(), mutate: vi.fn(), isPending: false }),
  useTags: () => [],
  useTaskTags: () => [],
  fetchFreshTaskTags: vi.fn(async () => []),
}));

import { AttachmentSection, SubtaskSection } from "@/components/TaskExtras";
import { makeTask } from "./helpers.js";

function renderSection(seedSubtasks?: unknown[]) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (seedSubtasks) {
    queryClient.setQueryData(["subtasks", "task-1"], seedSubtasks);
  }
  render(
    <QueryClientProvider client={queryClient}>
      <SubtaskSection task={makeTask({ id: "task-1" })} />
    </QueryClientProvider>,
  );
  return queryClient;
}

function beginRename() {
  fireEvent.click(screen.getByRole("button", { name: "Rename Draft subtask" }));
  return screen.getByRole("textbox", { name: "Subtask title" });
}

describe("TaskExtras input labelling", () => {
  afterEach(() => {
    cleanup();
    mocks.attachments = [];
  });

  it("labels the new-subtask input for assistive tech in both widths", () => {
    // One responsive input serves both widths; the accessible name
    // must not depend on the placeholder alone.
    renderSection();
    expect(
      screen.getByRole("textbox", { name: "New subtask title" }),
    ).toBeTruthy();
    expect(screen.getByPlaceholderText("Add a subtask")).toBeTruthy();
  });

  it("keeps the sr-only file input out of the tab order", () => {
    const { container } = render(
      <AttachmentSection task={makeTask({ id: "task-1" })} />,
    );
    const fileInput = container.querySelector<HTMLInputElement>(
      'input[type="file"]',
    );
    expect(fileInput).toBeTruthy();
    expect(fileInput?.tabIndex).toBe(-1);
    expect(fileInput?.className).toContain("sr-only");
  });

  it("renders no link for an attachment whose url was dropped by the allowlist", () => {
    mocks.attachments = [
      {
        id: "att-1",
        taskId: "task-1",
        filename: "evil.txt",
        mimeType: "text/plain",
        bytes: 12,
        url: null,
      },
    ];
    render(<AttachmentSection task={makeTask({ id: "task-1" })} />);

    expect(screen.getByText("evil.txt")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /evil\.txt/ })).toBeNull();
    expect(screen.queryByLabelText("Download evil.txt")).toBeNull();
    // The file row (and its delete action) is still shown.
    expect(
      screen.getByRole("button", { name: "Delete evil.txt" }),
    ).toBeTruthy();
  });
});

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
    const onDocumentKeyDown = vi.fn();
    document.addEventListener("keydown", onDocumentKeyDown);
    try {
      fireEvent.keyDown(input, { key: "Escape" });
    } finally {
      document.removeEventListener("keydown", onDocumentKeyDown);
    }

    expect(onDocumentKeyDown).not.toHaveBeenCalled();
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

describe("subtask toggle", () => {
  beforeEach(() => {
    mocks.update.mutateAsync.mockReset();
    mocks.update.mutateAsync.mockResolvedValue({ ...mocks.subtask });
  });

  afterEach(() => {
    cleanup();
  });

  it("computes the target from the latest cached subtask, not the render-time object", async () => {
    // Rendered subtask is done:false (mock), but the query cache already
    // holds a newer done:true copy (e.g. from another client/refetch).
    // The toggle must flip the cached value, not re-send done:true.
    const latest = { ...mocks.subtask, done: true };
    renderSection([latest]);

    fireEvent.click(
      screen.getByRole("button", { name: "Complete Draft subtask" }),
    );

    await waitFor(() =>
      expect(mocks.update.mutateAsync).toHaveBeenCalledWith({
        subtask: latest,
        patch: { done: false },
      }),
    );
  });

  it("ignores a second toggle while the first is pending (pinned: one flip applies, the click is a no-op)", async () => {
    let resolveUpdate: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => {
      resolveUpdate = resolve;
    });
    mocks.update.mutateAsync.mockImplementationOnce(() => pending);
    renderSection();

    const toggle = screen.getByRole("button", {
      name: "Complete Draft subtask",
    }) as HTMLButtonElement;
    fireEvent.click(toggle);
    fireEvent.click(toggle);

    expect(mocks.update.mutateAsync).toHaveBeenCalledTimes(1);
    expect(mocks.update.mutateAsync).toHaveBeenCalledWith({
      subtask: mocks.subtask,
      patch: { done: true },
    });
    expect(toggle.disabled).toBe(true);

    resolveUpdate({ ...mocks.subtask, done: true });
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(mocks.update.mutateAsync).toHaveBeenCalledTimes(1);
  });
});
