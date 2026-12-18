import {
  ApiError,
  api,
  apiErrorMessage,
  apiFetch,
  dailyNotesApi,
  ifMatchHeaders,
  isApiError,
  isConflict,
  taskApi,
  type CreateTaskInput,
} from "@/api";
import { getDb, type OutboxRecord } from "./idb";
import { taskOccurrenceKey } from "./format";
import { invalidateTaskQueries, queryClient } from "./query";
import {
  consumeClearLocalTaskStateFailure,
  resetClearLocalTaskStateFailure,
} from "./storage";
import { rollbackQueuedOp } from "./task-cache";
import { uuidv7 } from "./utils";
import { reconcileWorkspaceState } from "./workspace-sync";
import { evaluateWorkspaceStamp, readWorkspaceStamp } from "./workspace-state";

/**
 * Offline outbox (plan §7, extended in v3).
 *
 * Task writes (`create|update|complete|snooze|skip|delete`) plus subtask,
 * tag, task-tag, list, daily-note, and limited settings writes are queued
 * FIFO in IndexedDB (v3 store, `kind` discriminates) and replayed on launch,
 * `online`, and `visibilitychange`. Replay is serialized across tabs with
 * Web Locks and MUST run before bootstrap so a fresh snapshot cannot
 * overwrite an unacked local change. Conflicts (409/412/428) stop the queue
 * and surface in the outbox panel; nothing is silently discarded or
 * last-write-wins. Ops without a server revision (subtasks, task-tag sets,
 * daily notes, settings) have no 412 path — on replay they simply apply
 * (last-write-wins by FIFO order). Offline/error stops retry on an in-page
 * exponential backoff timer (see below); conflicts never auto-retry.
 * Enqueue also registers a one-shot Background Sync wake-up where supported.
 *
 * Payload conventions (all carry `before*` snapshots where a local rollback
 * or pending undo needs them, and `rev` where the endpoint requires
 * If-Match; a successful replay propagates its rev onto later queued ops
 * for the same entity):
 * - task kinds: `{patch?|occurrenceKey?|until?, rev?, taskTitle, before?}`
 * - `subtask.create` entity=subtaskId `{taskId, subtaskId, title, done?, subtask}`
 * - `subtask.update` entity=subtaskId `{taskId, subtaskId, patch, before}`
 * - `subtask.delete` entity=subtaskId `{taskId, subtaskId, before}`
 * - `tag.create` entity=tagId `{tag:{id,name,color}}` (client-supplied id)
 * - `tag.update` entity=tagId `{patch, rev?, before}` (If-Match when rev known)
 * - `tag.delete` entity=tagId `{rev?, before}`
 * - `task-tags.set` entity=taskId `{taskId, tagIds, tags?, beforeTagIds, beforeTags?}`
 * - `list.create` entity=listId `{...CreateListInput}` (client-supplied UUIDv7
 *   id, so queued tasks referencing the list need no id remap)
 * - `list.update` entity=listId `{patch, rev, before}` (parked rev; 412 stops)
 * - `list.delete` entity=listId `{rev, before}`
 * - `list.clear-checked` entity=listId `{rev}` (If-Match; no local rollback)
 * - `daily-note.put` entity=date `{date, content, beforeContent, rev?}`
 *   (coalesced: a re-enqueue for the same date replaces the queued op in place)
 * - `settings.patch` entity=`settings`|`me` `{target, patch, before}` —
 *   allowlist-only scalar prefs, enforced at enqueue AND at replay.
 */

export const OUTBOX_REPLAY_ENABLED = true;
const LAST_SYNCED_KEY = "morrow.outbox.lastSyncedAt";

let replaying = false;
let inFlightReplay: Promise<ReplayResult> | null = null;
/**
 * Dirty flag for the replay loop (mirrors query-persistence `writeAgain`):
 * set when an enqueue (or a coalesced replay call) lands while a replay is
 * in flight, so the runner takes another pass over the queue after the
 * current one settles instead of leaving the new op stranded until the
 * next online/visibility kick.
 */
let replayAgain = false;

/**
 * Set at launch when a decided workspace reset could not purge the previous
 * workspace's queue: every replay in this tab session then stops before any
 * network write (`stoppedBy: "aborted"`), leaving the ops queued for the
 * next launch's purge retry. Cleared by `resetLaunchOutboxState`.
 */
let launchReplayAborted = false;

export function outboxIsReplaying(): boolean {
  return replaying;
}

function setReplaying(value: boolean): void {
  replaying = value;
  notifyOutboxChanged();
}

export type OutboxKind = OutboxRecord["kind"];

export interface EnqueueInput {
  kind: OutboxKind;
  entityId: string;
  payload: Record<string, unknown>;
}

/* -------------------------------------------------------------------------- */
/* Settings queue allowlist (v3)                                               */
/* -------------------------------------------------------------------------- */

/**
 * The ONLY settings keys that may ever sit in the offline queue: scalar,
 * non-secret, non-step-up preferences. `timezone` is the account timezone
 * when `target` is `"me"` (PATCH /api/me) and the workspace default timezone
 * when `target` is `"settings"` (PATCH /api/settings). Everything else —
 * Hermes/MCP keys (step-up), tokens, passwords, quiet hours, arbitrary
 * objects — must fail offline with the existing toast, never queue.
 */
export const SETTINGS_PATCH_ALLOWLIST = [
  "theme",
  "timezone",
  "defaultRemindTime",
] as const;

const SETTINGS_ALLOWLIST_SET = new Set<string>(SETTINGS_PATCH_ALLOWLIST);

/** True when every key is allowlisted and every value is a scalar string. */
export function isQueueableSettingsPatch(
  patch: Record<string, unknown> | null | undefined,
): patch is Record<string, unknown> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return false;
  const keys = Object.keys(patch);
  if (keys.length === 0) return false;
  return keys.every(
    (key) =>
      SETTINGS_ALLOWLIST_SET.has(key) && typeof patch[key] === "string",
  );
}

/** Replay-side belt: keep only allowlisted scalar keys for the target. */
export function filterSettingsPatch(
  patch: Record<string, unknown>,
  target: "settings" | "me",
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of SETTINGS_PATCH_ALLOWLIST) {
    if (target === "me" && key !== "timezone") continue;
    if (typeof patch[key] === "string") out[key] = patch[key];
  }
  return out;
}

const TASK_OUTBOX_KINDS = new Set<string>([
  "create",
  "update",
  "complete",
  "snooze",
  "skip",
  "delete",
]);

