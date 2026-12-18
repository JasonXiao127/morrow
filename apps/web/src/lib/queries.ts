import { useCallback, useMemo } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import {
  ApiError,
  api,
  apiErrorMessage,
  dailyNotesApi,
  isApiError,
  isConcurrencyError,
  isConflict,
  isMissingRoute,
  listApi,
  taskApi,
  trashApi,
  userApi,
  type BootstrapData,
  type CreateListInput,
  type CreateTaskInput,
  type DailyNote,
  type Task,
  type TaskList,
  type TaskPage,
  type UpdateListInput,
  type UpdateTaskInput,
} from "@/api";
import { announce } from "./announce";
import { reportConflict } from "./conflict";
import { enqueueOutbox, isQueueableSettingsPatch, replayOutbox } from "./outbox";
import { withDailyNoteLock } from "./daily-note-lock";
import { bootstrapQueryOptions, invalidateTaskQueries, queryKeys, type TaskListKey } from "./query";
import {
  isCompletedRecurringOccurrence,
  isOpenTask,
  sortTasks,
  taskDayKey,
  taskOccurrenceKey,
  todayKeyInZone,
} from "./format";
import {
  collectDoneTasksForList,
  collectListTasks,
  getCachedTask,
  mapTaskInCaches,
  optimisticTaskPatch,
  patchListInCaches,
  patchSettingsInCaches,
  removeDoneTasksForList,
  removeListFromCaches,
  removeTaskFromCaches,
  restoreTaskCaches,
  setDailyNoteInCaches,
  snapshotTaskCaches,
  unlinkListFromCaches,
  upsertTaskInCaches,
  withoutPendingOpId,
} from "./task-cache";
import { pushPendingUndo, pushUndo, undoById } from "./undo";

/* -------------------------------------------------------------------------- */
/* Reads                                                                      */
/* -------------------------------------------------------------------------- */

export function useBootstrapQuery() {
  return useQuery(bootstrapQueryOptions);
}

export function useAppData() {
  const query = useBootstrapQuery();
  return {
    query,
    bootstrap: query.data,
    lists: query.data?.lists ?? [],
    tasks: query.data?.tasks ?? [],
    dailyNotes: query.data?.dailyNotes ?? [],
    tags: query.data?.tags ?? [],
    taskTags: query.data?.taskTags ?? [],
    settings: query.data?.settings ?? {},
    user: query.data?.user ?? null,
  };
}

export interface TaskViewParams extends TaskListKey {
  limit?: number;
}

export function useTaskView(params: TaskViewParams) {
  const queryClient = useQueryClient();
  return useInfiniteQuery({
    queryKey: queryKeys.taskList(params),
    queryFn: async ({ pageParam, signal }) => {
      try {
        return await taskApi.list({
          view: params.view,
          listId: params.listId,
          tagId: params.tagId,
          includeDone: params.includeDone,
          limit: params.limit ?? 50,
          cursor: pageParam,
          signal,
        });
      } catch (error) {
        // GET /api/tasks exists (apps/server/src/tasks.ts). This fallback
        // fires only on a missing-route response or an offline TypeError
        // (the request never reached the server), deriving the view from
        // the real bootstrap snapshot instead of showing an empty mock.
        if (!shouldUseBootstrapFallback(error)) throw error;
        const bootstrap = await bootstrapSnapshot(queryClient);
        return bootstrapTaskPage(bootstrap, params);
      }
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) =>
      lastPage.hasMore ? lastPage.nextCursor : null,
    staleTime: 15_000,
    retry: (failureCount, error) => {
      if (error instanceof ApiError && error.status < 500) return false;
      return failureCount < 1;
    },
  });
}

export interface TaskListData {
  tasks: Task[];
  pages: TaskPage[];
  query: ReturnType<typeof useTaskView>;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isFetching: boolean;
  isFetchingNextPage: boolean;
  hasNextPage: boolean;
  fetchNextPage: () => void;
  refetch: () => void;
  usingBootstrapFallback: boolean;
}

export function useTaskListData(params: TaskViewParams): TaskListData {
  const query = useTaskView(params);
  const tasks = useMemo(() => {
    const seen = new Set<string>();
    const out: Task[] = [];
    for (const page of query.data?.pages ?? []) {
      for (const task of page.tasks) {
        if (seen.has(task.id)) continue;
        seen.add(task.id);
        out.push(task);
      }
    }
    return out;
  }, [query.data]);

  return {
    tasks,
    pages: query.data?.pages ?? [],
    query,
    isPending: query.isPending,
    isError: query.isError,
    error: query.error,
    isFetching: query.isFetching,
    isFetchingNextPage: query.isFetchingNextPage,
    hasNextPage: Boolean(query.hasNextPage),
    fetchNextPage: () => void query.fetchNextPage(),
    refetch: () => void query.refetch(),
    usingBootstrapFallback: Boolean(
      query.data?.pages.some((page) => page.source === "bootstrap"),
    ),
  };
}

function shouldUseBootstrapFallback(error: unknown): boolean {
  if (isMissingRoute(error)) return true;
  // A fetch TypeError means the request never reached the server. A cached
  // bootstrap snapshot is the honest offline read (plan §7).
  return error instanceof TypeError;
}

/**
 * Prefer the already-restored bootstrap cache while offline; only fetch when
 * there is no snapshot at all. `ensureQueryData` alone would refetch a stale
 * snapshot and fail before the persisted data could be shown.
 */
async function bootstrapSnapshot(queryClient: QueryClient): Promise<BootstrapData> {
  const cached = queryClient.getQueryData<BootstrapData>(queryKeys.bootstrap);
  if (cached) return cached;
  return queryClient.ensureQueryData(bootstrapQueryOptions);
}

function bootstrapTaskPage(
  bootstrap: BootstrapData,
  params: TaskViewParams,
): TaskPage {
  const tagged = new Set(
    params.tagId
      ? (bootstrap.taskTags ?? [])
          .filter((entry) => entry.tagId === params.tagId)
          .map((entry) => entry.taskId)
      : [],
  );
  const zone = bootstrap.user?.timezone ?? undefined;
  const visible = bootstrap.tasks
    .filter(
      (task) =>
        (params.includeDone ||
          (isOpenTask(task) &&
            !isCompletedRecurringOccurrence(task, zone))) &&
        (!params.listId || task.listId === params.listId) &&
        (!params.tagId || tagged.has(task.id)) &&
        taskMatchesBootstrapView(
          task,
          params,
          bootstrap.user?.timezone ?? undefined,
        ),
    )
    .sort(sortTasks);
  return {
    tasks: visible,
    nextCursor: null,
    hasMore: false,
    source: "bootstrap",
  };
}

function taskMatchesBootstrapView(
  task: Task,
  params: TaskViewParams,
  timeZone?: string,
): boolean {
  if (params.listId) return task.listId === params.listId;
  if (!params.view) return true;
  // One day-key rule for every view: the same helper the list caches and the
  // server use, resolved in the account timezone rather than the browser's.
  const day = taskDayKey(task, timeZone);
  const today = todayKeyInZone(timeZone);
  if (params.view === "today") return Boolean(day && day <= today);
  if (params.view === "upcoming") return Boolean(day && day > today);
  if (params.view === "inbox") {
    // v1.1: only unfiled AND undated work is in the virtual Inbox.
    return !task.listId && !day && isOpenTask(task);
  }
  return true;
}

