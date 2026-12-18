import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import { newId } from "@morrow/shared";
import {
  DEFAULT_LEASE_MS,
  DIGEST_DOWNTIME_MS,
  WORST_CASE_SEND_WINDOW_MS,
  acquireSchedulerLease,
  claimDeliveries,
  enqueueDueWork,
  isQuietHoursAt,
  markSent,
  readQuietHours,
  renewDeliveryClaims,
  renewSchedulerLease,
  runSchedulerTick,
  quietHoursEnd,
  schedulerDueTasksQuery,
  type ClaimedDelivery,
} from "../src/scheduler.js";
import {
  batchBucket,
  processDelivery,
  pushTopic,
  sendClaimedDeliveries,
  serializePushPayload,
  validatePushEndpoint,
  type PushConfig,
  type PushTransport,
} from "../src/push.js";
import { UrlGuardError } from "../src/urlGuard.js";
import { cancelPendingDeliveriesForTaskIds } from "../src/deliveries.js";
import { exceptionForOccurrence } from "../src/schedulerRecurrence.js";
import { selectLostAccessRevivalTasks } from "../src/schedulerDue.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";
const SUB_ID = "01900000-0000-7000-8000-0000000000aa";
const FCM_ENDPOINT =
  "https://fcm.googleapis.com/fcm/send/morrow-test-endpoint";

const PUSH_CONFIG: PushConfig = {
  enabled: true,
  publicKey: "BPublicKeyForTestsOnly",
  privateKey: "PrivateKeyForTestsOnly",
  subject: "mailto:test@example.com",
};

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

afterEach(() => {
  while (databases.length > 0) {
    try {
      databases.pop()?.close();
    } catch {
      // ignore
    }
  }
});

interface TaskOverrides {
  id?: string;
  userId?: string;
  listId?: string | null;
  title?: string;
  priority?: number;
  allDay?: boolean;
  timezone?: string | null;
  rrule?: string | null;
  dtstartLocal?: string | null;
  nextOccurrenceAt?: string | null;
  nextOccurrenceLocal?: string | null;
  remindAt?: string | null;
  snoozedUntil?: string | null;
  remindOffsetMinutes?: number | null;
  reminderTimeLocal?: string | null;
  recurrenceMode?: "schedule" | "completion";
  dueAt?: string | null;
  dueDate?: string | null;
  missedCount?: number;
}

function insertTask(
  database: MorrowDatabase,
  overrides: TaskOverrides = {},
): string {
  const id = overrides.id ?? newId();
  const now = "2026-01-01T00:00:00.000Z";
  database.sqlite
    .prepare(
      `INSERT INTO tasks
         (id, user_id, list_id, title, status, priority, all_day, timezone, due_at, due_date,
          remind_at, snoozed_until, reminder_time_local, remind_offset_minutes, dtstart_local,
          next_occurrence_at, next_occurrence_local,
          rrule, recurrence_mode, clamp_policy, missed_count, occurrence_seq,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'skip', ?, 0, ?, ?)`,
    )
    .run(
      id,
      overrides.userId ?? USER_ID,
      overrides.listId ?? null,
      overrides.title ?? "Test reminder",
      overrides.priority ?? 1,
      overrides.allDay ? 1 : 0,
      overrides.timezone === undefined ? "UTC" : overrides.timezone,
      overrides.dueAt ?? null,
      overrides.dueDate ?? null,
      overrides.remindAt ?? null,
      overrides.snoozedUntil ?? null,
      overrides.reminderTimeLocal ?? null,
      overrides.remindOffsetMinutes ?? null,
      overrides.dtstartLocal ?? null,
      overrides.nextOccurrenceAt ?? null,
      overrides.nextOccurrenceLocal ?? null,
      overrides.rrule ?? null,
      overrides.recurrenceMode ?? "schedule",
      overrides.missedCount ?? 0,
      now,
      now,
    );
  return id;
}

function insertSubscription(
  database: MorrowDatabase,
  overrides: {
    id?: string;
    endpoint?: string;
    enabled?: boolean;
    userId?: string;
  } = {},
): string {
  const id = overrides.id ?? SUB_ID;
  const endpoint = overrides.endpoint ?? FCM_ENDPOINT;
  database.sqlite
    .prepare(
      `INSERT INTO push_subscriptions
         (id, user_id, endpoint, endpoint_hash, p256dh, auth, enabled,
          fail_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'p256dh-test', 'auth-test', ?, 0, ?, ?)`,
    )
    .run(
      id,
      overrides.userId ?? USER_ID,
      endpoint,
      `hash-${id}`,
      overrides.enabled === false ? 0 : 1,
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    );
  return id;
}

function insertDelivery(
  database: MorrowDatabase,
  taskId: string,
  options: {
    subscriptionId?: string;
    kind?: "reminder" | "digest";
    nextAttemptAt?: string | null;
    attempts?: number;
  } = {},
): string {
  const id = newId();
  database.sqlite
    .prepare(
      `INSERT INTO deliveries
         (id, task_id, occurrence_key, kind, channel, subscription_id, status,
          attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, '2026-11-02T12:00:00.000Z', ?, 'webpush', ?, 'pending', ?,
               ?, ?, ?)`,
    )
    .run(
      id,
      taskId,
      options.kind ?? "reminder",
      options.subscriptionId ?? SUB_ID,
      options.attempts ?? 0,
      options.nextAttemptAt ?? null,
      "2026-11-02T12:00:00.000Z",
      "2026-11-02T12:00:00.000Z",
    );
  return id;
}

