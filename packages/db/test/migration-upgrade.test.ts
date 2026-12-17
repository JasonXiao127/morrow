import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
  assertMigrationIntegrity,
  databaseIntegrity,
  migrationStatus,
  openDatabase,
  resolveMigrationsFolder,
} from "../src/index.js";

const NOW = "2026-11-02T12:00:00.000Z";
const USER_ID = "01900000-0000-7000-8000-000000000001";
const LIST_ID = "01900000-0000-7000-8000-000000000002";
const TASK_ID = "01900000-0000-7000-8000-000000000003";
const COMPLETION_ID = "01900000-0000-7000-8000-000000000004";

interface Journal {
  version: string;
  dialect: string;
  entries: Array<{
    idx: number;
    version: string;
    when: number;
    tag: string;
    breakpoints: boolean;
  }>;
}

const FULL_JOURNAL = JSON.parse(
  fs.readFileSync(
    path.join(resolveMigrationsFolder(), "meta", "_journal.json"),
    "utf8",
  ),
) as Journal;

let root: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-migration-matrix-"));
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * Build a migrations folder that contains only the first `count` migrations.
 * Opening a fresh DB against it simulates a database created by an older app.
 */
function prefixFolder(count: number): string {
  const dir = path.join(root, `prefix-${count}`);
  fs.mkdirSync(path.join(dir, "meta"), { recursive: true });
  const entries = FULL_JOURNAL.entries.slice(0, count);
  fs.writeFileSync(
    path.join(dir, "meta", "_journal.json"),
    JSON.stringify({ ...FULL_JOURNAL, entries }, null, 2),
  );
  for (const entry of entries) {
    fs.copyFileSync(
      path.join(resolveMigrationsFolder(), `${entry.tag}.sql`),
      path.join(dir, `${entry.tag}.sql`),
    );
  }
  return dir;
}

function insertCoreData(sqlite: Database.Database): void {
  sqlite
    .prepare(
      `INSERT INTO users
        (id, username, password_hash, timezone, created_at, updated_at)
       VALUES (?, 'owner', 'argon2id-placeholder', 'America/New_York', ?, ?)`,
    )
    .run(USER_ID, NOW, NOW);
  sqlite
    .prepare(
      `INSERT INTO lists
        (id, user_id, name, sort_key, is_inbox, created_at, updated_at)
       VALUES (?, ?, 'Inbox', 'V00000000000000', 1, ?, ?)`,
    )
    .run(LIST_ID, USER_ID, NOW, NOW);
  sqlite
    .prepare(
      `INSERT INTO tasks
        (id, user_id, list_id, title, created_at, updated_at)
       VALUES (?, ?, ?, 'Water the plants', ?, ?)`,
    )
    .run(TASK_ID, USER_ID, LIST_ID, NOW, NOW);
  sqlite
    .prepare(
      `INSERT INTO task_completions
        (id, task_id, occurrence_key, status, completed_at, created_at)
       VALUES (?, ?, '2026-11-02T14:00:00.000Z', 'completed', ?, ?)`,
    )
    .run(COMPLETION_ID, TASK_ID, NOW, NOW);
  sqlite
    .prepare(
      `INSERT INTO settings (key, value, updated_at)
       VALUES ('timezone', '"America/New_York"', ?)`,
    )
    .run(NOW);
}

function assertCoreData(sqlite: Database.Database): void {
  const user = sqlite
    .prepare("SELECT username FROM users WHERE id = ?")
    .get(USER_ID) as { username: string } | undefined;
  expect(user?.username).toBe("owner");

  const list = sqlite
    .prepare("SELECT name FROM lists WHERE id = ?")
    .get(LIST_ID) as { name: string } | undefined;
  expect(list?.name).toBe("Inbox");

  const task = sqlite
    .prepare("SELECT title, list_id FROM tasks WHERE id = ?")
    .get(TASK_ID) as { title: string; list_id: string | null } | undefined;
  expect(task?.title).toBe("Water the plants");
  expect(task?.list_id).toBe(LIST_ID);

  const completion = sqlite
    .prepare("SELECT status FROM task_completions WHERE id = ?")
    .get(COMPLETION_ID) as { status: string } | undefined;
  expect(completion?.status).toBe("completed");

  const setting = sqlite
    .prepare("SELECT value FROM settings WHERE key = 'timezone'")
    .get() as { value: string } | undefined;
  expect(JSON.parse(setting?.value ?? "null")).toBe("America/New_York");

  const report = databaseIntegrity(sqlite);
  expect(report.integrity).toEqual(["ok"]);
  expect(report.foreignKeyViolations).toEqual([]);
}

