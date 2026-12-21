import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase, type BetterDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import {
  TaskMutationService,
  canAccessList,
  deliveryRecipientLostAccess,
  recordActivity,
  resetExceptionSkippedDeliveriesForOccurrence,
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

  it("fails closed for a deleted or missing task, but not for a missing subscription", () => {
    const row = taskRow();
    db.prepare(
      `INSERT INTO tasks (id, user_id, title, status, priority, all_day,
         occurrence_seq, missed_count, sort_key, rev, created_at, updated_at)
       VALUES (?, ?, ?, 'open', 0, 0, 0, 0, 'V00000000000000', 1, ?, ?)`,
    ).run(row.id, USER_ID, row.title, NOW, NOW);
    const subscriptionId = newId();
    db.prepare(
      `INSERT INTO push_subscriptions
         (id, user_id, endpoint, endpoint_hash, p256dh, auth, enabled,
          fail_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'p256dh-test', 'auth-test', 1, 0, ?, ?)`,
    ).run(
      subscriptionId,
      USER_ID,
      `https://fcm.googleapis.com/fcm/send/${subscriptionId}`,
      `hash-${subscriptionId}`,
      NOW,
      NOW,
    );
    const delivery = (overrides: {
      channel?: string;
      subscription_id?: string;
      task_id?: string;
    }) => ({
      channel: "webpush",
      subscription_id: subscriptionId,
      task_id: row.id,
      ...overrides,
    });

    // Live private task owned by the subscription user: access retained.
    expect(deliveryRecipientLostAccess(db, delivery({}))).toBe(false);
    // The '' no-device marker and non-webpush channels are not this check.
    expect(
      deliveryRecipientLostAccess(db, delivery({ subscription_id: "" })),
    ).toBe(false);
    expect(
      deliveryRecipientLostAccess(db, delivery({ channel: "ntfy" })),
    ).toBe(false);
    // Missing subscription alone stays false: send paths dead-letter
    // missing/disabled subscriptions separately.
    expect(
      deliveryRecipientLostAccess(
        db,
        delivery({ subscription_id: newId() }),
      ),
    ).toBe(false);
    // Missing task: lost access.
    expect(
      deliveryRecipientLostAccess(db, delivery({ task_id: newId() })),
    ).toBe(true);
    // Soft-deleted task: lost access (fail closed), even though the owner
    // would otherwise match the access query.
    db.prepare("UPDATE tasks SET deleted_at = ? WHERE id = ?").run(
      NOW,
      row.id,
    );
    expect(deliveryRecipientLostAccess(db, delivery({}))).toBe(true);
  });

  describe("deliveryRecipientLostAccess notification targets", () => {
    const TARGET_KINDS = ["ntfy", "webhook"] as const;

    function insertTarget(
      kind: (typeof TARGET_KINDS)[number],
      userId: string,
      deletedAt: string | null = null,
    ): string {
      const id = newId();
      db.prepare(
        `INSERT INTO notification_targets
           (id, user_id, kind, label, enabled, privacy_mode, config_json,
            fail_count, rev, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, 'test target', 1, 0, '{}', 0, 1, ?, ?, ?)`,
      ).run(id, userId, kind, NOW, NOW, deletedAt);
      return id;
    }

    function insertList(ownerId: string): string {
      const id = newId();
      db.prepare(
        `INSERT INTO lists (id, user_id, name, sort_key, rev, created_at, updated_at)
         VALUES (?, ?, 'target list', 'V00000000000000', 1, ?, ?)`,
      ).run(id, ownerId, NOW, NOW);
      return id;
    }

    function insertTask(
      ownerId: string,
      listId: string | null = null,
    ): string {
      const id = newId();
      db.prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, status, priority, all_day,
            occurrence_seq, missed_count, sort_key, rev, created_at, updated_at)
         VALUES (?, ?, ?, 'Target task', 'open', 0, 0, 0, 0,
                 'V00000000000000', 1, ?, ?)`,
      ).run(id, ownerId, listId, NOW, NOW);
      return id;
    }

    it.each(TARGET_KINDS)(
      "keeps access for a %s target owner on a live private task",
      (kind) => {
        const targetId = insertTarget(kind, USER_ID);
        const taskId = insertTask(USER_ID);
        expect(
          deliveryRecipientLostAccess(db, {
            channel: kind,
            subscription_id: targetId,
            task_id: taskId,
          }),
        ).toBe(false);
      },
    );

    it.each(TARGET_KINDS)(
      "revokes %s target access when removed from another owner's shared list",
      (kind) => {
        const listId = insertList(OTHER_ID);
        db.prepare(
          `INSERT INTO list_members (list_id, user_id, role, created_at)
           VALUES (?, ?, 'member', ?)`,
        ).run(listId, USER_ID, NOW);
        const taskId = insertTask(OTHER_ID, listId);
        const targetId = insertTarget(kind, USER_ID);
        const delivery = {
          channel: kind,
          subscription_id: targetId,
          task_id: taskId,
        };
        expect(deliveryRecipientLostAccess(db, delivery)).toBe(false);
        db.prepare(
          "DELETE FROM list_members WHERE list_id = ? AND user_id = ?",
        ).run(listId, USER_ID);
        expect(deliveryRecipientLostAccess(db, delivery)).toBe(true);
      },
    );

    it.each(TARGET_KINDS)(
      "allows a %s target list owner on another user's task and revokes access when the list is deleted",
      (kind) => {
        const listId = insertList(USER_ID);
        db.prepare(
          `INSERT INTO list_members (list_id, user_id, role, created_at)
           VALUES (?, ?, 'member', ?)`,
        ).run(listId, OTHER_ID, NOW);
        const taskId = insertTask(OTHER_ID, listId);
        const ownerDelivery = {
          channel: kind,
          subscription_id: insertTarget(kind, USER_ID),
          task_id: taskId,
        };
        const memberDelivery = {
          channel: kind,
          subscription_id: insertTarget(kind, OTHER_ID),
          task_id: taskId,
        };
        expect(deliveryRecipientLostAccess(db, ownerDelivery)).toBe(false);
        expect(deliveryRecipientLostAccess(db, memberDelivery)).toBe(false);
        db.prepare(
          "UPDATE lists SET deleted_at = ?, rev = rev + 1 WHERE id = ?",
        ).run(NOW, listId);
        // The domain access SQL requires lists.deleted_at IS NULL in both the
        // owner and member arms, so a deleted list hides the task from both.
        expect(deliveryRecipientLostAccess(db, ownerDelivery)).toBe(true);
        expect(deliveryRecipientLostAccess(db, memberDelivery)).toBe(true);
      },
    );

    it.each(TARGET_KINDS)(
      "treats a soft-deleted %s target as not lost access",
      (kind) => {
        const targetId = insertTarget(kind, USER_ID, NOW);
        const taskId = insertTask(USER_ID);
        expect(
          deliveryRecipientLostAccess(db, {
            channel: kind,
            subscription_id: targetId,
            task_id: taskId,
          }),
        ).toBe(false);
      },
    );

    it.each(TARGET_KINDS)(
      "treats a missing %s target as not lost access",
      (kind) => {
        const taskId = insertTask(USER_ID);
        expect(
          deliveryRecipientLostAccess(db, {
            channel: kind,
            subscription_id: newId(),
            task_id: taskId,
          }),
        ).toBe(false);
      },
    );

    it.each(TARGET_KINDS)(
      "fails closed for missing and soft-deleted tasks with a %s target",
      (kind) => {
        const targetId = insertTarget(kind, USER_ID);
        const taskId = insertTask(USER_ID);
        expect(
          deliveryRecipientLostAccess(db, {
            channel: kind,
            subscription_id: targetId,
            task_id: newId(),
          }),
        ).toBe(true);
        db.prepare("UPDATE tasks SET deleted_at = ? WHERE id = ?").run(
          NOW,
          taskId,
        );
        expect(
          deliveryRecipientLostAccess(db, {
            channel: kind,
            subscription_id: targetId,
            task_id: taskId,
          }),
        ).toBe(true);
      },
    );

    it("fails closed for a webhook target owner without access to someone else's private list", () => {
      const listId = insertList(OTHER_ID);
      const taskId = insertTask(OTHER_ID, listId);
      const targetId = insertTarget("webhook", USER_ID);
      expect(
        deliveryRecipientLostAccess(db, {
          channel: "webhook",
          subscription_id: targetId,
          task_id: taskId,
        }),
      ).toBe(true);
    });
  });
});

function liveRow(id: string): Record<string, unknown> {
  return db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Record<
    string,
    unknown
  >;
}

function activityCountFor(id: string): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS n FROM activity WHERE entity_id = ?")
      .get(id) as { n: number }
  ).n;
}

function latestSeq(id: string, action?: string): number {
  const row = action
    ? db
        .prepare(
          "SELECT seq FROM activity WHERE entity_id = ? AND action = ? ORDER BY seq DESC LIMIT 1",
        )
        .get(id, action)
    : db
        .prepare(
          "SELECT seq FROM activity WHERE entity_id = ? ORDER BY seq DESC LIMIT 1",
        )
        .get(id);
  return (row as { seq: number }).seq;
}

function createViaService(overrides: Partial<TaskRow> = {}): TaskRow {
  const row = taskRow(overrides);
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
  return row;
}

function updateViaService(
  row: TaskRow,
  changes: Partial<TaskRow>,
  action = "task.update",
  completion?: { key: string; status: "completed" | "skipped" },
): void {
  service().persistTask({
    mode: "update",
    before: row,
    after: { ...row, ...changes, rev: row.rev + 1 },
    actor: "user",
    actorId: USER_ID,
    action,
    eventType: action,
    summary: action,
    completion: completion
      ? { ...completion, at: NOW, source: "user" }
      : null,
  });
}

function deleteViaService(row: TaskRow): void {
  service().persistTask({
    mode: "delete",
    before: row,
    after: { ...row, deleted_at: NOW, rev: row.rev + 1, updated_at: NOW },
    actor: "user",
    actorId: USER_ID,
    action: "task.delete",
    eventType: "task.delete",
    summary: "deleted",
  });
}

describe("undo refuses system and non-mutation rows", () => {
  it("refuses scheduler reminder.enqueued/scheduler.error undo and leaves the task untouched", () => {
    const row = createViaService();
    for (const [action, after] of [
      [
        "reminder.enqueued",
        { occurrenceKey: NOW, deliveryIds: [], rev: row.rev + 1 },
      ],
      ["scheduler.error", { error: "boom", rev: row.rev + 1 }],
      ["task.missed", { occurrenceKey: NOW, status: "missed", rev: row.rev + 1 }],
    ] as const) {
      const seq = recordActivity(db, {
        actor: "scheduler",
        action,
        entityType: "task",
        entityId: row.id,
        before: null,
        after,
      });
      expect(() => undoActivity(db, seq, { actorId: USER_ID })).toThrow(
        expect.objectContaining({ status: 409, code: "undo_unavailable" }),
      );
      const live = liveRow(row.id);
      expect(live["deleted_at"]).toBeNull();
      expect(live["rev"]).toBe(row.rev);
      expect(live["title"]).toBe(row.title);
    }
  });

  it("refuses CalDAV recurrence-exception undo (actor-bearing) instead of soft-deleting the base task", () => {
    const row = createViaService();
    const seq = recordActivity(db, {
      actor: "caldav",
      actorId: USER_ID,
      action: "task.recurrence_exception",
      entityType: "task",
      entityId: row.id,
      before: null,
      after: { recurrenceId: "2026-11-02", status: "done", href: "x.ics", rev: 1 },
    });
    expect(() => undoActivity(db, seq, { actorId: USER_ID })).toThrow(
      expect.objectContaining({ status: 409, code: "undo_unavailable" }),
    );
    const live = liveRow(row.id);
    expect(live["deleted_at"]).toBeNull();
    expect(live["rev"]).toBe(row.rev);
  });

  it("refuses identical-snapshot task.update journals (exception-delete shape) as a no-op undo", () => {
    const row = createViaService();
    const snapshot = liveRow(row.id);
    const seq = recordActivity(db, {
      actor: "caldav",
      actorId: USER_ID,
      action: "task.update",
      entityType: "task",
      entityId: row.id,
      before: snapshot,
      after: snapshot,
    });
    expect(() => undoActivity(db, seq, { actorId: USER_ID })).toThrow(
      expect.objectContaining({ status: 409, code: "undo_unavailable" }),
    );
    expect(liveRow(row.id)["rev"]).toBe(row.rev);
  });

  it("refuses actor-less user-shaped rows and non-allowlisted actor rows", () => {
    const row = createViaService();
    const actorless = recordActivity(db, {
      actor: "user",
      action: "task.create",
      entityType: "task",
      entityId: row.id,
      before: null,
      after: liveRow(row.id),
    });
    expect(() => undoActivity(db, actorless, { actorId: USER_ID })).toThrow(
      expect.objectContaining({ status: 409, code: "undo_unavailable" }),
    );
    const rebase = recordActivity(db, {
      actor: "user",
      actorId: USER_ID,
      action: "task.timezone.rebase",
      entityType: "task",
      entityId: row.id,
      before: { nextOccurrenceAt: null, remindAt: null },
      after: { nextOccurrenceAt: NOW, remindAt: NOW },
    });
    expect(() => undoActivity(db, rebase, { actorId: USER_ID })).toThrow(
      expect.objectContaining({ status: 409, code: "undo_unavailable" }),
    );
    expect(liveRow(row.id)["deleted_at"]).toBeNull();
  });
});

describe("CalDAV recurrence-exception undo", () => {
  function insertExceptionRow(
    taskId: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const row: Record<string, unknown> = {
      id: newId(),
      task_id: taskId,
      user_id: USER_ID,
      recurrence_id: "2026-11-03T09:00:00.000Z",
      caldav_href: `${newId()}.ics`,
      ical_sequence: 0,
      patch_json: JSON.stringify({ title: "Exception v1" }),
      status: "open",
      completed_at: null,
      ical_extra_json: null,
      rev: 1,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      ...overrides,
    };
    db.prepare(
      `INSERT INTO task_recurrence_exceptions
         (id, task_id, user_id, recurrence_id, caldav_href, ical_sequence,
          patch_json, status, completed_at, ical_extra_json, rev, created_at,
          updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row["id"],
      row["task_id"],
      row["user_id"],
      row["recurrence_id"],
      row["caldav_href"],
      row["ical_sequence"],
      row["patch_json"],
      row["status"],
      row["completed_at"],
      row["ical_extra_json"],
      row["rev"],
      row["created_at"],
      row["updated_at"],
      row["deleted_at"],
    );
    return db
      .prepare("SELECT * FROM task_recurrence_exceptions WHERE id = ?")
      .get(row["id"]) as Record<string, unknown>;
  }

  function exceptionRow(id: string): Record<string, unknown> {
    return db
      .prepare("SELECT * FROM task_recurrence_exceptions WHERE id = ?")
      .get(id) as Record<string, unknown>;
  }

  it("undoes an exception create by removing only the exception (base stays alive)", () => {
    const row = createViaService();
    const exception = insertExceptionRow(row.id);
    const seq = recordActivity(db, {
      actor: "caldav",
      actorId: USER_ID,
      action: "task.recurrence_exception.upsert",
      entityType: "task",
      entityId: row.id,
      before: null,
      after: exception,
    });
    const undone = undoActivity(db, seq, { actorId: USER_ID });
    expect(undone.row["id"]).toBe(row.id);
    expect(exceptionRow(String(exception["id"]))["deleted_at"]).not.toBeNull();
    const live = liveRow(row.id);
    expect(live["deleted_at"]).toBeNull();
    expect(live["title"]).toBe(row.title);
    const undoRow = db
      .prepare("SELECT action FROM activity WHERE seq = ?")
      .get(undone.seq) as { action: string };
    expect(undoRow.action).toBe("task.recurrence_exception.upsert.undo");
  });

  it("undoes an exception update by restoring the prior row, and conflicts on intervening edits", () => {
    const row = createViaService();
    const v1 = insertExceptionRow(row.id);
    db.prepare(
      `UPDATE task_recurrence_exceptions
          SET patch_json = ?, rev = 2, updated_at = ? WHERE id = ?`,
    ).run(
      JSON.stringify({ title: "Exception v2" }),
      NOW,
      v1["id"],
    );
    const v2 = exceptionRow(String(v1["id"]));
    const seq = recordActivity(db, {
      actor: "caldav",
      actorId: USER_ID,
      action: "task.recurrence_exception.upsert",
      entityType: "task",
      entityId: row.id,
      before: v1,
      after: v2,
    });
    // Intervening edit bumps the exception rev past the recorded after.
    db.prepare(
      "UPDATE task_recurrence_exceptions SET rev = 3 WHERE id = ?",
    ).run(v1["id"]);
    expect(() => undoActivity(db, seq, { actorId: USER_ID })).toThrow(
      expect.objectContaining({ status: 409, code: "undo_conflict" }),
    );
    expect(exceptionRow(String(v1["id"]))["rev"]).toBe(3);
    // Restore the recorded state; undo now reverts to v1 exactly.
    db.prepare(
      "UPDATE task_recurrence_exceptions SET rev = 2 WHERE id = ?",
    ).run(v1["id"]);
    undoActivity(db, seq, { actorId: USER_ID });
    const restored = exceptionRow(String(v1["id"]));
    expect(restored["patch_json"]).toBe(v1["patch_json"]);
    expect(restored["rev"]).toBe(3);
    expect(restored["deleted_at"]).toBeNull();
  });

  it("undoes an exception delete by reviving the deleted row", () => {
    const row = createViaService();
    const live = insertExceptionRow(row.id);
    db.prepare(
      `UPDATE task_recurrence_exceptions
          SET deleted_at = ?, rev = 2, updated_at = ? WHERE id = ?`,
    ).run(NOW, NOW, live["id"]);
    const seq = recordActivity(db, {
      actor: "caldav",
      actorId: USER_ID,
      action: "task.recurrence_exception.delete",
      entityType: "task",
      entityId: row.id,
      before: live,
      after: null,
    });
    undoActivity(db, seq, { actorId: USER_ID });
    const restored = exceptionRow(String(live["id"]));
    expect(restored["deleted_at"]).toBeNull();
    expect(restored["patch_json"]).toBe(live["patch_json"]);
    expect(restored["recurrence_id"]).toBe(live["recurrence_id"]);
  });

  it("revives an exception-skipped delivery when undo removes a terminal exception", () => {
    const row = createViaService();
    const exception = insertExceptionRow(row.id, {
      status: "done",
    });
    const deliveryId = newId();
    db.prepare(
      `INSERT INTO deliveries
         (id, task_id, occurrence_key, kind, channel, subscription_id,
          status, attempts, last_error, rev, created_at, updated_at)
       VALUES (?, ?, ?, 'reminder', 'webpush', '', 'skipped', 0,
               'occurrence completed', 1, ?, ?)`,
    ).run(deliveryId, row.id, exception["recurrence_id"], NOW, NOW);
    const seq = recordActivity(db, {
      actor: "caldav",
      actorId: USER_ID,
      action: "task.recurrence_exception.upsert",
      entityType: "task",
      entityId: row.id,
      before: null,
      after: exception,
    });
    undoActivity(db, seq, { actorId: USER_ID });
    const revived = db
      .prepare(
        `SELECT status, last_error, attempts, next_attempt_at
           FROM deliveries WHERE id = ?`,
      )
      .get(deliveryId) as {
      status: string;
      last_error: string | null;
      attempts: number;
      next_attempt_at: string | null;
    };
    expect(revived.status).toBe("pending");
    expect(revived.last_error).toBeNull();
    expect(revived.attempts).toBe(0);
    expect(revived.next_attempt_at).not.toBeNull();
  });

  it("undoes a base-name journal row when it carries a full exception snapshot", () => {
    const row = createViaService();
    const exception = insertExceptionRow(row.id);
    const seq = recordActivity(db, {
      actor: "caldav",
      actorId: USER_ID,
      action: "task.recurrence_exception",
      entityType: "task",
      entityId: row.id,
      before: null,
      after: exception,
    });
    undoActivity(db, seq, { actorId: USER_ID });
    expect(exceptionRow(String(exception["id"]))["deleted_at"]).not.toBeNull();
    expect(liveRow(row.id)["deleted_at"]).toBeNull();
  });

  it("refuses exception undo when the base task is trashed", () => {
    const row = createViaService();
    const exception = insertExceptionRow(row.id);
    const seq = recordActivity(db, {
      actor: "caldav",
      actorId: USER_ID,
      action: "task.recurrence_exception.upsert",
      entityType: "task",
      entityId: row.id,
      before: null,
      after: exception,
    });
    deleteViaService(row);
    expect(() => undoActivity(db, seq, { actorId: USER_ID })).toThrow(
      expect.objectContaining({ status: 409, code: "already_deleted" }),
    );
    expect(exceptionRow(String(exception["id"]))["deleted_at"]).toBeNull();
  });

  it("lets a shared-list member undo their own exception change and refuses a non-member actor", () => {
    const listId = newId();
    db.prepare(
      `INSERT INTO lists (id, user_id, name, sort_key, rev, created_at, updated_at)
       VALUES (?, ?, 'shared exceptions', 'V00000000000000', 1, ?, ?)`,
    ).run(listId, USER_ID, NOW, NOW);
    db.prepare(
      `INSERT INTO list_members (list_id, user_id, role, created_at)
       VALUES (?, ?, 'member', ?)`,
    ).run(listId, OTHER_ID, NOW);
    const row = createViaService({ list_id: listId });
    const exception = insertExceptionRow(row.id);
    const seq = recordActivity(db, {
      actor: "caldav",
      actorId: OTHER_ID,
      action: "task.recurrence_exception.upsert",
      entityType: "task",
      entityId: row.id,
      before: null,
      after: exception,
    });
    const thirdId = newId();
    db.prepare(
      `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
       VALUES (?, 'third', 'not-used', 'UTC', 1, ?, ?)`,
    ).run(thirdId, NOW, NOW);
    expect(() => undoActivity(db, seq, { actorId: thirdId })).toThrow(
      expect.objectContaining({ status: 409, code: "undo_conflict" }),
    );
    expect(exceptionRow(String(exception["id"]))["deleted_at"]).toBeNull();
    undoActivity(db, seq, { actorId: OTHER_ID });
    expect(exceptionRow(String(exception["id"]))["deleted_at"]).not.toBeNull();
    expect(liveRow(row.id)["deleted_at"]).toBeNull();
  });

  it("captures a txWork sidecar in persistTask and inverts it on update undo", () => {
    const row = createViaService();
    const oldTagId = newId();
    const newTagId = newId();
    for (const [tagId, name] of [
      [oldTagId, "old-tag"],
      [newTagId, "new-tag"],
    ] as const) {
      db.prepare(
        `INSERT INTO tags (id, user_id, name, color, rev, created_at, updated_at)
         VALUES (?, ?, ?, NULL, 1, ?, ?)`,
      ).run(tagId, USER_ID, name, NOW, NOW);
    }
    db.prepare(
      "INSERT INTO task_tags (task_id, tag_id, created_at) VALUES (?, ?, ?)",
    ).run(row.id, oldTagId, NOW);
    const oldException = insertExceptionRow(row.id, {
      recurrence_id: "2026-11-04",
      caldav_href: "old-exdate.ics",
      patch_json: "{}",
      status: "cancelled",
    });
    const newExceptionId = newId();

    service().persistTask({
      mode: "update",
      before: row,
      after: { ...row, title: "Renamed by txWork", rev: row.rev + 1 },
      actor: "caldav",
      actorId: USER_ID,
      action: "task.update",
      eventType: "task.update",
      summary: "caldav update",
      txWork: () => {
        db.prepare("DELETE FROM task_tags WHERE task_id = ? AND tag_id = ?").run(
          row.id,
          oldTagId,
        );
        db.prepare(
          "INSERT INTO task_tags (task_id, tag_id, created_at) VALUES (?, ?, ?)",
        ).run(row.id, newTagId, NOW);
        db.prepare(
          `UPDATE task_recurrence_exceptions
              SET deleted_at = ?, rev = rev + 1, updated_at = ? WHERE id = ?`,
        ).run(NOW, NOW, oldException["id"]);
        db.prepare(
          `INSERT INTO task_recurrence_exceptions
             (id, task_id, user_id, recurrence_id, caldav_href, ical_sequence,
              patch_json, status, completed_at, ical_extra_json, rev,
              created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, '2026-11-05', 'new-exdate.ics', 0, '{}',
              'cancelled', NULL, NULL, 1, ?, ?, NULL)`,
        ).run(newExceptionId, row.id, USER_ID, NOW, NOW);
      },
    });

    const journal = db
      .prepare(
        "SELECT after_json FROM activity WHERE entity_id = ? AND action = 'task.update' ORDER BY seq DESC LIMIT 1",
      )
      .get(row.id) as { after_json: string };
    const sidecar = (JSON.parse(journal.after_json) as {
      __txWork?: {
        addedTagIds: string[];
        removedTagIds: string[];
        exdateAdded: string[];
        exdateRemoved: string[];
        addedExceptions: Array<{ id: string }>;
        removedExceptions: Array<{ id: string }>;
      };
    }).__txWork;
    expect(sidecar).toBeDefined();
    expect(sidecar!.addedTagIds).toEqual([newTagId]);
    expect(sidecar!.removedTagIds).toEqual([oldTagId]);
    expect(sidecar!.addedExceptions.map((entry) => entry.id)).toEqual([
      newExceptionId,
    ]);
    expect(sidecar!.removedExceptions.map((entry) => entry.id)).toEqual([
      oldException["id"],
    ]);
    expect(sidecar!.exdateAdded).toEqual(["2026-11-05"]);
    expect(sidecar!.exdateRemoved).toEqual(["2026-11-04"]);

    undoActivity(db, latestSeq(row.id, "task.update"), {
      actorId: USER_ID,
    });
    expect(liveRow(row.id)["title"]).toBe(row.title);
    const tagIds = (
      db
        .prepare("SELECT tag_id FROM task_tags WHERE task_id = ?")
        .all(row.id) as Array<{ tag_id: string }>
    ).map((entry) => entry.tag_id);
    expect(tagIds).toEqual([oldTagId]);
    expect(exceptionRow(String(oldException["id"]))["deleted_at"]).toBeNull();
    expect(exceptionRow(newExceptionId)["deleted_at"]).not.toBeNull();
  });

  it("revives the moved-to occurrence when undoing a terminal override move", () => {
    const row = createViaService({
      rrule: "FREQ=DAILY",
      dtstart_local: "2026-11-02T09:00:00",
    });
    const oldOccurrence = "2026-11-03T09:00:00.000Z";
    const newOccurrence = "2026-11-04T09:00:00.000Z";
    const before = insertExceptionRow(row.id, {
      recurrence_id: oldOccurrence,
      status: "done",
      completed_at: "2026-11-03T09:05:00.000Z",
    });
    db.prepare(
      `UPDATE task_recurrence_exceptions
          SET recurrence_id = ?, status = 'done', rev = 2, updated_at = ?
        WHERE id = ?`,
    ).run(newOccurrence, NOW, before["id"]);
    const after = exceptionRow(String(before["id"]));
    const deliveryId = newId();
    db.prepare(
      `INSERT INTO deliveries
         (id, task_id, occurrence_key, kind, channel, subscription_id,
          status, attempts, last_error, rev, created_at, updated_at)
       VALUES (?, ?, ?, 'reminder', 'webpush', '', 'skipped', 0,
               'occurrence completed', 1, ?, ?)`,
    ).run(deliveryId, row.id, newOccurrence, NOW, NOW);
    const seq = recordActivity(db, {
      actor: "caldav",
      actorId: USER_ID,
      action: "task.recurrence_exception.upsert",
      entityType: "task",
      entityId: row.id,
      before,
      after,
    });
    undoActivity(db, seq, { actorId: USER_ID });
    expect(exceptionRow(String(before["id"]))["recurrence_id"]).toBe(
      oldOccurrence,
    );
    const delivery = db
      .prepare("SELECT status, last_error FROM deliveries WHERE id = ?")
      .get(deliveryId) as { status: string; last_error: string | null };
    expect(delivery).toEqual({ status: "pending", last_error: null });
  });

  it("writes no txWork sidecar when txWork touches neither tags nor exceptions", () => {
    const row = createViaService();
    service().persistTask({
      mode: "update",
      before: row,
      after: { ...row, title: "No sidecar", rev: row.rev + 1 },
      actor: "user",
      actorId: USER_ID,
      action: "task.update",
      eventType: "task.update",
      summary: "plain update",
      txWork: () => {},
    });
    const journal = db
      .prepare(
        "SELECT after_json FROM activity WHERE entity_id = ? ORDER BY seq DESC LIMIT 1",
      )
      .get(row.id) as { after_json: string };
    expect(journal.after_json).not.toContain("__txWork");
  });
});

