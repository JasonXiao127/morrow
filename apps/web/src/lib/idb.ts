import { openDB, type DBSchema, type IDBPDatabase } from "idb";

/**
 * FIFO operation created while offline. Replayed by M2's outbox runner.
 *
 * v3 (outbox write extension): the six original task kinds
 * (`create|update|complete|snooze|skip|delete`) are joined by subtask, tag,
 * task-tag membership, list, daily-note, and limited settings ops. All kinds
 * share the one `outbox` store; the `kind` field discriminates. Payload
 * conventions per kind live in outbox.ts (`replayOne`).
 */
export type OutboxKind =
  | "create"
  | "update"
  | "complete"
  | "snooze"
  | "skip"
  | "delete"
  | "subtask.create"
  | "subtask.update"
  | "subtask.delete"
  | "tag.create"
  | "tag.update"
  | "tag.delete"
  | "task-tags.set"
  | "list.create"
  | "list.update"
  | "list.delete"
  | "list.clear-checked"
  | "daily-note.put"
  | "settings.patch";

export interface OutboxRecord {
  opId: string;
  kind: OutboxKind;
  entityId: string;
  payload: Record<string, unknown>;
  createdAt: string;
  /**
   * Monotonic enqueue sequence (IDB v2), assigned inside the enqueue
   * transaction as max-existing + 1. Same-millisecond ops share a
   * `createdAt`, so replay order must come from `ord`, not the timestamp.
   * Optional only for legacy rows that predate the v2 migration (the upgrade
   * assigns ord to every existing row) and for test fixtures.
   */
  ord?: number;
  attempts: number;
  lastError?: string;
  conflict?: boolean;
}

interface MorrowDB extends DBSchema {
  outbox: {
    key: string;
    value: OutboxRecord;
    indexes: { "by-created": [string, number]; "by-ord": number };
  };
  query: {
    key: string;
    value: unknown;
  };
}

let dbPromise: Promise<IDBPDatabase<MorrowDB>> | null = null;
let openedDb: IDBPDatabase<MorrowDB> | null = null;

/** Window event fired when another connection blocks this one's open/upgrade. */
export const IDB_BLOCKED_EVENT = "morrow:idb-blocked";

export interface IdbBlockedDetail {
  currentVersion: number;
  blockedVersion: number | null;
}

/** Current IndexedDB schema version (v3: same stores, wider `kind` union). */
export const OUTBOX_DB_VERSION = 3;

/**
 * Default overall budget for one purge of the local IDB state (logout,
 * session expiry, workspace reset). A blocked open (an older tab holding a
 * connection open) must never pend these paths forever: navigation away
 * from an expired session waits on them.
 */
export const IDB_PURGE_TIMEOUT_MS = 2_000;

/** Budget for closeDb() waiting on a still-pending open before giving up. */
export const IDB_CLOSE_TIMEOUT_MS = 1_000;

export class IdbTimeoutError extends Error {
  readonly label: string;
  readonly timeoutMs: number;

