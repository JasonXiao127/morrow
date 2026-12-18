import type { InfiniteData, QueryClient, QueryKey } from "@tanstack/react-query";
import type {
  BootstrapData,
  Subtask,
  Tag,
  Task,
  TaskList,
  TaskPage,
} from "@/api";
import {
  isCompletedRecurringOccurrence,
  isOpenTask,
  taskDayKey,
  taskOccurrenceKey,
  todayKeyInZone,
} from "./format";
import { queryKeys, type TaskListKey } from "./query";

/**
 * Helpers that keep every cached representation of a task consistent:
 * paginated view lists, the single-task detail query, and bootstrap (used for
 * sidebar counts, list counts, and the Today "completed" group).
 */

interface TaskPages extends InfiniteData<TaskPage, unknown> {}

export interface TaskCacheSnapshot {
  entries: Array<[QueryKey, unknown]>;
}

function isTaskPages(value: unknown): value is TaskPages {
  if (!value || typeof value !== "object") return false;
  const candidate = value as { pages?: unknown };
  return Array.isArray(candidate.pages);
}

function isBootstrap(value: unknown): value is BootstrapData {
  if (!value || typeof value !== "object") return false;
  return Array.isArray((value as BootstrapData).tasks);
}

export function taskCacheQueries(client: QueryClient) {
  return client
    .getQueryCache()
    .getAll()
    .filter((query) => {
      const key = query.queryKey;
      return key[0] === queryKeys.tasks[0];
    });
}

/** Query-key heads owned by the product (subtask/tag) caches (outbox v3). */
function isProductCacheKey(key: QueryKey): boolean {
  return key[0] === "subtasks" || key[0] === "tags" || key[0] === "task-tags";
}

export function snapshotTaskCaches(client: QueryClient): TaskCacheSnapshot {
  const entries: Array<[QueryKey, unknown]> = [];
  for (const query of taskCacheQueries(client)) {
    entries.push([query.queryKey, query.state.data]);
  }
  // Outbox-v3 optimistic patches also touch the subtask/tag/task-tag caches;
  // snapshot them alongside so a failed mutation rolls every representation
  // back, not only task/bootstrap copies.
  for (const query of client.getQueryCache().getAll()) {
    if (isProductCacheKey(query.queryKey)) {
      entries.push([query.queryKey, query.state.data]);
    }
  }
  const bootstrap = client.getQueryData<BootstrapData>(queryKeys.bootstrap);
  if (bootstrap) entries.push([queryKeys.bootstrap, bootstrap]);
  return { entries };
}

export function restoreTaskCaches(
  client: QueryClient,
  snapshot: TaskCacheSnapshot | undefined,
): void {
  if (!snapshot) return;
  for (const [key, data] of snapshot.entries) {
    client.setQueryData(key, data);
  }
}


/** Cached tag membership for one task, or null when no source is cached. */
function taskTagIdsFor(
  client: QueryClient,
  taskId: string,
): Set<string> | null {
  const query = client
    .getQueryCache()
    .find({ queryKey: ["task-tags", taskId], exact: true });
  const data = query?.state.data;
  if (Array.isArray(data)) {
    const ids = new Set<string>();
    for (const tag of data) {
      const id = asRecord(tag)?.["id"];
      if (typeof id === "string" && id !== "") ids.add(id);
    }
    return ids;
  }
  const bootstrap = client.getQueryData<BootstrapData>(queryKeys.bootstrap);
  if (bootstrap && Array.isArray(bootstrap.taskTags)) {
    return new Set(
      bootstrap.taskTags
        .filter((entry) => entry.taskId === taskId)
        .map((entry) => entry.tagId),
    );
  }
  return null;
}

/** Keep tag-keyed list caches in sync with one task's live membership. */
function syncTagListCachesForTask(client: QueryClient, taskId: string): void {
  const task = getCachedTask(client, taskId);
  const tagIds = taskTagIdsFor(client, taskId) ?? new Set<string>();
  const bootstrap = client.getQueryData<BootstrapData>(queryKeys.bootstrap);
  const zone = bootstrap?.user?.timezone ?? undefined;
  for (const query of taskCacheQueries(client)) {
    const key = query.queryKey;
    if (key[1] !== "list") continue;
    const params = key[2] as TaskListKey | undefined;
    if (!params?.tagId) continue;
    const data = query.state.data;
    if (!isTaskPages(data)) continue;
    if (!tagIds.has(params.tagId)) {
      const present = data.pages.some((page) =>
        page.tasks.some((candidate) => candidate.id === taskId),
      );
      if (!present) continue;
      client.setQueryData(key, {
        ...data,
        pages: data.pages.map((page) => ({
          ...page,
          tasks: page.tasks.filter((candidate) => candidate.id !== taskId),
        })),
      });
      continue;
    }
    if (!task) continue;
    if (!taskMatchesListKey(task, params, zone, tagIds)) continue;
    const exists = data.pages.some((page) =>
      page.tasks.some((candidate) => candidate.id === taskId),
    );
    if (exists) continue;
    const [first, ...rest] = data.pages;
    if (!first) continue;
    client.setQueryData(key, {
      ...data,
      pages: [{ ...first, tasks: [task, ...first.tasks] }, ...rest],
    });
  }
}