describe("create/delete undo revision guards", () => {
  it("conflicts undo-create after an intervening edit; task stays alive with the edit", () => {
    const row = createViaService();
    const createSeq = latestSeq(row.id, "task.create");
    updateViaService(row, { title: "Edited after create" });
    expect(() => undoActivity(db, createSeq, { actorId: USER_ID })).toThrow(
      expect.objectContaining({ status: 409, code: "undo_conflict" }),
    );
    const live = liveRow(row.id);
    expect(live["deleted_at"]).toBeNull();
    expect(live["title"]).toBe("Edited after create");
  });

  it("conflicts undo-delete after an intervening change to the trashed row", () => {
    const row = createViaService();
    deleteViaService(row);
    const deleteSeq = latestSeq(row.id, "task.delete");
    db.prepare(
      "UPDATE tasks SET title = 'edited in trash', rev = rev + 1 WHERE id = ?",
    ).run(row.id);
    expect(() => undoActivity(db, deleteSeq, { actorId: USER_ID })).toThrow(
      expect.objectContaining({ status: 409, code: "undo_conflict" }),
    );
    const trashed = liveRow(row.id);
    expect(trashed["deleted_at"]).not.toBeNull();
    expect(trashed["title"]).toBe("edited in trash");
  });

  it("clean undo-delete still restores the row", () => {
    const row = createViaService();
    deleteViaService(row);
    const undone = undoActivity(db, latestSeq(row.id, "task.delete"), {
      actorId: USER_ID,
    });
    expect(undone.row["deleted_at"]).toBeNull();
    expect(liveRow(row.id)["user_id"]).toBe(USER_ID);
  });
});

