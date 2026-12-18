/**
 * Restore regressions: explicit primary-owner metadata (fresh and cross-
 * instance), activity snapshot user-id remapping for list undo, and legacy
 * duplicate-Inbox backups whose reparented tasks collide on CalDAV identities.
 */
import { describe, expect, it } from "vitest";
import { openDatabase, type BetterDb, type MorrowDatabase } from "@morrow/db";
import { undoActivity, type ActivityDb } from "@morrow/domain";
import {
  BACKUP_ACTIVITY_LIMIT,
  buildBackupBytes,
  createBackupDocument,
  importBackup,
  readBackupDataFromDb,
  remapBackupPrimaryOwner,
  verifyBackupBytes,
  type BackupData,
  type BackupDb,
  type BackupRow,
} from "../src/backup.js";
import { restoreIntoDb } from "../src/restore.js";

const NOW = "2026-11-02T12:00:00.000Z";
const OLD = "2026-01-01T00:00:00.000Z";
const OLDER = "2025-12-31T00:00:00.000Z";
const OWNER_A = "01900000-0000-7000-8000-0000000000a1";
const MEMBER_B = "01900000-0000-7000-8000-0000000000b2";
const LIVE_OWNER_C = "01900000-0000-7000-8000-0000000000c3";
const LIST_A = "01900000-0000-7000-8000-0000000000d4";
const LIST_B = "01900000-0000-7000-8000-000000000001";
const TASK_A = "01900000-0000-7000-8000-0000000000e5";
const TASK_B = "01900000-0000-7000-8000-0000000000e6";

function open(): MorrowDatabase {
  return openDatabase({ path: ":memory:" });
}

function insertUser(
  database: BetterDb,
  id: string,
  username: string,
  role: "owner" | "member",
): void {
  database
    .prepare(
      `INSERT INTO users
         (id, username, password_hash, role, timezone, rev, created_at, updated_at)
       VALUES (?, ?, 'PW-HASH-TEST', ?, 'UTC', 1, ?, ?)`,
    )
    .run(id, username, role, NOW, NOW);
}

function listRow(overrides: BackupRow): BackupRow {
  return {
    id: LIST_A,
    user_id: OWNER_A,
    name: "Inbox",
    color: null,
    icon: null,
    sort_key: "V00000000000000",
    is_inbox: 1,
    mode: "tasks",
    pinned: 0,
    pinned_order: null,
    header_note: null,
    header_note_collapsed: 0,
    caldav_slug: null,
    created_by: "user",
    updated_by: "user",
    rev: 1,
    created_at: OLD,
    updated_at: OLD,
    deleted_at: null,
    ...overrides,
  };
}

function taskRow(overrides: BackupRow): BackupRow {
  return {
    id: TASK_A,
    user_id: OWNER_A,
    list_id: LIST_A,
    title: "Task",
    notes: null,
    ical_uid: null,
    caldav_href: null,
    ical_sequence: 0,
    status: "open",
    priority: 0,
    due_at: null,
    due_date: null,
    all_day: 0,
    timezone: null,
    remind_at: null,
    reminder_disabled: 0,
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
    sort_key: "",
    created_by: "user",
    updated_by: "user",
    rev: 1,
    created_at: OLD,
    updated_at: OLD,
    deleted_at: null,
    ...overrides,
  };
}

function exceptionRow(overrides: BackupRow): BackupRow {
  return {
    id: "01900000-0000-7000-8000-0000000000a1",
    task_id: TASK_A,
    user_id: OWNER_A,
    recurrence_id: "2026-11-02",
    caldav_href: "task.ics~ex.ics",
    ical_sequence: 0,
    patch_json: "{}",
    status: null,
    completed_at: null,
    ical_extra_json: null,
    rev: 1,
    created_at: OLD,
    updated_at: OLD,
    deleted_at: null,
    ...overrides,
  };
}

function activityRow(overrides: BackupRow): BackupRow {
  return {
    seq: 1,
    batch_id: "batch-1",
    op_id: null,
    actor: "user",
    actor_id: OWNER_A,
    user_id: OWNER_A,
    action: "list.delete",
    entity_type: "list",
    entity_id: LIST_A,
    before_json: null,
    after_json: null,
    summary: "activity",
    created_at: OLD,
    ...overrides,
  };
}