describe("migration upgrade matrix", () => {
  it.each(
    FULL_JOURNAL.entries.map(
      (entry, index) => [index + 1, entry.tag] as const,
    ),
  )(
    "preserves core data when upgrading from migration %i (%s) to current",
    (count) => {
      const dir = fs.mkdtempSync(path.join(root, `upgrade-${count}-`));
      const dbPath = path.join(dir, "morrow.db");
      const prefix = prefixFolder(count);

      const first = openDatabase({ path: dbPath, migrationsFolder: prefix });
      try {
        insertCoreData(first.sqlite);
      } finally {
        first.close();
      }

      const upgraded = openDatabase({
        path: dbPath,
        backupBeforeMigrate: true,
        keepMigrationBackups: 3,
      });
      try {
        assertCoreData(upgraded.sqlite);
        const status = migrationStatus(upgraded.sqlite);
        expect(status.pending).toBe(0);
        expect(status.newer).toBe(false);
        expect(status.appliedCount).toBe(FULL_JOURNAL.entries.length);

        const backups = fs
          .readdirSync(dir)
          .filter((name) => name.startsWith("morrow.db.pre-migration-"));
        if (count < FULL_JOURNAL.entries.length) {
          expect(backups.length).toBeGreaterThanOrEqual(1);
          const backup = new Database(path.join(dir, backups[0]!), {
            readonly: true,
          });
          try {
            const row = backup
              .prepare("SELECT title FROM tasks WHERE id = ?")
              .get(TASK_ID) as { title: string } | undefined;
            expect(row?.title).toBe("Water the plants");
          } finally {
            backup.close();
          }
        } else {
          expect(backups).toEqual([]);
        }
      } finally {
        upgraded.close();
      }
    },
  );

  it("keeps only the configured number of pre-migration snapshots", async () => {
    const dir = fs.mkdtempSync(path.join(root, "retention-"));
    const dbPath = path.join(dir, "morrow.db");
    const first = openDatabase({
      path: dbPath,
      migrationsFolder: prefixFolder(1),
    });
    try {
      insertCoreData(first.sqlite);
    } finally {
      first.close();
    }

    for (const count of [2, 3, 4]) {
      const handle = openDatabase({
        path: dbPath,
        migrationsFolder: prefixFolder(count),
        backupBeforeMigrate: true,
        keepMigrationBackups: 2,
      });
      handle.close();
    }

    const backups = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith("morrow.db.pre-migration-"));
    expect(backups.length).toBe(2);
  });
});

describe("schema compatibility guard", () => {
  it("refuses to open a database with a migration newer than the app", () => {
    const dir = fs.mkdtempSync(path.join(root, "newer-"));
    const dbPath = path.join(dir, "morrow.db");
    const first = openDatabase({ path: dbPath });
    try {
      first.sqlite
        .prepare(
          "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('future', ?)",
        )
        .run(Number.MAX_SAFE_INTEGER);
    } finally {
      first.close();
    }

    expect(() => openDatabase({ path: dbPath })).toThrow(/newer than this app/i);

    const inspect = new Database(dbPath, { readonly: true });
    try {
      expect(inspect.prepare("SELECT COUNT(*) AS n FROM users").get()).toEqual({
        n: 0,
      });
    } finally {
      inspect.close();
    }
  });
});