describe("snapshot re-insert after hard delete", () => {
  it("resurrects a hard-deleted row with the snapshot user_id", () => {
    const row = createViaService();
    deleteViaService(row);
    const deleteSeq = latestSeq(row.id, "task.delete");
    db.prepare("DELETE FROM tasks WHERE id = ?").run(row.id);
    const undone = undoActivity(db, deleteSeq, { actorId: USER_ID });
    expect(undone.row["deleted_at"]).toBeNull();
    expect(undone.row["user_id"]).toBe(USER_ID);
    expect(undone.row["title"]).toBe(row.title);
  });

  it("maps a NOT NULL failure on re-insert to a typed 409, not a raw SqliteError", () => {
    const row = createViaService();
    const before = liveRow(row.id);
    const { user_id: _dropped, ...withoutOwner } = before;
    deleteViaService(row);
    db.prepare("DELETE FROM tasks WHERE id = ?").run(row.id);
    const seq = recordActivity(db, {
      actor: "user",
      actorId: USER_ID,
      action: "task.delete",
      entityType: "task",
      entityId: row.id,
      before: withoutOwner,
      after: null,
    });
    expect(() => undoActivity(db, seq, { actorId: USER_ID })).toThrow(
      expect.objectContaining({ status: 409, code: "undo_conflict" }),
    );
    expect(liveRow(row.id)).toBeUndefined();
  });
});