const REV_OUTBOX_KINDS = new Set<string>([
  "tag.update",
  "tag.delete",
  "list.update",
  "list.delete",
  "list.clear-checked",
]);

/**
 * Delete-like kinds whose target being 404/410 on replay means the write
 * already applied (or there is nothing left to delete). Treating those as
 * success prevents a lost delete response from wedging the whole queue.
 */
const MISSING_OK_OUTBOX_KINDS = new Set<string>([
  "delete",
  "subtask.delete",
  "tag.delete",
  "list.delete",
  "list.clear-checked",
]);

function isAlreadyGoneError(kind: string, error: unknown): boolean {
  return (
    MISSING_OK_OUTBOX_KINDS.has(kind) &&
    isApiError(error) &&
    (error.status === 404 || error.status === 410)
  );
}

/** Network/5xx and explicit transient 4xx retry with backoff; other 4xx are
 * permanent validation/policy failures that should stop for user action. */
export function isRetryableOutboxError(error: unknown): boolean {
  if (!isApiError(error)) return true;
  if (error.status >= 500) return true;
  return error.status === 408 || error.status === 429;
}

export type ReplayStop =
  | "disabled"
  | "offline"
  | "conflict"
  | "error"
  | "empty"
  /** Launch replay aborted: a decided workspace reset could not purge the
   * previous workspace's queue, so this session must not replay it. */
  | "aborted";

export interface ReplayResult {
  replayed: number;
  remaining: number;
  conflicts: number;
  stoppedBy?: ReplayStop;
}

function notifyOutboxChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("morrow:outbox"));
  }
}

function recordSyncedNow(): void {
  try {
    localStorage.setItem(LAST_SYNCED_KEY, new Date().toISOString());
  } catch {
    // Storage may be unavailable; the in-memory event still refreshes the UI.
  }
  notifyOutboxChanged();
}

export function lastSyncedAt(): string | null {
  try {
    return localStorage.getItem(LAST_SYNCED_KEY);
  } catch {
    return null;
  }
}

/** One-shot Background Sync tag registered on enqueue (see sw.ts `sync`). */
export const OUTBOX_SYNC_TAG = "morrow-outbox";

interface SyncCapableRegistration {
  sync?: { register: (tag: string) => Promise<void> };
}

/**
 * Register the one-shot `morrow-outbox` Background Sync wake-up when the
 * queue is non-empty. Feature-detected (`sync` in registration): browsers
 * without a SyncManager (e.g. iOS Safari) are a no-op, and every failure —
 * permission denied, quota, no active registration yet — is swallowed; the
 * in-page triggers/backoff remain the primary drain path. The SW handler is
 * page-mediated (it only postMessages clients to call `replayOutbox()`), so
 * registration here never replays from the worker itself.
 */
export async function registerOutboxBackgroundSync(): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      return false;
    }
    const serviceWorker = navigator.serviceWorker as unknown as {
      ready?: Promise<unknown>;
      getRegistration?: () => Promise<unknown>;
    };
    const registration = (
      serviceWorker.ready
        ? await serviceWorker.ready
        : await serviceWorker.getRegistration?.()
    ) as SyncCapableRegistration | undefined;
    if (
      !registration ||
      !("sync" in registration) ||
      !registration.sync ||
      typeof registration.sync.register !== "function"
    ) {
      return false;
    }
    if ((await getOutboxCount()) === 0) return false;
    await registration.sync.register(OUTBOX_SYNC_TAG);
    return true;
  } catch {
    return false;
  }
}