function count(
  database: MorrowDatabase,
  table: "deliveries" | "task_completions" | "activity",
  where = "",
  ...params: unknown[]
): number {
  const row = database.sqlite
    .prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`)
    .get(...params) as { n: number };
  return row.n;
}

function getTask(
  database: MorrowDatabase,
  id: string,
): Record<string, unknown> {
  return database.sqlite
    .prepare("SELECT * FROM tasks WHERE id = ?")
    .get(id) as Record<string, unknown>;
}

function getDelivery(
  database: MorrowDatabase,
  id: string,
): Record<string, unknown> {
  return database.sqlite
    .prepare("SELECT * FROM deliveries WHERE id = ?")
    .get(id) as Record<string, unknown>;
}

function failingTransport(error: {
  statusCode: number;
  headers?: Record<string, string>;
  message?: string;
}): PushTransport {
  return {
    async send() {
      throw Object.assign(new Error(error.message ?? `push ${error.statusCode}`), {
        statusCode: error.statusCode,
        headers: error.headers ?? {},
      });
    },
  };
}

describe("scheduler enqueue", () => {
  it("suppresses a reminder for a completed recurrence exception", () => {
    const database = setup();
    const taskId = insertTask(database, {
      title: "Exception series",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T09:00:00",
      nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T09:00:00",
      timezone: "UTC",
    });
    database.sqlite
      .prepare(
        `INSERT INTO task_recurrence_exceptions
           (id, task_id, user_id, recurrence_id, caldav_href, patch_json,
            status, completed_at, ical_extra_json, rev, created_at,
            updated_at, deleted_at)
         VALUES ('exc-1', ?, ?, '2026-11-02T09:00:00.000Z', 'exc.ics', '{}',
                 'done', '2026-11-02T09:05:00.000Z', NULL, 1, ?, ?, NULL)`,
      )
      .run(taskId, USER_ID, "2026-11-02T09:05:00.000Z", "2026-11-02T09:05:00.000Z");
    const revBefore = getTask(database, taskId)["rev"];

    const result = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });
    expect(result.deliveriesInserted).toBe(0);
    expect(
      count(
        database,
        "task_completions",
        "WHERE task_id = ? AND status = 'completed'",
        taskId,
      ),
    ).toBe(1);
    const task = getTask(database, taskId);
    // Only the exception-resolved prefix is consumed; the series does not
    // auto-advance past an uncompleted occurrence.
    expect(task["next_occurrence_at"]).toBe("2026-11-03T09:00:00.000Z");
    expect(task["occurrence_seq"]).toBe(1);
    expect(task["missed_count"]).toBe(0);
    // Occurrence advance is a real schedule change: rev still bumps.
    expect(task["rev"]).toBe((revBefore as number) + 1);
  });

  it("suppresses a pre-due reminder for a completed recurring exception", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Pre-due exception series",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T09:00:00",
      nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T09:00:00",
      remindAt: "2026-11-02T08:30:00.000Z",
      remindOffsetMinutes: -30,
      timezone: "UTC",
    });
    database.sqlite
      .prepare(
        `INSERT INTO task_recurrence_exceptions
           (id, task_id, user_id, recurrence_id, caldav_href, patch_json,
            status, completed_at, ical_extra_json, rev, created_at,
            updated_at, deleted_at)
         VALUES ('exc-predue', ?, ?, '2026-11-02T09:00:00.000Z', 'exc.ics', '{}',
                 'done', '2026-11-02T08:35:00.000Z', NULL, 1, ?, ?, NULL)`,
      )
      .run(
        taskId,
        USER_ID,
        "2026-11-02T08:35:00.000Z",
        "2026-11-02T08:35:00.000Z",
      );

    // The offset reminder fires before next_occurrence_at; the old code went
    // straight to createDeliveries and pushed for the completed occurrence.
    const result = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T08:35:00.000Z"),
    });
    expect(result.deliveriesInserted).toBe(0);
    expect(count(database, "deliveries")).toBe(0);
  });

  it("advances occurrence_seq to the next absolute index after skipped exceptions", () => {
    const database = setup();
    const taskId = insertTask(database, {
      title: "Exception series",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-01T09:00:00",
      nextOccurrenceAt: "2026-11-01T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-01T09:00:00",
      timezone: "UTC",
    });
    const insertException = database.sqlite.prepare(
      `INSERT INTO task_recurrence_exceptions
         (id, task_id, user_id, recurrence_id, caldav_href, patch_json,
          status, completed_at, ical_extra_json, rev, created_at,
          updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, '{}', 'done', ?, NULL, 1, ?, ?, NULL)`,
    );
    for (const day of ["01", "02", "03"]) {
      insertException.run(
        `exc-${day}`,
        taskId,
        USER_ID,
        `2026-11-${day}T09:00:00.000Z`,
        `exc-${day}.ics`,
        `2026-11-${day}T09:05:00.000Z`,
        "2026-11-01T00:00:00.000Z",
        "2026-11-01T00:00:00.000Z",
      );
    }

    enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T12:00:00.000Z"),
    });

    const task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-11-04T09:00:00.000Z");
    expect(task["occurrence_seq"]).toBe(3);
    expect(task["missed_count"]).toBe(0);
  });

  it("skips a claimed reminder when its occurrence was cancelled after enqueue", async () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Cancelled occurrence send race",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T12:00:00",
      nextOccurrenceAt: "2026-11-02T12:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T12:00:00",
      timezone: "UTC",
    });
    const deliveryId = insertDelivery(database, taskId);
    database.sqlite
      .prepare(
        `INSERT INTO task_recurrence_exceptions
           (id, task_id, user_id, recurrence_id, caldav_href, patch_json,
            status, completed_at, ical_extra_json, rev, created_at,
            updated_at, deleted_at)
         VALUES ('exc-send-race', ?, ?, '2026-11-02T12:00:00.000Z',
                 'exc-send-race.ics', '{}', 'cancelled', NULL, NULL, 1, ?, ?, NULL)`,
      )
      .run(
        taskId,
        USER_ID,
        "2026-11-01T00:00:00.000Z",
        "2026-11-01T00:00:00.000Z",
      );

    let sends = 0;
    const result = await runSchedulerTick(database.sqlite, {
      now: new Date("2026-11-02T12:00:05.000Z"),
      skipLease: true,
      digests: false,
      pushOptions: {
        config: PUSH_CONFIG,
        transport: {
          async send() {
            sends += 1;
            return { statusCode: 201 };
          },
        },
      },
    });

    expect(sends).toBe(0);
    expect(result.sent).toBe(0);
    const delivery = getDelivery(database, deliveryId);
    expect(delivery["status"]).toBe("skipped");
    expect(delivery["last_error"]).toBe("occurrence cancelled");
    expect(delivery["next_attempt_at"]).toBeNull();
    expect(delivery["claim_token"]).toBeNull();
    expect(delivery["lease_until"]).toBeNull();
  });

  it("retries (not skips) a claimed delivery when the post-claim task SELECT throws once", async () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Transient lookup failure",
      remindAt: "2026-11-02T11:59:00.000Z",
    });

    // One-shot fault injection on the filterClaimedForSend SELECT only:
    // the first post-claim lookup throws, everything else delegates.
    const sqlite = database.sqlite as unknown as {
      prepare: (sql: string) => ReturnType<typeof database.sqlite.prepare>;
    };
    const originalPrepare = sqlite.prepare.bind(database.sqlite);
    let injected = false;
    sqlite.prepare = ((sql: string) => {
      if (!injected && sql.includes("recipient_timezone")) {
        injected = true;
        throw new Error("injected transient SELECT failure");
      }
      return originalPrepare(sql);
    }) as typeof database.sqlite.prepare;

    let sends = 0;
    const transport = {
      async send() {
        sends += 1;
        return { statusCode: 201 };
      },
    };
    try {
      await runSchedulerTick(database.sqlite, {
        now: new Date("2026-11-02T12:00:05.000Z"),
        skipLease: true,
        digests: false,
        pushOptions: { config: PUSH_CONFIG, transport },
      });
    } finally {
      sqlite.prepare = originalPrepare;
    }

    expect(injected).toBe(true);
    expect(sends).toBe(0);
    const [claimed] = database.sqlite
      .prepare("SELECT id FROM deliveries WHERE task_id = ?")
      .all(taskId) as Array<{ id: string }>;
    const afterThrow = getDelivery(database, claimed!.id);
    // Not terminally skipped: back to retry with the normal 30s first
    // backoff (attempts was incremented to 1 at claim) and the error kept.
    expect(afterThrow["status"]).toBe("retry");
    expect(afterThrow["next_attempt_at"]).toBe("2026-11-02T12:00:35.000Z");
    expect(afterThrow["last_error"]).toContain(
      "task lookup failed: injected transient SELECT failure",
    );
    expect(afterThrow["claim_token"]).toBeNull();
    expect(afterThrow["lease_until"]).toBeNull();

    // Next tick at the retry instant sends normally.
    await runSchedulerTick(database.sqlite, {
      now: new Date("2026-11-02T12:00:35.000Z"),
      skipLease: true,
      digests: false,
      pushOptions: { config: PUSH_CONFIG, transport },
    });
    expect(sends).toBe(1);
    expect(getDelivery(database, claimed!.id)["status"]).toBe("sent");
  });

  it("records one skipped webpush row when a task has no subscriptions", () => {
    const database = setup();
    const now = new Date("2026-11-02T12:00:00.000Z");
    const taskId = insertTask(database, {
      title: "Reminder without devices",
      remindAt: "2026-11-02T11:59:00.000Z",
    });

    enqueueDueWork(database.sqlite, { now });

    const rows = database.sqlite
      .prepare(
        `SELECT channel, subscription_id, status, last_error, next_attempt_at
           FROM deliveries WHERE task_id = ?`,
      )
      .all(taskId) as Array<{
      channel: string;
      subscription_id: string;
      status: string;
      last_error: string | null;
      next_attempt_at: string | null;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      channel: "webpush",
      subscription_id: "",
      status: "skipped",
      last_error: "no push subscriptions",
      next_attempt_at: null,
    });
  });

  it("rechecks member access at send time after a task moves private", async () => {
    const database = setup();
    database.sqlite
      .prepare("UPDATE users SET role = 'owner' WHERE id = ?")
      .run(USER_ID);
    const memberId = "01900000-0000-7000-8000-000000000003";
    const memberSubId = "01900000-0000-7000-8000-0000000000bb";
    const sharedListId = "01900000-0000-7000-8000-0000000000cc";
    const privateListId = "01900000-0000-7000-8000-0000000000cd";
    const now = new Date("2026-11-02T12:00:00.000Z");
    database.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, timezone, created_at, updated_at)
         VALUES (?, 'member3', 'not-a-real-hash', 'member', 'UTC', ?, ?)`,
      )
      .run(memberId, now.toISOString(), now.toISOString());
    const insertList = database.sqlite.prepare(
      `INSERT INTO lists
         (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 1, ?, ?)`,
    );
    insertList.run(
      sharedListId,
      USER_ID,
      "Shared list",
      "V00000000000000",
      now.toISOString(),
      now.toISOString(),
    );
    insertList.run(
      privateListId,
      USER_ID,
      "Owner private list",
      "V00000000000001",
      now.toISOString(),
      now.toISOString(),
    );
    database.sqlite
      .prepare(
        `INSERT INTO list_members (list_id, user_id, role, created_at)
         VALUES (?, ?, 'member', ?)`,
      )
      .run(sharedListId, memberId, now.toISOString());
    insertSubscription(database, {
      id: memberSubId,
      userId: memberId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-private-endpoint",
    });
    const taskId = insertTask(database, {
      title: "Moves to a private list",
      listId: sharedListId,
      remindAt: "2026-11-02T11:59:00.000Z",
    });

    enqueueDueWork(database.sqlite, { now });
    const delivery = database.sqlite
      .prepare(
        "SELECT id, status FROM deliveries WHERE task_id = ? AND subscription_id = ?",
      )
      .get(taskId, memberSubId) as
      | { id: string; status: string }
      | undefined;
    expect(delivery).toBeDefined();
    expect(delivery!.status).toBe("pending");

    database.sqlite
      .prepare("UPDATE tasks SET list_id = ? WHERE id = ?")
      .run(privateListId, taskId);
    let sends = 0;
    const tick = await runSchedulerTick(database.sqlite, {
      now: new Date("2026-11-02T12:00:01.000Z"),
      skipLease: true,
      send: true,
      digests: false,
      pushOptions: {
        config: PUSH_CONFIG,
        transport: {
          async send() {
            sends += 1;
            return { statusCode: 201 };
          },
        },
      },
    });

    expect(sends).toBe(0);
    expect(tick.sent).toBe(0);
    const row = getDelivery(database, delivery!.id);
    expect(row["status"]).toBe("skipped");
    expect(row["last_error"]).toBe("recipient no longer has task access");
    expect(row["next_attempt_at"]).toBeNull();
  });

  it("re-queues a member delivery cancelled for lost access after a re-share", () => {
    const database = setup();
    const memberId = "01900000-0000-7000-8000-000000000003";
    const memberSubId = "01900000-0000-7000-8000-0000000000bb";
    const sharedListId = "01900000-0000-7000-8000-0000000000cc";
    const now = new Date("2026-11-02T12:00:00.000Z");
    database.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, timezone, created_at, updated_at)
         VALUES (?, 'member3', 'not-a-real-hash', 'member', 'UTC', ?, ?)`,
      )
      .run(memberId, now.toISOString(), now.toISOString());
    database.sqlite
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Shared list', 'V00000000000000', 0, 1, ?, ?)`,
      )
      .run(sharedListId, USER_ID, now.toISOString(), now.toISOString());
    const shareMember = database.sqlite.prepare(
      `INSERT INTO list_members (list_id, user_id, role, created_at)
       VALUES (?, ?, 'member', ?)`,
    );
    shareMember.run(sharedListId, memberId, now.toISOString());
    insertSubscription(database);
    insertSubscription(database, {
      id: memberSubId,
      userId: memberId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-reenqueue-endpoint",
    });
    const taskId = insertTask(database, {
      title: "Re-shared member delivery",
      listId: sharedListId,
      dueAt: "2026-11-02T11:59:00.000Z",
    });
    const rowsFor = () =>
      database.sqlite
        .prepare(
          `SELECT id, subscription_id, status, attempts, last_error,
                  next_attempt_at
             FROM deliveries WHERE task_id = ? ORDER BY subscription_id`,
        )
        .all(taskId) as Array<{
        id: string;
        subscription_id: string;
        status: string;
        attempts: number;
        last_error: string | null;
        next_attempt_at: string | null;
      }>;

    // Tick 1: owner + member both pending for the occurrence.
    expect(enqueueDueWork(database.sqlite, { now }).deliveriesInserted).toBe(2);
    const memberRowAtTick1 = rowsFor().find(
      (row) => row.subscription_id === memberSubId,
    );
    expect(memberRowAtTick1?.status).toBe("pending");
    // Give the member row retry history so the reset must clear it.
    database.sqlite
      .prepare("UPDATE deliveries SET attempts = 2 WHERE id = ?")
      .run(memberRowAtTick1!.id);

    // Unshare: the shared cancel path skips only the member's row.
    database.sqlite
      .prepare("DELETE FROM list_members WHERE list_id = ? AND user_id = ?")
      .run(sharedListId, memberId);
    expect(
      cancelPendingDeliveriesForTaskIds(database.sqlite, [taskId], now),
    ).toBe(1);
    let memberRow = rowsFor().find(
      (row) => row.subscription_id === memberSubId,
    );
    expect(memberRow).toMatchObject({
      status: "skipped",
      attempts: 2,
      last_error: "recipient no longer has task access",
      next_attempt_at: null,
    });

    // A tick while still unshared must not resurrect the member row.
    expect(enqueueDueWork(database.sqlite, { now }).deliveriesInserted).toBe(0);
    memberRow = rowsFor().find((row) => row.subscription_id === memberSubId);
    expect(memberRow).toMatchObject({
      status: "skipped",
      attempts: 2,
      last_error: "recipient no longer has task access",
    });

    // Re-share: the next tick resets the same ledger row to pending instead
    // of being suppressed by the non-partial dedupe unique key.
    shareMember.run(sharedListId, memberId, now.toISOString());
    expect(enqueueDueWork(database.sqlite, { now }).deliveriesInserted).toBe(1);
    const rows = rowsFor();
    expect(rows).toHaveLength(2);
    memberRow = rows.find((row) => row.subscription_id === memberSubId);
    expect(memberRow).toMatchObject({
      id: memberRowAtTick1!.id,
      status: "pending",
      attempts: 0,
      last_error: null,
      next_attempt_at: "2026-11-02T12:00:00.000Z",
    });
    expect(
      rows.find((row) => row.subscription_id === SUB_ID),
    ).toMatchObject({ status: "pending" });
    expect(getTask(database, taskId)["occurrence_seq"]).toBe(1);
  });

  it("revives a shared recipient's armed reminder after a re-share once remind_at was consumed", () => {
    const database = setup();
    const memberId = "01900000-0000-7000-8000-000000000004";
    const memberSubId = "01900000-0000-7000-8000-0000000000bc";
    const sharedListId = "01900000-0000-7000-8000-0000000000cd";
    const taskId = "01900000-0000-7000-8000-0000000000de";
    const now = new Date("2026-11-02T20:00:00.000Z");
    database.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, timezone, created_at, updated_at)
         VALUES (?, 'member4', 'not-a-real-hash', 'member', 'UTC', ?, ?)`,
      )
      .run(memberId, now.toISOString(), now.toISOString());
    database.sqlite
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Shared armed list', 'V00000000000000', 0, 1, ?, ?)`,
      )
      .run(sharedListId, USER_ID, now.toISOString(), now.toISOString());
    const share = database.sqlite.prepare(
      `INSERT INTO list_members (list_id, user_id, role, created_at)
       VALUES (?, ?, 'member', ?)`,
    );
    share.run(sharedListId, memberId, now.toISOString());
    insertSubscription(database);
    insertSubscription(database, {
      id: memberSubId,
      userId: memberId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-armed-endpoint",
    });
    database.sqlite
      .prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, status, priority, all_day, timezone,
            due_at, remind_at, rrule, recurrence_mode, clamp_policy,
            missed_count, occurrence_seq, created_at, updated_at)
         VALUES (?, ?, ?, 'Timed armed', 'open', 1, 0, 'UTC', ?, ?, NULL,
                 'schedule', 'skip', 0, 0, ?, ?)`,
      )
      .run(
        taskId,
        USER_ID,
        sharedListId,
        "2026-11-02T09:00:00.000Z",
        "2026-11-02T20:00:00.000Z",
        now.toISOString(),
        now.toISOString(),
      );

    expect(enqueueDueWork(database.sqlite, { now }).deliveriesInserted).toBe(2);
    expect(getTask(database, taskId)["remind_at"]).toBeNull();
    database.sqlite
      .prepare("DELETE FROM list_members WHERE list_id = ? AND user_id = ?")
      .run(sharedListId, memberId);
    expect(
      cancelPendingDeliveriesForTaskIds(
        database.sqlite,
        [taskId],
        new Date("2026-11-02T20:00:05.000Z"),
      ),
    ).toBe(1);
    const skipped = database.sqlite
      .prepare(
        `SELECT status, last_error FROM deliveries
          WHERE task_id = ? AND subscription_id = ?`,
      )
      .get(taskId, memberSubId) as {
      status: string;
      last_error: string | null;
    };
    expect(skipped).toEqual({
      status: "skipped",
      last_error: "recipient no longer has task access",
    });

    share.run(sharedListId, memberId, now.toISOString());
    const revived = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T20:00:15.000Z"),
    });
    expect(revived.tasksProcessed).toBe(1);
    expect(revived.deliveriesInserted).toBe(1);
    const memberRow = database.sqlite
      .prepare(
        `SELECT status, attempts, last_error, next_attempt_at FROM deliveries
          WHERE task_id = ? AND subscription_id = ?`,
      )
      .get(taskId, memberSubId) as {
      status: string;
      attempts: number;
      last_error: string | null;
      next_attempt_at: string | null;
    };
    expect(memberRow).toEqual({
      status: "pending",
      attempts: 0,
      last_error: null,
      next_attempt_at: "2026-11-02T20:00:15.000Z",
    });
  });

  it("revives a consumed remind_at-only reminder after a re-share", () => {
    const database = setup();
    const memberId = "01900000-0000-7000-8000-000000000006";
    const memberSubId = "01900000-0000-7000-8000-0000000000be";
    const sharedListId = "01900000-0000-7000-8000-0000000000cf";
    const taskId = "01900000-0000-7000-8000-0000000000df";
    const now = new Date("2026-11-02T20:00:00.000Z");
    database.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, timezone, created_at, updated_at)
         VALUES (?, 'member6', 'not-a-real-hash', 'member', 'UTC', ?, ?)`,
      )
      .run(memberId, now.toISOString(), now.toISOString());
    database.sqlite
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Shared remind-only list', 'V00000000000000', 0, 1, ?, ?)`,
      )
      .run(sharedListId, USER_ID, now.toISOString(), now.toISOString());
    const share = database.sqlite.prepare(
      `INSERT INTO list_members (list_id, user_id, role, created_at)
       VALUES (?, ?, 'member', ?)`,
    );
    share.run(sharedListId, memberId, now.toISOString());
    insertSubscription(database);
    insertSubscription(database, {
      id: memberSubId,
      userId: memberId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-remind-only",
    });
    database.sqlite
      .prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, status, priority, all_day, timezone,
            due_at, due_date, remind_at, rrule, recurrence_mode, clamp_policy,
            missed_count, occurrence_seq, created_at, updated_at)
         VALUES (?, ?, ?, 'Remind-only task', 'open', 1, 0, 'UTC', NULL,
                 NULL, ?, NULL, 'schedule', 'skip', 0, 0, ?, ?)`,
      )
      .run(
        taskId,
        USER_ID,
        sharedListId,
        "2026-11-02T20:00:00.000Z",
        now.toISOString(),
        now.toISOString(),
      );

    expect(enqueueDueWork(database.sqlite, { now }).deliveriesInserted).toBe(2);
    database.sqlite
      .prepare("DELETE FROM list_members WHERE list_id = ? AND user_id = ?")
      .run(sharedListId, memberId);
    expect(
      cancelPendingDeliveriesForTaskIds(
        database.sqlite,
        [taskId],
        new Date("2026-11-02T20:00:05.000Z"),
      ),
    ).toBe(1);
    share.run(sharedListId, memberId, now.toISOString());
    const revived = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T20:00:15.000Z"),
    });
    expect(revived.tasksProcessed).toBe(1);
    expect(revived.deliveriesInserted).toBe(1);
    const memberRow = database.sqlite
      .prepare(
        `SELECT status, last_error FROM deliveries
          WHERE task_id = ? AND subscription_id = ?`,
      )
      .get(taskId, memberSubId) as {
      status: string;
      last_error: string | null;
    };
    expect(memberRow).toEqual({ status: "pending", last_error: null });
  });

  it("does not revive a stale fallback row after a newer armed reminder", () => {
    const database = setup();
    const memberId = "01900000-0000-7000-8000-000000000007";
    const memberSubId = "01900000-0000-7000-8000-0000000000bf";
    const sharedListId = "01900000-0000-7000-8000-0000000000d0";
    const taskId = "01900000-0000-7000-8000-0000000000e0";
    const now = new Date("2026-11-02T09:00:00.000Z");
    database.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, timezone, created_at, updated_at)
         VALUES (?, 'member7', 'not-a-real-hash', 'member', 'UTC', ?, ?)`,
      )
      .run(memberId, now.toISOString(), now.toISOString());
    database.sqlite
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Shared stale fallback', 'V00000000000000', 0, 1, ?, ?)`,
      )
      .run(sharedListId, USER_ID, now.toISOString(), now.toISOString());
    const share = database.sqlite.prepare(
      `INSERT INTO list_members (list_id, user_id, role, created_at)
       VALUES (?, ?, 'member', ?)`,
    );
    share.run(sharedListId, memberId, now.toISOString());
    insertSubscription(database);
    insertSubscription(database, {
      id: memberSubId,
      userId: memberId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-stale-fallback",
    });
    database.sqlite
      .prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, status, priority, all_day, timezone,
            due_at, remind_at, rrule, recurrence_mode, clamp_policy,
            missed_count, occurrence_seq, created_at, updated_at)
         VALUES (?, ?, ?, 'Fallback then armed', 'open', 1, 0, 'UTC', ?, NULL,
                 NULL, 'schedule', 'skip', 0, 0, ?, ?)`,
      )
      .run(
        taskId,
        USER_ID,
        sharedListId,
        "2026-11-02T09:00:00.000Z",
        now.toISOString(),
        now.toISOString(),
      );
    expect(
      enqueueDueWork(database.sqlite, { now }).deliveriesInserted,
    ).toBe(2);
    database.sqlite
      .prepare("DELETE FROM list_members WHERE list_id = ? AND user_id = ?")
      .run(sharedListId, memberId);
    expect(
      cancelPendingDeliveriesForTaskIds(
        database.sqlite,
        [taskId],
        new Date("2026-11-02T09:00:05.000Z"),
      ),
    ).toBe(1);

    // Add a newer armed reminder while the member is unshared, then re-share
    // and deliver it; the old skipped 09:00 fallback must not also revive.
    database.sqlite
      .prepare("UPDATE tasks SET remind_at = ? WHERE id = ?")
      .run("2026-11-02T20:00:00.000Z", taskId);
    share.run(sharedListId, memberId, now.toISOString());
    expect(
      enqueueDueWork(database.sqlite, {
        now: new Date("2026-11-02T20:00:00.000Z"),
      }).deliveriesInserted,
    ).toBe(2);
    const next = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T20:00:15.000Z"),
    });
    expect(next.deliveriesInserted).toBe(0);
    const pendingForMember = database.sqlite
      .prepare(
        `SELECT occurrence_key FROM deliveries
          WHERE task_id = ? AND subscription_id = ? AND status = 'pending'
          ORDER BY occurrence_key`,
      )
      .all(taskId, memberSubId) as Array<{ occurrence_key: string }>;
    expect(pendingForMember.map((row) => row.occurrence_key)).toEqual([
      "2026-11-02T20:00:00.000Z",
    ]);
  });

  it("does not starve a re-shared consumed reminder behind a newer unshared task", () => {
    const database = setup();
    const memberId = "01900000-0000-7000-8000-000000000008";
    const memberSubId = "01900000-0000-7000-8000-0000000000c1";
    const listA = "01900000-0000-7000-8000-0000000000d1";
    const listB = "01900000-0000-7000-8000-0000000000d2";
    const taskA = "01900000-0000-7000-8000-0000000000e1";
    const taskB = "01900000-0000-7000-8000-0000000000e2";
    const now = new Date("2026-11-02T20:00:00.000Z");
    const nowIso = now.toISOString();
    database.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, timezone, created_at, updated_at)
         VALUES (?, 'member8', 'not-a-real-hash', 'member', 'UTC', ?, ?)`,
      )
      .run(memberId, nowIso, nowIso);
    const insertList = database.sqlite.prepare(
      `INSERT INTO lists
         (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
       VALUES (?, ?, ?, 'V00000000000000', 0, 1, ?, ?)`,
    );
    insertList.run(listA, USER_ID, "Shared A", nowIso, nowIso);
    insertList.run(listB, USER_ID, "Shared B", nowIso, nowIso);
    const share = database.sqlite.prepare(
      `INSERT INTO list_members (list_id, user_id, role, created_at)
       VALUES (?, ?, 'member', ?)`,
    );
    share.run(listA, memberId, nowIso);
    share.run(listB, memberId, nowIso);
    insertSubscription(database);
    insertSubscription(database, {
      id: memberSubId,
      userId: memberId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-revival-scan",
    });
    const insertTask = database.sqlite.prepare(
      `INSERT INTO tasks
         (id, user_id, list_id, title, status, priority, all_day, timezone,
          due_at, remind_at, rrule, recurrence_mode, clamp_policy,
          missed_count, occurrence_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'open', 1, 0, 'UTC', NULL, ?, NULL,
               'schedule', 'skip', 0, 0, ?, ?)`,
    );
    insertTask.run(taskA, USER_ID, listA, "Task A", nowIso, nowIso, nowIso);
    insertTask.run(taskB, USER_ID, listB, "Task B", nowIso, nowIso, nowIso);
    expect(enqueueDueWork(database.sqlite, { now }).deliveriesInserted).toBe(4);

    database.sqlite
      .prepare("DELETE FROM list_members WHERE user_id = ?")
      .run(memberId);
    expect(
      cancelPendingDeliveriesForTaskIds(
        database.sqlite,
        [taskA, taskB],
        new Date(now.getTime() + 5_000),
      ),
    ).toBe(2);
    share.run(listB, memberId, nowIso);
    // A is newer but remains unshared; it must not consume the bounded
    // revival selection ahead of B.
    database.sqlite
      .prepare("UPDATE tasks SET updated_at = ? WHERE id = ?")
      .run(new Date(now.getTime() + 10_000).toISOString(), taskA);
    const revived = enqueueDueWork(database.sqlite, {
      now: new Date(now.getTime() + 15_000),
      taskLimit: 1,
    });
    expect(revived.tasksProcessed).toBe(1);
    expect(revived.deliveriesInserted).toBe(1);
    const rows = database.sqlite
      .prepare(
        `SELECT task_id, status FROM deliveries
          WHERE subscription_id = ? ORDER BY task_id`,
      )
      .all(memberSubId) as Array<{ task_id: string; status: string }>;
    expect(rows).toEqual([
      { task_id: taskA, status: "skipped" },
      { task_id: taskB, status: "pending" },
    ]);
  });

  it("never selects recurring tasks as one-off lost-access revival candidates", () => {
    const database = setup();
    const memberId = "01900000-0000-7000-8000-00000000000a";
    const memberSubId = "01900000-0000-7000-8000-0000000000c3";
    const sharedListId = "01900000-0000-7000-8000-0000000000d4";
    const recurringTask = "01900000-0000-7000-8000-0000000000e6";
    const now = new Date("2026-11-02T09:00:00.000Z");
    const nowIso = now.toISOString();
    database.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, timezone, created_at, updated_at)
         VALUES (?, 'member10', 'not-a-real-hash', 'member', 'UTC', ?, ?)`,
      )
      .run(memberId, nowIso, nowIso);
    database.sqlite
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Shared recurring', 'V00000000000000', 0, 1, ?, ?)`,
      )
      .run(sharedListId, USER_ID, nowIso, nowIso);
    database.sqlite
      .prepare(
        `INSERT INTO list_members (list_id, user_id, role, created_at)
         VALUES (?, ?, 'member', ?)`,
      )
      .run(sharedListId, memberId, nowIso);
    insertSubscription(database, {
      id: memberSubId,
      userId: memberId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-recurring-stale",
    });
    insertTask(database, {
      id: recurringTask,
      listId: sharedListId,
      title: "Recurring stale lost access",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-01T09:00:00",
      nextOccurrenceAt: nowIso,
      nextOccurrenceLocal: "2026-11-02T09:00:00",
    });
    database.sqlite
      .prepare(
        `INSERT INTO deliveries
           (id, task_id, occurrence_key, kind, channel, subscription_id,
            status, attempts, next_attempt_at, last_status, last_error,
            created_at, updated_at, rev)
         VALUES (?, ?, ?, 'reminder', 'webpush', ?, 'skipped', 0, NULL, NULL,
                 'recipient no longer has task access', ?, ?, 1)`,
      )
      .run(newId(), recurringTask, nowIso, memberSubId, nowIso, nowIso);
    expect(
      selectLostAccessRevivalTasks(database.sqlite, nowIso, 10),
    ).toEqual([]);
  });

  it("runs lost-access revival even when discharged fallbacks fill the due window", () => {
    const database = setup();
    const memberId = "01900000-0000-7000-8000-000000000009";
    const memberSubId = "01900000-0000-7000-8000-0000000000c2";
    const sharedListId = "01900000-0000-7000-8000-0000000000d3";
    const fallbackTask = "01900000-0000-7000-8000-0000000000e3";
    const revivableTask = "01900000-0000-7000-8000-0000000000e4";
    const now = new Date("2026-11-02T20:00:00.000Z");
    const nowIso = now.toISOString();
    database.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, timezone, created_at, updated_at)
         VALUES (?, 'member9', 'not-a-real-hash', 'member', 'UTC', ?, ?)`,
      )
      .run(memberId, nowIso, nowIso);
    database.sqlite
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Shared revival', 'V00000000000000', 0, 1, ?, ?)`,
      )
      .run(sharedListId, USER_ID, nowIso, nowIso);
    const share = database.sqlite.prepare(
      `INSERT INTO list_members (list_id, user_id, role, created_at)
       VALUES (?, ?, 'member', ?)`,
    );
    share.run(sharedListId, memberId, nowIso);
    insertSubscription(database);
    insertSubscription(database, {
      id: memberSubId,
      userId: memberId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-fallback-budget",
    });
    database.sqlite
      .prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, status, priority, all_day, timezone,
            due_at, remind_at, rrule, recurrence_mode, clamp_policy,
            missed_count, occurrence_seq, created_at, updated_at)
         VALUES (?, ?, NULL, 'Discharged fallback', 'open', 1, 0, 'UTC', ?,
                 NULL, NULL, 'schedule', 'skip', 0, 0, ?, ?)`,
      )
      .run(fallbackTask, USER_ID, nowIso, nowIso, nowIso);
    database.sqlite
      .prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, status, priority, all_day, timezone,
            due_at, remind_at, rrule, recurrence_mode, clamp_policy,
            missed_count, occurrence_seq, created_at, updated_at)
         VALUES (?, ?, ?, 'Consumed shared', 'open', 1, 0, 'UTC', NULL, ?,
                 NULL, 'schedule', 'skip', 0, 0, ?, ?)`,
      )
      .run(revivableTask, USER_ID, sharedListId, nowIso, nowIso, nowIso);
    // Fallback owner row + shared owner/member rows = 3 deliveries.
    expect(enqueueDueWork(database.sqlite, { now }).deliveriesInserted).toBe(3);
    database.sqlite
      .prepare("DELETE FROM list_members WHERE list_id = ? AND user_id = ?")
      .run(sharedListId, memberId);
    expect(
      cancelPendingDeliveriesForTaskIds(
        database.sqlite,
        [revivableTask],
        new Date(now.getTime() + 5_000),
      ),
    ).toBe(1);
    share.run(sharedListId, memberId, nowIso);

    const revived = enqueueDueWork(database.sqlite, {
      now: new Date(now.getTime() + 15_000),
      taskLimit: 1,
    });
    expect(revived.tasksProcessed).toBe(1);
    expect(revived.deliveriesInserted).toBe(1);
    const row = database.sqlite
      .prepare(
        `SELECT status, last_error FROM deliveries
          WHERE task_id = ? AND subscription_id = ?`,
      )
      .get(revivableTask, memberSubId) as {
      status: string;
      last_error: string | null;
    };
    expect(row).toEqual({ status: "pending", last_error: null });
  });

  it("matches legacy all-day exception keys in the scheduler", () => {
    const database = setup();
    const taskId = insertTask(database, {
      id: "01900000-0000-7000-8000-0000000000e5",
      title: "Legacy all-day exception",
      allDay: true,
      timezone: "America/New_York",
      dueDate: "2026-01-15",
    });
    database.sqlite
      .prepare(
        `INSERT INTO task_recurrence_exceptions
           (id, task_id, user_id, recurrence_id, caldav_href, ical_sequence,
            patch_json, status, completed_at, ical_extra_json, rev, created_at,
            updated_at, deleted_at)
         VALUES (?, ?, ?, '2026-01-16T02:00:00.000Z', 'legacy.ics', 0, '{}',
                 'cancelled', NULL, NULL, 1, ?, ?, NULL)`,
      )
      .run(newId(), taskId, USER_ID, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    expect(exceptionForOccurrence(database.sqlite, taskId, "2026-01-15")).toEqual({
      status: "cancelled",
      completedAt: null,
    });
    expect(exceptionForOccurrence(database.sqlite, taskId, "2026-01-16")).toBeNull();
  });

  it("keeps the '' no-device row skipped when a subscription appears later", () => {
    const database = setup();
    const now = new Date("2026-11-02T12:00:00.000Z");
    const taskId = insertTask(database, {
      title: "No devices, then a device",
      dueAt: "2026-11-02T11:59:00.000Z",
    });
    const rowsFor = () =>
      database.sqlite
        .prepare(
          `SELECT id, subscription_id, status, last_error FROM deliveries
            WHERE task_id = ? ORDER BY subscription_id`,
        )
        .all(taskId) as Array<{
        id: string;
        subscription_id: string;
        status: string;
        last_error: string | null;
      }>;

    expect(enqueueDueWork(database.sqlite, { now }).deliveriesInserted).toBe(1);
    expect(rowsFor()).toMatchObject([
      { subscription_id: "", status: "skipped", last_error: "no push subscriptions" },
    ]);
    const emptyRowId = rowsFor()[0]!.id;

    // Still no subscription: the '' marker is not resurrected to pending.
    expect(enqueueDueWork(database.sqlite, { now }).deliveriesInserted).toBe(0);
    expect(rowsFor()).toHaveLength(1);

    // A subscription appears later: its per-subscription row has a distinct
    // dedupe key (subscription_id), so it is inserted pending while the ''
    // no-device marker stays skipped and untouched.
    insertSubscription(database);
    expect(enqueueDueWork(database.sqlite, { now }).deliveriesInserted).toBe(1);
    const rows = rowsFor();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.subscription_id === "")).toMatchObject({
      id: emptyRowId,
      status: "skipped",
      last_error: "no push subscriptions",
    });
    expect(rows.find((row) => row.subscription_id === SUB_ID)).toMatchObject({
      status: "pending",
      last_error: null,
    });
  });

  it("does not resurrect deliveries skipped or dead-lettered for other reasons", () => {
    const database = setup();
    const now = new Date("2026-11-02T12:00:00.000Z");
    const secondSubId = "01900000-0000-7000-8000-0000000000ab";
    const thirdSubId = "01900000-0000-7000-8000-0000000000ac";
    insertSubscription(database);
    insertSubscription(database, {
      id: secondSubId,
      endpoint: "https://fcm.googleapis.com/fcm/send/second-device",
    });
    const taskId = insertTask(database, {
      title: "Other terminal reasons stay put",
      dueAt: "2026-11-02T11:59:00.000Z",
    });
    expect(enqueueDueWork(database.sqlite, { now }).deliveriesInserted).toBe(2);

    // One terminal skip for another reason, one dead-letter after retries.
    database.sqlite
      .prepare(
        `UPDATE deliveries
            SET status = 'skipped', last_error = 'occurrence completed',
                next_attempt_at = NULL, attempts = 3
          WHERE subscription_id = ?`,
      )
      .run(SUB_ID);
    database.sqlite
      .prepare(
        `UPDATE deliveries
            SET status = 'dead', last_error = 'five failed attempts',
                next_attempt_at = NULL, attempts = 5
          WHERE subscription_id = ?`,
      )
      .run(secondSubId);

    // A fresh subscription forces the full createDeliveries path this tick;
    // the first two rows must survive untouched, dedupe intact.
    insertSubscription(database, {
      id: thirdSubId,
      endpoint: "https://fcm.googleapis.com/fcm/send/third-device",
    });
    expect(enqueueDueWork(database.sqlite, { now }).deliveriesInserted).toBe(1);

    const rows = database.sqlite
      .prepare(
        `SELECT subscription_id, status, attempts, last_error FROM deliveries
          WHERE task_id = ? ORDER BY subscription_id`,
      )
      .all(taskId) as Array<{
      subscription_id: string;
      status: string;
      attempts: number;
      last_error: string | null;
    }>;
    expect(rows).toHaveLength(3);
    expect(rows.find((row) => row.subscription_id === SUB_ID)).toMatchObject({
      status: "skipped",
      attempts: 3,
      last_error: "occurrence completed",
    });
    expect(
      rows.find((row) => row.subscription_id === secondSubId),
    ).toMatchObject({
      status: "dead",
      attempts: 5,
      last_error: "five failed attempts",
    });
    expect(
      rows.find((row) => row.subscription_id === thirdSubId),
    ).toMatchObject({ status: "pending", attempts: 0, last_error: null });
  });

  it("folds 10 missed days into one digest and keeps the boundary pinned", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Water plants",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-10-24T09:00:00",
      nextOccurrenceAt: "2026-10-24T09:00:00.000Z",
      nextOccurrenceLocal: "2026-10-24T09:00:00",
    });
    const revBefore = getTask(database, taskId)["rev"];

    const now = new Date("2026-11-02T12:00:00.000Z");
    const result = enqueueDueWork(database.sqlite, { now });

    expect(result.deliveriesInserted).toBe(1);
    expect(result.digests).toBe(1);
    expect(result.missedInserted).toBe(10);
    expect(count(database, "deliveries", "WHERE kind = 'digest'")).toBe(1);
    expect(count(database, "deliveries")).toBe(1);
    expect(
      count(database, "task_completions", "WHERE status = 'missed'"),
    ).toBe(10);

    const task = getTask(database, taskId);
    // The uncompleted routine stays on the first missed boundary; only the
    // missed counter moves so the digest title stays honest.
    expect(task["next_occurrence_at"]).toBe("2026-10-24T09:00:00.000Z");
    expect(task["next_occurrence_local"]).toBe("2026-10-24T09:00:00");
    expect(task["missed_count"]).toBe(10);
    expect(task["occurrence_seq"]).toBe(0);
    // missed_count is a field-changing update: rev bumps exactly once.
    expect(task["rev"]).toBe((revBefore as number) + 1);
    expect(result.activities).toBeGreaterThanOrEqual(11);
    const state = database.sqlite
      .prepare("SELECT last_catchup_at FROM scheduler_state WHERE id = 1")
      .get() as { last_catchup_at: string | null };
    expect(state.last_catchup_at).toBe("2026-11-02T12:00:00.000Z");

    // Replaying the same boundaries must not duplicate rows (INSERT OR IGNORE
    // plus the delivery unique key) or bump the task rev.
    const revAfterFirst = task["rev"];
    const replay = enqueueDueWork(database.sqlite, { now });
    expect(replay.deliveriesInserted).toBe(0);
    expect(replay.missedInserted).toBe(0);
    expect(getTask(database, taskId)["rev"]).toBe(revAfterFirst);
    expect(getTask(database, taskId)["missed_count"]).toBe(10);
  });

  it("bounds catch-up at the tick instant inclusive and keeps the boundary pinned", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Window edge",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-10-31T12:00:00",
      nextOccurrenceAt: "2026-10-31T12:00:00.000Z",
      nextOccurrenceLocal: "2026-10-31T12:00:00",
    });

    // The 2026-11-02 occurrence lands exactly on the tick instant: the
    // bounded (upTo = tick) generation must include it, must not count any
    // future occurrence, and must leave the schedule-mode boundary pinned.
    const result = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });

    expect(result.missedInserted).toBe(3);
    expect(result.digests).toBe(1);
    expect(result.deliveriesInserted).toBe(1);
    expect(count(database, "deliveries")).toBe(1);
    const task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-10-31T12:00:00.000Z");
    expect(task["missed_count"]).toBe(3);
  });

  it("sends one reminder for a lone overdue occurrence and keeps the boundary", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Late single",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T11:00:00",
      nextOccurrenceAt: "2026-11-02T11:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T11:00:00",
    });

    const now = new Date("2026-11-02T12:00:00.000Z");
    const result = enqueueDueWork(database.sqlite, { now });

    // A lone late occurrence is not a downtime catch-up: send a reminder, not
    // a digest, and do not record it as missed while it is still open.
    expect(result.deliveriesInserted).toBe(1);
    expect(result.digests).toBe(0);
    expect(result.missedInserted).toBe(0);
    const delivery = database.sqlite
      .prepare("SELECT kind FROM deliveries WHERE task_id = ?")
      .get(taskId) as { kind: string };
    expect(delivery.kind).toBe("reminder");
    expect(count(database, "task_completions")).toBe(0);
    expect(getTask(database, taskId)["next_occurrence_at"]).toBe(
      "2026-11-02T11:00:00.000Z",
    );

    // Crossing the old 30-minute lateness threshold is still the same
    // occurrence: the unique delivery key keeps the repeat tick a no-op.
    const repeat = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:31:00.000Z"),
    });
    expect(repeat.deliveriesInserted).toBe(0);
    expect(repeat.digests).toBe(0);
    expect(count(database, "deliveries")).toBe(1);
  });

  it("does not bump rev when a due-soon one-off reminder is enqueued", () => {
    const database = setup();
    insertSubscription(database);
    // Mirrors an API-created timed task: deriveReminder arms
    // remind_at = dueAt at rev 1, and a client may queue offline ops
    // against that rev before the next tick fires the reminder.
    const taskId = insertTask(database, {
      title: "Due soon",
      dueAt: "2026-11-02T09:00:00.000Z",
      remindAt: "2026-11-02T09:00:00.000Z",
    });
    const before = getTask(database, taskId);
    expect(before["rev"]).toBe(1);

    const result = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });

    expect(result.deliveriesInserted).toBe(1);
    expect(
      count(database, "deliveries", "WHERE task_id = ?", taskId),
    ).toBe(1);
    expect(
      count(
        database,
        "activity",
        "WHERE entity_id = ? AND action = 'reminder.enqueued'",
        taskId,
      ),
    ).toBe(1);
    const after = getTask(database, taskId);
    // Pure system activity: rev/ETag stable for offline clients...
    expect(after["rev"]).toBe(before["rev"]);
    // ...while the consumption bookkeeping still happens.
    expect(after["remind_at"]).toBeNull();
    expect(after["occurrence_seq"]).toBe(1);
    // The activity row must not claim a revision the task never took.
    const activityRow = database.sqlite
      .prepare(
        "SELECT after_json FROM activity WHERE entity_id = ? AND action = 'reminder.enqueued'",
      )
      .get(taskId) as { after_json: string };
    expect(JSON.parse(activityRow.after_json)["rev"]).toBe(after["rev"]);
  });

  it("does not bump rev when an armless recurring remind_at fires", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Armless series",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T09:00:00",
      nextOccurrenceAt: null,
      remindAt: "2026-11-02T09:00:00.000Z",
      timezone: "UTC",
    });
    const before = getTask(database, taskId);

    const result = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });

    expect(result.deliveriesInserted).toBe(1);
    const after = getTask(database, taskId);
    expect(after["rev"]).toBe(before["rev"]);
    expect(after["remind_at"]).toBeNull();
  });

  it("fires remind_at for a future occurrence without advancing it early", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Reminder offset",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-03T09:00:00",
      nextOccurrenceAt: "2026-11-03T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-03T09:00:00",
      remindAt: "2026-11-02T12:00:00.000Z",
    });

    const first = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });
    expect(first.deliveriesInserted).toBe(1);
    let task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-11-03T09:00:00.000Z");
    // Intent stays armed so a later completion can re-arm the offset for the
    // next occurrence. The delivery unique key, not a cleared remind_at, is
    // what prevents a repeat push.
    expect(task["remind_at"]).toBe("2026-11-02T12:00:00.000Z");
    expect(task["occurrence_seq"]).toBe(0);

    // A repeat tick between the reminder and the boundary is inert: no delivery
    // and no rev churn.
    const revAfterFirst = task["rev"];
    const repeat = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:15:00.000Z"),
    });
    expect(repeat.deliveriesInserted).toBe(0);
    expect(getTask(database, taskId)["rev"]).toBe(revAfterFirst);

    // When the occurrence catches up, the same occurrence key means no second
    // push and the open routine keeps its boundary.
    const second = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T09:00:00.000Z"),
    });
    expect(second.deliveriesInserted).toBe(0);
    task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-11-03T09:00:00.000Z");
    expect(task["occurrence_seq"]).toBe(0);
  });

  it("re-arms the reminder offset when an exception resolves the boundary", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Offset survives exception advance",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-01T09:00:00",
      nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T09:00:00",
      remindAt: null,
      remindOffsetMinutes: -10,
    });
    database.sqlite
      .prepare(
        `INSERT INTO task_recurrence_exceptions
           (id, task_id, user_id, recurrence_id, caldav_href, patch_json,
            status, completed_at, ical_extra_json, rev, created_at,
            updated_at, deleted_at)
         VALUES ('exc-offset', ?, ?, '2026-11-02T09:00:00.000Z', 'exc.ics', '{}',
                 'done', '2026-11-02T09:05:00.000Z', NULL, 1, ?, ?, NULL)`,
      )
      .run(
        taskId,
        USER_ID,
        "2026-11-02T09:05:00.000Z",
        "2026-11-02T09:05:00.000Z",
      );

    const result = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });

    expect(result.deliveriesInserted).toBe(0);
    const task = getTask(database, taskId);
    // The resolved occurrence is consumed and the -10 minute offset is
    // re-armed for the next boundary instead of being silently lost.
    expect(task["next_occurrence_at"]).toBe("2026-11-03T09:00:00.000Z");
    expect(task["remind_at"]).toBe("2026-11-03T08:50:00.000Z");
  });

  it("completion mode never advances and never writes missed rows", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Water plants",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-10-24T09:00:00",
      nextOccurrenceAt: "2026-10-24T09:00:00.000Z",
      nextOccurrenceLocal: "2026-10-24T09:00:00",
      recurrenceMode: "completion",
    });
    const now = new Date("2026-11-02T12:00:00.000Z");

    const first = enqueueDueWork(database.sqlite, { now });
    const second = enqueueDueWork(database.sqlite, { now });

    expect(first.deliveriesInserted).toBe(1);
    expect(first.missedInserted).toBe(0);
    expect(second.deliveriesInserted).toBe(0);
    expect(count(database, "task_completions")).toBe(0);
    const task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-10-24T09:00:00.000Z");
    expect(task["occurrence_seq"]).toBe(0);
  });

  it("completion mode consumes a completed RECURRENCE-ID exception and delivers the next occurrence", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Completion exception",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T09:00:00",
      nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T09:00:00",
      recurrenceMode: "completion",
      timezone: "UTC",
    });
    database.sqlite
      .prepare(
        `INSERT INTO task_recurrence_exceptions
           (id, task_id, user_id, recurrence_id, caldav_href, patch_json,
            status, completed_at, ical_extra_json, rev, created_at,
            updated_at, deleted_at)
         VALUES ('exc-completion-done', ?, ?, '2026-11-02T09:00:00.000Z',
                 'exc-completion-done.ics', '{}', 'done',
                 '2026-11-02T09:05:00.000Z', NULL, 1, ?, ?, NULL)`,
      )
      .run(
        taskId,
        USER_ID,
        "2026-11-02T09:05:00.000Z",
        "2026-11-02T09:05:00.000Z",
      );

    const first = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });
    expect(first.deliveriesInserted).toBe(0);
    let task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-11-03T09:00:00.000Z");
    expect(task["next_occurrence_local"]).toBe("2026-11-03T09:00:00");
    expect(task["occurrence_seq"]).toBe(1);
    expect(task["series_ended_at"]).toBeNull();
    expect(
      count(
        database,
        "task_completions",
        "WHERE task_id = ? AND status = 'completed'",
        taskId,
      ),
    ).toBe(1);

    // The next occurrence is now reachable and delivers normally.
    const second = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T09:01:00.000Z"),
    });
    expect(second.deliveriesInserted).toBe(1);
    const delivery = database.sqlite
      .prepare(
        "SELECT occurrence_key, status FROM deliveries WHERE task_id = ?",
      )
      .get(taskId) as { occurrence_key: string; status: string };
    expect(delivery).toEqual({
      occurrence_key: "2026-11-03T09:00:00.000Z",
      status: "pending",
    });
    task = getTask(database, taskId);
    // Completion mode still pins the delivered occurrence until completion.
    expect(task["next_occurrence_at"]).toBe("2026-11-03T09:00:00.000Z");
    expect(task["occurrence_seq"]).toBe(1);
  });

  it("completion mode consumes a cancelled EXDATE exception and advances to the next occurrence", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Completion EXDATE",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T09:00:00",
      nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T09:00:00",
      recurrenceMode: "completion",
      timezone: "UTC",
    });
    database.sqlite
      .prepare(
        `INSERT INTO task_recurrence_exceptions
           (id, task_id, user_id, recurrence_id, caldav_href, patch_json,
            status, completed_at, ical_extra_json, rev, created_at,
            updated_at, deleted_at)
         VALUES ('exc-completion-exdate', ?, ?, '2026-11-02T09:00:00.000Z',
                 'exc-completion-exdate.ics', '{}', 'cancelled', NULL, NULL, 1, ?, ?, NULL)`,
      )
      .run(
        taskId,
        USER_ID,
        "2026-11-01T00:00:00.000Z",
        "2026-11-01T00:00:00.000Z",
      );

    const first = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });
    expect(first.deliveriesInserted).toBe(0);
    let task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-11-03T09:00:00.000Z");
    expect(task["occurrence_seq"]).toBe(1);
    expect(
      count(
        database,
        "task_completions",
        "WHERE task_id = ? AND occurrence_key = '2026-11-02T09:00:00.000Z' AND status = 'skipped'",
        taskId,
      ),
    ).toBe(1);

    const second = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T09:01:00.000Z"),
    });
    expect(second.deliveriesInserted).toBe(1);
    const delivery = database.sqlite
      .prepare(
        "SELECT occurrence_key FROM deliveries WHERE task_id = ?",
      )
      .get(taskId) as { occurrence_key: string };
    expect(delivery.occurrence_key).toBe("2026-11-03T09:00:00.000Z");
    task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-11-03T09:00:00.000Z");
  });

  it("completion mode consumes the resolved prefix and delivers a later already-due occurrence", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Completion catch-up",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T09:00:00",
      nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T09:00:00",
      recurrenceMode: "completion",
      timezone: "UTC",
    });
    database.sqlite
      .prepare(
        `INSERT INTO task_recurrence_exceptions
           (id, task_id, user_id, recurrence_id, caldav_href, patch_json,
            status, completed_at, ical_extra_json, rev, created_at,
            updated_at, deleted_at)
         VALUES ('exc-completion-prefix', ?, ?, '2026-11-02T09:00:00.000Z',
                 'exc-completion-prefix.ics', '{}', 'done',
                 '2026-11-02T09:05:00.000Z', NULL, 1, ?, ?, NULL)`,
      )
      .run(
        taskId,
        USER_ID,
        "2026-11-02T09:05:00.000Z",
        "2026-11-02T09:05:00.000Z",
      );

    const result = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-04T12:00:00.000Z"),
    });
    expect(result.deliveriesInserted).toBe(1);
    const delivery = database.sqlite
      .prepare(
        "SELECT occurrence_key FROM deliveries WHERE task_id = ?",
      )
      .get(taskId) as { occurrence_key: string };
    expect(delivery.occurrence_key).toBe("2026-11-03T09:00:00.000Z");
    const task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-11-03T09:00:00.000Z");
    expect(task["occurrence_seq"]).toBe(1);
  });

  it("keeps an uncompleted routine on its occurrence boundary across ticks", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Meditate",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T09:00:00",
      nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T09:00:00",
    });
    const revBeforeFirst = getTask(database, taskId)["rev"];

    const first = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T09:01:00.000Z"),
    });
    expect(first.deliveriesInserted).toBe(1);
    let task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-11-02T09:00:00.000Z");
    expect(task["next_occurrence_local"]).toBe("2026-11-02T09:00:00");
    expect(task["occurrence_seq"]).toBe(0);
    expect(task["missed_count"]).toBe(0);
    expect(task["status"]).toBe("open");
    // A lone schedule-mode reminder is pure enqueue: no rev bump.
    expect(task["rev"]).toBe(revBeforeFirst);
    expect(count(database, "deliveries")).toBe(1);
    expect(count(database, "task_completions")).toBe(0);

    // A repeat tick, and a later tick past the old lateness threshold, are the
    // same occurrence: the unique delivery key keeps them inert.
    const revAfterFirst = task["rev"];
    for (const now of [
      "2026-11-02T09:16:00.000Z",
      "2026-11-02T10:00:00.000Z",
    ]) {
      const repeat = enqueueDueWork(database.sqlite, { now: new Date(now) });
      expect(repeat.deliveriesInserted).toBe(0);
      expect(repeat.digests).toBe(0);
      expect(repeat.missedInserted).toBe(0);
    }
    task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-11-02T09:00:00.000Z");
    expect(task["status"]).toBe("open");
    expect(task["rev"]).toBe(revAfterFirst);
    expect(count(database, "deliveries")).toBe(1);
    expect(count(database, "task_completions")).toBe(0);
  });

  it("retires a poisoned recurrence series after one scheduler.error", () => {
    const database = setup();
    insertSubscription(database);
    const poisonedId = insertTask(database, {
      title: "Poisoned series",
      // Legacy/imported garbage that predates write-time RRULE validation:
      // recurrenceInputFor builds an input, then generateOccurrences throws.
      rrule: "not-a-rule",
      dtstartLocal: "2026-11-02T09:00:00",
      nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T09:00:00",
      timezone: "UTC",
    });
    const healthyId = insertTask(database, {
      title: "Healthy one-off",
      dueAt: "2026-11-02T09:00:00.000Z",
      timezone: "UTC",
    });
    const poisonedRevBefore = getTask(database, poisonedId)["rev"];
    const healthyRevBefore = getTask(database, healthyId)["rev"];

    const now = new Date("2026-11-02T12:00:00.000Z");
    const first = enqueueDueWork(database.sqlite, { now });
    expect(first.errors).toBe(0);
    // The stored boundary is delivered once, mirroring the !input path.
    expect(first.deliveriesInserted).toBe(2);
    expect(
      count(database, "deliveries", "WHERE task_id = ?", poisonedId),
    ).toBe(1);
    expect(
      count(database, "deliveries", "WHERE task_id = ?", healthyId),
    ).toBe(1);

    const poisoned = getTask(database, poisonedId);
    expect(poisoned["next_occurrence_at"]).toBeNull();
    expect(poisoned["next_occurrence_local"]).toBeNull();
    expect(poisoned["series_ended_at"]).toBe("2026-11-02T12:00:00.000Z");
    // Series retirement is field-changing: rev bumps exactly once...
    expect(poisoned["rev"]).toBe((poisonedRevBefore as number) + 1);
    // ...while the healthy one-off in the same tick was pure enqueue.
    expect(getTask(database, healthyId)["rev"]).toBe(healthyRevBefore);
    expect(
      count(
        database,
        "activity",
        "WHERE action = 'scheduler.error' AND entity_id = ?",
        poisonedId,
      ),
    ).toBe(1);

    // Second tick: the retired series is no longer selected, so no new
    // error (and no repeat healthy delivery) is written.
    const second = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:15.000Z"),
    });
    expect(second.errors).toBe(0);
    expect(second.deliveriesInserted).toBe(0);
    expect(
      count(
        database,
        "activity",
        "WHERE action = 'scheduler.error' AND entity_id = ?",
        poisonedId,
      ),
    ).toBe(1);
    const retired = getTask(database, poisonedId);
    expect(retired["series_ended_at"]).toBe("2026-11-02T12:00:00.000Z");
  });

  it("retires a recurring task with no usable dtstart (existing !input path)", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Armless series",
      rrule: "FREQ=DAILY",
      dtstartLocal: null,
      nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T09:00:00",
      timezone: "UTC",
    });

    const result = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });
    expect(result.deliveriesInserted).toBe(1);
    const task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBeNull();
    expect(task["series_ended_at"]).toBe("2026-11-02T12:00:00.000Z");
    expect(
      count(
        database,
        "activity",
        "WHERE action = 'scheduler.error' AND entity_id = ?",
        taskId,
      ),
    ).toBe(1);
  });

  it("does not retire a healthy series on transient infra errors; scheduler.error dedupes hourly", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Healthy series",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T09:00:00",
      nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T09:00:00",
      timezone: "UTC",
    });
    // Stand-in for a transient SQLITE_* failure (e.g. SQLITE_BUSY): the
    // delivery insert throws a generic sqlite error every tick. That class
    // must never retire the series, but its error log is deduped.
    database.sqlite.prepare("DROP TABLE deliveries").run();
    const errorsFor = () =>
      count(
        database,
        "activity",
        "WHERE action = 'scheduler.error' AND entity_id = ?",
        taskId,
      );

    const first = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });
    expect(first.errors).toBe(1);
    expect(first.activities).toBe(1);
    expect(errorsFor()).toBe(1);
    let task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-11-02T09:00:00.000Z");
    expect(task["series_ended_at"]).toBeNull();

    // Within the hour the failure is still counted but not re-logged.
    const second = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:15.000Z"),
    });
    expect(second.errors).toBe(1);
    expect(second.activities).toBe(0);
    expect(errorsFor()).toBe(1);
    task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-11-02T09:00:00.000Z");
    expect(task["series_ended_at"]).toBeNull();

    // After the dedupe window the same transient failure logs again.
    const third = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T13:01:00.000Z"),
    });
    expect(third.errors).toBe(1);
    expect(errorsFor()).toBe(2);
    expect(getTask(database, taskId)["series_ended_at"]).toBeNull();
  });

  it("retires a poisoned series from the snooze advance and still delivers the snooze", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Poisoned snooze",
      rrule: "not-a-rule",
      dtstartLocal: "2026-11-02T09:00:00",
      nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T09:00:00",
      snoozedUntil: "2026-11-02T11:00:00.000Z",
      timezone: "UTC",
    });

    // Tick 1: snooze advance generation throws RangeError -> the enqueue
    // catch retires the series fields and logs one scheduler.error. The
    // snooze itself stays armed (its savepoint rolled back).
    const first = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });
    expect(first.errors).toBe(1);
    expect(first.deliveriesInserted).toBe(0);
    let task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBeNull();
    expect(task["next_occurrence_local"]).toBeNull();
    expect(task["series_ended_at"]).toBe("2026-11-02T12:00:00.000Z");
    expect(task["snoozed_until"]).toBe("2026-11-02T11:00:00.000Z");
    expect(
      count(
        database,
        "activity",
        "WHERE action = 'scheduler.error' AND entity_id = ?",
        taskId,
      ),
    ).toBe(1);

    // Tick 2: with no stale boundary the snooze delivers normally and no
    // second error is logged.
    const second = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:15.000Z"),
    });
    expect(second.errors).toBe(0);
    expect(second.deliveriesInserted).toBe(1);
    task = getTask(database, taskId);
    expect(task["snoozed_until"]).toBeNull();
    expect(
      count(
        database,
        "activity",
        "WHERE action = 'scheduler.error' AND entity_id = ?",
        taskId,
      ),
    ).toBe(1);
    const snoozeDelivery = database.sqlite
      .prepare(
        "SELECT occurrence_key FROM deliveries WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(taskId) as { occurrence_key: string };
    expect(snoozeDelivery.occurrence_key).toBe(
      "snooze:2026-11-02T11:00:00.000Z",
    );
  });

  it("holds non-urgent reminders through quiet hours and lets urgent ones through", () => {
    const database = setup();
    insertSubscription(database);
    database.sqlite
      .prepare(
        `INSERT INTO settings (key, value, updated_at)
         VALUES ('quietHours', ?, ?)`,
      )
      .run(
        JSON.stringify({ enabled: true, start: "22:00", end: "07:00" }),
        "2026-01-01T00:00:00.000Z",
      );

    const quiet = readQuietHours(database.sqlite);
    expect(quiet).toEqual({ enabled: true, start: "22:00:00", end: "07:00:00" });

    const quietTask = insertTask(database, {
      title: "Quiet task",
      priority: 1,
      nextOccurrenceAt: "2026-11-02T23:30:00.000Z",
      nextOccurrenceLocal: "2026-11-02T23:30:00",
    });
    const urgentTask = insertTask(database, {
      title: "Urgent task",
      priority: 3,
      nextOccurrenceAt: "2026-11-02T23:30:00.000Z",
      nextOccurrenceLocal: "2026-11-02T23:30:00",
    });

    const now = new Date("2026-11-02T23:30:00.000Z");
    enqueueDueWork(database.sqlite, { now });

    const quietDelivery = database.sqlite
      .prepare("SELECT next_attempt_at FROM deliveries WHERE task_id = ?")
      .get(quietTask) as { next_attempt_at: string };
    const urgentDelivery = database.sqlite
      .prepare("SELECT next_attempt_at FROM deliveries WHERE task_id = ?")
      .get(urgentTask) as { next_attempt_at: string };

    expect(quietDelivery.next_attempt_at).toBe("2026-11-03T07:00:00.000Z");
    expect(urgentDelivery.next_attempt_at).toBe("2026-11-02T23:30:00.000Z");
    expect(
      Number(quietHoursEnd(now, "UTC", quiet!).getTime()),
    ).toBe(Date.parse("2026-11-03T07:00:00.000Z"));
  });

  it("delivers a shared all-day reminder at each recipient's local 09:00", () => {
    const database = setup();
    const memberId = "01900000-0000-7000-8000-000000000002";
    const memberSubId = "01900000-0000-7000-8000-0000000000bb";
    const listId = "01900000-0000-7000-8000-0000000000cc";
    const now = "2026-01-01T00:00:00.000Z";
    database.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, timezone, created_at, updated_at)
         VALUES (?, 'member', 'not-a-real-hash', 'Pacific/Auckland', ?, ?)`,
      )
      .run(memberId, now, now);
    insertSubscription(database);
    insertSubscription(database, {
      id: memberSubId,
      userId: memberId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-endpoint",
    });
    database.sqlite
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Shared all-day', 'V00000000000000', 0, 1, ?, ?)`,
      )
      .run(listId, USER_ID, now, now);
    database.sqlite
      .prepare(
        `INSERT INTO list_members (list_id, user_id, role, created_at)
         VALUES (?, ?, 'member', ?)`,
      )
      .run(listId, memberId, now);

    const taskId = insertTask(database, {
      title: "Shared birthday",
      listId,
      allDay: true,
      dueDate: "2026-11-03",
      timezone: null,
    });

    // 09:30 on 3 Nov in Auckland (UTC+13) is 20:30 on 2 Nov in UTC.
    enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T20:30:00.000Z"),
    });
    let rows = database.sqlite
      .prepare(
        "SELECT subscription_id, status, next_attempt_at FROM deliveries WHERE task_id = ? ORDER BY created_at",
      )
      .all(taskId) as Array<{
      subscription_id: string;
      status: string;
      next_attempt_at: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.subscription_id).toBe(memberSubId);
    expect(rows[0]!.status).toBe("pending");
    expect(rows[0]!.next_attempt_at).toBe("2026-11-02T20:30:00.000Z");

    // The owner's 09:00 UTC arrives later; the member row is not duplicated.
    enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T09:00:00.000Z"),
    });
    rows = database.sqlite
      .prepare(
        "SELECT subscription_id, status, next_attempt_at FROM deliveries WHERE task_id = ? ORDER BY created_at",
      )
      .all(taskId) as typeof rows;
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.subscription_id).sort()).toEqual(
      [SUB_ID, memberSubId].sort(),
    );
    expect(
      rows.find((row) => row.subscription_id === SUB_ID)!.next_attempt_at,
    ).toBe("2026-11-03T09:00:00.000Z");
  });

  it("steps occurrence_seq once without bumping rev for a shared all-day occurrence across recipient ticks", () => {
    const database = setup();
    const now = "2026-01-01T00:00:00.000Z";
    const listId = "01900000-0000-7000-8000-0000000000cc";
    // Four recipients whose local 09:00 on 2026-11-03 arrives in four
    // separate ticks: Auckland (20:00Z Nov 2), Sydney (22:00Z Nov 2),
    // Tokyo (00:00Z Nov 3), owner UTC (09:00Z Nov 3).
    const members = [
      {
        userId: "01900000-0000-7000-8000-000000000002",
        subId: "01900000-0000-7000-8000-0000000000bb",
        timezone: "Pacific/Auckland",
        tick: "2026-11-02T20:00:00.000Z",
      },
      {
        userId: "01900000-0000-7000-8000-000000000004",
        subId: "01900000-0000-7000-8000-0000000000dd",
        timezone: "Australia/Sydney",
        tick: "2026-11-02T22:00:00.000Z",
      },
      {
        userId: "01900000-0000-7000-8000-000000000005",
        subId: "01900000-0000-7000-8000-0000000000ee",
        timezone: "Asia/Tokyo",
        tick: "2026-11-03T00:00:00.000Z",
      },
    ];
    for (const member of members) {
      database.sqlite
        .prepare(
          `INSERT INTO users (id, username, password_hash, timezone, created_at, updated_at)
           VALUES (?, ?, 'not-a-real-hash', ?, ?, ?)`,
        )
        .run(member.userId, `member-${member.timezone}`, member.timezone, now, now);
      insertSubscription(database, {
        id: member.subId,
        userId: member.userId,
        endpoint: `https://fcm.googleapis.com/fcm/send/${member.subId}`,
      });
    }
    insertSubscription(database);
    database.sqlite
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Shared all-day 4', 'V00000000000000', 0, 1, ?, ?)`,
      )
      .run(listId, USER_ID, now, now);
    const insertMember = database.sqlite.prepare(
      `INSERT INTO list_members (list_id, user_id, role, created_at)
       VALUES (?, ?, 'member', ?)`,
    );
    for (const member of members) insertMember.run(listId, member.userId, now);

    const taskId = insertTask(database, {
      title: "Shared birthday 4-way",
      listId,
      allDay: true,
      dueDate: "2026-11-03",
      timezone: null,
    });
    const before = getTask(database, taskId);
    const initialSeq = before["occurrence_seq"] as number;
    const initialRev = before["rev"] as number;
    const deliveryCount = () =>
      (
        database.sqlite
          .prepare("SELECT COUNT(*) AS n FROM deliveries WHERE task_id = ?")
          .get(taskId) as { n: number }
      ).n;
    const seqRev = () => {
      const task = getTask(database, taskId);
      return [task["occurrence_seq"] as number, task["rev"] as number];
    };

    const ticks = [...members.map((m) => m.tick), "2026-11-03T09:00:00.000Z"];
    ticks.forEach((tick, index) => {
      enqueueDueWork(database.sqlite, { now: new Date(tick) });
      // Seq steps once, on the first tick that inserted a row; rev never
      // moves — every tick is pure enqueue for this occurrence.
      expect(seqRev()).toEqual([initialSeq + 1, initialRev]);
      expect(deliveryCount()).toBe(index + 1);
    });

    const rows = database.sqlite
      .prepare(
        "SELECT subscription_id FROM deliveries WHERE task_id = ? ORDER BY subscription_id",
      )
      .all(taskId) as Array<{ subscription_id: string }>;
    expect(rows.map((row) => row.subscription_id)).toEqual(
      [SUB_ID, ...members.map((m) => m.subId)].sort(),
    );
  });

  it("still delivers shared all-day recipients after an armed owner reminder is consumed", () => {
    const database = setup();
    const memberId = "01900000-0000-7000-8000-000000000002";
    const memberSubId = "01900000-0000-7000-8000-0000000000bb";
    const listId = "01900000-0000-7000-8000-0000000000cc";
    const now = "2026-01-01T00:00:00.000Z";
    database.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, timezone, created_at, updated_at)
         VALUES (?, 'member', 'not-a-real-hash', 'America/Los_Angeles', ?, ?)`,
      )
      .run(memberId, now, now);
    insertSubscription(database);
    insertSubscription(database, {
      id: memberSubId,
      userId: memberId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-la-endpoint",
    });
    database.sqlite
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Shared all-day armed', 'V00000000000000', 0, 1, ?, ?)`,
      )
      .run(listId, USER_ID, now, now);
    database.sqlite
      .prepare(
        `INSERT INTO list_members (list_id, user_id, role, created_at)
         VALUES (?, ?, 'member', ?)`,
      )
      .run(listId, memberId, now);

    const taskId = insertTask(database, {
      title: "Shared birthday armed",
      listId,
      allDay: true,
      dueDate: "2026-11-03",
      timezone: null,
      remindAt: "2026-11-03T09:00:00.000Z",
    });

    // Owner UTC 09:00 fires the armed owner reminder; clearing remind_at must
    // not prevent the Los Angeles member's local 09:00 (17:00Z) delivery.
    const ownerTick = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T09:00:00.000Z"),
    });
    expect(ownerTick.deliveriesInserted).toBe(1);
    expect(getTask(database, taskId)["remind_at"]).toBeNull();

    const memberTick = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T17:00:00.000Z"),
    });
    expect(memberTick.deliveriesInserted).toBe(1);
    const rows = database.sqlite
      .prepare(
        "SELECT subscription_id, next_attempt_at FROM deliveries WHERE task_id = ? ORDER BY subscription_id",
      )
      .all(taskId) as Array<{
      subscription_id: string;
      next_attempt_at: string;
    }>;
    expect(rows.map((row) => row.subscription_id)).toEqual(
      [SUB_ID, memberSubId].sort(),
    );
    expect(
      rows.find((row) => row.subscription_id === memberSubId)!
        .next_attempt_at,
    ).toBe("2026-11-03T17:00:00.000Z");
  });

  it("does not duplicate an all-day due-date fallback after a snooze expires", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "All-day snoozed one-off",
      allDay: true,
      dueDate: "2026-11-02",
      timezone: "UTC",
      snoozedUntil: "2026-11-02T20:00:00.000Z",
    });
    const snoozeTick = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T20:00:00.000Z"),
    });
    expect(snoozeTick.deliveriesInserted).toBe(1);
    expect(getTask(database, taskId)["snoozed_until"]).toBeNull();
    const afterSnooze = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T20:00:15.000Z"),
    });
    expect(afterSnooze.deliveriesInserted).toBe(0);
    const rows = database.sqlite
      .prepare("SELECT occurrence_key FROM deliveries WHERE task_id = ?")
      .all(taskId) as Array<{ occurrence_key: string }>;
    expect(rows.map((row) => row.occurrence_key)).toEqual([
      "snooze:2026-11-02T20:00:00.000Z",
    ]);
  });

  it("evaluates quiet hours in each recipient's timezone", () => {
    const database = setup();
    const memberId = "01900000-0000-7000-8000-000000000003";
    const memberSubId = "01900000-0000-7000-8000-0000000000dd";
    const listId = "01900000-0000-7000-8000-0000000000ee";
    const now = "2026-01-01T00:00:00.000Z";
    database.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, timezone, created_at, updated_at)
         VALUES (?, 'member-quiet', 'not-a-real-hash', 'Pacific/Auckland', ?, ?)`,
      )
      .run(memberId, now, now);
    insertSubscription(database);
    insertSubscription(database, {
      id: memberSubId,
      userId: memberId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-quiet-endpoint",
    });
    database.sqlite
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Shared quiet', 'V00000000000000', 0, 1, ?, ?)`,
      )
      .run(listId, USER_ID, now, now);
    database.sqlite
      .prepare(
        `INSERT INTO list_members (list_id, user_id, role, created_at)
         VALUES (?, ?, 'member', ?)`,
      )
      .run(listId, memberId, now);
    database.sqlite
      .prepare(
        `INSERT INTO settings (key, value, updated_at)
         VALUES ('quietHours', ?, ?)`,
      )
      .run(
        JSON.stringify({ enabled: true, start: "22:00", end: "07:00" }),
        now,
      );

    const taskId = insertTask(database, {
      title: "Shared timed reminder",
      listId,
      priority: 1,
      nextOccurrenceAt: "2026-11-02T23:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T23:00:00",
    });

    // 23:00 UTC is inside the owner's quiet window; Auckland is at noon the
    // next day, so the member's reminder is not held.
    enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T23:00:00.000Z"),
    });
    const rows = database.sqlite
      .prepare(
        "SELECT subscription_id, next_attempt_at FROM deliveries WHERE task_id = ?",
      )
      .all(taskId) as Array<{
      subscription_id: string;
      next_attempt_at: string;
    }>;
    expect(rows).toHaveLength(2);
    expect(
      rows.find((row) => row.subscription_id === SUB_ID)!.next_attempt_at,
    ).toBe("2026-11-03T07:00:00.000Z");
    expect(
      rows.find((row) => row.subscription_id === memberSubId)!.next_attempt_at,
    ).toBe("2026-11-02T23:00:00.000Z");
  });

  it("prunes the CalDAV journal on the tick once it exceeds the cap", async () => {
    const database = setup();
    const insert = database.sqlite.prepare(
      `INSERT INTO caldav_changes
         (collection, user_id, task_id, href, change_type, changed_at)
       VALUES ('inbox', ?, 'task-a', ?, 'update', ?)`,
    );
    const bulk = database.sqlite.transaction(() => {
      for (let index = 0; index < 50_100; index += 1) {
        insert.run(USER_ID, `journal-${index}.ics`, "2026-01-01T00:00:00.000Z");
      }
    });
    bulk();

    await runSchedulerTick(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
      send: false,
      skipLease: false,
      owner: "journal-prune-test",
    });
    expect(
      (
        database.sqlite
          .prepare("SELECT COUNT(*) AS n FROM caldav_changes")
          .get() as { n: number }
      ).n,
    ).toBe(40_000);
  });

  it("resolves quiet-hour end across DST gaps and folds", () => {
    const quiet = { enabled: true, start: "22:00:00", end: "02:30:00" };
    // 01:00 EST on spring-forward day; 02:30 does not exist -> 03:30 EDT.
    expect(
      quietHoursEnd(
        new Date("2026-03-08T06:00:00.000Z"),
        "America/New_York",
        quiet,
      ).toISOString(),
    ).toBe("2026-03-08T07:30:00.000Z");

    const foldQuiet = {
      enabled: true,
      start: "22:00:00",
      end: "01:30:00",
    };
    // 00:00 EDT on fall-back day; 01:30 is ambiguous -> first occurrence.
    expect(
      quietHoursEnd(
        new Date("2026-11-01T04:00:00.000Z"),
        "America/New_York",
        foldQuiet,
      ).toISOString(),
    ).toBe("2026-11-01T05:30:00.000Z");

    // 06:15Z is 01:15 EST, the second repeated hour. The earlier-fold 01:30
    // (05:30Z) is already behind now, so the end still ahead is the later
    // fold 01:30 EST (06:30Z), not tomorrow's end.
    expect(
      quietHoursEnd(
        new Date("2026-11-01T06:15:00.000Z"),
        "America/New_York",
        foldQuiet,
      ).toISOString(),
    ).toBe("2026-11-01T06:30:00.000Z");
    // After the later fold has also passed, advance to the next day's end.
    expect(
      quietHoursEnd(
        new Date("2026-11-01T06:31:00.000Z"),
        "America/New_York",
        foldQuiet,
      ).toISOString(),
    ).toBe("2026-11-02T06:30:00.000Z");
  });

  it("treats spring-forward shifted quiet boundaries consistently with quietHoursEnd", () => {
    const quiet = { enabled: true, start: "22:00:00", end: "02:30:00" };
    // 03:15 EDT is inside the gap-shifted 22:00–03:30 window.
    expect(
      isQuietHoursAt(
        new Date("2026-03-08T07:15:00.000Z"),
        "America/New_York",
        quiet,
      ),
    ).toBe(true);
    expect(
      quietHoursEnd(
        new Date("2026-03-08T07:15:00.000Z"),
        "America/New_York",
        quiet,
      ).toISOString(),
    ).toBe("2026-03-08T07:30:00.000Z");
    expect(
      isQuietHoursAt(
        new Date("2026-03-08T07:30:00.000Z"),
        "America/New_York",
        quiet,
      ),
    ).toBe(false);

    // A start wall time inside the gap shifts to 03:30 as well.
    const shiftedStart = {
      enabled: true,
      start: "02:30:00",
      end: "06:00:00",
    };
    expect(
      isQuietHoursAt(
        new Date("2026-03-08T07:15:00.000Z"),
        "America/New_York",
        shiftedStart,
      ),
    ).toBe(false);
    expect(
      isQuietHoursAt(
        new Date("2026-03-08T07:45:00.000Z"),
        "America/New_York",
        shiftedStart,
      ),
    ).toBe(true);
  });

  it("does not invert a non-wrapping window when its start falls in a spring gap", () => {
    const narrow = {
      enabled: true,
      start: "02:30:00",
      end: "03:15:00",
    };
    // 02:30 resolves to 03:30 (after 03:15): the same-day window is empty on
    // the transition day and must not become an almost-24h overnight window.
    expect(
      isQuietHoursAt(
        new Date("2026-03-08T16:00:00.000Z"), // 12:00 EDT
        "America/New_York",
        narrow,
      ),
    ).toBe(false);
    expect(
      isQuietHoursAt(
        new Date("2026-03-08T07:20:00.000Z"), // 03:20 EDT
        "America/New_York",
        narrow,
      ),
    ).toBe(false);
    // A wrapping window whose spring-gap end shifts onto its start becomes
    // contiguous with the prior night's window and covers the day.
    const wrap = {
      enabled: true,
      start: "03:00:00",
      end: "02:00:00",
    };
    expect(
      isQuietHoursAt(
        new Date("2026-03-08T16:00:00.000Z"), // 12:00 EDT
        "America/New_York",
        wrap,
      ),
    ).toBe(true);
  });

  it("keeps a spring-forward 02:30 boundary while recording both misses", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "DST spring",
      timezone: "America/New_York",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-03-07T02:30:00",
      nextOccurrenceAt: "2026-03-07T07:30:00.000Z",
      nextOccurrenceLocal: "2026-03-07T02:30:00",
    });

    const result = enqueueDueWork(database.sqlite, {
      now: new Date("2026-03-08T07:31:00.000Z"),
    });

    expect(result.digests).toBe(1);
    expect(result.missedInserted).toBe(2);
    const task = getTask(database, taskId);
    // The routine keeps its occurrence boundary; the spring-forward gap still
    // resolves the next occurrence at 03:30 EDT.
    expect(task["next_occurrence_at"]).toBe("2026-03-07T07:30:00.000Z");
    expect(task["next_occurrence_local"]).toBe("2026-03-07T02:30:00");
    expect(task["missed_count"]).toBe(2);
    const missed = database.sqlite
      .prepare(
        `SELECT occurrence_key FROM task_completions
          WHERE task_id = ? AND status = 'missed'
          ORDER BY occurrence_key`,
      )
      .all(taskId) as Array<{ occurrence_key: string }>;
    expect(missed.map((row) => row.occurrence_key)).toEqual([
      "2026-03-07T07:30:00.000Z",
      "2026-03-08T07:30:00.000Z",
    ]);
  });

  it("uses the first fold for a fall-back 01:30 occurrence", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "DST fold",
      timezone: "America/New_York",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-10-31T01:30:00",
      nextOccurrenceAt: "2026-10-31T05:30:00.000Z",
      nextOccurrenceLocal: "2026-10-31T01:30:00",
    });

    const result = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-01T05:31:00.000Z"),
    });

    expect(result.missedInserted).toBe(2);
    const task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-10-31T05:30:00.000Z");
    expect(task["next_occurrence_local"]).toBe("2026-10-31T01:30:00");
    expect(task["missed_count"]).toBe(2);
    const missed = database.sqlite
      .prepare(
        `SELECT occurrence_key FROM task_completions
          WHERE task_id = ? AND status = 'missed'
          ORDER BY occurrence_key`,
      )
      .all(taskId) as Array<{ occurrence_key: string }>;
    // Both 01:30 occurrences resolve to the first fold (05:30Z).
    expect(missed.map((row) => row.occurrence_key)).toEqual([
      "2026-10-31T05:30:00.000Z",
      "2026-11-01T05:30:00.000Z",
    ]);
  });
});

