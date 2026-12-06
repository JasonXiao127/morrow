/**
 * Morning/weekly briefs are owner-scoped. This regression test pins the
 * isolation rule from plan §0.1: the owner's brief must not count or print a
 * member's private task titles.
 */
import { describe, expect, it } from "vitest";
import { openDatabase } from "@morrow/db";
import { maybeSendDigests, taskSummary } from "../src/digests.js";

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
