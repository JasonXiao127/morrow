/**
 * Morning/weekly briefs are owner-scoped. This regression test pins the
 * isolation rule from plan §0.1: the owner's brief must not count or print a
 * member's private task titles.
 */
import { describe, expect, it } from "vitest";
import { openDatabase } from "@morrow/db";
import {
  digestDueWindows,
  maybeSendDigests,
  taskSummary,
} from "../src/digests.js";

const OWNER_ID = "01900000-0000-7000-8000-000000000101";
const MEMBER_ID = "01900000-0000-7000-8000-000000000102";
const NOW = "2026-11-08T09:00:00.000Z";

function addUser(
  database: ReturnType<typeof openDatabase>,
  id: string,
  username: string,
  role: "owner" | "member",
): void {
  database.sqlite
    .prepare(
      `INSERT INTO users (id, username, password_hash, role, timezone, created_at, updated_at)
       VALUES (?, ?, 'not-a-real-hash', ?, 'UTC', ?, ?)`,
    )
    .run(id, username, role, NOW, NOW);
}

function addTask(
  database: ReturnType<typeof openDatabase>,
  id: string,
  userId: string,
  title: string,
): void {
  database.sqlite
    .prepare(
      `INSERT INTO tasks
         (id, user_id, title, status, priority, all_day, timezone, due_date,
          recurrence_mode, clamp_policy, missed_count, occurrence_seq,
          created_at, updated_at)
       VALUES (?, ?, ?, 'open', 1, 1, 'UTC', '2026-11-08',
               'schedule', 'skip', 0, 0, ?, ?)`,
    )
    .run(id, userId, title, NOW, NOW);
}

function addSetting(
  database: ReturnType<typeof openDatabase>,
  key: string,
  value: unknown,
): void {
  database.sqlite
    .prepare(
      `INSERT INTO settings (key, value, rev, updated_at) VALUES (?, ?, 1, ?)`,
    )
    .run(key, JSON.stringify(value), NOW);
}

describe("digest account scoping", () => {
  it("summarizes only the owner's accessible tasks", async () => {
    const database = openDatabase({ path: ":memory:" });
    try {
      addUser(database, OWNER_ID, "owner", "owner");
      addUser(database, MEMBER_ID, "member", "member");
      addTask(database, "task-owner", OWNER_ID, "Owner digest task");
      addTask(database, "task-member", MEMBER_ID, "Member private digest task");
      addSetting(database, "digest", {
        morning: { enabled: true, time: "00:00" },
        weekly: { enabled: false, day: 1, time: "08:00" },
      });
      // An enabled push subscription makes canSend() true without a paid
      // provider. sendDirectPush skips cleanly when VAPID is unconfigured, so
      // this test never touches the network.
      database.sqlite
        .prepare(
          `INSERT INTO push_subscriptions
             (id, user_id, endpoint, endpoint_hash, p256dh, auth, enabled,
              fail_count, created_at, updated_at)
           VALUES ('digest-scope-sub', ?, ?, 'hash-digest-scope',
                   'p256dh-test', 'auth-test', 1, 0, ?, ?)`,
        )
        .run(
          OWNER_ID,
          "https://fcm.googleapis.com/fcm/send/digest-scope",
          NOW,
          NOW,
        );

      const result = await maybeSendDigests(database.sqlite, new Date(NOW), {
        now: new Date(NOW),
        // Force the unconfigured path so this test never touches the network,
        // regardless of a developer's shell VAPID environment.
        config: {
          enabled: false,
          publicKey: null,
          privateKey: null,
          subject: "mailto:test@example.com",
        },
      });
      expect(result.morning).toBe(true);

      const row = database.sqlite
        .prepare(
          `SELECT after_json FROM activity
            WHERE action = 'brief.morning'
            ORDER BY created_at DESC LIMIT 1`,
        )
        .get() as { after_json: string } | undefined;
      expect(row).toBeDefined();
      const body = (JSON.parse(row!.after_json) as { body: string }).body;
      expect(body).toContain("Owner digest task");
      expect(body).not.toContain("Member private digest task");
      expect(body).toContain("1 due today");
    } finally {
      database.close();
    }
  });
});