describe("restore primary owner selection", () => {
  it("uses the signed primaryOwnerId for fresh and cross-instance restores even when a member Inbox sorts first", async () => {
    const source = open();
    try {
      insertUser(source.sqlite, OWNER_A, "owner", "owner");
      insertUser(source.sqlite, MEMBER_B, "member", "member");
      const insertList = source.sqlite.prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at, deleted_at)
         VALUES (?, ?, 'Inbox', 'V00000000000000', 1, 1, ?, ?, NULL)`,
      );
      // Member's Inbox sorts first (id ...0001 < ...0002) and is older, so
      // the old heuristic would promote/remap the member instead of the owner.
      insertList.run(LIST_B, MEMBER_B, OLDER, OLDER);
      insertList.run(LIST_A, OWNER_A, OLD, OLD);
      const insertTask = source.sqlite.prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, status, priority, all_day,
            recurrence_mode, clamp_policy, occurrence_seq, missed_count,
            sort_key, rev, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'open', 0, 0, 'schedule', 'skip', 0, 0,
                 'V00000000000000', 1, ?, ?)`,
      );
      insertTask.run(TASK_B, MEMBER_B, LIST_B, "B task", OLDER, OLDER);
      insertTask.run(TASK_A, OWNER_A, LIST_A, "A task", OLD, OLD);

      const built = await buildBackupBytes(source.sqlite, {
        exportedAt: NOW,
      });
      expect(built.document.primaryOwnerId).toBe(OWNER_A);
      expect(verifyBackupBytes(built.bytes).ok).toBe(true);

      const fresh = open();
      try {
        const outcome = restoreIntoDb(
          fresh.sqlite as unknown as BackupDb,
          built.document,
        );
        expect(outcome.stubbedUsers).toEqual([
          `restored-${MEMBER_B.replaceAll("-", "").slice(0, 8)}`,
        ]);
        expect(
          fresh.sqlite
            .prepare("SELECT username, role FROM users WHERE id = ?")
            .get(OWNER_A),
        ).toEqual({ username: "owner", role: "owner" });
        expect(
          fresh.sqlite
            .prepare("SELECT role, username FROM users WHERE id = ?")
            .get(MEMBER_B),
        ).toEqual({
          role: "member",
          username: `restored-${MEMBER_B.replaceAll("-", "").slice(0, 8)}`,
        });
        expect(
          fresh.sqlite
            .prepare("SELECT id, user_id FROM lists ORDER BY id")
            .all(),
        ).toEqual([
          { id: LIST_B, user_id: MEMBER_B },
          { id: LIST_A, user_id: OWNER_A },
        ]);
        expect(
          fresh.sqlite
            .prepare("SELECT id, user_id FROM tasks ORDER BY id")
            .all(),
        ).toEqual([
          { id: TASK_A, user_id: OWNER_A },
          { id: TASK_B, user_id: MEMBER_B },
        ]);
      } finally {
        fresh.close();
      }

      const live = open();
      try {
        insertUser(live.sqlite, LIVE_OWNER_C, "live-owner", "owner");
        const outcome = restoreIntoDb(
          live.sqlite as unknown as BackupDb,
          built.document,
        );
        expect(outcome.stubbedUsers).toEqual([
          `restored-${MEMBER_B.replaceAll("-", "").slice(0, 8)}`,
        ]);
        expect(
          live.sqlite
            .prepare("SELECT id, username, role FROM users ORDER BY id")
            .all(),
        ).toEqual(
          [
            { id: LIVE_OWNER_C, username: "live-owner", role: "owner" },
            {
              id: MEMBER_B,
              username: `restored-${MEMBER_B.replaceAll("-", "").slice(0, 8)}`,
              role: "member",
            },
          ].sort((left, right) => left.id.localeCompare(right.id)),
        );
        // Source owner A's rows are remapped onto live owner C; member B's
        // rows stay with the restored member stub.
        expect(
          live.sqlite
            .prepare("SELECT id, user_id FROM lists ORDER BY id")
            .all(),
        ).toEqual([
          { id: LIST_B, user_id: MEMBER_B },
          { id: LIST_A, user_id: LIVE_OWNER_C },
        ]);
        expect(
          live.sqlite
            .prepare("SELECT id, user_id FROM tasks ORDER BY id")
            .all(),
        ).toEqual([
          { id: TASK_A, user_id: LIVE_OWNER_C },
          { id: TASK_B, user_id: MEMBER_B },
        ]);
        expect(
          live.sqlite.prepare("SELECT id FROM users WHERE id = ?").get(OWNER_A),
        ).toBeUndefined();
      } finally {
        live.close();
      }
    } finally {
      source.close();
    }
  });

  it("falls back to earliest owned-row evidence for legacy backups without metadata", () => {
    const data: BackupData = {
      lists: [
        listRow({
          id: LIST_B,
          user_id: MEMBER_B,
          created_at: OLD,
        }),
        listRow({ id: LIST_A, user_id: OWNER_A, created_at: OLDER }),
      ],
      listMembers: [],
      tags: [],
      dailyNotes: [],
      tasks: [
        taskRow({ id: TASK_A, user_id: OWNER_A, list_id: LIST_A, created_at: OLDER }),
        taskRow({ id: TASK_B, user_id: MEMBER_B, list_id: LIST_B, created_at: OLD }),
      ],
      taskTags: [],
      subtasks: [],
      taskCompletions: [],
      taskRecurrenceExceptions: [],
      settings: {},
      activity: [],
    };
    const { document } = createBackupDocument(data, { exportedAt: NOW });
    expect(document.primaryOwnerId).toBeUndefined();

    const fresh = open();
    try {
      restoreIntoDb(
        fresh.sqlite as unknown as BackupDb,
        document,
      );
      expect(
        fresh.sqlite
          .prepare("SELECT role, username FROM users WHERE id = ?")
          .get(OWNER_A),
      ).toEqual({ role: "owner", username: "owner" });
    } finally {
      fresh.close();
    }
  });
});