describe("inbox normalization migration", () => {
  it("keeps the earliest inbox, reparents tasks/members, and enforces one active inbox", () => {
    const dir = fs.mkdtempSync(path.join(root, "inbox-normalize-"));
    const dbPath = path.join(dir, "morrow.db");
    const keeper = "01900000-0000-7000-8000-0000000000a1";
    const duplicate = "01900000-0000-7000-8000-0000000000a2";
    const taskA = "01900000-0000-7000-8000-0000000000a3";
    const taskB = "01900000-0000-7000-8000-0000000000a4";

    const legacy = openDatabase({
      path: dbPath,
      migrationsFolder: prefixFolder(19),
    });
    try {
      legacy.sqlite
        .prepare(
          `INSERT INTO users (id, username, password_hash, timezone, role, created_at, updated_at)
           VALUES (?, 'owner', 'hash', 'UTC', 'owner', ?, ?)`,
        )
        .run(USER_ID, NOW, NOW);
      const insertList = legacy.sqlite.prepare(
        `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, created_at, updated_at)
         VALUES (?, ?, 'Inbox', 'V00000000000000', 1, ?, ?)`,
      );
      insertList.run(keeper, USER_ID, "2026-01-01T00:00:00.000Z", NOW);
      insertList.run(duplicate, USER_ID, "2026-01-02T00:00:00.000Z", NOW);
      const insertTask = legacy.sqlite.prepare(
        `INSERT INTO tasks (id, user_id, list_id, title, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      insertTask.run(taskA, USER_ID, keeper, "A", NOW, NOW);
      insertTask.run(taskB, USER_ID, duplicate, "B", NOW, NOW);
      const insertMember = legacy.sqlite.prepare(
        `INSERT INTO list_members (list_id, user_id, role, created_at)
         VALUES (?, ?, 'member', ?)`,
      );
      insertMember.run(keeper, USER_ID, NOW);
      insertMember.run(duplicate, USER_ID, NOW);
    } finally {
      legacy.close();
    }

    const upgraded = openDatabase({ path: dbPath });
    try {
      const inboxes = upgraded.sqlite
        .prepare(
          "SELECT id FROM lists WHERE user_id = ? AND is_inbox = 1 AND deleted_at IS NULL",
        )
        .all(USER_ID) as Array<{ id: string }>;
      expect(inboxes).toHaveLength(1);
      expect(inboxes[0]?.id).toBe(keeper);

      const tasks = upgraded.sqlite
        .prepare("SELECT id, list_id FROM tasks WHERE id IN (?, ?) ORDER BY id")
        .all(taskA, taskB) as Array<{ id: string; list_id: string }>;
      expect(tasks.every((task) => task.list_id === keeper)).toBe(true);

      const members = upgraded.sqlite
        .prepare("SELECT list_id FROM list_members WHERE user_id = ?")
        .all(USER_ID) as Array<{ list_id: string }>;
      expect(members.map((member) => member.list_id)).toEqual([keeper]);

      const duplicateRow = upgraded.sqlite
        .prepare("SELECT is_inbox, deleted_at FROM lists WHERE id = ?")
        .get(duplicate) as { is_inbox: number; deleted_at: string | null };
      expect(duplicateRow.is_inbox).toBe(0);
      expect(duplicateRow.deleted_at).toBeTruthy();

      expect(() =>
        upgraded.sqlite
          .prepare(
            `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, created_at, updated_at)
             VALUES ('01900000-0000-7000-8000-0000000000a5', ?, 'Second', '', 1, ?, ?)`,
          )
          .run(USER_ID, NOW, NOW),
      ).toThrow(/UNIQUE/);
    } finally {
      upgraded.close();
    }
  });
});

describe("legacy identity collision repairs", () => {
  it("repairs a 0010 suffixed-identity collision without aborting the upgrade", () => {
    const dir = fs.mkdtempSync(path.join(root, "identity-0010-collision-"));
    const dbPath = path.join(dir, "morrow.db");
    const memberId = "01900000-0000-7000-8000-0000000000e2";
    const sharedList = "01900000-0000-7000-8000-0000000000e3";
    const otherList = "01900000-0000-7000-8000-0000000000e4";
    const taskFirst = "01900000-0000-7000-8000-0000000000e5";
    const taskSecond = "01900000-0000-7000-8000-0000000000e6";
    const taskCrafted = "01900000-0000-7000-8000-0000000000e7";

    const legacy = openDatabase({
      path: dbPath,
      migrationsFolder: prefixFolder(9),
    });
    try {
      legacy.sqlite
        .prepare(
          `INSERT INTO users (id, username, password_hash, timezone, role, created_at, updated_at)
           VALUES (?, 'owner', 'hash', 'UTC', 'owner', ?, ?)`,
        )
        .run(USER_ID, NOW, NOW);
      legacy.sqlite
        .prepare(
          `INSERT INTO users (id, username, password_hash, timezone, role, created_at, updated_at)
           VALUES (?, 'member', 'hash', 'UTC', 'member', ?, ?)`,
        )
        .run(memberId, NOW, NOW);
      legacy.sqlite
        .prepare(
          `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, created_at, updated_at)
           VALUES (?, ?, 'Shared', 'A', 0, ?, ?)`,
        )
        .run(sharedList, USER_ID, NOW, NOW);
      legacy.sqlite
        .prepare(
          `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, created_at, updated_at)
           VALUES (?, ?, 'Other', 'B', 0, ?, ?)`,
        )
        .run(otherList, memberId, NOW, NOW);
      const insertTask = legacy.sqlite.prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, ical_uid, caldav_href, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertTask.run(
        taskFirst,
        USER_ID,
        sharedList,
        "A",
        "x",
        "h",
        "2026-01-01T00:00:00.000Z",
        NOW,
      );
      insertTask.run(
        taskSecond,
        memberId,
        sharedList,
        "B",
        "x",
        "h",
        "2026-01-02T00:00:00.000Z",
        NOW,
      );
      // The suffixed value 0010 would generate already exists for the same
      // user under the old per-user index.
      insertTask.run(
        taskCrafted,
        memberId,
        otherList,
        "C",
        `x~${taskSecond}`,
        `h~${taskSecond}`,
        "2026-01-03T00:00:00.000Z",
        NOW,
      );
    } finally {
      legacy.close();
    }

    const upgraded = openDatabase({ path: dbPath });
    try {
      const rows = upgraded.sqlite
        .prepare(
          "SELECT id, ical_uid, caldav_href FROM tasks ORDER BY id",
        )
        .all() as Array<{
        id: string;
        ical_uid: string;
        caldav_href: string;
      }>;
      expect(rows).toHaveLength(3);
      const first = rows.find((row) => row.id === taskFirst)!;
      const second = rows.find((row) => row.id === taskSecond)!;
      const crafted = rows.find((row) => row.id === taskCrafted)!;
      expect(first.ical_uid).toBe("x");
      expect(first.caldav_href).toBe("h");
      expect(crafted.ical_uid).toBe(`x~${taskSecond}`);
      expect(crafted.caldav_href).toBe(`h~${taskSecond}`);
      expect(second.ical_uid).not.toBe("x");
      expect(second.ical_uid).not.toBe(`x~${taskSecond}`);
      expect(second.caldav_href).not.toBe("h");
      expect(second.caldav_href).not.toBe(`h~${taskSecond}`);
      const indexes = (
        upgraded.sqlite.pragma("index_list('tasks')") as Array<{ name: string }>
      ).map((index) => index.name);
      expect(indexes).toEqual(
        expect.arrayContaining([
          "tasks_collection_ical_uid_unique",
          "tasks_collection_caldav_href_unique",
        ]),
      );
      expect(indexes).not.toContain("tasks_user_ical_uid_unique");
      expect(indexes).not.toContain("tasks_user_caldav_href_unique");
      expect(databaseIntegrity(upgraded.sqlite).foreignKeyViolations).toEqual(
        [],
      );
    } finally {
      upgraded.close();
    }
  });

  it("repairs a 0020 duplicate-Inbox task collision across keeper and virtual scopes", () => {
    const dir = fs.mkdtempSync(path.join(root, "inbox-0020-collision-"));
    const dbPath = path.join(dir, "morrow.db");
    const keeper = "01900000-0000-7000-8000-0000000000f1";
    const duplicate = "01900000-0000-7000-8000-0000000000f2";
    const duplicate2 = "01900000-0000-7000-8000-0000000000f3";
    const taskKeeper = "01900000-0000-7000-8000-0000000000f4";
    const taskDup = "01900000-0000-7000-8000-0000000000f5";
    const taskDup2 = "01900000-0000-7000-8000-0000000000f6";
    const taskNull = "01900000-0000-7000-8000-0000000000f7";

    const legacy = openDatabase({
      path: dbPath,
      migrationsFolder: prefixFolder(19),
    });
    try {
      legacy.sqlite
        .prepare(
          `INSERT INTO users (id, username, password_hash, timezone, role, created_at, updated_at)
           VALUES (?, 'owner', 'hash', 'UTC', 'owner', ?, ?)`,
        )
        .run(USER_ID, NOW, NOW);
      const insertList = legacy.sqlite.prepare(
        `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, created_at, updated_at)
         VALUES (?, ?, 'Inbox', 'V00000000000000', 1, ?, ?)`,
      );
      insertList.run(keeper, USER_ID, "2026-01-01T00:00:00.000Z", NOW);
      insertList.run(duplicate, USER_ID, "2026-01-02T00:00:00.000Z", NOW);
      insertList.run(duplicate2, USER_ID, "2026-01-03T00:00:00.000Z", NOW);
      const insertTask = legacy.sqlite.prepare(
        `INSERT INTO tasks
           (id, user_id, list_id, title, ical_uid, caldav_href, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertTask.run(
        taskKeeper,
        USER_ID,
        keeper,
        "Keeper",
        "dup-uid",
        "dup.ics",
        "2026-01-01T00:00:00.000Z",
        NOW,
      );
      insertTask.run(
        taskDup,
        USER_ID,
        duplicate,
        "Duplicate",
        "dup-uid",
        "dup.ics",
        "2026-01-02T00:00:00.000Z",
        NOW,
      );
      insertTask.run(
        taskDup2,
        USER_ID,
        duplicate2,
        "Duplicate 2",
        "dup-uid",
        "dup.ics",
        "2026-01-03T00:00:00.000Z",
        NOW,
      );
      insertTask.run(
        taskNull,
        USER_ID,
        null,
        "Virtual inbox",
        "dup-uid",
        "dup.ics",
        "2026-01-04T00:00:00.000Z",
        NOW,
      );
    } finally {
      legacy.close();
    }

    const upgraded = openDatabase({ path: dbPath });
    try {
      const inboxes = upgraded.sqlite
        .prepare(
          "SELECT id FROM lists WHERE user_id = ? AND is_inbox = 1 AND deleted_at IS NULL",
        )
        .all(USER_ID) as Array<{ id: string }>;
      expect(inboxes).toEqual([{ id: keeper }]);
      const duplicates = upgraded.sqlite
        .prepare(
          "SELECT id, is_inbox, deleted_at FROM lists WHERE id IN (?, ?) ORDER BY id",
        )
        .all(duplicate, duplicate2) as Array<{
        id: string;
        is_inbox: number;
        deleted_at: string | null;
      }>;
      expect(duplicates).toEqual([
        { id: duplicate, is_inbox: 0, deleted_at: expect.any(String) },
        { id: duplicate2, is_inbox: 0, deleted_at: expect.any(String) },
      ]);
      const tasks = upgraded.sqlite
        .prepare(
          "SELECT id, list_id, ical_uid, caldav_href FROM tasks ORDER BY id",
        )
        .all() as Array<{
        id: string;
        list_id: string | null;
        ical_uid: string;
        caldav_href: string;
      }>;
      expect(tasks).toHaveLength(4);
      const byId = new Map(tasks.map((task) => [task.id, task]));
      expect(byId.get(taskKeeper)).toMatchObject({
        list_id: keeper,
        ical_uid: "dup-uid",
        caldav_href: "dup.ics",
      });
      expect(byId.get(taskNull)).toMatchObject({
        list_id: null,
        ical_uid: "dup-uid",
        caldav_href: "dup.ics",
      });
      for (const movedId of [taskDup, taskDup2]) {
        const moved = byId.get(movedId)!;
        expect(moved.list_id).toBe(keeper);
        expect(moved.ical_uid).not.toBe("dup-uid");
        expect(moved.caldav_href).not.toBe("dup.ics");
      }
      // Keeper and virtual Inbox are distinct collections and may share the
      // original identity; the two reparented tasks got distinct identities.
      expect(
        new Set(tasks.map((task) => `${task.ical_uid}|${task.caldav_href}`))
          .size,
      ).toBe(3);
      expect(databaseIntegrity(upgraded.sqlite).foreignKeyViolations).toEqual(
        [],
      );
    } finally {
      upgraded.close();
    }
  });
});

