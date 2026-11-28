import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { databaseIntegrity, openDatabase } from "@morrow/db";
import {
  BackupVerificationError,
  exportBackup,
  importBackup,
  readBackupDataFromDb,
  verifyBackupBytes,
  type BackupDb,
} from "../src/backup.js";
import {
  computeRestoreDiff,
  restoreIntoDb,
} from "../src/restore.js";
import { memBackupDb, seedSecretsDb } from "./helpers.js";

const NOW = "2026-11-02T12:00:00.000Z";
const TASK_ID = "01900000-0000-7000-8000-000000000003";
const LIST_ID = "01900000-0000-7000-8000-000000000002";
const USER_ID = "01900000-0000-7000-8000-000000000001";

function memDb() {
  return memBackupDb();
}

describe("restore drill: export -> wipe -> import round-trip", () => {
  it("round-trips allowlisted data exactly (export, wipe, import)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-restore-"));
    const source = memDb();
    try {
      seedSecretsDb(source.db);
      const { bytes } = await exportBackup(source.db, {
        backupDir: dir,
        hmacKey: "hmac-key-outside-backup-dir",
        exportedAt: NOW,
      });
      const original = readBackupDataFromDb(source.db);

      // Wipe: a fresh handle with no user data at all.
      const target = memDb();
      try {
        const result = await importBackup(bytes, {
          dryRun: false,
          db: target.db,
          hmacKey: "hmac-key-outside-backup-dir",
        });
        expect(result.dryRun).toBe(false);
        // Exact equality on every allowlisted table + settings.
        expect(readBackupDataFromDb(target.db)).toEqual(original);
      } finally {
        target.close();
      }
    } finally {
      source.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects tampered bytes (sha) and wrong HMAC keys", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-restore-"));
    const source = memDb();
    try {
      seedSecretsDb(source.db);
      const { bytes } = await exportBackup(source.db, {
        backupDir: dir,
        hmacKey: "hmac-key-outside-backup-dir",
        exportedAt: NOW,
      });

      // Flip one content byte (same length, valid JSON, wrong hash).
      const tampered = Buffer.from(bytes);
      const index = tampered.indexOf("Milk");
      expect(index).toBeGreaterThan(-1);
      tampered[index] = "S".charCodeAt(0);
      const bad = verifyBackupBytes(tampered, {
        hmacKey: "hmac-key-outside-backup-dir",
      });
      expect(bad.ok).toBe(false);
      await expect(
        importBackup(tampered, {
          dryRun: true,
          hmacKey: "hmac-key-outside-backup-dir",
        }),
      ).rejects.toThrow(BackupVerificationError);

      // Right bytes, wrong HMAC key → invalid.
      const wrongKey = verifyBackupBytes(bytes, { hmacKey: "wrong-key" });
      expect(wrongKey.ok).toBe(false);
      expect(wrongKey.hmac).toBe("invalid");

      // No key configured → sha still verified, hmac unchecked but ok.
      expect(verifyBackupBytes(bytes).ok).toBe(true);
      expect(verifyBackupBytes(bytes).hmac).toBe("unchecked");
    } finally {
      source.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dryRun diff reports added/updated/deleted + conflicts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-restore-"));
    const source = memDb();
    try {
      seedSecretsDb(source.db);
      const { document } = await exportBackup(source.db, {
        backupDir: dir,
        exportedAt: NOW,
      });

      // Live diverges after the snapshot:
      //  - task title changed (live is NEWER → updated + conflict)
      //  - a brand-new live task (absent in backup → would be deleted)
      //  - list hard-deleted live (present in backup → would be re-added)
      source.db
        .prepare("UPDATE tasks SET title = ?, updated_at = ? WHERE id = ?")
        .run("Silk", "2027-01-01T00:00:00.000Z", TASK_ID);
      source.db
        .prepare(
          `INSERT INTO tasks (id, user_id, title, rev, created_at, updated_at)
           VALUES ('01900000-0000-7000-8000-0000000000aa', ?, 'Live-only', 1, ?, ?)`,
        )
        .run(USER_ID, NOW, NOW);
      source.db.prepare("DELETE FROM lists WHERE id = ?").run(LIST_ID);

      const live = readBackupDataFromDb(source.db);
      const diff = computeRestoreDiff(live, document.data);

      expect(diff.tables.tasks.updated).toEqual([TASK_ID]);
      expect(diff.tables.tasks.deleted).toEqual([
        "01900000-0000-7000-8000-0000000000aa",
      ]);
      expect(diff.tables.lists.added).toEqual([LIST_ID]);
      expect(diff.conflicts).toHaveLength(1);
      expect(diff.conflicts[0]).toMatchObject({
        table: "tasks",
        id: TASK_ID,
        incomingUpdatedAt: NOW,
        liveUpdatedAt: "2027-01-01T00:00:00.000Z",
      });
      expect(diff.totals).toMatchObject({ added: 1, updated: 1, deleted: 1 });
    } finally {
      source.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("remaps a cross-instance backup owner onto the live workspace owner", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-restore-"));
    const source = memDb();
    try {
      seedSecretsDb(source.db);
      const { bytes } = await exportBackup(source.db, {
        backupDir: dir,
        exportedAt: NOW,
      });

      const liveOwnerId = "01900000-0000-7000-8000-0000000000ff";
      const target = memDb();
      try {
        target.db
          .prepare(
            `INSERT INTO users (id, username, password_hash, role, timezone, rev, created_at, updated_at)
             VALUES (?, 'owner', 'PW-HASH-LIVE', 'owner', 'UTC', 1, ?, ?)`,
          )
          .run(liveOwnerId, NOW, NOW);

        await importBackup(bytes, { dryRun: false, db: target.db });

        const list = target.db
          .prepare("SELECT user_id FROM lists WHERE id = ?")
          .get(LIST_ID) as { user_id: string };
        const task = target.db
          .prepare("SELECT user_id FROM tasks WHERE id = ?")
          .get(TASK_ID) as { user_id: string };
        expect(list.user_id).toBe(liveOwnerId);
        expect(task.user_id).toBe(liveOwnerId);
        // The source owner must not become an unusable member stub alongside
        // the live owner.
        expect(
          target.db.prepare("SELECT id FROM users WHERE id = ?").get(USER_ID),
        ).toBeUndefined();
        const users = target.db
          .prepare("SELECT id FROM users ORDER BY id")
          .all() as Array<{ id: string }>;
        expect(users.map((row) => row.id)).toEqual([liveOwnerId]);
      } finally {
        target.close();
      }
    } finally {
      source.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports restored-… stub usernames for additional accounts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-restore-"));
    const source = memDb();
    const memberId = "01900000-0000-7000-8000-0000000000b2";
    try {
      seedSecretsDb(source.db);
      source.db
        .prepare(
          `INSERT INTO users (id, username, password_hash, role, timezone, rev, created_at, updated_at)
           VALUES (?, 'alice', 'PW-HASH-MEMBER', 'member', 'UTC', 1, ?, ?)`,
        )
        .run(memberId, NOW, NOW);
      source.db
        .prepare(
          `INSERT INTO list_members (list_id, user_id, role, created_at)
           VALUES (?, ?, 'member', ?)`,
        )
        .run(LIST_ID, memberId, NOW);
      const { document } = await exportBackup(source.db, {
        backupDir: dir,
        exportedAt: NOW,
      });

      const target = memDb();
      try {
        const outcome = restoreIntoDb(target.db, document);
        const expectedStub = `restored-${memberId.replaceAll("-", "").slice(0, 8)}`;
        expect(outcome.stubbedUsers).toEqual([expectedStub]);
        // The promoted workspace owner is not a stub.
        expect(outcome.stubbedUsers).not.toContain("owner");
        expect(
          target.db
            .prepare("SELECT username, role FROM users WHERE id = ?")
            .get(memberId),
        ).toEqual({ username: expectedStub, role: "member" });
        expect(
          target.db
            .prepare("SELECT username FROM users WHERE role = 'owner'")
            .get(),
        ).toEqual({ username: "owner" });
      } finally {
        target.close();
      }
    } finally {
      source.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restore into a temp DB passes integrity_check + foreign_key_check", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-restore-"));
    const tmpDbPath = path.join(dir, "temp-restore.db");
    const source = memDb();
    try {
      seedSecretsDb(source.db);
      const { document } = await exportBackup(source.db, {
        backupDir: dir,
        exportedAt: NOW,
      });

      // Temp-DB flow: fresh file, migrate-on-open, apply, then check.
      const temp = openDatabase({ path: tmpDbPath });
      try {
        const outcome = restoreIntoDb(temp.sqlite as unknown as BackupDb, document, {
          actor: "test",
          markResetRequired: true,
        });
        expect(outcome.counts.tasks).toBe(1);

        const health = databaseIntegrity(temp.sqlite);
        expect(health.integrity).toEqual(["ok"]);
        expect(health.foreignKeyViolations).toEqual([]);

        // Post-restore cleanup ran: sessions revoked, leases cleared, flags set.
        const sessions = temp.sqlite
          .prepare("SELECT COUNT(*) AS n FROM sessions")
          .get() as { n: number };
        expect(sessions.n).toBe(0);
        const resetFlag = temp.sqlite
          .prepare("SELECT value FROM settings WHERE key = 'login_reset_required'")
          .get() as { value: string } | undefined;
        expect(resetFlag?.value).toBe("true");
        // The fresh restore explains the backup owner through the Inbox list;
        // the stubbed user must carry the owner role, not just the name.
        const restoredOwner = temp.sqlite
          .prepare(
            "SELECT id FROM users WHERE role = 'owner' AND deleted_at IS NULL",
          )
          .get() as { id: string } | undefined;
        expect(restoredOwner?.id).toBe(USER_ID);
      } finally {
        temp.close();
      }
    } finally {
      source.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * The preview diff keys rows by their real identity. Membership and tag links
 * have composite primary keys, so keying them by `id` made every row look
 * unique: a role change read as one deletion plus one addition, and the
 * conflict check never ran. Recurrence exceptions were absent from the diff
 * entirely.
 */
describe("computeRestoreDiff identities", () => {
  function blank(): Parameters<typeof computeRestoreDiff>[0] {
    return {
      lists: [],
      listMembers: [],
      tags: [],
      tasks: [],
      taskTags: [],
      subtasks: [],
      taskCompletions: [],
      taskRecurrenceExceptions: [],
      conversations: [],
      activity: [],
      settings: {},
    } as unknown as Parameters<typeof computeRestoreDiff>[0];
  }

  it("treats a membership role change as an update on the composite key", () => {
    const live = blank();
    const incoming = blank();
    live.listMembers = [
      {
        list_id: LIST_ID,
        user_id: USER_ID,
        role: "member",
        updated_at: NOW,
      },
    ];
    incoming.listMembers = [
      {
        list_id: LIST_ID,
        user_id: USER_ID,
        role: "owner",
        updated_at: NOW,
      },
    ];

    const diff = computeRestoreDiff(live, incoming);
    expect(diff.tables.listMembers.added).toEqual([]);
    expect(diff.tables.listMembers.deleted).toEqual([]);
    expect(diff.tables.listMembers.updated).toEqual([`${LIST_ID}:${USER_ID}`]);
  });

  it("keys task tags by task and tag", () => {
    const live = blank();
    const incoming = blank();
    live.taskTags = [{ task_id: TASK_ID, tag_id: "tag-1", created_at: NOW }];
    incoming.taskTags = [{ task_id: TASK_ID, tag_id: "tag-2", created_at: NOW }];

    const diff = computeRestoreDiff(live, incoming);
    expect(diff.tables.taskTags.added).toEqual([`${TASK_ID}:tag-2`]);
    expect(diff.tables.taskTags.deleted).toEqual([`${TASK_ID}:tag-1`]);
  });

  it("reports recurrence exceptions", () => {
    const live = blank();
    const incoming = blank();
    incoming.taskRecurrenceExceptions = [
      {
        task_id: TASK_ID,
        user_id: USER_ID,
        recurrence_id: "2026-11-02",
        status: "cancelled",
        updated_at: NOW,
      },
    ];

    const diff = computeRestoreDiff(live, incoming);
    expect(diff.tables.taskRecurrenceExceptions.added).toEqual([
      `${TASK_ID}:2026-11-02`,
    ]);
    expect(diff.totals.added).toBe(1);
  });
});