describe("restore activity snapshot remapping and list undo", () => {
  it("remaps list.delete snapshot owner ids so cross-instance list undo succeeds", async () => {
    const source = open();
    try {
      insertUser(source.sqlite, OWNER_A, "owner", "owner");
      source.sqlite
        .prepare(
          `INSERT INTO lists
             (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at, deleted_at)
           VALUES (?, ?, 'Projects', 'V00000000000000', 0, 2, ?, ?, ?)`,
        )
        .run(LIST_A, OWNER_A, OLD, NOW, NOW);
      source.sqlite
        .prepare(
          `INSERT INTO tasks
             (id, user_id, list_id, title, status, priority, all_day,
              recurrence_mode, clamp_policy, occurrence_seq, missed_count,
              sort_key, rev, created_at, updated_at)
           VALUES (?, ?, NULL, 'Member task', 'open', 0, 0, 'schedule', 'skip',
                   0, 0, 'V00000000000000', 1, ?, ?)`,
        )
        .run(TASK_A, OWNER_A, OLD, OLD);
      const before = {
        id: LIST_A,
        user_id: OWNER_A,
        name: "Projects",
        sort_key: "V00000000000000",
        is_inbox: 0,
        rev: 1,
        created_at: OLD,
        updated_at: OLD,
        deleted_at: null,
        memberTaskIds: [TASK_A],
      };
      const after = {
        id: LIST_A,
        user_id: OWNER_A,
        name: "Projects",
        sort_key: "V00000000000000",
        is_inbox: 0,
        rev: 2,
        created_at: OLD,
        updated_at: NOW,
        deleted_at: NOW,
      };
      source.sqlite
        .prepare(
          `INSERT INTO activity
             (seq, batch_id, actor, actor_id, user_id, action, entity_type,
              entity_id, before_json, after_json, summary, created_at)
           VALUES (1, 'batch-1', 'user', ?, ?, 'list.delete', 'list', ?, ?, ?, 'deleted', ?)`,
        )
        .run(
          OWNER_A,
          OWNER_A,
          LIST_A,
          JSON.stringify(before),
          JSON.stringify(after),
          OLD,
        );

      const built = await buildBackupBytes(source.sqlite, {
        exportedAt: NOW,
      });
      const target = open();
      try {
        insertUser(target.sqlite, LIVE_OWNER_C, "live-owner", "owner");
        restoreIntoDb(
          target.sqlite as unknown as BackupDb,
          built.document,
        );
        const restored = target.sqlite
          .prepare("SELECT seq, before_json, after_json FROM activity WHERE action = 'list.delete'")
          .get() as { seq: number; before_json: string; after_json: string };
        expect(JSON.parse(restored.before_json)["user_id"]).toBe(LIVE_OWNER_C);
        expect(JSON.parse(restored.after_json)["user_id"]).toBe(LIVE_OWNER_C);
        expect(
          target.sqlite
            .prepare("SELECT user_id, deleted_at FROM lists WHERE id = ?")
            .get(LIST_A),
        ).toEqual({ user_id: LIVE_OWNER_C, deleted_at: NOW });

        const undone = undoActivity(
          target.sqlite as unknown as ActivityDb,
          restored.seq,
          { actor: "user", actorId: LIVE_OWNER_C },
        );
        expect(undone.row["user_id"]).toBe(LIVE_OWNER_C);
        expect(undone.row["deleted_at"]).toBeNull();
        expect(
          target.sqlite
            .prepare("SELECT list_id, user_id FROM tasks WHERE id = ?")
            .get(TASK_A),
        ).toEqual({ list_id: LIST_A, user_id: LIVE_OWNER_C });
      } finally {
        target.close();
      }
    } finally {
      source.close();
    }
  });

  it("remaps membership snapshot userId values and stubs snapshot-only members", async () => {
    const data: BackupData = {
      lists: [listRow({ id: LIST_A, user_id: OWNER_A })],
      listMembers: [],
      tags: [],
      dailyNotes: [],
      tasks: [],
      taskTags: [],
      subtasks: [],
      taskCompletions: [],
      taskRecurrenceExceptions: [],
      settings: {},
      activity: [
        activityRow({
          seq: 1,
          action: "list.unshare",
          entity_id: LIST_A,
          before_json: JSON.stringify({ userId: MEMBER_B, role: "member" }),
          after_json: null,
        }),
        activityRow({
          seq: 2,
          action: "list.unshare",
          entity_id: LIST_A,
          before_json: JSON.stringify({ userId: OWNER_A, role: "member" }),
          after_json: null,
        }),
      ],
    };
    const target = open();
    try {
      insertUser(target.sqlite, LIVE_OWNER_C, "live-owner", "owner");
      const remapped = remapBackupPrimaryOwner(
        target.sqlite as unknown as BackupDb,
        data,
        { primaryOwnerId: OWNER_A },
      );
      expect(JSON.parse(String(remapped.activity[0]?.["before_json"]))).toEqual({
        userId: MEMBER_B,
        role: "member",
      });
      expect(JSON.parse(String(remapped.activity[1]?.["before_json"]))).toEqual({
        userId: LIVE_OWNER_C,
        role: "member",
      });
    } finally {
      target.close();
    }

    const { document } = createBackupDocument(
      {
        ...data,
        activity: [
          activityRow({
            seq: 1,
            action: "list.unshare",
            entity_id: LIST_A,
            before_json: JSON.stringify({ userId: MEMBER_B, role: "member" }),
            after_json: null,
          }),
        ],
      },
      { exportedAt: NOW },
    );
    const fresh = open();
    try {
      const outcome = restoreIntoDb(
        fresh.sqlite as unknown as BackupDb,
        document,
      );
      expect(outcome.stubbedUsers).toContain(
        `restored-${MEMBER_B.replaceAll("-", "").slice(0, 8)}`,
      );
      const restored = fresh.sqlite
        .prepare("SELECT seq FROM activity WHERE action = 'list.unshare'")
        .get() as { seq: number };
      undoActivity(
        fresh.sqlite as unknown as ActivityDb,
        restored.seq,
        { actor: "user", actorId: OWNER_A },
      );
      expect(
        fresh.sqlite
          .prepare("SELECT user_id, role FROM list_members WHERE list_id = ?")
          .get(LIST_A),
      ).toEqual({ user_id: MEMBER_B, role: "member" });
    } finally {
      fresh.close();
    }
  });
});