describe("CalDAV slug migration", () => {
  it("backfills legacy non-UUID ids and enforces unique live slugs per user", () => {
    const dir = fs.mkdtempSync(path.join(root, "caldav-slug-"));
    const dbPath = path.join(dir, "morrow.db");
    const uuidList = "01900000-0000-7000-8000-0000000000b1";
    const slugList = "work";

    const legacy = openDatabase({
      path: dbPath,
      migrationsFolder: prefixFolder(20),
    });
    try {
      legacy.sqlite
        .prepare(
          `INSERT INTO users (id, username, password_hash, timezone, role, created_at, updated_at)
           VALUES (?, 'owner', 'hash', 'UTC', 'owner', ?, ?)`,
        )
        .run(USER_ID, NOW, NOW);
      const insert = legacy.sqlite.prepare(
        `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, created_at, updated_at)
         VALUES (?, ?, ?, '', 0, ?, ?)`,
      );
      insert.run(uuidList, USER_ID, "REST list", NOW, NOW);
      insert.run(slugList, USER_ID, "Legacy Work", NOW, NOW);
    } finally {
      legacy.close();
    }

    const upgraded = openDatabase({ path: dbPath });
    try {
      const rows = upgraded.sqlite
        .prepare("SELECT id, caldav_slug FROM lists ORDER BY id")
        .all() as Array<{ id: string; caldav_slug: string | null }>;
      expect(rows).toEqual([
        { id: uuidList, caldav_slug: null },
        { id: slugList, caldav_slug: "work" },
      ]);
      expect(() =>
        upgraded.sqlite
          .prepare(
            `INSERT INTO lists
               (id, user_id, name, sort_key, is_inbox, caldav_slug, created_at, updated_at)
             VALUES ('01900000-0000-7000-8000-0000000000b2', ?, 'Duplicate', '', 0, 'work', ?, ?)`,
          )
          .run(USER_ID, NOW, NOW),
      ).toThrow(/UNIQUE/);
      // Soft-deleting the row frees the slug for reuse.
      upgraded.sqlite
        .prepare("UPDATE lists SET deleted_at = ? WHERE id = ?")
        .run(NOW, slugList);
      expect(() =>
        upgraded.sqlite
          .prepare(
            `INSERT INTO lists
               (id, user_id, name, sort_key, is_inbox, caldav_slug, created_at, updated_at)
             VALUES ('01900000-0000-7000-8000-0000000000b3', ?, 'Reused', '', 0, 'work', ?, ?)`,
          )
          .run(USER_ID, NOW, NOW),
      ).not.toThrow();
    } finally {
      upgraded.close();
    }
  });
});

