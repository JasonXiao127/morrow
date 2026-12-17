/**
 * Activity rows retain `user_id` (nullable FK to users.id) for the account
 * that caused the write. A multi-account backup can contain a member who is
 * referenced only by retained activity (removed from every list and owning no
 * exported rows). Restore must stub that account like any other referenced
 * user, while leaving null (system/pre-0025) activity user_ids untouched.
 */
import { describe, expect, it } from "vitest";
import {
  assertDocumentAppliesToScratchDb,
  buildBackupBytes,
  createBackupDocument,
  importBackup,
  readBackupDataFromDb,
  remapBackupPrimaryOwner,
  verifyBackupBytes,
  type BackupData,
  type BackupRow,
} from "../src/backup.js";
import { restoreIntoDb } from "../src/restore.js";
import { memBackupDb, seedSecretsDb } from "./helpers.js";

const NOW = "2026-11-02T12:00:00.000Z";
const OWNER_ID = "01900000-0000-7000-8000-000000000001";
const LIST_ID = "01900000-0000-7000-8000-000000000002";
const TASK_ID = "01900000-0000-7000-8000-000000000003";
const MEMBER_ID = "01900000-0000-7000-8000-0000000000b2";
const LIVE_OWNER_ID = "01900000-0000-7000-8000-0000000000ff";
const MEMBER_STUB = `restored-${MEMBER_ID.replaceAll("-", "").slice(0, 8)}`;

function activityRow(overrides: BackupRow): BackupRow {
  return {
    seq: 1,
    batch_id: null,
    op_id: null,
    actor: "user",
    actor_id: null,
    user_id: null,
    action: "task.update",
    entity_type: "task",
    entity_id: TASK_ID,
    before_json: null,
    after_json: null,
    summary: "updated",
    created_at: NOW,
    ...overrides,
  };
}

