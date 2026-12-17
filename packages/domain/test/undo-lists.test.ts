/**
 * List snapshot undo regressions: wrapped agent `{ list }` snapshots must be
 * unwrapped for revision conflict checks, list.note must be undoable, list
 * undo must never reassign ownership from a snapshot, and activity retention
 * must keep the list.delete membership journal while a list is in trash.
 */
import { describe, expect, it } from "vitest";
import { openDatabase, type BetterDb } from "@morrow/db";
import {
  ActivityError,
  pruneActivity,
  recordActivity,
  undoActivity,
} from "../src/index.js";

const USER_ID = "01900000-0000-7000-8000-0000000000d1";
const OTHER_ID = "01900000-0000-7000-8000-0000000000d2";
const LIST_ID = "01900000-0000-7000-8000-0000000000d3";
const NOW = "2026-11-02T12:00:00.000Z";

function open(): { db: BetterDb; close: () => void } {
  const handle = openDatabase({ path: ":memory:" });
  handle.sqlite
    .prepare(
      `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
       VALUES (?, 'owner', 'not-used', 'UTC', 1, ?, ?)`,
    )
    .run(USER_ID, NOW, NOW);
  handle.sqlite
    .prepare(
      `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
       VALUES (?, 'other', 'not-used', 'UTC', 1, ?, ?)`,
    )
    .run(OTHER_ID, NOW, NOW);
  return { db: handle.sqlite, close: handle.close };
}

function insertList(
  db: BetterDb,
  overrides: { headerNote?: string | null; deletedAt?: string | null; rev?: number } = {},
): Record<string, unknown> {
  db.prepare(
    `INSERT INTO lists
       (id, user_id, name, sort_key, is_inbox, header_note, rev, created_at,
        updated_at, deleted_at)
     VALUES (?, ?, 'Projects', 'V00000000000000', 0, ?, ?, ?, ?, ?)`,
  ).run(
    LIST_ID,
    USER_ID,
    overrides.headerNote ?? null,
    overrides.rev ?? 1,
    NOW,
    NOW,
    overrides.deletedAt ?? null,
  );
  return db
    .prepare("SELECT * FROM lists WHERE id = ?")
    .get(LIST_ID) as Record<string, unknown>;
}