describe("scheduler claim / lease", () => {
  it("claims once, keeps the lease through the send window, reclaims after expiry, and rejects the stale token", () => {
    const database = setup();
    const taskId = insertTask(database, { priority: 1 });
    const deliveryId = insertDelivery(database, taskId);
    const base = new Date("2026-11-02T12:00:00.000Z");
    const at = (offsetMs: number) => new Date(base.getTime() + offsetMs);

    const first = claimDeliveries(database.sqlite, { now: base });
    expect(first).toHaveLength(1);
    expect(first[0]!.status).toBe("sending");
    expect(first[0]!.attempts).toBe(1);
    const staleToken = first[0]!.claim_token!;
    expect(staleToken).toBeTruthy();
    // The default horizon comfortably exceeds the worst-case send window
    // (50 claims / 5 workers * 5s timeout = 50s).
    expect(DEFAULT_LEASE_MS).toBeGreaterThan(WORST_CASE_SEND_WINDOW_MS);

    const again = claimDeliveries(database.sqlite, { now: at(10_000) });
    expect(again).toHaveLength(0);

    // 70s is past the old 60s lease and inside the worst-case active send
    // window + bookkeeping; it must not reclaim and duplicate the send.
    const duringSend = claimDeliveries(database.sqlite, {
      now: at(WORST_CASE_SEND_WINDOW_MS + 20_000),
    });
    expect(duringSend).toHaveLength(0);

    const reclaimed = claimDeliveries(database.sqlite, {
      now: at(DEFAULT_LEASE_MS + 1_000),
    });
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]!.attempts).toBe(2);
    expect(reclaimed[0]!.claim_token).not.toBe(staleToken);

    expect(
      markSent(
        database.sqlite,
        deliveryId,
        staleToken,
        at(DEFAULT_LEASE_MS + 2_000),
      ),
    ).toBe(false);
    expect(getDelivery(database, deliveryId)["status"]).toBe("sending");

    expect(
      markSent(
        database.sqlite,
        deliveryId,
        reclaimed[0]!.claim_token!,
        at(DEFAULT_LEASE_MS + 3_000),
      ),
    ).toBe(true);
    expect(getDelivery(database, deliveryId)["status"]).toBe("sent");
  });

  it("leases the single scheduler writer and lets a later owner take over", () => {
    const database = setup();
    const now = new Date("2026-11-02T12:00:00.000Z");
    expect(acquireSchedulerLease(database.sqlite, "a", now, 60_000)).toBe(true);
    expect(acquireSchedulerLease(database.sqlite, "b", now, 60_000)).toBe(false);
    expect(
      acquireSchedulerLease(
        database.sqlite,
        "b",
        new Date("2026-11-02T12:01:01.000Z"),
        60_000,
      ),
    ).toBe(true);
    const state = database.sqlite
      .prepare("SELECT lease_owner FROM scheduler_state WHERE id = 1")
      .get() as { lease_owner: string };
    expect(state.lease_owner).toBe("b");
  });

  it("renews the single scheduler lease only for its current owner", () => {
    const database = setup();
    const base = new Date("2026-11-02T12:00:00.000Z");
    const at = (offsetMs: number) => new Date(base.getTime() + offsetMs);
    expect(acquireSchedulerLease(database.sqlite, "a", base, 60_000)).toBe(true);
    expect(renewSchedulerLease(database.sqlite, "b", at(1_000), 60_000)).toBe(
      false,
    );
    expect(renewSchedulerLease(database.sqlite, "a", at(30_000), 60_000)).toBe(
      true,
    );
    // Renewed to base+90s: the original 60s expiry has passed but takeover
    // must still be refused.
    expect(acquireSchedulerLease(database.sqlite, "b", at(70_000), 60_000)).toBe(
      false,
    );
    expect(
      acquireSchedulerLease(database.sqlite, "b", at(90_001), 60_000),
    ).toBe(true);
    // A previous owner cannot take the lease back by renewing.
    expect(renewSchedulerLease(database.sqlite, "a", at(91_000), 60_000)).toBe(
      false,
    );
    const state = database.sqlite
      .prepare(
        "SELECT lease_owner, lease_until FROM scheduler_state WHERE id = 1",
      )
      .get() as { lease_owner: string; lease_until: string };
    expect(state.lease_owner).toBe("b");
    expect(state.lease_until).toBe("2026-11-02T12:02:30.001Z");
  });

  it("renews delivery claim leases and never refreshes a stale or reclaimed token", () => {
    const database = setup();
    const taskId = insertTask(database, { priority: 1 });
    const deliveryId = insertDelivery(database, taskId);
    const base = new Date("2026-11-02T12:00:00.000Z");
    const at = (offsetMs: number) => new Date(base.getTime() + offsetMs);

    const first = claimDeliveries(database.sqlite, { now: base });
    expect(first).toHaveLength(1);
    const token = first[0]!.claim_token!;
    expect(renewDeliveryClaims(database.sqlite, ["", "not-a-token"], at(1), DEFAULT_LEASE_MS)).toBe(
      0,
    );
    expect(
      renewDeliveryClaims(database.sqlite, [token], at(60_000), DEFAULT_LEASE_MS),
    ).toBe(1);
    const renewedUntil = at(60_000 + DEFAULT_LEASE_MS).toISOString();
    expect(getDelivery(database, deliveryId)["lease_until"]).toBe(renewedUntil);

    // The original lease expired at base+120s; the renewal pushes it to
    // base+180s so a second worker cannot reclaim at 120s+1ms.
    expect(
      claimDeliveries(database.sqlite, {
        now: at(DEFAULT_LEASE_MS + 1),
      }),
    ).toHaveLength(0);
    const reclaimed = claimDeliveries(database.sqlite, {
      now: at(60_000 + DEFAULT_LEASE_MS + 1),
    });
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]!.attempts).toBe(2);
    const newToken = reclaimed[0]!.claim_token!;

    // The old token is no longer current and cannot renew the new claim.
    expect(
      renewDeliveryClaims(database.sqlite, [token], at(181_000), DEFAULT_LEASE_MS),
    ).toBe(0);
    expect(
      renewDeliveryClaims(database.sqlite, [newToken], at(181_000), DEFAULT_LEASE_MS),
    ).toBe(1);
    expect(markSent(database.sqlite, deliveryId, token, at(182_000))).toBe(false);
    expect(markSent(database.sqlite, deliveryId, newToken, at(182_000))).toBe(
      true,
    );
    expect(getDelivery(database, deliveryId)["status"]).toBe("sent");
  });

  it("heartbeats active scheduler and delivery leases during a long send", async () => {
    vi.useFakeTimers();
    try {
      const database = setup();
      insertSubscription(database);
      const taskId = insertTask(database, {
        title: "Long send",
        remindAt: "2026-11-02T11:59:00.000Z",
      });
      const base = new Date("2026-11-02T12:00:00.000Z");
      let releaseSend: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        releaseSend = resolve;
      });
      let sends = 0;
      const tickPromise = runSchedulerTick(database.sqlite, {
        now: base,
        owner: "long-owner",
        leaseMs: 3_000,
        digests: false,
        attachmentSweep: false,
        pushOptions: {
          config: PUSH_CONFIG,
          transport: {
            async send() {
              sends += 1;
              await gate;
              return { statusCode: 201 };
            },
          },
        },
      });
      for (let i = 0; i < 20 && sends === 0; i += 1) {
        await Promise.resolve();
      }
      expect(sends).toBe(1);

      // Advance past the initial 3s lease. Heartbeats at 1s/2s/3s renewed
      // both the scheduler lease and the claimed delivery lease to base+6s.
      await vi.advanceTimersByTimeAsync(3_500);
      const activeBefore = getDelivery(
        database,
        (
          database.sqlite
            .prepare("SELECT id FROM deliveries WHERE task_id = ?")
            .get(taskId) as { id: string }
        ).id,
      );
      expect(activeBefore["status"]).toBe("sending");
      expect(Date.parse(activeBefore["lease_until"] as string)).toBeGreaterThan(
        base.getTime() + 3_500,
      );
      expect(
        acquireSchedulerLease(
          database.sqlite,
          "other-owner",
          new Date(base.getTime() + 3_500),
          3_000,
        ),
      ).toBe(false);
      expect(
        claimDeliveries(database.sqlite, {
          now: new Date(base.getTime() + 3_500),
          leaseMs: 3_000,
        }),
      ).toHaveLength(0);

      releaseSend!();
      const result = await tickPromise;
      expect(result.sent).toBe(1);
      expect(getDelivery(database, activeBefore["id"] as string)["status"]).toBe(
        "sent",
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("push delivery policy", () => {
  function claimedDelivery(database: MorrowDatabase): ClaimedDelivery {
    const taskId = insertTask(database, { priority: 1 });
    insertDelivery(database, taskId);
    const claimed = claimDeliveries(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });
    expect(claimed).toHaveLength(1);
    return claimed[0]!;
  }

  it("410 disables the subscription and dead-letters the delivery", async () => {
    const database = setup();
    insertSubscription(database);
    const delivery = claimedDelivery(database);

    const result = await processDelivery(database.sqlite, delivery, {
      now: new Date("2026-11-02T12:00:01.000Z"),
      config: PUSH_CONFIG,
      transport: failingTransport({ statusCode: 410, message: "Gone" }),
    });

    expect(result.status).toBe("dead");
    expect(getDelivery(database, delivery.id)["status"]).toBe("dead");
    const subscription = database.sqlite
      .prepare("SELECT enabled FROM push_subscriptions WHERE id = ?")
      .get(SUB_ID) as { enabled: number };
    expect(subscription.enabled).toBe(0);
  });

  it("dead-letters a permanent URL-guard rejection and disables the subscription", async () => {
    const database = setup();
    insertSubscription(database);
    const delivery = claimedDelivery(database);

    const results = await sendClaimedDeliveries(database.sqlite, [delivery], {
      now: new Date("2026-11-02T12:00:01.000Z"),
      config: PUSH_CONFIG,
      transport: {
        async send() {
          throw new UrlGuardError("private_address", "blocked");
        },
      },
    });

    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe("dead");
    const row = getDelivery(database, delivery.id);
    expect(row["status"]).toBe("dead");
    expect(row["next_attempt_at"]).toBeNull();
    expect(row["last_error"]).toBe("blocked");
    expect(row["attempts"]).toBe(1);
    const subscription = database.sqlite
      .prepare("SELECT enabled, fail_count FROM push_subscriptions WHERE id = ?")
      .get(SUB_ID) as { enabled: number; fail_count: number };
    expect(subscription.enabled).toBe(0);
    expect(subscription.fail_count).toBe(1);
  });

  it("keeps a DNS-failed URL guard error retryable", async () => {
    const database = setup();
    insertSubscription(database);
    const delivery = claimedDelivery(database);

    const results = await sendClaimedDeliveries(database.sqlite, [delivery], {
      now: new Date("2026-11-02T12:00:01.000Z"),
      config: PUSH_CONFIG,
      transport: {
        async send() {
          throw new UrlGuardError("dns_failed", "Host could not be resolved.");
        },
      },
    });

    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe("retry");
    expect(results[0]!.retryAt).toBe("2026-11-02T12:00:31.000Z");
    const row = getDelivery(database, delivery.id);
    expect(row["status"]).toBe("retry");
    expect(row["next_attempt_at"]).toBe("2026-11-02T12:00:31.000Z");
    expect(row["last_error"]).toBe("Host could not be resolved.");
    const subscription = database.sqlite
      .prepare("SELECT enabled, fail_count FROM push_subscriptions WHERE id = ?")
      .get(SUB_ID) as { enabled: number; fail_count: number };
    expect(subscription.enabled).toBe(1);
    expect(subscription.fail_count).toBe(1);
  });

  it("429 honours Retry-After and returns the row to retry", async () => {
    const database = setup();
    insertSubscription(database);
    const delivery = claimedDelivery(database);

    const result = await processDelivery(database.sqlite, delivery, {
      now: new Date("2026-11-02T12:00:01.000Z"),
      config: PUSH_CONFIG,
      transport: failingTransport({
        statusCode: 429,
        headers: { "retry-after": "120" },
        message: "Too many requests",
      }),
    });

    expect(result.status).toBe("retry");
    expect(result.retryAt).toBe("2026-11-02T12:02:01.000Z");
    const row = getDelivery(database, delivery.id);
    expect(row["status"]).toBe("retry");
    expect(row["next_attempt_at"]).toBe("2026-11-02T12:02:01.000Z");
    expect(row["claim_token"]).toBeNull();
  });

  it("backs off a 5xx delivery with exponential delay", async () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, { priority: 1 });
    insertDelivery(database, taskId);
    const claimed = claimDeliveries(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });

    const result = await processDelivery(database.sqlite, claimed[0]!, {
      now: new Date("2026-11-02T12:00:01.000Z"),
      config: PUSH_CONFIG,
      transport: failingTransport({ statusCode: 503, message: "Unavailable" }),
    });

    expect(result.status).toBe("retry");
    expect(result.retryAt).toBe("2026-11-02T12:00:31.000Z");
  });

  it("5xx backs off exponentially and five attempts dead-letter", async () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, { priority: 1 });
    insertDelivery(database, taskId, { attempts: 4 });
    const claimed = claimDeliveries(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.attempts).toBe(5);

    const result = await processDelivery(database.sqlite, claimed[0]!, {
      now: new Date("2026-11-02T12:00:01.000Z"),
      config: PUSH_CONFIG,
      transport: failingTransport({ statusCode: 503, message: "Unavailable" }),
    });

    expect(result.status).toBe("dead");
    expect(getDelivery(database, claimed[0]!.id)["status"]).toBe("dead");
  });

  it("runs a full tick: enqueue, claim, send, and ledger activity", async () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Tick end to end",
      nextOccurrenceAt: "2026-11-02T12:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T12:00:00",
    });

    const result = await runSchedulerTick(database.sqlite, {
      now: new Date("2026-11-02T12:00:05.000Z"),
      owner: "test-owner",
      pushOptions: {
        config: PUSH_CONFIG,
        transport: {
          async send() {
            return { statusCode: 201 };
          },
        },
      },
    });

    expect(result.enqueued.deliveriesInserted).toBe(1);
    expect(result.claimed).toBe(1);
    expect(result.sent).toBe(1);
    const delivery = database.sqlite
      .prepare("SELECT status, sent_at FROM deliveries WHERE task_id = ?")
      .get(taskId) as { status: string; sent_at: string | null };
    expect(delivery.status).toBe("sent");
    expect(delivery.sent_at).toBe("2026-11-02T12:00:05.000Z");
    expect(
      count(database, "activity", "WHERE action = 'delivery.sent'"),
    ).toBe(1);
  });

  it("sends the recipient's open due count as the push badge", async () => {
    const database = setup();
    insertSubscription(database);
    const now = new Date("2026-11-02T12:00:00.000Z");
    insertTask(database, {
      title: "Overdue all-day",
      allDay: true,
      dueDate: "2026-11-01",
      remindAt: "2026-11-02T09:00:00.000Z",
    });
    insertTask(database, {
      title: "Due today all-day",
      allDay: true,
      dueDate: "2026-11-02",
      remindAt: "2026-11-02T10:00:00.000Z",
    });
    insertTask(database, {
      title: "Future all-day",
      allDay: true,
      dueDate: "2026-11-05",
    });
    const taskId = insertTask(database, {
      title: "Delivery target",
      allDay: true,
      dueDate: "2026-11-02",
      remindAt: "2026-11-02T11:30:00.000Z",
    });
    insertDelivery(database, taskId);
    const claimed = claimDeliveries(database.sqlite, { now });
    let payload = "";
    await processDelivery(database.sqlite, claimed[0]!, {
      now,
      config: PUSH_CONFIG,
      transport: {
        async send(request) {
          payload = request.payload;
          return { statusCode: 201 };
        },
      },
    });
    expect(JSON.parse(payload).badgeCount).toBe(3);
  });

  it("marks stale claims as stale instead of overwriting sent", async () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, { priority: 1 });
    insertDelivery(database, taskId);
    const claimed = claimDeliveries(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });
    // Simulate a concurrent reclaim: clear/replace the token before send.
    database.sqlite
      .prepare("UPDATE deliveries SET claim_token = 'new-token' WHERE id = ?")
      .run(claimed[0]!.id);

    const result = await processDelivery(database.sqlite, claimed[0]!, {
      now: new Date("2026-11-02T12:00:01.000Z"),
      config: PUSH_CONFIG,
      transport: {
        async send() {
          return { statusCode: 201 };
        },
      },
    });

    expect(result.status).toBe("stale");
    expect(getDelivery(database, claimed[0]!.id)["status"]).toBe("sending");
  });
});

