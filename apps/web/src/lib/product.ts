import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import {
  apiErrorMessage,
  attachmentApi,
  authApi,
  backupApi,
  captureTokenApi,
  subtaskApi,
  tagApi,
  type Attachment,
  type CaptureToken,
  type CaptureTokenKind,
  type Subtask,
  type Tag,
  type Task,
} from "@/api";
import { announce } from "./announce";
import { enqueueOutbox, replayOutbox } from "./outbox";
import { bootstrapQueryOptions, invalidateBootstrap, queryKeys } from "./query";
import { useAppData } from "./queries";
import {
  patchTagCaches,
  removeSubtaskFromCaches,
  removeTagFromCaches,
  resolveTags,
  restoreTaskCaches,
  setTaskTagsInCaches,
  snapshotTagMemberships,
  snapshotTaskCaches,
  upsertSubtaskInCaches,
  withoutPendingOpId,
  type TaskCacheSnapshot,
} from "./task-cache";
import { pushPendingUndo } from "./undo";
import { uuidv7 } from "./utils";

export const tagsQueryKey = ["tags"] as const;

/** Per-task tag-membership query key (`GET /api/tasks/:id/tags`). */
export const taskTagsQueryKey = (taskId: string) => ["task-tags", taskId] as const;

/**
 * Tags list backed by a real GET /api/tags query, not only the bootstrap
 * snapshot. Bootstrap is persisted and refetch-gated (15s staleTime, no
 * focus/reconnect refetch), so a tag created via the API or another client
 * would stay invisible in Settings until bootstrap eventually refetched.
 * The bootstrap tags remain the first-paint/offline fallback while (or if)
 * the tags query has no data; once it succeeds its result wins, including
 * an empty list. Bootstrap consumers (Sidebar, TagPage via useAppData)
 * still read the snapshot, so tag mutations invalidate both queries.
 */
export function useTags(): Tag[] {
  const { bootstrap } = useAppData();
  const query = useQuery({
    queryKey: tagsQueryKey,
    queryFn: () => tagApi.list(),
    staleTime: 15_000,
  });
  return query.data ?? bootstrap?.tags ?? [];
}

async function invalidateTagQueries(
  queryClient: QueryClient,
  taskId?: string,
): Promise<void> {
  await Promise.all([
    invalidateBootstrap(queryClient),
    queryClient.invalidateQueries({ queryKey: tagsQueryKey }),
    // Membership is its own live query now; tag edits and bootstrap must not
    // leave it serving the pre-edit snapshot. Without a task id (tag CRUD)
    // invalidate the whole prefix — only active queries refetch.
    queryClient.invalidateQueries({
      queryKey: taskId ? taskTagsQueryKey(taskId) : ["task-tags"],
    }),
    // Tag-keyed task list caches carry membership implicitly; a tag edit,
    // delete, or membership change must stale them along with task rows.
    queryClient.invalidateQueries({ queryKey: queryKeys.tasks }),
  ]);
}

export function tagsForTask(
  bootstrap: ReturnType<typeof useAppData>["bootstrap"],
  taskId: string,
): Tag[] {
  if (!bootstrap?.tags || !bootstrap.taskTags) return [];
  const byId = new Map(bootstrap.tags.map((tag) => [tag.id, tag]));
  return bootstrap.taskTags
    .filter((entry) => entry.taskId === taskId)
    .map((entry) => byId.get(entry.tagId))
    .filter((tag): tag is Tag => Boolean(tag));
}

/**
 * Task membership backed by the same kind of live read as `useTags`:
 * `GET /api/tasks/:id/tags` via `tagApi.forTask`, not only the bootstrap
 * snapshot. Bootstrap is persisted and refetch-gated (15s staleTime, no
 * focus/reconnect refetch), so deriving membership from it alone meant a
 * cross-client assignment stayed invisible here — and, worse, the toggle in
 * TaskTagsSection PUT a set built from that stale membership, silently
 * clobbering the other client's tag. Once the query succeeds its result
 * wins (including an empty list); the bootstrap-derived membership remains
 * the first-paint/offline fallback while (or if) the query has no data.
 */