/** Single task, used by the inspector and the /tasks/:id page. */
export function useTaskDetail(taskId: string | null) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: queryKeys.task(taskId ?? "__none__"),
    queryFn: async ({ signal }) => {
      if (!taskId) throw new Error("No task");
      try {
        const task = await taskApi.get(taskId, signal);
        upsertTaskInCaches(queryClient, task);
        return task;
      } catch (error) {
        if (!shouldUseBootstrapFallback(error)) throw error;
        const cached = getCachedTask(queryClient, taskId);
        if (cached) return cached;
        const bootstrap = await bootstrapSnapshot(queryClient);
        const task = bootstrap.tasks.find((candidate) => candidate.id === taskId);
        if (task) return task;
        throw error;
      }
    },
    enabled: Boolean(taskId),
    initialData: () =>
      taskId ? getCachedTask(queryClient, taskId) : undefined,
    initialDataUpdatedAt: 0,
    staleTime: 10_000,
  });
}

export function useSearchTasks(query: string) {
  const queryClient = useQueryClient();
  const trimmed = query.trim();
  return useQuery({
    queryKey: queryKeys.searchQuery(trimmed),
    queryFn: async ({ signal }) => {
      try {
        return await taskApi.search(trimmed, { signal, limit: 25 });
      } catch (error) {
        if (!shouldUseBootstrapFallback(error)) throw error;
        const bootstrap = await bootstrapSnapshot(queryClient);
        const needle = trimmed.toLowerCase();
        const tasks = bootstrap.tasks
          .filter(
            (task) =>
              task.title.toLowerCase().includes(needle) ||
              (task.notes ?? "").toLowerCase().includes(needle),
          )
          .sort(sortTasks);
        return {
          tasks,
          nextCursor: null,
          hasMore: false,
          source: "bootstrap",
        } satisfies TaskPage;
      }
    },
    enabled: trimmed.length >= 2,
    staleTime: 10_000,
    placeholderData: (previous) => previous,
  });
}

/* -------------------------------------------------------------------------- */
/* Mutation helpers                                                           */
/* -------------------------------------------------------------------------- */

function messageForAction(verb: string, task: Task): string {
  return `${verb} “${task.title}”`;
}

async function freshTask(queryClient: QueryClient, taskId: string): Promise<Task> {
  try {
    const task = await taskApi.get(taskId);
    upsertTaskInCaches(queryClient, task);
    return task;
  } catch (error) {
    const cached = getCachedTask(queryClient, taskId);
    if (cached) return cached;
    throw error;
  }
}

function reportWriteConflict(
  queryClient: QueryClient,
  error: unknown,
  options: {
    task: Task;
    action: string;
    reload?: () => Promise<void>;
    overwrite?: () => Promise<void>;
  },
): void {
  const status = isApiError(error) ? error.status : 0;
  const current = isApiError(error) ? error.current : null;
  if (current) upsertTaskInCaches(queryClient, current);
  reportConflict({
    kind: status === 428 ? "missing-revision" : status === 409 ? "semantic" : "stale",
    title:
      status === 428
        ? "A fresh copy is needed"
        : "This task changed somewhere else",
    message:
      status === 428
        ? `Morrow needs the current revision of “${options.task.title}” before it can ${options.action}. Reload latest, then try again.`
        : `“${options.task.title}” changed on another device or tab. Nothing from this action was saved. Reload the latest copy, or overwrite it with your change.`,
    detail: isApiError(error) ? error.detail : undefined,
    taskTitle: options.task.title,
    currentTask: current,
    reload:
      options.reload ??
      (async () => {
        await invalidateTaskQueries(queryClient);
      }),
    overwrite: options.overwrite,
  });
  announce("Conflict: nothing was overwritten. Review the latest version.");
}

function isPendingSync(task: Task): boolean {
  return task.pendingSync === true;
}

function optimisticTask(input: CreateTaskInput): Task {
  const now = new Date().toISOString();
  return {
    id: input.id,
    title: input.title,
    notes: input.notes ?? null,
    status: "open",
    listId: input.listId ?? null,
    priority: input.priority ?? 0,
    dueAt: input.dueAt ?? null,
    dueDate: input.dueDate ?? null,
    allDay: Boolean(input.allDay),
    timezone: input.timezone ?? null,
    remindAt: input.remindAt ?? null,
    reminderTimeLocal: input.reminderTimeLocal ?? null,
    remindOffsetMinutes: input.remindOffsetMinutes ?? null,
    rrule: input.rrule ?? null,
    dtstartLocal: input.dtstartLocal ?? null,
    nextOccurrenceAt: input.dueAt ?? null,
    nextOccurrenceLocal: input.dtstartLocal ?? null,
    createdAt: now,
    updatedAt: now,
    rev: undefined,
  };
}

function optimisticList(input: CreateListInput): TaskList {
  return {
    id: input.id,
    name: input.name,
    color: input.color ?? null,
    mode: input.mode ?? "tasks",
    pinned: Boolean(input.pinned),
    pinnedOrder: input.pinnedOrder ?? null,
    headerNote: input.headerNote ?? null,
    headerNoteCollapsed: Boolean(input.headerNoteCollapsed),
  };
}

function beforeFrom(
  source: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const before: Record<string, unknown> = {};
  for (const key of Object.keys(patch)) {
    if (key in source) before[key] = source[key];
  }
  return before;
}

/** Update-only client normalization: an all-day PATCH must clear a legacy
 * explicit task timezone (the server retains omitted fields on PATCH), while
 * creates keep omitting it. */
function normalizeUpdatePatch(patch: UpdateTaskInput): UpdateTaskInput {
  if (
    patch.allDay === true &&
    !Object.prototype.hasOwnProperty.call(patch, "timezone")
  ) {
    return { ...patch, timezone: null };
  }
  return patch;
}

/**
 * An online mutation that fell back to the outbox (after a network TypeError,
 * or a stale daily-note conflict) must kick a replay right away (the browser
 * never fires `online` when navigator.onLine stayed true and no backoff timer
 * exists yet).
 */
async function queueAfterNetworkFallback<T>(
  queued: Promise<T>,
): Promise<T> {
  const result = await queued;
  if (typeof navigator !== "undefined" && navigator.onLine) {
    try {
      const replay = replayOutbox as unknown;
      if (typeof replay === "function") {
        void (replay as () => Promise<unknown>)().catch(() => undefined);
      }
    } catch {
      // Replay scheduling must never turn a queued save into a failure.
    }
  }
  return result;
}

/* -------------------------------------------------------------------------- */
/* Mutations                                                                  */
/* -------------------------------------------------------------------------- */

