import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDatabase, type BetterDb } from "@morrow/db";
import {
  recordActivity,
  type ActivityDb,
} from "../src/activity.js";
import type { BackupDb } from "../src/backup.js";
import { runRetention } from "../src/retention.js";
import { maybeRunRetention } from "../src/scheduler.js";
import {
  SEED_NOW,
  SEED_TASK_ID,
  SEED_USER_ID,
  seedSecretsDb,
} from "./helpers.js";

const NOW = new Date("2026-11-02T12:00:00.000Z");
const OLD = "2026-01-01T00:00:00.000Z";
const RECENT = "2026-11-01T00:00:00.000Z";

describe("operational retention", () => {
  it("prunes old logs, keeps recent rows, and never touches core data", () => {
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    try {
      seedSecretsDb(sqlite as unknown as BackupDb);
      sqlite
        .prepare(
          `INSERT INTO agent_conversations
             (id, user_id, title, created_at, updated_at)
           VALUES ('conv-1', ?, 'Chat', ?, ?)`,
        )
        .run(SEED_USER_ID, SEED_NOW, SEED_NOW);

      const insertDelivery = sqlite.prepare(
        `INSERT INTO deliveries
           (id, task_id, occurrence_key, kind, channel, status, created_at, updated_at)
         VALUES (?, ?, ?, 'reminder', 'webpush', ?, ?, ?)`,
      );
      insertDelivery.run(
        "d-old-sent",
        SEED_TASK_ID,
        "occ-old-sent",
        "sent",
        OLD,
        OLD,
      );
      insertDelivery.run(
        "d-old-pending",
        SEED_TASK_ID,
        "occ-old-pending",
        "pending",
        OLD,
        OLD,
      );
      insertDelivery.run(
        "d-recent-sent",
        SEED_TASK_ID,
        "occ-recent-sent",
        "sent",
        RECENT,
        RECENT,
      );

      const insertOperation = sqlite.prepare(
        `INSERT INTO operations (op_id, kind, result_json, created_at)
         VALUES (?, 'task.create', '{}', ?)`,
      );
      insertOperation.run("op-old", OLD);
      insertOperation.run("op-recent", RECENT);

      const insertMessage = sqlite.prepare(
        `INSERT INTO agent_messages
           (id, conversation_id, role, content, created_at)
         VALUES (?, 'conv-1', 'user', ?, ?)`,
      );
      insertMessage.run("msg-old", "old", OLD);
      insertMessage.run("msg-recent", "recent", RECENT);

      const insertProposal = sqlite.prepare(
        `INSERT INTO proposals
           (id, conversation_id, summary, operations_json, payload_hash,
            expires_at, status, created_at, updated_at)
         VALUES (?, 'conv-1', 'p', '[]', 'hash', ?, ?, ?, ?)`,
      );
      insertProposal.run("p-old-expired", OLD, "expired", OLD, OLD);
      insertProposal.run("p-old-pending", OLD, "pending", OLD, OLD);
      insertProposal.run(
        "p-recent-expired",
        RECENT,
        "expired",
        RECENT,
        RECENT,
      );

      sqlite
        .prepare(
          `INSERT INTO sessions
             (id, user_id, token_hash, created_at, last_seen_at,
              expires_at, absolute_expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("s-old-expired", SEED_USER_ID, "hash-old-expired", OLD, OLD, OLD, OLD);
      sqlite
        .prepare(
          `INSERT INTO sessions
             (id, user_id, token_hash, created_at, last_seen_at,
              expires_at, absolute_expires_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "s-old-revoked",
          SEED_USER_ID,
          "hash-old-revoked",
          OLD,
          OLD,
          RECENT,
          RECENT,
          RECENT,
        );

      const activityDb = sqlite as unknown as ActivityDb;
      recordActivity(activityDb, {
        actor: "user",
        actorId: SEED_USER_ID,
        action: "task.create",
        entityType: "task",
        entityId: SEED_TASK_ID,
        createdAt: OLD,
      });
      recordActivity(activityDb, {
        actor: "user",
        actorId: SEED_USER_ID,
        action: "task.update",
        entityType: "task",
        entityId: SEED_TASK_ID,
        createdAt: RECENT,
      });

      const counts = runRetention(sqlite, {
        now: NOW,
        activityRetentionDays: 90,
      });
      expect(counts).toEqual({
        activity: 1,
        deliveries: 1,
        operations: 1,
        agentMessages: 1,
        proposals: 1,
        sessions: 2,
      });

      // Core data and the seeded owner/list/task survive.
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM users").get()).toEqual({
        n: 1,
      });
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM tasks").get()).toEqual({
        n: 1,
      });
      expect(
        sqlite.prepare("SELECT COUNT(*) AS n FROM deliveries").get(),
      ).toEqual({ n: 2 });
      expect(
        sqlite.prepare("SELECT COUNT(*) AS n FROM operations").get(),
      ).toEqual({ n: 1 });
      expect(
        sqlite.prepare("SELECT COUNT(*) AS n FROM agent_messages").get(),
      ).toEqual({ n: 1 });
      expect(
        sqlite.prepare("SELECT COUNT(*) AS n FROM proposals").get(),
      ).toEqual({ n: 2 });
      expect(
        sqlite.prepare("SELECT COUNT(*) AS n FROM sessions").get(),
      ).toEqual({ n: 1 });
    } finally {
      close();
    }
  });
});

