// @vitest-environment jsdom
/**
 * Regression: useTags must not read only the persisted bootstrap snapshot.
 * A tag created via the API / another client (raw POST /api/tags) has no
 * bootstrap invalidation, so the Settings panel showed "No tags yet." until
 * bootstrap eventually refetched. useTags now runs a real GET /api/tags
 * (tagApi.list) query with bootstrap tags as the first-paint/offline fallback.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapData, Tag } from "@/api";

const mocks = vi.hoisted(() => ({
  bootstrap: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  forTask: vi.fn(),
  setForTask: vi.fn(),
}));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    api: { ...actual.api, bootstrap: mocks.bootstrap },
    tagApi: {
      list: mocks.list,
      create: mocks.create,
      update: mocks.update,
      remove: mocks.remove,
      forTask: mocks.forTask,
      setForTask: mocks.setForTask,
    },
  };
});

vi.mock("sonner", () => {
  const toast = vi.fn();
  return { toast: Object.assign(toast, { success: vi.fn(), error: vi.fn() }) };
});

import {
  tagsQueryKey,
  taskTagsQueryKey,
  useCreateTag,
  useTags,
  useTaskTags,
} from "@/lib/product";
import { TaskTagsSection } from "@/components/TaskExtras";
import { makeTask } from "./helpers.js";

const oldTag: Tag = { id: "tag-old", name: "Old", color: null, rev: 1, openCount: 0 };
const apiCreatedTag: Tag = {
  id: "tag-api",
  name: "touch-api-created",
  color: null,
  rev: 1,
  openCount: 0,
};

function staleMembershipBootstrap(): BootstrapData {
  // Bootstrap snapshot before another client assigned the API-created tag
  // to task-1: both tag definitions exist, but membership lists only Old.
  return {
    user: { id: "user-1", username: "owner", timezone: "UTC" },
    settings: {},
    lists: [],
    tasks: [],
    dailyNotes: [],
    tags: [oldTag, apiCreatedTag],
    taskTags: [{ taskId: "task-1", tagId: oldTag.id }],
  } as unknown as BootstrapData;
}

function staleBootstrap(): BootstrapData {
  // Snapshot as persisted before the API-created tag existed.
  return {
    user: { id: "user-1", username: "owner", timezone: "UTC" },
    settings: {},
    lists: [],
    tasks: [],
    dailyNotes: [],
    tags: [oldTag],
    taskTags: [],
  } as unknown as BootstrapData;
}

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };
}

function makeClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

describe("useTags live query", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.bootstrap.mockResolvedValue(staleBootstrap());
    mocks.list.mockResolvedValue([oldTag, apiCreatedTag]);
  });

  afterEach(() => {
    cleanup();
  });

  it("surfaces an API-created tag that is absent from bootstrap", async () => {
    const client = makeClient();
    const { result } = renderHook(() => useTags(), {
      wrapper: makeWrapper(client),
    });

    await waitFor(() =>
      expect(result.current.map((tag) => tag.name)).toContain(
        "touch-api-created",
      ),
    );
    expect(mocks.list).toHaveBeenCalled();
  });

  it("falls back to bootstrap tags when the tags query fails (offline)", async () => {
    mocks.list.mockRejectedValue(new TypeError("offline"));
    const client = makeClient();
    const { result } = renderHook(() => useTags(), {
      wrapper: makeWrapper(client),
    });

    await waitFor(() =>
      expect(client.getQueryState(tagsQueryKey)?.status).toBe("error"),
    );
    expect(result.current.map((tag) => tag.name)).toEqual(["Old"]);
  });

  it("create mutation invalidates both the tags query and bootstrap", async () => {
    const serverTags: Tag[] = [oldTag, apiCreatedTag];
    mocks.list.mockImplementation(async () => [...serverTags]);
    const createdTag: Tag = {
      id: "tag-created",
      name: "Created",
      color: null,
      rev: 1,
      openCount: 0,
    };
    mocks.create.mockImplementation(async () => {
      serverTags.push(createdTag);
      return createdTag;
    });

    const client = makeClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const { result } = renderHook(
      () => ({ tags: useTags(), create: useCreateTag() }),
      { wrapper: makeWrapper(client) },
    );

    await waitFor(() =>
      expect(result.current.tags.map((tag) => tag.name)).toContain(
        "touch-api-created",
      ),
    );
    const listCallsBefore = mocks.list.mock.calls.length;
    const bootstrapCallsBefore = mocks.bootstrap.mock.calls.length;

    await act(async () => {
      await result.current.create.mutateAsync({ name: "Created" });
    });

    await waitFor(() =>
      expect(result.current.tags.map((tag) => tag.name)).toContain("Created"),
    );
    expect(mocks.list.mock.calls.length).toBeGreaterThan(listCallsBefore);
    // Bootstrap still invalidated for snapshot consumers (Sidebar, TagPage).
    expect(mocks.bootstrap.mock.calls.length).toBeGreaterThan(
      bootstrapCallsBefore,
    );
    // Tag-keyed task list caches invalidate along with tag metadata.
    expect(
      invalidate.mock.calls.some(
        (call) =>
          Array.isArray((call[0] as { queryKey?: unknown[] })?.queryKey) &&
          JSON.stringify((call[0] as { queryKey?: unknown[] }).queryKey) ===
            JSON.stringify(["tasks"]),
      ),
    ).toBe(true);
  });
});

/**
 * Regression: task membership must not be derived only from the bootstrap
 * snapshot. Bootstrap is persisted and refetch-gated, so a tag assigned on
 * another client stayed invisible to useTaskTags and — worse — the
 * TaskTagsSection toggle rebuilt the PUT set from that stale membership,
 * silently clobbering the other client's assignment. Membership now reads
 * GET /api/tasks/:id/tags (tagApi.forTask) with bootstrap as the offline
 * fallback, and the toggle re-reads fresh membership before its PUT.
 */
