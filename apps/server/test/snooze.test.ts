/**
 * Snooze delivery (A2).
 *
 * Snoozing is a re-arm, not a silence. A snoozed reminder used to be dropped for
 * every task shape: the fired occurrence key was still in `deliveries`, the
 * unique index is not partial, so `INSERT OR IGNORE` produced nothing and the
 * task stayed due forever. These tests pin the behaviour for one-off,
 * schedule-mode and completion-mode tasks.
 */
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import { newId } from "@morrow/shared";
import { enqueueDueWork } from "../src/scheduler.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const databases: MorrowDatabase[] = [];

function setup(): MorrowDatabase {
  const database = openDatabase({ path: ":memory:" });
  databases.push(database);
  database.sqlite
    .prepare(
      `INSERT INTO users (id, username, password_hash, timezone, created_at, updated_at)
       VALUES (?, 'owner', 'not-a-real-hash', 'UTC', ?, ?)`,
    )
    .run(USER_ID, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  return database;
}

function insertTask(
  database: MorrowDatabase,
  overrides: Record<string, unknown> = {},
): string {
  const id = (overrides["id"] as string) ?? newId();
  const now = "2026-01-01T00:00:00.000Z";
  const cols = [
    "id",
    "user_id",
    "title",
    "status",
    "priority",
    "all_day",
    "timezone",
    "due_at",
    "due_date",
    "remind_at",
    "reminder_time_local",
    "remind_offset_minutes",
    "snoozed_until",
    "dtstart_local",
    "next_occurrence_at",
    "next_occurrence_local",
    "rrule",
    "recurrence_mode",
    "clamp_policy",
    "missed_count",
    "occurrence_seq",
    "created_at",
    "updated_at",
  ];
  const row: Record<string, unknown> = {
    id,
    user_id: USER_ID,
    title: "Test",
    status: "open",
    priority: 1,
    all_day: 0,
    timezone: "UTC",
    due_at: null,
    due_date: null,
    remind_at: null,
    reminder_time_local: null,
    remind_offset_minutes: null,
    snoozed_until: null,
    dtstart_local: null,
    next_occurrence_at: null,
    next_occurrence_local: null,
    rrule: null,
    recurrence_mode: "schedule",
    clamp_policy: "skip",
    missed_count: 0,
    occurrence_seq: 0,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
  row["id"] = id;
  row["user_id"] = USER_ID;
  database.sqlite
    .prepare(
      `INSERT INTO tasks (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
    )
    .run(...cols.map((c) => row[c] ?? null));
  return id;
}

/** The reminder that already fired, occupying its occurrence key. */
function insertFiredDelivery(
  database: MorrowDatabase,
  taskId: string,
  occurrenceKey: string,
): void {
  const now = "2026-11-02T11:00:00.000Z";
  database.sqlite
    .prepare(
      `INSERT INTO deliveries
         (id, task_id, occurrence_key, kind, channel, subscription_id, status,
          attempts, next_attempt_at, last_status, last_error, created_at, updated_at)
       VALUES (?, ?, ?, 'reminder', 'webpush', '', 'sent', 1, NULL, 'sent', NULL, ?, ?)`,
    )
    .run(newId(), taskId, occurrenceKey, now, now);
}

function deliveries(
  database: MorrowDatabase,
  taskId: string,
): Array<{ occurrence_key: string }> {
  return database.sqlite
    .prepare(
      "SELECT occurrence_key FROM deliveries WHERE task_id = ? ORDER BY created_at",
    )
    .all(taskId) as Array<{ occurrence_key: string }>;
}

function taskRow(
  database: MorrowDatabase,
  taskId: string,
): { snoozed_until: string | null; next_occurrence_at: string | null } {
  return database.sqlite
    .prepare("SELECT snoozed_until, next_occurrence_at FROM tasks WHERE id = ?")
    .get(taskId) as {
    snoozed_until: string | null;
    next_occurrence_at: string | null;
  };
}

function revOf(database: MorrowDatabase, taskId: string): number {
  return (
    database.sqlite
      .prepare("SELECT rev FROM tasks WHERE id = ?")
      .get(taskId) as { rev: number }
  ).rev;
}

afterEach(() => {
  while (databases.length > 0) {
    try {
      databases.pop()?.close();
    } catch {
      // ignore
    }
  }
});

describe("snoozed reminders", () => {
  it("delivers a due snooze even when reminder_disabled is set", () => {
    const db = setup();
    const taskId = insertTask(db, {
      title: "Disabled snooze",
      due_at: "2026-11-02T11:00:00.000Z",
      remind_at: null,
      snoozed_until: "2026-11-02T12:10:00.000Z",
    });
    db.sqlite
      .prepare("UPDATE tasks SET reminder_disabled = 1 WHERE id = ?")
      .run(taskId);

    const result = enqueueDueWork(db.sqlite, {
      now: new Date("2026-11-02T12:11:00.000Z"),
    });
    expect(result.deliveriesInserted).toBe(1);
    expect(deliveries(db, taskId).map((row) => row.occurrence_key)).toContain(
      "snooze:2026-11-02T12:10:00.000Z",
    );
    expect(taskRow(db, taskId).snoozed_until).toBeNull();
  });

  it("fires exactly once at snoozed_until for a one-off task", () => {
    const db = setup();
    const taskId = insertTask(db, {
      title: "Snoozed one-off",
      due_at: "2026-11-02T11:00:00.000Z",
      remind_at: null,
      snoozed_until: "2026-11-02T12:10:00.000Z",
    });
    insertFiredDelivery(db, taskId, "2026-11-02T11:00:00.000Z");
    const revBefore = revOf(db, taskId);

    // Still snoozed: the row is gated out entirely.
    const early = enqueueDueWork(db.sqlite, {
      now: new Date("2026-11-02T12:05:00.000Z"),
    });
    expect(early.deliveriesInserted).toBe(0);

    const due = enqueueDueWork(db.sqlite, {
      now: new Date("2026-11-02T12:11:00.000Z"),
    });
    expect(due.deliveriesInserted).toBe(1);
    expect(deliveries(db, taskId).map((row) => row.occurrence_key)).toContain(
      "snooze:2026-11-02T12:10:00.000Z",
    );
    expect(taskRow(db, taskId).snoozed_until).toBeNull();
    // Snooze expiry alone is pure enqueue: rev/ETag stays put.
    expect(revOf(db, taskId)).toBe(revBefore);

    // Idempotent across ticks.
    const again = enqueueDueWork(db.sqlite, {
      now: new Date("2026-11-02T12:30:00.000Z"),
    });
    expect(again.deliveriesInserted).toBe(0);
    const snoozes = deliveries(db, taskId).filter((row) =>
      row.occurrence_key.startsWith("snooze:"),
    );
    expect(snoozes).toHaveLength(1);
  });

  it("advances a stale schedule-mode boundary without recording a miss", () => {
    const db = setup();
    const taskId = insertTask(db, {
      title: "Snoozed daily",
      rrule: "FREQ=DAILY",
      dtstart_local: "2026-11-01T09:00:00",
      timezone: "UTC",
      next_occurrence_at: "2026-11-02T09:00:00.000Z",
      next_occurrence_local: "2026-11-02T09:00:00",
      remind_at: null,
      snoozed_until: "2026-11-02T12:10:00.000Z",
    });
    insertFiredDelivery(db, taskId, "2026-11-02T09:00:00.000Z");
    const revBefore = revOf(db, taskId);

    const result = enqueueDueWork(db.sqlite, {
      now: new Date("2026-11-02T12:11:00.000Z"),
    });

    expect(result.deliveriesInserted).toBe(1);
    expect(result.missedInserted).toBe(0);
    // Consuming the stale boundary advances the series: rev bumps.
    expect(revOf(db, taskId)).toBe(revBefore + 1);
    expect(
      db.sqlite
        .prepare("SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ?")
        .get(taskId),
    ).toEqual({ n: 0 });
    // The boundary the snooze covered is consumed, not re-fired.
    expect(taskRow(db, taskId).next_occurrence_at).toBe(
      "2026-11-03T09:00:00.000Z",
    );
  });

  it("clears the boundary when snoozing past the final occurrence", () => {
    const db = setup();
    const taskId = insertTask(db, {
      title: "Snoozed final occurrence",
      rrule: "FREQ=DAILY;COUNT=1",
      dtstart_local: "2026-11-02T09:00:00",
      timezone: "UTC",
      next_occurrence_at: "2026-11-02T09:00:00.000Z",
      next_occurrence_local: "2026-11-02T09:00:00",
      remind_at: null,
      snoozed_until: "2026-11-02T12:10:00.000Z",
    });
    insertFiredDelivery(db, taskId, "2026-11-02T09:00:00.000Z");
    const revBefore = revOf(db, taskId);

    const first = enqueueDueWork(db.sqlite, {
      now: new Date("2026-11-02T12:11:00.000Z"),
    });
    expect(first.deliveriesInserted).toBe(1);
    expect(first.missedInserted).toBe(0);
    expect(taskRow(db, taskId).next_occurrence_at).toBeNull();
    expect(
      (
        db.sqlite
          .prepare("SELECT series_ended_at FROM tasks WHERE id = ?")
          .get(taskId) as { series_ended_at: string | null }
      ).series_ended_at,
    ).not.toBeNull();
    // Series end is field-changing: rev bumps.
    expect(revOf(db, taskId)).toBe(revBefore + 1);

    // The ended series must stay quiet: no duplicate reminder, miss or digest.
    const second = enqueueDueWork(db.sqlite, {
      now: new Date("2026-11-02T13:11:00.000Z"),
    });
    expect(second.deliveriesInserted).toBe(0);
    expect(second.missedInserted).toBe(0);
    expect(second.digests).toBe(0);
    expect(
      db.sqlite
        .prepare("SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ?")
        .get(taskId),
    ).toEqual({ n: 0 });
    const actions = (
      db.sqlite
        .prepare("SELECT action FROM activity WHERE entity_id = ?")
        .all(taskId) as Array<{ action: string }>
    ).map((row) => row.action);
    expect(actions).not.toContain("task.missed");
    expect(actions).not.toContain("reminder.digest");
    expect(
      deliveries(db, taskId).filter((row) =>
        row.occurrence_key.startsWith("snooze:"),
      ),
    ).toHaveLength(1);
  });

  it("keeps a completion-mode occurrence open", () => {
    const db = setup();
    const taskId = insertTask(db, {
      title: "Snoozed completion series",
      rrule: "FREQ=DAILY",
      dtstart_local: "2026-11-01T09:00:00",
      timezone: "UTC",
      recurrence_mode: "completion",
      next_occurrence_at: "2026-11-02T09:00:00.000Z",
      next_occurrence_local: "2026-11-02T09:00:00",
      remind_at: null,
      snoozed_until: "2026-11-02T12:10:00.000Z",
    });
    insertFiredDelivery(db, taskId, "2026-11-02T09:00:00.000Z");

    const result = enqueueDueWork(db.sqlite, {
      now: new Date("2026-11-02T12:11:00.000Z"),
    });

    expect(result.deliveriesInserted).toBe(1);
    // The user still has to complete this occurrence.
    expect(taskRow(db, taskId).next_occurrence_at).toBe(
      "2026-11-02T09:00:00.000Z",
    );
  });

  it("does not disturb a future re-armed reminder", () => {
    const db = setup();
    const taskId = insertTask(db, {
      title: "Snoozed with a future reminder",
      due_at: "2026-11-02T18:00:00.000Z",
      remind_at: "2026-11-02T17:50:00.000Z",
      snoozed_until: "2026-11-02T12:10:00.000Z",
    });

    enqueueDueWork(db.sqlite, { now: new Date("2026-11-02T12:11:00.000Z") });

    // The snooze delivery is separate from the reminder already armed for later.
    const remind = db.sqlite
      .prepare("SELECT remind_at FROM tasks WHERE id = ?")
      .get(taskId) as { remind_at: string | null };
    expect(remind.remind_at).toBe("2026-11-02T17:50:00.000Z");
    expect(deliveries(db, taskId).map((row) => row.occurrence_key)).toContain(
      "snooze:2026-11-02T12:10:00.000Z",
    );
  });
});
