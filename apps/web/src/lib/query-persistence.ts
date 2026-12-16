import {
  QueryClient,
  dehydrate,
  type QueryCacheNotifyEvent,
} from "@tanstack/react-query";
import type {
  PersistedClient,
  Persister,
} from "@tanstack/react-query-persist-client";
import type { BootstrapData, Tag, Task } from "@/api";
import {
  IDB_CLOSE_TIMEOUT_MS,
  IDB_PURGE_TIMEOUT_MS,
  closeDb,
  getDb,
  withIdbTimeout,
} from "./idb";
import { readWorkspaceStamp } from "./workspace-state";

const CACHE_KEY = "morrow.query-cache.v1";
const BUSTER = "morrow-v1";

/**
 * Stub-complete TanStack Query persistence (M1/M2).
 *
 * Only read queries in PERSISTED_KEYS are written to IndexedDB. Nothing from
 * /api is cached by the service worker. The persisted cache is purged on
 * logout/session expiry along with the outbox database.
 */
// The bootstrap snapshot plus read-only offline reads (proposal list/detail,
// trash, per-task subtasks) are persisted. Persisted proposal copies are
// display-only: apply/undo/dismiss mutations always hit the network with
// baseRev/payload-hash checks, so an approval can never be applied from a
// stale IndexedDB copy. Attachments and the delivery ledger are deliberately
// NOT persisted (binary/volatile live reads); their UI shows an explicit
// unavailable-offline state instead of an empty-as-if-none one.
const PERSISTED_KEYS = new Set([
  "bootstrap",
  "proposals",
  "proposal",
  "trash",
  "subtasks",
]);

/** Persisted read queries beyond bootstrap (keys as defined in lib/proposals,
 *  RecentlyDeletedPage's TRASH_QUERY_KEY, and lib/product's useSubtasks). */
const EXTRA_PERSISTED_KEYS = new Set([
  "proposals",
  "proposal",
  "trash",
  "subtasks",
]);

/** Must match `queryKeys.bootstrap` in ./query (kept local to avoid a cycle). */
const BOOTSTRAP_QUERY_KEY = ["bootstrap"] as const;

/**
 * Query-key prefixes whose data feeds the persisted bootstrap snapshot.
 * `tasks`/`search` list+detail caches and the live `tags`/`task-tags`
 * queries can all move ahead of the bootstrap query (an SSE refetch or a
 * cross-client/API create updates them without touching bootstrap), so a
 * change in any of them must re-persist bootstrap.
 */
const BOOTSTRAP_FEEDER_KEYS = new Set([
  "bootstrap",
  "tasks",
  "search",
  "tags",
  "task-tags",
  // A change in any persisted read re-persists the whole snapshot (bootstrap
  // rides along as the stamp/owner/epoch guard for the extras).
  "proposals",
  "proposal",
  "trash",
  "subtasks",
]);

export const PERSIST_DEBOUNCE_MS = 400;

/**
 * Sanity ceiling for one persisted snapshot. Far above any real bootstrap
 * (tasks/lists/tags are small JSON rows); exceeding it means something is
 * wrong with the candidate data, and keeping the previous good snapshot in
 * IndexedDB is safer than replacing it with a truncated/oversized blob.
 */
export const MAX_PERSISTED_CACHE_BYTES = 10_000_000;

let persistenceEnabled = true;
let cacheRestored = false;
let notifyCacheRestored: (() => void) | null = null;
const cacheRestoredPromise = new Promise<void>((resolve) => {
  notifyCacheRestored = resolve;
});

/**
 * `PersistQueryClientProvider` restores IndexedDB in a post-render effect, but
 * TanStack Router's `beforeLoad` can run first. Signal completion so a cold
 * offline launch reads the persisted bootstrap instead of racing a doomed
 * network fetch with an empty query cache.
 */
export function markQueryCacheRestored(): void {
  cacheRestored = true;
  notifyCacheRestored?.();
  notifyCacheRestored = null;
}

/**
 * Timestamp (ms) of the persisted snapshot last restored from or written to
 * IndexedDB in this session. Set by restoreClient/writeClientToDb and the
 * bound scheduler; cleared on purge. `null` until either happens. Used by
 * the offline banner to show when the saved data was captured.
 */
let persistedSnapshotTimestamp: number | null = null;

export function getPersistedSnapshotTimestamp(): number | null {
  return persistedSnapshotTimestamp;
}