  constructor(label: string, timeoutMs: number) {
    super(`[morrow] IndexedDB operation timed out after ${timeoutMs}ms: ${label}`);
    this.name = "IdbTimeoutError";
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Race `promise` against a timeout rejection. When the timeout wins, the
 * underlying promise is abandoned (its operation is skipped from the
 * caller's perspective); Promise.race keeps handlers attached to it, so a
 * late settlement — resolve or reject — is observed and cannot surface as
 * an unhandled rejection. A non-finite or negative budget falls back to
 * the purge default; `0` means "only an already-settled promise wins".
 */
export function withIdbTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  const budget =
    Number.isFinite(ms) && ms >= 0 ? ms : IDB_PURGE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new IdbTimeoutError(label, budget)), budget);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function isFiniteOrd(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Assign a continuing `ord` to every record that lacks one, in the order
 * given (callers pass the by-created index order). Existing ords are
 * preserved and the sequence continues past the current maximum, so a
 * v2 -> v3 upgrade never renumbers ops that already replay in FIFO order.
 * Returns the same (mutated) records for convenient `put` mapping.
 */
export function assignMissingOrds<T extends { ord?: number }>(records: T[]): T[] {
  let next =
    records.reduce(
      (max, record) => (isFiniteOrd(record.ord) ? Math.max(max, record.ord) : max),
      0,
    ) + 1;
  for (const record of records) {
    if (!isFiniteOrd(record.ord)) {
      record.ord = next;
      next += 1;
    }
  }
  return records;
}

export function getDb(): Promise<IDBPDatabase<MorrowDB>> {
  if (!dbPromise) {
    const promise = openDB<MorrowDB>("morrow", OUTBOX_DB_VERSION, {
      // Another connection is upgrading: close ours so its versionchange can
      // proceed instead of blocking forever, and drop the cached promise so
      // the next getDb() reopens at the new version.
      blocking(currentVersion, blockedVersion) {
        console.warn(
          "[morrow] IndexedDB connection closed for an upgrade by another tab",
          { currentVersion, blockedVersion },
        );
        try {
          openedDb?.close();
        } catch {
          // Already closed.
        }
        openedDb = null;
        if (dbPromise === promise) dbPromise = null;
      },
      // Our open/upgrade waits on another connection: surface it (the router
      // also races the pre-bootstrap replay against a timeout so the shell
      // never pends forever on a blocked older tab).
      blocked(currentVersion, blockedVersion) {
        console.warn("[morrow] IndexedDB open blocked by another connection", {
          currentVersion,
          blockedVersion,
        });
        try {
          if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
            const detail: IdbBlockedDetail = { currentVersion, blockedVersion };
            window.dispatchEvent(
              new CustomEvent<IdbBlockedDetail>(IDB_BLOCKED_EVENT, { detail }),
            );
          }
        } catch {
          // Event surface is best-effort; the warn above is the floor.
        }
      },
      terminated() {
        openedDb = null;
        if (dbPromise === promise) dbPromise = null;
      },
      async upgrade(db, oldVersion, _newVersion, transaction) {
        if (oldVersion < 1) {
          const outbox = db.createObjectStore("outbox", { keyPath: "opId" });
          outbox.createIndex("by-created", ["createdAt", "ord"]);
          outbox.createIndex("by-ord", "ord");
          db.createObjectStore("query");
          return;
        }
        // v1 -> v2: `by-created` was `createdAt` alone, so ops enqueued in
        // the same millisecond had no defined order. Assign a monotonic
        // `ord` following the existing index order, then rebuild the
        // indexes: `by-created` becomes the compound [createdAt, ord] and
        // `by-ord` (ord alone) lets enqueue read the current maximum with
        // a single `prev` cursor inside its transaction.
        //
        // v2 -> v3: no store/index shape changes (new op kinds ride in the
        // same store, discriminated by `kind`). Preserve every existing op
        // and its `ord`; only rows somehow missing an `ord` are assigned
        // continuing sequence values past the current maximum.
        const outbox = transaction.objectStore("outbox");
        const existing = await outbox.index("by-created").getAll();
        assignMissingOrds(existing);
        if (oldVersion < 2) {
          outbox.deleteIndex("by-created");
          outbox.createIndex("by-created", ["createdAt", "ord"]);
          outbox.createIndex("by-ord", "ord");
        }
        await Promise.all(existing.map((record) => outbox.put(record)));
      },
    });
    dbPromise = promise;
    // Track the opened handle for the blocking/terminated handlers, and
    // never cache a rejection: a failed open (blocked-then-errored, quota,
    // version error) must be retried by the next caller, not replayed from
    // this promise forever. The identity check keeps a late rejection from
    // clearing a newer promise installed after a blocking close.
    promise.then(
      (db) => {
        if (dbPromise === promise) openedDb = db;
      },
      () => {
        if (dbPromise === promise) {
          dbPromise = null;
          openedDb = null;
        }
      },
    );
  }
  return dbPromise;
}

export async function closeDb(
  timeoutMs: number = IDB_CLOSE_TIMEOUT_MS,
): Promise<void> {
  const pending = dbPromise;
  if (!pending) return;
  try {
    const db = await withIdbTimeout(pending, timeoutMs, "closeDb");
    db.close();
  } catch {
    // The open rejected, or it is still blocked past the budget. Either way
    // the cache is dropped below; for a late-resolving open, close its
    // handle fire-and-forget so it cannot leak (or block a later delete)
    // and a late rejection cannot go unhandled.
    pending.then(
      (db) => {
        try {
          db.close();
        } catch {
          // Already closed.
        }
      },
      () => {
        // Late rejection: getDb's own handlers already reset the cache.
      },
    );
  } finally {
    // Identity guard: only clear the cache if it still holds the promise
    // we just waited on — a blocking close + fresh getDb() may have
    // installed a newer connection meanwhile.
    if (dbPromise === pending) {
      dbPromise = null;
      openedDb = null;
    }
  }
}