export function useTaskTags(taskId: string | null): Tag[] {
  const { bootstrap } = useAppData();
  const query = useQuery({
    queryKey: taskTagsQueryKey(taskId ?? "__none__"),
    queryFn: () => tagApi.forTask(taskId as string),
    enabled: Boolean(taskId),
    staleTime: 15_000,
  });
  if (!taskId) return [];
  return query.data ?? tagsForTask(bootstrap, taskId);
}

/**
 * Force a fresh membership read, bypassing the 15s staleTime. The toggle
 * path calls this immediately before its PUT: the PUT replaces the whole
 * membership set, so the set must be computed from server-current tags,
 * not from whatever happened to be cached when the section rendered.
 * Updates the `useTaskTags` cache as a side effect. Callers fall back to
 * their rendered selection when this rejects (offline/read failure) — the
 * PUT itself will then surface the connection error as before.
 */
export async function fetchFreshTaskTags(
  queryClient: QueryClient,
  taskId: string,
): Promise<Tag[]> {
  return queryClient.fetchQuery({
    queryKey: taskTagsQueryKey(taskId),
    queryFn: () => tagApi.forTask(taskId),
    staleTime: 0,
  });
}

function isOfflineNow(): boolean {
  return typeof navigator !== "undefined" && !navigator.onLine;
}

/** Kick a replay/backoff after an online TypeError fallback queues an op. */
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

function isPendingSyncTag(tag: Tag): boolean {
  return tag.pendingSync === true;
}

export function useCreateTag() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      id?: string;
      name: string;
      color?: string | null;
    }): Promise<Tag> => {
      // Client-generated id (the API honors a supplied one): the optimistic
      // tag, a queued task-tags.set referencing it, and the server row are
      // one entity — no temp-id remap on replay.
      const id = input.id ?? uuidv7();
      const color = input.color ?? null;
      const queue = async (): Promise<Tag> => {
        const record = await enqueueOutbox({
          kind: "tag.create",
          entityId: id,
          payload: { tag: { id, name: input.name, color } },
        });
        const optimistic = {
          id,
          name: input.name,
          color,
          pendingSync: true,
          pendingOpId: record?.opId,
        } as Tag;
        patchTagCaches(queryClient, optimistic);
        return optimistic;
      };
      if (isOfflineNow()) return queue();
      try {
        return await tagApi.create({ id, name: input.name, color });
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async () => {
      const snapshot = snapshotTaskCaches(queryClient);
      return { snapshot };
    },
    onSuccess: async (tag) => {
      if (isPendingSyncTag(tag)) {
        patchTagCaches(queryClient, withoutPendingOpId(tag));
        toast("Saved on this device", {
          description: "The tag will sync when Morrow reconnects.",
        });
        pushPendingUndo(
          `creation of tag “${tag.name}”`,
          {
            kind: "tag.delete",
            entityId: tag.id,
            payload: { before: withoutPendingOpId(tag) },
          },
          tag.pendingOpId as string | undefined,
        );
        return;
      }
      await invalidateTagQueries(queryClient);
      announce(`Created tag ${tag.name}.`);
    },
    onError: (error, _input, context) => {
      restoreTaskCaches(
        queryClient,
        (context as { snapshot?: TaskCacheSnapshot } | undefined)?.snapshot,
      );
      toast.error(apiErrorMessage(error));
    },
  });
}

export function useUpdateTag() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      tag,
      patch,
    }: {
      tag: Tag;
      patch: { name?: string; color?: string | null };
    }): Promise<Tag> => {
      const before = { name: tag.name, color: tag.color ?? null };
      const queue = async (): Promise<Tag> => {
        const record = await enqueueOutbox({
          kind: "tag.update",
          entityId: tag.id,
          payload: { patch, rev: tag.rev, before },
        });
        return {
          ...tag,
          ...patch,
          pendingSync: true,
          pendingOpId: record?.opId,
        } as Tag;
      };
      if (isOfflineNow()) return queue();
      try {
        return await tagApi.update(tag, patch);
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async ({ tag, patch }) => {
      const snapshot = snapshotTaskCaches(queryClient);
      patchTagCaches(queryClient, {
        ...tag,
        ...patch,
        ...(isOfflineNow() ? { pendingSync: true } : {}),
      } as Tag);
      return { snapshot };
    },
    onSuccess: async (tag, { tag: original }) => {
      if (isPendingSyncTag(tag)) {
        patchTagCaches(queryClient, withoutPendingOpId(tag));
        toast("Saved on this device", {
          description: "The tag edit will sync when Morrow reconnects.",
        });
        pushPendingUndo(
          `edit of tag “${tag.name}”`,
          {
            kind: "tag.update",
            entityId: tag.id,
            payload: {
              patch: {
                name: original.name,
                color: original.color ?? null,
              },
              rev: original.rev,
              before: { name: tag.name, color: tag.color ?? null },
            },
          },
          tag.pendingOpId as string | undefined,
        );
        return;
      }
      await invalidateTagQueries(queryClient);
    },
    onError: (error, _variables, context) => {
      restoreTaskCaches(
        queryClient,
        (context as { snapshot?: TaskCacheSnapshot } | undefined)?.snapshot,
      );
      toast.error(apiErrorMessage(error));
    },
  });
}