export function useCreateTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: CreateTaskInput): Promise<Task> => {
      const queue = async (): Promise<Task> => {
        const record = await enqueueOutbox({
          kind: "create",
          entityId: input.id,
          payload: { ...input, taskTitle: input.title },
        });
        return {
          ...optimisticTask(input),
          pendingSync: true,
          pendingOpId: record?.opId,
        } as Task;
      };

      if (typeof navigator !== "undefined" && !navigator.onLine) {
        return queue();
      }
      try {
        return await taskApi.create(input);
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.tasks });
      const snapshot = snapshotTaskCaches(queryClient);
      upsertTaskInCaches(queryClient, optimisticTask(input));
      return { snapshot };
    },
    onError: (error, input, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      if (isApiError(error) && error.status === 409) {
        reportConflict({
          kind: "semantic",
          title: "This capture can’t be saved",
          message:
            "Morrow already has a deleted or conflicting item with this identifier. Reload, then capture again.",
          detail: error.detail,
          reload: async () => {
            await invalidateTaskQueries(queryClient);
          },
        });
        return;
      }
      toast.error(apiErrorMessage(error), {
        description: input.title,
      });
    },
    onSuccess: async (task) => {
      upsertTaskInCaches(queryClient, withoutPendingOpId(task));
      if (isPendingSync(task)) {
        announce(`Saved “${task.title}” on this device. It will sync when online.`);
        toast("Saved on this device", {
          description: "Morrow will sync this capture when you reconnect.",
        });
        pushPendingUndo(
          `capture of “${task.title}”`,
          {
            kind: "delete",
            entityId: task.id,
            payload: { rev: task.rev, taskTitle: task.title },
          },
          task.pendingOpId as string | undefined,
        );
        return;
      }
      await invalidateTaskQueries(queryClient);
      pushUndo({
        label: `capture of “${task.title}”`,
        activityId: task.activityId,
        entityId: task.id,
        action: "task.create",
        fallback: async () => {
          const latest = await freshTask(queryClient, task.id);
          await taskApi.remove(latest);
          removeTaskFromCaches(queryClient, task.id);
        },
      });
      announce(`Captured ${task.title}.`);
      toast.success("Captured.", { description: task.title });
    },
  });
}

export function useUpdateTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      task,
      patch,
    }: {
      task: Task;
      patch: UpdateTaskInput;
      label?: string;
      /** Autosave path: no toast, no undo-stack entry per keystroke. */
      silent?: boolean;
      onResolved?: () => void;
    }) => {
      const serverPatch = normalizeUpdatePatch(patch);
      const optimisticPatch = {
        ...serverPatch,
        ...optimisticTaskPatch(
          task as unknown as Task,
          patch as Record<string, unknown>,
        ),
      } as UpdateTaskInput;
      const before = beforeFrom(
        task as unknown as Record<string, unknown>,
        optimisticPatch as Record<string, unknown>,
      );
      const queue = async (): Promise<Task> => {
        const record = await enqueueOutbox({
          kind: "update",
          entityId: task.id,
          payload: {
            patch: serverPatch,
            rev: task.rev,
            taskTitle: task.title,
            before,
          },
        });
        return {
          ...task,
          ...optimisticPatch,
          updatedAt: new Date().toISOString(),
          pendingSync: true,
          pendingOpId: record?.opId,
        } as Task;
      };
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        return queue();
      }
      try {
        return await taskApi.update(task, serverPatch);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return queueAfterNetworkFallback(queue());
      }
    },
    onMutate: async ({ task, patch }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.tasks });
      const snapshot = snapshotTaskCaches(queryClient);
      const optimisticPatch = {
        ...normalizeUpdatePatch(patch),
        ...optimisticTaskPatch(
          task as unknown as Task,
          patch as Record<string, unknown>,
        ),
      } as UpdateTaskInput;
      mapTaskInCaches(queryClient, task.id, (current) => ({
        ...current,
        ...optimisticPatch,
        updatedAt: new Date().toISOString(),
        ...(typeof navigator !== "undefined" && !navigator.onLine
          ? { pendingSync: true }
          : {}),
      }));
      return { snapshot, previous: task };
    },
    onError: (error, { task, patch, onResolved }, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      if (isConcurrencyError(error)) {
        const serverPatch = normalizeUpdatePatch(patch);
        reportWriteConflict(queryClient, error, {
          task,
          action: "save",
          reload: async () => {
            await invalidateTaskQueries(queryClient);
            onResolved?.();
          },
          overwrite: async () => {
            const latest = await freshTask(queryClient, task.id);
            const updated = await taskApi.update(latest, serverPatch);
            upsertTaskInCaches(queryClient, updated);
            await invalidateTaskQueries(queryClient);
            announce(`Saved ${updated.title}.`);
            toast.success("Saved with your change.");
            onResolved?.();
          },
        });
        return;
      }
      toast.error(apiErrorMessage(error));
    },
    onSuccess: async (updated, { task, patch, label, silent }) => {
      upsertTaskInCaches(queryClient, withoutPendingOpId(updated));
      const serverPatch = normalizeUpdatePatch(patch);
      if (isPendingSync(updated)) {
        if (!silent) {
          announce(`Saved ${updated.title} on this device.`);
          toast("Saved on this device", {
            description: "The edit will sync when Morrow reconnects.",
          });
          // Silent autosaves keep the existing no-undo-per-keystroke rule;
          // an explicit edit gets a queued inverse (before-field snapshot).
          const revert = beforeFrom(
            task as unknown as Record<string, unknown>,
            serverPatch as Record<string, unknown>,
          );
          if (Object.keys(revert).length > 0) {
            pushPendingUndo(
              label ?? `edit of “${updated.title}”`,
              {
                kind: "update",
                entityId: task.id,
                payload: {
                  patch: revert,
                  rev: task.rev,
                  taskTitle: task.title,
                  before: serverPatch as Record<string, unknown>,
                },
              },
              updated.pendingOpId as string | undefined,
            );
          }
        }
        return;
      }
      await invalidateTaskQueries(queryClient);
      if (silent) return;

      const previous = task as unknown as Record<string, unknown>;
      const revert: Record<string, unknown> = {};
      for (const key of Object.keys(serverPatch)) {
        if (key in previous) revert[key] = previous[key];
      }
      pushUndo({
        label: label ?? `edit of “${updated.title}”`,
        activityId: updated.activityId,
        entityId: updated.id,
        action: "task.update",
        fallback:
          Object.keys(revert).length > 0
            ? async () => {
                const latest = await freshTask(queryClient, updated.id);
                const reverted = await taskApi.update(
                  latest,
                  revert as UpdateTaskInput,
                );
                upsertTaskInCaches(queryClient, reverted);
              }
            : undefined,
      });
      announce(`${label ?? "Saved"} ${updated.title}.`);
      if (label) toast.success(label);
    },
  });
}