/** Canonical backup where MEMBER_ID appears only in activity.user_id. */
function backupWithActivityOnlyMember(): BackupData {
  return {
    lists: [
      {
        id: LIST_ID,
        user_id: OWNER_ID,
        name: "Inbox",
        sort_key: "V00000000000000",
        is_inbox: 1,
        mode: "tasks",
        pinned: 0,
        pinned_order: null,
        header_note: null,
        header_note_collapsed: 0,
        caldav_slug: null,
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ],
    listMembers: [],
    tags: [],
    dailyNotes: [],
    tasks: [
      {
        id: TASK_ID,
        user_id: OWNER_ID,
        list_id: LIST_ID,
        title: "Shared task",
        status: "open",
        priority: 0,
        all_day: 0,
        occurrence_seq: 0,
        recurrence_mode: "schedule",
        clamp_policy: "skip",
        missed_count: 0,
        rev: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
      },
    ],
    taskTags: [],
    subtasks: [],
    taskCompletions: [],
    taskRecurrenceExceptions: [],
    settings: { timezone: "UTC" },
    activity: [
      activityRow({
        seq: 1,
        actor_id: OWNER_ID,
        user_id: OWNER_ID,
        action: "task.create",
      }),
      activityRow({
        seq: 2,
        actor_id: MEMBER_ID,
        user_id: MEMBER_ID,
        action: "task.update",
      }),
      // Scheduler/system rows have no acting account (nullable user_id).
      activityRow({
        seq: 3,
        actor: "scheduler",
        actor_id: null,
        user_id: null,
        action: "task.missed",
      }),
    ],
  };
}

function insertLiveOwner(
  db: ReturnType<typeof memBackupDb>["db"],
  id: string,
  username: string,
): void {
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, timezone, rev, created_at, updated_at)
     VALUES (?, ?, 'PW-HASH-LIVE', 'owner', 'UTC', 1, ?, ?)`,
  ).run(id, username, NOW, NOW);
}

describe("backup restore with activity-only member account", () => {
  it("passes dry-run and fresh restore, stubbing the member but not null user_id rows", async () => {
    const { document, bytes } = createBackupDocument(
      backupWithActivityOnlyMember(),
      { exportedAt: NOW },
    );
    expect(verifyBackupBytes(bytes).ok).toBe(true);

    const dry = await importBackup(bytes, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.counts.activity).toBe(3);

    const target = memBackupDb();
    try {
      const applied = await importBackup(bytes, {
        db: target.db,
        dryRun: false,
      });
      expect(applied.dryRun).toBe(false);

      const users = target.db
        .prepare(
          "SELECT id, username, role, password_hash FROM users ORDER BY id",
        )
        .all() as Array<{
        id: string;
        username: string;
        role: string;
        password_hash: string;
      }>;
      expect(users.map((row) => row.id)).toEqual([OWNER_ID, MEMBER_ID].sort());
      expect(users.find((row) => row.id === OWNER_ID)).toMatchObject({
        username: "owner",
        role: "owner",
      });
      const member = users.find((row) => row.id === MEMBER_ID);
      expect(member).toMatchObject({
        username: MEMBER_STUB,
        role: "member",
      });
      expect(member?.password_hash.startsWith("UNUSABLE-RESTORED-")).toBe(true);

      const activity = target.db
        .prepare(
          "SELECT seq, user_id, actor_id FROM activity WHERE seq <= 3 ORDER BY seq",
        )
        .all();
      expect(activity).toEqual([
        { seq: 1, user_id: OWNER_ID, actor_id: OWNER_ID },
        { seq: 2, user_id: MEMBER_ID, actor_id: MEMBER_ID },
        { seq: 3, user_id: null, actor_id: null },
      ]);
      expect(document.data.activity).toHaveLength(3);
      expect(target.db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      target.close();
    }
  });

  it("dry-run preview and live remap keep owner references mapped and member references attached", async () => {
    const { document } = createBackupDocument(
      backupWithActivityOnlyMember(),
      { exportedAt: NOW },
    );
    const target = memBackupDb();
    try {
      insertLiveOwner(target.db, LIVE_OWNER_ID, "owner");

      // Same two steps as POST /api/backup/import?dryRun=1: remap against the
      // live owner, then scratch-apply the remapped document.
      const incoming = remapBackupPrimaryOwner(target.db, document.data);
      expect(incoming.activity[0]).toMatchObject({
        user_id: LIVE_OWNER_ID,
        actor_id: LIVE_OWNER_ID,
      });
      expect(incoming.activity[1]).toMatchObject({
        user_id: MEMBER_ID,
        actor_id: MEMBER_ID,
      });
      expect(incoming.activity[2]).toMatchObject({
        user_id: null,
        actor_id: null,
      });
      assertDocumentAppliesToScratchDb({ ...document, data: incoming });

      const outcome = restoreIntoDb(target.db, document, {
        actor: "user",
        actorId: LIVE_OWNER_ID,
      });
      expect(outcome.stubbedUsers).toEqual([MEMBER_STUB]);

      const owner = target.db
        .prepare("SELECT username, role FROM users WHERE id = ?")
        .get(LIVE_OWNER_ID) as { username: string; role: string };
      expect(owner).toEqual({ username: "owner", role: "owner" });
      expect(
        target.db.prepare("SELECT id FROM users WHERE id = ?").get(OWNER_ID),
      ).toBeUndefined();
      expect(
        target.db
          .prepare("SELECT username, role FROM users WHERE id = ?")
          .get(MEMBER_ID),
      ).toEqual({ username: MEMBER_STUB, role: "member" });

      const activity = target.db
        .prepare(
          "SELECT seq, user_id, actor_id FROM activity WHERE seq <= 3 ORDER BY seq",
        )
        .all();
      expect(activity).toEqual([
        { seq: 1, user_id: LIVE_OWNER_ID, actor_id: LIVE_OWNER_ID },
        { seq: 2, user_id: MEMBER_ID, actor_id: MEMBER_ID },
        { seq: 3, user_id: null, actor_id: null },
      ]);
    } finally {
      target.close();
    }
  });

  it("round-trips a real export with activity-only member and system activity rows", async () => {
    const source = memBackupDb();
    try {
      seedSecretsDb(source.db);
      source.db
        .prepare(
          `INSERT INTO users (id, username, password_hash, role, timezone, rev, created_at, updated_at)
           VALUES (?, 'alice', 'PW-HASH-MEMBER', 'member', 'UTC', 1, ?, ?)`,
        )
        .run(MEMBER_ID, NOW, NOW);
      const insertActivity = source.db.prepare(
        `INSERT INTO activity
           (seq, actor, actor_id, user_id, action, entity_type, entity_id, summary, created_at)
         VALUES (?, ?, ?, ?, ?, 'task', ?, ?, ?)`,
      );
      insertActivity.run(
        10,
        "user",
        MEMBER_ID,
        MEMBER_ID,
        "task.update",
        TASK_ID,
        "member edit",
        NOW,
      );
      insertActivity.run(
        11,
        "scheduler",
        null,
        null,
        "task.missed",
        TASK_ID,
        "system row",
        NOW,
      );

      const built = await buildBackupBytes(source.db, { exportedAt: NOW });
      expect(verifyBackupBytes(built.bytes).ok).toBe(true);
      const original = readBackupDataFromDb(source.db);
      expect(
        original.activity.some(
          (row) => row["user_id"] === MEMBER_ID && row["seq"] === 10,
        ),
      ).toBe(true);

      await importBackup(built.bytes, { dryRun: true });

      const target = memBackupDb();
      try {
        await importBackup(built.bytes, {
          db: target.db,
          dryRun: false,
        });
        expect(readBackupDataFromDb(target.db)).toEqual(original);
        expect(
          target.db
            .prepare("SELECT username, role FROM users WHERE id = ?")
            .get(MEMBER_ID),
        ).toEqual({ username: MEMBER_STUB, role: "member" });
        expect(target.db.pragma("foreign_key_check")).toEqual([]);
      } finally {
        target.close();
      }
    } finally {
      source.close();
    }
  });
});