describe("push payload / endpoint guards", () => {
  it("keeps the serialized payload under 2 KB", () => {
    const payload = serializePushPayload({
      title: "A very long title ".repeat(200),
      body: "A very long body ".repeat(1000),
      url: "/tasks/01900000-0000-7000-8000-000000000001",
      taskId: "01900000-0000-7000-8000-000000000001",
      deliveryId: "01900000-0000-7000-8000-0000000000bb",
      tag: "abc123",
      badgeCount: 3,
      kind: "reminder",
    });
    expect(Buffer.byteLength(payload, "utf8")).toBeLessThan(2048);
  });

  it("rejects unsafe push payload URLs without letting control chars escape the origin", () => {
    for (const url of [
      "https://evil.example/steal",
      "//evil.example/phish",
      "/\\evil.example",
      "/\t/evil.example",
      "/\n/evil.example",
      "/api/secret",
      "/api/events?lastEventId=1",
      "/events?lastEventId=1",
    ]) {
      const payload = JSON.parse(
        serializePushPayload({
          title: "Unsafe URL",
          body: "body",
          url,
          taskId: "task-1",
          deliveryId: "delivery-url",
          kind: "reminder",
        }),
      ) as { url: string };
      expect(payload.url).toBe("/today");
    }
    const safe = JSON.parse(
      serializePushPayload({
        title: "Safe URL",
        body: "body",
        url: "/tasks/abc",
        taskId: "task-1",
        deliveryId: "delivery-url",
        kind: "reminder",
      }),
    ) as { url: string };
    expect(safe.url).toBe("/tasks/abc");
  });

  it("includes the task revision for notification actions", () => {
    const payload = JSON.parse(
      serializePushPayload({
        title: "Stand up",
        body: "Reminder due now",
        url: "/tasks/task-1",
        taskId: "task-1",
        taskRev: 7,
        deliveryId: "delivery-1",
        kind: "reminder",
      }),
    ) as { taskRev?: number; taskId?: string };
    expect(payload.taskId).toBe("task-1");
    expect(payload.taskRev).toBe(7);
  });

  it("rejects private, loopback, non-HTTPS, and unknown push hosts", () => {
    expect(() =>
      validatePushEndpoint("https://fcm.googleapis.com/fcm/send/x"),
    ).not.toThrow();
    expect(() => validatePushEndpoint("http://fcm.googleapis.com/fcm/send/x")).toThrow(
      /HTTPS/,
    );
    expect(() => validatePushEndpoint("https://127.0.0.1/push")).toThrow(
      /public/,
    );
    expect(() => validatePushEndpoint("https://[::1]/push")).toThrow(/public/);
    expect(() =>
      validatePushEndpoint("https://[::ffff:127.0.0.1]/push"),
    ).toThrow(/public/);
    expect(() => validatePushEndpoint("https://169.254.169.254/latest")).toThrow(
      /public/,
    );
    expect(() => validatePushEndpoint("https://example.com/push")).toThrow(
      /recognised/,
    );
  });

  it("keeps the legacy digest downtime threshold documented", () => {
    expect(DIGEST_DOWNTIME_MS).toBe(30 * 60 * 1000);
  });

  it("builds a 15-minute Topic within the 32-char base64url limit", () => {
    const first = pushTopic("batch", SUB_ID, "reminder", batchBucket(new Date("2026-11-02T12:00:00.000Z")));
    const second = pushTopic("batch", SUB_ID, "reminder", batchBucket(new Date("2026-11-02T12:14:59.000Z")));
    const next = pushTopic("batch", SUB_ID, "reminder", batchBucket(new Date("2026-11-02T12:15:00.000Z")));
    expect(first).toBe(second);
    expect(first).not.toBe(next);
    expect(first).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    expect(first.length).toBeLessThanOrEqual(32);
  });
});

