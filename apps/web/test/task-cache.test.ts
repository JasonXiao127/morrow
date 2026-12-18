import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it } from "vitest";
import type { BootstrapData, Task } from "@/api";
import { addDays, dateKey } from "../src/lib/format.js";
import { queryKeys } from "../src/lib/query.js";
import {
  activityIdOf,
  applyQueuedOp,
  getCachedTask,
  mapTaskInCaches,
  removeDoneTasksForList,
  removeTaskFromCaches,
  restoreTaskCaches,
  rollbackQueuedOp,
  snapshotTagMemberships,
  snapshotTaskCaches,
  taskMatchesListKey,
  upsertTaskInCaches,
} from "../src/lib/task-cache.js";
import { makePage, makeTask } from "./helpers.js";

function bootstrap(tasks: Task[]): BootstrapData {
  return { lists: [], tasks, cursor: 10 };
}

function pages(
  client: QueryClient,
  key: readonly unknown[],
): Array<{ tasks: Task[] }> {
  const data = client.getQueryData(key) as
    | { pages: Array<{ tasks: Task[] }> }
    | undefined;
  return data?.pages ?? [];
}

function cachedBootstrap(client: QueryClient): BootstrapData | undefined {
  return client.getQueryData(queryKeys.bootstrap) as BootstrapData | undefined;
}

