/**
 * Round-2 audit regressions for agent operations, proposals, and reopen:
 * repeat-only edits keep the wall clock, date-only apply overrides preserve
 * reminders and recurring DTSTART, uncomplete does not wipe live completion
 * rows from an open recurring series, duplicate create_list ids fail with a
 * typed conflict, and oversized update_item notes are rejected.
 */
import { describe, expect, it } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import {
  SnapshotService,
  TaskStore,
  applyProposal,
  createProposal,
  normalizeItemOperations,
} from "../src/index.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const LIST_ID = "01900000-0000-7000-8000-000000000002";
const NOW = "2026-12-01T12:00:00.000Z";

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

function taskRow(database: MorrowDatabase, id: string) {
  return database.sqlite
    .prepare("SELECT * FROM tasks WHERE id = ?")
    .get(id) as Record<string, unknown>;
}

function liveCompletionCount(database: MorrowDatabase, taskId: string): number {
  return (
    database.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND deleted_at IS NULL",
      )
      .get(taskId) as { n: number }
  ).n;
}

function applyStored(
  store: TaskStore,
  proposalId: string,
  overrides?: Record<number, { dueDate?: string | null; remindTime?: string | null }>,
) {
  const proposal = store.getProposal(proposalId);
  if (!proposal) throw new Error("proposal missing");
  return applyProposal(store, proposalId, {
    actorId: USER_ID,
    baseRev: proposal.baseRev ?? undefined,
    ...(overrides ? { overrides } : {}),
  });
}

