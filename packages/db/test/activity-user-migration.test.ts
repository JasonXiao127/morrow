/**
 * Migration 0025: activity rows gain an account column so immediate MCP batch
 * undo can be scoped per user. Existing rows prefer a user actor id, then the
 * owner of the MCP token that wrote them, then the workspace owner.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { resolveMigrationsFolder } from "@morrow/db";

const NOW = "2026-11-27T09:00:00.000Z";
const OWNER_ID = "owner-1";
const MEMBER_ID = "member-1";
const TOKEN_ID = "member-token-1";

function apply(db: Database.Database, tag: string): void {
  const sql = readFileSync(
    join(resolveMigrationsFolder(), `${tag}.sql`),
    "utf8",
  );
  for (const statement of sql.split("--> statement-breakpoint")) {
    if (statement.trim() !== "") db.exec(statement);
  }
}

describe("migration 0025 activity ownership", () => {
  it("backfills actor, token owner, and owner fallback; then scopes deletes", () => {
    const dir = mkdtempSync(join(tmpdir(), "morrow-migration-activity-"));
    const db = new Database(join(dir, "morrow.db"));
    try {
      db.pragma("foreign_keys = ON");
      const journal = JSON.parse(
        readFileSync(
          join(resolveMigrationsFolder(), "meta", "_journal.json"),
          "utf8",
        ),
      ) as { entries: Array<{ idx: number; tag: string }> };
      for (const entry of journal.entries.filter((row) => row.idx < 24)) {
        apply(db, entry.tag);
      }

      db.prepare(
        `INSERT INTO users (id, username, password_hash, timezone, role, rev, created_at, updated_at)
         VALUES (?, 'owner', 'x', 'UTC', 'owner', 1, ?, ?)`,
      ).run(OWNER_ID, NOW, NOW);
      db.prepare(
        `INSERT INTO users (id, username, password_hash, timezone, role, rev, created_at, updated_at)
         VALUES (?, 'member', 'x', 'UTC', 'member', 1, ?, ?)`,
      ).run(MEMBER_ID, NOW, NOW);
      db.prepare(
        `INSERT INTO mcp_tokens
           (id, name, token_hash, scopes, user_id, created_at)
         VALUES (?, 'member', ?, '["read","write"]', ?, ?)`,
      ).run(TOKEN_ID, "a".repeat(64), MEMBER_ID, NOW);

      const insert = db.prepare(
        `INSERT INTO activity
           (batch_id, actor, actor_id, action, entity_type, entity_id, summary, created_at)
         VALUES (?, 'agent', ?, 'task.create', 'task', ?, 'legacy', ?)`,
      );
      insert.run("batch-user", MEMBER_ID, "task-1", NOW);
      insert.run("batch-token", TOKEN_ID, "task-2", NOW);
      insert.run("batch-system", "scheduler", "task-3", NOW);

      apply(db, "0025_activity_user");

      const rows = db
        .prepare(
          "SELECT batch_id, user_id FROM activity ORDER BY batch_id ASC",
        )
        .all() as Array<{ batch_id: string; user_id: string | null }>;
      expect(rows).toEqual([
        { batch_id: "batch-system", user_id: OWNER_ID },
        { batch_id: "batch-token", user_id: MEMBER_ID },
        { batch_id: "batch-user", user_id: MEMBER_ID },
      ]);

      const indexes = (
        db.pragma(`index_list("activity")`) as Array<{ name: string }>
      ).map((index) => index.name);
      expect(indexes).toContain("activity_user_batch_idx");

      // Audit rows survive an account removal but stop being attributable.
      db.prepare("DELETE FROM users WHERE id = ?").run(MEMBER_ID);
      const memberRows = db
        .prepare(
          "SELECT user_id FROM activity WHERE batch_id IN ('batch-token','batch-user')",
        )
        .all() as Array<{ user_id: string | null }>;
      expect(memberRows).toEqual([{ user_id: null }, { user_id: null }]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