function patchPagesWithMembership(
  data: TaskPages,
  id: string,
  updater: (task: Task) => Task | null,
  params: TaskListKey | undefined,
  timeZone: string | undefined,
  tagIds: ReadonlySet<string> | null,
  onTransition: (before: Task, after: Task | null) => void,
): TaskPages {
  let changed = false;
  const pages = data.pages.map((page) => {
    let pageChanged = false;
    const tasks: Task[] = [];
    for (const task of page.tasks) {
      if (task.id !== id) {
        tasks.push(task);
        continue;
      }
      const next = updater(task);
      onTransition(task, next);
      pageChanged = true;
      if (!next) continue;
      // A list/view cache only keeps tasks whose membership still matches
      // its key. Leaving a task in a losing list/day view after a move or
      // reschedule makes offline views show impossible duplicates.
      if (
        params &&
        taskMatchesListKey(task, params, timeZone, tagIds) &&
        !taskMatchesListKey(next, params, timeZone, tagIds)
      ) {
        continue;
      }
      tasks.push(next);
    }
    if (!pageChanged) return page;
    changed = true;
    return { ...page, tasks };
  });
  return changed ? { ...data, pages } : data;
}

/** Apply a local edit to every cached copy of one task. */
export function mapTaskInCaches(
  client: QueryClient,
  id: string,
  updater: (task: Task) => Task | null,
): void {
  const bootstrap = client.getQueryData<BootstrapData>(queryKeys.bootstrap);
  const zone = bootstrap?.user?.timezone ?? undefined;
  const tagIds = taskTagIdsFor(client, id);
  let transition: { before: Task; after: Task | null } | null = null;
  const recordTransition = (before: Task, after: Task | null): void => {
    if (!transition) transition = { before, after };
  };
  for (const query of taskCacheQueries(client)) {
    const key = query.queryKey;
    if (key[1] === "detail") {
      const task = query.state.data as Task | undefined;
      if (task?.id === id) {
        const next = updater(task);
        recordTransition(task, next);
        client.setQueryData(key, next ?? undefined);
      }
      continue;
    }
    if (key[1] === "list") {
      const data = query.state.data;
      if (isTaskPages(data)) {
        const params = key[2] as TaskListKey | undefined;
        client.setQueryData(
          key,
          patchPagesWithMembership(
            data,
            id,
            updater,
            params,
            zone,
            tagIds,
            recordTransition,
          ),
        );
      }
    }
  }

  if (bootstrap) {
    let changed = false;
    const tasks: Task[] = [];
    for (const task of bootstrap.tasks) {
      if (task.id !== id) {
        tasks.push(task);
        continue;
      }
      const next = updater(task);
      recordTransition(task, next);
      changed = true;
      if (next) tasks.push(next);
    }
    if (changed) client.setQueryData(queryKeys.bootstrap, { ...bootstrap, tasks });
  }

  // Membership gained: add the updated task to any loaded list/view cache
  // whose key it now satisfies (it was not there before, e.g. moved from
  // Inbox into a list, or from Today to Upcoming).
  const resolved = transition as { before: Task; after: Task | null } | null;
  const after = resolved?.after;
  const before = resolved?.before;
  if (after && before) {
    for (const query of taskCacheQueries(client)) {
      const key = query.queryKey;
      if (key[1] !== "list") continue;
      const params = key[2] as TaskListKey | undefined;
      if (!params) continue;
      if (taskMatchesListKey(before, params, zone, tagIds)) continue;
      if (!taskMatchesListKey(after, params, zone, tagIds)) continue;
      const data = query.state.data;
      if (!isTaskPages(data)) continue;
      const exists = data.pages.some((page) =>
        page.tasks.some((candidate) => candidate.id === id),
      );
      if (exists) continue;
      const [first, ...rest] = data.pages;
      if (!first) continue;
      client.setQueryData(key, {
        ...data,
        pages: [{ ...first, tasks: [after, ...first.tasks] }, ...rest],
      });
    }
  }
}

export function getCachedTask(
  client: QueryClient,
  id: string,
): Task | undefined {
  const detail = client.getQueryData<Task>(queryKeys.task(id));
  if (detail?.id === id) return detail;

  for (const query of taskCacheQueries(client)) {
    if (query.queryKey[1] !== "list") continue;
    const data = query.state.data;
    if (!isTaskPages(data)) continue;
    for (const page of data.pages) {
      const task = page.tasks.find((candidate) => candidate.id === id);
      if (task) return task;
    }
  }

  const bootstrap = client.getQueryData<BootstrapData>(queryKeys.bootstrap);
  return bootstrap?.tasks.find((task) => task.id === id);
}

export function taskMatchesListKey(
  task: Task,
  key: TaskListKey,
  timeZone?: string,
  tagIds?: ReadonlySet<string> | null,
): boolean {
  // A tag-scoped view only contains tasks currently carrying that tag.
  if (key.tagId && !tagIds?.has(key.tagId)) return false;
  // A done task belongs in a view only when the query asked for done tasks.
  if (!key.includeDone && !isOpenTask(task)) return false;
  // A recurring task completed for its current occurrence (offline pending
  // advance or stale series boundary) also leaves open views.
  if (!key.includeDone && isCompletedRecurringOccurrence(task, timeZone)) {
    return false;
  }
  if (key.listId) return task.listId === key.listId;
  const day = taskDayKey(task, timeZone);
  const today = todayKeyInZone(timeZone);
  switch (key.view) {
    case "today":
      return Boolean(day && day <= today);
    case "upcoming":
      return Boolean(day && day > today);
    case "inbox":
      return !task.listId && !day;
    default:
      return true;
  }
}