describe("mcp token migration", () => {
  it("moves the legacy settings array into mcp_tokens and preserves revocations", () => {
    const dir = fs.mkdtempSync(path.join(root, "mcp-tokens-"));
    const dbPath = path.join(dir, "morrow.db");
    const legacy = openDatabase({
      path: dbPath,
      migrationsFolder: prefixFolder(21),
    });
    try {
      legacy.sqlite
        .prepare(
          `INSERT INTO users (id, username, password_hash, timezone, role, created_at, updated_at)
           VALUES (?, 'owner', 'hash', 'UTC', 'owner', ?, ?)`,
        )
        .run(USER_ID, NOW, NOW);
      legacy.sqlite
        .prepare(
          `INSERT INTO settings (key, value, rev, updated_at, deleted_at)
           VALUES ('mcp.tokens.v1', ?, 1, ?, NULL)`,
        )
        .run(
          JSON.stringify([
            {
              id: "primary",
              name: "env",
              tokenHash: "a".repeat(64),
              scopes: ["read", "write"],
              createdAt: NOW,
              expiresAt: null,
              lastUsedAt: null,
              revokedAt: null,
            },
            {
              id: "old",
              name: "old",
              tokenHash: "b".repeat(64),
              scopes: ["read"],
              createdAt: NOW,
              expiresAt: null,
              lastUsedAt: null,
              revokedAt: NOW,
            },
          ]),
          NOW,
        );
    } finally {
      legacy.close();
    }

    const upgraded = openDatabase({ path: dbPath });
    try {
      const rows = upgraded.sqlite
        .prepare("SELECT id, token_hash, scopes, revoked_at FROM mcp_tokens ORDER BY id")
        .all() as Array<{
        id: string;
        token_hash: string;
        scopes: string;
        revoked_at: string | null;
      }>;
      expect(rows).toEqual([
        {
          id: "old",
          token_hash: "b".repeat(64),
          scopes: '["read"]',
          revoked_at: NOW,
        },
        {
          id: "primary",
          token_hash: "a".repeat(64),
          scopes: '["read","write"]',
          revoked_at: null,
        },
      ]);
      expect(
        upgraded.sqlite
          .prepare("SELECT 1 AS found FROM settings WHERE key = 'mcp.tokens.v1'")
          .get(),
      ).toBeUndefined();
    } finally {
      upgraded.close();
    }
  });
});