export function useDeleteTag() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      tag: Tag,
    ): Promise<{ queued: boolean; pendingOpId?: string }> => {
      // Capture memberships, then remove optimistically inside mutationFn:
      // TanStack runs onMutate before mutationFn, so a snapshot taken in the
      // queue closure after onMutate removed the tag would always be empty.
      const beforeTaskTags = snapshotTagMemberships(queryClient, tag.id);
      removeTagFromCaches(queryClient, tag.id);
      const queue = async () => {
        const record = await enqueueOutbox({
          kind: "tag.delete",
          entityId: tag.id,
          payload: {
            rev: tag.rev,
            before: tag,
            beforeTaskTags,
          },
        });
        return { queued: true, pendingOpId: record?.opId };
      };
      if (isOfflineNow()) return queue();
      try {
        await tagApi.remove(tag);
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
    onSuccess: async (result, tag) => {
      if (result?.queued) {
        toast("Saved on this device", {
          description: "The tag deletion will sync when Morrow reconnects.",
        });
        // Post-drain inverse deferred: the server tombstones the tag id and
        // drops its memberships, so a queued recreate cannot restore it.
        // Pre-drain undo still works via pending-op cancellation.
        pushPendingUndo(
          `deletion of tag “${tag.name}”`,
          undefined,
          result.pendingOpId,
        );
        return;
      }
      await invalidateTagQueries(queryClient);
      toast.success("Tag removed.");
    },
    onError: (error, _tag, context) => {
      restoreTaskCaches(
        queryClient,
        (context as { snapshot?: TaskCacheSnapshot } | undefined)?.snapshot,
      );
      toast.error(apiErrorMessage(error));
    },
  });
}

interface QueuedTagSetMeta {
  pendingOpId?: string | undefined;
  beforeTagIds: string[];
  beforeTags: Tag[];
}

/** Outbox-v3 queued task-tag results carry metadata out-of-band so the empty
 * selection (`tagIds: []`) still reaches the pending toast/undo branch. */
const queuedTagSetResults = new WeakMap<Tag[], QueuedTagSetMeta>();

