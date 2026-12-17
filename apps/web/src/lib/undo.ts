import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  activityApi,
  apiErrorMessage,
  isApiError,
  isConcurrencyError,
  isMissingRoute,
} from "@/api";
import { announce } from "./announce";
import { reportConflict } from "./conflict";
import type { OutboxKind, OutboxRecord } from "./idb";
import { invalidateTaskQueries, queryClient } from "./query";
import { applyQueuedOp, rollbackQueuedOp } from "./task-cache";
import { uuidv7 } from "./utils";

/**
 * Undo stack (plan §9).
 *
 * Cmd+Z asks the M3 activity history to undo the exact server change. Mutation
 * responses don't include the activity seq, so we look up the most recent
 * matching row for this entity/action. If history is unavailable (older
 * server), only safe local inverses run: create → delete, edit → restore
 * fields, snooze → clear snooze, non-recurring complete → reopen. Recurring
 * completion/skip cannot be faked locally and say so.
 */

export interface UndoRegistration {
  label: string;
  activityId?: string | number | null;
  /** Used to find this action in M3 activity history when no seq is returned. */
  entityId?: string;
  action?: string;
  fallback?: () => Promise<void>;
  /**
   * Pending-sync (outbox v3) undo. `pendingOpId` is the queued op that
   * produced the optimistic change; `queuedOp` is its serializable inverse.
   * Execution NEVER fakes a server-activity undo for a queued op:
   * - still-queued source (and no later op depends on it) → the source is
   *   cancelled outright and its optimistic effect rolled back locally;
   * - source already drained → the inverse is enqueued (FIFO after the
   *   source, revs propagate) and applied optimistically.
   * Both fields are plain data, so the entry survives reload via
   * sessionStorage cleanup paths that persist the undo stack.
   */
  pendingOpId?: string;
  queuedOp?: {
    kind: OutboxKind;
    entityId: string;
    payload: Record<string, unknown>;
  };
}

interface UndoEntry extends UndoRegistration {
  id: string;
  at: number;
}

const UNDO_EVENT = "morrow:undo";
const STORAGE_KEY = "morrow.undo.v1";
const MAX_ENTRIES = 20;

/**
 * Only serializable fields survive a reload. Fallback closures cannot, so a
 * restored entry always goes through the activity history endpoint.
 */
function loadStack(): UndoEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (entry): entry is UndoEntry =>
          Boolean(entry) &&
          typeof entry === "object" &&
          typeof (entry as UndoEntry).id === "string" &&
          typeof (entry as UndoEntry).label === "string" &&
          typeof (entry as UndoEntry).at === "number",
      )
      .slice(0, MAX_ENTRIES);
  } catch {
    return [];
  }
}

let stack: UndoEntry[] = loadStack();
let sequence = stack.length;

function persist(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(
        stack.map(
          ({ id, label, activityId, entityId, action, pendingOpId, queuedOp, at }) => ({
            id,
            label,
            activityId,
            entityId,
            action,
            pendingOpId,
            queuedOp,
            at,
          }),
        ),
      ),
    );
  } catch {
    // Storage can be full/disabled; the in-memory stack still works.
  }
}

function emit(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(UNDO_EVENT));
  }
}

export function pushUndo(entry: UndoRegistration): string {
  sequence += 1;
  const id = `undo-${sequence}`;
  stack = [
    { ...entry, id, at: Date.now() },
    ...stack,
  ].slice(0, MAX_ENTRIES);
  persist();
  emit();
  return id;
}

export function clearUndo(options: { removeStorage?: boolean } = {}): void {
  stack = [];
  if (options.removeStorage) {
    if (typeof window !== "undefined") {
      try {
        window.sessionStorage.removeItem(STORAGE_KEY);
      } catch {
        // Storage can be disabled; the in-memory stack is still cleared.
      }
    }
  } else {
    persist();
  }
  emit();
}

/**
 * Register undo for an offline-queued op (outbox v3). `queuedOp` is the
 * inverse to enqueue when the source op has already drained; it may be
 * omitted for inverses that are only safe while the source is still queued
 * (delete → recreate hits the server tombstone once drained), in which case
 * post-drain undo honestly reports unavailable instead of faking it.
 */
export function pushPendingUndo(
  label: string,
  queuedOp: UndoRegistration["queuedOp"],
  pendingOpId?: string,
): string {
  return pushUndo({ label, queuedOp, pendingOpId });
}

export function peekUndo(): UndoEntry | undefined {
  return stack[0];
}

/**
 * Poll `isReplaying` until the outbox replay settles (or `timeoutMs`
 * elapses). Queued undo uses this before its cancel-in-place decision: while
 * a replay is in flight the source op may be about to be applied and
 * deleted, and cancelling + rolling back optimistically in that window
 * would diverge from the server. Resolves true when settled in time.
 */
export async function waitForOutboxReplayToSettle(
  isReplaying: () => boolean,
  timeoutMs = 3_000,
  pollMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(timeoutMs, 0);
  while (isReplaying()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(Math.max(pollMs, 1), remaining));
    });
  }
  return true;
}