describe("backup activity cap list-delete journal", () => {
  it("keeps the old list.delete row for a trashed list when capping activity", async () => {
    const source = open();
    try {
      insertUser(source.sqlite, OWNER_A, "owner", "owner");
      source.sqlite
        .prepare(
          `INSERT INTO lists
             (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at, deleted_at)
           VALUES (?, ?, 'Projects', 'V00000000000000', 0, 2, ?, ?, ?)`,
        )
        .run(LIST_A, OWNER_A, OLD, NOW, NOW);
      source.sqlite
        .prepare(
          `INSERT INTO activity
             (seq, batch_id, actor, actor_id, user_id, action, entity_type,
              entity_id, before_json, after_json, summary, created_at)
           VALUES (1, 'batch-1', 'user', ?, ?, 'list.delete', 'list', ?, ?, NULL, 'deleted', ?)`,
        )
        .run(
          OWNER_A,
          OWNER_A,
          LIST_A,
          JSON.stringify({ id: LIST_A, memberTaskIds: [] }),
          OLD,
        );
      const insert = source.sqlite.prepare(
        `INSERT INTO activity
           (batch_id, actor, actor_id, user_id, action, entity_type, entity_id,
            summary, created_at)
         VALUES ('batch-2', 'user', ?, ?, 'task.update', 'task', ?, 'row', ?)`,
      );
      const total = BACKUP_ACTIVITY_LIMIT + 5;
      source.sqlite.transaction(() => {
        for (let i = 0; i < total; i += 1) {
          insert.run(OWNER_A, OWNER_A, `task-${i}`, NOW);
        }
      })();
      const data = readBackupDataFromDb(
        source.sqlite as unknown as BackupDb,
      );
      expect(data.activity).toHaveLength(BACKUP_ACTIVITY_LIMIT + 1);
      expect(data.activity[0]).toMatchObject({
        seq: 1,
        action: "list.delete",
        entity_id: LIST_A,
      });
      const built = await buildBackupBytes(
        source.sqlite as unknown as BackupDb,
        { exportedAt: NOW },
      );
      expect(built.document.activityOldestSeq).toBe(1);
      expect(built.document.activityTotalAtExport).toBe(total + 1);
      expect(verifyBackupBytes(built.bytes).ok).toBe(true);
      const dry = await importBackup(built.bytes, { dryRun: true });
      expect(dry.counts.activity).toBe(BACKUP_ACTIVITY_LIMIT + 1);
    } finally {
      source.close();
    }
  });
});