describe("digest due windows (pure gate)", () => {
  const settings = {
    morning: { enabled: true, time: "08:00" },
    weekly: { enabled: true, day: 1, time: "08:00" },
  };
  const base = {
    settings,
    localDate: "2026-11-08",
    localTime: "09:00",
    weekday: 0,
    weekKey: "2026-W45",
    lastMorning: null,
    lastWeekly: null,
  };

  it("is not due before the configured time or on the wrong weekday", () => {
    expect(digestDueWindows({ ...base, localTime: "07:59" })).toEqual({
      morning: false,
      weekly: false,
    });
    // 2026-11-08 is a Sunday (weekday 0); weekly is configured for Monday.
    expect(digestDueWindows(base)).toEqual({ morning: true, weekly: false });
    expect(digestDueWindows({ ...base, weekday: 1 })).toEqual({
      morning: true,
      weekly: true,
    });
  });

  it("is not due when the persisted marker already covers this period", () => {
    expect(
      digestDueWindows({ ...base, lastMorning: "2026-11-08" }),
    ).toEqual({ morning: false, weekly: false });
    expect(
      digestDueWindows({
        ...base,
        weekday: 1,
        lastMorning: "2026-11-08",
        lastWeekly: "2026-W45",
      }),
    ).toEqual({ morning: false, weekly: false });
  });
});

describe("digest tick task-load gate", () => {
  it("does not load open tasks outside the window, and does inside it", async () => {
    const database = openDatabase({ path: ":memory:" });
    try {
      addUser(database, OWNER_ID, "owner", "owner");
      addTask(database, "task-gate", OWNER_ID, "Gate task");
      addSetting(database, "digest", {
        morning: { enabled: true, time: "08:00" },
        weekly: { enabled: false, day: 1, time: "08:00" },
      });
      database.sqlite
        .prepare(
          `INSERT INTO push_subscriptions
             (id, user_id, endpoint, endpoint_hash, p256dh, auth, enabled,
              fail_count, created_at, updated_at)
           VALUES ('digest-gate-sub', ?, ?, 'hash-digest-gate',
                   'p256dh-test', 'auth-test', 1, 0, ?, ?)`,
        )
        .run(
          OWNER_ID,
          "https://fcm.googleapis.com/fcm/send/digest-gate",
          NOW,
          NOW,
        );

      // Record every SQL string prepared through the tick; taskSummary is
      // the only caller that selects from `tasks t`.
      const sqls: string[] = [];
      const real = database.sqlite;
      const wrapped = {
        prepare(sql: string) {
          sqls.push(sql);
          const stmt = real.prepare(sql);
          const call =
            (fn: (...args: unknown[]) => unknown) =>
            (...args: unknown[]) =>
              fn(...args);
          return {
            get: call(stmt.get.bind(stmt) as never),
            all: call(stmt.all.bind(stmt) as never),
            run: call(stmt.run.bind(stmt) as never),
          };
        },
      } as unknown as typeof real;

      const options = {
        now: new Date(NOW),
        config: {
          enabled: false,
          publicKey: null,
          privateKey: null,
          subject: "mailto:test@example.com",
        },
      } as const;

      // 03:00 UTC is before the 08:00 morning window: no brief, no task load.
      const early = await maybeSendDigests(
        wrapped,
        new Date("2026-11-08T03:00:00.000Z"),
        options,
      );
      expect(early).toEqual({
        morning: false,
        weekly: false,
        channels: { webpush: 0, external: 0 },
      });
      expect(sqls.some((sql) => sql.includes("FROM tasks t"))).toBe(false);

      // 09:00 UTC is inside the window: unchanged behavior (task load + send).
      sqls.length = 0;
      const due = await maybeSendDigests(
        wrapped,
        new Date("2026-11-08T09:00:00.000Z"),
        options,
      );
      expect(due.morning).toBe(true);
      expect(sqls.some((sql) => sql.includes("FROM tasks t"))).toBe(true);
    } finally {
      database.close();
    }
  });
});