describe("batched deliveries prune", () => {
  it("prunes more than one batch of expired terminal rows, keeps fresh and non-terminal rows", () => {
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    try {
      seedSecretsDb(sqlite as unknown as BackupDb);
      const insertDelivery = sqlite.prepare(
        `INSERT INTO deliveries
           (id, task_id, occurrence_key, kind, channel, status, created_at, updated_at)
         VALUES (?, ?, ?, 'reminder', 'webpush', ?, ?, ?)`,
      );
      const terminal = ["sent", "failed", "dead", "skipped", "sent", "failed", "dead"];
      terminal.forEach((status, i) => {
        insertDelivery.run(
          `d-expired-${i}`,
          SEED_TASK_ID,
          `occ-expired-${i}`,
          status,
          OLD,
          OLD,
        );
      });
      // Non-terminal rows are never pruned, however old.
      insertDelivery.run("d-old-pending", SEED_TASK_ID, "occ-old-pending", "pending", OLD, OLD);
      insertDelivery.run("d-old-sending", SEED_TASK_ID, "occ-old-sending", "sending", OLD, OLD);
      // Fresh terminal rows are inside the 90-day window.
      insertDelivery.run("d-recent-sent", SEED_TASK_ID, "occ-recent-sent", "sent", RECENT, RECENT);

      const counts = runRetention(sqlite, {
        now: NOW,
        activityRetentionDays: 90,
        // 7 expired rows at batchSize 3 => three chunks (3 + 3 + 1).
        deliveryBatchSize: 3,
      });
      expect(counts.deliveries).toBe(7);

      const remaining = (
        sqlite.prepare("SELECT id FROM deliveries ORDER BY id ASC").all() as Array<{
          id: string;
        }>
      ).map((row) => row.id);
      expect(remaining).toEqual(["d-old-pending", "d-old-sending", "d-recent-sent"]);

      // Idempotent: a second pass finds nothing left to prune.
      expect(
        runRetention(sqlite, { now: NOW, deliveryBatchSize: 3 }).deliveries,
      ).toBe(0);
    } finally {
      close();
    }
  });
});

describe("retention watermark", () => {
  it("persists the daily prune across a database reopen", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-retention-"));
    const file = path.join(dir, "morrow.db");
    try {
      const first = openDatabase({ path: file });
      recordActivity(first.sqlite as unknown as ActivityDb, {
        action: "task.create",
        createdAt: OLD,
      });
      maybeRunRetention(first.sqlite as unknown as BetterDb, NOW, 90);
      expect(
        first.sqlite
          .prepare("SELECT COUNT(*) AS n FROM activity")
          .get() as { n: number },
      ).toEqual({ n: 0 });
      first.close();

      const second = openDatabase({ path: file });
      recordActivity(second.sqlite as unknown as ActivityDb, {
        action: "task.create",
        createdAt: OLD,
      });
      // One hour later, a reopened process must not prune again.
      maybeRunRetention(
        second.sqlite as unknown as BetterDb,
        new Date(NOW.getTime() + 60 * 60 * 1000),
        90,
      );
      expect(
        second.sqlite
          .prepare("SELECT COUNT(*) AS n FROM activity")
          .get() as { n: number },
      ).toEqual({ n: 1 });
      second.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

describe("retention protects active occurrence dedupe rows", () => {
  it("keeps the terminal row for an open task's active occurrence while pruning unrelated old rows", () => {
    const { sqlite, close } = openDatabase({ path: ":memory:" });
    try {
      seedSecretsDb(sqlite as unknown as BackupDb);
      sqlite
        .prepare("UPDATE tasks SET due_at = ? WHERE id = ?")
        .run("2026-01-01T09:00:00.000Z", SEED_TASK_ID);
      const insertDelivery = sqlite.prepare(
        `INSERT INTO deliveries
           (id, task_id, occurrence_key, kind, channel, status, created_at, updated_at)
         VALUES (?, ?, ?, 'reminder', 'webpush', 'sent', ?, ?)`,
      );
      insertDelivery.run(
        "d-active-fallback",
        SEED_TASK_ID,
        "2026-01-01T09:00:00.000Z",
        OLD,
        OLD,
      );
      insertDelivery.run(
        "d-unrelated-old",
        SEED_TASK_ID,
        "2025-12-01T09:00:00.000Z",
        OLD,
        OLD,
      );
      const counts = runRetention(sqlite, {
        now: NOW,
        activityRetentionDays: 90,
      });
      expect(counts.deliveries).toBe(1);
      const remaining = (
        sqlite.prepare("SELECT id FROM deliveries").all() as Array<{ id: string }>
      ).map((row) => row.id);
      expect(remaining).toEqual(["d-active-fallback"]);
    } finally {
      close();
    }
  });
});
});