export function useSetTaskTags() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      taskId,
      tagIds,
    }: {
      taskId: string;
      tagIds: string[];
    }): Promise<Tag[]> => {
      const membership =
        queryClient.getQueryData<Tag[]>(taskTagsQueryKey(taskId)) ?? null;
      const beforeTagIds = membership
        ? membership.map((tag) => tag.id)
        : ((queryClient.getQueryData<{ taskTags?: Array<{ taskId: string; tagId: string }> }>(
            queryKeys.bootstrap,
          )?.taskTags ?? []
          ).filter((entry) => entry.taskId === taskId)
          ).map((entry) => entry.tagId);
      const beforeTags = resolveTags(queryClient, beforeTagIds);
      const queue = async (): Promise<Tag[]> => {
        const record = await enqueueOutbox({
          kind: "task-tags.set",
          entityId: taskId,
          payload: {
            taskId,
            tagIds,
            tags: resolveTags(queryClient, tagIds),
            beforeTagIds,
            beforeTags,
          },
        });
        const optimistic = resolveTags(queryClient, tagIds).map(
          (tag) =>
            ({
              ...tag,
              pendingSync: true,
              pendingOpId: record?.opId,
              beforeTagIds,
              beforeTags,
            }) as Tag,
        );
        queuedTagSetResults.set(optimistic, {
          pendingOpId: record?.opId,
          beforeTagIds,
          beforeTags,
        });
        setTaskTagsInCaches(queryClient, taskId, optimistic);
        return optimistic;
      };
      if (isOfflineNow()) return queue();
      try {
        return await tagApi.setForTask(taskId, tagIds);
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async () => {
      // No optimistic patch here: mutationFn must snapshot the pre-change
      // membership for the queue payload, and it runs after onMutate. The
      // offline branch patches the membership cache itself once queued;
      // online, the server result + invalidation refill it.
      const snapshot = snapshotTaskCaches(queryClient);
      return { snapshot };
    },
    onSuccess: async (tags, { taskId }) => {
      const queuedMeta = queuedTagSetResults.get(tags);
      const pending = tags.find((tag) => tag.pendingSync === true);
      if (queuedMeta || pending) {
        const clean = tags.map((tag) => {
          const { beforeTagIds: _b, beforeTags: _bt, ...rest } = tag;
          return withoutPendingOpId(rest as Tag);
        });
        setTaskTagsInCaches(queryClient, taskId, clean);
        toast("Saved on this device", {
          description: "Tag changes will sync when Morrow reconnects.",
        });
        const beforeTagIds = queuedMeta
          ? queuedMeta.beforeTagIds
          : Array.isArray(pending?.beforeTagIds)
            ? (pending.beforeTagIds as string[])
            : [];
        const beforeTags = queuedMeta
          ? queuedMeta.beforeTags
          : Array.isArray(pending?.beforeTags)
            ? (pending.beforeTags as Tag[])
            : [];
        pushPendingUndo(
          "tag change",
          {
            kind: "task-tags.set",
            entityId: taskId,
            payload: {
              taskId,
              tagIds: beforeTagIds,
              tags: beforeTags,
              beforeTagIds: clean.map((tag) => tag.id),
              beforeTags: clean,
            },
          },
          queuedMeta?.pendingOpId ??
            (typeof pending?.pendingOpId === "string"
              ? pending.pendingOpId
              : undefined),
        );
        return;
      }
      // Apply the server membership locally first so any cached tag-page
      // list updates immediately, then invalidate for a fresh read.
      setTaskTagsInCaches(queryClient, taskId, tags);
      await invalidateTagQueries(queryClient, taskId);
    },
    onError: (error, _variables, context) => {
      restoreTaskCaches(
        queryClient,
        (context as { snapshot?: TaskCacheSnapshot } | undefined)?.snapshot,
      );
      toast.error(apiErrorMessage(error));
    },
  });
}

export function useSubtasks(taskId: string | null) {
  return useQuery({
    queryKey: ["subtasks", taskId ?? "__none__"],
    queryFn: () => subtaskApi.list(taskId as string),
    enabled: Boolean(taskId),
    staleTime: 10_000,
  });
}