describe("scheduler discharged fallbacks", () => {
  const NOW = new Date("2026-11-02T12:00:00.000Z");

  it("does not reprocess discharged timed and all-day fallbacks, but processes a new due date", () => {
    const database = setup();
    insertSubscription(database);
    const timedId = insertTask(database, {
      title: "Timed fallback",
      dueAt: "2026-11-01T12:00:00.000Z",
    });
    const allDayId = insertTask(database, {
      title: "All-day fallback",
      allDay: true,
      dueDate: "2026-11-02",
      timezone: "UTC",
    });

    const first = enqueueDueWork(database.sqlite, { now: NOW });
    expect(first.deliveriesInserted).toBe(2);
    expect(first.tasksProcessed).toBe(2);
    expect(count(database, "deliveries")).toBe(2);

    // The fallback fields are never consumed, so both tasks stay
    // due-selected inside their lookback windows. With a delivery row
    // already covering every subscription, repeat ticks must not process
    // them again or insert anything.
    for (const seconds of [15, 30]) {
      const repeat = enqueueDueWork(database.sqlite, {
        now: new Date(NOW.getTime() + seconds * 1_000),
      });
      expect(repeat.tasksProcessed).toBe(0);
      expect(repeat.deliveriesInserted).toBe(0);
      expect(repeat.activities).toBe(0);
    }
    expect(count(database, "deliveries")).toBe(2);
    expect(
      count(
        database,
        "activity",
        "WHERE action = 'reminder.enqueued'",
      ),
    ).toBe(2);
    // Fallback state is untouched by the discharged ticks.
    expect(getTask(database, timedId)["due_at"]).toBe(
      "2026-11-01T12:00:00.000Z",
    );
    expect(getTask(database, timedId)["remind_at"]).toBeNull();
    expect(getTask(database, timedId)["next_occurrence_at"]).toBeNull();
    expect(getTask(database, allDayId)["due_date"]).toBe("2026-11-02");

    // A new due date is a new occurrence key: it is processed normally.
    database.sqlite
      .prepare("UPDATE tasks SET due_at = ? WHERE id = ?")
      .run("2026-11-02T09:00:00.000Z", timedId);
    database.sqlite
      .prepare("UPDATE tasks SET due_date = ? WHERE id = ?")
      .run("2026-11-01", allDayId);
    const next = enqueueDueWork(database.sqlite, {
      now: new Date(NOW.getTime() + 45_000),
    });
    expect(next.tasksProcessed).toBe(2);
    expect(next.deliveriesInserted).toBe(2);
    expect(count(database, "deliveries")).toBe(4);
    expect(
      count(
        database,
        "deliveries",
        "WHERE occurrence_key = '2026-11-02T09:00:00.000Z'",
      ),
    ).toBe(1);
    expect(
      count(database, "deliveries", "WHERE occurrence_key = '2026-11-01'"),
    ).toBe(1);
  });

  it("skips a seeded discharged fallback until an uncovered subscription appears", () => {
    const database = setup();
    insertSubscription(database);
    // Seed-style discharged state: a reminder row exists for the fallback
    // key while remind_at/next_occurrence stay null (unchanged fallback).
    const taskId = insertTask(database, {
      title: "Seeded discharged",
      dueAt: "2026-11-02T12:00:00.000Z",
    });
    insertDelivery(database, taskId);

    const discharged = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:15.000Z"),
    });
    expect(discharged.tasksProcessed).toBe(0);
    expect(discharged.deliveriesInserted).toBe(0);
    expect(count(database, "deliveries")).toBe(1);

    // Coverage is per subscription: a newly added device has no row for
    // this occurrence, so the task is processed once for that device only.
    const newSubId = "01900000-0000-7000-8000-0000000000bb";
    insertSubscription(database, {
      id: newSubId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-endpoint",
    });
    const added = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:30.000Z"),
    });
    expect(added.tasksProcessed).toBe(1);
    expect(added.deliveriesInserted).toBe(1);
    const rows = database.sqlite
      .prepare("SELECT subscription_id FROM deliveries WHERE task_id = ?")
      .all(taskId) as Array<{ subscription_id: string }>;
    expect(rows.map((row) => row.subscription_id).sort()).toEqual(
      [SUB_ID, newSubId].sort(),
    );

    const again = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:45.000Z"),
    });
    expect(again.tasksProcessed).toBe(0);
    expect(again.deliveriesInserted).toBe(0);
    expect(count(database, "deliveries")).toBe(2);
  });

  it("skips a no-devices fallback once its skipped row exists", () => {
    const database = setup();
    const taskId = insertTask(database, {
      title: "No devices fallback",
      dueAt: "2026-11-01T12:00:00.000Z",
    });

    const first = enqueueDueWork(database.sqlite, { now: NOW });
    expect(first.deliveriesInserted).toBe(1);
    expect(count(database, "deliveries", "WHERE task_id = ?", taskId)).toBe(1);

    const repeat = enqueueDueWork(database.sqlite, {
      now: new Date(NOW.getTime() + 15_000),
    });
    expect(repeat.tasksProcessed).toBe(0);
    expect(repeat.deliveriesInserted).toBe(0);
    expect(count(database, "deliveries", "WHERE task_id = ?", taskId)).toBe(1);
  });
});

