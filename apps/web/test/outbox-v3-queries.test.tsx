// @vitest-environment jsdom
/**
 * Outbox v3 at the mutation-hook layer: with the browser offline every
 * product mutation below must enqueue its v3 op (with before-snapshots) and
 * apply optimistically, instead of failing with a toast. Settings writes
 * outside the allowlist must still fail and never reach the queue.
 * The outbox module itself is mocked here (enqueue/list/delete/replay);
 * real queue semantics are pinned in outbox.test.ts.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  enqueueOutbox: vi.fn(),
  listOutbox: vi.fn(),
  deleteOutbox: vi.fn(),
  replayOutbox: vi.fn(),
  subtaskCreate: vi.fn(),
  subtaskUpdate: vi.fn(),
  subtaskRemove: vi.fn(),
  tagCreate: vi.fn(),
  tagUpdate: vi.fn(),
  tagRemove: vi.fn(),
  setForTask: vi.fn(),
  listCreate: vi.fn(),
  listUpdate: vi.fn(),
  listRemove: vi.fn(),
  listClearChecked: vi.fn(),
  dailySave: vi.fn(),
  updateSettings: vi.fn(),
  updateTimezone: vi.fn(),
}));

vi.mock("@/lib/outbox", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/outbox")>();
  return {
    ...actual,
    enqueueOutbox: mocks.enqueueOutbox,
    listOutbox: mocks.listOutbox,
    deleteOutbox: mocks.deleteOutbox,
    replayOutbox: mocks.replayOutbox,
  };
});

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    subtaskApi: {
      ...actual.subtaskApi,
      create: mocks.subtaskCreate,
      update: mocks.subtaskUpdate,
      remove: mocks.subtaskRemove,
    },
    tagApi: {
      ...actual.tagApi,
      create: mocks.tagCreate,
      update: mocks.tagUpdate,
      remove: mocks.tagRemove,
      setForTask: mocks.setForTask,
    },
    listApi: {
      ...actual.listApi,
      create: mocks.listCreate,
      update: mocks.listUpdate,
      remove: mocks.listRemove,
      clearChecked: mocks.listClearChecked,
    },
    dailyNotesApi: {
      ...actual.dailyNotesApi,
      save: mocks.dailySave,
    },
    api: { ...actual.api, updateSettings: mocks.updateSettings },
    userApi: { ...actual.userApi, updateTimezone: mocks.updateTimezone },
  };
});

vi.mock("sonner", () => {
  const toast = vi.fn();
  return {
    toast: Object.assign(toast, { success: vi.fn(), error: vi.fn() }),
  };
});

import {
  useClearCheckedList,
  useCreateList,
  useDeleteList,
  useSaveDailyNote,
  useUpdateAccountTimezone,
  useUpdateList,
  useUpdateListNote,
  useUpdateSettings,
} from "@/lib/queries";
import {
  useCreateTag,
  useDeleteTag,
  useSetTaskTags,
  useSubtaskMutations,
  useUpdateTag,
} from "@/lib/product";
import { ApiError } from "@/api";
import {
  invalidateTaskQueries,
  queryClient as singletonClient,
  queryKeys,
} from "@/lib/query";
import { clearUndo, peekUndo, undoLast } from "@/lib/undo";
import { makeTask } from "./helpers.js";

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };
}

const listOne = {
  id: "list-1",
  name: "Launch",
  headerNote: "old note",
  headerNoteCollapsed: false,
  rev: 2,
};

function seedBootstrap(client: QueryClient) {
  client.setQueryData(queryKeys.bootstrap, {
    user: { id: "u1", timezone: "UTC" },
    settings: { theme: "light", defaultRemindTime: "09:00" },
    lists: [{ ...listOne }],
    tasks: [makeTask({ id: "task-1", listId: "list-1", status: "done" })],
    dailyNotes: [{ date: "2026-07-15", content: "old daily", rev: 1 }],
    tags: [
      { id: "tag-1", name: "Work", color: null, rev: 1 },
      { id: "tag-2", name: "Home", color: null, rev: 1 },
    ],
    taskTags: [{ taskId: "task-1", tagId: "tag-1" }],
    cursor: 1,
  });
}

function enqueueCall(index = 0) {
  const call = mocks.enqueueOutbox.mock.calls[index]?.[0] as {
    kind: string;
    entityId: string;
    payload: Record<string, unknown>;
  };
  return call;
}

describe("outbox v3 mutation hooks (offline)", () => {
  beforeEach(() => {
    vi.stubGlobal("navigator", { onLine: false });
    mocks.enqueueOutbox.mockReset().mockImplementation(async (input: {
      kind: string;
      entityId: string;
      payload: Record<string, unknown>;
    }) => ({
      opId: `op-${input.kind}`,
      kind: input.kind,
      entityId: input.entityId,
      payload: input.payload,
      createdAt: "2026-07-15T00:00:00.000Z",
      attempts: 0,
    }));
    mocks.listOutbox.mockReset().mockResolvedValue([]);
    mocks.deleteOutbox.mockReset().mockResolvedValue(undefined);
    mocks.replayOutbox.mockReset().mockResolvedValue({
      replayed: 0,
      remaining: 0,
      conflicts: 0,
    });
    for (const mock of [
      mocks.subtaskCreate,
      mocks.subtaskUpdate,
      mocks.subtaskRemove,
      mocks.tagCreate,
      mocks.tagUpdate,
      mocks.tagRemove,
      mocks.setForTask,
      mocks.listCreate,
      mocks.listUpdate,
      mocks.listRemove,
      mocks.listClearChecked,
      mocks.dailySave,
      mocks.updateSettings,
      mocks.updateTimezone,
    ]) {
      mock.mockReset();
    }
    clearUndo();
    singletonClient.clear();
  });

  afterEach(() => {
    clearUndo();
    singletonClient.clear();
    vi.unstubAllGlobals();
  });

  it("queues a subtask create with a client id and applies it optimistically", async () => {
    const client = new QueryClient();
    seedBootstrap(client);
    client.setQueryData(["subtasks", "task-1"], []);
    const { result } = renderHook(() => useSubtaskMutations("task-1"), {
      wrapper: makeWrapper(client),
    });

    let created: Awaited<ReturnType<typeof result.current.create.mutateAsync>>;
    await act(async () => {
      created = await result.current.create.mutateAsync("Step one");
    });

    expect(mocks.subtaskCreate).not.toHaveBeenCalled();
    const call = enqueueCall();
    expect(call.kind).toBe("subtask.create");
    expect(call.payload).toMatchObject({
      taskId: "task-1",
      subtaskId: call.entityId,
      title: "Step one",
    });
    expect(created!).toMatchObject({ title: "Step one", pendingSync: true });
    expect(
      client.getQueryData<Array<{ title: string }>>(["subtasks", "task-1"]),
    ).toEqual([expect.objectContaining({ title: "Step one" })]);
    expect(peekUndo()).toMatchObject({ label: expect.stringContaining("subtask") });
  });

  it("queues subtask update and delete with before snapshots", async () => {
    const client = new QueryClient();
    seedBootstrap(client);
    const subtask = {
      id: "sub-1",
      taskId: "task-1",
      title: "Step one",
      done: false,
    };
    client.setQueryData(["subtasks", "task-1"], [subtask]);
    const { result } = renderHook(() => useSubtaskMutations("task-1"), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.update.mutateAsync({
        subtask,
        patch: { done: true },
      });
    });
    expect(enqueueCall(0)).toMatchObject({
      kind: "subtask.update",
      entityId: "sub-1",
      payload: {
        taskId: "task-1",
        patch: { done: true },
        before: { title: "Step one", done: false },
      },
    });
    expect(
      client.getQueryData<Array<{ done: boolean }>>(["subtasks", "task-1"])?.[0]
        ?.done,
    ).toBe(true);

    await act(async () => {
      await result.current.remove.mutateAsync(subtask);
    });
    expect(enqueueCall(1)).toMatchObject({
      kind: "subtask.delete",
      entityId: "sub-1",
      payload: { taskId: "task-1", before: subtask },
    });
    expect(client.getQueryData(["subtasks", "task-1"])).toEqual([]);
    expect(mocks.subtaskRemove).not.toHaveBeenCalled();
  });

  it("falls back to the queue on a network TypeError when navigator claims online", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    mocks.subtaskCreate.mockRejectedValue(new TypeError("Failed to fetch"));
    const client = new QueryClient();
    seedBootstrap(client);
    client.setQueryData(["subtasks", "task-1"], []);
    const { result } = renderHook(() => useSubtaskMutations("task-1"), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.create.mutateAsync("Step one");
    });

    expect(mocks.subtaskCreate).toHaveBeenCalledTimes(1);
    expect(enqueueCall()).toMatchObject({ kind: "subtask.create" });
  });

  it("queues tag create/update/delete with client ids and parked revs", async () => {
    const client = new QueryClient();
    seedBootstrap(client);
    client.setQueryData(["tags"], [
      { id: "tag-1", name: "Work", color: null, rev: 3 },
    ]);
    const createHook = renderHook(() => useCreateTag(), {
      wrapper: makeWrapper(client),
    });
    await act(async () => {
      await createHook.result.current.mutateAsync({ name: "Urgent" });
    });
    const createCall = enqueueCall(0);
    expect(createCall.kind).toBe("tag.create");
    expect(createCall.payload).toMatchObject({
      tag: { id: createCall.entityId, name: "Urgent", color: null },
    });
    expect(mocks.tagCreate).not.toHaveBeenCalled();

    const updateHook = renderHook(() => useUpdateTag(), {
      wrapper: makeWrapper(client),
    });
    const tag = { id: "tag-1", name: "Work", color: null, rev: 3 };
    await act(async () => {
      await updateHook.result.current.mutateAsync({
        tag,
        patch: { name: "Work!" },
      });
    });
    expect(enqueueCall(1)).toMatchObject({
      kind: "tag.update",
      entityId: "tag-1",
      payload: {
        rev: 3,
        before: { name: "Work", color: null },
        patch: { name: "Work!" },
      },
    });

    const deleteHook = renderHook(() => useDeleteTag(), {
      wrapper: makeWrapper(client),
    });
    await act(async () => {
      await deleteHook.result.current.mutateAsync(tag);
    });
    expect(enqueueCall(2)).toMatchObject({
      kind: "tag.delete",
      entityId: "tag-1",
      payload: {
        rev: 3,
        before: tag,
        beforeTaskTags: [{ taskId: "task-1", tagId: "tag-1" }],
      },
    });
    expect(mocks.tagRemove).not.toHaveBeenCalled();
  });

  it("queues task-tag membership as a full-set snapshot with before ids", async () => {
    const client = new QueryClient();
    seedBootstrap(client);
    client.setQueryData(["tags"], [
      { id: "tag-1", name: "Work", color: null, rev: 1 },
      { id: "tag-2", name: "Home", color: null, rev: 1 },
    ]);
    client.setQueryData(["task-tags", "task-1"], [
      { id: "tag-1", name: "Work", color: null, rev: 1 },
    ]);
    const { result } = renderHook(() => useSetTaskTags(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync({ taskId: "task-1", tagIds: ["tag-2"] });
    });

    const call = enqueueCall();
    expect(call).toMatchObject({
      kind: "task-tags.set",
      entityId: "task-1",
      payload: { taskId: "task-1", tagIds: ["tag-2"], beforeTagIds: ["tag-1"] },
    });
    expect(mocks.setForTask).not.toHaveBeenCalled();
    expect(
      client
        .getQueryData<Array<{ id: string }>>(["task-tags", "task-1"])!
        .map((tag) => tag.id),
    ).toEqual(["tag-2"]);
  });

  it("updates loaded tag-page task caches when queued tag membership changes", async () => {
    const client = new QueryClient();
    seedBootstrap(client);
    const openTask = makeTask({
      id: "task-1",
      title: "Tagged task",
      status: "open",
      listId: null,
    });
    client.setQueryData(queryKeys.bootstrap, {
      user: { id: "u1", timezone: "UTC" },
      settings: {},
      lists: [],
      tasks: [openTask],
      tags: [
        { id: "tag-1", name: "Work", color: null, rev: 1 },
        { id: "tag-2", name: "Home", color: null, rev: 1 },
      ],
      taskTags: [{ taskId: "task-1", tagId: "tag-1" }],
      cursor: 1,
    });
    client.setQueryData(queryKeys.taskList({ tagId: "tag-1" }), {
      pages: [{ tasks: [openTask], nextCursor: null, hasMore: false, source: "server" }],
      pageParams: [null],
    });
    client.setQueryData(queryKeys.taskList({ tagId: "tag-2" }), {
      pages: [{ tasks: [], nextCursor: null, hasMore: false, source: "server" }],
      pageParams: [null],
    });
    const { result } = renderHook(() => useSetTaskTags(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync({ taskId: "task-1", tagIds: ["tag-2"] });
    });

    const tagOne = client.getQueryData<{
      pages: Array<{ tasks: Array<{ id: string }> }>;
    }>(queryKeys.taskList({ tagId: "tag-1" }));
    const tagTwo = client.getQueryData<{
      pages: Array<{ tasks: Array<{ id: string }> }>;
    }>(queryKeys.taskList({ tagId: "tag-2" }));
    expect(tagOne?.pages[0]?.tasks).toEqual([]);
    expect(tagTwo?.pages[0]?.tasks.map((task) => task.id)).toEqual(["task-1"]);
  });

  it("queues clearing all task tags with a pending undo snapshot", async () => {
    const client = new QueryClient();
    seedBootstrap(client);
    client.setQueryData(["tags"], [
      { id: "tag-1", name: "Work", color: null, rev: 1 },
    ]);
    client.setQueryData(["task-tags", "task-1"], [
      { id: "tag-1", name: "Work", color: null, rev: 1 },
    ]);
    const hook = renderHook(() => useSetTaskTags(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await hook.result.current.mutateAsync({ taskId: "task-1", tagIds: [] });
    });

    expect(enqueueCall()).toMatchObject({
      kind: "task-tags.set",
      entityId: "task-1",
      payload: { taskId: "task-1", tagIds: [], beforeTagIds: ["tag-1"] },
    });
    expect(client.getQueryData(["task-tags", "task-1"])).toEqual([]);
    expect(peekUndo()).toMatchObject({
      label: "tag change",
      queuedOp: {
        kind: "task-tags.set",
        entityId: "task-1",
        payload: { taskId: "task-1", tagIds: ["tag-1"] },
      },
    });
  });

  it("invalidates tag, task-tag, subtask, and attachment caches with task queries", async () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await invalidateTaskQueries(client);
    const keys = invalidate.mock.calls.map(
      (call) => (call[0] as { queryKey?: unknown })?.queryKey,
    );
    expect(keys).toContainEqual(queryKeys.tasks);
    expect(keys).toContainEqual(queryKeys.bootstrap);
    expect(keys).toContainEqual(["tags"]);
    expect(keys).toContainEqual(["task-tags"]);
    expect(keys).toContainEqual(["subtasks"]);
    expect(keys).toContainEqual(["attachments"]);
  });

  it("queues list create/update/delete/clear-checked and patches bootstrap", async () => {
    const client = new QueryClient();
    seedBootstrap(client);

    const createHook = renderHook(() => useCreateList(), {
      wrapper: makeWrapper(client),
    });
    await act(async () => {
      await createHook.result.current.mutateAsync({
        id: "list-2",
        name: "Errands",
      });
    });
    expect(enqueueCall(0)).toMatchObject({
      kind: "list.create",
      entityId: "list-2",
      payload: { id: "list-2", name: "Errands" },
    });
    expect(
      client
        .getQueryData<{ lists: Array<{ id: string }> }>(queryKeys.bootstrap)
        ?.lists.map((list) => list.id),
    ).toContain("list-2");

    const updateHook = renderHook(() => useUpdateList(), {
      wrapper: makeWrapper(client),
    });
    await act(async () => {
      await updateHook.result.current.mutateAsync({
        list: listOne,
        patch: { headerNote: "offline note" },
      });
    });
    expect(enqueueCall(1)).toMatchObject({
      kind: "list.update",
      entityId: "list-1",
      payload: {
        rev: 2,
        patch: { headerNote: "offline note" },
        before: { headerNote: "old note" },
      },
    });

    const clearHook = renderHook(() => useClearCheckedList(), {
      wrapper: makeWrapper(client),
    });
    await act(async () => {
      await clearHook.result.current.mutateAsync(listOne);
    });
    expect(enqueueCall(2)).toMatchObject({
      kind: "list.clear-checked",
      entityId: "list-1",
      payload: {
        rev: 2,
        beforeTasks: [expect.objectContaining({ id: "task-1", status: "done" })],
      },
    });
    // Optimistic clear removes the done task from bootstrap.
    expect(
      client.getQueryData<{ tasks: Array<{ id: string }> }>(queryKeys.bootstrap)
        ?.tasks,
    ).toEqual([]);

    const deleteHook = renderHook(() => useDeleteList(), {
      wrapper: makeWrapper(client),
    });
    await act(async () => {
      await deleteHook.result.current.mutateAsync(listOne);
    });
    expect(enqueueCall(3)).toMatchObject({
      kind: "list.delete",
      entityId: "list-1",
      payload: { rev: 2, before: listOne },
    });
    expect(mocks.listRemove).not.toHaveBeenCalled();
    expect(mocks.listCreate).not.toHaveBeenCalled();
  });

  it("unlinks list tasks to Inbox when a list delete is queued offline", async () => {
    const client = new QueryClient();
    seedBootstrap(client);
    const openTask = makeTask({
      id: "task-open",
      title: "Unfiled after delete",
      listId: "list-1",
      status: "open",
    });
    client.setQueryData(queryKeys.bootstrap, {
      user: { id: "u1", timezone: "UTC" },
      settings: {},
      lists: [{ ...listOne }],
      tasks: [openTask, makeTask({ id: "task-1", listId: "list-1", status: "done" })],
      dailyNotes: [],
      tags: [],
      taskTags: [],
      cursor: 1,
    });
    client.setQueryData(queryKeys.taskList({ listId: "list-1" }), {
      pages: [{ tasks: [openTask], nextCursor: null, hasMore: false, source: "server" }],
      pageParams: [null],
    });
    const inboxKey = queryKeys.taskList({ view: "inbox" });
    client.setQueryData(inboxKey, {
      pages: [{ tasks: [], nextCursor: null, hasMore: false, source: "server" }],
      pageParams: [null],
    });
    const { result } = renderHook(() => useDeleteList(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync(listOne);
    });

    const call = enqueueCall();
    expect(call).toMatchObject({
      kind: "list.delete",
      entityId: "list-1",
    });
    expect(call.payload["beforeTasks"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "task-open", listId: "list-1" }),
        expect.objectContaining({ id: "task-1", listId: "list-1" }),
      ]),
    );
    const bootstrap = client.getQueryData<{
      lists: Array<{ id: string }>;
      tasks: Array<{ id: string; listId: string | null }>;
    }>(queryKeys.bootstrap);
    expect(bootstrap?.lists).toEqual([]);
    expect(
      bootstrap?.tasks.find((task) => task.id === "task-open")?.listId,
    ).toBeNull();
    const inbox = client.getQueryData<{
      pages: Array<{ tasks: Array<{ id: string }> }>;
    }>(inboxKey);
    expect(inbox?.pages[0]?.tasks.map((task) => task.id)).toEqual([
      "task-open",
    ]);
  });

  it("queues the list header-note autosave as list.update (quietly)", async () => {
    const client = new QueryClient();
    seedBootstrap(client);
    const { result } = renderHook(() => useUpdateListNote(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync({
        list: listOne,
        patch: { headerNote: "typed offline", headerNoteCollapsed: false },
      });
    });

    expect(enqueueCall()).toMatchObject({
      kind: "list.update",
      entityId: "list-1",
      payload: {
        rev: 2,
        patch: { headerNote: "typed offline", headerNoteCollapsed: false },
        before: { headerNote: "old note", headerNoteCollapsed: false },
      },
    });
    expect(
      client.getQueryData<{ lists: Array<{ headerNote?: string | null }> }>(
        queryKeys.bootstrap,
      )?.lists[0]?.headerNote,
    ).toBe("typed offline");
    expect(mocks.listUpdate).not.toHaveBeenCalled();
  });

  it("queues the daily scratchpad save with the prior content snapshot", async () => {
    const client = new QueryClient();
    seedBootstrap(client);
    const { result } = renderHook(() => useSaveDailyNote(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync({
        date: "2026-07-15",
        content: "new daily",
      });
    });

    expect(enqueueCall()).toMatchObject({
      kind: "daily-note.put",
      entityId: "2026-07-15",
      payload: {
        date: "2026-07-15",
        content: "new daily",
        beforeContent: "old daily",
      },
    });
    expect(mocks.dailySave).not.toHaveBeenCalled();
    expect(
      client.getQueryData<{
        dailyNotes?: Array<{ date: string; content: string }>;
      }>(queryKeys.bootstrap)?.dailyNotes?.[0]?.content,
    ).toBe("new daily");
  });

  it("queues only allowlisted settings patches offline", async () => {
    const client = new QueryClient();
    seedBootstrap(client);
    const { result } = renderHook(() => useUpdateSettings(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync({ defaultRemindTime: "07:30" });
    });
    expect(enqueueCall(0)).toMatchObject({
      kind: "settings.patch",
      entityId: "settings",
      payload: {
        target: "settings",
        patch: { defaultRemindTime: "07:30" },
      },
    });
    expect(
      client.getQueryData<{ settings?: Record<string, unknown> }>(
        queryKeys.bootstrap,
      )?.settings?.["defaultRemindTime"],
    ).toBe("07:30");
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it("refuses to queue step-up/secret settings keys offline (mixed patches too)", async () => {
    const client = new QueryClient();
    seedBootstrap(client);
    const { result } = renderHook(() => useUpdateSettings(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await expect(
        result.current.mutateAsync({ hermesMode: "on" }),
      ).rejects.toThrow();
    });
    await act(async () => {
      await expect(
        result.current.mutateAsync({
          theme: "dark",
          hermesGatewayUrl: "https://example.invalid",
        }),
      ).rejects.toThrow();
    });
    expect(mocks.enqueueOutbox).not.toHaveBeenCalled();
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it("invalidates task caches after an online account timezone update", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    mocks.updateTimezone.mockResolvedValueOnce({ user: { timezone: "Europe/Paris" } });
    const client = new QueryClient();
    seedBootstrap(client);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const { result } = renderHook(() => useUpdateAccountTimezone(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync("Europe/Paris");
    });

    expect(mocks.updateTimezone).toHaveBeenCalledWith("Europe/Paris");
    expect(
      invalidate.mock.calls.some(
        (call) =>
          JSON.stringify((call[0] as { queryKey?: unknown })?.queryKey) ===
          JSON.stringify(queryKeys.tasks),
      ),
    ).toBe(true);
    expect(
      invalidate.mock.calls.some(
        (call) =>
          JSON.stringify((call[0] as { queryKey?: unknown })?.queryKey) ===
          JSON.stringify(queryKeys.bootstrap),
      ),
    ).toBe(true);
  });

  it("queues the account timezone as settings.patch target me", async () => {
    const client = new QueryClient();
    seedBootstrap(client);
    const { result } = renderHook(() => useUpdateAccountTimezone(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync("Europe/Paris");
    });

    expect(enqueueCall()).toMatchObject({
      kind: "settings.patch",
      entityId: "me",
      payload: { target: "me", patch: { timezone: "Europe/Paris" } },
    });
    expect(
      client.getQueryData<{ user?: { timezone?: string } }>(queryKeys.bootstrap)
        ?.user?.timezone,
    ).toBe("Europe/Paris");
    expect(mocks.updateTimezone).not.toHaveBeenCalled();
  });

  it("sends the cached daily-note rev online and stores the returned rev", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    const client = new QueryClient();
    seedBootstrap(client);
    mocks.dailySave.mockResolvedValue({
      date: "2026-07-15",
      content: "new daily",
      rev: 2,
      updatedAt: "2026-07-15T12:00:00.000Z",
    });
    const { result } = renderHook(() => useSaveDailyNote(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync({
        date: "2026-07-15",
        content: "new daily",
      });
    });

    expect(mocks.dailySave).toHaveBeenCalledWith(
      "2026-07-15",
      "new daily",
      undefined,
      1,
    );
    expect(
      client.getQueryData<{
        dailyNotes?: Array<{ rev: number; content: string }>;
      }>(queryKeys.bootstrap)?.dailyNotes?.[0],
    ).toMatchObject({ content: "new daily", rev: 2 });
  });

  it("routes an online stale daily-note 412 into the outbox conflict flow", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    const client = new QueryClient();
    seedBootstrap(client);
    mocks.dailySave.mockRejectedValueOnce(
      new ApiError(
        412,
        { code: "stale_revision", detail: "Stale revision." },
        "stale",
      ),
    );
    const { result } = renderHook(() => useSaveDailyNote(), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.mutateAsync({
        date: "2026-07-15",
        content: "new daily",
      });
    });

    expect(mocks.dailySave).toHaveBeenCalledWith(
      "2026-07-15",
      "new daily",
      undefined,
      1,
    );
    expect(enqueueCall()).toMatchObject({
      kind: "daily-note.put",
      entityId: "2026-07-15",
      payload: {
        date: "2026-07-15",
        content: "new daily",
        beforeContent: "old daily",
        rev: 1,
      },
    });
    expect(mocks.replayOutbox).toHaveBeenCalled();
    expect(
      client.getQueryData<{
        dailyNotes?: Array<{ rev: number; content: string }>;
      }>(queryKeys.bootstrap)?.dailyNotes?.[0],
    ).toMatchObject({ content: "new daily", rev: 1 });
  });
});

describe("pending-sync undo (outbox v3)", () => {
  beforeEach(() => {
    vi.stubGlobal("navigator", { onLine: false });
    mocks.enqueueOutbox.mockReset().mockImplementation(async (input: {
      kind: string;
      entityId: string;
      payload: Record<string, unknown>;
    }) => ({
      opId: `op-${input.kind}`,
      kind: input.kind,
      entityId: input.entityId,
      payload: input.payload,
      createdAt: "2026-07-15T00:00:00.000Z",
      attempts: 0,
    }));
    mocks.listOutbox.mockReset().mockResolvedValue([]);
    mocks.deleteOutbox.mockReset().mockResolvedValue(undefined);
    mocks.replayOutbox.mockReset().mockResolvedValue({
      replayed: 0,
      remaining: 0,
      conflicts: 0,
    });
    clearUndo();
    singletonClient.clear();
  });

  afterEach(() => {
    clearUndo();
    singletonClient.clear();
    vi.unstubAllGlobals();
  });

  async function offlineSubtaskCreate() {
    const client = new QueryClient();
    seedBootstrap(client);
    client.setQueryData(["subtasks", "task-1"], []);
    const { result } = renderHook(() => useSubtaskMutations("task-1"), {
      wrapper: makeWrapper(client),
    });
    let created: { id: string; title: string };
    await act(async () => {
      created = await result.current.create.mutateAsync("Step one");
    });
    return created!;
  }

  it("cancels the still-queued subtask.create and rolls its cache back", async () => {
    const created = await offlineSubtaskCreate();
    const queuedRecord = {
      opId: "op-subtask.create",
      kind: "subtask.create",
      entityId: created.id,
      payload: { taskId: "task-1", subtaskId: created.id, title: "Step one" },
      createdAt: "2026-07-15T00:00:00.000Z",
      attempts: 0,
    };
    mocks.listOutbox.mockResolvedValue([queuedRecord]);
    singletonClient.setQueryData(["subtasks", "task-1"], [
      { ...created, pendingSync: true },
    ]);
    mocks.enqueueOutbox.mockClear();

    await act(async () => {
      await expect(undoLast()).resolves.toBe(true);
    });

    expect(mocks.deleteOutbox).toHaveBeenCalledWith("op-subtask.create");
    expect(mocks.enqueueOutbox).not.toHaveBeenCalled();
    expect(singletonClient.getQueryData(["subtasks", "task-1"])).toEqual([]);
    expect(peekUndo()).toBeUndefined();
  });

  it("enqueues the inverse subtask.delete when the create already drained", async () => {
    const created = await offlineSubtaskCreate();
    mocks.listOutbox.mockResolvedValue([]);
    singletonClient.setQueryData(["subtasks", "task-1"], [
      { ...created, pendingSync: true },
    ]);
    mocks.enqueueOutbox.mockClear();

    await act(async () => {
      await expect(undoLast()).resolves.toBe(true);
    });

    expect(mocks.enqueueOutbox).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "subtask.delete",
        entityId: created.id,
      }),
    );
    expect(mocks.deleteOutbox).not.toHaveBeenCalled();
    expect(singletonClient.getQueryData(["subtasks", "task-1"])).toEqual([]);
  });

  it("enqueues a daily-note put of the prior content as the undo inverse", async () => {
    const client = new QueryClient();
    seedBootstrap(client);
    const { result } = renderHook(() => useSaveDailyNote(), {
      wrapper: makeWrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({
        date: "2026-07-15",
        content: "offline daily",
      });
    });
    expect(peekUndo()).toMatchObject({
      label: expect.stringContaining("daily note"),
    });

    mocks.listOutbox.mockResolvedValue([]);
    singletonClient.setQueryData(queryKeys.bootstrap, {
      user: { id: "u1", timezone: "UTC" },
      settings: {},
      lists: [],
      tasks: [],
      dailyNotes: [{ date: "2026-07-15", content: "offline daily", rev: 1 }],
      tags: [],
      taskTags: [],
      cursor: 1,
    });
    mocks.enqueueOutbox.mockClear();

    await act(async () => {
      await expect(undoLast()).resolves.toBe(true);
    });

    expect(mocks.enqueueOutbox).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "daily-note.put",
        entityId: "2026-07-15",
        payload: expect.objectContaining({ content: "old daily" }),
      }),
    );
    expect(
      singletonClient.getQueryData<{
        dailyNotes?: Array<{ content: string }>;
      }>(queryKeys.bootstrap)?.dailyNotes?.[0]?.content,
    ).toBe("old daily");
  });
});

describe("product online TypeError fallback", () => {
  beforeEach(() => {
    vi.stubGlobal("navigator", { onLine: true });
    mocks.enqueueOutbox.mockReset().mockImplementation(async (input: {
      kind: string;
      entityId: string;
      payload: Record<string, unknown>;
    }) => ({
      opId: `op-${input.kind}`,
      kind: input.kind,
      entityId: input.entityId,
      payload: input.payload,
      createdAt: "2026-07-15T00:00:00.000Z",
      attempts: 0,
    }));
    mocks.replayOutbox.mockReset().mockResolvedValue({
      replayed: 0,
      remaining: 0,
      conflicts: 0,
    });
    mocks.subtaskCreate.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("kicks an outbox replay after a subtask create queues on TypeError", async () => {
    const client = new QueryClient();
    seedBootstrap(client);
    mocks.subtaskCreate.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { result } = renderHook(() => useSubtaskMutations("task-1"), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current.create.mutateAsync("Step one");
    });

    expect(mocks.enqueueOutbox).toHaveBeenCalledTimes(1);
    expect(mocks.replayOutbox).toHaveBeenCalledTimes(1);
  });
});