export function useCompleteTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      task,
      occurrenceKey,
    }: {
      task: Task;
      occurrenceKey?: string;
    }) => {
      const queue = async (): Promise<Task> => {
        const occurrence = occurrenceKey ?? taskOccurrenceKey(task);
        const record = await enqueueOutbox({
          kind: "complete",
          entityId: task.id,
          payload: {
            rev: task.rev,
            occurrenceKey: occurrence,
            taskTitle: task.title,
            before: {
              status: task.status ?? "open",
              completedAt: task.completedAt ?? null,
            },
          },
        });
        return {
          ...task,
          status: task.rrule ? task.status : "done",
          completedAt: new Date().toISOString(),
          ...(task.rrule
            ? { completedOccurrenceKey: occurrence ?? null }
            : {}),
          pendingSync: true,
          pendingOpId: record?.opId,
        } as Task;
      };
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        return queue();
      }
      try {
        return await taskApi.complete(task, occurrenceKey);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return queueAfterNetworkFallback(queue());
      }
    },
    onMutate: async ({ task, occurrenceKey }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.tasks });
      const snapshot = snapshotTaskCaches(queryClient);
      const occurrence = occurrenceKey ?? taskOccurrenceKey(task);
      const completedAt = new Date().toISOString();
      mapTaskInCaches(queryClient, task.id, (current) => ({
        ...current,
        status: current.rrule ? current.status : "done",
        completedAt,
        ...(current.rrule
          ? { completedOccurrenceKey: occurrence ?? null }
          : {}),
      }));
      return { snapshot };
    },
    onError: (error, { task, occurrenceKey }, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      if (isConcurrencyError(error)) {
        reportWriteConflict(queryClient, error, {
          task,
          action: "complete",
          overwrite: async () => {
            const latest = await freshTask(queryClient, task.id);
            const completed = await taskApi.complete(
              latest,
              occurrenceKey ?? taskOccurrenceKey(latest),
            );
            upsertTaskInCaches(queryClient, completed);
            await invalidateTaskQueries(queryClient);
            announce(`Completed ${completed.title}.`);
            toast.success("Done.");
          },
        });
        return;
      }
      toast.error(apiErrorMessage(error));
    },
    onSuccess: async (completed, { task }) => {
      upsertTaskInCaches(queryClient, withoutPendingOpId(completed));
      if (isPendingSync(completed)) {
        announce(`Saved completion of ${completed.title} on this device.`);
        toast("Saved on this device", {
          description: "Completion will sync when Morrow reconnects.",
        });
        // Non-recurring complete → reopen-as-update inverse. A recurring
        // completion advances an occurrence server-side; an update cannot
        // un-complete it, so no pending undo is offered there (deferred).
        if (!task.rrule) {
          pushPendingUndo(
            `completion of “${completed.title}”`,
            {
              kind: "update",
              entityId: task.id,
              payload: {
                patch: { status: "open", completedAt: null },
                rev: task.rev,
                taskTitle: task.title,
                before: {
                  status: task.status ?? "open",
                  completedAt: task.completedAt ?? null,
                },
              },
            },
            completed.pendingOpId as string | undefined,
          );
        }
        return;
      }
      await invalidateTaskQueries(queryClient);

      // Complete is naturally idempotent server-side. If the occurrence was
      // already completed (same rev), don't offer an undo for a no-op.
      if (
        typeof task.rev === "number" &&
        typeof completed.rev === "number" &&
        task.rev === completed.rev
      ) {
        announce(`${completed.title} was already completed.`);
        toast("Already completed", { description: completed.title });
        return;
      }

      const undoId = pushUndo({
        label: `completion of “${completed.title}”`,
        activityId: completed.activityId,
        entityId: completed.id,
        action: "task.complete",
      });
      announce(`Completed ${completed.title}.`);
      toast.success("Done.", {
        description: completed.title,
        duration: 4_000,
        action: {
          label: "Undo",
          onClick: () => {
            void undoById(undoId);
          },
        },
      });
    },
  });
}

/**
 * Reopen / mark a completed reminder incomplete. This is the inverse of
 * `useCompleteTask`: the server clears `completed_at`, bumps `rev`, records an
 * undoable `task.update`, and the scheduler re-arms any future reminder from
 * the task's due fields. Offline it queues the same PATCH in the outbox.
 */
export function useReopenTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (task: Task): Promise<Task> => {
      const patch: UpdateTaskInput = { status: "open" };
      const queue = async (): Promise<Task> => {
        const record = await enqueueOutbox({
          kind: "update",
          entityId: task.id,
          payload: {
            patch,
            rev: task.rev,
            taskTitle: task.title,
            before: {
              status: task.status ?? "done",
              completedAt: task.completedAt ?? null,
            },
          },
        });
        return {
          ...task,
          status: "open",
          completedAt: null,
          completedOccurrenceKey: null,
          updatedAt: new Date().toISOString(),
          pendingSync: true,
          pendingOpId: record?.opId,
        } as Task;
      };

      if (typeof navigator !== "undefined" && !navigator.onLine) {
        return queue();
      }
      try {
        return await taskApi.update(task, patch);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return queueAfterNetworkFallback(queue());
      }
    },
    onMutate: async (task) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.tasks });
      const snapshot = snapshotTaskCaches(queryClient);
      mapTaskInCaches(queryClient, task.id, (current) => ({
        ...current,
        status: "open",
        completedAt: null,
        completedOccurrenceKey: null,
        updatedAt: new Date().toISOString(),
        ...(typeof navigator !== "undefined" && !navigator.onLine
          ? { pendingSync: true }
          : {}),
      }));
      return { snapshot };
    },
    onError: (error, task, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      if (isConcurrencyError(error)) {
        reportWriteConflict(queryClient, error, {
          task,
          action: "reopen",
          overwrite: async () => {
            const latest = await freshTask(queryClient, task.id);
            const reopened = await taskApi.update(latest, { status: "open" });
            upsertTaskInCaches(queryClient, reopened);
            await invalidateTaskQueries(queryClient);
            announce(`Reopened ${reopened.title}.`);
            toast.success("Reopened.");
          },
        });
        return;
      }
      toast.error(apiErrorMessage(error));
    },
    onSuccess: async (reopened, task) => {
      upsertTaskInCaches(queryClient, withoutPendingOpId(reopened));
      if (isPendingSync(reopened)) {
        announce(`Saved reopening of ${reopened.title} on this device.`);
        toast("Saved on this device", {
          description: "The task will reopen when Morrow reconnects.",
        });
        pushPendingUndo(
          `reopening of “${reopened.title}”`,
          {
            kind: "update",
            entityId: task.id,
            payload: {
              patch: {
                status: task.status ?? "done",
                completedAt: task.completedAt ?? null,
              },
              rev: task.rev,
              taskTitle: task.title,
              before: { status: "open", completedAt: null },
            },
          },
          reopened.pendingOpId as string | undefined,
        );
        return;
      }
      await invalidateTaskQueries(queryClient);
      const undoId = pushUndo({
        label: `reopening of “${reopened.title}”`,
        activityId: reopened.activityId,
        entityId: reopened.id,
        action: "task.update",
        fallback: async () => {
          const latest = await freshTask(queryClient, reopened.id);
          if (latest.rrule) {
            const completed = await taskApi.complete(
              latest,
              taskOccurrenceKey(latest),
            );
            upsertTaskInCaches(queryClient, completed);
            return;
          }
          const closed = await taskApi.update(latest, { status: "done" });
          upsertTaskInCaches(queryClient, closed);
        },
      });
      announce(`Reopened ${reopened.title}.`);
      toast.success("Reopened.", {
        description: reopened.title,
        duration: 4_000,
        action: {
          label: "Undo",
          onClick: () => {
            void undoById(undoId);
          },
        },
      });
    },
  });
}