describe("task cache mutations", () => {
  let client: QueryClient;
  let todayList: readonly unknown[];
  let inboxList: readonly unknown[];

  beforeEach(() => {
    client = new QueryClient();
    todayList = queryKeys.taskList({ view: "today" });
    inboxList = queryKeys.taskList({ view: "inbox" });
  });

  it("updates every paginated copy, the detail, and bootstrap", () => {
    const a = makeTask({
      id: "a",
      title: "Alpha",
      allDay: true,
      dueDate: "2026-07-15",
    });
    const b = makeTask({ id: "b", title: "Beta" });
    client.setQueryData(todayList, {
      pages: [makePage([a, b]), makePage([a], "next")],
      pageParams: [null, "next"],
    });
    client.setQueryData(queryKeys.task("a"), a);
    client.setQueryData(queryKeys.bootstrap, bootstrap([a, b]));

    mapTaskInCaches(client, "a", (task) => ({
      ...task,
      title: "Alpha updated",
      rev: 2,
    }));

    const updatedPages = pages(client, todayList);
    expect(updatedPages[0]?.tasks.map((task) => task.title)).toEqual([
      "Alpha updated",
      "Beta",
    ]);
    expect(updatedPages[1]?.tasks.map((task) => task.title)).toEqual([
      "Alpha updated",
    ]);
    expect(client.getQueryData(queryKeys.task("a"))).toMatchObject({
      title: "Alpha updated",
      rev: 2,
    });
    expect(cachedBootstrap(client)?.tasks.map((task) => task.title)).toEqual([
      "Alpha updated",
      "Beta",
    ]);
  });

  it("removes a task from pages and bootstrap when the updater returns null", () => {
    const a = makeTask({ id: "a", title: "Alpha" });
    const b = makeTask({ id: "b", title: "Beta" });
    client.setQueryData(todayList, {
      pages: [makePage([a, b]), makePage([a])],
      pageParams: [null, "next"],
    });
    client.setQueryData(queryKeys.task("a"), a);
    client.setQueryData(queryKeys.bootstrap, bootstrap([a, b]));

    mapTaskInCaches(client, "a", () => null);

    const remaining = pages(client, todayList);
    expect(remaining).toHaveLength(2);
    expect(remaining[0]?.tasks.map((task) => task.id)).toEqual(["b"]);
    expect(remaining[1]?.tasks).toEqual([]);
    expect(cachedBootstrap(client)?.tasks.map((task) => task.id)).toEqual([
      "b",
    ]);
  });

  it("snapshots and restores the caches for optimistic rollback", () => {
    const a = makeTask({ id: "a", title: "Original" });
    client.setQueryData(todayList, {
      pages: [makePage([a])],
      pageParams: [null],
    });
    client.setQueryData(queryKeys.task("a"), a);
    client.setQueryData(queryKeys.bootstrap, bootstrap([a]));

    const snapshot = snapshotTaskCaches(client);
    expect(snapshot.entries).toHaveLength(3);

    mapTaskInCaches(client, "a", (task) => ({
      ...task,
      title: "Optimistic",
    }));
    expect(cachedBootstrap(client)?.tasks[0]?.title).toBe("Optimistic");

    restoreTaskCaches(client, snapshot);

    expect(pages(client, todayList)[0]?.tasks[0]?.title).toBe("Original");
    expect(client.getQueryData(queryKeys.task("a"))).toMatchObject({
      title: "Original",
    });
    expect(cachedBootstrap(client)?.tasks[0]?.title).toBe("Original");
  });

  it("skips non-task queries in a snapshot and ignores an undefined restore", () => {
    client.setQueryData(queryKeys.session, { user: { id: "me" } });
    client.setQueryData(queryKeys.search, { results: [] });
    client.setQueryData(queryKeys.bootstrap, bootstrap([]));

    const snapshot = snapshotTaskCaches(client);
    expect(snapshot.entries).toEqual([[queryKeys.bootstrap, bootstrap([])]]);

    expect(() => restoreTaskCaches(client, undefined)).not.toThrow();
  });

  it("updates an existing task once instead of duplicating it", () => {
    const a = makeTask({ id: "a", title: "Old" });
    const b = makeTask({ id: "b", title: "Beta" });
    client.setQueryData(todayList, {
      pages: [makePage([a, b])],
      pageParams: [null],
    });
    client.setQueryData(queryKeys.task("a"), a);
    client.setQueryData(queryKeys.bootstrap, bootstrap([a]));

    upsertTaskInCaches(client, { ...a, title: "New", rev: 2 });

    expect(pages(client, todayList)[0]?.tasks).toHaveLength(2);
    expect(pages(client, todayList)[0]?.tasks[0]).toMatchObject({
      id: "a",
      title: "New",
    });
    expect(cachedBootstrap(client)?.tasks).toHaveLength(1);
  });

  it("adds a new task only to matching lists and bootstrap", () => {
    const todayTask = makeTask({
      id: "today-task",
      allDay: true,
      dueDate: dateKey(new Date()),
    });
    client.setQueryData(todayList, {
      pages: [makePage([todayTask])],
      pageParams: [null],
    });
    client.setQueryData(inboxList, {
      pages: [makePage([])],
      pageParams: [null],
    });
    client.setQueryData(queryKeys.bootstrap, bootstrap([todayTask]));

    const inboxTask = makeTask({ id: "inbox-task", title: "Inbox task" });
    upsertTaskInCaches(client, inboxTask);

    expect(pages(client, inboxList)[0]?.tasks.map((task) => task.id)).toEqual([
      "inbox-task",
    ]);
    expect(pages(client, todayList)[0]?.tasks.map((task) => task.id)).toEqual([
      "today-task",
    ]);
    expect(cachedBootstrap(client)?.tasks[0]?.id).toBe("inbox-task");
    expect(cachedBootstrap(client)?.tasks).toHaveLength(2);

    const upcoming = makeTask({
      id: "upcoming-task",
      allDay: true,
      dueDate: dateKey(addDays(new Date(), 2)),
    });
    upsertTaskInCaches(client, upcoming);
    expect(pages(client, todayList)[0]?.tasks).toHaveLength(1);
    expect(pages(client, inboxList)[0]?.tasks).toHaveLength(1);
  });

  it("moves a task between loaded list/view caches when membership changes", () => {
    const today = dateKey(new Date());
    const inboxKey = queryKeys.taskList({ view: "inbox" });
    const listKey = queryKeys.taskList({ listId: "list-1" });
    const todayKey = queryKeys.taskList({ view: "today" });
    const task = makeTask({
      id: "move-me",
      title: "Move me",
      listId: null,
      allDay: false,
      dueAt: null,
      dueDate: null,
    });
    client.setQueryData(inboxKey, {
      pages: [makePage([task])],
      pageParams: [null],
    });
    client.setQueryData(listKey, {
      pages: [makePage([])],
      pageParams: [null],
    });
    client.setQueryData(todayKey, {
      pages: [makePage([])],
      pageParams: [null],
    });
    client.setQueryData(queryKeys.bootstrap, {
      lists: [{ id: "list-1", name: "Work", mode: "tasks" }],
      tasks: [task],
      user: { id: "u1", timezone: "UTC" },
      cursor: 1,
    } as BootstrapData);

    upsertTaskInCaches(client, {
      ...task,
      listId: "list-1",
      allDay: true,
      dueDate: today,
    });

    expect(pages(client, inboxKey)[0]?.tasks).toEqual([]);
    expect(pages(client, listKey)[0]?.tasks.map((entry) => entry.id)).toEqual([
      "move-me",
    ]);
    expect(pages(client, todayKey)[0]?.tasks.map((entry) => entry.id)).toEqual([
      "move-me",
    ]);
    expect(cachedBootstrap(client)?.tasks[0]).toMatchObject({
      id: "move-me",
      listId: "list-1",
      dueDate: today,
    });
  });

  it("removes cleared checked tasks from cached detail queries too", () => {
    const doneTask = makeTask({
      id: "done-detail",
      title: "Checked",
      listId: "list-1",
      status: "done",
      completedAt: "2026-12-01T10:00:00.000Z",
    });
    client.setQueryData(todayList, {
      pages: [makePage([doneTask])],
      pageParams: [null],
    });
    client.setQueryData(queryKeys.task("done-detail"), doneTask);
    client.setQueryData(queryKeys.bootstrap, {
      ...bootstrap([doneTask]),
      lists: [{ id: "list-1", name: "Checklist" }],
    });

    removeDoneTasksForList(client, "list-1");

    expect(cachedBootstrap(client)?.tasks).toEqual([]);
    expect(client.getQueryData(queryKeys.task("done-detail"))).toBeUndefined();
    expect(
      client
        .getQueryCache()
        .find({ queryKey: queryKeys.task("done-detail"), exact: true }),
    ).toBeUndefined();
  });

  it("rolls back a queued list delete by restoring its tasks to the list", () => {
    const task = makeTask({ id: "list-task", listId: "list-1" });
    const list = { id: "list-1", name: "Work", rev: 1 };
    client.setQueryData(queryKeys.task("list-task"), task);
    client.setQueryData(queryKeys.bootstrap, {
      ...bootstrap([task]),
      lists: [list],
    });
    applyQueuedOp(client, {
      kind: "list.delete",
      entityId: "list-1",
      payload: { rev: 1, before: list, beforeTasks: [task] },
    });
    expect(cachedBootstrap(client)?.tasks[0]?.listId).toBeNull();
    expect(cachedBootstrap(client)?.lists).toEqual([]);

    rollbackQueuedOp(client, {
      kind: "list.delete",
      entityId: "list-1",
      payload: { rev: 1, before: list, beforeTasks: [task] },
    });
    expect(cachedBootstrap(client)?.tasks[0]?.listId).toBe("list-1");
    expect(cachedBootstrap(client)?.lists.map((entry) => entry.id)).toEqual([
      "list-1",
    ]);
  });

  it("removes a task and its detail query entry", () => {
    const a = makeTask({ id: "a" });
    client.setQueryData(todayList, {
      pages: [makePage([a])],
      pageParams: [null],
    });
    client.setQueryData(queryKeys.task("a"), a);
    client.setQueryData(queryKeys.bootstrap, bootstrap([a]));

    removeTaskFromCaches(client, "a");

    expect(pages(client, todayList)[0]?.tasks).toEqual([]);
    expect(cachedBootstrap(client)?.tasks).toEqual([]);
    expect(
      client
        .getQueryCache()
        .find({ queryKey: queryKeys.task("a"), exact: true }),
    ).toBeUndefined();
  });
});