describe("list snapshot undo", () => {
  it("refuses to undo a wrapped list.create after the list changed", () => {
    const { db, close } = open();
    try {
      const created = insertList(db);
      const seq = recordActivity(db, {
        actor: "user",
        actorId: USER_ID,
        action: "list.create",
        entityType: "list",
        entityId: LIST_ID,
        before: null,
        after: { list: created },
      });
      db.prepare(
        "UPDATE lists SET name = 'Renamed', rev = 5, updated_at = ? WHERE id = ?",
      ).run(NOW, LIST_ID);

      expect(() =>
        undoActivity(db, seq, { actor: "user", actorId: USER_ID }),
      ).toThrow(
        expect.objectContaining({
          name: "ActivityError",
          status: 409,
          code: "undo_conflict",
        }),
      );
      const row = db
        .prepare("SELECT name, rev, deleted_at FROM lists WHERE id = ?")
        .get(LIST_ID) as { name: string; rev: number; deleted_at: string | null };
      expect(row).toEqual({ name: "Renamed", rev: 5, deleted_at: null });
    } finally {
      close();
    }
  });

  it("undoes wrapped list.note snapshots and enforces the revision conflict", () => {
    const { db, close } = open();
    try {
      const after = insertList(db, { headerNote: "Fresh note", rev: 2 });
      const before = { ...after, header_note: "Old note", rev: 1 };
      const seq = recordActivity(db, {
        actor: "user",
        actorId: USER_ID,
        action: "list.note",
        entityType: "list",
        entityId: LIST_ID,
        before: { list: before },
        after: { list: after },
      });

      const undone = undoActivity(db, seq, { actor: "user", actorId: USER_ID });
      expect(undone.row["header_note"]).toBe("Old note");
      const row = db
        .prepare("SELECT header_note, rev, deleted_at, user_id FROM lists WHERE id = ?")
        .get(LIST_ID) as {
        header_note: string | null;
        rev: number;
        deleted_at: string | null;
        user_id: string;
      };
      expect(row).toEqual({
        header_note: "Old note",
        rev: 3,
        deleted_at: null,
        user_id: USER_ID,
      });

      // Re-apply the note and undo a second time after an intervening write:
      // the wrapped snapshot revision no longer matches and fails closed.
      db.prepare(
        "UPDATE lists SET header_note = 'Fresh again', rev = 2, updated_at = ? WHERE id = ?",
      ).run(NOW, LIST_ID);
      const staleAfter = db
        .prepare("SELECT * FROM lists WHERE id = ?")
        .get(LIST_ID) as Record<string, unknown>;
      const staleSeq = recordActivity(db, {
        actor: "user",
        actorId: USER_ID,
        action: "list.note",
        entityType: "list",
        entityId: LIST_ID,
        before: { list: { ...staleAfter, header_note: "Old note", rev: 1 } },
        after: { list: staleAfter },
      });
      db.prepare(
        "UPDATE lists SET header_note = 'Changed later', rev = 5, updated_at = ? WHERE id = ?",
      ).run(NOW, LIST_ID);
      expect(() =>
        undoActivity(db, staleSeq, { actor: "user", actorId: USER_ID }),
      ).toThrow(
        expect.objectContaining({ code: "undo_conflict", status: 409 }),
      );
      expect(
        (
          db
            .prepare("SELECT header_note FROM lists WHERE id = ?")
            .get(LIST_ID) as { header_note: string }
        ).header_note,
      ).toBe("Changed later");
    } finally {
      close();
    }
  });

  it("never reassigns list ownership from a stale snapshot", () => {
    const { db, close } = open();
    try {
      const after = insertList(db, { rev: 2 });
      db.prepare(
        "UPDATE lists SET name = 'Current', rev = 2, updated_at = ? WHERE id = ?",
      ).run(NOW, LIST_ID);
      const current = db
        .prepare("SELECT * FROM lists WHERE id = ?")
        .get(LIST_ID) as Record<string, unknown>;
      const before = {
        ...current,
        name: "Original",
        rev: 1,
        user_id: "missing-owner-id",
      };
      const seq = recordActivity(db, {
        actor: "user",
        actorId: USER_ID,
        action: "list.update",
        entityType: "list",
        entityId: LIST_ID,
        before,
        after: { ...current, rev: 2 },
      });
      expect(after["rev"]).toBe(2);
      undoActivity(db, seq, { actor: "user", actorId: USER_ID });
      const row = db
        .prepare("SELECT name, user_id, rev FROM lists WHERE id = ?")
        .get(LIST_ID) as { name: string; user_id: string; rev: number };
      expect(row).toEqual({ name: "Original", user_id: USER_ID, rev: 3 });
    } finally {
      close();
    }
  });

  it("returns a typed conflict when unshare undo targets a missing account", () => {
    const { db, close } = open();
    try {
      insertList(db);
      const seq = recordActivity(db, {
        actor: "user",
        actorId: USER_ID,
        action: "list.unshare",
        entityType: "list",
        entityId: LIST_ID,
        before: { userId: "missing-member-id", role: "member" },
        after: null,
      });
      expect(() =>
        undoActivity(db, seq, { actor: "user", actorId: USER_ID }),
      ).toThrow(
        expect.objectContaining({ code: "undo_conflict", status: 409 }),
      );
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM list_members WHERE list_id = ?",
          )
          .get(LIST_ID),
      ).toEqual({ n: 0 });
    } finally {
      close();
    }
  });
});

describe("activity retention list journal", () => {
  it("keeps list.delete rows for trashed lists and prunes them after restore", () => {
    const { db, close } = open();
    try {
      insertList(db, { deletedAt: NOW });
      const old = "2024-01-01T00:00:00.000Z";
      const deleteSeq = recordActivity(db, {
        actor: "user",
        actorId: USER_ID,
        action: "list.delete",
        entityType: "list",
        entityId: LIST_ID,
        before: { id: LIST_ID, memberTaskIds: [] },
        after: { id: LIST_ID, deleted_at: NOW },
        createdAt: old,
      });
      const otherOld = recordActivity(db, {
        actor: "user",
        actorId: USER_ID,
        action: "task.update",
        entityType: "task",
        entityId: "task-other",
        createdAt: old,
      });
      const orphanDelete = recordActivity(db, {
        actor: "user",
        actorId: USER_ID,
        action: "list.delete",
        entityType: "list",
        entityId: "purged-list",
        createdAt: old,
      });
      expect(otherOld).toBeGreaterThan(deleteSeq);
      expect(orphanDelete).toBeGreaterThan(otherOld);

      const pruned = pruneActivity(db, { before: "2025-01-01T00:00:00.000Z" });
      expect(pruned).toBe(2);
      expect(
        (db.prepare("SELECT seq FROM activity ORDER BY seq").all() as Array<{
          seq: number;
        }>).map((row) => row.seq),
      ).toEqual([deleteSeq]);

      // Once the list leaves trash the journal is ordinary activity again.
      db.prepare("UPDATE lists SET deleted_at = NULL WHERE id = ?").run(LIST_ID);
      expect(pruneActivity(db, { before: "2025-01-01T00:00:00.000Z" })).toBe(1);
      expect(db.prepare("SELECT COUNT(*) AS n FROM activity").get()).toEqual({
        n: 0,
      });
    } finally {
      close();
    }
  });

  it("handles ActivityError instances as typed errors", () => {
    expect(new ActivityError(409, "undo_conflict", "x")).toMatchObject({
      status: 409,
      code: "undo_conflict",
    });
  });
});