export function useSnoozeTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ task, until }: { task: Task; until: string }) => {
      const queue = async (): Promise<Task> => {
        const record = await enqueueOutbox({
          kind: "snooze",
          entityId: task.id,
          payload: {
            rev: task.rev,
            until,
            taskTitle: task.title,
            before: { snoozedUntil: task.snoozedUntil ?? null },
          },
        });
        return {
          ...task,
          snoozedUntil: until,
          pendingSync: true,
          pendingOpId: record?.opId,
        } as Task;
      };
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        return queue();
      }
      try {
        return await taskApi.snooze(task, until);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return queueAfterNetworkFallback(queue());
      }
    },
    onMutate: async ({ task, until }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.tasks });
      const snapshot = snapshotTaskCaches(queryClient);
      mapTaskInCaches(queryClient, task.id, (current) => ({
        ...current,
        snoozedUntil: until,
      }));
      return { snapshot };
    },
    onError: (error, { task, until }, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      if (isConcurrencyError(error)) {
        reportWriteConflict(queryClient, error, {
          task,
          action: "snooze",
          overwrite: async () => {
            const latest = await freshTask(queryClient, task.id);
            const snoozed = await taskApi.snooze(latest, until);
            upsertTaskInCaches(queryClient, snoozed);
            await invalidateTaskQueries(queryClient);
            toast.success("Snoozed with your change.");
          },
        });
        return;
      }
      toast.error(apiErrorMessage(error));
    },
    onSuccess: async (snoozed, { task }) => {
      upsertTaskInCaches(queryClient, withoutPendingOpId(snoozed));
      if (isPendingSync(snoozed)) {
        announce(`Saved snooze of ${snoozed.title} on this device.`);
        toast("Saved on this device", {
          description: "Snooze will sync when Morrow reconnects.",
        });
        pushPendingUndo(
          `snooze of “${snoozed.title}”`,
          {
            kind: "update",
            entityId: task.id,
            payload: {
              patch: { snoozedUntil: task.snoozedUntil ?? null },
              rev: task.rev,
              taskTitle: task.title,
              before: { snoozedUntil: snoozed.snoozedUntil ?? null },
            },
          },
          snoozed.pendingOpId as string | undefined,
        );
        return;
      }
      await invalidateTaskQueries(queryClient);
      pushUndo({
        label: `snooze of “${snoozed.title}”`,
        activityId: snoozed.activityId,
        entityId: snoozed.id,
        action: "task.snooze",
        fallback: async () => {
          const latest = await freshTask(queryClient, snoozed.id);
          const awake = await taskApi.update(latest, { snoozedUntil: null });
          upsertTaskInCaches(queryClient, awake);
        },
      });
      announce(`Snoozed ${snoozed.title}.`);
      toast.success("Snoozed.", { description: snoozed.title });
    },
  });
}

export function useSkipTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      task,
      occurrenceKey,
    }: {
      task: Task;
      occurrenceKey?: string;
    }) => {
      const queue = async (): Promise<Task> => {
        const record = await enqueueOutbox({
          kind: "skip",
          entityId: task.id,
          payload: {
            rev: task.rev,
            occurrenceKey: occurrenceKey ?? taskOccurrenceKey(task),
            taskTitle: task.title,
          },
        });
        return {
          ...task,
          pendingSync: true,
          pendingOpId: record?.opId,
        } as Task;
      };
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        return queue();
      }
      try {
        return await taskApi.skip(task, occurrenceKey);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return queueAfterNetworkFallback(queue());
      }
    },
    onMutate: async ({ task }) => {
      if (typeof navigator === "undefined" || navigator.onLine) return;
      await queryClient.cancelQueries({ queryKey: queryKeys.tasks });
      const snapshot = snapshotTaskCaches(queryClient);
      mapTaskInCaches(queryClient, task.id, (current) => ({
        ...current,
        pendingSync: true,
      }));
      return { snapshot };
    },
    onError: (error, { task, occurrenceKey }, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      if (isConcurrencyError(error)) {
        reportWriteConflict(queryClient, error, {
          task,
          action: "skip",
          overwrite: async () => {
            const latest = await freshTask(queryClient, task.id);
            const skipped = await taskApi.skip(
              latest,
              occurrenceKey ?? taskOccurrenceKey(latest),
            );
            upsertTaskInCaches(queryClient, skipped);
            await invalidateTaskQueries(queryClient);
            toast.success("Occurrence skipped.");
          },
        });
        return;
      }
      toast.error(apiErrorMessage(error));
    },
    onSuccess: async (skipped, { task }) => {
      upsertTaskInCaches(queryClient, withoutPendingOpId(skipped));
      if (isPendingSync(skipped)) {
        announce(`Saved skip of ${skipped.title} on this device.`);
        toast("Saved on this device", {
          description: "The skipped occurrence will sync when Morrow reconnects.",
        });
        // No pending undo for a queued skip (deferred): skipping advances
        // the server occurrence, and no local inverse can un-skip it.
        return;
      }
      await invalidateTaskQueries(queryClient);
      if (
        typeof task.rev === "number" &&
        typeof skipped.rev === "number" &&
        task.rev === skipped.rev
      ) {
        announce("That occurrence was already skipped.");
        toast("Already skipped", { description: skipped.title });
        return;
      }
      pushUndo({
        label: `skip of “${skipped.title}”`,
        activityId: skipped.activityId,
        entityId: skipped.id,
        action: "task.skip",
      });
      announce(`Skipped this occurrence of ${skipped.title}.`);
      toast.success("Occurrence skipped.", { description: skipped.title });
    },
  });
}

export function useDeleteTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      task: Task,
    ): Promise<{ queued: boolean; pendingOpId?: string }> => {
      const queue = async () => {
        const record = await enqueueOutbox({
          kind: "delete",
          entityId: task.id,
          payload: {
            rev: task.rev,
            taskTitle: task.title,
            beforeTask: task,
          },
        });
        return { queued: true, pendingOpId: record?.opId };
      };
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        return queue();
      }
      try {
        await taskApi.remove(task);
        return { queued: false };
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return queueAfterNetworkFallback(queue());
      }
    },
    onMutate: async (task) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.tasks });
      const snapshot = snapshotTaskCaches(queryClient);
      const queued =
        typeof navigator !== "undefined" && !navigator.onLine;
      removeTaskFromCaches(queryClient, task.id);
      return { snapshot, queued };
    },
    onError: (error, task, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      if (isConcurrencyError(error)) {
        reportWriteConflict(queryClient, error, {
          task,
          action: "delete",
          overwrite: async () => {
            const latest = await freshTask(queryClient, task.id);
            await taskApi.remove(latest);
            removeTaskFromCaches(queryClient, task.id);
            await invalidateTaskQueries(queryClient);
            toast.success("Deleted.");
          },
        });
        return;
      }
      toast.error(apiErrorMessage(error));
    },
    onSuccess: async (result, task, context) => {
      if (result?.queued || context?.queued) {
        announce(`Saved deletion of ${task.title} on this device.`);
        toast("Saved on this device", {
          description: "The deletion will sync when Morrow reconnects.",
        });
        // Pending-only undo: cancelling the still-queued delete restores
        // the task locally. Post-drain recreate is deferred — the server
        // tombstones the task id and its subtask/tag rows stay attached to
        // the deleted identity.
        pushPendingUndo(
          `deletion of “${task.title}”`,
          undefined,
          result?.pendingOpId,
        );
        return;
      }
      await invalidateTaskQueries(queryClient);
      pushUndo({
        label: `deletion of “${task.title}”`,
        entityId: task.id,
        action: "task.delete",
      });
      announce(`Deleted ${task.title}.`);
      toast.success("Deleted.", {
        description: "Undo is available from the command palette or Cmd+Z.",
      });
    },
  });
}

