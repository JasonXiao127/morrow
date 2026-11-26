/**
 * MCP token revocation is a single SQL UPDATE, not a read-modify-write of a
 * JSON array. A concurrent revoke-all can never resurrect a stale token.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDatabase } from "@morrow/db";
import { afterAll, describe, expect, it } from "vitest";
import { revokeAllMcpTokens, revokeMcpToken } from "../src/mcp.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-mcp-revoke-"));
const USER_ID = "01900000-0000-7000-8000-000000000001";

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

describe("revokeMcpToken concurrency", () => {
  it("revokes one token without resurrecting another", () => {
    const dbPath = path.join(dir, "race.db");
    const first = openDatabase({ path: dbPath });
    const second = openDatabase({ path: dbPath });
    second.sqlite.pragma("busy_timeout = 0");
    try {
      const now = new Date().toISOString();
      first.sqlite
        .prepare(
          `INSERT INTO users (id, username, password_hash, timezone, role, created_at, updated_at)
           VALUES (?, 'owner', 'hash', 'UTC', 'owner', ?, ?)`,
        )
        .run(USER_ID, now, now);
      const insert = first.sqlite.prepare(
        `INSERT INTO mcp_tokens
           (id, user_id, name, token_hash, scopes, created_at, expires_at,
            last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, '["read"]', ?, NULL, NULL, NULL)`,
      );
      insert.run("a", USER_ID, "a", sha256("a"), now);
      insert.run("b", USER_ID, "b", sha256("b"), now);

      expect(revokeMcpToken(first.sqlite as never, "a")).toBe(true);
      // A concurrent revoke-all is one UPDATE on the other connection.
      expect(revokeAllMcpTokens(second.sqlite as never)).toBe(1);

      const rows = first.sqlite
        .prepare("SELECT id, revoked_at FROM mcp_tokens ORDER BY id")
        .all() as Array<{ id: string; revoked_at: string | null }>;
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.revoked_at !== null)).toBe(true);
    } finally {
      first.close();
      second.close();
    }
  });
});