describe("persistTask guards", () => {
  it("refuses a stale update on a trashed task: typed error, still trashed, no activity", () => {
    const row = createViaService();
    deleteViaService(row);
    const before = activityCountFor(row.id);
    expect(() =>
      updateViaService(row, { title: "stale resurrect" }),
    ).toThrow(expect.objectContaining({ status: 409, code: "already_deleted" }));
    const live = liveRow(row.id);
    expect(live["deleted_at"]).not.toBeNull();
    expect(live["title"]).toBe(row.title);
    expect(activityCountFor(row.id)).toBe(before);
  });

  it("refuses an update on a purged id: typed error and no phantom activity", () => {
    const row = createViaService();
    db.prepare("DELETE FROM tasks WHERE id = ?").run(row.id);
    const before = activityCountFor(row.id);
    expect(() =>
      updateViaService(row, { title: "phantom" }),
    ).toThrow(expect.objectContaining({ status: 409, code: "task_not_found" }));
    expect(activityCountFor(row.id)).toBe(before);
  });

  it("rejects a trashed-row update that would resurrect it: typed error, still trashed, no activity", () => {
    const row = createViaService();
    deleteViaService(row);
    const trashed = liveRow(row.id) as unknown as TaskRow;
    const before = activityCountFor(row.id);
    expect(() =>
      service().persistTask({
        mode: "update",
        before: trashed,
        after: {
          ...trashed,
          title: "restored via opt-in",
          deleted_at: null,
          rev: trashed.rev + 1,
        },
        actor: "user",
        actorId: USER_ID,
        action: "task.restore",
        eventType: "task.restore",
        summary: "restored",
      }),
    ).toThrow(expect.objectContaining({ status: 409, code: "already_deleted" }));
    const live = liveRow(row.id);
    expect(live["deleted_at"]).not.toBeNull();
    expect(live["title"]).toBe(row.title);
    expect(activityCountFor(row.id)).toBe(before);
  });
});

