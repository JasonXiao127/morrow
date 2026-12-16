import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OUTBOX_DB_VERSION, closeDb, getDb } from "@/lib/idb";
import { listOutbox } from "@/lib/outbox";

/**
 * Real-IndexedDB (fake-indexeddb) coverage for the one-shot, irreversible
 * v1 -> v2 -> v3 upgrade in lib/idb.ts. The other IDB tests mock `openDB`
 * (idb-v3.test.ts) or hand-roll a FakeDb (outbox.test.ts), so the actual
 * index rebuild — delete the v1 `by-created` index, recreate it as the
 * compound [createdAt, ord], add `by-ord`, and backfill `ord` — never ran
 * against a real IDB implementation. A failure there strands the offline
 * outbox and query cache on user devices.
 *
 * The v1 schema seeded here is reconstructed verbatim from
 * `git show origin/main:apps/web/src/lib/idb.ts` (the last code that opened
 * the database at version 1):
 *   - database "morrow", version 1
 *   - store "outbox", keyPath "opId", one index "by-created" on the scalar
 *     field "createdAt" (NOT compound), records without `ord`
 *   - store "query", no keyPath (out-of-line keys)
 */

interface V1OutboxRecord {
  opId: string;
  kind: "create" | "update" | "complete" | "snooze" | "skip" | "delete";
  entityId: string;
  payload: Record<string, unknown>;
  createdAt: string;
  attempts: number;
  lastError?: string;
  conflict?: boolean;
}

const QUERY_KEY = "morrow.query-cache.v1";
const QUERY_VALUE = {
  buster: "morrow-v1",
  clientState: {
    mutations: [],
    queries: [{ queryKey: ["bootstrap"], state: { data: { marker: 1 } } }],
  },
};

function openV1Database(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("morrow", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      const outbox = db.createObjectStore("outbox", { keyPath: "opId" });
      outbox.createIndex("by-created", "createdAt");
      db.createObjectStore("query");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function seedV1Database(
  records: V1OutboxRecord[],
  queryValue: unknown,
): Promise<void> {
  const db = await openV1Database();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(["outbox", "query"], "readwrite");
      const outbox = tx.objectStore("outbox");
      for (const record of records) {
        outbox.add(record);
      }
      tx.objectStore("query").add(queryValue, QUERY_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("v1 seed transaction aborted"));
    });
  } finally {
    db.close();
  }
}

async function deleteMorrowDatabase(): Promise<void> {
  await closeDb();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase("morrow");
    request.onsuccess = () => resolve();
    request.onerror = () =>
      reject(request.error ?? new Error("deleteDatabase failed"));
    request.onblocked = () =>
      reject(new Error("deleteDatabase blocked: a connection is still open"));
  });
}

async function expectV3Shape(): Promise<void> {
  const db = await getDb();
  expect(db.version).toBe(OUTBOX_DB_VERSION);
  expect([...db.objectStoreNames].sort()).toEqual(["outbox", "query"]);

  const tx = db.transaction("outbox", "readonly");
  const store = tx.store;
  expect(store.keyPath).toBe("opId");
  expect([...store.indexNames].sort()).toEqual(["by-created", "by-ord"]);
  expect(store.index("by-created").keyPath).toEqual(["createdAt", "ord"]);
  expect(store.index("by-ord").keyPath).toBe("ord");
  await tx.done;
}

describe("IndexedDB v1 -> v3 upgrade (real IDB via fake-indexeddb)", () => {
  beforeEach(async () => {
    await deleteMorrowDatabase();
  });

  afterEach(async () => {
    await deleteMorrowDatabase();
  });

  it("rebuilds indexes, backfills ord in old by-created order, and preserves every record", async () => {
    const tie = "2026-07-15T00:00:02.000Z";
    // Insertion order is deliberately scrambled against index order: the
    // same-millisecond tie must be broken by the v1 by-created index order
    // (equal index keys fall back to primary key, i.e. opId ascending),
    // which is the order the upgrade's getAll() observes.
    const early: V1OutboxRecord = {
      opId: "op-early",
      kind: "create",
      entityId: "task-early",
      payload: { id: "task-early", title: "Early" },
      createdAt: "2026-07-15T00:00:01.000Z",
      attempts: 0,
    };
    const tieA: V1OutboxRecord = {
      opId: "op-tie-a",
      kind: "snooze",
      entityId: "task-a",
      payload: { rev: 1, until: "2026-07-15T09:00:00.000Z" },
      createdAt: tie,
      attempts: 0,
    };
    const tieB: V1OutboxRecord = {
      opId: "op-tie-b",
      kind: "complete",
      entityId: "task-b",
      payload: { rev: 2, occurrenceKey: "2026-07-15" },
      createdAt: tie,
      attempts: 1,
      lastError: "previous failure",
      conflict: true,
    };
    await seedV1Database([tieB, early, tieA], QUERY_VALUE);

    // Open through the app's real path: this runs the v1 -> v2 index rebuild
    // and the v2 -> v3 pass in one versionchange transaction.
    const db = await getDb();
    await expectV3Shape();

    // All ops preserved verbatim, with ord assigned in old by-created order:
    // early (earlier createdAt) first, then the tie broken by opId.
    const byCreated = await db.getAllFromIndex("outbox", "by-created");
    expect(byCreated).toEqual([
      { ...early, ord: 1 },
      { ...tieA, ord: 2 },
      { ...tieB, ord: 3 },
    ]);

    const byOrd = await db.getAllFromIndex("outbox", "by-ord");
    expect(byOrd.map((record) => record.opId)).toEqual([
      "op-early",
      "op-tie-a",
      "op-tie-b",
    ]);
    expect(byOrd.map((record) => record.ord)).toEqual([1, 2, 3]);

    // The outbox reader sees the same FIFO order after the upgrade.
    const listed = await listOutbox();
    expect(listed.map((record) => record.opId)).toEqual([
      "op-early",
      "op-tie-a",
      "op-tie-b",
    ]);
    expect(listed.map((record) => record.ord)).toEqual([1, 2, 3]);

    // The persisted query cache rides through the upgrade untouched.
    await expect(db.get("query", QUERY_KEY)).resolves.toEqual(QUERY_VALUE);
  });

  it("opens a fresh install directly at v3 with the correct stores and indexes", async () => {
    const db = await getDb();
    await expectV3Shape();

    await expect(db.getAllFromIndex("outbox", "by-created")).resolves.toEqual([]);
    await expect(db.getAllFromIndex("outbox", "by-ord")).resolves.toEqual([]);
    await expect(db.get("query", QUERY_KEY)).resolves.toBeUndefined();
    await expect(listOutbox()).resolves.toEqual([]);
  });
});