describe("scheduler armed one-off sources vs legacy fallback", () => {
  const EARLY = new Date("2026-11-02T12:00:00.000Z");
  const ARMED = new Date("2026-11-02T20:00:00.000Z");
  const AFTER_ARMED = new Date("2026-11-02T20:00:15.000Z");

  it("does not fire legacy timed fallback while a future explicit remind_at is armed", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Timed explicit remind_at",
      dueAt: "2026-11-02T09:00:00.000Z",
      remindAt: "2026-11-02T20:00:00.000Z",
    });

    const early = enqueueDueWork(database.sqlite, { now: EARLY });
    expect(early.deliveriesInserted).toBe(0);
    expect(count(database, "deliveries")).toBe(0);
    expect(getTask(database, taskId)["remind_at"]).toBe(
      "2026-11-02T20:00:00.000Z",
    );

    const armed = enqueueDueWork(database.sqlite, { now: ARMED });
    expect(armed.deliveriesInserted).toBe(1);
    const rows = database.sqlite
      .prepare("SELECT occurrence_key FROM deliveries WHERE task_id = ?")
      .all(taskId) as Array<{ occurrence_key: string }>;
    expect(rows.map((row) => row.occurrence_key)).toEqual([
      "2026-11-02T20:00:00.000Z",
    ]);
    expect(getTask(database, taskId)["remind_at"]).toBeNull();

    // After the armed reminder fires the due_at fallback must not fire a
    // second reminder keyed at the earlier due instant.
    const after = enqueueDueWork(database.sqlite, { now: AFTER_ARMED });
    expect(after.deliveriesInserted).toBe(0);
    expect(count(database, "deliveries")).toBe(1);
  });

  it("allows a new timed due-date fallback after the due_at changes following an armed reminder", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Timed re-armed due date",
      dueAt: "2026-11-02T09:00:00.000Z",
      remindAt: "2026-11-02T20:00:00.000Z",
    });
    const armed = enqueueDueWork(database.sqlite, { now: ARMED });
    expect(armed.deliveriesInserted).toBe(1);
    const after = enqueueDueWork(database.sqlite, { now: AFTER_ARMED });
    expect(after.deliveriesInserted).toBe(0);

    // Moving due_at to a new instant makes the old armed history irrelevant:
    // the legacy fallback for the new due instant must fire normally.
    database.sqlite
      .prepare("UPDATE tasks SET due_at = ? WHERE id = ?")
      .run("2026-11-02T21:00:00.000Z", taskId);
    const fallback = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T21:00:05.000Z"),
    });
    expect(fallback.deliveriesInserted).toBe(1);
    const rows = database.sqlite
      .prepare(
        "SELECT occurrence_key FROM deliveries WHERE task_id = ? ORDER BY occurrence_key",
      )
      .all(taskId) as Array<{ occurrence_key: string }>;
    expect(rows.map((row) => row.occurrence_key)).toEqual([
      "2026-11-02T20:00:00.000Z",
      "2026-11-02T21:00:00.000Z",
    ]);
  });

  it("does not fire legacy timed fallback while a future next_occurrence_at is armed", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Timed future next occurrence",
      dueAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceAt: "2026-11-02T20:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T20:00:00",
    });

    const early = enqueueDueWork(database.sqlite, { now: EARLY });
    expect(early.deliveriesInserted).toBe(0);
    expect(count(database, "deliveries")).toBe(0);
    expect(getTask(database, taskId)["next_occurrence_at"]).toBe(
      "2026-11-02T20:00:00.000Z",
    );

    const armed = enqueueDueWork(database.sqlite, { now: ARMED });
    expect(armed.deliveriesInserted).toBe(1);
    const rows = database.sqlite
      .prepare("SELECT occurrence_key FROM deliveries WHERE task_id = ?")
      .all(taskId) as Array<{ occurrence_key: string }>;
    expect(rows.map((row) => row.occurrence_key)).toEqual([
      "2026-11-02T20:00:00.000Z",
    ]);
    expect(getTask(database, taskId)["next_occurrence_at"]).toBeNull();

    const after = enqueueDueWork(database.sqlite, { now: AFTER_ARMED });
    expect(after.deliveriesInserted).toBe(0);
    expect(count(database, "deliveries")).toBe(1);
  });

  it("does not fire legacy all-day fallback while a future explicit remind_at is armed", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "All-day explicit remind_at",
      allDay: true,
      dueDate: "2026-11-02",
      remindAt: "2026-11-02T20:00:00.000Z",
      timezone: "UTC",
    });

    const early = enqueueDueWork(database.sqlite, { now: EARLY });
    expect(early.deliveriesInserted).toBe(0);
    expect(count(database, "deliveries")).toBe(0);
    expect(getTask(database, taskId)["remind_at"]).toBe(
      "2026-11-02T20:00:00.000Z",
    );

    const armed = enqueueDueWork(database.sqlite, { now: ARMED });
    expect(armed.deliveriesInserted).toBe(1);
    const rows = database.sqlite
      .prepare("SELECT occurrence_key FROM deliveries WHERE task_id = ?")
      .all(taskId) as Array<{ occurrence_key: string }>;
    expect(rows.map((row) => row.occurrence_key)).toEqual(["2026-11-02"]);
    expect(getTask(database, taskId)["remind_at"]).toBeNull();

    const after = enqueueDueWork(database.sqlite, { now: AFTER_ARMED });
    expect(after.deliveriesInserted).toBe(0);
    expect(count(database, "deliveries")).toBe(1);
  });

  it("does not fire legacy all-day fallback while a future next_occurrence_at is armed", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "All-day future next occurrence",
      allDay: true,
      dueDate: "2026-11-02",
      nextOccurrenceAt: "2026-11-02T20:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T20:00:00",
      timezone: "UTC",
    });

    const early = enqueueDueWork(database.sqlite, { now: EARLY });
    expect(early.deliveriesInserted).toBe(0);
    expect(count(database, "deliveries")).toBe(0);
    expect(getTask(database, taskId)["next_occurrence_at"]).toBe(
      "2026-11-02T20:00:00.000Z",
    );

    const armed = enqueueDueWork(database.sqlite, { now: ARMED });
    expect(armed.deliveriesInserted).toBe(1);
    const rows = database.sqlite
      .prepare("SELECT occurrence_key FROM deliveries WHERE task_id = ?")
      .all(taskId) as Array<{ occurrence_key: string }>;
    expect(rows.map((row) => row.occurrence_key)).toEqual(["2026-11-02"]);
    expect(getTask(database, taskId)["next_occurrence_at"]).toBeNull();

    const after = enqueueDueWork(database.sqlite, { now: AFTER_ARMED });
    expect(after.deliveriesInserted).toBe(0);
    expect(count(database, "deliveries")).toBe(1);
  });
});