describe("migration failure rollback", () => {
  it("keeps the previous schema and core data when a migration fails", () => {
    const dir = fs.mkdtempSync(path.join(root, "bad-migration-"));
    const dbPath = path.join(dir, "morrow.db");
    const first = openDatabase({
      path: dbPath,
      migrationsFolder: prefixFolder(1),
    });
    try {
      insertCoreData(first.sqlite);
    } finally {
      first.close();
    }

    const bad = path.join(root, "bad-migrations");
    fs.mkdirSync(path.join(bad, "meta"), { recursive: true });
    fs.copyFileSync(
      path.join(resolveMigrationsFolder(), "0001_init.sql"),
      path.join(bad, "0001_init.sql"),
    );
    fs.writeFileSync(
      path.join(bad, "0002_bad.sql"),
      'CREATE TABLE "users" ("id" text);',
    );
    fs.writeFileSync(
      path.join(bad, "meta", "_journal.json"),
      JSON.stringify(
        {
          ...FULL_JOURNAL,
          entries: [
            { ...FULL_JOURNAL.entries[0]! },
            {
              idx: 1,
              version: "6",
              when: FULL_JOURNAL.entries[0]!.when + 1,
              tag: "0002_bad",
              breakpoints: true,
            },
          ],
        },
        null,
        2,
      ),
    );

    expect(() => openDatabase({ path: dbPath, migrationsFolder: bad })).toThrow();

    const inspect = new Database(dbPath, { readonly: true });
    try {
      const status = migrationStatus(inspect);
      expect(status.appliedCount).toBe(1);
      expect(inspect.prepare("SELECT COUNT(*) AS n FROM users").get()).toEqual({
        n: 1,
      });
      expect(inspect.prepare("SELECT COUNT(*) AS n FROM tasks").get()).toEqual({
        n: 1,
      });
    } finally {
      inspect.close();
    }
  });
});