describe("task cache lookups and list matching", () => {
  let client: QueryClient;

  beforeEach(() => {
    client = new QueryClient();
  });

  it("prefers detail, then paginated lists, then bootstrap", () => {
    const listTask = makeTask({ id: "a", title: "From list" });
    const bootstrapTask = makeTask({ id: "a", title: "From bootstrap" });
    client.setQueryData(queryKeys.taskList({ view: "inbox" }), {
      pages: [makePage([listTask])],
      pageParams: [null],
    });
    client.setQueryData(queryKeys.bootstrap, bootstrap([bootstrapTask]));

    expect(getCachedTask(client, "a")?.title).toBe("From list");

    client.setQueryData(
      queryKeys.task("a"),
      makeTask({ id: "a", title: "From detail" }),
    );
    expect(getCachedTask(client, "a")?.title).toBe("From detail");

    client.removeQueries({ queryKey: queryKeys.tasks });
    expect(getCachedTask(client, "a")?.title).toBe("From bootstrap");
    expect(getCachedTask(client, "missing")).toBeUndefined();
  });

  it("matches list-id, today, upcoming, inbox, and default views", () => {
    const today = dateKey(new Date());
    const tomorrow = dateKey(addDays(new Date(), 1));

    const listTask = makeTask({ id: "l", listId: "list-1" });
    expect(taskMatchesListKey(listTask, { listId: "list-1" })).toBe(true);
    expect(taskMatchesListKey(listTask, { listId: "list-2" })).toBe(false);

    const todayTask = makeTask({
      id: "today",
      allDay: true,
      dueDate: today,
    });
    const tomorrowTask = makeTask({
      id: "tomorrow",
      allDay: true,
      dueDate: tomorrow,
    });
    expect(taskMatchesListKey(todayTask, { view: "today" })).toBe(true);
    expect(taskMatchesListKey(tomorrowTask, { view: "today" })).toBe(false);
    expect(taskMatchesListKey(todayTask, { view: "upcoming" })).toBe(false);
    expect(taskMatchesListKey(tomorrowTask, { view: "upcoming" })).toBe(true);

    const inboxTask = makeTask({ id: "inbox" });
    expect(taskMatchesListKey(inboxTask, { view: "inbox" })).toBe(true);
    expect(taskMatchesListKey(todayTask, { view: "inbox" })).toBe(false);
    expect(taskMatchesListKey(inboxTask, {})).toBe(true);
  });

  it("excludes a list-assigned undated task from the inbox view", () => {
    // Inbox is unfiled AND undated: a task that belongs to a list is not
    // inbox work even when it has no day, and a dated unfiled task is not
    // inbox work either. Only the combination qualifies.
    const listAssignedUndated = makeTask({
      id: "listed-undated",
      listId: "list-1",
    });
    expect(taskMatchesListKey(listAssignedUndated, { view: "inbox" })).toBe(
      false,
    );
    expect(
      taskMatchesListKey(listAssignedUndated, { listId: "list-1" }),
    ).toBe(true);

    const unfiledUndated = makeTask({ id: "unfiled-undated", listId: null });
    expect(taskMatchesListKey(unfiledUndated, { view: "inbox" })).toBe(true);
  });

  it("does not upsert a list-assigned undated task into the inbox cache, but does into its list cache", () => {
    const inboxList = queryKeys.taskList({ view: "inbox" });
    const listKey = queryKeys.taskList({ listId: "list-1" });
    client.setQueryData(inboxList, {
      pages: [makePage([])],
      pageParams: [null],
    });
    client.setQueryData(listKey, {
      pages: [makePage([])],
      pageParams: [null],
    });
    client.setQueryData(queryKeys.bootstrap, bootstrap([]));

    const listed = makeTask({
      id: "listed-undated-upsert",
      title: "Filed but undated",
      listId: "list-1",
    });
    upsertTaskInCaches(client, listed);

    expect(pages(client, inboxList)[0]?.tasks).toEqual([]);
    expect(pages(client, listKey)[0]?.tasks.map((task) => task.id)).toEqual([
      "listed-undated-upsert",
    ]);
    expect(cachedBootstrap(client)?.tasks.map((task) => task.id)).toEqual([
      "listed-undated-upsert",
    ]);
  });

  it("keeps done tasks out of a view that excludes them", () => {
    const today = dateKey(new Date());
    const doneToday = makeTask({
      id: "done-today",
      allDay: true,
      dueDate: today,
      status: "done",
    });
    // The cache used to accept a completed task into the today view even
    // though the query had asked for open tasks only.
    expect(taskMatchesListKey(doneToday, { view: "today" })).toBe(false);
    expect(
      taskMatchesListKey(doneToday, { view: "today", includeDone: true }),
    ).toBe(true);
  });

  it("keeps tag-scoped list caches membership-aware", () => {
    const tagList = queryKeys.taskList({ tagId: "tag-a" });
    const tagBList = queryKeys.taskList({ tagId: "tag-b" });
    const tagged = makeTask({ id: "tagged", title: "Tagged" });
    const untagged = makeTask({ id: "untagged", title: "Untagged" });
    client.setQueryData(queryKeys.bootstrap, {
      ...bootstrap([tagged, untagged]),
      tags: [
        { id: "tag-a", name: "A" },
        { id: "tag-b", name: "B" },
      ],
      taskTags: [{ taskId: "tagged", tagId: "tag-a" }],
    } as BootstrapData);
    client.setQueryData(tagList, {
      pages: [makePage([tagged])],
      pageParams: [null],
    });
    client.setQueryData(tagBList, {
      pages: [makePage([])],
      pageParams: [null],
    });

    expect(
      taskMatchesListKey(tagged, { tagId: "tag-a" }, undefined, new Set(["tag-a"])),
    ).toBe(true);
    expect(
      taskMatchesListKey(untagged, { tagId: "tag-a" }, undefined, new Set(["tag-b"])),
    ).toBe(false);
    expect(taskMatchesListKey(untagged, { tagId: "tag-a" })).toBe(false);

    // Upserting an unrelated task (e.g. detail GET or create) must not leak
    // it into loaded tag pages.
    upsertTaskInCaches(client, makeTask({ id: "new-untagged", title: "New" }));
    expect(pages(client, tagList)[0]?.tasks.map((task) => task.id)).toEqual([
      "tagged",
    ]);
    expect(pages(client, tagBList)[0]?.tasks).toEqual([]);

    // A task carrying tag-b is added only to tag-b's loaded list.
    upsertTaskInCaches(
      client,
      makeTask({ id: "tagged-b", title: "Tagged B" }),
    );
    client.setQueryData(queryKeys.bootstrap, {
      ...cachedBootstrap(client)!,
      taskTags: [
        ...(cachedBootstrap(client)?.taskTags ?? []),
        { taskId: "tagged-b", tagId: "tag-b" },
      ],
    });
    upsertTaskInCaches(
      client,
      makeTask({ id: "tagged-b", title: "Tagged B updated" }),
    );
    expect(pages(client, tagBList)[0]?.tasks.map((task) => task.id)).toEqual([
      "tagged-b",
    ]);
    expect(pages(client, tagList)[0]?.tasks.map((task) => task.id)).toEqual([
      "tagged",
    ]);
  });

  it("returns only usable activity ids", () => {
    expect(activityIdOf(makeTask({ activityId: "activity-1" }))).toBe(
      "activity-1",
    );
    expect(activityIdOf(makeTask({ activityId: 9 }))).toBe(9);
    expect(activityIdOf(makeTask({ activityId: "   " }))).toBeNull();
    expect(activityIdOf(makeTask({ activityId: null }))).toBeNull();
    expect(activityIdOf(makeTask({ activityId: Number.NaN }))).toBeNull();
    expect(activityIdOf(undefined)).toBeNull();
  });
});

