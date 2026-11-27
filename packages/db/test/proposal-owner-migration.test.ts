/**
 * Migration 0024: existing proposals inherit the workspace owner, and the
 * workspace user index exists before the app starts serving per-user reads.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { resolveMigrationsFolder } from "@morrow/db";

const NOW = "2026-11-26T09:00:00.000Z";

function apply(db: Database.Database, tag: string): void {
  const sql = readFileSync(
    join(resolveMigrationsFolder(), `${tag}.sql`),
    "utf8",
  );
  for (const statement of sql.split("--> statement-breakpoint")) {
    if (statement.trim() !== "") db.exec(statement);
  }
}

describe("migration 0024 proposal ownership", () => {
  it("backfills pre-existing proposals to the owner", () => {
    const dir = mkdtempSync(join(tmpdir(), "morrow-migration-proposal-"));
    const db = new Database(join(dir, "morrow.db"));
    try {
      db.pragma("foreign_keys = ON");
      const journal = JSON.parse(
        readFileSync(
          join(resolveMigrationsFolder(), "meta", "_journal.json"),
          "utf8",
        ),
      ) as { entries: Array<{ idx: number; tag: string }> };
      for (const entry of journal.entries.filter((row) => row.idx < 23)) {
        apply(db, entry.tag);
      }

      db.prepare(
        `INSERT INTO users (id, username, password_hash, timezone, role, rev, created_at, updated_at)
         VALUES ('owner-1', 'owner', 'x', 'UTC', 'owner', 1, ?, ?)`,
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO proposals
           (id, summary, operations_json, payload_hash, expires_at,
            status, rev, created_at, updated_at)
         VALUES ('proposal-1', 'Legacy plan', '[]', ?, ?, 'pending', 1, ?, ?)`,
      ).run("a".repeat(64), NOW, NOW, NOW);

      apply(db, "0024_proposal_owner");

      const row = db
        .prepare("SELECT user_id FROM proposals WHERE id = 'proposal-1'")
        .get() as { user_id: string | null };
      expect(row.user_id).toBe("owner-1");

      const indexes = (
        db.pragma(`index_list("proposals")`) as Array<{ name: string }>
      ).map((index) => index.name);
      expect(indexes).toContain("proposals_user_status_expires_idx");

      // Ownership follows the user row: deleting the account removes its
      // proposals instead of orphaning them for a later account with the same
      // recycled id.
      db.prepare("DELETE FROM users WHERE id = 'owner-1'").run();
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM proposals").get(),
      ).toEqual({ n: 0 });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