export function useCreateList() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: CreateListInput): Promise<TaskList> => {
      const queue = async (): Promise<TaskList> => {
        const record = await enqueueOutbox({
          kind: "list.create",
          entityId: input.id,
          payload: { ...input },
        });
        return {
          ...optimisticList(input),
          pendingSync: true,
          pendingOpId: record?.opId,
        } as TaskList;
      };
      if (typeof navigator !== "undefined" && !navigator.onLine) return queue();
      try {
        return await listApi.create(input);
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async (input) => {
      const snapshot = snapshotTaskCaches(queryClient);
      const offline =
        typeof navigator !== "undefined" && !navigator.onLine;
      patchListInCaches(queryClient, {
        ...optimisticList(input),
        ...(offline ? { pendingSync: true } : {}),
      } as TaskList);
      return { snapshot };
    },
    onSuccess: async (list: TaskList) => {
      if (list.pendingSync === true) {
        patchListInCaches(queryClient, withoutPendingOpId(list));
        toast("Saved on this device", {
          description: "The list will sync when Morrow reconnects.",
        });
        pushPendingUndo(
          `creation of list “${list.name || list.title || "List"}”`,
          {
            kind: "list.delete",
            entityId: list.id,
            payload: { before: withoutPendingOpId(list) },
          },
          list.pendingOpId as string | undefined,
        );
        announce(`Created list ${list.name ?? "Untitled"}.`);
        return;
      }
      patchListInCaches(queryClient, list);
      await queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap });
      announce(`Created list ${list.name ?? "Untitled"}.`);
      toast.success(`“${list.name || list.title || "List"}” added.`);
    },
    onError: (error, _input, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      toast.error(apiErrorMessage(error));
    },
  });
}

export function useClearCheckedList() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      list: TaskList,
    ): Promise<{
      cleared: number;
      taskIds: string[];
      batchId: string;
      rev?: number;
      queued?: boolean;
      pendingOpId?: string;
    }> => {
      const beforeTasks = collectDoneTasksForList(queryClient, list.id);
      removeDoneTasksForList(queryClient, list.id);
      const queue = async () => {
        const record = await enqueueOutbox({
          kind: "list.clear-checked",
          entityId: list.id,
          payload: { rev: list.rev, beforeTasks },
        });
        return {
          cleared: 0,
          taskIds: [],
          batchId: "",
          queued: true,
          pendingOpId: record?.opId,
        };
      };
      if (typeof navigator !== "undefined" && !navigator.onLine) return queue();
      try {
        const result = await listApi.clearChecked(list);
        return { ...result, queued: false };
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async () => {
      const snapshot = snapshotTaskCaches(queryClient);
      return { snapshot };
    },
    onSuccess: async (result) => {
      if (result.queued) {
        toast("Saved on this device", {
          description: "Checked items will be cleared when Morrow reconnects.",
        });
        // No pending undo: the undoClearChecked batch id only exists after
        // the server replay, so there is nothing safe to queue as inverse.
        return;
      }
      await invalidateTaskQueries(queryClient);
      if (result.cleared === 0) {
        toast.success("Nothing checked to clear.");
        return;
      }
      toast.success(
        `Cleared ${result.cleared} checked ${result.cleared === 1 ? "item" : "items"}.`,
        {
          action: {
            label: "Undo",
            onClick: () => {
              void (async () => {
                try {
                  await listApi.undoClearChecked(result.batchId);
                  await invalidateTaskQueries(queryClient);
                  toast.success("Restored.");
                } catch (error) {
                  toast.error(apiErrorMessage(error));
                }
              })();
            },
          },
        },
      );
    },
    onError: (error, _list, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      toast.error(apiErrorMessage(error));
    },
  });
}

export function useUpdateList() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      list,
      patch,
    }: {
      list: TaskList;
      patch: UpdateListInput;
    }): Promise<TaskList> => {
      // Parked rev: the list's rev at enqueue time. A later chained queued
      // update inherits the replayed rev via propagateRevision; a genuine
      // external edit 412s on replay and stops the queue as a conflict.
      const before = beforeFrom(
        list as unknown as Record<string, unknown>,
        patch as Record<string, unknown>,
      );
      const queue = async (): Promise<TaskList> => {
        const record = await enqueueOutbox({
          kind: "list.update",
          entityId: list.id,
          payload: { patch, rev: list.rev, before },
        });
        return {
          ...list,
          ...patch,
          pendingSync: true,
          pendingOpId: record?.opId,
        } as TaskList;
      };
      if (typeof navigator !== "undefined" && !navigator.onLine) return queue();
      try {
        return await listApi.update(list, patch);
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async ({ list, patch }) => {
      const snapshot = snapshotTaskCaches(queryClient);
      const offline =
        typeof navigator !== "undefined" && !navigator.onLine;
      patchListInCaches(queryClient, {
        ...list,
        ...patch,
        ...(offline ? { pendingSync: true } : {}),
      } as TaskList);
      return { snapshot };
    },
    onSuccess: async (updated, { list, patch }) => {
      patchListInCaches(queryClient, withoutPendingOpId(updated));
      if (updated.pendingSync === true) {
        toast("Saved on this device", {
          description: "The list edit will sync when Morrow reconnects.",
        });
        pushPendingUndo(
          `edit of list “${updated.name || updated.title || "List"}”`,
          {
            kind: "list.update",
            entityId: list.id,
            payload: {
              patch: beforeFrom(
                list as unknown as Record<string, unknown>,
                patch as Record<string, unknown>,
              ),
              rev: list.rev,
              before: patch as Record<string, unknown>,
            },
          },
          updated.pendingOpId as string | undefined,
        );
        announce(`Saved list ${updated.name ?? "Untitled"}.`);
        return;
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap });
      announce(`Saved list ${updated.name ?? "Untitled"}.`);
      toast.success("List saved.");
    },
    onError: (error, _variables, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      if (isConcurrencyError(error)) {
        reportConflict({
          kind: "stale",
          title: "This list changed somewhere else",
          message:
            "Reload the latest list before saving. Nothing was overwritten.",
          reload: async () => {
            await queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap });
          },
        });
        return;
      }
      toast.error(apiErrorMessage(error));
    },
  });
}

export function useDeleteList() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      list: TaskList,
    ): Promise<{ queued: boolean; pendingOpId?: string }> => {
      // Capture members before removing the list: the server unlinks its
      // tasks to Inbox on delete, so both the local optimistic state and a
      // queued rollback need the pre-delete task rows.
      const beforeTasks = collectListTasks(queryClient, list.id);
      removeListFromCaches(queryClient, list.id);
      unlinkListFromCaches(queryClient, list.id);
      const queue = async () => {
        const record = await enqueueOutbox({
          kind: "list.delete",
          entityId: list.id,
          payload: { rev: list.rev, before: list, beforeTasks },
        });
        return { queued: true, pendingOpId: record?.opId };
      };
      if (typeof navigator !== "undefined" && !navigator.onLine) return queue();
      try {
        await listApi.remove(list);
        return { queued: false };
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async () => {
      const snapshot = snapshotTaskCaches(queryClient);
      return { snapshot };
    },
    onSuccess: async (result, list) => {
      if (result?.queued) {
        toast("Saved on this device", {
          description: "The list deletion will sync when Morrow reconnects.",
        });
        // Pending-only undo (see useDeleteTask): post-drain recreate is
        // deferred — the id is tombstoned and its tasks were unlinked.
        pushPendingUndo(
          `deletion of list “${list.name || list.title || "List"}”`,
          undefined,
          result.pendingOpId,
        );
        announce(`Deleted list ${list.name ?? "Untitled"}.`);
        return;
      }
      await invalidateTaskQueries(queryClient);
      announce(`Deleted list ${list.name ?? "Untitled"}.`);
      toast.success("List deleted.", {
        description: "Its tasks are kept and can still be found in Inbox.",
      });
    },
    onError: (error, _list, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      if (isConcurrencyError(error)) {
        reportConflict({
          kind: "stale",
          title: "This list changed somewhere else",
          message: "Reload before deleting. Nothing was deleted.",
          reload: async () => {
            await queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap });
          },
        });
        return;
      }
      toast.error(apiErrorMessage(error));
    },
  });
}