describe("dedupeInboxLists legacy identity collisions", () => {
  it("repairs colliding tasks when merging duplicate legacy Inboxes", async () => {
    const duplicate = "01900000-0000-7000-8000-0000000000f9";
    const taskDup = "01900000-0000-7000-8000-0000000000fa";
    const taskNull = "01900000-0000-7000-8000-0000000000fb";
    const data: BackupData = {
      lists: [
        listRow({ id: LIST_A, created_at: OLD }),
        listRow({ id: duplicate, created_at: NOW }),
      ],
      listMembers: [
        { list_id: LIST_A, user_id: OWNER_A, role: "owner", created_at: OLD },
        {
          list_id: duplicate,
          user_id: OWNER_A,
          role: "owner",
          created_at: NOW,
        },
      ],
      tags: [],
      dailyNotes: [],
      tasks: [
        taskRow({
          id: TASK_A,
          list_id: LIST_A,
          ical_uid: "dup-uid",
          caldav_href: "dup.ics",
        }),
        taskRow({
          id: taskDup,
          list_id: duplicate,
          title: "Duplicate inbox task",
          ical_uid: "dup-uid",
          caldav_href: "dup.ics",
          created_at: NOW,
        }),
        taskRow({
          id: taskNull,
          list_id: null,
          title: "Virtual inbox task",
          ical_uid: "dup-uid",
          caldav_href: "dup.ics",
          created_at: NOW,
        }),
      ],
      taskTags: [],
      subtasks: [],
      taskCompletions: [],
      taskRecurrenceExceptions: [],
      settings: {},
      activity: [],
    };
    const { bytes, document } = createBackupDocument(data, {
      exportedAt: NOW,
    });
    expect(verifyBackupBytes(bytes).ok).toBe(true);
    expect(document.activityTotalAtExport).toBe(0);

    const dry = await importBackup(bytes, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.counts.tasks).toBe(3);

    const target = open();
    try {
      await importBackup(bytes, {
        db: target.sqlite as unknown as BackupDb,
        dryRun: false,
      });
      expect(
        target.sqlite
          .prepare(
            "SELECT id FROM lists WHERE user_id = ? AND is_inbox = 1 AND deleted_at IS NULL",
          )
          .all(OWNER_A),
      ).toEqual([{ id: LIST_A }]);
      const t1 = target.sqlite
        .prepare("SELECT list_id, ical_uid, caldav_href FROM tasks WHERE id = ?")
        .get(TASK_A) as {
        list_id: string;
        ical_uid: string;
        caldav_href: string;
      };
      const t2 = target.sqlite
        .prepare("SELECT list_id, ical_uid, caldav_href FROM tasks WHERE id = ?")
        .get(taskDup) as {
        list_id: string;
        ical_uid: string;
        caldav_href: string;
      };
      const t3 = target.sqlite
        .prepare("SELECT list_id, ical_uid, caldav_href FROM tasks WHERE id = ?")
        .get(taskNull) as {
        list_id: string | null;
        ical_uid: string;
        caldav_href: string;
      };
      expect(t1).toEqual({
        list_id: LIST_A,
        ical_uid: "dup-uid",
        caldav_href: "dup.ics",
      });
      expect(t2.list_id).toBe(LIST_A);
      expect(t2.ical_uid).toBe(`dup-uid~${taskDup}`);
      expect(t2.caldav_href).toBe(`dup.ics~${taskDup}`);
      expect(t3).toEqual({
        list_id: null,
        ical_uid: "dup-uid",
        caldav_href: "dup.ics",
      });
      expect(target.sqlite.pragma("integrity_check")).toEqual([
        { integrity_check: "ok" },
      ]);
      expect(target.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      target.close();
    }
  });

  it("renames moved tasks that collide with a virtual-Inbox task in the keeper", async () => {
    const duplicate = "01900000-0000-7000-8000-0000000000f8";
    const taskDup = "01900000-0000-7000-8000-0000000000fc";
    const taskNull = "01900000-0000-7000-8000-0000000000fd";
    const data: BackupData = {
      lists: [
        listRow({ id: LIST_A, created_at: OLD }),
        listRow({ id: duplicate, created_at: NOW }),
      ],
      listMembers: [],
      tags: [],
      dailyNotes: [],
      tasks: [
        taskRow({
          id: taskNull,
          list_id: null,
          title: "Virtual inbox task",
          ical_uid: "same-uid",
          caldav_href: "same.ics",
          created_at: OLD,
        }),
        taskRow({
          id: taskDup,
          list_id: duplicate,
          title: "Duplicate inbox task",
          ical_uid: "same-uid",
          caldav_href: "same.ics",
          created_at: NOW,
        }),
      ],
      taskTags: [],
      subtasks: [],
      taskCompletions: [],
      taskRecurrenceExceptions: [],
      settings: {},
      activity: [],
    };
    const { bytes } = createBackupDocument(data, { exportedAt: NOW });
    expect(verifyBackupBytes(bytes).ok).toBe(true);

    const target = open();
    try {
      await importBackup(bytes, {
        db: target.sqlite as unknown as BackupDb,
        dryRun: false,
      });
      const tNull = target.sqlite
        .prepare("SELECT list_id, ical_uid, caldav_href FROM tasks WHERE id = ?")
        .get(taskNull) as {
        list_id: string | null;
        ical_uid: string;
        caldav_href: string;
      };
      const tDup = target.sqlite
        .prepare("SELECT list_id, ical_uid, caldav_href FROM tasks WHERE id = ?")
        .get(taskDup) as {
        list_id: string;
        ical_uid: string;
        caldav_href: string;
      };
      expect(tNull).toEqual({
        list_id: null,
        ical_uid: "same-uid",
        caldav_href: "same.ics",
      });
      expect(tDup.list_id).toBe(LIST_A);
      expect(tDup.ical_uid).toBe(`same-uid~${taskDup}`);
      expect(tDup.caldav_href).toBe(`same.ics~${taskDup}`);
      const matches = target.sqlite
        .prepare(
          `SELECT id FROM tasks
            WHERE user_id = ? AND deleted_at IS NULL
              AND (list_id IS NULL OR list_id = ?)
              AND (caldav_href = ? OR (caldav_href IS NULL AND id || '.ics' = ?))`,
        )
        .all(OWNER_A, LIST_A, "same.ics", "same.ics") as Array<{ id: string }>;
      expect(matches).toEqual([{ id: taskNull }]);
    } finally {
      target.close();
    }
  });

  it("tracks implicit keeper identities when repairing explicit and implicit moved identities", async () => {
    const duplicate = "01900000-0000-7000-8000-0000000000f7";
    const taskDupExplicit = "01900000-0000-7000-8000-0000000000fe";
    const taskDupImplicit = "01900000-0000-7000-8000-0000000000ff";
    const data: BackupData = {
      lists: [
        listRow({ id: LIST_A, created_at: OLD }),
        listRow({ id: duplicate, created_at: NOW }),
      ],
      listMembers: [],
      tags: [],
      dailyNotes: [],
      tasks: [
        // Keeper task relies on implicit `${id}@morrow` / `${id}.ics`.
        taskRow({ id: TASK_A, list_id: LIST_A, created_at: OLD }),
        // Keeper task explicitly claims the identity the moved null row would
        // implicitly resolve to.
        taskRow({
          id: TASK_B,
          list_id: LIST_A,
          ical_uid: `${taskDupImplicit}@morrow`,
          caldav_href: `${taskDupImplicit}.ics`,
          created_at: OLD,
        }),
        taskRow({
          id: taskDupExplicit,
          list_id: duplicate,
          ical_uid: `${TASK_A}@morrow`,
          caldav_href: `${TASK_A}.ics`,
          created_at: NOW,
        }),
        taskRow({
          id: taskDupImplicit,
          list_id: duplicate,
          ical_uid: null,
          caldav_href: null,
          created_at: NOW,
        }),
      ],
      taskTags: [],
      subtasks: [],
      taskCompletions: [],
      taskRecurrenceExceptions: [],
      settings: {},
      activity: [],
    };
    const { bytes } = createBackupDocument(data, { exportedAt: NOW });
    expect(verifyBackupBytes(bytes).ok).toBe(true);

    const target = open();
    try {
      await importBackup(bytes, {
        db: target.sqlite as unknown as BackupDb,
        dryRun: false,
      });
      const rows = target.sqlite
        .prepare(
          "SELECT id, ical_uid, caldav_href FROM tasks WHERE id IN (?, ?, ?, ?)",
        )
        .all(TASK_A, TASK_B, taskDupExplicit, taskDupImplicit) as Array<{
        id: string;
        ical_uid: string | null;
        caldav_href: string | null;
      }>;
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(TASK_A)).toEqual({
        id: TASK_A,
        ical_uid: null,
        caldav_href: null,
      });
      expect(byId.get(TASK_B)).toEqual({
        id: TASK_B,
        ical_uid: `${taskDupImplicit}@morrow`,
        caldav_href: `${taskDupImplicit}.ics`,
      });
      expect(byId.get(taskDupExplicit)).toEqual({
        id: taskDupExplicit,
        ical_uid: `${TASK_A}@morrow~${taskDupExplicit}`,
        caldav_href: `${TASK_A}.ics~${taskDupExplicit}`,
      });
      expect(byId.get(taskDupImplicit)).toEqual({
        id: taskDupImplicit,
        ical_uid: `${taskDupImplicit}@morrow~${taskDupImplicit}`,
        caldav_href: `${taskDupImplicit}.ics~${taskDupImplicit}`,
      });
    } finally {
      target.close();
    }
  });
});