export function useSubtaskMutations(taskId: string | null) {
  const queryClient = useQueryClient();
  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: ["subtasks", taskId ?? "__none__"] });
    await invalidateBootstrap(queryClient);
  };
  const restore = (
    context: unknown,
  ): void => {
    restoreTaskCaches(
      queryClient,
      (context as { snapshot?: TaskCacheSnapshot } | undefined)?.snapshot,
    );
  };
  const create = useMutation({
    mutationFn: async (
      input: string | { title: string; id?: string },
    ): Promise<Subtask> => {
      const title = typeof input === "string" ? input : input.title;
      // Client-generated id (the API accepts a supplied one): optimistic
      // row, queued update/delete ops, and the server row share one id.
      const id =
        (typeof input === "object" ? input.id : undefined) ?? uuidv7();
      const ownerTaskId = taskId as string;
      const queue = async (): Promise<Subtask> => {
        const record = await enqueueOutbox({
          kind: "subtask.create",
          entityId: id,
          payload: {
            taskId: ownerTaskId,
            subtaskId: id,
            title,
            subtask: { id, taskId: ownerTaskId, title, done: false },
          },
        });
        const optimistic = {
          id,
          taskId: ownerTaskId,
          title,
          done: false,
          pendingSync: true,
          pendingOpId: record?.opId,
        } as Subtask;
        upsertSubtaskInCaches(queryClient, optimistic);
        return optimistic;
      };
      if (isOfflineNow()) return queue();
      try {
        return await subtaskApi.create(ownerTaskId, { id, title });
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async () => ({ snapshot: snapshotTaskCaches(queryClient) }),
    onSuccess: async (subtask) => {
      if (subtask.pendingSync === true) {
        upsertSubtaskInCaches(queryClient, withoutPendingOpId(subtask));
        toast("Saved on this device", {
          description: "The subtask will sync when Morrow reconnects.",
        });
        pushPendingUndo(
          `addition of subtask “${subtask.title}”`,
          {
            kind: "subtask.delete",
            entityId: subtask.id,
            payload: {
              taskId: subtask.taskId,
              subtaskId: subtask.id,
              before: withoutPendingOpId(subtask),
            },
          },
          subtask.pendingOpId as string | undefined,
        );
        return;
      }
      await invalidate();
    },
    onError: (error, _title, context) => {
      restore(context);
      toast.error(apiErrorMessage(error));
    },
  });
  const update = useMutation({
    mutationFn: async ({
      subtask,
      patch,
    }: {
      subtask: Subtask;
      patch: { title?: string; done?: boolean };
    }): Promise<Subtask> => {
      const ownerTaskId = subtask.taskId ?? (taskId as string);
      const before = { title: subtask.title, done: subtask.done };
      const queue = async (): Promise<Subtask> => {
        const record = await enqueueOutbox({
          kind: "subtask.update",
          entityId: subtask.id,
          payload: {
            taskId: ownerTaskId,
            subtaskId: subtask.id,
            patch,
            before,
          },
        });
        return {
          ...subtask,
          ...patch,
          pendingSync: true,
          pendingOpId: record?.opId,
        } as Subtask;
      };
      if (isOfflineNow()) return queue();
      try {
        return await subtaskApi.update(subtask, patch);
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async ({ subtask, patch }) => {
      const snapshot = snapshotTaskCaches(queryClient);
      upsertSubtaskInCaches(queryClient, {
        ...subtask,
        ...patch,
        ...(isOfflineNow() ? { pendingSync: true } : {}),
      } as Subtask);
      return { snapshot };
    },
    onSuccess: async (subtask, { subtask: original }) => {
      if (subtask.pendingSync === true) {
        upsertSubtaskInCaches(queryClient, withoutPendingOpId(subtask));
        toast("Saved on this device", {
          description: "The subtask edit will sync when Morrow reconnects.",
        });
        pushPendingUndo(
          `edit of subtask “${subtask.title}”`,
          {
            kind: "subtask.update",
            entityId: subtask.id,
            payload: {
              taskId: subtask.taskId,
              subtaskId: subtask.id,
              patch: {
                title: original.title,
                done: original.done,
              },
              before: { title: subtask.title, done: subtask.done },
            },
          },
          subtask.pendingOpId as string | undefined,
        );
        return;
      }
      await invalidate();
    },
    onError: (error, _variables, context) => {
      restore(context);
      toast.error(apiErrorMessage(error));
    },
  });
  const remove = useMutation({
    mutationFn: async (
      subtask: Subtask,
    ): Promise<{ queued: boolean; pendingOpId?: string }> => {
      const ownerTaskId = subtask.taskId ?? (taskId as string);
      const queue = async () => {
        const record = await enqueueOutbox({
          kind: "subtask.delete",
          entityId: subtask.id,
          payload: {
            taskId: ownerTaskId,
            subtaskId: subtask.id,
            before: subtask,
          },
        });
        return { queued: true, pendingOpId: record?.opId };
      };
      if (isOfflineNow()) return queue();
      try {
        await subtaskApi.remove(subtask);
        return { queued: false };
      } catch (error) {
        if (error instanceof TypeError) return queueAfterNetworkFallback(queue());
        throw error;
      }
    },
    onMutate: async (subtask) => {
      const snapshot = snapshotTaskCaches(queryClient);
      removeSubtaskFromCaches(
        queryClient,
        subtask.taskId ?? (taskId as string),
        subtask.id,
      );
      return { snapshot };
    },
    onSuccess: async (result, subtask) => {
      if (result?.queued) {
        toast("Saved on this device", {
          description: "The subtask deletion will sync when Morrow reconnects.",
        });
        pushPendingUndo(
          `deletion of subtask “${subtask.title}”`,
          {
            kind: "subtask.create",
            entityId: subtask.id,
            payload: {
              taskId: subtask.taskId ?? taskId,
              subtaskId: subtask.id,
              title: subtask.title,
              done: subtask.done,
              subtask,
            },
          },
          result.pendingOpId,
        );
        return;
      }
      await invalidate();
    },
    onError: (error, _subtask, context) => {
      restore(context);
      toast.error(apiErrorMessage(error));
    },
  });
  return { create, update, remove, busy: create.isPending || update.isPending || remove.isPending };
}

export function useAttachments(taskId: string | null) {
  return useQuery({
    queryKey: ["attachments", taskId ?? "__none__"],
    queryFn: () => attachmentApi.list(taskId as string),
    enabled: Boolean(taskId),
    staleTime: 10_000,
  });
}

export function useAttachmentMutations(taskId: string | null) {
  const queryClient = useQueryClient();
  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: ["attachments", taskId ?? "__none__"] });
  };
  const upload = useMutation({
    mutationFn: (file: File) => attachmentApi.upload(taskId as string, file),
    onSuccess: async (attachment: Attachment) => {
      await invalidate();
      toast.success("Attachment added.", { description: attachment.filename });
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
  const remove = useMutation({
    mutationFn: (attachment: Attachment) => attachmentApi.remove(attachment),
    onSuccess: async () => {
      await invalidate();
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
  return { upload, remove };
}

export function useCaptureTokens() {
  return useQuery({
    queryKey: ["capture-tokens"],
    queryFn: () => captureTokenApi.list(),
    staleTime: 15_000,
  });
}

export function useCaptureTokenMutations() {
  const queryClient = useQueryClient();
  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: ["capture-tokens"] });
  };
  const create = useMutation({
    mutationFn: ({
      name,
      kind = "capture",
    }: {
      name: string;
      kind?: CaptureTokenKind;
    }) => captureTokenApi.create(name, kind),
    onSuccess: async (token: CaptureToken) => {
      await invalidate();
      announce(
        `Created ${token.kind === "caldav" ? "CalDAV" : "capture"} token ${token.name}.`,
      );
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => captureTokenApi.revoke(id),
    onSuccess: async () => {
      await invalidate();
      toast.success("Capture token revoked.");
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
  return { create, revoke };
}

export function useSessions() {
  return useQuery({
    queryKey: ["sessions"],
    queryFn: () => authApi.sessions(),
    staleTime: 10_000,
  });
}

export function useSessionMutations() {
  const queryClient = useQueryClient();
  const revoke = useMutation({
    mutationFn: (id: string) => authApi.revokeSession(id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["sessions"] });
      toast.success("Session revoked.");
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
  const changePassword = useMutation({
    mutationFn: ({
      currentPassword,
      newPassword,
    }: {
      currentPassword: string;
      newPassword: string;
    }) => authApi.changePassword(currentPassword, newPassword),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ["sessions"] });
      toast.success("Password changed.", {
        description:
          result.revokedSessions && result.revokedSessions > 0
            ? `${result.revokedSessions} other session(s) signed out.`
            : "Other sessions were already signed out.",
      });
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
  return { revoke, changePassword };
}

export function useBackupImport() {
  const importBackup = useMutation({
    mutationFn: ({
      file,
      dryRun,
      confirm,
    }: {
      file: File;
      dryRun?: boolean;
      confirm?: string;
    }) => backupApi.import(file, { dryRun, confirm }),
    onSuccess: async (result, variables) => {
      if (!variables.dryRun) {
        // A real restore revokes every session server-side. Do not invalidate
        // mounted queries here: they would refetch with the now-dead cookie,
        // fire spurious 401 session-expired events, and race the caller's
        // deterministic endSession purge + redirect.
        toast.success("Backup restored.", {
          description: "Sign in again on other devices; push re-subscribes on this one.",
        });
      }
      return result;
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
  return importBackup;
}

/** Convenience for components that only need tag membership on a task. */
export function useTaskTagMembership(task: Task | null): Tag[] {
  return useTaskTags(task?.id ?? null);
}

/** Re-export the base query so a settings panel can refresh defaults. */
export { bootstrapQueryOptions, queryKeys };