/**
 * List header-note autosave. Deliberately quiet: no "List saved." toast on
 * every debounce, and the bootstrap cache is patched in place so the editor
 * does not remount while typing.
 */
export function useUpdateListNote() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      list,
      patch,
    }: {
      list: TaskList;
      patch: Pick<UpdateListInput, "headerNote" | "headerNoteCollapsed">;
    }): Promise<TaskList> => {
      const before = beforeFrom(
        list as unknown as Record<string, unknown>,
        patch as Record<string, unknown>,
      );
      const queue = async (): Promise<TaskList> => {
        const record = await enqueueOutbox({
          kind: "list.update",
          entityId: list.id,
          payload: { patch, rev: list.rev, before },
        });
        return {
          ...list,
          ...patch,
          pendingSync: true,
          pendingOpId: record?.opId,
        } as TaskList;
      };
      if (typeof navigator !== "undefined" && !navigator.onLine) return queue();
      try {
        return await listApi.update(list, patch);
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async ({ list, patch }) => {
      const snapshot = snapshotTaskCaches(queryClient);
      const offline =
        typeof navigator !== "undefined" && !navigator.onLine;
      patchListInCaches(queryClient, {
        ...list,
        ...patch,
        ...(offline ? { pendingSync: true } : {}),
      } as TaskList);
      return { snapshot };
    },
    onSuccess: (updated) => {
      // Quiet offline too (autosave): the editor shows Saved once the op is
      // queued locally; no toast and no undo entry per debounce.
      patchListInCaches(queryClient, withoutPendingOpId(updated));
    },
    onError: (error, _variables, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      toast.error(apiErrorMessage(error));
    },
  });
}

/** Daily scratchpad autosave; keeps bootstrap's calendar/search index fresh. */
export function useSaveDailyNote() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      date,
      content,
      rev,
    }: {
      date: string;
      content: string;
      rev?: number;
    }) => {
      // Capture the pre-save text here (before any optimistic patch) so the
      // queued op's rollback/undo inverse returns to it. The outbox
      // coalesces same-date puts, keeping the earliest beforeContent.
      const bootstrap = queryClient.getQueryData<BootstrapData>(
        queryKeys.bootstrap,
      );
      const existingNote = (bootstrap?.dailyNotes ?? []).find(
        (candidate) => candidate.date === date,
      );
      const beforeContent = existingNote?.content ?? "";
      const expectedRev =
        typeof rev === "number" && Number.isFinite(rev)
          ? rev
          : existingNote?.rev;
      const queue = async () => {
        const record = await enqueueOutbox({
          kind: "daily-note.put",
          entityId: date,
          payload: {
            date,
            content,
            beforeContent,
            ...(typeof expectedRev === "number" ? { rev: expectedRev } : {}),
          },
        });
        setDailyNoteInCaches(queryClient, date, content);
        return {
          date,
          content,
          rev: expectedRev ?? 0,
          updatedAt: new Date().toISOString(),
          pendingSync: true,
          pendingOpId: record?.opId,
          beforeContent,
        };
      };
      if (typeof navigator !== "undefined" && !navigator.onLine) return queue();
      try {
        return await dailyNotesApi.save(date, content, undefined, expectedRev);
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        // A stale If-Match (another tab/device advanced this date) must not
        // wedge autosave on the cached rev or discard the draft: park the
        // local text in the outbox conflict flow so the user can Keep mine
        // or Discard it, instead of retrying the same stale rev forever.
        if (isConflict(error)) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async () => ({ snapshot: snapshotTaskCaches(queryClient) }),
    onSuccess: (note, { date, content }) => {
      const clean = withoutPendingOpId(note as Record<string, unknown>) as typeof note;
      setDailyNoteInCaches(
        queryClient,
        date,
        clean.content ?? content,
        typeof clean.rev === "number" ? clean.rev : undefined,
      );
      if ((note as { pendingSync?: unknown }).pendingSync === true) {
        // Quiet (autosave): text is safe in the queue, DailyScratchpad's own
        // status line reports Saved. Undo inverse = prior content.
        pushPendingUndo(
          `edit of the ${date} daily note`,
          {
            kind: "daily-note.put",
            entityId: date,
            payload: {
              date,
              content:
                typeof (note as { beforeContent?: unknown }).beforeContent ===
                "string"
                  ? ((note as { beforeContent: string }).beforeContent as string)
                  : "",
              beforeContent: content,
            },
          },
          (note as { pendingOpId?: string }).pendingOpId,
        );
      }
    },
    onError: (error, _variables, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      toast.error(apiErrorMessage(error));
    },
  });
}

/**
 * Inbox triage: append a bullet to today's scratchpad, archive the reminder,
 * and register one combined undo that restores the text and the task.
 */
export function useSendTaskToScratchpad() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      task,
      date,
      existing,
    }: {
      task: Task;
      date: string;
      existing: string;
    }) => {
      return withDailyNoteLock(date, async () => {
        // Read the latest cached scratchpad inside the same-origin lock: a
        // debounced unmount flush may have just saved newer text than the
        // render-time `existing` captured by the caller.
        const bootstrap = queryClient.getQueryData<BootstrapData>(
          queryKeys.bootstrap,
        );
        const cachedNote = (bootstrap?.dailyNotes ?? []).find(
          (candidate) => candidate.date === date,
        );
        let baseExisting = cachedNote?.content ?? existing;
        let baseRev = cachedNote?.rev;
        const noteLines = (task.notes ?? "")
          .trim()
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((line) => `  ${line}`)
          .join("\n");
        const bullet = `- ${task.title}${noteLines ? `\n${noteLines}` : ""}`;
        const compose = () =>
          baseExisting.trim()
            ? `${baseExisting.trimEnd()}\n${bullet}`
            : bullet;
        let content = compose();
        let saved: DailyNote;
        try {
          saved = await dailyNotesApi.save(
            date,
            content,
            undefined,
            baseRev,
          );
        } catch (error) {
          if (!isConflict(error)) throw error;
          // Another tab/device advanced this date: refresh the latest text
          // and append the bullet against the current revision instead of
          // retrying the same stale If-Match forever.
          const latest = await dailyNotesApi.get(date);
          baseExisting = latest.content;
          baseRev = latest.rev;
          setDailyNoteInCaches(queryClient, date, latest.content, latest.rev);
          content = compose();
          saved = await dailyNotesApi.save(
            date,
            content,
            undefined,
            baseRev,
          );
        }
        try {
          await taskApi.remove(task);
        } catch (error) {
          // Compensate only the exact write we made: the CAS rev ensures a
          // later edit from another tab/device is never overwritten.
          if (typeof saved.rev === "number") {
            await dailyNotesApi
              .save(date, baseExisting, undefined, saved.rev)
              .catch(() => {});
          } else {
            await dailyNotesApi.save(date, baseExisting).catch(() => {});
          }
          throw error;
        }
        return { saved, content, beforeContent: baseExisting };
      });
    },
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.tasks });
      const snapshot = snapshotTaskCaches(queryClient);
      removeTaskFromCaches(queryClient, input.task.id);
      return { snapshot };
    },
    onError: (error, _input, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      toast.error(apiErrorMessage(error));
    },
    onSuccess: async (result, input) => {
      const bootstrap =
        queryClient.getQueryData<BootstrapData>(queryKeys.bootstrap);
      if (bootstrap) {
        const dailyNotes = [
          ...(bootstrap.dailyNotes ?? []).filter(
            (note) => note.date !== input.date,
          ),
          result.saved,
        ].sort((left, right) => left.date.localeCompare(right.date));
        queryClient.setQueryData(queryKeys.bootstrap, {
          ...bootstrap,
          dailyNotes,
        });
      }
      await invalidateTaskQueries(queryClient);
      const undoId = pushUndo({
        label: `send “${input.task.title}” to today’s scratchpad`,
        fallback: async () => {
          try {
            if (typeof result.saved.rev === "number") {
              await dailyNotesApi.save(
                input.date,
                result.beforeContent,
                undefined,
                result.saved.rev,
              );
            } else {
              await dailyNotesApi.save(input.date, result.beforeContent);
            }
          } catch {
            // Later scratchpad edits win; still restore the reminder.
          }
          await trashApi.restoreTask(input.task.id);
        },
      });
      toast.success("Sent to today’s scratchpad.", {
        description: `${input.task.title} became a bullet on ${input.date}.`,
        action: {
          label: "Undo",
          onClick: () => {
            void undoById(undoId);
          },
        },
      });
    },
  });
}