describe("restore primary owner without exported rows", () => {
  it("creates the signed owner stub on fresh restore even when only member rows exist", async () => {
    const data: BackupData = {
      lists: [listRow({ id: LIST_B, user_id: MEMBER_B, created_at: OLD })],
      listMembers: [],
      tags: [],
      dailyNotes: [],
      tasks: [
        taskRow({
          id: TASK_B,
          user_id: MEMBER_B,
          list_id: LIST_B,
          title: "Member task",
          created_at: OLD,
        }),
      ],
      taskTags: [],
      subtasks: [],
      taskCompletions: [],
      taskRecurrenceExceptions: [],
      settings: {},
      activity: [],
    };
    const { document } = createBackupDocument(data, {
      exportedAt: NOW,
      primaryOwnerId: OWNER_A,
    });
    expect(document.primaryOwnerId).toBe(OWNER_A);

    const fresh = open();
    try {
      const outcome = restoreIntoDb(
        fresh.sqlite as unknown as BackupDb,
        document,
      );
      expect(outcome.stubbedUsers).toEqual([
        `restored-${MEMBER_B.replaceAll("-", "").slice(0, 8)}`,
      ]);
      const owner = fresh.sqlite
        .prepare("SELECT username, role, password_hash FROM users WHERE id = ?")
        .get(OWNER_A) as {
        username: string;
        role: string;
        password_hash: string;
      };
      expect(owner).toMatchObject({ username: "owner", role: "owner" });
      expect(owner.password_hash.startsWith("UNUSABLE-RESTORED-")).toBe(true);
      expect(
        fresh.sqlite
          .prepare("SELECT username, role FROM users WHERE id = ?")
          .get(MEMBER_B),
      ).toEqual({
        username: `restored-${MEMBER_B.replaceAll("-", "").slice(0, 8)}`,
        role: "member",
      });
      expect(
        fresh.sqlite.prepare("SELECT user_id FROM lists WHERE id = ?").get(LIST_B),
      ).toEqual({ user_id: MEMBER_B });
      expect(
        fresh.sqlite.prepare("SELECT user_id FROM tasks WHERE id = ?").get(TASK_B),
      ).toEqual({ user_id: MEMBER_B });
    } finally {
      fresh.close();
    }
  });

  it("creates the signed owner stub when the entire backup has no row references", async () => {
    const data: BackupData = {
      lists: [],
      listMembers: [],
      tags: [],
      dailyNotes: [],
      tasks: [],
      taskTags: [],
      subtasks: [],
      taskCompletions: [],
      taskRecurrenceExceptions: [],
      settings: {},
      activity: [],
    };
    const { document } = createBackupDocument(data, {
      exportedAt: NOW,
      primaryOwnerId: OWNER_A,
    });
    const fresh = open();
    try {
      restoreIntoDb(fresh.sqlite as unknown as BackupDb, document);
      expect(
        fresh.sqlite
          .prepare("SELECT username, role FROM users WHERE id = ?")
          .get(OWNER_A),
      ).toEqual({ username: "owner", role: "owner" });
    } finally {
      fresh.close();
    }
  });
});