describe("scheduler due scan", () => {
  const NOW = new Date("2026-11-02T12:00:00.000Z");

  it("does not let future all-day tasks starve a due timed reminder", () => {
    const database = setup();
    insertSubscription(database);
    for (let index = 0; index < 600; index += 1) {
      insertTask(database, {
        title: `Future all-day ${index}`,
        allDay: true,
        dueDate: "2027-12-31",
      });
    }
    const timedId = insertTask(database, {
      title: "Due now",
      remindAt: "2026-11-02T11:59:00.000Z",
    });

    enqueueDueWork(database.sqlite, { now: NOW, taskLimit: 500 });

    expect(
      count(database, "deliveries", "WHERE task_id = ?", timedId),
    ).toBeGreaterThan(0);
  });

  it("keeps NULL sort keys behind due timed tasks", () => {
    const database = setup();
    insertSubscription(database);
    for (let index = 0; index < 600; index += 1) {
      insertTask(database, {
        title: `Horizon all-day ${index}`,
        allDay: true,
        dueDate: "2026-11-02",
      });
    }
    const timedId = insertTask(database, {
      title: "Due now",
      remindAt: "2026-11-02T11:59:00.000Z",
    });

    enqueueDueWork(database.sqlite, { now: NOW, taskLimit: 500 });

    expect(
      count(database, "deliveries", "WHERE task_id = ?", timedId),
    ).toBeGreaterThan(0);
  }, 60_000);

  it("prioritises armed reminders over stale due-date fallbacks", () => {
    const database = setup();
    insertSubscription(database);
    for (let index = 0; index < 600; index += 1) {
      insertTask(database, {
        title: `Overdue fallback ${index}`,
        dueAt: "2026-11-01T12:00:00.000Z",
      });
    }
    const armedId = insertTask(database, {
      title: "Armed now",
      remindAt: "2026-11-02T11:59:00.000Z",
    });

    enqueueDueWork(database.sqlite, { now: NOW, taskLimit: 500 });

    expect(
      count(database, "deliveries", "WHERE task_id = ?", armedId),
    ).toBeGreaterThan(0);
  }, 20_000);

  it("bounds old all-day fallbacks so a shared reminder reaches both timezones", () => {
    const database = setup();
    const memberId = "01900000-0000-7000-8000-0000000000f1";
    const memberSubId = "01900000-0000-7000-8000-0000000000f2";
    const listId = "01900000-0000-7000-8000-0000000000f3";
    const created = "2026-01-01T00:00:00.000Z";
    database.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, timezone, created_at, updated_at)
         VALUES (?, 'member-nz', 'not-a-real-hash', 'Pacific/Auckland', ?, ?)`,
      )
      .run(memberId, created, created);
    insertSubscription(database);
    insertSubscription(database, {
      id: memberSubId,
      userId: memberId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-nz-endpoint",
    });
    database.sqlite
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Shared lookback', 'V00000000000000', 0, 1, ?, ?)`,
      )
      .run(listId, USER_ID, created, created);
    database.sqlite
      .prepare(
        `INSERT INTO list_members (list_id, user_id, role, created_at)
         VALUES (?, ?, 'member', ?)`,
      )
      .run(listId, memberId, created);

    const oldIds = new Set<string>();
    for (let index = 0; index < 600; index += 1) {
      oldIds.add(
        insertTask(database, {
          title: `Last year all-day ${index}`,
          allDay: true,
          dueDate: "2025-01-01",
        }),
      );
    }
    const currentId = insertTask(database, {
      title: "Shared all-day today",
      listId,
      allDay: true,
      dueDate: "2026-11-02",
      timezone: null,
    });

    const query = schedulerDueTasksQuery(NOW.toISOString(), 500);
    const dueRows = database.sqlite
      .prepare(query.sql)
      .all(...query.params) as Array<{ id: string }>;
    expect(dueRows.map((row) => row.id)).toEqual([currentId]);
    expect(dueRows.some((row) => oldIds.has(row.id))).toBe(false);

    // 09:00 on 2 Nov in Auckland (UTC+13) is 20:00 on 1 Nov in UTC. The
    // member is due before the owner; the owner's row must still be created
    // at 09:00 UTC instead of being starved by the 600 old fallbacks.
    enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-01T20:00:00.000Z"),
      taskLimit: 500,
    });
    let deliveries = database.sqlite
      .prepare(
        "SELECT subscription_id FROM deliveries WHERE task_id = ? ORDER BY subscription_id",
      )
      .all(currentId) as Array<{ subscription_id: string }>;
    expect(deliveries.map((row) => row.subscription_id)).toEqual([memberSubId]);

    enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T09:00:00.000Z"),
      taskLimit: 500,
    });
    deliveries = database.sqlite
      .prepare(
        "SELECT subscription_id FROM deliveries WHERE task_id = ? ORDER BY subscription_id",
      )
      .all(currentId) as typeof deliveries;
    expect(deliveries.map((row) => row.subscription_id).sort()).toEqual(
      [SUB_ID, memberSubId].sort(),
    );
  }, 30_000);

  it("bounds old timed fallbacks outside the one-off lookback", () => {
    const database = setup();
    const oldIds = new Set<string>();
    for (let index = 0; index < 600; index += 1) {
      oldIds.add(
        insertTask(database, {
          title: `Thirty days overdue ${index}`,
          dueAt: "2026-10-03T12:00:00.000Z",
        }),
      );
    }
    const currentId = insertTask(database, {
      title: "Due today",
      dueAt: "2026-11-02T09:00:00.000Z",
    });

    const query = schedulerDueTasksQuery(NOW.toISOString(), 500);
    const dueRows = database.sqlite
      .prepare(query.sql)
      .all(...query.params) as Array<{ id: string }>;
    expect(dueRows.map((row) => row.id)).toEqual([currentId]);
    expect(dueRows.some((row) => oldIds.has(row.id))).toBe(false);
  }, 30_000);

  it("includes all-day fallbacks three days back but not four", () => {
    // NOW is 2026-11-02 UTC. The armless all-day fallback lookback is three
    // UTC days (widened from two so western-hemisphere tasks do not age out
    // ~1 day early); 2026-10-30 is the inclusive boundary, 2026-10-29 is out.
    const database = setup();
    const boundaryId = insertTask(database, {
      title: "All-day at lookback boundary",
      allDay: true,
      dueDate: "2026-10-30",
    });
    const outsideId = insertTask(database, {
      title: "All-day outside lookback",
      allDay: true,
      dueDate: "2026-10-29",
    });

    const query = schedulerDueTasksQuery(NOW.toISOString(), 500);
    expect(query.params).toContain("2026-10-30");
    const dueRows = database.sqlite
      .prepare(query.sql)
      .all(...query.params) as Array<{ id: string }>;
    const dueIds = dueRows.map((row) => row.id);
    expect(dueIds).toContain(boundaryId);
    expect(dueIds).not.toContain(outsideId);
  });

  it("uses the partial indexes for the all-day and legacy-rrule arms", () => {
    const database = setup();
    const allDayPlan = database.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT id FROM tasks
          WHERE deleted_at IS NULL AND status = 'open'
            AND all_day = 1 AND due_date IS NOT NULL AND due_date <= ?`,
      )
      .all("2026-11-04") as Array<{ detail: string }>;
    expect(allDayPlan.map((row) => row.detail).join("\n")).toContain(
      "tasks_due_date_idx",
    );

    const legacyPlan = database.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT id FROM tasks INDEXED BY tasks_next_occurrence_local_idx
          WHERE deleted_at IS NULL AND status = 'open'
            AND rrule IS NOT NULL AND next_occurrence_at IS NULL
            AND next_occurrence_local IS NOT NULL
            AND next_occurrence_local < ?`,
      )
      .all("2026-11-05") as Array<{ detail: string }>;
    expect(legacyPlan.map((row) => row.detail).join("\n")).toContain(
      "tasks_next_occurrence_local_idx",
    );

    const query = schedulerDueTasksQuery(NOW.toISOString(), 500);
    const plan = database.sqlite
      .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .all(...query.params) as Array<{ detail: string }>;
    expect(plan.length).toBeGreaterThan(0);
    expect(
      plan
        .map((row) => row.detail)
        .join("\n")
        .match(/tasks_(snoozed_until|next_occurrence|remind_at|due_at|due_date)_idx/),
    ).not.toBeNull();
  });

  // -------------------------------------------------------------------------
  // Rotating due selection (starvation fairness)
  // -------------------------------------------------------------------------

  function insertPinnedSeries(
    database: MorrowDatabase,
    id: string,
    title: string,
  ): string {
    return insertTask(database, {
      id,
      title,
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T09:00:00",
      nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T09:00:00",
      timezone: "UTC",
    });
  }

  function deliveriesFor(database: MorrowDatabase, taskId: string): number {
    return count(database, "deliveries", "WHERE task_id = ?", taskId);
  }

  function seedDueCursor(
    database: MorrowDatabase,
    cursor: { tier: number; instant: string | null; id: string },
  ): void {
    database.sqlite
      .prepare(
        `INSERT INTO settings (key, value, updated_at)
         VALUES ('internal.schedulerDueCursor', ?, '2026-11-02T12:00:00.000Z')`,
      )
      .run(JSON.stringify(cursor));
  }

  it("rotates the due window so pinned series cannot starve a tier-2 reminder", () => {
    const database = setup();
    insertSubscription(database);
    const pinnedIds: string[] = [];
    for (let index = 1; index <= 8; index += 1) {
      pinnedIds.push(
        insertPinnedSeries(
          database,
          `pin-${String(index).padStart(2, "0")}`,
          `Pinned ${index}`,
        ),
      );
    }
    const victimId = insertTask(database, {
      id: "victim-remind",
      title: "Tier-2 victim",
      remindAt: "2026-11-02T11:00:00.000Z",
    });

    // Reduced-limit probe (Phase-2 shape): 8 pinned-due recurring tasks
    // re-occupy the tier-1 head of LIMIT 5 every tick without rotation.
    const firstSeenTick = new Map<string, number>();
    const tickTimes = [
      "2026-11-02T12:00:00.000Z",
      "2026-11-02T12:00:15.000Z",
      "2026-11-02T12:00:30.000Z",
    ];
    tickTimes.forEach((now, index) => {
      const result = enqueueDueWork(database.sqlite, {
        now: new Date(now),
        taskLimit: 5,
      });
      expect(result.tasksProcessed).toBe(5);
      for (const id of [...pinnedIds, victimId]) {
        if (!firstSeenTick.has(id) && deliveriesFor(database, id) > 0) {
          firstSeenTick.set(id, index + 1);
        }
      }
      if (index === 0) {
        // Tick 1 is the canonical head of the order: first five pinned.
        expect(deliveriesFor(database, victimId)).toBe(0);
        expect(deliveriesFor(database, pinnedIds[5]!)).toBe(0);
      }
    });

    // Within one rotation cycle (<= 3 ticks at limit 5 over 9 due tasks)
    // the tier-2 victim is reached and every pinned task is first-reminded.
    expect(firstSeenTick.get(victimId)).toBeLessThanOrEqual(3);
    for (const id of pinnedIds) {
      expect(firstSeenTick.get(id)).toBeLessThanOrEqual(3);
    }
    expect(firstSeenTick.get(pinnedIds[7]!)).toBeLessThanOrEqual(3);

    // Pinned semantics unchanged: boundaries stay pinned (rotation changed
    // only which slice ran first) and missed accrual is by boundary date,
    // not tick count — a single due boundary accrues no missed rows no
    // matter how many ticks after it a slice first processes the task.
    for (const id of pinnedIds) {
      const task = getTask(database, id);
      expect(task["next_occurrence_at"]).toBe("2026-11-02T09:00:00.000Z");
      expect(task["missed_count"]).toBe(0);
    }
    expect(count(database, "task_completions")).toBe(0);
  });

  it("is a no-op when the whole due set fits the limit, even with a cursor set", () => {
    const database = setup();
    insertSubscription(database);
    insertPinnedSeries(database, "pin-a", "Pinned A");
    insertPinnedSeries(database, "pin-b", "Pinned B");
    insertTask(database, {
      id: "victim",
      title: "Remind victim",
      remindAt: "2026-11-02T11:00:00.000Z",
    });
    // Cursor parked mid-order: without the <= LIMIT no-op, tick 1 would
    // process in rotated order (pin-b, victim, pin-a).
    seedDueCursor(database, {
      tier: 1,
      instant: "2026-11-02T09:00:00.000Z",
      id: "pin-a",
    });

    const first = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
      taskLimit: 5,
    });
    expect(first.tasksProcessed).toBe(3);
    expect(first.deliveriesInserted).toBe(3);
    const ordered = database.sqlite
      .prepare(
        `SELECT entity_id FROM activity
          WHERE action = 'reminder.enqueued' ORDER BY seq ASC`,
      )
      .all() as Array<{ entity_id: string }>;
    expect(ordered.map((row) => row.entity_id)).toEqual([
      "pin-a",
      "pin-b",
      "victim",
    ]);

    // Every later tick still selects the whole remaining set (the victim's
    // remind_at was consumed on tick 1, leaving the two pinned series),
    // rather than rotating a subset through the window.
    const second = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:15.000Z"),
      taskLimit: 5,
    });
    expect(second.tasksProcessed).toBe(2);
    expect(second.deliveriesInserted).toBe(0);
  });

  it("never rotates a due snooze (tier 0) behind the cursor", () => {
    const database = setup();
    insertSubscription(database);
    const pinnedIds: string[] = [];
    for (let index = 1; index <= 8; index += 1) {
      pinnedIds.push(
        insertPinnedSeries(
          database,
          `pin-${String(index).padStart(2, "0")}`,
          `Pinned ${index}`,
        ),
      );
    }
    const victimId = insertTask(database, {
      id: "victim-remind",
      title: "Tier-2 victim",
      remindAt: "2026-11-02T11:00:00.000Z",
    });
    const snoozedId = insertTask(database, {
      id: "snoozed-one",
      title: "Snoozed one-off",
      snoozedUntil: "2026-11-02T11:30:00.000Z",
    });
    // Cursor just past pin-01: a uniform rotation would leave both the
    // snooze (tier 0 < cursor tier) and pin-01 out of tick 1's after-pass.
    seedDueCursor(database, {
      tier: 1,
      instant: "2026-11-02T09:00:00.000Z",
      id: "pin-01",
    });

    const first = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
      taskLimit: 5,
    });
    expect(first.tasksProcessed).toBe(5);
    expect(deliveriesFor(database, snoozedId)).toBe(1);
    expect(deliveriesFor(database, pinnedIds[0]!)).toBe(0);
    expect(deliveriesFor(database, victimId)).toBe(0);
    const ordered = database.sqlite
      .prepare(
        `SELECT entity_id FROM activity
          WHERE action = 'reminder.enqueued' ORDER BY seq ASC`,
      )
      .all() as Array<{ entity_id: string }>;
    // The snooze is selected first, ahead of the rotating window.
    expect(ordered[0]!.entity_id).toBe(snoozedId);

    // Tick 2: the snooze is consumed, rotation resumes after pin-05 and
    // reaches the victim (and wraps to pin-01).
    enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:15.000Z"),
      taskLimit: 5,
    });
    expect(deliveriesFor(database, victimId)).toBe(1);
    expect(deliveriesFor(database, pinnedIds[0]!)).toBe(1);
    expect(getTask(database, snoozedId)["snoozed_until"]).toBeNull();
  });

  it("revives a soft-deleted persisted due cursor row on the next write", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertPinnedSeries(
      database,
      "pin-revive",
      "Pinned revive",
    );
    seedDueCursor(database, {
      tier: 1,
      instant: "2026-11-02T09:00:00.000Z",
      id: "stale-cursor",
    });
    database.sqlite
      .prepare(
        `UPDATE settings SET deleted_at = ?
          WHERE key = 'internal.schedulerDueCursor'`,
      )
      .run("2026-11-02T11:00:00.000Z");

    const result = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
      taskLimit: 5,
    });
    expect(result.tasksProcessed).toBe(1);

    const row = database.sqlite
      .prepare(
        `SELECT value, rev, deleted_at FROM settings
          WHERE key = 'internal.schedulerDueCursor'`,
      )
      .get() as
      | { value: string; rev: number; deleted_at: string | null }
      | undefined;
    expect(row).toBeDefined();
    expect(row!.deleted_at).toBeNull();
    expect(row!.rev).toBe(2);
    expect(JSON.parse(row!.value)).toMatchObject({
      tier: 1,
      id: taskId,
    });
  });

  it("persists the rotation cursor in settings across a DB close/reopen, not just the in-memory WeakMap", () => {
    // The in-memory cursor copy is keyed by the DB handle (WeakMap), so
    // only the persisted `internal.schedulerDueCursor` settings row can
    // position a reopened database's first tick. A temp-file DB is
    // required here: an `:memory:` database cannot be reopened.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-sched-cursor-"));
    const dbPath = path.join(dir, "morrow.db");
    let reopened: MorrowDatabase | undefined;
    try {
      const first = openDatabase({ path: dbPath });
      databases.push(first);
      first.sqlite
        .prepare(
          `INSERT INTO users (id, username, password_hash, timezone, created_at, updated_at)
           VALUES (?, 'owner', 'not-a-real-hash', 'UTC', ?, ?)`,
        )
        .run(USER_ID, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
      insertSubscription(first);
      const pinnedIds: string[] = [];
      for (let index = 1; index <= 8; index += 1) {
        pinnedIds.push(
          insertPinnedSeries(
            first,
            `pin-${String(index).padStart(2, "0")}`,
            `Pinned ${index}`,
          ),
        );
      }
      const victimId = insertTask(first, {
        id: "victim-remind",
        title: "Tier-2 victim",
        remindAt: "2026-11-02T11:00:00.000Z",
      });

      const tick1 = enqueueDueWork(first.sqlite, {
        now: new Date("2026-11-02T12:00:00.000Z"),
        taskLimit: 5,
      });
      expect(tick1.tasksProcessed).toBe(5);
      for (const id of pinnedIds.slice(0, 5)) {
        expect(deliveriesFor(first, id)).toBeGreaterThan(0);
      }
      for (const id of [...pinnedIds.slice(5), victimId]) {
        expect(deliveriesFor(first, id)).toBe(0);
      }
      const pin01Before = deliveriesFor(first, pinnedIds[0]!);
      const pin02Before = deliveriesFor(first, pinnedIds[1]!);

      // The cursor write landed in the persisted settings row (past
      // pin-05, the last row tick 1 selected)…
      const cursorRow = first.sqlite
        .prepare(
          "SELECT value FROM settings WHERE key = 'internal.schedulerDueCursor'",
        )
        .get() as { value: string } | undefined;
      expect(cursorRow).toBeDefined();
      expect(JSON.parse(cursorRow!.value)).toMatchObject({
        tier: 1,
        id: "pin-05",
      });

      first.close();

      // …so a brand-new handle (empty WeakMap) resumes after pin-05
      // instead of restarting at pin-01.
      reopened = openDatabase({ path: dbPath });
      databases.push(reopened);
      const tick2 = enqueueDueWork(reopened.sqlite, {
        now: new Date("2026-11-02T12:00:15.000Z"),
        taskLimit: 5,
      });
      expect(tick2.tasksProcessed).toBe(5);
      expect(deliveriesFor(reopened, victimId)).toBeGreaterThan(0);
      for (const id of pinnedIds.slice(5)) {
        expect(deliveriesFor(reopened, id)).toBeGreaterThan(0);
      }
      // Tick 2 selected a full window (the four rows after pin-05 plus
      // the wrap row), and pin-01/pin-02 gained no second delivery
      // (deliveries dedupe per occurrence). A WeakMap-only cursor
      // would have restarted at pin-01 on the reopened handle and
      // tick 2 would have re-selected pin-01..pin-05 — the victim and
      // pin-06..pin-08 assertions above are what exclude that.
      expect(deliveriesFor(reopened, pinnedIds[0]!)).toBe(pin01Before);
      expect(deliveriesFor(reopened, pinnedIds[1]!)).toBe(pin02Before);
    } finally {
      reopened?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not advance the in-memory cursor when the first enqueue transaction rolls back", () => {
    const database = setup();
    insertSubscription(database);
    const pinnedIds: string[] = [];
    for (let index = 1; index <= 8; index += 1) {
      pinnedIds.push(
        insertPinnedSeries(
          database,
          `pin-${String(index).padStart(2, "0")}`,
          `Pinned ${index}`,
        ),
      );
    }
    const victimId = insertTask(database, {
      id: "victim-remind",
      title: "Tier-2 victim",
      remindAt: "2026-11-02T11:00:00.000Z",
    });

    // Due-task selection writes the cursor before per-task processing. Hide
    // push_subscriptions so enabledSubscriptionsFor throws after that write
    // and rolls back the whole first enqueue transaction.
    database.sqlite.exec(
      "ALTER TABLE push_subscriptions RENAME TO push_subscriptions_rollback_probe",
    );
    try {
      expect(() =>
        enqueueDueWork(database.sqlite, {
          now: new Date("2026-11-02T12:00:00.000Z"),
          taskLimit: 5,
        }),
      ).toThrow(/push_subscriptions/);
    } finally {
      database.sqlite.exec(
        "ALTER TABLE push_subscriptions_rollback_probe RENAME TO push_subscriptions",
      );
    }
    expect(
      database.sqlite
        .prepare(
          "SELECT value FROM settings WHERE key = 'internal.schedulerDueCursor'",
        )
        .get(),
    ).toBeUndefined();
    expect(count(database, "deliveries")).toBe(0);
    expect(count(database, "activity")).toBe(0);

    // The next tick is the first committed tick: it must start at the
    // canonical head (pin-01..pin-05), not resume after pin-05 from the
    // rolled-back tick's in-memory cursor.
    const tick = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:15.000Z"),
      taskLimit: 5,
    });
    expect(tick.tasksProcessed).toBe(5);
    for (const id of pinnedIds.slice(0, 5)) {
      expect(deliveriesFor(database, id)).toBeGreaterThan(0);
    }
    for (const id of [...pinnedIds.slice(5), victimId]) {
      expect(deliveriesFor(database, id)).toBe(0);
    }
  });

  it("does not advance the in-memory cursor when an outer transaction around enqueue rolls back", () => {
    const database = setup();
    insertSubscription(database);
    const pinnedIds: string[] = [];
    for (let index = 1; index <= 8; index += 1) {
      pinnedIds.push(
        insertPinnedSeries(
          database,
          `pin-${String(index).padStart(2, "0")}`,
          `Pinned ${index}`,
        ),
      );
    }
    const victimId = insertTask(database, {
      id: "victim-remind",
      title: "Tier-2 victim",
      remindAt: "2026-11-02T11:00:00.000Z",
    });

    // Nested enqueue calls are deliberately not published to memory while the
    // outer transaction is open (there is no outer-commit hook), so a rollback
    // leaves the fallback untouched. The conservative limitation is that a
    // nested failed settings write whose outer transaction commits also does
    // not advance memory; see rememberCommittedDueCursor.
    expect(() =>
      database.sqlite
        .transaction(() => {
          enqueueDueWork(database.sqlite, {
            now: new Date("2026-11-02T12:00:00.000Z"),
            taskLimit: 5,
          });
          throw new Error("rollback outer tick");
        })
        .immediate(),
    ).toThrow("rollback outer tick");
    expect(
      database.sqlite
        .prepare(
          "SELECT value FROM settings WHERE key = 'internal.schedulerDueCursor'",
        )
        .get(),
    ).toBeUndefined();
    expect(count(database, "deliveries")).toBe(0);

    const tick = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:15.000Z"),
      taskLimit: 5,
    });
    expect(tick.tasksProcessed).toBe(5);
    for (const id of pinnedIds.slice(0, 5)) {
      expect(deliveriesFor(database, id)).toBeGreaterThan(0);
    }
    for (const id of [...pinnedIds.slice(5), victimId]) {
      expect(deliveriesFor(database, id)).toBe(0);
    }
  });

  it("keeps the in-memory fallback cursor rotating after a committed tick whose settings write fails", () => {
    const database = setup();
    insertSubscription(database);
    const pinnedIds: string[] = [];
    for (let index = 1; index <= 8; index += 1) {
      pinnedIds.push(
        insertPinnedSeries(
          database,
          `pin-${String(index).padStart(2, "0")}`,
          `Pinned ${index}`,
        ),
      );
    }
    const victimId = insertTask(database, {
      id: "victim-remind",
      title: "Tier-2 victim",
      remindAt: "2026-11-02T11:00:00.000Z",
    });
    database.sqlite.exec(`
      CREATE TRIGGER reject_due_cursor_insert
      BEFORE INSERT ON settings
      WHEN NEW.key = 'internal.schedulerDueCursor'
      BEGIN SELECT RAISE(ABORT, 'cursor write unavailable'); END;
      CREATE TRIGGER reject_due_cursor_update
      BEFORE UPDATE OF value ON settings
      WHEN NEW.key = 'internal.schedulerDueCursor'
      BEGIN SELECT RAISE(ABORT, 'cursor write unavailable'); END;
    `);

    const first = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
      taskLimit: 5,
    });
    expect(first.tasksProcessed).toBe(5);
    expect(count(database, "deliveries")).toBeGreaterThan(0);
    expect(
      database.sqlite
        .prepare(
          "SELECT value FROM settings WHERE key = 'internal.schedulerDueCursor'",
        )
        .get(),
    ).toBeUndefined();

    // The settings row is unwritable, but the committed tick advanced the
    // in-memory fallback, so the next tick rotates after pin-05 and reaches
    // the victim instead of repeatedly selecting the pinned head.
    const second = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:15.000Z"),
      taskLimit: 5,
    });
    expect(second.tasksProcessed).toBe(5);
    expect(deliveriesFor(database, victimId)).toBeGreaterThan(0);
    for (const id of pinnedIds.slice(5)) {
      expect(deliveriesFor(database, id)).toBeGreaterThan(0);
    }
  });

  it("lets a newer committed fallback cursor override a stale persisted row after settings writes fail", () => {
    const database = setup();
    insertSubscription(database);
    const pinnedIds: string[] = [];
    for (let index = 1; index <= 8; index += 1) {
      pinnedIds.push(
        insertPinnedSeries(
          database,
          `pin-${String(index).padStart(2, "0")}`,
          `Pinned ${index}`,
        ),
      );
    }
    const victimId = insertTask(database, {
      id: "victim-remind",
      title: "Tier-2 victim",
      remindAt: "2026-11-02T11:00:00.000Z",
    });

    const persistedRow = () =>
      database.sqlite
        .prepare(
          "SELECT value, rev, updated_at FROM settings WHERE key = 'internal.schedulerDueCursor'",
        )
        .get() as
        | { value: string; rev: number; updated_at: string }
        | undefined;

    // Tick 1 persists pin-05, the last row of the canonical head slice.
    const first = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
      taskLimit: 5,
    });
    expect(first.tasksProcessed).toBe(5);
    expect(JSON.parse(persistedRow()!.value)).toMatchObject({
      tier: 1,
      id: "pin-05",
    });
    const staleRow = persistedRow()!;

    // Reject later settings updates while ticks themselves continue to commit.
    database.sqlite.exec(`
      CREATE TRIGGER reject_due_cursor_update
      BEFORE UPDATE OF value ON settings
      WHEN NEW.key = 'internal.schedulerDueCursor'
      BEGIN SELECT RAISE(ABORT, 'cursor write unavailable'); END;
    `);

    // Tick 2 selects the slice after pin-05 (pin-06..pin-08, victim, then
    // wraps to pin-01). Its settings UPDATE fails, so the persisted row stays
    // parked on pin-05 while the committed in-memory fallback advances to
    // pin-01.
    const second = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:15.000Z"),
      taskLimit: 5,
    });
    expect(second.tasksProcessed).toBe(5);
    expect(deliveriesFor(database, victimId)).toBeGreaterThan(0);
    expect(persistedRow()).toEqual(staleRow);

    // Add a fresh due row that only the next slice (after pin-01) selects.
    // If the stale pin-05 row shadowed the newer fallback, tick 3 would
    // repeat tick 2's slice and never reach this probe.
    const probeId = insertPinnedSeries(database, "pin-03a", "Pinned probe");
    const third = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:30.000Z"),
      taskLimit: 5,
    });
    expect(third.tasksProcessed).toBe(5);
    expect(deliveriesFor(database, probeId)).toBeGreaterThan(0);

    // A later persisted cursor change (e.g. from another writer) supersedes
    // the stale fallback snapshot: point the row at pin-07 and add a probe
    // that only the persisted slice's wrap pass reaches.
    database.sqlite.exec("DROP TRIGGER reject_due_cursor_update");
    database.sqlite
      .prepare(
        `UPDATE settings
            SET value = ?, rev = rev + 1, updated_at = ?
          WHERE key = 'internal.schedulerDueCursor'`,
      )
      .run(
        JSON.stringify({
          tier: 1,
          instant: "2026-11-02T09:00:00.000Z",
          id: "pin-07",
        }),
        "2026-11-02T12:00:31.000Z",
      );
    const wrappedProbeId = insertPinnedSeries(
      database,
      "pin-01a",
      "Pinned wrap probe",
    );
    const fourth = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:45.000Z"),
      taskLimit: 5,
    });
    expect(fourth.tasksProcessed).toBe(5);
    expect(deliveriesFor(database, wrappedProbeId)).toBeGreaterThan(0);
  });
});