function numericOrd(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nextSequencedOrd(records: Array<{ ord?: number }>): number {
  const maxOrd = records.reduce(
    (max, row) => Math.max(max, numericOrd(row.ord) ?? 0),
    0,
  );
  const legacyCount = records.filter(
    (row) => numericOrd(row.ord) === undefined,
  ).length;
  return Math.max(maxOrd, legacyCount) + 1;
}

export async function enqueueOutbox(input: EnqueueInput): Promise<OutboxRecord> {
  // Settings writes are allowlist-gated at the queue door: a step-up or
  // secret-bearing key must never be parked offline (the mutation surfaces
  // the usual offline failure toast instead).
  if (input.kind === "settings.patch") {
    const patch = input.payload["patch"] as Record<string, unknown> | undefined;
    if (!isQueueableSettingsPatch(patch)) {
      throw new TypeError(
        "This setting cannot be saved offline. Reconnect and try again.",
      );
    }
  }
  const makeRecord = (): OutboxRecord => ({
    opId: uuidv7(),
    kind: input.kind,
    entityId: input.entityId,
    payload: input.payload,
    createdAt: new Date().toISOString(),
    attempts: 0,
  });
  const finishEnqueue = (record: OutboxRecord): OutboxRecord => {
    if (inFlightReplay) replayAgain = true;
    notifyOutboxChanged();
    // Wake the page via one-shot Background Sync when connectivity returns;
    // fire-and-forget, unsupported/denied registration is a silent no-op.
    void registerOutboxBackgroundSync();
    return record;
  };
  if (input.kind === "daily-note.put") {
    // Coalesce by date: the latest content replaces the queued op in place
    // (same opId/ord), keeping the earliest `beforeContent` so discard and
    // pending-undo rollback return to the pre-offline text, not an
    // intermediate autosave. No stacking, latest wins. The read+write runs
    // under the shared outbox Web Lock and inside one IndexedDB readwrite
    // transaction so concurrent tabs cannot both observe "no queued note"
    // (or race a replay snapshot) and lose an edit.
    const date = input.entityId;
    const content = input.payload["content"];
    if (typeof date !== "string" || date === "" || typeof content !== "string") {
      throw new TypeError("Daily note content is required.");
    }
    return withOutboxLock(async () => {
      const db = await getDb();
      const coalesceExisting = (
        existing: OutboxRecord,
      ): OutboxRecord => {
        const payload: Record<string, unknown> = { ...input.payload };
        const earliestBefore = existing.payload["beforeContent"];
        if (typeof earliestBefore === "string") {
          payload["beforeContent"] = earliestBefore;
        }
        return {
          ...existing,
          payload,
          attempts: 0,
          conflict: false,
          lastError: undefined,
        };
      };
      if (typeof db.transaction === "function") {
        const tx = db.transaction("outbox", "readwrite");
        const all = (await tx.store.getAll()) as OutboxRecord[];
        const existing = all.find(
          (candidate) =>
            candidate.kind === "daily-note.put" &&
            candidate.entityId === date,
        );
        // While a replay is in flight its snapshot may already hold the
        // queued op; rewriting it in place would be deleted by that pass
        // unreplayed. Stack instead — the dirty-flag follow-up pass applies
        // the newer text.
        if (existing && !inFlightReplay) {
          const updated = coalesceExisting(existing);
          await tx.store.put(updated);
          await tx.done;
          return finishEnqueue(updated);
        }
        const record = makeRecord();
        record.ord = nextSequencedOrd(all);
        await tx.store.add(record);
        await tx.done;
        return finishEnqueue(record);
      }
      // Fallback for IDB-shaped harnesses without transactions.
      let all: OutboxRecord[] = [];
      try {
        all = await db.getAllFromIndex("outbox", "by-created");
      } catch {
        all = [];
      }
      const existing = all.find(
        (candidate) =>
          candidate.kind === "daily-note.put" && candidate.entityId === date,
      );
      if (existing && !inFlightReplay) {
        const updated = coalesceExisting(existing);
        await db.put("outbox", updated);
        return finishEnqueue(updated);
      }
      const record = makeRecord();
      record.ord = nextSequencedOrd(all);
      await db.add("outbox", record);
      return finishEnqueue(record);
    });
  }
  const record = makeRecord();
  const db = await getDb();
  if (typeof db.transaction === "function") {
    // Assign `ord` inside the write transaction as max-existing + 1, read
    // with a single `prev` cursor on the by-ord index, so two tabs (Web
    // Locks serialize replay, but enqueues race) and same-millisecond
    // enqueues still get a strict FIFO sequence. Same-timestamp ops are
    // ordered by `ord` in listOutbox, never by the tie-prone timestamp.
    const tx = db.transaction("outbox", "readwrite");
    const last = await tx.store.index("by-ord").openCursor(null, "prev");
    const lastOrd = numericOrd(last?.value.ord);
    if (lastOrd !== undefined) {
      record.ord = lastOrd + 1;
    } else {
      // Legacy window: rows exist but none carry an ord yet (pre-v2
      // fixtures). Sequence past all of them by count.
      const all = await tx.store.getAll();
      record.ord = nextSequencedOrd(all);
    }
    await tx.store.add(record);
    await tx.done;
  } else {
    // Fallback for IDB-shaped harnesses without transactions (older test
    // fakes): sequence from a plain scan instead of failing the enqueue.
    let existing: OutboxRecord[] = [];
    try {
      existing = await db.getAllFromIndex("outbox", "by-created");
    } catch {
      existing = [];
    }
    record.ord = nextSequencedOrd(existing);
    await db.add("outbox", record);
  }
  return finishEnqueue(record);
}

/**
 * Replay order: `ord` ascending when both rows carry one (the v2 normal
 * case, authoritative even across clock skew). Legacy rows without `ord`
 * (only reachable before/without the v2 migration) fall back to
 * `createdAt`; JS sort stability then preserves the by-created index
 * order for exact ties.
 */
function compareOutboxRecords(a: OutboxRecord, b: OutboxRecord): number {
  const aOrd = numericOrd(a.ord);
  const bOrd = numericOrd(b.ord);
  if (aOrd !== undefined && bOrd !== undefined && aOrd !== bOrd) {
    return aOrd - bOrd;
  }
  const byCreated = a.createdAt.localeCompare(b.createdAt);
  if (byCreated !== 0) return byCreated;
  if (aOrd !== undefined && bOrd === undefined) return -1;
  if (aOrd === undefined && bOrd !== undefined) return 1;
  return 0;
}

export async function listOutbox(): Promise<OutboxRecord[]> {
  try {
    const db = await getDb();
    const records = await db.getAllFromIndex("outbox", "by-created");
    return [...records].sort(compareOutboxRecords);
  } catch {
    return [];
  }
}

export async function getOutboxCount(): Promise<number> {
  try {
    const db = await getDb();
    return await db.count("outbox");
  } catch {
    return 0;
  }
}

export async function getOutboxConflicts(): Promise<number> {
  const records = await listOutbox();
  return records.filter((record) => record.conflict).length;
}

export async function deleteOutbox(opId: string): Promise<void> {
  const db = await getDb();
  await db.delete("outbox", opId);
  notifyOutboxChanged();
}

export async function discardOutbox(opId: string): Promise<ReplayResult> {
  // Capture the record first so its optimistic cache effect can be rolled
  // back from the `before` snapshot parked in its payload (subtask/tag/list
  // caches are not covered by the panel's bootstrap invalidation alone).
  let discarded: OutboxRecord | undefined;
  try {
    discarded = (await listOutbox()).find((record) => record.opId === opId);
  } catch {
    discarded = undefined;
  }
  await deleteOutbox(opId);
  if (discarded) {
    try {
      rollbackQueuedOp(queryClient, discarded);
    } catch {
      // Cache rollback is best-effort; the panel's refetch reconciles.
    }
  }
  // Discarding the conflicted head unblocks the queue: resume the drain
  // (the same replay the "Sync now" button runs) so operations queued
  // behind the discarded one replay instead of waiting for a relaunch.
  // Replay still stops at the next conflict, preserving blocking
  // semantics. `replayOutbox` is a hoisted declaration below.
  return replayOutbox();
}

export async function markOutboxAttempt(
  opId: string,
  lastError: string,
  conflict = false,
): Promise<void> {
  const db = await getDb();
  const existing = await db.get("outbox", opId);
  if (!existing) return;
  await db.put("outbox", {
    ...existing,
    attempts: existing.attempts + 1,
    lastError,
    conflict: conflict || existing.conflict,
  });
  notifyOutboxChanged();
}

export async function clearOutboxConflict(opId: string): Promise<void> {
  const db = await getDb();
  const existing = await db.get("outbox", opId);
  if (!existing) return;
  await db.put("outbox", {
    ...existing,
    conflict: false,
    lastError: undefined,
  });
  notifyOutboxChanged();
}

function numericRev(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * A queued op normally carries the revision it was queued against. A chained
 * op on an offline-created task does not: the server has not assigned one yet.
 * Resolve it from the server after the create has replayed.
 */
async function revisionFor(record: OutboxRecord): Promise<number | undefined> {
  const stored = numericRev(record.payload["rev"]);
  if (stored !== undefined) return stored;
  const raw = await apiFetch<unknown>(
    `/tasks/${encodeURIComponent(record.entityId)}`,
  );
  return revFromResponse(raw);
}

/** Read the revision from a mutation response, falling back to a fresh GET. */
async function responseRev(
  response: { rev?: unknown } | undefined,
  taskId: string,
): Promise<number | undefined> {
  const rev = numericRev(response?.rev);
  if (rev !== undefined) return rev;
  try {
    return (await taskApi.get(taskId)).rev;
  } catch {
    return undefined;
  }
}

/** Rev from a raw row or a `{list|data|task|tag|note}` wrapped response. */
function revFromResponse(response: unknown): number | undefined {
  if (!response || typeof response !== "object") return undefined;
  const row = response as Record<string, unknown>;
  const direct = numericRev(row["rev"]);
  if (direct !== undefined) return direct;
  for (const key of ["list", "data", "task", "tag", "note", "subtask"]) {
    const nested = row[key];
    if (nested && typeof nested === "object") {
      const rev = numericRev((nested as Record<string, unknown>)["rev"]);
      if (rev !== undefined) return rev;
    }
  }
  return undefined;
}

function payloadRecord(record: OutboxRecord, key: string): Record<string, unknown> {
  const value = record.payload[key];
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function rowsFrom(response: unknown, key: string): Array<Record<string, unknown>> {
  if (Array.isArray(response)) return response as Array<Record<string, unknown>>;
  if (response && typeof response === "object") {
    const rows = (response as Record<string, unknown>)[key];
    if (Array.isArray(rows)) return rows as Array<Record<string, unknown>>;
  }
  return [];
}

/**
 * Current rev for a list/tag from its collection endpoint. Used only when a
 * queued rev-bearing op has no parked/propagated rev (chained ops normally
 * inherit one via propagateRevision); a failure resolves to undefined so
 * the write goes out without If-Match and the server's 428 stops the queue
 * as a conflict instead of us guessing.
 */
async function fetchCollectionRev(
  path: "/lists" | "/tags",
  key: "lists" | "tags",
  entityId: string,
): Promise<number | undefined> {
  try {
    const raw = await apiFetch<unknown>(path);
    const row = rowsFrom(raw, key).find((candidate) => candidate["id"] === entityId);
    return numericRev(row?.["rev"]);
  } catch {
    return undefined;
  }
}

async function revisionForListOrTag(
  record: OutboxRecord,
): Promise<number | undefined> {
  const stored = numericRev(record.payload["rev"]);
  if (stored !== undefined) return stored;
  return record.kind.startsWith("list.")
    ? fetchCollectionRev("/lists", "lists", record.entityId)
    : fetchCollectionRev("/tags", "tags", record.entityId);
}

async function replayOne(record: OutboxRecord): Promise<number | undefined> {
  const headers = { "Idempotency-Key": record.opId };
  switch (record.kind) {
    case "create": {
      const { taskTitle: _taskTitle, ...rest } = record.payload;
      const payload = {
        ...(rest as unknown as CreateTaskInput),
        id: (record.payload["id"] as string | undefined) ?? record.entityId,
      };
      const created = await taskApi.create(payload);
      return created.rev;
    }
    case "update": {
      const updated = await apiFetch<{ rev?: unknown }>(
        `/tasks/${encodeURIComponent(record.entityId)}`,
        {
          method: "PATCH",
          body: (record.payload["patch"] as Record<string, unknown>) ?? {},
          headers: {
            ...headers,
            ...ifMatchHeaders(await revisionFor(record)),
          },
        },
      );
      return responseRev(updated, record.entityId);
    }
    case "complete": {
      const completed = await apiFetch<{ rev?: unknown }>(
        `/tasks/${encodeURIComponent(record.entityId)}/complete`,
        {
          method: "POST",
          body: {
            occurrenceKey: record.payload["occurrenceKey"] ?? undefined,
          },
          headers: {
            ...headers,
            ...ifMatchHeaders(await revisionFor(record)),
          },
        },
      );
      return responseRev(completed, record.entityId);
    }
    case "snooze": {
      const snoozed = await apiFetch<{ rev?: unknown }>(
        `/tasks/${encodeURIComponent(record.entityId)}/snooze`,
        {
          method: "POST",
          body: { until: record.payload["until"] },
          headers: {
            ...headers,
            ...ifMatchHeaders(await revisionFor(record)),
          },
        },
      );
      return responseRev(snoozed, record.entityId);
    }
    case "skip": {
      const skipped = await apiFetch<{ rev?: unknown }>(
        `/tasks/${encodeURIComponent(record.entityId)}/skip`,
        {
          method: "POST",
          body: {
            occurrenceKey: record.payload["occurrenceKey"] ?? undefined,
          },
          headers: {
            ...headers,
            ...ifMatchHeaders(await revisionFor(record)),
          },
        },
      );
      return responseRev(skipped, record.entityId);
    }
    case "delete": {
      await apiFetch(`/tasks/${encodeURIComponent(record.entityId)}`, {
        method: "DELETE",
        headers: {
          ...headers,
          ...ifMatchHeaders(await revisionFor(record)),
        },
      });
      return undefined;
    }
    case "subtask.create": {
      // The subtask id is client-generated (the API accepts a supplied id),
      // so the optimistic row and the server row are the same entity — no
      // temp-id reconciliation needed, unlike a server-generated id.
      const subtask = payloadRecord(record, "subtask");
      const taskId =
        (record.payload["taskId"] as string | undefined) ??
        (subtask["taskId"] as string | undefined) ??
        "";
      const body: Record<string, unknown> = {
        id: record.entityId,
        title:
          (record.payload["title"] as string | undefined) ??
          (subtask["title"] as string | undefined) ??
          "",
      };
      const done = record.payload["done"] ?? subtask["done"];
      if (done !== undefined) body["done"] = done;
      const created = await apiFetch<unknown>(
        `/tasks/${encodeURIComponent(taskId)}/subtasks`,
        { method: "POST", body, headers },
      );
      return revFromResponse(created);
    }
    case "subtask.update": {
      // No rev on the subtask endpoints: a queued update simply applies
      // on replay (last-write-wins in FIFO order), never a 412.
      const updated = await apiFetch<unknown>(
        `/subtasks/${encodeURIComponent(record.entityId)}`,
        {
          method: "PATCH",
          body: payloadRecord(record, "patch"),
          headers,
        },
      );
      return revFromResponse(updated);
    }
    case "subtask.delete": {
      await apiFetch(`/subtasks/${encodeURIComponent(record.entityId)}`, {
        method: "DELETE",
        headers,
      });
      return undefined;
    }
    case "tag.create": {
      const tag = payloadRecord(record, "tag");
      const body: Record<string, unknown> = {
        id: record.entityId,
        name:
          (record.payload["name"] as string | undefined) ??
          (tag["name"] as string | undefined) ??
          "",
      };
      const color = record.payload["color"] ?? tag["color"];
      if (color !== undefined) body["color"] = color;
      const created = await apiFetch<unknown>("/tags", {
        method: "POST",
        body,
        headers,
      });
      return revFromResponse(created);
    }
    case "tag.update": {
      const updated = await apiFetch<unknown>(
        `/tags/${encodeURIComponent(record.entityId)}`,
        {
          method: "PATCH",
          body: payloadRecord(record, "patch"),
          headers: {
            ...headers,
            ...ifMatchHeaders(await revisionForListOrTag(record)),
          },
        },
      );
      return revFromResponse(updated);
    }
    case "tag.delete": {
      await apiFetch(`/tags/${encodeURIComponent(record.entityId)}`, {
        method: "DELETE",
        headers: {
          ...headers,
          ...ifMatchHeaders(await revisionForListOrTag(record)),
        },
      });
      return undefined;
    }
    case "task-tags.set": {
      const taskId =
        (record.payload["taskId"] as string | undefined) ?? record.entityId;
      const tagIds = Array.isArray(record.payload["tagIds"])
        ? (record.payload["tagIds"] as string[])
        : [];
      await apiFetch(`/tasks/${encodeURIComponent(taskId)}/tags`, {
        method: "PUT",
        body: { tagIds },
        headers,
      });
      return undefined;
    }
    case "list.create": {
      // CreateListInput.id is a required client UUIDv7 and the server honors
      // it, so a queued task create referencing this list id replays as-is
      // after this op (FIFO ord) — no id-remap pass exists or is needed.
      const source = payloadRecord(record, "list");
      const pick = (key: string) =>
        Object.prototype.hasOwnProperty.call(source, key)
          ? source[key]
          : record.payload[key];
      const body: Record<string, unknown> = { id: record.entityId };
      for (const key of [
        "name",
        "color",
        "mode",
        "pinned",
        "pinnedOrder",
        "headerNote",
        "headerNoteCollapsed",
      ]) {
        const value = pick(key);
        if (value !== undefined) body[key] = value;
      }
      const created = await apiFetch<unknown>("/lists", {
        method: "POST",
        body,
        headers,
      });
      return revFromResponse(created);
    }
    case "list.update": {
      const updated = await apiFetch<unknown>(
        `/lists/${encodeURIComponent(record.entityId)}`,
        {
          method: "PATCH",
          body: payloadRecord(record, "patch"),
          headers: {
            ...headers,
            ...ifMatchHeaders(await revisionForListOrTag(record)),
          },
        },
      );
      return revFromResponse(updated);
    }
    case "list.delete": {
      await apiFetch(`/lists/${encodeURIComponent(record.entityId)}`, {
        method: "DELETE",
        headers: {
          ...headers,
          ...ifMatchHeaders(await revisionForListOrTag(record)),
        },
      });
      return undefined;
    }
    case "list.clear-checked": {
      const cleared = await apiFetch<unknown>(
        `/lists/${encodeURIComponent(record.entityId)}/clear-checked`,
        {
          method: "POST",
          headers: {
            ...headers,
            ...ifMatchHeaders(await revisionForListOrTag(record)),
          },
        },
      );
      return revFromResponse(cleared);
    }
    case "daily-note.put": {
      const date =
        (record.payload["date"] as string | undefined) ?? record.entityId;
      const saved = await apiFetch<unknown>(
        `/daily-notes/${encodeURIComponent(date)}`,
        {
          method: "PUT",
          body: {
            content:
              typeof record.payload["content"] === "string"
                ? record.payload["content"]
                : "",
          },
          headers: {
            ...headers,
            ...ifMatchHeaders(numericRev(record.payload["rev"])),
          },
        },
      );
      return revFromResponse(saved);
    }
    case "settings.patch": {
      const target =
        record.payload["target"] === "me" || record.entityId === "me"
          ? "me"
          : "settings";
      const body = filterSettingsPatch(payloadRecord(record, "patch"), target);
      if (Object.keys(body).length === 0) {
        // Defense-in-depth: an allowlist-violating record (e.g. written by
        // an older build) must never reach the settings endpoints.
        throw new ApiError(
          422,
          { detail: "This setting cannot be saved offline." },
          "Settings patch contains no queueable keys.",
        );
      }
      await apiFetch(target === "me" ? "/me" : "/settings", {
        method: "PATCH",
        body,
        headers,
      });
      return undefined;
    }
    default:
      // Unknown/future kind from a newer build: drop nothing, stop nowhere —
      // runReplay has already deleted nothing; surface as a no-op success is
      // wrong, so throw a retryable error instead.
      throw new ApiError(
        422,
        { detail: `Unknown outbox op kind: ${record.kind}` },
        "Unknown outbox op kind.",
      );
  }
}

/**
 * A successful op advances the task revision. Later queued ops on the same
 * task must use that revision or they conflict with our own earlier write.
 * Persist the update so a reload before the next replay stays correct.
 */
async function propagateRevision(
  entityId: string,
  rev: number,
  operations: OutboxRecord[],
  fromIndex: number,
): Promise<void> {
  const db = await getDb();
  for (let index = fromIndex + 1; index < operations.length; index += 1) {
    const next = operations[index];
    if (!next || next.entityId !== entityId) continue;
    const stored = numericRev(next.payload["rev"]);
    // An update queued behind an offline create has no rev yet: it must still
    // inherit the server's, or the replay will 412.
    if (stored !== undefined && stored >= rev) continue;
    next.payload = { ...next.payload, rev };
    await db.put("outbox", next);
  }
}

/**
 * Re-validate a snapshot op against IndexedDB immediately before replaying
 * it: an undo-cancel or discard may have deleted it after the snapshot was
 * taken, and replaying a vanished op would resurrect a change the user
 * already took back. Returns the fresh row (latest propagated rev/payload),
 * `undefined` only when the row is positively gone, and the snapshot when
 * the read itself fails (preserving the pre-existing behavior).
 */
async function revalidateOutboxRecord(
  snapshot: OutboxRecord,
): Promise<OutboxRecord | undefined> {
  try {
    const db = await getDb();
    return await db.get("outbox", snapshot.opId);
  } catch {
    return snapshot;
  }
}

async function runReplay(): Promise<ReplayResult> {
  const empty = await getOutboxCount();
  if (!OUTBOX_REPLAY_ENABLED) {
    return { replayed: 0, remaining: empty, conflicts: 0, stoppedBy: "disabled" };
  }
  if (empty === 0) {
    return { replayed: 0, remaining: 0, conflicts: 0, stoppedBy: "empty" };
  }
  if (launchReplayAborted) {
    return {
      replayed: 0,
      remaining: empty,
      conflicts: await getOutboxConflicts(),
      stoppedBy: "aborted",
    };
  }

  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return {
      replayed: 0,
      remaining: empty,
      conflicts: await getOutboxConflicts(),
      stoppedBy: "offline",
    };
  }

  const operations = await listOutbox();
  let replayed = 0;

  for (let index = 0; index < operations.length; index += 1) {
    const operation = operations[index];
    if (!operation) continue;
    // Existence re-check immediately before replay: the snapshot may be
    // stale by now (undo-cancel / discard deleted this op mid-pass). A
    // vanished op is skipped and not counted as replayed.
    const current = await revalidateOutboxRecord(operation);
    if (!current) continue;
    try {
      const rev = await replayOne(current);
      await deleteOutbox(current.opId);
      replayed += 1;
      if (rev !== undefined) {
        await propagateRevision(current.entityId, rev, operations, index);
      }
    } catch (error) {
      if (isAlreadyGoneError(current.kind, error)) {
        // The delete already landed server-side (response lost) or its target
        // no longer exists: finish this idempotent op and keep draining.
        await deleteOutbox(current.opId);
        replayed += 1;
        continue;
      }
      const conflict = isConflict(error) || (isApiError(error) && error.status === 428);
      await markOutboxAttempt(operation.opId, apiErrorMessage(error), conflict);
      lastStopRetryable = isRetryableOutboxError(error);
      if (replayed > 0) recordSyncedNow();
      return {
        replayed,
        remaining: await getOutboxCount(),
        conflicts: await getOutboxConflicts(),
        stoppedBy: conflict
          ? "conflict"
          : isApiError(error) && error.status < 500
            ? "error"
            : "offline",
      };
    }
  }

  if (replayed > 0) recordSyncedNow();
  return {
    replayed,
    remaining: await getOutboxCount(),
    conflicts: await getOutboxConflicts(),
  };
}

/* -------------------------------------------------------------------------- */
/* In-page backoff retry (offline/error stops only)                            */
/* -------------------------------------------------------------------------- */

export const OUTBOX_BACKOFF_BASE_MS = 1_000;
export const OUTBOX_BACKOFF_MAX_MS = 30_000;

let backoffTimer: ReturnType<typeof setTimeout> | null = null;
let backoffAttempt = 0;
let lastStopRetryable = false;

/** Exponential delay for `attempt` (1s, 2s, 4s, …) plus up to +25% jitter, capped at 30s. */
export function outboxBackoffDelayMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const step = Math.min(
    OUTBOX_BACKOFF_MAX_MS,
    OUTBOX_BACKOFF_BASE_MS * 2 ** Math.min(Math.max(attempt, 0), 10),
  );
  return Math.min(
    OUTBOX_BACKOFF_MAX_MS,
    Math.round(step + random() * step * 0.25),
  );
}

/** Clear the pending retry and reset the attempt counter (success/conflict/unmount/purge). */
export function stopOutboxBackoffRetry(): void {
  if (backoffTimer !== null) {
    clearTimeout(backoffTimer);
    backoffTimer = null;
  }
  backoffAttempt = 0;
}

/** Test/lifecycle probe: is a backoff retry currently scheduled? */
export function outboxBackoffPending(): boolean {
  return backoffTimer !== null;
}

/**
 * Schedule the single retry timer after an offline/error stop. Coalescing:
 * scheduling clears any existing timer, and scheduling only ever happens at
 * replay settle (never concurrently with an in-flight pass), so retries
 * cannot storm. While `navigator.onLine` is false the fired replay still
 * runs, but `runReplay` early-returns without touching the network — the
 * offline state is respected and the next delay backs off further.
 */
function scheduleOutboxBackoffRetry(): void {
  if (!OUTBOX_REPLAY_ENABLED) return;
  if (backoffTimer !== null) clearTimeout(backoffTimer);
  const delay = outboxBackoffDelayMs(backoffAttempt);
  backoffAttempt += 1;
  backoffTimer = setTimeout(() => {
    backoffTimer = null;
    void replayOutbox().catch(() => undefined);
  }, delay);
}

/** Web Lock serializing every outbox drain/delete across tabs. */
export const OUTBOX_LOCK_NAME = "morrow-outbox";

/**
 * Run `fn` under the shared `morrow-outbox` Web Lock (single-tab fallback
 * where the Lock Manager is unavailable). Exported for the queued-undo
 * cancel path in undo.ts, which deletes a queued op while a replay may be
 * in flight in another tab: taking the same lock makes its existence
 * re-check + delete atomic against a concurrent drain. undo.ts reaches
 * this via its existing dynamic import of this module, so no static cycle.
 */
export async function withOutboxLock<T>(fn: () => Promise<T>): Promise<T> {
  if (
    typeof navigator !== "undefined" &&
    "locks" in navigator &&
    typeof navigator.locks?.request === "function"
  ) {
    return navigator.locks.request(OUTBOX_LOCK_NAME, fn);
  }
  return fn();
}

/**
 * Serialize replay across tabs with Web Locks. Falls back to a single-tab run
 * where the API is unavailable (older Safari).
 */
export function replayOutbox(): Promise<ReplayResult> {
  // Same-tab coalescing: online + visibilitychange (and the launch guard) can
  // fire together. Web Locks serializes across tabs, but on plain HTTP (where
  // the Lock Manager may be unavailable) two calls would race the queue. A
  // coalesced call still marks the queue dirty so ops enqueued during the
  // in-flight pass get a follow-up pass (see run below).
  if (inFlightReplay) {
    replayAgain = true;
    return inFlightReplay;
  }

  // Whether the most recent pass ended on a clean drain (or an empty pass
  // that raced an enqueue). Reset at the top of every pass so a throwing
  // pass can never inherit the previous pass's clean verdict.
  let cleanDrain = false;
  // Stopped-by of the most recent pass, for the backoff decision at settle.
  let lastStoppedBy: ReplayStop | undefined;
  let settledResult: ReplayResult | null = null;

  const run = async (): Promise<ReplayResult> => {
    setReplaying(true);
    try {
      let combined: ReplayResult | null = null;
      for (;;) {
        replayAgain = false;
        cleanDrain = false;
        const result = await withOutboxLock(() => runReplay());
        combined = combined
          ? {
              replayed: combined.replayed + result.replayed,
              remaining: result.remaining,
              conflicts: result.conflicts,
              stoppedBy: result.stoppedBy,
            }
          : result;
        lastStoppedBy = result.stoppedBy;
        cleanDrain =
          result.stoppedBy === undefined || result.stoppedBy === "empty";
        if (!replayAgain) break;
        // A conflicted/error/offline head would fail identically on an
        // immediate retry (and re-marking it each pass would spin), so the
        // dirty flag only earns another pass after a clean drain (or an
        // empty pass that raced an enqueue).
        if (result.stoppedBy && result.stoppedBy !== "empty") break;
      }
      settledResult = combined as ReplayResult;
      return settledResult;
    } finally {
      setReplaying(false);
    }
  };

  inFlightReplay = run().finally(() => {
    inFlightReplay = null;
    // Backoff decision (single timer, coalesced with the dirty-loop below):
    // offline/error stops schedule the next retry; success/empty/conflict/
    // disabled clear any pending retry and reset the attempt counter.
    // Conflicts still stop for explicit user action in the outbox panel.
    if (
      lastStoppedBy === "offline" ||
      (lastStoppedBy === "error" && lastStopRetryable)
    ) {
      scheduleOutboxBackoffRetry();
    } else {
      stopOutboxBackoffRetry();
    }
    // Any replay trigger — App online/visibility, an in-page backoff retry,
    // or the SW background-sync kick — reaches the same cache refresh point.
    if (
      settledResult &&
      (settledResult.replayed > 0 ||
        settledResult.stoppedBy === "conflict" ||
        settledResult.stoppedBy === "error")
    ) {
      void invalidateTaskQueries(queryClient).catch(() => undefined);
    }
    // Settle-window re-kick: an enqueue (or coalesced replay call) that
    // completes after the loop's final `!replayAgain` check but before
    // `inFlightReplay` cleared above sets `replayAgain` with no loop left
    // to consume it, stranding its op until the next online/visibility
    // kick. When — and only when — the loop exited on a clean drain, reset
    // the flag and re-kick once; the new run's own loop then handles any
    // further dirties, so this cannot spin on a conflicted/offline head.
    // The re-kick is assigned to `inFlightReplay` synchronously inside this
    // same callback, and nothing writes the pointer after it, so the new
    // run's coalescing slot is never clobbered by this settling promise.
    if (cleanDrain && replayAgain) {
      replayAgain = false;
      // Fire-and-forget: this run's callers already received its result, so
      // swallow a re-kick failure instead of surfacing an unhandled rejection.
      void replayOutbox().catch(() => undefined);
    } else {
      // No re-kick (clean and undirtied, or a conflict/error/offline/throw
      // exit): drop any stale dirty flag so it cannot be mistaken for fresh
      // work by the next run's settle path.
      replayAgain = false;
    }
  });
  return inFlightReplay;
}

/**
 * Explicit "keep mine" retry for a conflicted queued operation: pull the
 * current revision, re-base the queued operation on it, clear the conflict,
 * then replay FIFO. The user made this choice in the outbox panel.
 */
export async function retryOutboxRecord(opId: string): Promise<ReplayResult> {
  const records = await listOutbox();
  const record = records.find((candidate) => candidate.opId === opId);
  if (!record) return { replayed: 0, remaining: 0, conflicts: 0, stoppedBy: "empty" };

  if (REV_OUTBOX_KINDS.has(record.kind)) {
    // List/tag rev-bearing ops re-base exactly like task ops: pull the
    // current rev from the collection endpoint, park it, clear, replay.
    const isList = record.kind.startsWith("list.");
    let rev: number | undefined;
    let fetchError: unknown;
    try {
      const raw = await apiFetch<unknown>(isList ? "/lists" : "/tags");
      const row = rowsFrom(raw, isList ? "lists" : "tags").find(
        (candidate) => candidate["id"] === record.entityId,
      );
      rev = numericRev(row?.["rev"]);
    } catch (error) {
      fetchError = error;
    }
    if (rev === undefined) {
      const missing =
        fetchError === undefined ||
        (isApiError(fetchError) &&
          (fetchError.status === 404 || fetchError.status === 410));
      if (!missing) throw fetchError;
      const isDelete =
        record.kind === "tag.delete" ||
        record.kind === "list.delete" ||
        record.kind === "list.clear-checked";
      if (isDelete) {
        // Nothing left to delete/clear on the server; drop the queued op.
        await deleteOutbox(opId);
        return replayOutbox();
      }
      await markOutboxAttempt(
        opId,
        isList
          ? "List no longer exists. Discard this change or reload."
          : "Tag no longer exists. Discard this change or reload.",
        true,
      );
      return {
        replayed: 0,
        remaining: await getOutboxCount(),
        conflicts: await getOutboxConflicts(),
        stoppedBy: "conflict",
      };
    }
    const db = await getDb();
    await db.put("outbox", {
      ...record,
      payload: { ...record.payload, rev },
      conflict: false,
      lastError: undefined,
    });
    notifyOutboxChanged();
    return replayOutbox();
  }

  if (record.kind === "daily-note.put") {
    // "Keep mine" for a conflicted scratchpad save: pull the current rev so
    // the queued whole-document write applies against the latest revision
    // instead of replaying the same stale If-Match forever.
    const date =
      (record.payload["date"] as string | undefined) ?? record.entityId;
    const current = await dailyNotesApi.get(date);
    const db = await getDb();
    await db.put("outbox", {
      ...record,
      payload: { ...record.payload, rev: current.rev },
      conflict: false,
      lastError: undefined,
    });
    notifyOutboxChanged();
    return replayOutbox();
  }

  if (TASK_OUTBOX_KINDS.has(record.kind) && record.kind !== "create") {
    try {
      const task = await taskApi.get(record.entityId);
      const db = await getDb();
      const payload: Record<string, unknown> = { ...record.payload, rev: task.rev };
      // Preserve the occurrence the user actually acted on. Replacing it with
      // the task's newest occurrence would complete/skip a future reminder the
      // user never selected. Legacy records without a key derive one once.
      if (
        (record.kind === "complete" || record.kind === "skip") &&
        typeof payload["occurrenceKey"] !== "string"
      ) {
        payload["occurrenceKey"] = taskOccurrenceKey(task);
      }
      await db.put("outbox", {
        ...record,
        payload,
        conflict: false,
        lastError: undefined,
      });
      notifyOutboxChanged();
    } catch (error) {
      // A queued delete for a task that no longer exists has nothing to
      // replay. Every other kind must surface the missing task instead of
      // silently discarding the user's change.
      if (
        isApiError(error) &&
        (error.status === 404 || error.status === 410)
      ) {
        if (record.kind === "delete") {
          await deleteOutbox(opId);
          return replayOutbox();
        }
        await markOutboxAttempt(
          opId,
          "Task no longer exists. Discard this change or reload.",
          true,
        );
        return {
          replayed: 0,
          remaining: await getOutboxCount(),
          conflicts: await getOutboxConflicts(),
          stoppedBy: "conflict",
        };
      }
      throw error;
    }
  } else {
    await clearOutboxConflict(opId);
  }

  return replayOutbox();
}

let launchReplay: Promise<ReplayResult> | null = null;
let launchWorkspaceCheck: Promise<boolean> | null = null;

/**
 * Drop the launch guards. They are module-level promises, so signing out and
 * back in within one tab would otherwise reuse the previous account's replay
 * and skip the workspace reconciliation for the new session.
 */
export function resetLaunchOutboxState(): void {
  launchReplay = null;
  launchWorkspaceCheck = null;
  launchReplayAborted = false;
  resetClearLocalTaskStateFailure();
  // The last-synced stamp is account-scoped display metadata; a new account
  // in this browser must not inherit the previous account's timestamp.
  try {
    localStorage.removeItem(LAST_SYNCED_KEY);
  } catch {
    // Storage unavailable; the event-driven UI still refreshes.
  }
  // A pending retry belongs to the previous session's queue; drop it so a
  // sign-out/sign-in in this tab cannot replay against the new workspace.
  stopOutboxBackoffRetry();
}

export interface LaunchReplayResult extends ReplayResult {
  /** True when the outbox/query cache was cleared for a new workspace epoch. */
  workspaceReset?: boolean;
}

// ---------------------------------------------------------------------------
// M2-OUTBOX-BEGIN: online / visibility / launch replay triggers
// ---------------------------------------------------------------------------

let triggersInstalled = false;

/**
 * Install the capture/online/visibility triggers exactly once. Idempotent so
 * repeated component mounts and StrictMode do not stack listeners.
 * `visibilitychange` fires after a phone unlocks; `online` after a tunnel or
 * airplane mode; launch is handled by `replayOutboxBeforeBootstrap`.
 */
export function installOutboxTriggers(): void {
  if (triggersInstalled || typeof window === "undefined") return;
  triggersInstalled = true;

  const kick = (): void => {
    if (typeof navigator !== "undefined" && !navigator.onLine) return;
    void replayOutbox();
  };

  window.addEventListener("online", kick);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") kick();
  });
  // A conflict resolution / explicit retry can also be triggered by others.
  window.addEventListener("morrow:outbox-replay", kick);
  // Background Sync is page-mediated: the SW `sync` handler (sw.ts) only
  // postMessages open clients with this type; the page owns the session,
  // Web Locks, and revision propagation, so the worker never replays itself.
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
      const data = event.data as { type?: string } | null;
      if (data?.type === "morrow:outbox-sync") kick();
    });
  }
}