describe("dedupeInboxLists recurrence-exception href repair", () => {
  it("renames moved exceptions that collide with keeper tasks or exceptions", async () => {
    const duplicate = "01900000-0000-7000-8000-0000000000f9";
    const taskDup = "01900000-0000-7000-8000-0000000000fa";
    const exKeeper = "01900000-0000-7000-8000-0000000000e1";
    const exMoved = "01900000-0000-7000-8000-0000000000e2";
    const exTaskCollision = "01900000-0000-7000-8000-0000000000e3";
    const data: BackupData = {
      lists: [
        listRow({ id: LIST_A, created_at: OLD }),
        listRow({ id: duplicate, created_at: NOW }),
      ],
      listMembers: [],
      tags: [],
      dailyNotes: [],
      tasks: [
        taskRow({
          id: TASK_A,
          list_id: LIST_A,
          ical_uid: "dup-series",
          caldav_href: "dup-series.ics",
          rrule: "RRULE:FREQ=DAILY",
        }),
        taskRow({
          id: taskDup,
          list_id: duplicate,
          title: "Duplicate series",
          ical_uid: "dup-series",
          caldav_href: "dup-series.ics",
          rrule: "RRULE:FREQ=DAILY",
          created_at: NOW,
        }),
      ],
      taskTags: [],
      subtasks: [],
      taskCompletions: [],
      taskRecurrenceExceptions: [
        exceptionRow({
          id: exKeeper,
          task_id: TASK_A,
          recurrence_id: "2026-11-02",
          caldav_href: "dup-series.ics~ex-abc.ics",
          created_at: OLD,
        }),
        exceptionRow({
          id: exMoved,
          task_id: taskDup,
          recurrence_id: "2026-11-02",
          caldav_href: "dup-series.ics~ex-abc.ics",
          created_at: NOW,
        }),
        exceptionRow({
          id: exTaskCollision,
          task_id: taskDup,
          recurrence_id: "2026-11-03",
          caldav_href: "dup-series.ics",
          created_at: NOW,
        }),
      ],
      settings: {},
      activity: [],
    };
    const { bytes, document } = createBackupDocument(data, {
      exportedAt: NOW,
      primaryOwnerId: OWNER_A,
    });
    expect(verifyBackupBytes(bytes).ok).toBe(true);

    const target = open();
    try {
      await importBackup(bytes, {
        db: target.sqlite as unknown as BackupDb,
        dryRun: false,
      });
      expect(
        target.sqlite
          .prepare(
            "SELECT id FROM lists WHERE user_id = ? AND is_inbox = 1 AND deleted_at IS NULL",
          )
          .all(OWNER_A),
      ).toEqual([{ id: LIST_A }]);
      const rows = target.sqlite
        .prepare(
          "SELECT id, task_id, caldav_href FROM task_recurrence_exceptions ORDER BY id",
        )
        .all() as Array<{
        id: string;
        task_id: string;
        caldav_href: string;
      }>;
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(exKeeper)?.caldav_href).toBe(
        "dup-series.ics~ex-abc.ics",
      );
      expect(byId.get(exMoved)?.caldav_href).toBe(
        `dup-series.ics~ex-abc.ics~${exMoved}`,
      );
      expect(byId.get(exTaskCollision)?.caldav_href).toBe(
        `dup-series.ics~${exTaskCollision}`,
      );
      expect(new Set(rows.map((row) => row.caldav_href)).size).toBe(3);
      for (const row of rows) {
        expect(row.caldav_href.length).toBeLessThanOrEqual(512);
        for (const segment of row.caldav_href.split("/")) {
          expect(segment.length).toBeLessThanOrEqual(128);
          expect(segment).not.toBe("");
        }
      }
      expect(target.sqlite.pragma("integrity_check")).toEqual([
        { integrity_check: "ok" },
      ]);
      expect(target.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      target.close();
    }
  });

  it("clamps renamed exception hrefs to normalizeHref segment limits", async () => {
    const duplicate = "01900000-0000-7000-8000-0000000000f9";
    const taskDup = "01900000-0000-7000-8000-0000000000fa";
    const longBase = `${"a".repeat(120)}.ics`;
    const exMoved = "01900000-0000-7000-8000-0000000000e4";
    const data: BackupData = {
      lists: [
        listRow({ id: LIST_A, created_at: OLD }),
        listRow({ id: duplicate, created_at: NOW }),
      ],
      listMembers: [],
      tags: [],
      dailyNotes: [],
      tasks: [
        taskRow({
          id: TASK_A,
          list_id: LIST_A,
          ical_uid: "long-series",
          caldav_href: longBase,
          rrule: "RRULE:FREQ=DAILY",
        }),
        taskRow({
          id: taskDup,
          list_id: duplicate,
          title: "Duplicate long series",
          ical_uid: "long-series",
          caldav_href: longBase,
          rrule: "RRULE:FREQ=DAILY",
          created_at: NOW,
        }),
      ],
      taskTags: [],
      subtasks: [],
      taskCompletions: [],
      taskRecurrenceExceptions: [
        exceptionRow({
          id: exMoved,
          task_id: taskDup,
          caldav_href: longBase,
          created_at: NOW,
        }),
      ],
      settings: {},
      activity: [],
    };
    const { document } = createBackupDocument(data, { exportedAt: NOW });
    const target = open();
    try {
      restoreIntoDb(target.sqlite as unknown as BackupDb, document);
      const row = target.sqlite
        .prepare(
          "SELECT caldav_href FROM task_recurrence_exceptions WHERE id = ?",
        )
        .get(exMoved) as { caldav_href: string };
      expect(row.caldav_href.length).toBeLessThanOrEqual(128);
      expect(row.caldav_href).toContain(exMoved);
      expect(row.caldav_href).not.toBe(longBase);
    } finally {
      target.close();
    }
  });
});