describe("completion status alignment", () => {
  it("complete -> undo -> skip revives the deterministic completion as skipped", () => {
    const row = createViaService();
    const key = "2026-11-02";
    updateViaService(
      row,
      { status: "done", completed_at: NOW },
      "task.complete",
      { key, status: "completed" },
    );
    undoActivity(db, latestSeq(row.id, "task.complete"), {
      actorId: USER_ID,
    });
    const reopened = liveRow(row.id) as unknown as TaskRow;
    expect(reopened.status).toBe("open");
    updateViaService(
      reopened,
      { status: "cancelled" },
      "task.skip",
      { key, status: "skipped" },
    );
    const completion = db
      .prepare(
        "SELECT status, deleted_at FROM task_completions WHERE task_id = ? AND occurrence_key = ?",
      )
      .get(row.id, key) as { status: string; deleted_at: string | null };
    expect(completion.status).toBe("skipped");
    expect(completion.deleted_at).toBeNull();
    expect(liveRow(row.id)["status"]).toBe("cancelled");
  });

  it("done after skip aligns the live completion row and the activity snapshot", () => {
    const row = createViaService();
    const key = "2026-11-03";
    updateViaService(row, {}, "task.skip", { key, status: "skipped" });
    const skippedRow = liveRow(row.id) as unknown as TaskRow;
    updateViaService(
      skippedRow,
      { status: "done", completed_at: NOW },
      "task.update",
      { key, status: "completed" },
    );
    expect(liveRow(row.id)["status"]).toBe("done");
    const completion = db
      .prepare(
        "SELECT status FROM task_completions WHERE task_id = ? AND occurrence_key = ? AND deleted_at IS NULL",
      )
      .get(row.id, key) as { status: string };
    expect(completion.status).toBe("completed");
    const afterJson = db
      .prepare(
        "SELECT after_json FROM activity WHERE entity_id = ? ORDER BY seq DESC LIMIT 1",
      )
      .get(row.id) as { after_json: string };
    const parsed = JSON.parse(afterJson.after_json) as {
      completion?: { status?: string };
    };
    expect(parsed.completion?.status).toBe("completed");
  });
});

