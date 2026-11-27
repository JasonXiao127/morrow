import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase, type BetterDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import {
  TaskMutationService,
  canAccessList,
  recordActivity,
  undoActivity,
  type TaskRow,
} from "../src/index.js";

const USER_ID = "01900000-0000-7000-8000-0000000000d1";
const OTHER_ID = "01900000-0000-7000-8000-0000000000d2";
const NOW = "2026-11-02T12:00:00.000Z";

let dir = "";
let db: BetterDb;
const service = () => new TaskMutationService(() => db);

function taskRow(overrides: Partial<TaskRow> = {}): TaskRow {
  const id = overrides.id ?? newId();
  return {
    id,
    user_id: USER_ID,
    list_id: null,
    title: "Domain task",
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

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-domain-"));
  db = openDatabase({ path: path.join(dir, "morrow.db") }).sqlite;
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
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("@morrow/domain", () => {
  it("persists a task through the shared service with activity", () => {
    const row = taskRow();
    service().persistTask({
      mode: "create",
      before: null,
      after: row,
      actor: "user",
      actorId: USER_ID,
      action: "task.create",
      eventType: "task.create",
      summary: "created",
    });
    const activity = db
      .prepare(
        "SELECT action, actor, before_json FROM activity WHERE entity_id = ? ORDER BY seq DESC LIMIT 1",
      )
      .get(row.id) as {
      action: string;
      actor: string;
      before_json: string | null;
    };
    expect(activity).toEqual({
      action: "task.create",
      actor: "user",
      before_json: null,
    });
    expect(canAccessList(db, USER_ID, "missing")).toBe(false);
  });

  it("reverts a create through the unified undo engine", () => {
    const row = taskRow();
    const result = service().persistTask({
      mode: "create",
      before: null,
      after: row,
      actor: "user",
      actorId: USER_ID,
      action: "task.create",
      eventType: "task.create",
      summary: "created",
    });
    const seq = db
      .prepare("SELECT seq FROM activity WHERE entity_id = ? ORDER BY seq DESC LIMIT 1")
      .get(row.id) as { seq: number };
    const undone = undoActivity(db, seq.seq, { actorId: USER_ID });
    expect(undone.seq).toBeGreaterThan(seq.seq);
    const live = db
      .prepare("SELECT deleted_at FROM tasks WHERE id = ?")
      .get(row.id) as { deleted_at: string | null };
    expect(live.deleted_at).not.toBeNull();
    const undoRow = db
      .prepare("SELECT action FROM activity WHERE seq = ?")
      .get(undone.seq) as { action: string };
    expect(undoRow.action).toBe("task.create.undo");
    void result;
  });

  it("keeps legacy wrapped completion snapshots undoable", () => {
    const row = taskRow();
    db.prepare(
      `INSERT INTO tasks (id, user_id, title, status, priority, all_day,
         occurrence_seq, missed_count, sort_key, rev, created_at, updated_at)
       VALUES (?, ?, ?, 'done', 0, 0, 0, 0, 'V00000000000000', 2, ?, ?)`,
    ).run(row.id, USER_ID, row.title, NOW, NOW);
    db.prepare(
      `INSERT INTO task_completions
         (id, task_id, occurrence_key, status, completed_at, source, rev, created_at)
       VALUES (?, ?, ?, 'completed', ?, 'user', 1, ?)`,
    ).run(`tc_${row.id}`, row.id, NOW, NOW, NOW);
    const before = { ...row, rev: 1 };
    const after = { task: { ...row, status: "done", rev: 2 }, completion: { id: `tc_${row.id}` } };
    const beforeSeq = recordActivity(db, {
      action: "task.complete",
      entityType: "task",
      entityId: row.id,
      before,
      after,
      actorId: USER_ID,
    });
    const undone = undoActivity(db, beforeSeq, { actorId: USER_ID });
    expect(undone.seq).toBeGreaterThan(beforeSeq);
    const task = db
      .prepare("SELECT status, rev FROM tasks WHERE id = ?")
      .get(row.id) as { status: string; rev: number };
    expect(task.status).toBe("open");
    expect(task.rev).toBe(3);
    const completion = db
      .prepare("SELECT deleted_at FROM task_completions WHERE id = ?")
      .get(`tc_${row.id}`) as { deleted_at: string | null };
    expect(completion.deleted_at).not.toBeNull();
  });
});
