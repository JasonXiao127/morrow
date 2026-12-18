/**
 * Round-3 audit regressions for list-note batch resolution and note caps:
 * - update_list_note can reference a list created earlier in the same batch;
 * - task note appends enforce the 100,000-character cap.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import {
  TaskStore,
  applyProposal,
  createProposal,
  normalizeItemOperations,
  type ProposalOperation,
} from "../src/index.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const LIST_ID = "01900000-0000-7000-8000-000000000002";
const NOW = "2026-12-01T12:00:00.000Z";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

function seed(): MorrowDatabase {
  const database = openDatabase({ path: ":memory:" });
  const db = database.sqlite;
  db.prepare(
    `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
     VALUES (?, 'owner', 'not-used', 'UTC', 1, ?, ?)`,
  ).run(USER_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
     VALUES (?, ?, 'Inbox', 'V00000000000000', 1, 1, ?, ?)`,
  ).run(LIST_ID, USER_ID, NOW, NOW);
  return database;
}

function taskRow(database: MorrowDatabase, id: string): Record<string, unknown> {
  return database.sqlite
    .prepare("SELECT * FROM tasks WHERE id = ?")
    .get(id) as Record<string, unknown>;
}

function listRow(database: MorrowDatabase, id: string): Record<string, unknown> {
  return database.sqlite
    .prepare("SELECT * FROM lists WHERE id = ?")
    .get(id) as Record<string, unknown>;
}

function applyStored(store: TaskStore, proposalId: string) {
  const proposal = store.getProposal(proposalId);
  if (!proposal) throw new Error("proposal missing");
  return applyProposal(store, proposalId, {
    actorId: USER_ID,
    baseRev: proposal.baseRev ?? undefined,
  });
}

function proposeNormalized(
  store: TaskStore,
  rawOperations: unknown[],
  summary: string,
) {
  const operations = normalizeItemOperations(store, rawOperations);
  const proposal = createProposal(store, {
    conversationId: null,
    summary,
    operations,
  });
  const applied = applyStored(store, proposal.id);
  return { proposal, applied };
}

describe("round-3 list-note and note-cap regressions", () => {
  it("resolves update_list_note against a create_list earlier in the same batch", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const byName = normalizeItemOperations(store, [
        { kind: "create_list", name: "Weekend" },
        {
          kind: "update_list_note",
          listName: "Weekend",
          content: "Plan it",
        },
      ]);
      expect(byName[1]).toMatchObject({
        kind: "update_list_note",
        listId: byName[0]?.kind === "create_list" ? byName[0].listId : null,
        title: "Weekend",
      });
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "new list with note by name",
        operations: byName,
      });
      applyStored(store, proposal.id);
      const weekendId =
        byName[0]?.kind === "create_list" ? String(byName[0].listId) : "";
      expect(listRow(database, weekendId)["header_note"]).toBe("Plan it");

      const byId = normalizeItemOperations(store, [
        { kind: "create_list", name: "Weekday", listId: "pending-weekday" },
        {
          kind: "update_list_note",
          listId: "pending-weekday",
          content: "Plan weekdays",
        },
      ]);
      expect(byId[1]).toMatchObject({
        kind: "update_list_note",
        listId: "pending-weekday",
        title: "Weekday",
      });
      const proposal2 = createProposal(store, {
        conversationId: null,
        summary: "new list with note by id",
        operations: byId,
      });
      applyStored(store, proposal2.id);
      expect(listRow(database, "pending-weekday")["header_note"]).toBe(
        "Plan weekdays",
      );
    } finally {
      database.close();
    }
  });

  it("enforces the 100,000-character cap on task note appends", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const full = store.createTask({
        title: "Full note",
        notes: "a".repeat(100_000),
      });
      expect(() =>
        normalizeItemOperations(store, [
          {
            kind: "update_task_note",
            taskId: full.id,
            note: "b",
            mode: "append",
          },
        ]),
      ).toThrow(expect.objectContaining({ code: "invalid_note", status: 400 }));

      const boundary = store.createTask({
        title: "Boundary note",
        notes: "a".repeat(99_990),
      });
      proposeNormalized(
        store,
        [
          {
            kind: "update_task_note",
            taskId: boundary.id,
            note: "b".repeat(9),
            mode: "append",
          },
        ],
        "append to exact cap",
      );
      expect(String(taskRow(database, boundary.id)["notes"]).length).toBe(
        100_000,
      );

      // Content can grow after review; apply still rejects deterministically
      // without persisting an over-cap note or partially applying the batch.
      const raced = store.createTask({
        title: "Raced note",
        notes: "a".repeat(99_990),
      });
      const racedOps = normalizeItemOperations(store, [
        {
          kind: "update_task_note",
          taskId: raced.id,
          note: "b".repeat(9),
          mode: "append",
        },
      ]);
      const racedProposal = createProposal(store, {
        conversationId: null,
        summary: "append after growth",
        operations: racedOps,
      });
      store.updateTask(raced.id, { notes: "a".repeat(100_000) });
      expect(() => applyStored(store, racedProposal.id)).toThrow(
        expect.objectContaining({ code: "invalid_note", status: 400 }),
      );
      expect(String(taskRow(database, raced.id)["notes"]).length).toBe(100_000);
      expect(store.getProposal(racedProposal.id)?.status).toBe("pending");
      expect(() =>
        store.updateTask(raced.id, { notes: "c".repeat(100_001) }),
      ).toThrow(expect.objectContaining({ code: "invalid_note", status: 400 }));
    } finally {
      database.close();
    }
  });

  it("rejects over-cap daily and list note appends at normalization and proposal creation", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const date = "2026-12-02";
      store.writeDailyNote(date, "a".repeat(99_990));
      const dailyOps = normalizeItemOperations(store, [
        {
          kind: "update_daily_note",
          date,
          content: "b".repeat(9),
          mode: "append",
        },
      ]);
      const dailyProposal = createProposal(store, {
        conversationId: null,
        summary: "daily cap boundary",
        operations: dailyOps,
      });
      applyStored(store, dailyProposal.id);
      expect(
        String(store.getDailyNoteRow(date)?.["content"]).length,
      ).toBe(100_000);

      expect(() =>
        normalizeItemOperations(store, [
          {
            kind: "update_daily_note",
            date,
            content: "c",
            mode: "append",
          },
        ]),
      ).toThrow(expect.objectContaining({ code: "invalid_note", status: 400 }));

      const list = store.createList({ name: "Notes list" });
      store.writeListHeaderNote(list.id, "a".repeat(100_000));
      expect(() =>
        normalizeItemOperations(store, [
          {
            kind: "update_list_note",
            listId: list.id,
            content: "b",
            mode: "append",
          },
        ]),
      ).toThrow(expect.objectContaining({ code: "invalid_note", status: 400 }));

      // Legacy/manual proposals bypass normalization but are still rejected
      // before persistence by createProposal.
      const manualOps: ProposalOperation[] = [
        {
          kind: "update_daily_note",
          operationId: "manual-daily",
          date,
          content: "c",
          mode: "append",
        },
      ];
      expect(() =>
        createProposal(store, {
          conversationId: null,
          summary: "manual over-cap daily append",
          operations: manualOps,
        }),
      ).toThrow(expect.objectContaining({ code: "invalid_note", status: 400 }));

      const task = store.createTask({
        title: "Manual task note",
        notes: "a".repeat(100_000),
      });
      const manualTaskOps: ProposalOperation[] = [
        {
          kind: "update_task_note",
          operationId: "manual-task-note",
          taskId: task.id,
          note: "b",
          mode: "append",
        },
      ];
      expect(() =>
        createProposal(store, {
          conversationId: null,
          summary: "manual over-cap task append",
          operations: manualTaskOps,
        }),
      ).toThrow(expect.objectContaining({ code: "invalid_note", status: 400 }));
    } finally {
      database.close();
    }
  });
});