describe("legacy completion undo", () => {
  const DUE = "2026-11-05T09:00:00.000Z";
  const DONE_AT = "2026-11-06T00:00:00.000Z";

  function seedLegacyDone(
    completionKey: string,
    completionAt: string,
  ): TaskRow {
    const row = taskRow({ due_at: DUE });
    db.prepare(
      `INSERT INTO tasks (id, user_id, title, status, priority, all_day, due_at,
         occurrence_seq, missed_count, completed_at, sort_key, rev, created_at, updated_at)
       VALUES (?, ?, ?, 'done', 0, 0, ?, 0, 0, ?, 'V00000000000000', 2, ?, ?)`,
    ).run(row.id, USER_ID, row.title, DUE, DONE_AT, NOW, NOW);
    db.prepare(
      `INSERT INTO task_completions
         (id, task_id, occurrence_key, status, completed_at, source, rev, created_at)
       VALUES (?, ?, ?, 'completed', ?, 'user', 1, ?)`,
    ).run(`tc_legacy_${row.id}`, row.id, completionKey, completionAt, NOW);
    return row;
  }

  it("exact-match legacy undo still reopens and soft-deletes the completion", () => {
    const row = seedLegacyDone(DUE, DONE_AT);
    const before = { ...(liveRow(row.id) as unknown as TaskRow), status: "open", completed_at: null, rev: 1 };
    const after = liveRow(row.id);
    const seq = recordActivity(db, {
      actor: "user",
      actorId: USER_ID,
      action: "task.complete",
      entityType: "task",
      entityId: row.id,
      before,
      after,
    });
    undoActivity(db, seq, { actorId: USER_ID });
    expect(liveRow(row.id)["status"]).toBe("open");
    const completion = db
      .prepare("SELECT deleted_at FROM task_completions WHERE id = ?")
      .get(`tc_legacy_${row.id}`) as { deleted_at: string | null };
    expect(completion.deleted_at).not.toBeNull();
  });

  it("mismatched legacy undo fails closed 409 and leaves task + completion untouched", () => {
    const row = seedLegacyDone("2026-12-01T09:00:00.000Z", "2026-12-01T10:00:00.000Z");
    const before = { ...(liveRow(row.id) as unknown as TaskRow), status: "open", completed_at: null, rev: 1 };
    const after = liveRow(row.id);
    const seq = recordActivity(db, {
      actor: "user",
      actorId: USER_ID,
      action: "task.complete",
      entityType: "task",
      entityId: row.id,
      before,
      after,
    });
    expect(() => undoActivity(db, seq, { actorId: USER_ID })).toThrow(
      expect.objectContaining({ status: 409, code: "already_undone" }),
    );
    const live = liveRow(row.id);
    expect(live["status"]).toBe("done");
    expect(live["rev"]).toBe(2);
    const completion = db
      .prepare("SELECT deleted_at FROM task_completions WHERE id = ?")
      .get(`tc_legacy_${row.id}`) as { deleted_at: string | null };
    expect(completion.deleted_at).toBeNull();
  });
});

