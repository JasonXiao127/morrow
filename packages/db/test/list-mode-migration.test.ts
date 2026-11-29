/**
 * Migration 0026: existing lists gain `mode` and `pinned` with safe defaults,
 * and the mode check rejects unknown presentations.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { resolveMigrationsFolder } from "@morrow/db";

const NOW = "2026-11-27T09:00:00.000Z";
const USER_ID = "01900000-0000-7000-8000-000000000001";

function apply(db: Database.Database, tag: string): void {
  const sql = readFileSync(
    join(resolveMigrationsFolder(), `${tag}.sql`),
    "utf8",
  );
  for (const statement of sql.split("--> statement-breakpoint")) {
    if (statement.trim() !== "") db.exec(statement);
  }
}

describe("migration 0026 list mode and pinned", () => {
  it("defaults existing rows to tasks/unpinned and enforces the mode check", () => {
    const dir = mkdtempSync(join(tmpdir(), "morrow-migration-list-mode-"));
    const db = new Database(join(dir, "morrow.db"));
    try {
      db.pragma("foreign_keys = ON");
      const journal = JSON.parse(
        readFileSync(
          join(resolveMigrationsFolder(), "meta", "_journal.json"),
          "utf8",
        ),
      ) as { entries: Array<{ idx: number; tag: string }> };
      for (const entry of journal.entries.filter((row) => row.idx < 25)) {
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

      apply(db, "0026_list_mode_and_pinned");

      const row = db
        .prepare("SELECT mode, pinned FROM lists WHERE id = 'legacy-list'")
        .get() as { mode: string; pinned: number };
      expect(row).toEqual({ mode: "tasks", pinned: 0 });

      db.prepare(
        `INSERT INTO lists
           (id, user_id, name, sort_key, is_inbox, mode, pinned, rev, created_at, updated_at)
         VALUES ('checklist', ?, 'Checklist', 'V00000000000002', 0,
                 'checklist', 1, 1, ?, ?)`,
      ).run(USER_ID, NOW, NOW);
      const pinned = db
        .prepare("SELECT mode, pinned FROM lists WHERE id = 'checklist'")
        .get() as { mode: string; pinned: number };
      expect(pinned).toEqual({ mode: "checklist", pinned: 1 });

      expect(() =>
        db
          .prepare(
            `INSERT INTO lists
               (id, user_id, name, sort_key, is_inbox, mode, rev, created_at, updated_at)
             VALUES ('bad', ?, 'Bad', 'V00000000000003', 0, 'grid', 1, ?, ?)`,
          )
          .run(USER_ID, NOW, NOW),
      ).toThrow(/CHECK constraint failed/);

      const indexes = (
        db
          .prepare("PRAGMA index_list('lists')")
          .all() as Array<{ name: string }>
      ).map((index) => index.name);
      expect(indexes).toContain("lists_user_pinned_idx");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