describe("round-2 agent regressions", () => {
  it("keeps a timed task's wall clock on a repeat-only update", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const task = store.createTask({
        title: "Timed task",
        dueAt: "2026-12-10T14:00:00.000Z",
        allDay: false,
        timezone: "UTC",
      });
      const operations = normalizeItemOperations(store, [
        { kind: "update_item", itemId: task.id, repeat: "weekly" },
      ]);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "Repeat weekly",
        operations,
      });
      applyStored(store, proposal.id);
      const row = taskRow(database, task.id);
      expect(row["rrule"]).toBe("FREQ=WEEKLY");
      expect(row["due_at"]).toBe("2026-12-10T14:00:00.000Z");
      expect(row["dtstart_local"]).toBe("2026-12-10T14:00:00");
      expect(row["next_occurrence_at"]).toBe("2026-12-10T14:00:00.000Z");
      expect(row["remind_at"]).toBe("2026-12-10T14:00:00.000Z");
    } finally {
      database.close();
    }
  });

  it("preserves a create_item reminder on a date-only apply override", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const operations = normalizeItemOperations(store, [
        {
          kind: "create_item",
          title: "Timed create",
          dueDate: "2026-12-10",
          remindTime: "10:30",
        },
      ]);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "Create timed item",
        operations,
      });
      applyStored(store, proposal.id, { 0: { dueDate: "2026-12-15" } });
      const row = database.sqlite
        .prepare("SELECT * FROM tasks WHERE title = ?")
        .get("Timed create") as Record<string, unknown>;
      expect(row["due_at"]).toBe("2026-12-15T10:30:00.000Z");
      expect(row["due_date"]).toBeNull();
      expect(row["all_day"]).toBe(0);
      expect(row["reminder_time_local"]).toBe("10:30:00");
      expect(row["remind_at"]).toBe("2026-12-15T10:30:00.000Z");
    } finally {
      database.close();
    }
  });

  it("preserves an update_item reminder on a date-only apply override", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const task = store.createTask({
        title: "Update target",
        dueAt: "2026-12-10T09:00:00.000Z",
        allDay: false,
        timezone: "UTC",
      });
      const operations = normalizeItemOperations(store, [
        {
          kind: "update_item",
          itemId: task.id,
          dueDate: "2026-12-12",
          remindTime: "16:00",
        },
      ]);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "Move reminder",
        operations,
      });
      applyStored(store, proposal.id, { 0: { dueDate: "2026-12-15" } });
      const row = taskRow(database, task.id);
      expect(row["due_at"]).toBe("2026-12-15T16:00:00.000Z");
      expect(row["due_date"]).toBeNull();
      expect(row["all_day"]).toBe(0);
      expect(row["reminder_time_local"]).toBe("16:00:00");
      expect(row["remind_at"]).toBe("2026-12-15T16:00:00.000Z");
    } finally {
      database.close();
    }
  });

  it("preserves an explicit remindAt offset on a date-only apply override", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "Create offset reminder",
        operations: [
          {
            kind: "create_task",
            operationId: "offset",
            input: {
              title: "Offset reminder",
              dueAt: "2026-12-10T14:00:00.000Z",
              allDay: false,
              timezone: "UTC",
              remindAt: "2026-12-10T13:30:00.000Z",
            },
          },
        ],
      });
      applyStored(store, proposal.id, { 0: { dueDate: "2026-12-15" } });
      const row = database.sqlite
        .prepare("SELECT * FROM tasks WHERE title = ?")
        .get("Offset reminder") as Record<string, unknown>;
      expect(row["due_at"]).toBe("2026-12-15T14:00:00.000Z");
      expect(row["remind_at"]).toBe("2026-12-15T13:30:00.000Z");
      expect(row["due_date"]).toBeNull();
      expect(row["all_day"]).toBe(0);
    } finally {
      database.close();
    }
  });

  it("moves a recurring create's DTSTART and next occurrence with a date override", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const operations = normalizeItemOperations(store, [
        {
          kind: "create_item",
          title: "Daily routine",
          dueDate: "2026-12-10",
          repeat: "daily",
        },
      ]);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "Create daily routine",
        operations,
      });
      applyStored(store, proposal.id, { 0: { dueDate: "2026-12-20" } });
      const row = database.sqlite
        .prepare("SELECT * FROM tasks WHERE title = ?")
        .get("Daily routine") as Record<string, unknown>;
      expect(row["due_date"]).toBe("2026-12-20");
      expect(row["rrule"]).toBe("FREQ=DAILY");
      expect(row["dtstart_local"]).toBe("2026-12-20T09:00:00");
      expect(row["next_occurrence_at"]).toBe("2026-12-20T09:00:00.000Z");
      expect(row["remind_at"]).toBe("2026-12-20T09:00:00.000Z");
    } finally {
      database.close();
    }
  });

  it("updates an existing recurring task's DTSTART on a date-only override", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const task = store.createTask({
        title: "Existing daily",
        dueDate: "2026-12-10",
        allDay: true,
        timezone: "UTC",
        rrule: "FREQ=DAILY",
        dtstartLocal: "2026-12-10T09:00:00",
      });
      const operations = normalizeItemOperations(store, [
        { kind: "update_item", itemId: task.id, title: "Existing daily moved" },
      ]);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "Move existing series",
        operations,
      });
      applyStored(store, proposal.id, { 0: { dueDate: "2026-12-22" } });
      const row = taskRow(database, task.id);
      expect(row["due_date"]).toBe("2026-12-22");
      expect(row["dtstart_local"]).toBe("2026-12-22T09:00:00");
      expect(row["next_occurrence_at"]).toBe("2026-12-22T09:00:00.000Z");
      expect(row["remind_at"]).toBe("2026-12-22T09:00:00.000Z");
    } finally {
      database.close();
    }
  });

  it("does not wipe live completion history when uncompleting an open recurring series", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const task = store.createTask({
        title: "Open routine",
        dueAt: "2026-12-10T09:00:00.000Z",
        allDay: false,
        timezone: "UTC",
        rrule: "FREQ=DAILY",
        dtstartLocal: "2026-12-10T09:00:00",
      });
      store.skipTask(task.id);
      expect(liveCompletionCount(database, task.id)).toBe(1);
      const operations = normalizeItemOperations(store, [
        { kind: "uncomplete_task", taskId: task.id },
      ]);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "Reopen open series",
        operations,
      });
      applyStored(store, proposal.id);
      const row = taskRow(database, task.id);
      expect(row["status"]).toBe("open");
      expect(liveCompletionCount(database, task.id)).toBe(1);
    } finally {
      database.close();
    }
  });

  it("rejects a duplicate create_list listId at normalize and apply with a typed conflict", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      expect(() =>
        normalizeItemOperations(store, [
          { kind: "create_list", name: "Dup", listId: LIST_ID },
        ]),
      ).toThrow(
        expect.objectContaining({ code: "list_exists", status: 409 }),
      );
      expect(() =>
        store.createList({ id: LIST_ID, name: "Dup" }),
      ).toThrow(expect.objectContaining({ code: "list_exists", status: 409 }));

      // Legacy/already-stored proposals still fail with a typed AgentError,
      // never a raw SQLite constraint 500.
      const legacy = createProposal(store, {
        conversationId: null,
        summary: "Legacy duplicate list",
        operations: [
          {
            kind: "create_list",
            operationId: "dup-list",
            listId: LIST_ID,
            name: "Dup",
            mode: "tasks",
            color: null,
          },
        ],
      });
      expect(() => applyStored(store, legacy.id)).toThrow(
        expect.objectContaining({ code: "list_exists", status: 409 }),
      );
    } finally {
      database.close();
    }
  });

  it("rejects oversized update_item notes through raw normalization and proposal validation", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const task = store.createTask({ title: "Notes target" });
      const oversized = "x".repeat(100_001);
      expect(() =>
        normalizeItemOperations(store, [
          { kind: "update_item", itemId: task.id, notes: oversized },
        ]),
      ).toThrow(
        expect.objectContaining({ code: "invalid_note", status: 400 }),
      );
      expect(() =>
        createProposal(store, {
          conversationId: null,
          summary: "Oversized legacy notes",
          operations: [
            {
              kind: "update_task",
              operationId: "notes",
              taskId: task.id,
              baseRev: task.rev,
              patch: { notes: oversized },
            },
          ],
        }),
      ).toThrow(
        expect.objectContaining({ code: "invalid_note", status: 400 }),
      );
    } finally {
      database.close();
    }
  });

  it("applies the snapshot completed-days cutoff before the 300-row page cap", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const insert = database.sqlite.prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, status, priority, all_day,
            occurrence_seq, recurrence_mode, clamp_policy, missed_count,
            completed_at, sort_key, rev, created_at, updated_at)
         VALUES (?, ?, NULL, ?, 'done', 0, 0, 0, 'schedule', 'skip', 0, ?, ?,
           1, ?, ?)`,
      );
      for (let i = 0; i < 301; i += 1) {
        insert.run(
          `old-done-${i}`,
          USER_ID,
          `Old done ${i}`,
          "2026-11-01T10:00:00.000Z",
          `A${String(i).padStart(3, "0")}`,
          NOW,
          NOW,
        );
      }
      insert.run(
        "recent-done",
        USER_ID,
        "Recent done",
        "2026-12-09T10:00:00.000Z",
        "Z999",
        NOW,
        NOW,
      );
      const snapshot = new SnapshotService(store).getWorkspace({
        now: new Date("2026-12-10T12:00:00.000Z"),
        includeCompletedDays: 2,
        limit: 300,
      });
      expect(snapshot.items.map((item) => item.id)).toContain("recent-done");
      expect(snapshot.items.some((item) => item.id.startsWith("old-done-"))).toBe(
        false,
      );
    } finally {
      database.close();
    }
  });

  it("leaves agent-created all-day tasks inherited from the account timezone", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const operations = normalizeItemOperations(store, [
        {
          kind: "create_item",
          title: "All-day inherited",
          dueDate: "2026-12-10",
        },
        {
          kind: "create_item",
          title: "All-day inherited series",
          dueDate: "2026-12-10",
          repeat: "daily",
        },
      ]);
      for (const operation of operations) {
        expect(operation.kind).toBe("create_task");
        if (operation.kind === "create_task") {
          expect(operation.input.timezone).toBeUndefined();
        }
      }
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "Create all-day items",
        operations,
      });
      applyStored(store, proposal.id);

      const rows = database.sqlite
        .prepare(
          `SELECT title, all_day, timezone, remind_at, next_occurrence_at,
                  dtstart_local
             FROM tasks
            WHERE title LIKE 'All-day inherited%'
            ORDER BY title`,
        )
        .all() as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        {
          title: "All-day inherited",
          all_day: 1,
          timezone: null,
          remind_at: "2026-12-10T09:00:00.000Z",
          next_occurrence_at: null,
          dtstart_local: null,
        },
        {
          title: "All-day inherited series",
          all_day: 1,
          timezone: null,
          remind_at: "2026-12-10T09:00:00.000Z",
          next_occurrence_at: "2026-12-10T09:00:00.000Z",
          dtstart_local: "2026-12-10T09:00:00",
        },
      ]);
    } finally {
      database.close();
    }
  });

  it("leaves an agent all-day apply override inherited from the account timezone", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const operations = normalizeItemOperations(store, [
        {
          kind: "create_item",
          title: "All-day overridden",
          dueDate: "2026-12-10",
        },
      ]);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "Create and override an all-day item",
        operations,
      });
      applyStored(store, proposal.id, { 0: { dueDate: "2026-12-20" } });
      const row = taskRow(
        database,
        (
          database.sqlite
            .prepare("SELECT id FROM tasks WHERE title = ?")
            .get("All-day overridden") as { id: string }
        ).id,
      );
      expect(row["all_day"]).toBe(1);
      expect(row["timezone"]).toBeNull();
      expect(row["remind_at"]).toBe("2026-12-20T09:00:00.000Z");
    } finally {
      database.close();
    }
  });
});
