/**
 * Migration 0027: list header notes/manual rail order and per-user daily notes.
 * Existing lists keep their current behaviour; daily notes are unique per
 * (user, date), enforce rev >= 1, and cascade with the owning account.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { resolveMigrationsFolder } from "@morrow/db";

const NOW = "2026-12-01T09:00:00.000Z";
const USER_ID = "01900000-0000-7000-8000-000000000001";
const OTHER_USER_ID = "01900000-0000-7000-8000-000000000002";

function apply(db: Database.Database, tag: string): void {
  const sql = readFileSync(
    join(resolveMigrationsFolder(), `${tag}.sql`),
    "utf8",
  );
  for (const statement of sql.split("--> statement-breakpoint")) {
    if (statement.trim() !== "") db.exec(statement);
  }
}

describe("migration 0027 contextual notes", () => {
  it("adds list columns with safe defaults and scopes daily notes by user/date", () => {
    const dir = mkdtempSync(join(tmpdir(), "morrow-migration-notes-"));
    const db = new Database(join(dir, "morrow.db"));
    try {
      db.pragma("foreign_keys = ON");
      const journal = JSON.parse(
        readFileSync(
          join(resolveMigrationsFolder(), "meta", "_journal.json"),
          "utf8",
        ),
      ) as { entries: Array<{ idx: number; tag: string }> };
      for (const entry of journal.entries.filter((row) => row.idx < 26)) {
        apply(db, entry.tag);
      }
      db.prepare(
        `INSERT INTO users (id, username, password_hash, timezone, role, rev, created_at, updated_at)
         VALUES (?, 'owner', 'x', 'UTC', 'owner', 1, ?, ?)`,
      ).run(USER_ID, NOW, NOW);
      db.prepare(
        `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES ('legacy-list', ?, 'Legacy', 'V00000000000001', 0, 1, ?, ?)`,
      ).run(USER_ID, NOW, NOW);

      apply(db, "0027_contextual_notes");

      const row = db
        .prepare(
          "SELECT pinned_order, header_note, header_note_collapsed FROM lists WHERE id = 'legacy-list'",
        )
        .get() as {
        pinned_order: number | null;
        header_note: string | null;
        header_note_collapsed: number;
      };
      expect(row).toEqual({
        pinned_order: null,
        header_note: null,
        header_note_collapsed: 0,
      });

      db.prepare(
        `UPDATE lists
            SET pinned_order = 2, header_note = 'Trip checklist', header_note_collapsed = 1
          WHERE id = 'legacy-list'`,
      ).run();
      expect(
        db
          .prepare(
            "SELECT pinned_order, header_note, header_note_collapsed FROM lists WHERE id = 'legacy-list'",
          )
          .get(),
      ).toEqual({
        pinned_order: 2,
        header_note: "Trip checklist",
        header_note_collapsed: 1,
      });

      const insertNote = db.prepare(
        `INSERT INTO daily_notes (user_id, date, content, rev, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      db.prepare(
        `INSERT INTO users (id, username, password_hash, timezone, role, rev, created_at, updated_at)
         VALUES (?, 'member', 'x', 'UTC', 'member', 1, ?, ?)`,
      ).run(OTHER_USER_ID, NOW, NOW);
      insertNote.run(USER_ID, "2026-12-01", "Book the ferry", 1, NOW, NOW);
      insertNote.run(USER_ID, "2026-12-02", "Pack", 1, NOW, NOW);
      insertNote.run(OTHER_USER_ID, "2026-12-01", "Other account", 1, NOW, NOW);

      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM daily_notes WHERE user_id = ?",
          )
          .get(USER_ID),
      ).toEqual({ n: 2 });

      // The primary key is (user_id, date), so the same date for another
      // account is legal and a duplicate within one account is not.
      expect(() =>
        insertNote.run(USER_ID, "2026-12-01", "dup", 1, NOW, NOW),
      ).toThrow(/UNIQUE constraint failed/);
      expect(() =>
        insertNote.run(USER_ID, "2026-12-03", "bad rev", 0, NOW, NOW),
      ).toThrow(/CHECK constraint failed/);
      expect(() =>
        insertNote.run("missing-user", "2026-12-03", "orphan", 1, NOW, NOW),
      ).toThrow(/FOREIGN KEY constraint failed/);

      db.prepare("DELETE FROM users WHERE id = ?").run(USER_ID);
      expect(
        db
          .prepare("SELECT COUNT(*) AS n FROM daily_notes WHERE user_id = ?")
          .get(USER_ID),
      ).toEqual({ n: 0 });
      expect(
        db
          .prepare("SELECT COUNT(*) AS n FROM daily_notes WHERE user_id = ?")
          .get(OTHER_USER_ID),
      ).toEqual({ n: 1 });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
