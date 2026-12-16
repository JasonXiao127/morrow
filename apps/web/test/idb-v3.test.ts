import { beforeAll, describe, expect, it, vi } from "vitest";
import type { OutboxRecord } from "@/lib/idb";

const captured = vi.hoisted(() => ({
  calls: [] as Array<{
    name: string;
    version: number;
    upgrade: (
      db: unknown,
      oldVersion: number,
      newVersion: number,
      transaction: unknown,
    ) => Promise<void>;
  }>,
}));

vi.mock("idb", () => ({
  openDB: vi.fn((name: string, version: number, options: { upgrade: never }) => {
    captured.calls.push({ name, version, upgrade: options.upgrade });
    return Promise.resolve({
      close: vi.fn(),
    });
  }),
}));

import {
  OUTBOX_DB_VERSION,
  assignMissingOrds,
  getDb,
} from "@/lib/idb";

function record(overrides: Partial<OutboxRecord> = {}): OutboxRecord {
  return {
    opId: "op-1",
    kind: "daily-note.put",
    entityId: "2026-07-15",
    payload: { date: "2026-07-15", content: "x" },
    createdAt: "2026-07-15T00:00:00.000Z",
    attempts: 0,
    ...overrides,
  };
}

describe("IndexedDB v3 outbox schema", () => {
  beforeAll(async () => {
    await getDb();
  });

  it("opens the morrow database at version 3", () => {
    expect(OUTBOX_DB_VERSION).toBe(3);
    expect(captured.calls).toHaveLength(1);
    expect(captured.calls[0]).toMatchObject({ name: "morrow", version: 3 });
  });

  it("assignMissingOrds continues past the existing maximum without renumbering", () => {
    const rows = [
      record({ opId: "a", ord: 2 }),
      record({ opId: "b" }),
      record({ opId: "c", ord: 5 }),
      record({ opId: "d" }),
    ];
    assignMissingOrds(rows);
    expect(rows.map((row) => row.ord)).toEqual([2, 6, 5, 7]);
  });

  it("assignMissingOrds sequences an all-legacy queue from 1", () => {
    const rows = [record({ opId: "a" }), record({ opId: "b" }), record({ opId: "c" })];
    assignMissingOrds(rows);
    expect(rows.map((row) => row.ord)).toEqual([1, 2, 3]);
  });

  it("v2 -> v3 upgrade preserves every op and only fills missing ords", async () => {
    const upgrade = captured.calls[0]?.upgrade;
    expect(upgrade).toBeTypeOf("function");
    const rows = [
      record({ opId: "keep-1", kind: "complete", entityId: "task-1", ord: 1 }),
      record({ opId: "keep-2", kind: "subtask.create", entityId: "sub-1" }),
      record({ opId: "keep-3", kind: "daily-note.put" }),
    ];
    const puts: OutboxRecord[] = [];
    const store = {
      index: (_name: string) => ({
        getAll: async () => rows.map((row) => ({ ...row })),
      }),
      put: async (value: OutboxRecord) => {
        puts.push(value);
        return value.opId;
      },
      deleteIndex: vi.fn(),
      createIndex: vi.fn(),
    };
    const db = {
      createObjectStore: vi.fn(() => store),
    };
    const transaction = {
      objectStore: (_name: string) => store,
    };

    await upgrade?.(db, 2, 3, transaction);

    // Same store, no index rebuild on the v2 -> v3 path.
    expect(store.deleteIndex).not.toHaveBeenCalled();
    expect(store.createIndex).not.toHaveBeenCalled();
    expect(puts.map((row) => row.opId)).toEqual(["keep-1", "keep-2", "keep-3"]);
    expect(puts.map((row) => row.ord)).toEqual([1, 2, 3]);
    expect(puts[1]?.kind).toBe("subtask.create");
    expect(puts[2]?.payload).toMatchObject({ content: "x" });
  });
});