describe("digest week boundary", () => {
  it("starts the week at local midnight in the owner's timezone", () => {
    const database = openDatabase({ path: ":memory:" });
    try {
      addUser(database, OWNER_ID, "owner", "owner");
      database.sqlite
        .prepare("UPDATE users SET timezone = 'America/New_York' WHERE id = ?")
        .run(OWNER_ID);
      addTask(database, "task-week", OWNER_ID, "Week task");
      const insert = database.sqlite.prepare(
        `INSERT INTO task_completions
           (id, task_id, occurrence_key, status, completed_at, source, rev, created_at)
         VALUES (?, 'task-week', ?, 'completed', ?, 'user', 1, ?)`,
      );
      // Saturday 23:00 EST (Sunday 04:00Z) is before this week; Sunday 01:00
      // EST (06:00Z) is inside it. The old UTC-midnight calculation counted
      // both.
      insert.run("c-before", "2026-11-07", "2026-11-08T04:00:00.000Z", "2026-11-08T04:00:00.000Z");
      insert.run("c-inside", "2026-11-08", "2026-11-08T06:00:00.000Z", "2026-11-08T06:00:00.000Z");

      const summary = taskSummary(
        database.sqlite,
        new Date("2026-11-08T09:00:00.000Z"),
        "America/New_York",
        OWNER_ID,
      );
      expect(summary.completedWeek).toBe(1);
      expect(summary.missedWeek).toBe(0);
    } finally {
      database.close();
    }
  });
});

describe("digest delivery failure retry", () => {
  it("does not advance period markers when every push fails, then sends once on success", async () => {
    const database = openDatabase({ path: ":memory:" });
    try {
      addUser(database, OWNER_ID, "owner", "owner");
      addTask(database, "task-digest-failure", OWNER_ID, "Retry brief task");
      addSetting(database, "digest", {
        morning: { enabled: true, time: "00:00" },
        weekly: { enabled: true, day: 0, time: "00:00" },
      });
      database.sqlite
        .prepare(
          `INSERT INTO push_subscriptions
             (id, user_id, endpoint, endpoint_hash, p256dh, auth, enabled,
              fail_count, created_at, updated_at)
           VALUES ('digest-failure-sub', ?, ?, 'hash-digest-failure',
                   'p256dh-test', 'auth-test', 1, 0, ?, ?)`,
        )
        .run(
          OWNER_ID,
          "https://fcm.googleapis.com/fcm/send/digest-failure",
          NOW,
          NOW,
        );

      const config = {
        enabled: true,
        publicKey: "BPublicKeyForTestsOnly",
        privateKey: "PrivateKeyForTestsOnly",
        subject: "mailto:test@example.com",
      };
      let sends = 0;
      const failed = await maybeSendDigests(database.sqlite, new Date(NOW), {
        now: new Date(NOW),
        config,
        transport: {
          async send() {
            sends += 1;
            return { statusCode: 500 };
          },
        },
      });
      expect(failed).toEqual({
        morning: false,
        weekly: false,
        channels: { webpush: 0, external: 0 },
      });
      expect(sends).toBe(2);
      const markersAfterFailure = database.sqlite
        .prepare(
          `SELECT key FROM settings
            WHERE key IN ('digest.lastMorning', 'digest.lastWeekly')
              AND deleted_at IS NULL`,
        )
        .all() as Array<{ key: string }>;
      expect(markersAfterFailure).toEqual([]);
      const briefsAfterFailure = database.sqlite
        .prepare(
          `SELECT COUNT(*) AS n FROM activity
            WHERE action IN ('brief.morning', 'brief.weekly')`,
        )
        .get() as { n: number };
      expect(briefsAfterFailure.n).toBe(0);

      const sent = await maybeSendDigests(database.sqlite, new Date(NOW), {
        now: new Date(NOW),
        config,
        transport: {
          async send() {
            sends += 1;
            return { statusCode: 201 };
          },
        },
      });
      expect(sent).toEqual({
        morning: true,
        weekly: true,
        channels: { webpush: 2, external: 0 },
      });
      expect(sends).toBe(4);
      const markersAfterSuccess = database.sqlite
        .prepare(
          `SELECT key, value FROM settings
            WHERE key IN ('digest.lastMorning', 'digest.lastWeekly')
              AND deleted_at IS NULL
            ORDER BY key`,
        )
        .all() as Array<{ key: string; value: string }>;
      expect(markersAfterSuccess).toHaveLength(2);

      const repeat = await maybeSendDigests(database.sqlite, new Date(NOW), {
        now: new Date(NOW),
        config,
        transport: {
          async send() {
            sends += 1;
            return { statusCode: 201 };
          },
        },
      });
      expect(repeat).toEqual({
        morning: false,
        weekly: false,
        channels: { webpush: 0, external: 0 },
      });
      expect(sends).toBe(4);
    } finally {
      database.close();
    }
  });
});