/**
 * Update a task if present; otherwise add it to matching lists. Used after a
 * successful create/update where the server returns a new revision.
 */
export function upsertTaskInCaches(client: QueryClient, task: Task): void {
  mapTaskInCaches(client, task.id, () => task);

  const bootstrap = client.getQueryData<BootstrapData>(queryKeys.bootstrap);
  const zone = bootstrap?.user?.timezone ?? undefined;
  const tagIds = taskTagIdsFor(client, task.id);
  for (const query of taskCacheQueries(client)) {
    const key = query.queryKey;
    if (key[1] !== "list") continue;
    const params = key[2] as TaskListKey | undefined;
    if (!params || !taskMatchesListKey(task, params, zone, tagIds)) continue;
    const data = query.state.data;
    if (!isTaskPages(data)) continue;
    const exists = data.pages.some((page) =>
      page.tasks.some((candidate) => candidate.id === task.id),
    );
    if (exists) continue;
    const [first, ...rest] = data.pages;
    if (!first) continue;
    client.setQueryData(key, {
      ...data,
      pages: [{ ...first, tasks: [task, ...first.tasks] }, ...rest],
    });
  }

  if (bootstrap && !bootstrap.tasks.some((candidate) => candidate.id === task.id)) {
    client.setQueryData(queryKeys.bootstrap, {
      ...bootstrap,
      tasks: [task, ...bootstrap.tasks],
    });
  }
}

export function removeTaskFromCaches(client: QueryClient, id: string): void {
  mapTaskInCaches(client, id, () => null);
  client.removeQueries({ queryKey: queryKeys.task(id), exact: true });
}

/* -------------------------------------------------------------------------- */
/* Outbox-v3 product caches: subtasks, tags, lists, daily notes, settings    */
/* -------------------------------------------------------------------------- */