/**
 * Settings save with the v3 offline boundary: ONLY the allowlisted scalar
 * prefs (`theme`, `timezone`, `defaultRemindTime` — see
 * SETTINGS_PATCH_ALLOWLIST in outbox.ts) may queue offline. Any other key
 * (Hermes/step-up keys, secrets, objects) fails exactly as before with the
 * error toast and is never enqueued, even as part of a mixed patch — a
 * partially-queued settings save would silently drop the rest.
 */
export function useUpdateSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      patch: Record<string, unknown>,
    ): Promise<{
      settings: Record<string, unknown>;
      pendingSync?: boolean;
      pendingOpId?: string;
      before?: Record<string, unknown>;
    }> => {
      const queueable = isQueueableSettingsPatch(patch);
      const queue = async () => {
        if (!queueable) {
          // Preserve the pre-v3 offline failure surface (error toast via
          // onError) instead of parking a non-queueable patch.
          throw new TypeError(
            "This setting can’t be saved offline. Reconnect and try again.",
          );
        }
        const bootstrap = queryClient.getQueryData<BootstrapData>(
          queryKeys.bootstrap,
        );
        const before: Record<string, unknown> = {};
        for (const key of Object.keys(patch)) {
          before[key] = bootstrap?.settings?.[key];
        }
        const record = await enqueueOutbox({
          kind: "settings.patch",
          entityId: "settings",
          payload: { target: "settings", patch, before },
        });
        patchSettingsInCaches(queryClient, patch, "settings");
        return {
          settings: { ...(bootstrap?.settings ?? {}), ...patch },
          pendingSync: true,
          pendingOpId: record?.opId,
          before,
        };
      };
      if (typeof navigator !== "undefined" && !navigator.onLine) return queue();
      try {
        const result = await api.updateSettings(patch);
        return { settings: result.settings as Record<string, unknown> };
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async (patch) => {
      const snapshot = snapshotTaskCaches(queryClient);
      if (isQueueableSettingsPatch(patch)) {
        patchSettingsInCaches(queryClient, patch, "settings");
      }
      return { snapshot };
    },
    onSuccess: async (result) => {
      if (result.pendingSync) {
        toast("Saved on this device", {
          description: "The setting will sync when Morrow reconnects.",
        });
        pushPendingUndo(
          "settings change",
          {
            kind: "settings.patch",
            entityId: "settings",
            payload: {
              target: "settings",
              patch: result.before ?? {},
              before: result.settings,
            },
          },
          result.pendingOpId,
        );
        return;
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap });
      toast.success("Settings saved.");
    },
    onError: (error, _patch, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      toast.error(apiErrorMessage(error));
    },
  });
}

/**
 * Account timezone (PATCH /api/me). Queueable offline as a `settings.patch`
 * op with target `me` — the server replays it as `{timezone}` only.
 */
export function useUpdateAccountTimezone() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      timezone: string,
    ): Promise<{ pendingSync?: boolean; pendingOpId?: string; before?: string }> => {
      const bootstrap = queryClient.getQueryData<BootstrapData>(
        queryKeys.bootstrap,
      );
      const before = bootstrap?.user?.timezone ?? undefined;
      const queue = async () => {
        const record = await enqueueOutbox({
          kind: "settings.patch",
          entityId: "me",
          payload: {
            target: "me",
            patch: { timezone },
            before: { timezone: before },
          },
        });
        patchSettingsInCaches(queryClient, { timezone }, "me");
        return { pendingSync: true, pendingOpId: record?.opId, before };
      };
      if (typeof navigator !== "undefined" && !navigator.onLine) return queue();
      try {
        await userApi.updateTimezone(timezone);
        return {};
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async (timezone) => {
      const snapshot = snapshotTaskCaches(queryClient);
      patchSettingsInCaches(queryClient, { timezone }, "me");
      return { snapshot };
    },
    onSuccess: async (result, timezone) => {
      if (result.pendingSync) {
        toast("Saved on this device", {
          description: "Account timezone will sync when Morrow reconnects.",
        });
        pushPendingUndo(
          "account timezone change",
          {
            kind: "settings.patch",
            entityId: "me",
            payload: {
              target: "me",
              patch: { timezone: result.before },
              before: { timezone },
            },
          },
          result.pendingOpId,
        );
        return;
      }
      toast.success("Account timezone saved.");
      // PATCH /api/me rebases inherited-schedule tasks (bumping their revs),
      // so task list/detail caches must refresh along with bootstrap.
      await invalidateTaskQueries(queryClient);
    },
    onError: (error, _timezone, context) => {
      restoreTaskCaches(queryClient, context?.snapshot);
      toast.error(apiErrorMessage(error));
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Row/detail actions                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Complete/snooze/skip for a row or the inspector. Create, edits, complete,
 * snooze, skip, and delete are queued in the outbox while offline; the queue
 * preserves conflicts instead of silently overwriting (plan §7).
 */
export function useTaskActions() {
  const completeMutation = useCompleteTask();
  const reopenMutation = useReopenTask();
  const snoozeMutation = useSnoozeTask();
  const skipMutation = useSkipTask();

  const complete = useCallback(
    (task: Task) => {
      completeMutation.mutate({
        task,
        occurrenceKey: taskOccurrenceKey(task),
      });
    },
    [completeMutation],
  );

  const reopen = useCallback(
    (task: Task) => {
      reopenMutation.mutate(task);
    },
    [reopenMutation],
  );

  const snooze = useCallback(
    (task: Task, until: Date) => {
      snoozeMutation.mutate({ task, until: until.toISOString() });
    },
    [snoozeMutation],
  );

  const skip = useCallback(
    (task: Task) => {
      skipMutation.mutate({
        task,
        occurrenceKey: taskOccurrenceKey(task),
      });
    },
    [skipMutation],
  );

  return {
    complete,
    reopen,
    snooze,
    skip,
    completing: completeMutation.isPending,
    reopening: reopenMutation.isPending,
    snoozing: snoozeMutation.isPending,
    skipping: skipMutation.isPending,
  };
}