/** Test/lifecycle seam for the snapshot timestamp (purge paths clear it). */
export function setPersistedSnapshotTimestamp(
  timestamp: number | null,
): void {
  persistedSnapshotTimestamp = timestamp;
}

/* -------------------------------------------------------------------------- */
/* Persist status (size cap / write error honesty)                            */
/* -------------------------------------------------------------------------- */
/**
 * Outcome of the most recent persist attempt, surfaced in Settings and the
 * offline banner. `ok` = last write landed whole; `cap` = the candidate
 * exceeded `MAX_PERSISTED_CACHE_BYTES` (extras shed, or nothing written
 * when bootstrap alone is oversize) so the offline copy may be stale;
 * `error` = the IndexedDB write itself failed. `bytes` is the byte length
 * of the attempted (cap/error) or persisted (ok) signature; `at` is the
 * attempt/persist time (ms). Intentional skips (stamp mismatch, stale
 * empty-over-good, dedupe) never touch this: they are not failures.
 */
export type SnapshotPersistStatusKind = "ok" | "cap" | "error";

export interface SnapshotPersistStatus {
  status: SnapshotPersistStatusKind;
  bytes: number | null;
  at: number | null;
}

const INITIAL_SNAPSHOT_PERSIST_STATUS: SnapshotPersistStatus = {
  status: "ok",
  bytes: null,
  at: null,
};

let snapshotPersistStatus: SnapshotPersistStatus = {
  ...INITIAL_SNAPSHOT_PERSIST_STATUS,
};

export function getSnapshotPersistStatus(): SnapshotPersistStatus {
  return { ...snapshotPersistStatus };
}

/** Test/lifecycle seam (`null` resets to the initial ok state). */
export function setSnapshotPersistStatus(
  next: SnapshotPersistStatus | null,
): void {
  snapshotPersistStatus = next ? { ...next } : { ...INITIAL_SNAPSHOT_PERSIST_STATUS };
}

function recordSnapshotPersistStatus(
  status: SnapshotPersistStatusKind,
  bytes: number | null,
  at: number | null,
): void {
  snapshotPersistStatus = { status, bytes, at };
}

function resetSnapshotPersistStatus(): void {
  snapshotPersistStatus = { ...INITIAL_SNAPSHOT_PERSIST_STATUS };
}

export async function waitForQueryCacheRestore(
  timeoutMs = 3_000,
): Promise<void> {
  if (cacheRestored) return;
  await Promise.race([
    cacheRestoredPromise,
    new Promise<void>((resolve) => {
      globalThis.setTimeout(resolve, timeoutMs);
    }),
  ]);
}

export interface PersistedExtraInfo {
  hash: string;
  count: number;
  updatedAt: number;
  signature: string;
}

interface LastGoodSnapshot {
  signature: string;
  taskCount: number;
  bootstrapUpdatedAt: number;
  identity: string;
  extras?: Record<string, PersistedExtraInfo>;
}

/** Last successful write made through the unbound (direct) persister path. */
let directLastGood: LastGoodSnapshot | null = null;

/** Stop the persister while a logout/session purge deletes the database. */
export function setQueryPersistenceEnabled(enabled: boolean): void {
  persistenceEnabled = enabled;
  if (!enabled) boundScheduler?.cancelPending();
}