describe("useTaskTags live membership", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.bootstrap.mockResolvedValue(staleMembershipBootstrap());
    mocks.list.mockResolvedValue([oldTag, apiCreatedTag]);
    mocks.forTask.mockResolvedValue([oldTag, apiCreatedTag]);
    mocks.setForTask.mockResolvedValue([oldTag, apiCreatedTag]);
  });

  afterEach(() => {
    cleanup();
  });

  it("reflects a cross-client assignment absent from bootstrap membership", async () => {
    const client = makeClient();
    const { result } = renderHook(() => useTaskTags("task-1"), {
      wrapper: makeWrapper(client),
    });

    await waitFor(() =>
      expect(result.current.map((tag) => tag.id)).toEqual([
        oldTag.id,
        apiCreatedTag.id,
      ]),
    );
    expect(mocks.forTask).toHaveBeenCalledWith("task-1");
  });

  it("falls back to bootstrap membership when the task-tags query fails (offline)", async () => {
    mocks.forTask.mockRejectedValue(new TypeError("offline"));
    const client = makeClient();
    const { result } = renderHook(() => useTaskTags("task-1"), {
      wrapper: makeWrapper(client),
    });

    await waitFor(() =>
      expect(client.getQueryState(taskTagsQueryKey("task-1"))?.status).toBe(
        "error",
      ),
    );
    expect(result.current.map((tag) => tag.id)).toEqual([oldTag.id]);
  });

  it("Escape in the New tag input closes only the tag form, not the inspector", async () => {
    const client = makeClient();
    render(<TaskTagsSection task={makeTask({ id: "task-1" })} />, {
      wrapper: makeWrapper(client),
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Old" })).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: /New tag/ }));
    const input = screen.getByPlaceholderText("Tag name");
    expect(input.getAttribute("data-escape-handled")).toBe("true");
    fireEvent.change(input, { target: { value: "urgent" } });

    const onDocumentKeyDown = vi.fn();
    document.addEventListener("keydown", onDocumentKeyDown);
    try {
      expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(false);
    } finally {
      document.removeEventListener("keydown", onDocumentKeyDown);
    }

    expect(onDocumentKeyDown).not.toHaveBeenCalled();
    expect(screen.queryByPlaceholderText("Tag name")).toBeNull();
    expect(screen.getByRole("button", { name: /New tag/ })).toBeTruthy();
  });

  it("toggle PUT includes a tag assigned on another client after render", async () => {
    // Server membership starts as [Old] and this client caches it. Another
    // client then assigns the API-created tag; the cached/rendered selection
    // here does not include it (still inside the 15s stale window).
    let serverMembership: Tag[] = [oldTag];
    mocks.forTask.mockImplementation(async () => [...serverMembership]);

    const client = makeClient();
    render(<TaskTagsSection task={makeTask({ id: "task-1" })} />, {
      wrapper: makeWrapper(client),
    });

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Old" }).getAttribute("aria-pressed"),
      ).toBe("true"),
    );
    expect(
      screen
        .getByRole("button", { name: "touch-api-created" })
        .getAttribute("aria-pressed"),
    ).toBe("false");

    serverMembership = [oldTag, apiCreatedTag];

    // Toggling Old off must PUT the fresh set minus Old — i.e. keep the
    // cross-client tag — not the stale rendered set ([] would clobber it).
    fireEvent.click(screen.getByRole("button", { name: "Old" }));

    await waitFor(() =>
      expect(mocks.setForTask).toHaveBeenCalledWith("task-1", [
        apiCreatedTag.id,
      ]),
    );
    expect(mocks.setForTask).not.toHaveBeenCalledWith("task-1", []);
    // The toggle re-read membership from the server before writing.
    await waitFor(() =>
      expect(mocks.forTask.mock.calls.length).toBeGreaterThan(1),
    );
  });
});