export const subtasksQueryKey = (taskId: string) => ["subtasks", taskId] as const;
export const tagsCacheQueryKey = ["tags"] as const;
export const taskTagsCacheQueryKey = (taskId: string) =>
  ["task-tags", taskId] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function stringField(record: Record<string, unknown> | null, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function patchBootstrap(
  client: QueryClient,
  updater: (bootstrap: BootstrapData) => BootstrapData | null,
): void {
  const bootstrap = client.getQueryData<BootstrapData>(queryKeys.bootstrap);
  if (!bootstrap) return;
  const next = updater(bootstrap);
  if (next && next !== bootstrap) {
    client.setQueryData(queryKeys.bootstrap, next);
  }
}

/** Upsert (or remove, with null) one subtask in its per-task list cache. */
export function mapSubtasksInCaches(
  client: QueryClient,
  taskId: string,
  updater: (subtasks: Subtask[]) => Subtask[],
): void {
  const key = subtasksQueryKey(taskId);
  const current = client.getQueryData<Subtask[]>(key);
  if (!Array.isArray(current)) return;
  client.setQueryData(key, updater(current));
}

export function upsertSubtaskInCaches(client: QueryClient, subtask: Subtask): void {
  mapSubtasksInCaches(client, subtask.taskId, (list) => {
    const index = list.findIndex((candidate) => candidate.id === subtask.id);
    if (index < 0) return [...list, subtask];
    const next = [...list];
    next[index] = subtask;
    return next;
  });
}

export function removeSubtaskFromCaches(
  client: QueryClient,
  taskId: string,
  subtaskId: string,
): void {
  mapSubtasksInCaches(client, taskId, (list) =>
    list.filter((candidate) => candidate.id !== subtaskId),
  );
}

export function getCachedTag(client: QueryClient, tagId: string): Tag | undefined {
  const fromQuery = client.getQueryData<Tag[]>(tagsCacheQueryKey);
  const hit = fromQuery?.find((candidate) => candidate.id === tagId);
  if (hit) return hit;
  const bootstrap = client.getQueryData<BootstrapData>(queryKeys.bootstrap);
  return bootstrap?.tags?.find((candidate) => candidate.id === tagId);
}

/** Upsert a tag definition in the tags query and the bootstrap snapshot. */
export function patchTagCaches(client: QueryClient, tag: Tag): void {
  const current = client.getQueryData<Tag[]>(tagsCacheQueryKey);
  if (Array.isArray(current)) {
    const index = current.findIndex((candidate) => candidate.id === tag.id);
    client.setQueryData(
      tagsCacheQueryKey,
      index < 0
        ? [...current, tag]
        : current.map((candidate) => (candidate.id === tag.id ? tag : candidate)),
    );
  }
  patchBootstrap(client, (bootstrap) => {
    const tags = bootstrap.tags ?? [];
    const index = tags.findIndex((candidate) => candidate.id === tag.id);
    return {
      ...bootstrap,
      tags:
        index < 0
          ? [...tags, tag]
          : tags.map((candidate) => (candidate.id === tag.id ? tag : candidate)),
    };
  });
}

export function removeTagFromCaches(client: QueryClient, tagId: string): void {
  const affectedTasks = new Set<string>();
  const current = client.getQueryData<Tag[]>(tagsCacheQueryKey);
  if (Array.isArray(current)) {
    client.setQueryData(
      tagsCacheQueryKey,
      current.filter((candidate) => candidate.id !== tagId),
    );
  }
  for (const query of client.getQueryCache().getAll()) {
    const key = query.queryKey;
    if (key[0] !== "task-tags") continue;
    const data = query.state.data;
    if (!Array.isArray(data)) continue;
    if (!data.some((candidate) => asRecord(candidate)?.["id"] === tagId)) {
      continue;
    }
    if (typeof key[1] === "string") affectedTasks.add(key[1]);
    client.setQueryData(
      key,
      data.filter((candidate) => asRecord(candidate)?.["id"] !== tagId),
    );
  }
  const bootstrap = client.getQueryData<BootstrapData>(queryKeys.bootstrap);
  for (const entry of bootstrap?.taskTags ?? []) {
    if (entry.tagId === tagId) affectedTasks.add(entry.taskId);
  }
  patchBootstrap(client, (bootstrap) => ({
    ...bootstrap,
    tags: (bootstrap.tags ?? []).filter((candidate) => candidate.id !== tagId),
    taskTags: (bootstrap.taskTags ?? []).filter(
      (entry) => entry.tagId !== tagId,
    ),
  }));
  for (const taskId of affectedTasks) syncTagListCachesForTask(client, taskId);
}

/** Capture tag memberships before a queued delete so discard can restore them. */
export function snapshotTagMemberships(
  client: QueryClient,
  tagId: string,
): Array<{ taskId: string; tagId: string }> {
  const seen = new Set<string>();
  const entries: Array<{ taskId: string; tagId: string }> = [];
  const add = (taskId: string, id: string): void => {
    if (id !== tagId) return;
    const key = `${taskId}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ taskId, tagId: id });
  };
  const bootstrap = client.getQueryData<BootstrapData>(queryKeys.bootstrap);
  for (const entry of bootstrap?.taskTags ?? []) add(entry.taskId, entry.tagId);
  for (const query of client.getQueryCache().getAll()) {
    const key = query.queryKey;
    if (key[0] !== "task-tags" || typeof key[1] !== "string") continue;
    const data = query.state.data;
    if (!Array.isArray(data)) continue;
    if (data.some((tag) => asRecord(tag)?.["id"] === tagId)) {
      add(key[1], tagId);
    }
  }
  return entries;
}

/** Restore a deleted tag definition and its pre-delete memberships. */
export function restoreTagInCaches(
  client: QueryClient,
  tag: Tag,
  memberships: Array<{ taskId: string; tagId: string }>,
): void {
  patchTagCaches(client, tag);
  const restored = memberships.filter((entry) => entry.tagId === tag.id);
  if (restored.length > 0) {
    patchBootstrap(client, (bootstrap) => {
      const existing = new Set(
        (bootstrap.taskTags ?? []).map((entry) => `${entry.taskId}:${entry.tagId}`),
      );
      const additions = restored
        .filter((entry) => !existing.has(`${entry.taskId}:${entry.tagId}`))
        .map((entry) => ({ taskId: entry.taskId, tagId: entry.tagId }));
      if (additions.length === 0) return bootstrap;
      return {
        ...bootstrap,
        taskTags: [...(bootstrap.taskTags ?? []), ...additions],
      };
    });
    for (const query of client.getQueryCache().getAll()) {
      const key = query.queryKey;
      if (key[0] !== "task-tags" || typeof key[1] !== "string") continue;
      if (!restored.some((entry) => entry.taskId === key[1])) continue;
      const current = query.state.data;
      if (!Array.isArray(current)) continue;
      if (current.some((entry) => asRecord(entry)?.["id"] === tag.id)) continue;
      client.setQueryData(key, [...current, tag]);
    }
  }
  for (const entry of restored) syncTagListCachesForTask(client, entry.taskId);
}

/**
 * Replace one task's tag membership everywhere. Tag definitions are upserted
 * into bootstrap first so membership never references an unknown definition.
 */
export function setTaskTagsInCaches(
  client: QueryClient,
  taskId: string,
  tags: Tag[],
): void {
  client.setQueryData(taskTagsCacheQueryKey(taskId), tags);
  patchBootstrap(client, (bootstrap) => {
    const definitions = new Map((bootstrap.tags ?? []).map((tag) => [tag.id, tag]));
    for (const tag of tags) definitions.set(tag.id, tag);
    return {
      ...bootstrap,
      tags: [...definitions.values()],
      taskTags: [
        ...(bootstrap.taskTags ?? []).filter((entry) => entry.taskId !== taskId),
        ...tags.map((tag) => ({ taskId, tagId: tag.id })),
      ],
    };
  });
  syncTagListCachesForTask(client, taskId);
}

/**
 * Resolve tag objects for ids from the live caches. Unknown ids (e.g. a tag
 * created on another client that this device has no definition for) resolve
 * to a placeholder so membership counts stay honest; replay only needs ids.
 */
export function resolveTags(client: QueryClient, tagIds: string[]): Tag[] {
  return tagIds.map(
    (id) => getCachedTag(client, id) ?? ({ id, name: "", color: null } as Tag),
  );
}

/** Upsert a list definition in the bootstrap snapshot (lists live there). */
export function patchListInCaches(client: QueryClient, list: TaskList): void {
  patchBootstrap(client, (bootstrap) => ({
    ...bootstrap,
    lists: bootstrap.lists.some((candidate) => candidate.id === list.id)
      ? bootstrap.lists.map((candidate) =>
          candidate.id === list.id ? list : candidate,
        )
      : [...bootstrap.lists, list],
  }));
}

export function removeListFromCaches(client: QueryClient, listId: string): void {
  patchBootstrap(client, (bootstrap) => ({
    ...bootstrap,
    lists: bootstrap.lists.filter((candidate) => candidate.id !== listId),
  }));
}

/** Snapshot tasks assigned to a list before an optimistic delete unlinks them. */
export function collectListTasks(client: QueryClient, listId: string): Task[] {
  const found = new Map<string, Task>();
  for (const query of taskCacheQueries(client)) {
    const key = query.queryKey;
    if (key[1] === "detail") {
      const task = query.state.data as Task | undefined;
      if (task?.listId === listId) found.set(task.id, task);
      continue;
    }
    if (key[1] !== "list") continue;
    const data = query.state.data;
    if (!isTaskPages(data)) continue;
    for (const page of data.pages) {
      for (const task of page.tasks) {
        if (task.listId === listId) found.set(task.id, task);
      }
    }
  }
  const bootstrap = client.getQueryData<BootstrapData>(queryKeys.bootstrap);
  for (const task of bootstrap?.tasks ?? []) {
    if (task.listId === listId) found.set(task.id, task);
  }
  return [...found.values()];
}

/**
 * Mirror the server's delete-list unlink: tasks in the removed list move to
 * Inbox (listId null) instead of staying orphaned behind a dead list id.
 */
export function unlinkListFromCaches(client: QueryClient, listId: string): void {
  const ids = new Set<string>();
  for (const query of taskCacheQueries(client)) {
    const key = query.queryKey;
    if (key[1] === "detail") {
      const task = query.state.data as Task | undefined;
      if (task?.listId === listId) ids.add(task.id);
      continue;
    }
    if (key[1] !== "list") continue;
    const data = query.state.data;
    if (!isTaskPages(data)) continue;
    for (const page of data.pages) {
      for (const task of page.tasks) {
        if (task.listId === listId) ids.add(task.id);
      }
    }
  }
  const bootstrap = client.getQueryData<BootstrapData>(queryKeys.bootstrap);
  for (const task of bootstrap?.tasks ?? []) {
    if (task.listId === listId) ids.add(task.id);
  }
  for (const id of ids) {
    mapTaskInCaches(client, id, (task) =>
      task.listId === listId ? { ...task, listId: null } : task,
    );
  }
}

export function getCachedList(client: QueryClient, listId: string): TaskList | undefined {
  const bootstrap = client.getQueryData<BootstrapData>(queryKeys.bootstrap);
  return bootstrap?.lists.find((candidate) => candidate.id === listId);
}

/** Set (or, for blank content, clear) one daily note in bootstrap. */
export function setDailyNoteInCaches(
  client: QueryClient,
  date: string,
  content: string,
  rev?: number,
): void {
  patchBootstrap(client, (bootstrap) => {
    const existing = bootstrap.dailyNotes ?? [];
    if (!content.trim()) {
      return {
        ...bootstrap,
        dailyNotes: existing.filter((candidate) => candidate.date !== date),
      };
    }
    const previous = existing.find((candidate) => candidate.date === date);
    const note = {
      ...previous,
      date,
      content,
      rev:
        typeof rev === "number" && Number.isFinite(rev)
          ? rev
          : (previous?.rev ?? 0),
    };
    return {
      ...bootstrap,
      dailyNotes: [
        ...existing.filter((candidate) => candidate.date !== date),
        note,
      ].sort((left, right) => left.date.localeCompare(right.date)),
    };
  });
}

/**
 * Patch scalar preferences optimistically. `target: "me"` is the account
 * timezone (bootstrap.user.timezone); otherwise keys land in
 * bootstrap.settings (workspace settings / per-user prefs).
 */
export function patchSettingsInCaches(
  client: QueryClient,
  patch: Record<string, unknown>,
  target: "settings" | "me" = "settings",
): void {
  patchBootstrap(client, (bootstrap) => {
    if (target === "me") {
      const timezone = patch["timezone"];
      if (typeof timezone !== "string" || !bootstrap.user) return bootstrap;
      return { ...bootstrap, user: { ...bootstrap.user, timezone } };
    }
    return { ...bootstrap, settings: { ...(bootstrap.settings ?? {}), ...patch } };
  });
}

/** Snapshot done tasks of one list across every task cache (clear-checked). */
export function collectDoneTasksForList(
  client: QueryClient,
  listId: string,
): Task[] {
  const found = new Map<string, Task>();
  for (const query of taskCacheQueries(client)) {
    if (query.queryKey[1] !== "list") continue;
    const data = query.state.data;
    if (!isTaskPages(data)) continue;
    for (const page of data.pages) {
      for (const task of page.tasks) {
        if (task.listId === listId && !isOpenTask(task)) {
          found.set(task.id, task);
        }
      }
    }
  }
  const bootstrap = client.getQueryData<BootstrapData>(queryKeys.bootstrap);
  for (const task of bootstrap?.tasks ?? []) {
    if (task.listId === listId && !isOpenTask(task)) {
      found.set(task.id, task);
    }
  }
  return [...found.values()];
}

/** Drop done tasks of one list from every task cache (clear-checked). */
export function removeDoneTasksForList(client: QueryClient, listId: string): void {
  const removedDetailIds = new Set<string>();
  for (const query of taskCacheQueries(client)) {
    const key = query.queryKey;
    if (key[1] === "detail") {
      const task = query.state.data as Task | undefined;
      if (task && task.listId === listId && !isOpenTask(task)) {
        removedDetailIds.add(task.id);
      }
      continue;
    }
    if (key[1] !== "list") continue;
    const data = query.state.data;
    if (!isTaskPages(data)) continue;
    client.setQueryData(key, {
      ...data,
      pages: data.pages.map((page) => ({
        ...page,
        tasks: page.tasks.filter(
          (task) => !(task.listId === listId && !isOpenTask(task)),
        ),
      })),
    });
  }
  patchBootstrap(client, (bootstrap) => ({
    ...bootstrap,
    tasks: bootstrap.tasks.filter(
      (task) => !(task.listId === listId && !isOpenTask(task)),
    ),
  }));
  // A cached detail query would otherwise be merged back into the persisted
  // offline bootstrap, resurrecting the cleared checked task on reload.
  for (const id of removedDetailIds) {
    client.removeQueries({ queryKey: queryKeys.task(id), exact: true });
  }
}

/** Strip the transient pendingOpId a queued mutation result carries. */
export function withoutPendingOpId<T extends Record<string, unknown>>(value: T): T {
  const { pendingOpId: _pendingOpId, ...rest } = value;
  return rest as T;
}

/* -------------------------------------------------------------------------- */
/* Queued-op optimistic apply / discard rollback (outbox v3)                  */
/* -------------------------------------------------------------------------- */

export interface QueuedOpLike {
  kind: string;
  entityId: string;
  payload: Record<string, unknown>;
}

function pending<T extends Record<string, unknown>>(value: T): T {
  return { ...value, pendingSync: true } as T;
}

function unpending<T extends Record<string, unknown>>(value: T): T {
  return { ...value, pendingSync: undefined } as T;
}

function optimisticTaskFromPayload(record: QueuedOpLike): Task {
  const payload = record.payload;
  const pick = (key: string) => payload[key];
  return {
    id: (pick("id") as string | undefined) ?? record.entityId,
    title: (pick("title") as string | undefined) ?? "",
    notes: (pick("notes") as string | null | undefined) ?? null,
    status: "open",
    listId: (pick("listId") as string | null | undefined) ?? null,
    priority: (pick("priority") as number | null | undefined) ?? 0,
    dueAt: (pick("dueAt") as string | null | undefined) ?? null,
    dueDate: (pick("dueDate") as string | null | undefined) ?? null,
    allDay: Boolean(pick("allDay")),
    timezone: (pick("timezone") as string | null | undefined) ?? null,
    remindAt: (pick("remindAt") as string | null | undefined) ?? null,
    reminderTimeLocal:
      (pick("reminderTimeLocal") as string | null | undefined) ?? null,
    remindOffsetMinutes:
      (pick("remindOffsetMinutes") as number | null | undefined) ?? null,
    rrule: (pick("rrule") as string | null | undefined) ?? null,
    dtstartLocal: (pick("dtstartLocal") as string | null | undefined) ?? null,
    nextOccurrenceAt: (pick("dueAt") as string | null | undefined) ?? null,
    nextOccurrenceLocal: (pick("dtstartLocal") as string | null | undefined) ?? null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    rev: typeof payload["rev"] === "number" ? (payload["rev"] as number) : undefined,
    pendingSync: true,
  } as Task;
}

/**
 * Client-side schedule fields implied by an optimistic task patch. When a
 * schedule update changes a recurring series' due/rrule fields, the server
 * derives nextOccurrenceAt/nextOccurrenceLocal; locally the stale occurrence
 * boundary must be cleared so day/instant display follows the new due fields
 * until replay/refetch returns the derived row. Non-recurring schedule
 * updates need the same cleanup unless the patch supplies them explicitly.
 */
export function optimisticTaskPatch(
  task: Task,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const touchesSchedule =
    "dueAt" in patch ||
    "dueDate" in patch ||
    "dtstartLocal" in patch ||
    "rrule" in patch ||
    "allDay" in patch;
  if (!touchesSchedule) return {};
  if ("nextOccurrenceAt" in patch || "nextOccurrenceLocal" in patch) return {};
  return {
    nextOccurrenceAt: null,
    nextOccurrenceLocal: null,
    completedOccurrenceKey: null,
  };
}

/**
 * Apply a queued op's effect to the caches immediately. Used for pending
 * undo inverses (the original mutation already patched on its own path).
 * `pendingSync: true` mirrors the task-op optimistic convention.
 */
export function applyQueuedOp(client: QueryClient, record: QueuedOpLike): void {
  const payload = record.payload;
  switch (record.kind) {
    case "create": {
      upsertTaskInCaches(client, optimisticTaskFromPayload(record));
      return;
    }
    case "update": {
      const patch = asRecord(payload["patch"]) ?? {};
      mapTaskInCaches(client, record.entityId, (task) =>
        pending({
          ...task,
          ...patch,
          ...optimisticTaskPatch(task, patch),
          updatedAt: new Date().toISOString(),
        }) as Task,
      );
      return;
    }
    case "complete": {
      mapTaskInCaches(client, record.entityId, (task) => {
        const occurrenceKey =
          typeof payload["occurrenceKey"] === "string"
            ? payload["occurrenceKey"]
            : taskOccurrenceKey(task);
        return pending({
          ...task,
          status: task.rrule ? task.status : "done",
          completedAt: new Date().toISOString(),
          ...(task.rrule
            ? { completedOccurrenceKey: occurrenceKey ?? null }
            : {}),
        }) as Task;
      });
      return;
    }
    case "snooze":
      mapTaskInCaches(client, record.entityId, (task) =>
        pending({ ...task, snoozedUntil: payload["until"] as string }) as Task,
      );
      return;
    case "skip":
      mapTaskInCaches(client, record.entityId, (task) => pending({ ...task }) as Task);
      return;
    case "delete":
      removeTaskFromCaches(client, record.entityId);
      return;
    case "subtask.create": {
      const subtask = asRecord(payload["subtask"]);
      const taskId =
        stringField(asRecord(payload["subtask"]), "taskId") ??
        stringField(payload, "taskId") ??
        "";
      upsertSubtaskInCaches(client, {
        id: stringField(subtask, "id") ?? record.entityId,
        taskId,
        title:
          stringField(subtask, "title") ?? stringField(payload, "title") ?? "",
        done: Boolean(subtask?.["done"] ?? payload["done"] ?? false),
        pendingSync: true,
      } as Subtask);
      return;
    }
    case "subtask.update": {
      const patch = asRecord(payload["patch"]) ?? {};
      const taskId = stringField(payload, "taskId") ?? "";
      mapSubtasksInCaches(client, taskId, (list) =>
        list.map((subtask) =>
          subtask.id === record.entityId
            ? (pending({ ...subtask, ...patch }) as Subtask)
            : subtask,
        ),
      );
      return;
    }
    case "subtask.delete":
      removeSubtaskFromCaches(
        client,
        stringField(payload, "taskId") ?? "",
        record.entityId,
      );
      return;
    case "tag.create": {
      const tag = asRecord(payload["tag"]);
      patchTagCaches(client, {
        id: stringField(tag, "id") ?? record.entityId,
        name: stringField(tag, "name") ?? stringField(payload, "name") ?? "",
        color: (tag?.["color"] ?? payload["color"] ?? null) as string | null,
        rev: tag?.["rev"] as number | undefined,
        pendingSync: true,
      } as Tag);
      return;
    }
    case "tag.update": {
      const patch = asRecord(payload["patch"]) ?? {};
      const current =
        getCachedTag(client, record.entityId) ??
        ({ id: record.entityId, ...(asRecord(payload["before"]) ?? {}) } as Tag);
      patchTagCaches(client, pending({ ...current, ...patch }) as Tag);
      return;
    }
    case "tag.delete":
      removeTagFromCaches(client, record.entityId);
      return;
    case "task-tags.set": {
      const taskId = stringField(payload, "taskId") ?? record.entityId;
      const tagsPayload = payload["tags"];
      const tags = Array.isArray(tagsPayload)
        ? (tagsPayload.filter((entry) => asRecord(entry)) as unknown as Tag[])
        : resolveTags(
            client,
            Array.isArray(payload["tagIds"])
              ? (payload["tagIds"] as string[])
              : [],
          );
      setTaskTagsInCaches(client, taskId, tags);
      return;
    }
    case "list.create": {
      const list = asRecord(payload["list"]) ?? payload;
      patchListInCaches(client, {
        id: stringField(list, "id") ?? record.entityId,
        name: stringField(list, "name") ?? "",
        color: (list["color"] ?? null) as string | null,
        mode: (list["mode"] as TaskList["mode"] | undefined) ?? "tasks",
        pinned: Boolean(list["pinned"]),
        pinnedOrder: (list["pinnedOrder"] ?? null) as number | null,
        headerNote: (list["headerNote"] ?? null) as string | null,
        headerNoteCollapsed: Boolean(list["headerNoteCollapsed"]),
        pendingSync: true,
      } as TaskList);
      return;
    }
    case "list.update": {
      const patch = asRecord(payload["patch"]) ?? {};
      const current = getCachedList(client, record.entityId);
      if (current) {
        patchListInCaches(client, pending({ ...current, ...patch }) as TaskList);
      }
      return;
    }
    case "list.delete":
      removeListFromCaches(client, record.entityId);
      unlinkListFromCaches(client, record.entityId);
      return;
    case "list.clear-checked":
      removeDoneTasksForList(client, record.entityId);
      return;
    case "daily-note.put":
      setDailyNoteInCaches(
        client,
        stringField(payload, "date") ?? record.entityId,
        typeof payload["content"] === "string" ? payload["content"] : "",
      );
      return;
    case "settings.patch": {
      const patch = asRecord(payload["patch"]) ?? {};
      const target =
        payload["target"] === "me" || record.entityId === "me" ? "me" : "settings";
      patchSettingsInCaches(client, patch, target);
      return;
    }
    default:
      return;
  }
}

/**
 * Undo a queued op's optimistic effect after the user discards it (conflict
 * panel). Uses the `before` snapshots the enqueueing mutation parked in the
 * payload; ops without one (legacy rows, clear-checked) are left for the
 * caller's server refetch to reconcile.
 */
export function rollbackQueuedOp(client: QueryClient, record: QueuedOpLike): void {
  const payload = record.payload;
  const before = asRecord(payload["before"]);
  switch (record.kind) {
    case "create":
      removeTaskFromCaches(client, record.entityId);
      return;
    case "update":
      if (before) {
        mapTaskInCaches(client, record.entityId, (task) =>
          unpending({ ...task, ...before }) as Task,
        );
      }
      return;
    case "complete":
      mapTaskInCaches(client, record.entityId, (task) =>
        unpending({
          ...task,
          ...(before ?? { status: task.status, completedAt: task.completedAt }),
          completedOccurrenceKey: null,
        }) as Task,
      );
      return;
    case "snooze":
      if (before) {
        mapTaskInCaches(client, record.entityId, (task) =>
          unpending({ ...task, ...before }) as Task,
        );
      }
      return;
    case "skip":
      mapTaskInCaches(client, record.entityId, (task) =>
        unpending({ ...task }) as Task,
      );
      return;
    case "delete": {
      const task = asRecord(payload["beforeTask"]) ?? asRecord(payload["before"]);
      if (task && typeof task["id"] === "string" && typeof task["title"] === "string") {
        upsertTaskInCaches(client, unpending(task) as unknown as Task);
      }
      return;
    }
    case "subtask.create":
      removeSubtaskFromCaches(
        client,
        stringField(payload, "taskId") ?? "",
        record.entityId,
      );
      return;
    case "subtask.update":
      if (before) {
        mapSubtasksInCaches(
          client,
          stringField(payload, "taskId") ?? "",
          (list) =>
            list.map((subtask) =>
              subtask.id === record.entityId
                ? (unpending({ ...subtask, ...before }) as Subtask)
                : subtask,
            ),
        );
      }
      return;
    case "subtask.delete":
      if (before && typeof before["id"] === "string") {
        const taskId =
          stringField(before, "taskId") ?? stringField(payload, "taskId") ?? "";
        upsertSubtaskInCaches(
          client,
          unpending({ ...before, taskId }) as unknown as Subtask,
        );
      }
      return;
    case "tag.create":
      removeTagFromCaches(client, record.entityId);
      return;
    case "tag.update": {
      const current = getCachedTag(client, record.entityId);
      if (current && before) {
        patchTagCaches(client, unpending({ ...current, ...before }) as Tag);
      }
      return;
    }
    case "tag.delete":
      if (before && typeof before["id"] === "string") {
        const memberships = Array.isArray(payload["beforeTaskTags"])
          ? (payload["beforeTaskTags"] as Array<Record<string, unknown>>)
              .filter(
                (entry) =>
                  typeof entry["taskId"] === "string" &&
                  typeof entry["tagId"] === "string",
              )
              .map((entry) => ({
                taskId: entry["taskId"] as string,
                tagId: entry["tagId"] as string,
              }))
          : [];
        restoreTagInCaches(
          client,
          unpending(before) as unknown as Tag,
          memberships,
        );
      }
      return;
    case "task-tags.set": {
      const taskId = stringField(payload, "taskId") ?? record.entityId;
      const beforeTags = payload["beforeTags"];
      if (Array.isArray(beforeTags)) {
        setTaskTagsInCaches(
          client,
          taskId,
          beforeTags.filter((entry) => asRecord(entry)) as unknown as Tag[],
        );
      } else if (Array.isArray(payload["beforeTagIds"])) {
        setTaskTagsInCaches(
          client,
          taskId,
          resolveTags(client, payload["beforeTagIds"] as string[]),
        );
      }
      return;
    }
    case "list.create":
      removeListFromCaches(client, record.entityId);
      return;
    case "list.update": {
      const current = getCachedList(client, record.entityId);
      if (current && before) {
        patchListInCaches(client, unpending({ ...current, ...before }) as TaskList);
      }
      return;
    }
    case "list.delete": {
      if (before && typeof before["id"] === "string") {
        patchListInCaches(client, unpending(before) as unknown as TaskList);
      }
      const beforeTasks = payload["beforeTasks"];
      if (Array.isArray(beforeTasks)) {
        for (const entry of beforeTasks) {
          const task = asRecord(entry);
          if (!task || typeof task["id"] !== "string") continue;
          const listId =
            typeof task["listId"] === "string" ? task["listId"] : null;
          mapTaskInCaches(client, task["id"], (current) => ({
            ...current,
            listId,
          }));
        }
      }
      return;
    }
    case "list.clear-checked": {
      const beforeTasks = payload["beforeTasks"];
      if (Array.isArray(beforeTasks)) {
        for (const task of beforeTasks) {
          const record = asRecord(task);
          if (
            record &&
            typeof record["id"] === "string" &&
            typeof record["title"] === "string"
          ) {
            upsertTaskInCaches(client, record as unknown as Task);
          }
        }
      }
      return;
    }
    case "daily-note.put":
      setDailyNoteInCaches(
        client,
        stringField(payload, "date") ?? record.entityId,
        typeof payload["beforeContent"] === "string"
          ? payload["beforeContent"]
          : "",
      );
      return;
    case "settings.patch": {
      const target =
        payload["target"] === "me" || record.entityId === "me" ? "me" : "settings";
      patchSettingsInCaches(client, before ?? {}, target);
      return;
    }
    default:
      return;
  }
}

/** Extract the activity cursor a mutation response attached, if any. */
export function activityIdOf(task: Task | undefined): string | number | null {
  if (!task) return null;
  const value = task.activityId;
  if (typeof value === "string" && value.trim() !== "") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}
