/**
 * Deterministic plan-my-day classification: a date-only task created through
 * the API with `{ dueDate }` but without `allDay: true` still carries a
 * due_date (and a sort_day_key the workspace counts treat as overdue), so the
 * planner must count it overdue instead of leaving it invisible.
 */
import { describe, expect, it } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import { TaskStore, buildPlanMyDay } from "../src/index.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const INBOX_ID = "01900000-0000-7000-8000-000000000002";
const NOW = "2026-12-10T12:00:00.000Z";
const PLAN_NOW = new Date("2026-12-10T09:00:00.000Z");

const DUE_DATE_NO_ALLDAY_ID = "01900000-0000-7000-8000-000000000010";
const ALLDAY_OVERDUE_ID = "01900000-0000-7000-8000-000000000011";
const TIMED_FUTURE_ID = "01900000-0000-7000-8000-000000000012";
const DUE_TODAY_NO_ALLDAY_ID = "01900000-0000-7000-8000-000000000013";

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
  ).run(INBOX_ID, USER_ID, NOW, NOW);
  const insert = db.prepare(
    `INSERT INTO tasks
       (id, user_id, list_id, title, status, priority, due_at, due_date, all_day,
        timezone, occurrence_seq, recurrence_mode, clamp_policy, missed_count,
        sort_key, rev, created_at, updated_at)
     VALUES (?, ?, NULL, ?, 'open', 0, ?, ?, ?, 'UTC', 0, 'schedule', 'skip', 0,
       ?, 1, ?, ?)`,
  );
  // API shape { dueDate: "2026-12-09" } without allDay: all_day=0, due_at NULL.
  insert.run(
    DUE_DATE_NO_ALLDAY_ID,
    USER_ID,
    "Past dueDate, no allDay",
    null,
    "2026-12-09",
    0,
    "V00000000000001",
    NOW,
    NOW,
  );
  insert.run(
    ALLDAY_OVERDUE_ID,
    USER_ID,
    "Past all-day",
    null,
    "2026-12-08",
    1,
    "V00000000000002",
    NOW,
    NOW,
  );
  insert.run(
    TIMED_FUTURE_ID,
    USER_ID,
    "Timed next week",
    "2026-12-17T09:00:00.000Z",
    null,
    0,
    "V00000000000003",
    NOW,
    NOW,
  );
  insert.run(
    DUE_TODAY_NO_ALLDAY_ID,
    USER_ID,
    "Today dueDate, no allDay",
    null,
    "2026-12-10",
    0,
    "V00000000000004",
    NOW,
    NOW,
  );
  return database;
}

describe("plan-my-day classification", () => {
  it("counts a past dueDate without allDay as overdue and plans a move for it", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const plan = buildPlanMyDay(store, {
        timezone: "UTC",
        now: PLAN_NOW,
        limit: 5,
      });
      expect(plan.overdue).toBe(2);
      expect(plan.dueToday).toBe(1);
      const targets = plan.operations.flatMap((operation) =>
        operation.kind === "update_task" ? [operation.taskId] : [],
      );
      expect(targets).toContain(DUE_DATE_NO_ALLDAY_ID);
      expect(targets).toContain(ALLDAY_OVERDUE_ID);
      // The past dueDate task is neither unscheduled nor skipped.
      expect(plan.unscheduled).toBe(0);
      expect(targets).not.toContain(DUE_TODAY_NO_ALLDAY_ID);
    } finally {
      database.close();
    }
  });

  it("leaves a timed future task out of the overdue plan", () => {
    const database = seed();
    try {
      const store = new TaskStore(database.sqlite, USER_ID);
      const plan = buildPlanMyDay(store, {
        timezone: "UTC",
        now: PLAN_NOW,
        limit: 5,
      });
      const targets = plan.operations.flatMap((operation) =>
        operation.kind === "update_task" ? [operation.taskId] : [],
      );
      expect(targets).not.toContain(TIMED_FUTURE_ID);
      expect(plan.considered).toBe(4);
    } finally {
      database.close();
    }
  });

  it("emits distinct ordered slots after the 18:00 rollover", () => {
    const database = seed();
    try {
      const db = database.sqlite;
      db.prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, status, priority, due_at, due_date, all_day,
            timezone, occurrence_seq, recurrence_mode, clamp_policy, missed_count,
            sort_key, rev, created_at, updated_at)
         VALUES (?, ?, NULL, ?, 'open', 0, NULL, NULL, 0, 'UTC', 0, 'schedule',
           'skip', 0, ?, 1, ?, ?)`,
      ).run(
        "01900000-0000-7000-8000-000000000014",
        USER_ID,
        "Unscheduled evening work",
        "V00000000000005",
        NOW,
        NOW,
      );
      const store = new TaskStore(db, USER_ID);
      const plan = buildPlanMyDay(store, {
        timezone: "UTC",
        now: new Date("2026-12-10T18:10:00.000Z"),
        limit: 3,
      });
      const dueAt = plan.operations.map((operation) =>
        operation.kind === "update_task" ? operation.patch.dueAt : null,
      );
      expect(dueAt).toEqual([
        "2026-12-11T09:00:00.000Z",
        "2026-12-11T09:45:00.000Z",
        "2026-12-11T10:30:00.000Z",
      ]);
    } finally {
      database.close();
    }
  });

  it("emits distinct ordered slots when the first quarter lands before 07:00", () => {
    const database = seed();
    try {
      const db = database.sqlite;
      db.prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, status, priority, due_at, due_date, all_day,
            timezone, occurrence_seq, recurrence_mode, clamp_policy, missed_count,
            sort_key, rev, created_at, updated_at)
         VALUES (?, ?, NULL, ?, 'open', 0, NULL, NULL, 0, 'UTC', 0, 'schedule',
           'skip', 0, ?, 1, ?, ?)`,
      ).run(
        "01900000-0000-7000-8000-000000000015",
        USER_ID,
        "Unscheduled early work",
        "V00000000000006",
        NOW,
        NOW,
      );
      const store = new TaskStore(db, USER_ID);
      const plan = buildPlanMyDay(store, {
        timezone: "UTC",
        now: new Date("2026-12-10T06:00:00.000Z"),
        limit: 3,
      });
      const dueAt = plan.operations.map((operation) =>
        operation.kind === "update_task" ? operation.patch.dueAt : null,
      );
      expect(dueAt).toEqual([
        "2026-12-10T09:00:00.000Z",
        "2026-12-10T09:45:00.000Z",
        "2026-12-10T10:30:00.000Z",
      ]);
    } finally {
      database.close();
    }
  });
});