/**
 * True when the stored stamp still mismatches the server's current
 * owner/epoch. Used only to confirm a failed purge (see below): the fetch
 * is skipped on every normal launch. Offline/transient failure resolves
 * false — the queue is kept and the next launch retries, exactly as
 * workspace-sync already behaves. (No offline stamp-vs-identity drop is
 * possible for restore either: the current epoch is server-authoritative
 * and there is no restore-completion hook in this layer, so a dropped-op
 * decision here could only guess from a stale local stamp.)
 */
async function workspaceStampStillMismatches(): Promise<boolean> {
  try {
    const state = await api.workspaceState();
    const userId = state.user?.id;
    if (!userId) return false;
    const current = {
      userId,
      epoch:
        Number.isSafeInteger(state.workspaceEpoch) && state.workspaceEpoch >= 0
          ? state.workspaceEpoch
          : 0,
    };
    return evaluateWorkspaceStamp(readWorkspaceStamp(), current).reset;
  } catch {
    return false;
  }
}

/**
 * Call once before the first bootstrap on launch. Guarded so StrictMode,
 * router preloads, and two UI triggers cannot run the queue twice.
 */
export async function replayOutboxBeforeBootstrap(): Promise<LaunchReplayResult> {
  installOutboxTriggers();
  // Identity/epoch first: a queued mutation from before a restore must not be
  // applied to the restored rows.
  if (!launchWorkspaceCheck) {
    launchWorkspaceCheck = reconcileWorkspaceState();
  }
  const workspaceReset = await launchWorkspaceCheck;
  if (!workspaceReset && launchReplayAborted) {
    // Repeat call after an abort (StrictMode/router preload): keep returning
    // the aborted launch result instead of replaying under the new session.
    if (!launchReplay) {
      launchReplay = Promise.resolve({
        replayed: 0,
        remaining: await getOutboxCount(),
        conflicts: await getOutboxConflicts(),
        stoppedBy: "aborted" as const,
      });
    }
    return { ...(await launchReplay), workspaceReset };
  }
  if (
    !workspaceReset &&
    consumeClearLocalTaskStateFailure() &&
    (await workspaceStampStillMismatches())
  ) {
    // reconcileWorkspaceState decided a reset (owner/epoch changed) but the
    // clearLocalTaskState purge FAILED, so it returned false and left the
    // old stamp in place — indistinguishable from "no reset" by its result
    // alone. The stamp still mismatches (confirmed above), so this launch
    // must not replay the previous workspace's ops under the new session.
    // The ops stay queued; the next launch retries the purge. The flag
    // also stops any later replay trigger in this tab session.
    launchReplayAborted = true;
    console.warn(
      "[morrow] workspace reset purge failed; skipping outbox replay for this launch (queued changes are kept for the next launch)",
    );
    if (!launchReplay) {
      launchReplay = Promise.resolve({
        replayed: 0,
        remaining: await getOutboxCount(),
        conflicts: await getOutboxConflicts(),
        stoppedBy: "aborted" as const,
      });
    }
    return { ...(await launchReplay), workspaceReset };
  }
  if (!launchReplay) {
    launchReplay = replayOutbox();
  }
  return { ...(await launchReplay), workspaceReset };
}
// M2-OUTBOX-END
