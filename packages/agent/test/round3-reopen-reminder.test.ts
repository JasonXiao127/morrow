/**
 * Round-3 audit regressions for recurring reopen and reminder overrides:
 * - uncomplete/reopen of recurring tasks restores the occurrence schedule;
 * - proposal date overrides do not re-arm disabled/cleared reminders.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import {
  TaskStore,
  applyProposal,
  createProposal,
  normalizeItemOperations,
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
  overrides?: Record<
    number,
    { dueDate?: string | null; remindTime?: string | null }
  >,
) {
  const proposal = store.getProposal(proposalId);
  if (!proposal) throw new Error("proposal missing");
  return applyProposal(store, proposalId, {
    actorId: USER_ID,
    baseRev: proposal.baseRev ?? undefined,
    ...(overrides ? { overrides } : {}),
  });
}

function proposeNormalized(
  store: TaskStore,
  rawOperations: unknown[],
  summary: string,
  overrides?: Record<
    number,
    { dueDate?: string | null; remindTime?: string | null }
  >,
) {
  const operations = normalizeItemOperations(store, rawOperations);
  const proposal = createProposal(store, {
    conversationId: null,
    summary,
    operations,
  });
  const applied = applyStored(store, proposal.id, overrides);
  return { proposal, applied };
}

function createRoutine(
  store: TaskStore,
  overrides: Record<string, unknown> = {},
) {
  return store.createTask({
    title: "Daily routine",
    dueAt: "2026-12-01T09:00:00.000Z",
    allDay: false,
    timezone: "UTC",
    rrule: "FREQ=DAILY",
    dtstartLocal: "2026-12-01T09:00:00",
    ...overrides,
  });
}

describe("round-3 recurring reopen and reminder regressions", () => {
  it("restores the occurrence schedule when uncompleting an open recurring series", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const task = createRoutine(store);
      expect(task.nextOccurrenceAt).toBe("2026-12-01T09:00:00.000Z");
      expect(task.remindAt).toBe("2026-12-01T09:00:00.000Z");

      proposeNormalized(
        store,
        [{ kind: "complete_item", itemId: task.id, completed: true }],
        "complete routine",
      );
      let row = taskRow(database, task.id);
      expect(row["status"]).toBe("open");
      expect(row["completed_at"]).toBe(NOW);
      expect(row["next_occurrence_at"]).toBe("2026-12-02T09:00:00.000Z");
      expect(row["next_occurrence_local"]).toBe("2026-12-02T09:00:00");
      expect(row["occurrence_seq"]).toBe(1);
      expect(row["remind_at"]).toBe("2026-12-02T09:00:00.000Z");
      expect(liveCompletionCount(database, task.id)).toBe(1);

      proposeNormalized(
        store,
        [{ kind: "uncomplete_task", taskId: task.id }],
        "reopen routine",
      );
      row = taskRow(database, task.id);
      expect(row["status"]).toBe("open");
      expect(row["completed_at"]).toBeNull();
      expect(row["next_occurrence_at"]).toBe("2026-12-01T09:00:00.000Z");
      expect(row["next_occurrence_local"]).toBe("2026-12-01T09:00:00");
      expect(row["occurrence_seq"]).toBe(0);
      expect(row["remind_at"]).toBe("2026-12-01T09:00:00.000Z");
      expect(row["series_ended_at"]).toBeNull();
      expect(liveCompletionCount(database, task.id)).toBe(0);

      proposeNormalized(
        store,
        [{ kind: "complete_item", itemId: task.id, completed: true }],
        "complete routine again",
      );
      row = taskRow(database, task.id);
      expect(row["status"]).toBe("open");
      expect(row["completed_at"]).toBe(NOW);
      expect(row["next_occurrence_at"]).toBe("2026-12-02T09:00:00.000Z");
      expect(liveCompletionCount(database, task.id)).toBe(1);
    } finally {
      database.close();
    }
  });

  it("restores a finished recurring series on complete_item completed:false", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const task = createRoutine(store, { recurrenceCount: 1 });

      proposeNormalized(
        store,
        [{ kind: "complete_item", itemId: task.id, completed: true }],
        "complete one-off series",
      );
      let row = taskRow(database, task.id);
      expect(row["status"]).toBe("done");
      expect(row["completed_at"]).toBe(NOW);
      expect(row["next_occurrence_at"]).toBeNull();
      expect(row["remind_at"]).toBeNull();
      expect(row["series_ended_at"]).toBe(NOW);

      proposeNormalized(
        store,
        [{ kind: "complete_item", itemId: task.id, completed: false }],
        "reopen one-off series",
      );
      row = taskRow(database, task.id);
      expect(row["status"]).toBe("open");
      expect(row["completed_at"]).toBeNull();
      expect(row["next_occurrence_at"]).toBe("2026-12-01T09:00:00.000Z");
      expect(row["next_occurrence_local"]).toBe("2026-12-01T09:00:00");
      expect(row["occurrence_seq"]).toBe(0);
      expect(row["remind_at"]).toBe("2026-12-01T09:00:00.000Z");
      expect(row["series_ended_at"]).toBeNull();
      expect(liveCompletionCount(database, task.id)).toBe(0);

      proposeNormalized(
        store,
        [{ kind: "complete_item", itemId: task.id, completed: true }],
        "complete one-off series again",
      );
      row = taskRow(database, task.id);
      expect(row["status"]).toBe("done");
      expect(row["next_occurrence_at"]).toBeNull();
      expect(liveCompletionCount(database, task.id)).toBe(1);
    } finally {
      database.close();
    }
  });

  it("restores a recurring series ended by a final skip", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const task = createRoutine(store, { recurrenceCount: 1 });
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "skip final occurrence",
        operations: [
          {
            kind: "skip_task",
            operationId: "skip",
            taskId: task.id,
            baseRev: task.rev,
          },
        ],
      });
      applyStored(store, proposal.id);
      let row = taskRow(database, task.id);
      expect(row["status"]).toBe("done");
      expect(row["completed_at"]).toBe(NOW);
      expect(row["series_ended_at"]).toBe(NOW);
      expect(row["next_occurrence_at"]).toBeNull();
      expect(liveCompletionCount(database, task.id)).toBe(1);

      proposeNormalized(
        store,
        [{ kind: "uncomplete_task", taskId: task.id }],
        "reopen skipped series",
      );
      row = taskRow(database, task.id);
      expect(row["status"]).toBe("open");
      expect(row["completed_at"]).toBeNull();
      expect(row["next_occurrence_at"]).toBe("2026-12-01T09:00:00.000Z");
      expect(row["remind_at"]).toBe("2026-12-01T09:00:00.000Z");
      expect(row["series_ended_at"]).toBeNull();
      expect(liveCompletionCount(database, task.id)).toBe(0);
    } finally {
      database.close();
    }
  });

  it("restores a recurring schedule from the completion key when no activity snapshot exists", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const task = createRoutine(store);
      const done = store.completeTask(task.id, undefined, task.rev);
      expect(done.after.nextOccurrenceAt).toBe("2026-12-02T09:00:00.000Z");

      proposeNormalized(
        store,
        [{ kind: "uncomplete_task", taskId: task.id }],
        "reopen without activity",
      );
      const row = taskRow(database, task.id);
      expect(row["status"]).toBe("open");
      expect(row["completed_at"]).toBeNull();
      expect(row["next_occurrence_at"]).toBe("2026-12-01T09:00:00.000Z");
      expect(row["next_occurrence_local"]).toBe("2026-12-01T09:00:00");
      expect(row["occurrence_seq"]).toBe(0);
      expect(row["remind_at"]).toBe("2026-12-01T09:00:00.000Z");
      expect(liveCompletionCount(database, task.id)).toBe(0);
    } finally {
      database.close();
    }
  });

  it("keeps a disabled reminder off across a proposal date override", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const task = store.createTask({
        title: "Captured",
        dueAt: "2026-12-10T14:00:00.000Z",
        allDay: false,
        timezone: "UTC",
        reminderTimeLocal: "14:00:00",
        remindOffsetMinutes: 0,
        remindAt: null,
      });
      expect(taskRow(database, task.id)).toMatchObject({
        reminder_disabled: 1,
        remind_at: null,
        reminder_time_local: "14:00:00",
      });

      const renamed = normalizeItemOperations(store, [
        { kind: "update_item", itemId: task.id, title: "Renamed" },
      ]);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "move disabled reminder task",
        operations: renamed,
      });
      applyStored(store, proposal.id, { 0: { dueDate: "2026-12-15" } });
      expect(taskRow(database, task.id)).toMatchObject({
        due_at: "2026-12-15T14:00:00.000Z",
        remind_at: null,
        reminder_disabled: 1,
        reminder_time_local: "14:00:00",
      });

      // An explicit reviewer time still arms the reminder.
      const movedAgain = normalizeItemOperations(store, [
        { kind: "update_item", itemId: task.id, title: "Renamed again" },
      ]);
      const proposal2 = createProposal(store, {
        conversationId: null,
        summary: "arm explicitly with time override",
        operations: movedAgain,
      });
      applyStored(store, proposal2.id, {
        0: { dueDate: "2026-12-16", remindTime: "10:00" },
      });
      expect(taskRow(database, task.id)).toMatchObject({
        due_at: "2026-12-16T10:00:00.000Z",
        reminder_time_local: "10:00:00",
        remind_at: "2026-12-16T10:00:00.000Z",
        reminder_disabled: 0,
      });
    } finally {
      database.close();
    }
  });

  it("does not re-arm a reminder explicitly cleared by the proposal under a date override", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const task = store.createTask({
        title: "Captured clear",
        dueAt: "2026-12-10T14:00:00.000Z",
        allDay: false,
        timezone: "UTC",
        reminderTimeLocal: "14:00:00",
        remindOffsetMinutes: 0,
        remindAt: "2026-12-10T14:00:00.000Z",
      });
      expect(taskRow(database, task.id)["reminder_disabled"]).toBe(0);

      const cleared = normalizeItemOperations(store, [
        { kind: "update_item", itemId: task.id, remindTime: null },
      ]);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "clear reminder and move date",
        operations: cleared,
      });
      applyStored(store, proposal.id, { 0: { dueDate: "2026-12-15" } });
      expect(taskRow(database, task.id)).toMatchObject({
        due_at: "2026-12-15T14:00:00.000Z",
        remind_at: null,
        reminder_disabled: 1,
        reminder_time_local: null,
      });
    } finally {
      database.close();
    }
  });

  it("clears a timed task's pinned timezone when an override converts it to all-day", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const task = store.createTask({
        title: "Timed override",
        dueAt: "2026-12-10T14:00:00.000Z",
        allDay: false,
        timezone: "America/New_York",
      });
      const ops = normalizeItemOperations(store, [
        { kind: "update_item", itemId: task.id, title: "Timed override moved" },
      ]);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "convert timed task to all-day via override",
        operations: ops,
      });
      applyStored(store, proposal.id, {
        0: { dueDate: "2026-12-15", remindTime: null },
      });
      expect(taskRow(database, task.id)).toMatchObject({
        all_day: 1,
        due_date: "2026-12-15",
        timezone: null,
        remind_at: null,
        reminder_disabled: 1,
      });
    } finally {
      database.close();
    }
  });

  it("preserves a disabled all-day reminder config across a proposal date override", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const task = store.createTask({
        title: "Disabled all-day",
        dueDate: "2026-12-10",
        allDay: true,
        timezone: "UTC",
        reminderTimeLocal: "08:00:00",
        remindOffsetMinutes: 0,
        remindAt: null,
      });
      const ops = normalizeItemOperations(store, [
        { kind: "update_item", itemId: task.id, title: "Moved all-day" },
      ]);
      const proposal = createProposal(store, {
        conversationId: null,
        summary: "move disabled all-day task",
        operations: ops,
      });
      applyStored(store, proposal.id, { 0: { dueDate: "2026-12-15" } });
      expect(taskRow(database, task.id)).toMatchObject({
        due_date: "2026-12-15",
        all_day: 1,
        remind_at: null,
        reminder_disabled: 1,
        reminder_time_local: "08:00:00",
      });
    } finally {
      database.close();
    }
  });
});
