/**
 * Unit coverage for the CalDAV change journal: per-user isolation, tag
 * triggers, and retention expiry. Route-level sync semantics live in
 * caldav.test.ts.
 */
import { describe, expect, it } from "vitest";
import { openDatabase, type MorrowDatabase } from "@morrow/db";
import {
  changesSince,
  isUsableSyncToken,
  maxChangeSeq,
  parseSyncToken,
  pruneChanges,
  syncTokenFor,
} from "../src/caldavSync.js";

const NOW = "2026-11-08T09:00:00.000Z";
const USER_A = "01900000-0000-7000-8000-0000000000a1";
const USER_B = "01900000-0000-7000-8000-0000000000b1";

function insertUser(
  database: MorrowDatabase,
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

function insertTask(
  database: MorrowDatabase,
  id: string,
  userId: string,
  title: string,
): void {
  database.sqlite
    .prepare(
      `INSERT INTO tasks (id, user_id, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(id, userId, title, NOW, NOW);
}

describe("CalDAV change journal", () => {
  it("isolates changes by user", () => {
    const database = openDatabase({ path: ":memory:" });
    try {
      insertUser(database, USER_A, "owner", "owner");
      insertUser(database, USER_B, "member", "member");
      insertTask(database, "task-a", USER_A, "Owner task");
      insertTask(database, "task-b", USER_B, "Member task");

      const aChanges = changesSince(database.sqlite, USER_A, 0);
      expect(aChanges.map((row) => row.task_id)).toContain("task-a");
      expect(aChanges.map((row) => row.task_id)).not.toContain("task-b");

      // Even if A's token is replayed under B, the query is still scoped to B.
      const aToken = parseSyncToken(syncTokenFor(database.sqlite, USER_A));
      expect(aToken).not.toBeNull();
      // Add a later B change so the replay assertion cannot pass vacuously.
      insertTask(database, "task-b2", USER_B, "Later member task");
      const bAfterA = changesSince(database.sqlite, USER_B, aToken!.seq);
      expect(bAfterA.map((row) => row.task_id)).toContain("task-b2");
      expect(bAfterA.map((row) => row.task_id)).not.toContain("task-a");
    } finally {
      database.close();
    }
  });

  it("includes shared-list tasks in the legacy flat collection", () => {
    const database = openDatabase({ path: ":memory:" });
    try {
      insertUser(database, USER_A, "owner", "owner");
      insertUser(database, USER_B, "member", "member");
      const listId = "01900000-0000-7000-8000-0000000000c1";
      database.sqlite
        .prepare(
          `INSERT INTO lists
             (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
           VALUES (?, ?, 'Shared list', 'V00000000000000', 0, 1, ?, ?)`,
        )
        .run(listId, USER_A, NOW, NOW);
      database.sqlite
        .prepare(
          `INSERT INTO list_members (list_id, user_id, role, created_at)
           VALUES (?, ?, 'member', ?)`,
        )
        .run(listId, USER_B, NOW);
      insertTask(database, "task-shared", USER_A, "Shared task");
      database.sqlite
        .prepare("UPDATE tasks SET list_id = ? WHERE id = ?")
        .run(listId, "task-shared");

      const changes = changesSince(database.sqlite, USER_B, 0);
      expect(changes.map((row) => row.task_id)).toContain("task-shared");
    } finally {
      database.close();
    }
  });

  it("keeps the tombstone when a shared task moves out of the member's access", () => {
    const database = openDatabase({ path: ":memory:" });
    try {
      insertUser(database, USER_A, "owner", "owner");
      insertUser(database, USER_B, "member", "member");
      const listId = "01900000-0000-7000-8000-0000000000c2";
      database.sqlite
        .prepare(
          `INSERT INTO lists
             (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
           VALUES (?, ?, 'Shared list', 'V00000000000000', 0, 1, ?, ?)`,
        )
        .run(listId, USER_A, NOW, NOW);
      database.sqlite
        .prepare(
          `INSERT INTO list_members (list_id, user_id, role, created_at)
           VALUES (?, ?, 'member', ?)`,
        )
        .run(listId, USER_B, NOW);
      insertTask(database, "task-moved", USER_A, "Moved task");
      database.sqlite
        .prepare("UPDATE tasks SET list_id = ? WHERE id = ?")
        .run(listId, "task-moved");
      const initial = changesSince(database.sqlite, USER_B, 0);
      const seenSeq = Math.max(0, ...initial.map((row) => row.seq));
      const moved = database.sqlite
        .prepare("UPDATE tasks SET list_id = NULL WHERE id = ?")
        .run("task-moved");
      expect(Number(moved.changes)).toBe(1);
      const delta = changesSince(database.sqlite, USER_B, seenSeq);
      expect(
        delta.some(
          (row) =>
            row.task_id === "task-moved" && row.change_type === "delete",
        ),
      ).toBe(true);
    } finally {
      database.close();
    }
  });

  it("does not leak post-unshare task rows through the viewer user_id arm", () => {
    const database = openDatabase({ path: ":memory:" });
    try {
      insertUser(database, USER_A, "owner", "owner");
      insertUser(database, USER_B, "member", "member");
      const listId = "01900000-0000-7000-8000-0000000000c3";
      database.sqlite
        .prepare(
          `INSERT INTO lists
             (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
           VALUES (?, ?, 'Unshared list', 'V00000000000000', 0, 1, ?, ?)`,
        )
        .run(listId, USER_A, NOW, NOW);
      insertTask(database, "task-b-in-shared", USER_B, "B task in A list");
      database.sqlite
        .prepare("UPDATE tasks SET list_id = ? WHERE id = ?")
        .run(listId, "task-b-in-shared");
      // Post-unshare owner edit: journal row has user_id=B (creator) but
      // collection=listId, and B no longer has list access.
      database.sqlite
        .prepare("UPDATE tasks SET title = ?, updated_at = ? WHERE id = ?")
        .run("Owner edited", NOW, "task-b-in-shared");
      const leaked = changesSince(database.sqlite, USER_B, 0);
      expect(
        leaked.some((row) => row.task_id === "task-b-in-shared"),
      ).toBe(false);

      // The explicit unshare tombstone (collection 'morrow') is still seen.
      const seq = maxChangeSeq(database.sqlite, USER_B);
      database.sqlite
        .prepare(
          `INSERT INTO caldav_changes
             (collection, user_id, task_id, href, change_type, changed_at)
           VALUES ('morrow', ?, ?, 'task-b-in-shared.ics', 'delete', ?)`,
        )
        .run(USER_B, `unshare:${USER_B}:task-b-in-shared`, NOW);
      const tombstones = changesSince(database.sqlite, USER_B, seq);
      expect(tombstones).toHaveLength(1);
      expect(tombstones[0]?.href).toBe("task-b-in-shared.ics");
    } finally {
      database.close();
    }
  });

  it("journals tag renames for every linked task", () => {
    const database = openDatabase({ path: ":memory:" });
    try {
      insertUser(database, USER_A, "owner", "owner");
      insertTask(database, "task-a", USER_A, "Owner task");
      database.sqlite
        .prepare(
          `INSERT INTO tags (id, user_id, name, rev, created_at, updated_at)
           VALUES ('tag-a', ?, 'Original', 1, ?, ?)`,
        )
        .run(USER_A, NOW, NOW);
      database.sqlite
        .prepare(
          `INSERT INTO task_tags (task_id, tag_id, created_at) VALUES ('task-a', 'tag-a', ?)`,
        )
        .run(NOW);

      const before = maxChangeSeq(database.sqlite, USER_A);
      database.sqlite
        .prepare(
          `UPDATE tags SET name = 'Renamed', rev = rev + 1, updated_at = ? WHERE id = 'tag-a'`,
        )
        .run("2026-11-08T10:00:00.000Z");

      const after = changesSince(database.sqlite, USER_A, before);
      expect(after.some((row) => row.task_id === "task-a")).toBe(true);
    } finally {
      database.close();
    }
  });

  it("retains the newest 40k rows when the 50k cap is crossed", () => {
    const database = openDatabase({ path: ":memory:" });
    try {
      insertUser(database, USER_A, "owner", "owner");
      insertTask(database, "task-a", USER_A, "Owner task");
      const token = parseSyncToken(syncTokenFor(database.sqlite, USER_A));
      expect(token).not.toBeNull();
      expect(isUsableSyncToken(database.sqlite, USER_A, token!)).toBe(true);

      const insert = database.sqlite.prepare(
        `INSERT INTO caldav_changes
           (collection, user_id, task_id, href, change_type, changed_at)
         VALUES ('inbox', ?, 'task-a', ?, 'update', ?)`,
      );
      const bulk = database.sqlite.transaction(() => {
        for (let index = 0; index < 50_100; index += 1) {
          insert.run(USER_A, `bulk-${index}.ics`, NOW);
        }
      });
      bulk();
      expect(
        (
          database.sqlite
            .prepare("SELECT COUNT(*) AS n FROM caldav_changes")
            .get() as { n: number }
        ).n,
      ).toBeGreaterThan(50_000);

      pruneChanges(database.sqlite, 40_000);
      const after = database.sqlite
        .prepare(
          "SELECT COUNT(*) AS n, MIN(seq) AS first FROM caldav_changes",
        )
        .get() as { n: number; first: number };
      expect(after.n).toBe(40_000);
      expect(after.first).toBeGreaterThan(token!.seq + 1);
      expect(isUsableSyncToken(database.sqlite, USER_A, token!)).toBe(false);
    } finally {
      database.close();
    }
  });

  it("propagates journal read failures instead of returning empty deltas or 0", () => {
    const database = openDatabase({ path: ":memory:" });
    try {
      insertUser(database, USER_A, "owner", "owner");
      insertTask(database, "task-a", USER_A, "Owner task");
      const token = parseSyncToken(syncTokenFor(database.sqlite, USER_A));
      expect(token).not.toBeNull();

      database.sqlite.exec(
        "ALTER TABLE caldav_changes RENAME TO caldav_changes_unavailable",
      );
      expect(() => changesSince(database.sqlite, USER_A, token!.seq)).toThrow();
      expect(() => maxChangeSeq(database.sqlite, USER_A)).toThrow();
      expect(() => syncTokenFor(database.sqlite, USER_A)).toThrow();
      expect(() => isUsableSyncToken(database.sqlite, USER_A, token!)).toThrow();
    } finally {
      database.close();
    }
  });

  it("invalidates tokens whose journal window was pruned", () => {
    const database = openDatabase({ path: ":memory:" });
    try {
      insertUser(database, USER_A, "owner", "owner");
      insertUser(database, USER_B, "member", "member");
      insertTask(database, "task-a", USER_A, "Owner task");
      insertTask(database, "task-b", USER_B, "Member task");

      const token = parseSyncToken(syncTokenFor(database.sqlite, USER_A));
      expect(token).not.toBeNull();
      expect(isUsableSyncToken(database.sqlite, USER_A, token!)).toBe(true);

      insertTask(database, "task-a2", USER_A, "Later owner task");
      insertTask(database, "task-b2", USER_B, "Later member task");
      pruneChanges(database.sqlite, 1);
      expect(isUsableSyncToken(database.sqlite, USER_A, token!)).toBe(false);
    } finally {
      database.close();
    }
  });
});
