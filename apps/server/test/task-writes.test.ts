import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb, type BetterDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { taskMutationService } from "../src/taskWrites.js";
import type { TaskRow } from "../src/tasks.js";

const USER_ID = "01900000-0000-7000-8000-0000000000c1";
const OTHER_ID = "01900000-0000-7000-8000-0000000000c2";
const NOW = "2026-11-02T12:00:00.000Z";
let dir = "";
let db: BetterDb;

function taskRow(overrides: Partial<TaskRow> = {}): TaskRow {
  const id = overrides.id ?? newId();
  return {
    id,
    user_id: USER_ID,
    list_id: null,
    title: "Service task",
    notes: null,
    ical_uid: `${id}@morrow`,
    caldav_href: `${id}.ics`,
    status: "open",
    priority: 0,
    due_at: null,
    due_date: null,
    all_day: 0,
    timezone: "UTC",
    remind_at: null,
    reminder_time_local: null,
    remind_offset_minutes: null,
    snoozed_until: null,
    dtstart_local: null,
    next_occurrence_at: null,
    next_occurrence_local: null,
    occurrence_seq: 0,
    rrule: null,
    recurrence_until_utc: null,
    recurrence_until_date: null,
    recurrence_count: null,
    wkst: null,
    recurrence_mode: "schedule",
    clamp_policy: "skip",
    series_ended_at: null,
    missed_count: 0,
    completed_at: null,
    sort_key: "V00000000000000",
    created_by: "user",
    updated_by: "user",
    rev: 1,
    created_at: NOW,
    updated_at: NOW,
    deleted_at: null,
    ...overrides,
  };
}

function pendingDelivery(taskId: string, subscriptionId = ""): string {
  const id = newId();
  db.prepare(
    `INSERT INTO deliveries
       (id, task_id, occurrence_key, kind, channel, subscription_id,
        status, attempts, rev, created_at, updated_at)
     VALUES (?, ?, ?, 'reminder', 'webpush', ?, 'pending', 0, 1, ?, ?)`,
  ).run(id, taskId, NOW, subscriptionId, NOW, NOW);
  return id;
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-task-writes-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  closeDb();
  db = getDb();
  db.prepare(
    `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
     VALUES (?, 'owner', 'not-used', 'UTC', 1, ?, ?)`,
  ).run(USER_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
     VALUES (?, 'other', 'not-used', 'UTC', 1, ?, ?)`,
  ).run(OTHER_ID, NOW, NOW);
});

afterAll(() => {
  closeDb();
  delete process.env["DATABASE_PATH"];
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("TaskMutationService", () => {
  it("creates with one activity row and no duplicate event work", () => {
    const row = taskRow();
    const result = taskMutationService.persistTask({
      mode: "create",
      before: null,
      after: row,
      actor: "user",
      actorId: USER_ID,
      action: "task.create",
      eventType: "task.create",
      summary: "created",
    });
    expect(result.after.id).toBe(row.id);
    const activity = db
      .prepare(
        `SELECT actor, action, entity_id FROM activity
          WHERE entity_id = ? ORDER BY seq DESC LIMIT 1`,
      )
      .get(row.id) as { actor: string; action: string; entity_id: string };
    expect(activity).toEqual({
      actor: "user",
      action: "task.create",
      entity_id: row.id,
    });
  });

  it("cancels every pending reminder on a state-changing update", () => {
    const row = taskRow();
    taskMutationService.persistTask({
      mode: "create",
      before: null,
      after: row,
      actor: "user",
      actorId: USER_ID,
      action: "task.create",
      eventType: "task.create",
      summary: "created",
    });
    const delivery = pendingDelivery(row.id);
    taskMutationService.persistTask({
      mode: "update",
      before: row,
      after: { ...row, status: "done", rev: 2, completed_at: NOW },
      actor: "user",
      actorId: USER_ID,
      action: "task.complete",
      eventType: "task.complete",
      summary: "completed",
      deliveryPolicy: "all",
    });
    expect(
      db.prepare("SELECT 1 FROM deliveries WHERE id = ?").get(delivery),
    ).toBeUndefined();
  });

  it("skips only recipients who lost access on a move", () => {
    const row = taskRow();
    taskMutationService.persistTask({
      mode: "create",
      before: null,
      after: row,
      actor: "user",
      actorId: USER_ID,
      action: "task.create",
      eventType: "task.create",
      summary: "created",
    });
    db.prepare(
      `INSERT INTO push_subscriptions
         (id, user_id, endpoint, endpoint_hash, p256dh, auth, enabled, fail_count, created_at, updated_at)
       VALUES ('sub-other', ?, 'https://fcm.googleapis.com/fcm/send/other', 'h', 'p', 'a', 1, 0, ?, ?)`,
    ).run(OTHER_ID, NOW, NOW);
    const delivery = pendingDelivery(row.id, "sub-other");
    taskMutationService.persistTask({
      mode: "update",
      before: row,
      after: { ...row, list_id: null, rev: 2 },
      actor: "user",
      actorId: USER_ID,
      action: "task.update",
      eventType: "task.update",
      summary: "moved",
      deliveryPolicy: "lost-access",
    });
    expect(
      (
        db.prepare("SELECT status FROM deliveries WHERE id = ?").get(delivery) as {
          status: string;
        }
      ).status,
    ).toBe("skipped");
  });

  it("rolls the task row and activity back when txWork throws", () => {
    const row = taskRow();
    expect(() =>
      taskMutationService.persistTask({
        mode: "create",
        before: null,
        after: row,
        actor: "user",
        actorId: USER_ID,
        action: "task.create",
        eventType: "task.create",
        summary: "created",
        txWork: () => {
          throw new Error("boom");
        },
      }),
    ).toThrow(/boom/);
    expect(db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(row.id)).toBeUndefined();
    expect(
      db.prepare("SELECT 1 FROM activity WHERE entity_id = ?").get(row.id),
    ).toBeUndefined();
  });
});