export async function undoLast(): Promise<boolean> {
  const entry = stack[0];
  if (!entry) {
    toast("Nothing to undo", {
      description: "Actions you take in this session will appear here.",
    });
    return false;
  }
  return undoEntry(entry);
}

/**
 * Undo one specific stack entry. A toast carries the id it was created with,
 * so clicking Undo on an older toast cannot pop a newer action instead.
 */
export async function undoById(id: string): Promise<boolean> {
  const entry = stack.find((candidate) => candidate.id === id);
  if (!entry) {
    toast("That change is no longer undoable", {
      description: "It may have expired or already been undone.",
    });
    return false;
  }
  return undoEntry(entry);
}

async function undoEntry(entry: UndoEntry): Promise<boolean> {
  const finish = (): void => {
    stack = stack.filter((candidate) => candidate.id !== entry.id);
    persist();
    emit();
  };

  const succeed = (): true => {
    finish();
    announce(`Undid ${entry.label}.`);
    toast.success(`Undid ${entry.label}`);
    return true;
  };

  const useFallback = async (): Promise<boolean> => {
    if (!entry.fallback) {
      toast("Undo isn’t available locally for that change", {
        description:
          "Activity history isn’t reachable on this server, and this action has no safe local inverse.",
      });
      return false;
    }
    try {
      await entry.fallback();
      await invalidateTaskQueries(queryClient);
      return succeed();
    } catch (error) {
      if (
        isConcurrencyError(error) ||
        (isApiError(error) && error.status === 409)
      ) {
        reportConflict({
          kind: "stale",
          title: "Undo needs a fresh copy",
          message:
            "This task changed after the action you are undoing. Reload first, then try again.",
          reload: async () => {
            await invalidateTaskQueries(queryClient);
          },
        });
      } else {
        toast.error(apiErrorMessage(error));
      }
      return false;
    }
  };

  // Pending-sync ops short-circuit before any activity lookup: the server
  // has not seen (or has only just seen) the change, so an activity-seq undo
  // would target the wrong row — or none at all.
  if (entry.pendingOpId !== undefined || entry.queuedOp) {
    try {
      // Dynamic import: outbox is a heavy module (IDB/locks) and several
      // test harnesses mock it partially; only queued undo needs it.
      const outbox = await import("./outbox");
      const listRecords = async (): Promise<OutboxRecord[]> =>
        typeof outbox.listOutbox === "function" ? await outbox.listOutbox() : [];
      const isReplaying = (): boolean =>
        typeof outbox.outboxIsReplaying === "function"
          ? outbox.outboxIsReplaying()
          : false;
      const findSource = (records: OutboxRecord[]): OutboxRecord | undefined =>
        entry.pendingOpId
          ? records.find((record) => record.opId === entry.pendingOpId)
          : undefined;
      const hasDependentsOf = (
        records: OutboxRecord[],
        source: OutboxRecord,
      ): boolean => {
        const sourceIndex = records.findIndex(
          (record) => record.opId === source.opId,
        );
        if (sourceIndex < 0) return false;
        return records
          .slice(sourceIndex + 1)
          .some(
            (record) =>
              record.entityId === source.entityId ||
              JSON.stringify(record.payload).includes(source.entityId),
          );
      };
      let records = await listRecords();
      let source = findSource(records);
      let sourceStillQueued = source !== undefined;
      // Queued-undo race: a replay in flight may be applying this very op.
      // Defer (bounded settle poll) and re-read before deciding — cancelling
      // + rolling back an op the server is about to apply would diverge.
      // After the poll: still queued → cancel as before; gone (applied) →
      // fall through to the FIFO inverse enqueue instead of rollback.
      if (source && isReplaying()) {
        await waitForOutboxReplayToSettle(isReplaying, 3_000);
        records = await listRecords();
        source = findSource(records);
        sourceStillQueued = source !== undefined;
      }
      if (source) {
        // Cancel-in-place is only sound when no later queued op depends on
        // this one's effect (e.g. a task created in a queued list). With
        // dependents, fall through to the FIFO inverse enqueue below.
        if (!hasDependentsOf(records, source)) {
          // Re-read existence (and dependents) immediately before deleting,
          // under the shared morrow-outbox WebLock when available: the lock
          // helper is exported by outbox.ts and reached via this same
          // dynamic import, so taking it here adds no static cycle and
          // makes check+delete atomic against a concurrent drain. Where a
          // harness provides no lock helper, the settle poll + this fresh
          // re-read under the replay flag is the fallback.
          let cancelled: OutboxRecord | undefined;
          const cancelIfStillQueued = async (): Promise<void> => {
            const freshRecords = await listRecords();
            const fresh = findSource(freshRecords);
            if (!fresh) {
              sourceStillQueued = false;
              return;
            }
            sourceStillQueued = true;
            if (hasDependentsOf(freshRecords, fresh)) return;
            if (typeof outbox.deleteOutbox === "function") {
              await outbox.deleteOutbox(fresh.opId);
            }
            cancelled = fresh;
          };
          if (typeof outbox.withOutboxLock === "function") {
            await outbox.withOutboxLock(cancelIfStillQueued);
          } else {
            await cancelIfStillQueued();
          }
          if (cancelled) {
            rollbackQueuedOp(queryClient, cancelled);
            return succeed();
          }
          // Applied (or gained dependents) between the reads: fall through
          // to the inverse enqueue below rather than rolling back locally.
        }
      }
      if (entry.queuedOp) {
        let inverse = entry.queuedOp;
        if (
          !sourceStillQueued &&
          inverse.payload &&
          typeof inverse.payload === "object" &&
          Object.prototype.hasOwnProperty.call(inverse.payload, "rev")
        ) {
          // The source op already drained (e.g. replayed after reconnect),
          // so its parked revision is stale. Strip it: the outbox resolves
          // the current task/collection revision at replay time instead of
          // sending an old If-Match that 412s and wedges the whole queue.
          const { rev: _staleRev, ...rest } = inverse.payload;
          inverse = { ...inverse, payload: rest };
        }
        if (inverse.kind === "settings.patch") {
          // A before-value may be absent (key was unset pre-edit); dropping
          // undefined entries keeps the inverse queueable. With nothing
          // left, the prior state cannot be expressed as a patch.
          const patch =
            inverse.payload["patch"] &&
            typeof inverse.payload["patch"] === "object"
              ? (inverse.payload["patch"] as Record<string, unknown>)
              : {};
          const cleanPatch = Object.fromEntries(
            Object.entries(patch).filter(([, value]) => typeof value === "string"),
          );
          if (Object.keys(cleanPatch).length === 0) {
            toast("Undo isn’t available for that queued change anymore", {
              description:
                "It already synced, and this change has no safe inverse to queue.",
            });
            return false;
          }
          inverse = {
            ...inverse,
            payload: { ...inverse.payload, patch: cleanPatch },
          };
        }
        if (inverse.kind === "subtask.create") {
          // Post-drain inverse of a subtask delete: the original id is
          // tombstoned server-side, so recreate under a fresh id (a subtask
          // has no inbound references, unlike tags/lists/tasks).
          const freshId = uuidv7();
          const subtask =
            inverse.payload["subtask"] &&
            typeof inverse.payload["subtask"] === "object"
              ? (inverse.payload["subtask"] as Record<string, unknown>)
              : {};
          inverse = {
            kind: inverse.kind,
            entityId: freshId,
            payload: {
              ...inverse.payload,
              subtaskId: freshId,
              subtask: { ...subtask, id: freshId },
            },
          };
        }
        const record =
          typeof outbox.enqueueOutbox === "function"
            ? await outbox.enqueueOutbox(inverse)
            : null;
        if (record) applyQueuedOp(queryClient, record);
        // Kick a drain when online; offline this is a queued no-op and the
        // inverse rides the next online/visibility replay (FIFO rev
        // propagation still applies). Deliberately no cache invalidation:
        // a refetch now would overwrite the optimistic inverse.
        if (typeof outbox.replayOutbox === "function") {
          void outbox.replayOutbox().catch(() => undefined);
        }
        return succeed();
      }
      toast("Undo isn’t available for that queued change anymore", {
        description:
          "It already synced, and this change has no safe inverse to queue.",
      });
      return false;
    } catch (error) {
      toast.error(apiErrorMessage(error));
      return false;
    }
  }

  if (entry.activityId !== null && entry.activityId !== undefined) {
    try {
      await activityApi.undo(entry.activityId);
      await invalidateTaskQueries(queryClient);
      return succeed();
    } catch (error) {
      if (!isMissingRoute(error)) {
        toast.error(apiErrorMessage(error));
        return false;
      }
    }
  }

  if (entry.entityId && entry.action) {
    try {
      // Search from the newest activity row. The bootstrap cursor is the
      // current max seq, and the server's cursor is exclusive (`seq < cursor`),
      // so subtracting 30 skipped the action that was just performed.
      const seq = await activityApi.undoLatest({
        entityId: entry.entityId,
        action: entry.action,
        fromCursor: 0,
      });
      if (seq !== null) {
        await invalidateTaskQueries(queryClient);
        return succeed();
      }
    } catch (error) {
      if (!isMissingRoute(error)) {
        toast.error(apiErrorMessage(error));
        return false;
      }
    }
  }

  return useFallback();
}

export function useUndoState(): {
  canUndo: boolean;
  label: string | null;
  undo: () => Promise<boolean>;
} {
  const [entry, setEntry] = useState<UndoEntry | undefined>(() => stack[0]);
  useEffect(() => {
    const refresh = () => setEntry(stack[0]);
    window.addEventListener(UNDO_EVENT, refresh);
    refresh();
    return () => window.removeEventListener(UNDO_EVENT, refresh);
  }, []);
  return {
    canUndo: Boolean(entry),
    label: entry?.label ?? null,
    undo: undoLast,
  };
}