describe("scheduler nightly backup logging", () => {
  const ENV_KEYS = [
    "BACKUP_DIR",
    "BACKUP_MAX_MB",
    "BACKUP_MAX_NODES",
    "BACKUP_AGE_RECIPIENT",
    "BACKUP_HMAC_KEY",
    "SECRETS_DIR",
  ] as const;

  async function withBackupEnv(
    overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
    fn: () => Promise<void>,
  ): Promise<void> {
    const saved = new Map<string, string | undefined>(
      ENV_KEYS.map((key) => [key, process.env[key]]),
    );
    try {
      for (const key of ENV_KEYS) {
        const value = overrides[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fn();
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  function captureLogger() {
    const info: Array<{ obj: Record<string, unknown>; msg?: string }> = [];
    const warn: Array<{ obj: Record<string, unknown>; msg?: string }> = [];
    const error: Array<{ obj: Record<string, unknown>; msg?: string }> = [];
    return {
      info,
      warn,
      error,
      logger: {
        info: (obj: Record<string, unknown>, msg?: string) => {
          info.push({ obj, msg });
        },
        warn: (obj: Record<string, unknown>, msg?: string) => {
          warn.push({ obj, msg });
        },
        error: (obj: Record<string, unknown>, msg?: string) => {
          error.push({ obj, msg });
        },
      },
    };
  }

  it("logs at error (not info, no throw) when the nightly backup is not restorable", async () => {
    const database = setup();
    // 60 undated tasks put the canonical document well over the 1000-node
    // restore cap injected below.
    for (let index = 0; index < 60; index += 1) {
      insertTask(database, { title: `Backup node filler ${index}` });
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-nightly-"));
    // buildBackupBytes logs unrestorable exports through the threaded
    // scheduler logger (backup_not_restorable); silence console as a guard.
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const captured = captureLogger();
    try {
      await withBackupEnv(
        {
          BACKUP_DIR: path.join(dir, "backups"),
          SECRETS_DIR: path.join(dir, "secrets"),
          BACKUP_MAX_NODES: "1000",
        },
        async () => {
          await runSchedulerTick(database.sqlite, {
            now: new Date("2026-11-02T12:00:00.000Z"),
            owner: "nightly-backup-test",
            send: false,
            digests: false,
            attachmentSweep: false,
            nightlyBackup: true,
            logger: captured.logger,
          });
        },
      );

      // Two error logs: buildBackupBytes reports backup_not_restorable via
      // the threaded logger, then the nightly wrapper logs its restorability
      // error with the BACKUP_MAX_MB/BACKUP_MAX_NODES hint.
      expect(captured.error).toHaveLength(2);
      expect(captured.error[0]!.msg).toContain("backup_not_restorable");
      const schedulerError = captured.error.find((call) =>
        call.msg?.includes("nightly backup completed but is not restorable"),
      );
      expect(schedulerError).toBeTruthy();
      expect(schedulerError!.msg).toContain("not restorable");
      expect(schedulerError!.msg).toContain("BACKUP_MAX_MB");
      const obj = schedulerError!.obj;
      expect(String(obj["name"])).toMatch(/^morrow-.*\.json$/);
      expect(typeof obj["bytes"]).toBe("number");
      expect(obj["bytes"] as number).toBeGreaterThan(0);
      expect(obj["hint"]).toContain("BACKUP_MAX_MB");
      expect(obj["restorability"]).toMatchObject({
        restorable: false,
        maxNodes: 1000,
      });
      expect(
        (obj["restorability"] as { bytes: number }).bytes,
      ).toBeGreaterThan(0);
      expect(
        captured.info.some((call) => call.msg === "nightly backup completed"),
      ).toBe(false);
      expect(
        captured.warn.some((call) => call.msg === "nightly backup failed"),
      ).toBe(false);
      const run = database.sqlite
        .prepare(
          "SELECT id, bytes, status FROM backup_runs WHERE status = 'nightly'",
        )
        .get() as { id: string; bytes: number; status: string } | undefined;
      expect(run?.status).toBe("nightly");
      expect(run?.id).toBe(obj["backupId"]);
      expect(run?.bytes).toBe(obj["bytes"]);
    } finally {
      consoleSpy.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the info log when the nightly backup is restorable", async () => {
    const database = setup();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-nightly-"));
    const captured = captureLogger();
    try {
      await withBackupEnv(
        {
          BACKUP_DIR: path.join(dir, "backups"),
          SECRETS_DIR: path.join(dir, "secrets"),
        },
        async () => {
          await runSchedulerTick(database.sqlite, {
            now: new Date("2026-11-02T12:00:00.000Z"),
            owner: "nightly-backup-test",
            send: false,
            digests: false,
            attachmentSweep: false,
            nightlyBackup: true,
            logger: captured.logger,
          });
        },
      );

      expect(captured.error).toHaveLength(0);
      const completed = captured.info.filter(
        (call) => call.msg === "nightly backup completed",
      );
      expect(completed).toHaveLength(1);
      expect(typeof completed[0]!.obj["backupId"]).toBe("string");
      expect(completed[0]!.obj["bytes"] as number).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

describe("audit scheduler reminder-disabled, retention, recurring all-day", () => {
  it("skips tasks whose explicit reminder was disabled", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "No reminder",
      dueAt: "2026-11-02T09:00:00.000Z",
      timezone: "UTC",
    });
    database.sqlite
      .prepare("UPDATE tasks SET reminder_disabled = 1 WHERE id = ?")
      .run(taskId);
    const result = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T12:00:00.000Z"),
    });
    expect(result.deliveriesInserted).toBe(0);
    expect(count(database, "deliveries", "WHERE task_id = ?", taskId)).toBe(0);
  });

  it("delivers shared recurring all-day reminders at each recipient's local time", () => {
    const database = setup();
    const memberId = "01900000-0000-7000-8000-000000000002";
    const memberSubId = "01900000-0000-7000-8000-0000000000bb";
    const listId = "01900000-0000-7000-8000-0000000000cc";
    const now = "2026-01-01T00:00:00.000Z";
    database.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, timezone, created_at, updated_at)
         VALUES (?, 'member', 'not-a-real-hash', 'Pacific/Auckland', ?, ?)`,
      )
      .run(memberId, now, now);
    insertSubscription(database);
    insertSubscription(database, {
      id: memberSubId,
      userId: memberId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-endpoint",
    });
    database.sqlite
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Shared recurring all-day', 'V00000000000000', 0, 1, ?, ?)`,
      )
      .run(listId, USER_ID, now, now);
    database.sqlite
      .prepare(
        `INSERT INTO list_members (list_id, user_id, role, created_at)
         VALUES (?, ?, 'member', ?)`,
      )
      .run(listId, memberId, now);
    const taskId = insertTask(database, {
      title: "Shared recurring birthday",
      listId,
      allDay: true,
      timezone: null,
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-03",
      nextOccurrenceAt: "2026-11-03T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-03",
    });
    // 09:30 on 3 Nov in Auckland (UTC+13) is 20:30 on 2 Nov UTC.
    enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T20:30:00.000Z"),
    });
    let rows = database.sqlite
      .prepare(
        "SELECT subscription_id, status FROM deliveries WHERE task_id = ? ORDER BY created_at",
      )
      .all(taskId) as Array<{ subscription_id: string; status: string }>;
    expect(rows).toEqual([{ subscription_id: memberSubId, status: "pending" }]);
    // Owner UTC 09:00 arrives later; member row is not duplicated.
    enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T09:00:00.000Z"),
    });
    rows = database.sqlite
      .prepare(
        "SELECT subscription_id FROM deliveries WHERE task_id = ? ORDER BY subscription_id",
      )
      .all(taskId) as Array<{ subscription_id: string }>;
    expect(rows.map((row) => row.subscription_id)).toEqual(
      [SUB_ID, memberSubId].sort(),
    );
    const task = getTask(database, taskId);
    expect(task["next_occurrence_at"]).toBe("2026-11-03T09:00:00.000Z");
  });

  it("honors an early explicit remind_at on an all-day recurring series", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Explicit early all-day recurring",
      allDay: true,
      timezone: null,
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-03",
      dueDate: "2026-11-03",
      nextOccurrenceAt: "2026-11-03T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-03",
      remindAt: "2026-11-03T08:00:00.000Z",
    });

    const early = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T08:00:00.000Z"),
    });
    expect(early.deliveriesInserted).toBe(1);
    expect(
      count(
        database,
        "deliveries",
        "WHERE task_id = ? AND occurrence_key = '2026-11-03'",
        taskId,
      ),
    ).toBe(1);

    const boundary = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T09:00:00.000Z"),
    });
    expect(boundary.deliveriesInserted).toBe(0);
  });

  it("defers an all-day recurring series when explicit remind_at is after the boundary", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Explicit late all-day recurring",
      allDay: true,
      timezone: null,
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-03",
      dueDate: "2026-11-03",
      nextOccurrenceAt: "2026-11-03T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-03",
      remindAt: "2026-11-03T10:00:00.000Z",
    });

    const boundary = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T09:00:00.000Z"),
    });
    expect(boundary.deliveriesInserted).toBe(0);
    const due = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T10:00:00.000Z"),
    });
    expect(due.deliveriesInserted).toBe(1);
    expect(
      count(
        database,
        "deliveries",
        "WHERE task_id = ? AND occurrence_key = '2026-11-03'",
        taskId,
      ),
    ).toBe(1);
  });

  it("defers a timed recurring occurrence with a positive offset until remind_at", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Positive offset recurring",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T09:00:00",
      timezone: "UTC",
      nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T09:00:00",
      remindAt: "2026-11-02T09:10:00.000Z",
      remindOffsetMinutes: 10,
    });

    const early = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T09:00:00.000Z"),
    });
    expect(early.deliveriesInserted).toBe(0);
    const stillEarly = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T09:05:00.000Z"),
    });
    expect(stillEarly.deliveriesInserted).toBe(0);
    const due = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-02T09:10:00.000Z"),
    });
    expect(due.deliveriesInserted).toBe(1);
    expect(
      count(
        database,
        "deliveries",
        "WHERE task_id = ? AND occurrence_key = '2026-11-02T09:00:00.000Z'",
        taskId,
      ),
    ).toBe(1);
    expect(getTask(database, taskId)["next_occurrence_at"]).toBe(
      "2026-11-02T09:00:00.000Z",
    );
  });

  it("does not mark or digest a timed recurring catch-up occurrence before its positive-offset remind_at", () => {
    const database = setup();
    insertSubscription(database);
    const taskId = insertTask(database, {
      title: "Positive offset catch-up",
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-02T09:00:00",
      timezone: "UTC",
      nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-02T09:00:00",
      remindAt: "2026-11-02T09:10:00.000Z",
      remindOffsetMinutes: 10,
    });

    // The stored boundary and remind_at belong to Nov 2; Nov 3's reminder
    // instant is 09:10, so a tick at 09:05 must not include Nov 3.
    const early = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T09:05:00.000Z"),
    });
    expect(early.digests).toBe(0);
    expect(early.missedInserted).toBe(0);
    expect(early.deliveriesInserted).toBe(1);
    expect(
      database.sqlite
        .prepare(
          "SELECT occurrence_key, kind FROM deliveries WHERE task_id = ? ORDER BY occurrence_key",
        )
        .all(taskId),
    ).toEqual([
      {
        occurrence_key: "2026-11-02T09:00:00.000Z",
        kind: "reminder",
      },
    ]);
    expect(
      count(
        database,
        "task_completions",
        "WHERE task_id = ? AND status = 'missed'",
        taskId,
      ),
    ).toBe(0);

    const due = enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T09:10:00.000Z"),
    });
    expect(due.digests).toBe(1);
    expect(due.missedInserted).toBe(2);
    expect(
      count(
        database,
        "deliveries",
        "WHERE task_id = ? AND kind = 'digest' AND occurrence_key = '2026-11-03T09:00:00.000Z'",
        taskId,
      ),
    ).toBe(1);
  });

  it("redistributes a derived recurring all-day reminder per recipient after a removed creator changes timezone", () => {
    const database = setup();
    const ownerId = "01900000-0000-7000-8000-000000000201";
    const creatorId = "01900000-0000-7000-8000-000000000202";
    const memberId = "01900000-0000-7000-8000-000000000203";
    const ownerSubId = "01900000-0000-7000-8000-0000000002a1";
    const memberSubId = "01900000-0000-7000-8000-0000000002a2";
    const listId = "01900000-0000-7000-8000-0000000002b1";
    const now = "2026-01-01T00:00:00.000Z";
    const insertUser = database.sqlite.prepare(
      `INSERT INTO users (id, username, password_hash, timezone, created_at, updated_at)
       VALUES (?, ?, 'not-a-real-hash', ?, ?, ?)`,
    );
    insertUser.run(ownerId, "alice-owner", "America/Los_Angeles", now, now);
    insertUser.run(creatorId, "bob-creator", "Asia/Tokyo", now, now);
    insertUser.run(memberId, "carol-member", "UTC", now, now);
    insertSubscription(database, {
      id: ownerSubId,
      userId: ownerId,
      endpoint: "https://fcm.googleapis.com/fcm/send/owner-la",
    });
    insertSubscription(database, {
      id: memberSubId,
      userId: memberId,
      endpoint: "https://fcm.googleapis.com/fcm/send/member-utc",
    });
    database.sqlite
      .prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Shared recurring all-day', 'V00000000000000', 0, 1, ?, ?)`,
      )
      .run(listId, ownerId, now, now);
    database.sqlite
      .prepare(
        `INSERT INTO list_members (list_id, user_id, role, created_at)
         VALUES (?, ?, 'member', ?)`,
      )
      .run(listId, memberId, now);
    // Bob created the task (09:00 UTC) before Alice removed him from the list
    // and before Bob changed his account timezone to Asia/Tokyo. Rebase skips
    // the task because Bob no longer has access.
    const taskId = insertTask(database, {
      userId: creatorId,
      listId,
      title: "Shared derived all-day series",
      allDay: true,
      timezone: null,
      rrule: "FREQ=DAILY",
      dtstartLocal: "2026-11-03",
      nextOccurrenceAt: "2026-11-03T09:00:00.000Z",
      nextOccurrenceLocal: "2026-11-03",
      remindAt: "2026-11-03T09:00:00.000Z",
      reminderTimeLocal: "09:00:00",
    });

    // 09:00 UTC is Carol's local 09:00, but only 01:00 for Alice in LA.
    enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T09:00:00.000Z"),
    });
    expect(
      database.sqlite
        .prepare(
          "SELECT subscription_id FROM deliveries WHERE task_id = ? ORDER BY subscription_id",
        )
        .all(taskId)
        .map((row) => (row as { subscription_id: string }).subscription_id),
    ).toEqual([memberSubId]);

    // Alice's own 09:00 PST is 17:00 UTC; she gets the occurrence then.
    enqueueDueWork(database.sqlite, {
      now: new Date("2026-11-03T17:00:00.000Z"),
    });
    expect(
      database.sqlite
        .prepare(
          "SELECT subscription_id FROM deliveries WHERE task_id = ? ORDER BY subscription_id",
        )
        .all(taskId)
        .map((row) => (row as { subscription_id: string }).subscription_id),
    ).toEqual([ownerSubId, memberSubId].sort());
  });
});
});