describe("migration history integrity", () => {
  const BUNDLED = FULL_JOURNAL.entries.length;

  function scratchMigratedDbPath(name: string): string {
    const dir = fs.mkdtempSync(path.join(root, `${name}-`));
    const dbPath = path.join(dir, "morrow.db");
    const handle = openDatabase({ path: dbPath });
    try {
      const status = migrationStatus(handle.sqlite);
      expect(status.pending).toBe(0);
      expect(status.appliedCount).toBe(BUNDLED);
      expect(status.integrityError).toBeNull();
    } finally {
      handle.close();
    }
    return dbPath;
  }

  it("surfaces a deleted middle journal row and refuses to reopen", () => {
    const dbPath = scratchMigratedDbPath("integrity-deleted");
    const middle = FULL_JOURNAL.entries[5]!;
    const raw = new Database(dbPath);
    try {
      raw
        .prepare("DELETE FROM __drizzle_migrations WHERE created_at = ?")
        .run(middle.when);
    } finally {
      raw.close();
    }

    const inspect = new Database(dbPath, { readonly: true });
    try {
      const status = migrationStatus(inspect);
      // The watermark still reads "up to date" — pending alone cannot see
      // the hole. The count mismatch is the integrity signal.
      expect(status.pending).toBe(0);
      expect(status.newer).toBe(false);
      expect(status.appliedCount).toBe(BUNDLED - 1);
      expect(status.bundledCount).toBe(BUNDLED);
      expect(status.integrityError).toContain(
        `${BUNDLED - 1} applied migration(s)`,
      );
      expect(status.integrityError).toContain(`expected ${BUNDLED} applied`);
      expect(() => assertMigrationIntegrity(inspect)).toThrow(
        /migration history integrity check failed/,
      );
    } finally {
      inspect.close();
    }

    expect(() => openDatabase({ path: dbPath })).toThrow(
      /migration history integrity check failed/,
    );
  });

  it("surfaces extra applied rows beyond the bundled count", () => {
    const dbPath = scratchMigratedDbPath("integrity-extra");
    const latest = FULL_JOURNAL.entries[FULL_JOURNAL.entries.length - 1]!;
    const raw = new Database(dbPath);
    try {
      raw
        .prepare(
          "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('extra', ?)",
        )
        .run(latest.when);
    } finally {
      raw.close();
    }

    const inspect = new Database(dbPath, { readonly: true });
    try {
      const status = migrationStatus(inspect);
      expect(status.pending).toBe(0);
      expect(status.newer).toBe(false);
      expect(status.appliedCount).toBe(BUNDLED + 1);
      expect(status.integrityError).toContain(
        `${BUNDLED + 1} applied migration(s)`,
      );
      expect(status.integrityError).toContain(`expected ${BUNDLED} applied`);
    } finally {
      inspect.close();
    }

    expect(() => openDatabase({ path: dbPath })).toThrow(
      /migration history integrity check failed/,
    );
  });

  it("refuses a same-count dummy swap (wrong when) at pending=0 (D3)", () => {
    const dbPath = scratchMigratedDbPath("integrity-dummy-swap");
    const middle = FULL_JOURNAL.entries[5]!;
    const dummyWhen = middle.when + 12345;
    const raw = new Database(dbPath);
    try {
      raw
        .prepare(
          "UPDATE __drizzle_migrations SET created_at = ? WHERE created_at = ?",
        )
        .run(dummyWhen, middle.when);
    } finally {
      raw.close();
    }

    const inspect = new Database(dbPath, { readonly: true });
    try {
      const status = migrationStatus(inspect);
      // Same count and same watermark — only the sequence check can see it.
      expect(status.pending).toBe(0);
      expect(status.newer).toBe(false);
      expect(status.appliedCount).toBe(BUNDLED);
      expect(status.bundledCount).toBe(BUNDLED);
      expect(status.integrityError).toContain(
        "migration history integrity check failed",
      );
      expect(status.integrityError).toContain(`${BUNDLED} applied migration(s)`);
      expect(status.integrityError).toContain(`expected ${BUNDLED} applied`);
      expect(status.integrityError).toContain(String(dummyWhen));
      expect(status.integrityError).toContain(String(middle.when));
      expect(() => assertMigrationIntegrity(inspect)).toThrow(
        /migration history integrity check failed/,
      );
    } finally {
      inspect.close();
    }

    expect(() => openDatabase({ path: dbPath })).toThrow(
      /migration history integrity check failed/,
    );
  });

  it("warns, not errors, when a fresh database has no journal table yet", () => {
    const raw = new Database(":memory:");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const status = migrationStatus(raw);
      expect(status.applied).toBeNull();
      expect(status.appliedCount).toBe(0);
      expect(status.bundledCount).toBe(BUNDLED);
      expect(status.pending).toBe(BUNDLED);
      expect(status.integrityError).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("no __drizzle_migrations table yet"),
      );
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      raw.close();
    }
  });
});