describe("undo side effects and revival guards", () => {
  function insertPendingDelivery(
    taskId: string,
    overrides: Record<string, unknown> = {},
  ): string {
    const id = newId();
    const row: Record<string, unknown> = {
      id,
      task_id: taskId,
      occurrence_key: "2026-11-02T11:00:00.000Z",
      kind: "reminder",
      channel: "webpush",
      subscription_id: "sub-unused",
      status: "pending",
      attempts: 2,
      next_attempt_at: "2026-11-02T11:05:00.000Z",
      last_status: null,
      last_error: null,
      claim_token: null,
      lease_until: null,
      sent_at: null,
      rev: 3,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      ...overrides,
    };
    db.prepare(
      `INSERT INTO deliveries
         (id, task_id, occurrence_key, kind, channel, subscription_id, status,
          attempts, next_attempt_at, last_status, last_error, claim_token,
          lease_until, sent_at, rev, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row["id"],
      row["task_id"],
      row["occurrence_key"],
      row["kind"],
      row["channel"],
      row["subscription_id"],
      row["status"],
      row["attempts"],
      row["next_attempt_at"],
      row["last_status"],
      row["last_error"],
      row["claim_token"],
      row["lease_until"],
      row["sent_at"],
      row["rev"],
      row["created_at"],
      row["updated_at"],
      row["deleted_at"],
    );
    return id;
  }

  it("restores pending deliveries when undoing delete and schedule updates", () => {
    const deleted = createViaService({
      remind_at: "2026-11-02T11:00:00.000Z",
    });
    const deleteDelivery = insertPendingDelivery(deleted.id);
    const liveDeleted = liveRow(deleted.id) as unknown as TaskRow;
    service().persistTask({
      mode: "delete",
      before: liveDeleted,
      after: {
        ...liveDeleted,
        deleted_at: NOW,
        updated_at: NOW,
        rev: liveDeleted.rev + 1,
      },
      actor: "user",
      actorId: USER_ID,
      action: "task.delete",
      eventType: "task.delete",
      summary: "deleted",
      deliveryPolicy: "all",
    });
    expect(
      (
        db
          .prepare("SELECT COUNT(*) AS n FROM deliveries WHERE id = ?")
          .get(deleteDelivery) as { n: number }
      ).n,
    ).toBe(0);
    undoActivity(db, latestSeq(deleted.id, "task.delete"), {
      actorId: USER_ID,
    });
    expect(liveRow(deleted.id)["deleted_at"]).toBeNull();
    expect(
      db
        .prepare(
          `SELECT status, attempts, next_attempt_at FROM deliveries WHERE id = ?`,
        )
        .get(deleteDelivery),
    ).toEqual({
      status: "pending",
      attempts: 2,
      next_attempt_at: "2026-11-02T11:05:00.000Z",
    });

    const rescheduled = createViaService({
      due_at: "2026-11-02T09:00:00.000Z",
      remind_at: "2026-11-02T08:00:00.000Z",
    });
    const updateDelivery = insertPendingDelivery(rescheduled.id, {
      occurrence_key: "2026-11-02T08:00:00.000Z",
    });
    const liveRescheduled = liveRow(rescheduled.id) as unknown as TaskRow;
    service().persistTask({
      mode: "update",
      before: liveRescheduled,
      after: {
        ...liveRescheduled,
        remind_at: "2026-11-03T08:00:00.000Z",
        rev: liveRescheduled.rev + 1,
        updated_at: NOW,
      },
      actor: "user",
      actorId: USER_ID,
      action: "task.update",
      eventType: "task.update",
      summary: "rescheduled",
      deliveryPolicy: "all",
    });
    expect(
      (
        db
          .prepare("SELECT COUNT(*) AS n FROM deliveries WHERE id = ?")
          .get(updateDelivery) as { n: number }
      ).n,
    ).toBe(0);
    undoActivity(db, latestSeq(rescheduled.id, "task.update"), {
      actorId: USER_ID,
    });
    expect(
      db
        .prepare("SELECT status FROM deliveries WHERE id = ?")
        .get(updateDelivery),
    ).toEqual({ status: "pending" });
    expect(liveRow(rescheduled.id)["remind_at"]).toBe(
      "2026-11-02T08:00:00.000Z",
    );
  });

  it("undoes a proposal reopen snapshot carrying a nested completion row", () => {
    const row = createViaService();
    const completionId = `tc_${row.id}`;
    db.prepare(
      `INSERT INTO task_completions
         (id, task_id, occurrence_key, status, completed_at, source, rev,
          created_at, deleted_at)
       VALUES (?, ?, '2026-11-02', 'completed', ?, 'user', 2, ?, ?)`,
    ).run(completionId, row.id, NOW, NOW, NOW);
    const completionSnapshot = {
      id: completionId,
      task_id: row.id,
      occurrence_key: "2026-11-02",
      status: "completed",
      completed_at: NOW,
      source: "user",
      rev: 1,
      created_at: NOW,
      deleted_at: null,
    };
    db.prepare(
      `UPDATE tasks SET status = 'open', completed_at = NULL, rev = 2
        WHERE id = ?`,
    ).run(row.id);
    const current = liveRow(row.id);
    const before = {
      ...current,
      status: "done",
      completed_at: NOW,
      rev: 1,
      completion: completionSnapshot,
    };
    const after = { ...current, rev: 2 };
    const seq = recordActivity(db, {
      actor: "user",
      actorId: USER_ID,
      action: "task.reopen",
      entityType: "task",
      entityId: row.id,
      before,
      after,
    });
    const undone = undoActivity(db, seq, { actorId: USER_ID });
    expect(undone.seq).toBeGreaterThan(seq);
    const restored = liveRow(row.id);
    expect(restored["status"]).toBe("done");
    expect(restored["completed_at"]).toBe(NOW);
    const completion = db
      .prepare("SELECT deleted_at FROM task_completions WHERE id = ?")
      .get(completionId) as { deleted_at: string | null };
    expect(completion.deleted_at).toBeNull();
  });

  it("revives a completion retired by a REST-style reopen update undo", () => {
    const row = createViaService({
      status: "done",
      completed_at: NOW,
    });
    const completionId = `tc_${row.id}`;
    db.prepare(
      `INSERT INTO task_completions
         (id, task_id, occurrence_key, status, completed_at, source, rev,
          created_at, deleted_at)
       VALUES (?, ?, ?, 'completed', ?, 'user', 1, ?, NULL)`,
    ).run(completionId, row.id, "2026-11-02", NOW, NOW);
    const live = liveRow(row.id) as unknown as TaskRow;
    service().persistTask({
      mode: "update",
      before: live,
      after: {
        ...live,
        status: "open",
        completed_at: null,
        rev: live.rev + 1,
        updated_at: NOW,
      },
      actor: "user",
      actorId: USER_ID,
      action: "task.update",
      eventType: "task.update",
      summary: "reopened",
      txWork: () => {
        db.prepare(
          `UPDATE task_completions
              SET deleted_at = ?, rev = rev + 1
            WHERE id = ? AND task_id = ? AND deleted_at IS NULL`,
        ).run(NOW, completionId, row.id);
      },
    });
    expect(
      (
        db
          .prepare("SELECT deleted_at FROM task_completions WHERE id = ?")
          .get(completionId) as { deleted_at: string | null }
      ).deleted_at,
    ).not.toBeNull();
    undoActivity(db, latestSeq(row.id, "task.update"), {
      actorId: USER_ID,
    });
    expect(liveRow(row.id)["status"]).toBe("done");
    expect(
      (
        db
          .prepare("SELECT deleted_at FROM task_completions WHERE id = ?")
          .get(completionId) as { deleted_at: string | null }
      ).deleted_at,
    ).toBeNull();
  });

  it("does not revive an exception-skipped reminder for an occurrence behind the series boundary", () => {
    const row = createViaService({
      rrule: "FREQ=DAILY;COUNT=5",
      dtstart_local: "2026-11-02T09:00:00",
      next_occurrence_at: "2026-11-03T09:00:00.000Z",
      next_occurrence_local: "2026-11-03T09:00:00",
    });
    const staleId = insertPendingDelivery(row.id, {
      occurrence_key: "2026-11-02T09:00:00.000Z",
      status: "skipped",
      attempts: 0,
      next_attempt_at: null,
      last_error: "occurrence cancelled",
    });
    const currentId = insertPendingDelivery(row.id, {
      occurrence_key: "2026-11-03T09:00:00.000Z",
      status: "skipped",
      attempts: 0,
      next_attempt_at: null,
      last_error: "occurrence cancelled",
    });
    const later = new Date("2026-11-05T10:00:00.000Z");
    expect(
      resetExceptionSkippedDeliveriesForOccurrence(
        db,
        row.id,
        "2026-11-02T09:00:00.000Z",
        later,
      ),
    ).toBe(0);
    expect(
      db
        .prepare("SELECT status FROM deliveries WHERE id = ?")
        .get(staleId),
    ).toEqual({ status: "skipped" });
    expect(
      resetExceptionSkippedDeliveriesForOccurrence(
        db,
        row.id,
        "2026-11-03T09:00:00.000Z",
        later,
      ),
    ).toBe(1);
    expect(
      db
        .prepare("SELECT status FROM deliveries WHERE id = ?")
        .get(currentId),
    ).toEqual({ status: "pending" });
  });

  it("restores every completion row captured in a reopen snapshot", () => {
    const row = createViaService();
    const completionIds = [`tc_${row.id}_1`, `tc_${row.id}_2`];
    for (const [index, id] of completionIds.entries()) {
      db.prepare(
        `INSERT INTO task_completions
           (id, task_id, occurrence_key, status, completed_at, source, rev,
            created_at, deleted_at)
         VALUES (?, ?, ?, 'completed', ?, 'user', 2, ?, ?)`,
      ).run(id, row.id, `2026-11-0${index + 1}`, NOW, NOW, NOW);
    }
    const completionSnapshots = completionIds.map((id, index) => ({
      id,
      task_id: row.id,
      occurrence_key: `2026-11-0${index + 1}`,
      status: "completed",
      completed_at: NOW,
      source: "user",
      rev: 1,
      created_at: NOW,
      deleted_at: null,
    }));
    db.prepare(
      `UPDATE tasks SET status = 'open', completed_at = NULL, rev = 2
        WHERE id = ?`,
    ).run(row.id);
    const current = liveRow(row.id);
    const before = {
      ...current,
      status: "done",
      completed_at: NOW,
      rev: 1,
      completions: completionSnapshots,
    };
    const seq = recordActivity(db, {
      actor: "user",
      actorId: USER_ID,
      action: "task.reopen",
      entityType: "task",
      entityId: row.id,
      before,
      after: { ...current, rev: 2 },
    });
    undoActivity(db, seq, { actorId: USER_ID });
    expect(liveRow(row.id)["status"]).toBe("done");
    for (const id of completionIds) {
      const completion = db
        .prepare("SELECT deleted_at FROM task_completions WHERE id = ?")
        .get(id) as { deleted_at: string | null };
      expect(completion.deleted_at).toBeNull();
    }
  });

  it("rejects a sidecar delivery snapshot with terminal status or missing task id", () => {
    const row = createViaService();
    const live = liveRow(row.id) as unknown as TaskRow;
    db.prepare(
      "UPDATE tasks SET title = ?, rev = 2, updated_at = ? WHERE id = ?",
    ).run("Changed", NOW, row.id);
    const deliveryBase = {
      id: newId(),
      task_id: row.id,
      occurrence_key: "2026-11-02T09:00:00.000Z",
      kind: "reminder",
      channel: "webpush",
      subscription_id: "sub-unused",
      attempts: 1,
      next_attempt_at: NOW,
      claim_token: null,
      lease_until: null,
      last_status: "sent",
      last_error: null,
      sent_at: NOW,
      rev: 2,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
    };
    const after = {
      ...live,
      title: "Changed",
      rev: live.rev + 1,
      updated_at: NOW,
      __txWork: {
        v: 1,
        addedTagIds: [],
        removedTagIds: [],
        exdateAdded: [],
        exdateRemoved: [],
        addedExceptions: [],
        removedExceptions: [],
        removedDeliveries: [{ ...deliveryBase, status: "sent" }],
      },
    };
    const seq = recordActivity(db, {
      actor: "user",
      actorId: USER_ID,
      action: "task.update",
      entityType: "task",
      entityId: row.id,
      before: live,
      after,
    });
    expect(() => undoActivity(db, seq, { actorId: USER_ID })).toThrow(
      expect.objectContaining({ status: 400, code: "invalid_snapshot" }),
    );
    expect(
      db.prepare("SELECT id FROM deliveries WHERE id = ?").get(deliveryBase.id),
    ).toBeUndefined();
  });

describe("list undo keeps tasks visible", () => {
  function insertList(id: string, deletedAt: string | null = null): Record<string, unknown> {
    const row = {
      id,
      user_id: USER_ID,
      name: "Undo list",
      color: null,
      icon: null,
      sort_key: "V00000000000000",
      is_inbox: 0,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: deletedAt,
      rev: 1,
      created_by: "user",
      updated_by: "user",
    };
    db.prepare(
      `INSERT INTO lists
         (id, user_id, name, color, icon, sort_key, is_inbox, created_at,
          updated_at, deleted_at, rev, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.user_id,
      row.name,
      row.color,
      row.icon,
      row.sort_key,
      row.is_inbox,
      row.created_at,
      row.updated_at,
      row.deleted_at,
      row.rev,
      row.created_by,
      row.updated_by,
    );
    return row;
  }

  it("unlinks tasks when undoing list.create", () => {
    const listId = newId();
    const list = insertList(listId);
    const seq = recordActivity(db, {
      actor: "user",
      actorId: USER_ID,
      action: "list.create",
      entityType: "list",
      entityId: listId,
      before: null,
      after: list,
    });
    const task = createViaService({ list_id: listId });
    expect(task.list_id).toBe(listId);
    undoActivity(db, seq, { actorId: USER_ID });
    expect(
      db.prepare("SELECT deleted_at FROM lists WHERE id = ?").get(listId),
    ).toMatchObject({ deleted_at: expect.any(String) });
    expect(
      db.prepare("SELECT list_id, deleted_at FROM tasks WHERE id = ?").get(task.id),
    ).toEqual({ list_id: null, deleted_at: null });
  });

  it("unlinks reattached tasks when undoing list.restore", () => {
    const listId = newId();
    insertList(listId);
    db.prepare("UPDATE lists SET deleted_at = ?, rev = 2 WHERE id = ?").run(
      NOW,
      listId,
    );
    const trashed = db
      .prepare("SELECT * FROM lists WHERE id = ?")
      .get(listId) as Record<string, unknown>;
    const task = createViaService({ list_id: listId });
    db.prepare("UPDATE lists SET deleted_at = NULL, rev = 3 WHERE id = ?").run(
      listId,
    );
    const restored = db
      .prepare("SELECT * FROM lists WHERE id = ?")
      .get(listId) as Record<string, unknown>;
    const seq = recordActivity(db, {
      actor: "user",
      actorId: USER_ID,
      action: "list.restore",
      entityType: "list",
      entityId: listId,
      before: trashed,
      after: restored,
    });
    undoActivity(db, seq, { actorId: USER_ID });
    expect(
      db.prepare("SELECT deleted_at FROM lists WHERE id = ?").get(listId),
    ).toMatchObject({ deleted_at: NOW });
    expect(
      db.prepare("SELECT list_id, deleted_at FROM tasks WHERE id = ?").get(task.id),
    ).toEqual({ list_id: null, deleted_at: null });
  });
});
});