async function writeClientToDb(client: PersistedClient): Promise<void> {
  const db = await getDb();
  if (!persistenceEnabled) return;
  await db.put("query", client, CACHE_KEY);
  if (typeof client.timestamp === "number") {
    persistedSnapshotTimestamp = client.timestamp;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTaskLike(value: unknown): value is Task {
  return isRecord(value) && typeof value["id"] === "string" && value["id"] !== "";
}

function isTagLike(value: unknown): value is Tag {
  return isRecord(value) && typeof value["id"] === "string" && value["id"] !== "";
}

/** Shape every persisted bootstrap must have before it may replace the old one. */
function isBootstrapData(value: unknown): value is BootstrapData {
  return (
    isRecord(value) &&
    Array.isArray(value["tasks"]) &&
    Array.isArray(value["lists"])
  );
}

/**
 * Item count for a persisted extra read, or null when the shape is not a
 * recognizable successful response for that key (malformed data is never
 * persisted). Mirrors the bootstrap empty-over-good guard per query: a
 * zero count is "empty", one-or-more is "good".
 */
function persistedExtraCount(key0: string, data: unknown): number | null {
  if (key0 === "proposals") {
    return isRecord(data) && Array.isArray(data["proposals"])
      ? data["proposals"].length
      : null;
  }
  if (key0 === "proposal") {
    if (!isRecord(data)) return null;
    if (isRecord(data["proposal"]) || typeof data["id"] === "string") return 1;
    return 0;
  }
  if (key0 === "trash") {
    if (!isRecord(data)) return null;
    const tasks = data["tasks"];
    const lists = data["lists"];
    if (!Array.isArray(tasks) && !Array.isArray(lists)) return null;
    return (
      (Array.isArray(tasks) ? tasks.length : 0) +
      (Array.isArray(lists) ? lists.length : 0)
    );
  }
  if (key0 === "subtasks") return Array.isArray(data) ? data.length : null;
  return null;
}

function extraSignatureBlock(extras: Record<string, PersistedExtraInfo>): string {
  return Object.keys(extras)
    .sort()
    .map((hash) => `${hash}=${extras[hash]?.signature ?? ""}`)
    .join("\n");
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * An empty extra read (no proposals / empty trash / no subtasks) whose
 * freshness does not beat the last good write for the same query must not
 * replace the stored snapshot — mirrors `emptyOverGoodBlocked` for tasks.
 */
function extraEmptyOverGoodBlocked(
  hash: string,
  count: number,
  updatedAt: number,
  lastGoodExtras: Record<string, PersistedExtraInfo> | undefined,
): boolean {
  const previous = lastGoodExtras?.[hash];
  if (!previous || previous.count === 0) return false;
  if (count > 0) return false;
  return !(updatedAt > previous.updatedAt);
}

/** Collect extra-read info from a dehydrated PersistedClient (direct path). */
function persistedExtrasInfo(
  queries: PersistedClient["clientState"]["queries"],
): Record<string, PersistedExtraInfo> {
  const extras: Record<string, PersistedExtraInfo> = {};
  for (const query of queries) {
    const key0 = Array.isArray(query.queryKey)
      ? String(query.queryKey[0] ?? "")
      : "";
    if (!EXTRA_PERSISTED_KEYS.has(key0)) continue;
    if (query.state.status !== "success" || query.state.isInvalidated) continue;
    const count = persistedExtraCount(key0, query.state.data);
    if (count === null) continue;
    let signature = "";
    try {
      signature = JSON.stringify(query.state.data);
    } catch {
      continue;
    }
    extras[query.queryHash] = {
      hash: query.queryHash,
      count,
      updatedAt: query.state.dataUpdatedAt,
      signature,
    };
  }
  return extras;
}

function workspaceIdentity(data: BootstrapData): string {
  const userId = typeof data.user?.id === "string" ? data.user.id : "";
  const epoch =
    typeof data.workspaceEpoch === "number" ? String(data.workspaceEpoch) : "";
  return `${userId}@${epoch}`;
}

/**
 * Epoch/owner guard (the same stamp workspace-sync reconciles against):
 * when a stamp is stored and the candidate positively belongs to another
 * owner or workspace epoch, it must not be persisted. A missing stamp is a
 * first run and the snapshot is adopted, matching workspace-state.
 */
function stampAllows(
  data: BootstrapData,
  storage: Storage | null | undefined,
): boolean {
  const stamp = readWorkspaceStamp(storage);
  if (!stamp) return true;
  const userId = typeof data.user?.id === "string" ? data.user.id : null;
  if (userId && stamp.userId !== userId) return false;
  if (
    typeof data.workspaceEpoch === "number" &&
    stamp.epoch !== data.workspaceEpoch
  ) {
    return false;
  }
  return true;
}

function serializeCandidate(
  data: BootstrapData,
  maxBytes: number,
  attemptedAt?: () => number,
): string | null {
  let signature: string;
  try {
    signature = JSON.stringify(data);
  } catch {
    return null;
  }
  const bytes = new TextEncoder().encode(signature).byteLength;
  if (bytes > maxBytes) {
    // Accepted tradeoff (HM1-1): reject-all keeps the last good snapshot
    // whole instead of persisting a truncated one; extras are shed first
    // by callers, so this fires only when the merged candidate alone is
    // over the cap. Trigger to revisit: if search-heavy snapshots freeze
    // stale, truncate merged tasks to cap instead of reject-all.
    console.warn("[morrow] persisted bootstrap exceeds size sanity cap; keeping previous snapshot");
    recordSnapshotPersistStatus("cap", bytes, (attemptedAt ?? Date.now)());
    return null;
  }
  return signature;
}

/**
 * A candidate made only of an empty task list must not clobber a known-good
 * non-empty snapshot unless it is itself fresh server data (newer than the
 * last good bootstrap and not mid-invalidation).
 */
function emptyOverGoodBlocked(
  data: BootstrapData,
  bootstrapUpdatedAt: number,
  bootstrapInvalidated: boolean,
  lastGood: LastGoodSnapshot | null,
): boolean {
  if (!lastGood || lastGood.taskCount === 0) return false;
  if (data.tasks.length > 0) return false;
  if (workspaceIdentity(data) !== lastGood.identity) return false;
  const freshFromServer =
    !bootstrapInvalidated && bootstrapUpdatedAt > lastGood.bootstrapUpdatedAt;
  return !freshFromServer;
}

/**
 * Validate a candidate coming from the library persister path (no live
 * QueryClient to rebuild from). Returns its signature when writable.
 */
interface ValidatedPersistedBootstrap {
  signature: string;
  /** True when the combined snapshot exceeded the cap and extras were shed. */
  shedExtras: boolean;
  attemptedBytes: number;
}

function validatePersistedBootstrap(
  client: PersistedClient,
  options: { maxBytes?: number; storage?: Storage | null; lastGood?: LastGoodSnapshot | null },
): ValidatedPersistedBootstrap | null {
  const entry = client.clientState.queries.find(
    (query) =>
      Array.isArray(query.queryKey) &&
      query.queryKey[0] === BOOTSTRAP_QUERY_KEY[0] &&
      query.state.status === "success",
  );
  if (!entry || !isBootstrapData(entry.state.data)) return null;
  const data = entry.state.data;
  if (!stampAllows(data, options.storage)) return null;
  const signature = serializeCandidate(
    data,
    options.maxBytes ?? MAX_PERSISTED_CACHE_BYTES,
    typeof client.timestamp === "number" ? () => client.timestamp : undefined,
  );
  if (!signature) return null;
  if (
    emptyOverGoodBlocked(
      data,
      entry.state.dataUpdatedAt,
      entry.state.isInvalidated ?? false,
      options.lastGood ?? null,
    )
  ) {
    return null;
  }
  // Extra reads ride the same guards: per-query empty-over-good, and the
  // size cap applies to the combined snapshot, not bootstrap alone.
  const extras = persistedExtrasInfo(client.clientState.queries);
  for (const info of Object.values(extras)) {
    if (
      extraEmptyOverGoodBlocked(
        info.hash,
        info.count,
        info.updatedAt,
        options.lastGood?.extras,
      )
    ) {
      return null;
    }
  }
  const combined = Object.keys(extras).length
    ? `${signature}\n${extraSignatureBlock(extras)}`
    : signature;
  const combinedBytes = byteLength(combined);
  const attemptedAt =
    typeof client.timestamp === "number" ? client.timestamp : Date.now();
  if (combinedBytes > (options.maxBytes ?? MAX_PERSISTED_CACHE_BYTES)) {
    if (Object.keys(extras).length === 0) {
      console.warn("[morrow] persisted snapshot exceeds size sanity cap; keeping previous snapshot");
      recordSnapshotPersistStatus("cap", combinedBytes, attemptedAt);
      return null;
    }
    // Shed the extras and retry bootstrap-only: the boot snapshot must never
    // be frozen out by proposals/trash/subtasks riding along.
    console.warn("[morrow] persisted snapshot exceeds size sanity cap; persisting bootstrap without extras");
    recordSnapshotPersistStatus("cap", combinedBytes, attemptedAt);
    return { signature, shedExtras: true, attemptedBytes: combinedBytes };
  }
  return { signature: combined, shedExtras: false, attemptedBytes: combinedBytes };
}

function tasksFromCacheData(key0: string, key1: unknown, data: unknown): Task[] {
  const out: Task[] = [];
  if (key0 === "tasks") {
    if (key1 === "detail") {
      if (isTaskLike(data)) out.push(data);
    } else if (key1 === "list" && isRecord(data) && Array.isArray(data["pages"])) {
      for (const page of data["pages"] as unknown[]) {
        if (isRecord(page) && Array.isArray(page["tasks"])) {
          for (const task of page["tasks"] as unknown[]) {
            if (isTaskLike(task)) out.push(task);
          }
        }
      }
    }
    return out;
  }
  if (key0 === "search" && isRecord(data)) {
    if (Array.isArray(data["tasks"])) {
      for (const task of data["tasks"] as unknown[]) {
        if (isTaskLike(task)) out.push(task);
      }
    }
    if (Array.isArray(data["pages"])) {
      for (const page of data["pages"] as unknown[]) {
        if (isRecord(page) && Array.isArray(page["tasks"])) {
          for (const task of page["tasks"] as unknown[]) {
            if (isTaskLike(task)) out.push(task);
          }
        }
      }
    }
  }
  return out;
}

/**
 * Merge live tasks-list/detail/search caches into the bootstrap copy.
 * Live rows win by id, except that a lower-rev stale copy never downgrades
 * the bootstrap row. Invalidated queries are skipped entirely: their data
 * is about to be replaced, and merging from them could resurrect a task
 * the fresh bootstrap has already dropped.
 */
function mergedTasks(client: QueryClient, bootstrap: BootstrapData): Task[] {
  const byId = new Map<string, Task>();
  for (const task of bootstrap.tasks) {
    if (isTaskLike(task)) byId.set(task.id, task);
  }
  for (const query of client.getQueryCache().getAll()) {
    if (query.state.status !== "success" || query.state.isInvalidated) continue;
    const key0 = String(query.queryKey[0] ?? "");
    if (key0 !== "tasks" && key0 !== "search") continue;
    for (const live of tasksFromCacheData(key0, query.queryKey[1], query.state.data)) {
      const current = byId.get(live.id);
      if (
        current &&
        typeof current.rev === "number" &&
        typeof live.rev === "number" &&
        live.rev < current.rev
      ) {
        continue;
      }
      byId.set(live.id, live);
    }
  }
  return [...byId.values()];
}

/** Live `["tags"]` result wins over bootstrap tags, including an empty list. */
function mergedTags(client: QueryClient, bootstrap: BootstrapData): Tag[] | undefined {
  const query = client.getQueryCache().find({ queryKey: ["tags"], exact: true });
  if (
    query &&
    query.state.status === "success" &&
    !query.state.isInvalidated &&
    Array.isArray(query.state.data)
  ) {
    return (query.state.data as unknown[]).filter(isTagLike);
  }
  return bootstrap.tags;
}

/** Per-task live membership replaces that task's bootstrap taskTags rows. */
function mergedTaskTags(
  client: QueryClient,
  bootstrap: BootstrapData,
): BootstrapData["taskTags"] {
  let result = bootstrap.taskTags;
  for (const query of client.getQueryCache().getAll()) {
    if (query.queryKey[0] !== "task-tags") continue;
    if (query.state.status !== "success" || query.state.isInvalidated) continue;
    if (!Array.isArray(query.state.data)) continue;
    const taskId = typeof query.queryKey[1] === "string" ? query.queryKey[1] : "";
    if (!taskId || taskId === "__none__") continue;
    const rows = (query.state.data as unknown[]).filter(isTagLike);
    result = [
      ...(result ?? []).filter((row) => row.taskId !== taskId),
      ...rows.map((tag) => ({ taskId, tagId: tag.id })),
    ];
  }
  return result;
}

export interface BuildPersistedBootstrapOptions {
  maxBytes?: number;
  storage?: Storage | null;
  now?: () => number;
  lastGood?: LastGoodSnapshot | null;
}

export interface BuiltPersistedBootstrap {
  persisted: PersistedClient;
  signature: string;
  taskCount: number;
  bootstrapUpdatedAt: number;
  identity: string;
  extras: Record<string, PersistedExtraInfo>;
  /** True when extras were shed because the combined snapshot hit the cap. */
  shedExtras: boolean;
  /** Byte length of the full (pre-shed) candidate signature. */
  attemptedBytes: number;
}

/**
 * Build the PersistedClient for the current cache, or null when the current
 * cache must not replace the stored snapshot (no successful bootstrap,
 * shape/size/stamp guard, or a stale empty candidate over a good one).
 * The bootstrap row is rebuilt on a throwaway client so the live cache is
 * never mutated by persistence.
 */
export function buildPersistedBootstrap(
  client: QueryClient,
  options: BuildPersistedBootstrapOptions = {},
): BuiltPersistedBootstrap | null {
  const bootstrapQuery = client
    .getQueryCache()
    .find({ queryKey: BOOTSTRAP_QUERY_KEY, exact: true });
  if (!bootstrapQuery || bootstrapQuery.state.status !== "success") return null;
  const data = bootstrapQuery.state.data;
  if (!isBootstrapData(data)) return null;
  if (!stampAllows(data, options.storage)) return null;

  const merged: BootstrapData = { ...data, tasks: mergedTasks(client, data) };
  const tags = mergedTags(client, data);
  if (tags !== undefined) merged.tags = tags;
  const taskTags = mergedTaskTags(client, data);
  if (taskTags !== undefined) merged.taskTags = taskTags;

  const now = options.now ?? Date.now;
  const signature = serializeCandidate(
    merged,
    options.maxBytes ?? MAX_PERSISTED_CACHE_BYTES,
    now,
  );
  if (!signature) return null;
  if (
    emptyOverGoodBlocked(
      merged,
      bootstrapQuery.state.dataUpdatedAt,
      bootstrapQuery.state.isInvalidated,
      options.lastGood ?? null,
    )
  ) {
    return null;
  }

  const scratch = new QueryClient();
  scratch.setQueryData(BOOTSTRAP_QUERY_KEY, merged, {
    updatedAt: bootstrapQuery.state.dataUpdatedAt,
  });

  // Persisted extra reads (proposals list/detail, trash, per-task subtasks)
  // copy into the same snapshot under the same guards. Invalidated queries
  // are skipped (about to be replaced); a stale empty extra over a known
  // good one blocks the whole write so the stored snapshot survives.
  const extras: Record<string, PersistedExtraInfo> = {};
  for (const query of client.getQueryCache().getAll()) {
    const key0 = String(query.queryKey[0] ?? "");
    if (!EXTRA_PERSISTED_KEYS.has(key0)) continue;
    if (query.state.status !== "success" || query.state.isInvalidated) continue;
    const count = persistedExtraCount(key0, query.state.data);
    if (count === null) continue;
    if (
      extraEmptyOverGoodBlocked(
        query.queryHash,
        count,
        query.state.dataUpdatedAt,
        options.lastGood?.extras,
      )
    ) {
      return null;
    }
    let extraSignature: string;
    try {
      extraSignature = JSON.stringify(query.state.data);
    } catch {
      return null;
    }
    extras[query.queryHash] = {
      hash: query.queryHash,
      count,
      updatedAt: query.state.dataUpdatedAt,
      signature: extraSignature,
    };
    scratch.setQueryData(query.queryKey, query.state.data, {
      updatedAt: query.state.dataUpdatedAt,
    });
  }
  const combinedSignature = Object.keys(extras).length
    ? `${signature}\n${extraSignatureBlock(extras)}`
    : signature;
  const combinedBytes = byteLength(combinedSignature);
  const persistedAt = now();
  let shedExtras = false;
  let finalSignature = combinedSignature;
  let finalExtras = extras;
  if (
    combinedBytes >
    (options.maxBytes ?? MAX_PERSISTED_CACHE_BYTES)
  ) {
    if (Object.keys(extras).length === 0) {
      console.warn("[morrow] persisted snapshot exceeds size sanity cap; keeping previous snapshot");
      recordSnapshotPersistStatus("cap", combinedBytes, persistedAt);
      return null;
    }
    // Shed the extras and retry bootstrap-only: bootstrap snapshot must
    // never freeze because proposals/trash/subtasks pushed it over the cap.
    // Bootstrap alone already fits (serializeCandidate passed above).
    console.warn("[morrow] persisted snapshot exceeds size sanity cap; persisting bootstrap without extras");
    recordSnapshotPersistStatus("cap", combinedBytes, persistedAt);
    shedExtras = true;
    finalSignature = signature;
    finalExtras = {};
    scratch.clear();
    scratch.setQueryData(BOOTSTRAP_QUERY_KEY, merged, {
      updatedAt: bootstrapQuery.state.dataUpdatedAt,
    });
  }
  const clientState = dehydrate(scratch, {
    shouldDehydrateQuery: (query) =>
      query.state.status === "success" &&
      PERSISTED_KEYS.has(String(query.queryKey[0] ?? "")),
    shouldDehydrateMutation: () => false,
  });
  return {
    persisted: {
      buster: BUSTER,
      timestamp: persistedAt,
      clientState,
    },
    signature: finalSignature,
    taskCount: merged.tasks.length,
    bootstrapUpdatedAt: bootstrapQuery.state.dataUpdatedAt,
    identity: workspaceIdentity(merged),
    extras: finalExtras,
    shedExtras,
    attemptedBytes: combinedBytes,
  };
}

export interface AttachBootstrapPersistenceOptions {
  /** Trailing debounce for writes; rapid cache bursts coalesce into one. */
  debounceMs?: number;
  maxBytes?: number;
  storage?: Storage | null;
  now?: () => number;
  isEnabled?: () => boolean;
  /** Sink for the built PersistedClient. Defaults to the IndexedDB put. */
  writeClient?: (client: PersistedClient) => Promise<void>;
}

export interface AttachedBootstrapPersistence {
  schedule: () => void;
  flush: () => Promise<void>;
  cancelPending: () => void;
  detach: () => void;
}

interface BoundScheduler extends AttachedBootstrapPersistence {
  reset: () => void;
}

let boundScheduler: BoundScheduler | null = null;

/**
 * Subscribe to bootstrap-feeding query-cache changes and persist a merged
 * bootstrap snapshot (debounced) whenever they move. This is what makes
 * tasks that arrived via the tasks query — SSE-triggered refetch, polling,
 * a cross-client/API create — enter the offline snapshot even when the
 * bootstrap query itself has not been refetched or patched. The provider's
 * own subscription still drives `queryPersister.persistClient`, which now
 * delegates here instead of writing the stale dehydrated bootstrap.
 */
export function attachBootstrapPersistence(
  client: QueryClient,
  options: AttachBootstrapPersistenceOptions = {},
): AttachedBootstrapPersistence {
  const debounceMs = options.debounceMs ?? PERSIST_DEBOUNCE_MS;
  const isEnabled = options.isEnabled ?? (() => persistenceEnabled);
  const writeClient =
    options.writeClient ?? ((persisted) => writeClientToDb(persisted));

  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeFlush: Promise<void> | null = null;
  let writeAgain = false;
  let lastGood: LastGoodSnapshot | null = null;

  const cancelPending = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const attemptWrite = async (): Promise<void> => {
    if (!isEnabled()) return;
    const built = buildPersistedBootstrap(client, {
      maxBytes: options.maxBytes,
      storage: options.storage,
      now: options.now,
      lastGood,
    });
    if (!built) return;
    if (built.signature === lastGood?.signature) return;
    if (!isEnabled()) return;
    try {
      await writeClient(built.persisted);
      lastGood = {
        signature: built.signature,
        taskCount: built.taskCount,
        bootstrapUpdatedAt: built.bootstrapUpdatedAt,
        identity: built.identity,
        extras: built.extras,
      };
      persistedSnapshotTimestamp = built.persisted.timestamp;
      if (!built.shedExtras) {
        recordSnapshotPersistStatus(
          "ok",
          byteLength(built.signature),
          built.persisted.timestamp,
        );
      }
      // Shed writes already recorded "cap" in buildPersistedBootstrap with
      // this persisted timestamp; keep that honest signal.
    } catch (error) {
      console.warn("[morrow] could not persist query cache", error);
      recordSnapshotPersistStatus(
        "error",
        byteLength(built.signature),
        built.persisted.timestamp,
      );
    }
  };

  const flush = (): Promise<void> => {
    cancelPending();
    if (activeFlush) {
      writeAgain = true;
      return activeFlush;
    }
    activeFlush = (async () => {
      try {
        do {
          writeAgain = false;
          await attemptWrite();
        } while (writeAgain);
      } finally {
        activeFlush = null;
      }
    })();
    return activeFlush;
  };

  const schedule = (): void => {
    if (!isEnabled()) return;
    cancelPending();
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, debounceMs);
  };

  const unsubscribe = client.getQueryCache().subscribe((event: QueryCacheNotifyEvent) => {
    if (event.type !== "added" && event.type !== "updated" && event.type !== "removed") {
      return;
    }
    if (!("query" in event)) return;
    if (!BOOTSTRAP_FEEDER_KEYS.has(String(event.query.queryKey[0] ?? ""))) return;
    schedule();
  });

  // A debounced write pending when the tab hides or unloads would otherwise
  // be lost; flush best-effort on the way out (still fully async-safe).
  const flushOnHide = (): void => {
    void flush();
  };
  const onVisibilityChange = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      flushOnHide();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", flushOnHide);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  const scheduler: BoundScheduler = {
    schedule,
    flush,
    cancelPending,
    reset: () => {
      cancelPending();
      lastGood = null;
      resetSnapshotPersistStatus();
    },
    detach: () => {
      unsubscribe();
      cancelPending();
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", flushOnHide);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (boundScheduler === scheduler) boundScheduler = null;
    },
  };
  boundScheduler = scheduler;
  return scheduler;
}

/**
 * The Persister surface, plus an optional overall budget for removeClient
 * (purge paths pass a smaller one so a blocked IDB open cannot pend them).
 */
export const queryPersister: Persister & {
  removeClient(timeoutMs?: number): Promise<void>;
} = {
  async persistClient(client: PersistedClient) {
    if (!persistenceEnabled) return;
    // Bound path: rebuild from the live cache at flush time (merged +
    // debounced + guarded) rather than writing this event's dehydrated
    // snapshot, which may predate an in-flight bootstrap/tasks refetch.
    if (boundScheduler) {
      boundScheduler.schedule();
      return;
    }
    try {
      const validated = validatePersistedBootstrap(client, {
        lastGood: directLastGood,
      });
      if (!validated) return;
      const { signature, shedExtras } = validated;
      const entry = client.clientState.queries.find(
        (query) => query.queryKey[0] === BOOTSTRAP_QUERY_KEY[0],
      );
      if (entry && signature === directLastGood?.signature) return;
      // Shed writes must not store the extras they dropped: persist a
      // bootstrap-only client so the offline copy matches the signature.
      const toWrite: PersistedClient = shedExtras
        ? {
            ...client,
            clientState: {
              ...client.clientState,
              queries: client.clientState.queries.filter(
                (query) => query.queryKey[0] === BOOTSTRAP_QUERY_KEY[0],
              ),
            },
          }
        : client;
      await writeClientToDb(toWrite);
      if (entry && isBootstrapData(entry.state.data)) {
        directLastGood = {
          signature,
          taskCount: entry.state.data.tasks.length,
          bootstrapUpdatedAt: entry.state.dataUpdatedAt,
          identity: workspaceIdentity(entry.state.data),
          extras: shedExtras
            ? {}
            : persistedExtrasInfo(client.clientState.queries),
        };
      }
      if (!shedExtras) {
        recordSnapshotPersistStatus(
          "ok",
          validated.attemptedBytes,
          typeof client.timestamp === "number" ? client.timestamp : Date.now(),
        );
      }
      // Shed: validatePersistedBootstrap already recorded "cap".
    } catch (error) {
      console.warn("[morrow] could not persist query cache", error);
      recordSnapshotPersistStatus(
        "error",
        null,
        typeof client.timestamp === "number" ? client.timestamp : Date.now(),
      );
      throw error;
    }
  },

  async restoreClient(): Promise<PersistedClient | undefined> {
    const db = await getDb();
    const client = (await db.get("query", CACHE_KEY)) as
      | PersistedClient
      | undefined;
    if (client && typeof client.timestamp === "number") {
      persistedSnapshotTimestamp = client.timestamp;
    }
    return client;
  },

  async removeClient(timeoutMs: number = IDB_PURGE_TIMEOUT_MS) {
    // A debounced write must never resurrect a purged snapshot.
    boundScheduler?.reset();
    directLastGood = null;
    persistedSnapshotTimestamp = null;
    resetSnapshotPersistStatus();
    // One overall deadline: a blocked open/delete settles within the
    // budget (as a rejection, exactly like a failed open/delete did)
    // instead of pending forever on the purge paths that await this.
    const deadline = Date.now() + timeoutMs;
    const remaining = (): number => Math.max(0, deadline - Date.now());
    try {
      // getDb() inside the try so a rejected/blocked/timed-out open still
      // reaches the finally: closeDb must be reachable to drop the cached
      // connection.
      const db = await withIdbTimeout(
        getDb(),
        remaining(),
        "queryPersister.removeClient:getDb",
      );
      await withIdbTimeout(
        db.delete("query", CACHE_KEY),
        remaining(),
        "queryPersister.removeClient:delete-query",
      );
    } finally {
      try {
        await closeDb?.(Math.min(IDB_CLOSE_TIMEOUT_MS, remaining()));
      } catch {
        // Best-effort close; the delete result (or its error) stands.
      }
    }
  },
};

export const persistOptions = {
  persister: queryPersister,
  // Keep the last authenticated snapshot through a long offline stretch
  // (travel, a long weekend). Keep it aligned with the session lifetime rather
  // than exposing an old authenticated snapshot for a month.
  maxAge: 7 * 24 * 60 * 60 * 1_000,
  buster: BUSTER,
  dehydrateOptions: {
    shouldDehydrateQuery: (query: {
      queryKey: readonly unknown[];
      state: { status: string };
    }) =>
      query.state.status === "success" &&
      PERSISTED_KEYS.has(String(query.queryKey[0] ?? "")),
    shouldDehydrateMutation: () => false,
  },
};