describe("outbox-v3 queued-op cache apply and rollback", () => {
  const tagWork = { id: "tag-work", name: "Work", color: null, rev: 1 };
  const tagHome = { id: "tag-home", name: "Home", color: "blue", rev: 2 };

  function seedClient(client: QueryClient) {
    client.setQueryData(["subtasks", "task-1"], [
      { id: "sub-1", taskId: "task-1", title: "Step one", done: false },
    ]);
    client.setQueryData(["tags"], [tagWork, tagHome]);
    client.setQueryData(["task-tags", "task-1"], [tagWork]);
    client.setQueryData(queryKeys.bootstrap, {
      user: { id: "u1", timezone: "UTC" },
      settings: { theme: "light" },
      lists: [
        { id: "list-1", name: "Launch", headerNote: "old note", rev: 3 },
      ],
      tasks: [],
      dailyNotes: [{ date: "2026-07-15", content: "old daily", rev: 1 }],
      tags: [tagWork, tagHome],
      taskTags: [{ taskId: "task-1", tagId: "tag-work" }],
      cursor: 1,
    } satisfies BootstrapData);
  }

  function bootstrapOf(client: QueryClient): BootstrapData {
    return client.getQueryData<BootstrapData>(queryKeys.bootstrap)!;
  }

  it("snapshots subtask/tag caches so failed optimistic writes roll back", () => {
    const client = new QueryClient();
    seedClient(client);
    const snapshot = snapshotTaskCaches(client);
    expect(snapshot.entries.map(([key]) => key[0])).toContain("subtasks");
    expect(snapshot.entries.map(([key]) => key[0])).toContain("tags");
    expect(snapshot.entries.map(([key]) => key[0])).toContain("task-tags");

    client.setQueryData(["subtasks", "task-1"], []);
    client.setQueryData(["tags"], []);
    restoreTaskCaches(client, snapshot);

    expect(
      client.getQueryData<Array<{ id: string }>>(["subtasks", "task-1"]),
    ).toHaveLength(1);
    expect(client.getQueryData<Array<{ id: string }>>(["tags"])).toHaveLength(2);
  });

  it("applies subtask/tag/list/daily/settings ops optimistically with pendingSync", () => {
    const client = new QueryClient();
    seedClient(client);

    applyQueuedOp(client, {
      kind: "subtask.create",
      entityId: "sub-2",
      payload: {
        taskId: "task-1",
        subtask: { id: "sub-2", taskId: "task-1", title: "Step two", done: false },
      },
    });
    applyQueuedOp(client, {
      kind: "tag.create",
      entityId: "tag-new",
      payload: { tag: { id: "tag-new", name: "New", color: null } },
    });
    applyQueuedOp(client, {
      kind: "task-tags.set",
      entityId: "task-1",
      payload: { taskId: "task-1", tags: [tagHome] },
    });
    applyQueuedOp(client, {
      kind: "list.create",
      entityId: "list-2",
      payload: { list: { id: "list-2", name: "Errands" } },
    });
    applyQueuedOp(client, {
      kind: "daily-note.put",
      entityId: "2026-07-15",
      payload: { date: "2026-07-15", content: "fresh daily" },
    });
    applyQueuedOp(client, {
      kind: "settings.patch",
      entityId: "me",
      payload: { target: "me", patch: { timezone: "Europe/Paris" } },
    });

    const subtasks = client.getQueryData<Array<Record<string, unknown>>>([
      "subtasks",
      "task-1",
    ])!;
    expect(subtasks[1]).toMatchObject({ id: "sub-2", pendingSync: true });
    expect(client.getQueryData<Array<{ id: string }>>(["tags"])!.map((t) => t.id))
      .toContain("tag-new");
    expect(
      client
        .getQueryData<Array<{ id: string }>>(["task-tags", "task-1"])!
        .map((t) => t.id),
    ).toEqual(["tag-home"]);
    expect(bootstrapOf(client).lists.map((list) => list.id)).toEqual([
      "list-1",
      "list-2",
    ]);
    expect(
      bootstrapOf(client).dailyNotes?.find((n) => n.date === "2026-07-15")
        ?.content,
    ).toBe("fresh daily");
    expect(bootstrapOf(client).user?.timezone).toBe("Europe/Paris");
  });

  it("hides a queued future recurring completion from open views and restores it on rollback", () => {
    const client = new QueryClient();
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const task = makeTask({
      id: "future-complete",
      title: "Future occurrence",
      rrule: "FREQ=DAILY",
      dueAt: future,
      nextOccurrenceAt: future,
      completedAt: null,
    });
    const upcomingKey = queryKeys.taskList({ view: "upcoming" });
    client.setQueryData(queryKeys.bootstrap, {
      ...bootstrap([task]),
      user: { id: "u1", timezone: "UTC" },
    } as BootstrapData);
    client.setQueryData(upcomingKey, {
      pages: [makePage([task])],
      pageParams: [null],
    });

    const record = {
      kind: "complete",
      entityId: "future-complete",
      payload: {
        occurrenceKey: future,
        before: { status: "open", completedAt: null },
      },
    };
    applyQueuedOp(client, record);
    expect(pages(client, upcomingKey)[0]?.tasks).toEqual([]);
    expect(getCachedTask(client, "future-complete")?.completedOccurrenceKey).toBe(
      future,
    );
    expect(
      taskMatchesListKey(
        getCachedTask(client, "future-complete")!,
        { view: "upcoming" },
        "UTC",
      ),
    ).toBe(false);

    rollbackQueuedOp(client, record);
    const restored = getCachedTask(client, "future-complete");
    expect(restored?.completedOccurrenceKey).toBeNull();
    expect(restored?.completedAt).toBeNull();
    expect(pages(client, upcomingKey)[0]?.tasks.map((entry) => entry.id)).toEqual(
      ["future-complete"],
    );
  });

  it("rolls back queued complete and snooze snapshots", () => {
    const client = new QueryClient();
    const task = makeTask({
      id: "task-1",
      title: "Rollback",
      status: "open",
      completedAt: null,
      snoozedUntil: "2026-07-15T08:00:00.000Z",
    });
    client.setQueryData(queryKeys.bootstrap, bootstrap([task]));

    applyQueuedOp(client, {
      kind: "complete",
      entityId: "task-1",
      payload: { before: { status: "open", completedAt: null } },
    });
    expect(getCachedTask(client, "task-1")?.status).toBe("done");
    rollbackQueuedOp(client, {
      kind: "complete",
      entityId: "task-1",
      payload: { before: { status: "open", completedAt: null } },
    });
    expect(getCachedTask(client, "task-1")).toMatchObject({
      status: "open",
      completedAt: null,
    });
    expect(getCachedTask(client, "task-1")?.pendingSync).toBeUndefined();

    applyQueuedOp(client, {
      kind: "snooze",
      entityId: "task-1",
      payload: { until: "2026-07-16T09:00:00.000Z" },
    });
    expect(getCachedTask(client, "task-1")?.snoozedUntil).toBe(
      "2026-07-16T09:00:00.000Z",
    );
    rollbackQueuedOp(client, {
      kind: "snooze",
      entityId: "task-1",
      payload: { before: { snoozedUntil: "2026-07-15T08:00:00.000Z" } },
    });
    expect(getCachedTask(client, "task-1")?.snoozedUntil).toBe(
      "2026-07-15T08:00:00.000Z",
    );
  });

  it("restores cleared checked tasks and deleted tag memberships on discard", () => {
    const client = new QueryClient();
    seedClient(client);
    const doneTask = makeTask({
      id: "done-1",
      title: "Checked item",
      listId: "list-1",
      status: "done",
      completedAt: "2026-07-15T10:00:00.000Z",
    });
    const listKey = queryKeys.taskList({
      listId: "list-1",
      includeDone: true,
    });
    client.setQueryData(queryKeys.bootstrap, {
      ...bootstrapOf(client),
      tasks: [doneTask],
    });
    client.setQueryData(listKey, {
      pages: [makePage([doneTask])],
      pageParams: [null],
    });

    applyQueuedOp(client, {
      kind: "list.clear-checked",
      entityId: "list-1",
      payload: { rev: 1 },
    });
    expect(bootstrapOf(client).tasks).toEqual([]);
    expect(pages(client, listKey)[0]?.tasks).toEqual([]);
    rollbackQueuedOp(client, {
      kind: "list.clear-checked",
      entityId: "list-1",
      payload: { beforeTasks: [doneTask] },
    });
    expect(bootstrapOf(client).tasks.map((entry) => entry.id)).toContain(
      "done-1",
    );
    expect(pages(client, listKey)[0]?.tasks.map((entry) => entry.id)).toContain(
      "done-1",
    );

    const memberships = snapshotTagMemberships(client, "tag-work");
    expect(memberships).toEqual([{ taskId: "task-1", tagId: "tag-work" }]);
    applyQueuedOp(client, {
      kind: "tag.delete",
      entityId: "tag-work",
      payload: { rev: 1, before: tagWork, beforeTaskTags: memberships },
    });
    expect(
      client
        .getQueryData<Array<{ id: string }>>(["task-tags", "task-1"])!
        .map((tag) => tag.id),
    ).toEqual([]);
    expect(bootstrapOf(client).taskTags).toEqual([]);
    expect(
      bootstrapOf(client).tags?.some((tag) => tag.id === "tag-work"),
    ).toBe(false);
    rollbackQueuedOp(client, {
      kind: "tag.delete",
      entityId: "tag-work",
      payload: {
        rev: 1,
        before: tagWork,
        beforeTaskTags: memberships,
      },
    });
    expect(
      client
        .getQueryData<Array<{ id: string }>>(["task-tags", "task-1"])!
        .map((tag) => tag.id),
    ).toEqual(["tag-work"]);
    expect(
      bootstrapOf(client).tags?.some((tag) => tag.id === "tag-work"),
    ).toBe(true);
    expect(bootstrapOf(client).taskTags).toEqual([
      { taskId: "task-1", tagId: "tag-work" },
    ]);
  });

  it("rolls back each kind from its before snapshot on discard", () => {
    const client = new QueryClient();
    seedClient(client);

    // subtask.create discard removes the optimistic row.
    applyQueuedOp(client, {
      kind: "subtask.create",
      entityId: "sub-2",
      payload: {
        taskId: "task-1",
        subtask: { id: "sub-2", taskId: "task-1", title: "Step two", done: false },
      },
    });
    rollbackQueuedOp(client, {
      kind: "subtask.create",
      entityId: "sub-2",
      payload: { taskId: "task-1" },
    });
    expect(
      client.getQueryData<Array<{ id: string }>>(["subtasks", "task-1"]),
    ).toEqual([{ id: "sub-1", taskId: "task-1", title: "Step one", done: false }]);

    // subtask.delete discard re-inserts the before row.
    client.setQueryData(["subtasks", "task-1"], []);
    rollbackQueuedOp(client, {
      kind: "subtask.delete",
      entityId: "sub-1",
      payload: {
        taskId: "task-1",
        before: { id: "sub-1", taskId: "task-1", title: "Step one", done: false },
      },
    });
    expect(
      client.getQueryData<Array<{ title: string }>>(["subtasks", "task-1"]),
    ).toEqual([{ id: "sub-1", taskId: "task-1", title: "Step one", done: false }]);

    // tag.update discard restores name/color.
    applyQueuedOp(client, {
      kind: "tag.update",
      entityId: "tag-work",
      payload: { patch: { name: "Renamed" } },
    });
    rollbackQueuedOp(client, {
      kind: "tag.update",
      entityId: "tag-work",
      payload: { before: { name: "Work", color: null } },
    });
    expect(
      client
        .getQueryData<Array<{ id: string; name: string }>>(["tags"])!
        .find((tag) => tag.id === "tag-work")?.name,
    ).toBe("Work");

    // task-tags.set discard restores the previous membership.
    applyQueuedOp(client, {
      kind: "task-tags.set",
      entityId: "task-1",
      payload: { taskId: "task-1", tags: [tagHome] },
    });
    rollbackQueuedOp(client, {
      kind: "task-tags.set",
      entityId: "task-1",
      payload: { taskId: "task-1", beforeTags: [tagWork] },
    });
    expect(
      client
        .getQueryData<Array<{ id: string }>>(["task-tags", "task-1"])!
        .map((tag) => tag.id),
    ).toEqual(["tag-work"]);

    // list.update discard restores the parked fields.
    applyQueuedOp(client, {
      kind: "list.update",
      entityId: "list-1",
      payload: { patch: { headerNote: "offline note" } },
    });
    rollbackQueuedOp(client, {
      kind: "list.update",
      entityId: "list-1",
      payload: { before: { headerNote: "old note" } },
    });
    expect(bootstrapOf(client).lists[0]?.headerNote).toBe("old note");

    // daily-note discard restores prior content; settings discard restores.
    applyQueuedOp(client, {
      kind: "daily-note.put",
      entityId: "2026-07-15",
      payload: { date: "2026-07-15", content: "changed" },
    });
    rollbackQueuedOp(client, {
      kind: "daily-note.put",
      entityId: "2026-07-15",
      payload: { date: "2026-07-15", beforeContent: "old daily" },
    });
    expect(
      bootstrapOf(client).dailyNotes?.find((n) => n.date === "2026-07-15")
        ?.content,
    ).toBe("old daily");

    applyQueuedOp(client, {
      kind: "settings.patch",
      entityId: "settings",
      payload: { target: "settings", patch: { theme: "dark" } },
    });
    rollbackQueuedOp(client, {
      kind: "settings.patch",
      entityId: "settings",
      payload: { target: "settings", before: { theme: "light" } },
    });
    expect(bootstrapOf(client).settings?.theme).toBe("light");
  });
});
