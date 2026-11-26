/**
 * MCP token revocation must read and write under one immediate transaction.
 *
 * A deferred read-then-write lets a concurrent `revokeAllMcpTokens` (the
 * password-reset path) commit between the two statements; the stale write then
 * resurrects a credential. This test injects that concurrent writer after the
 * read and requires it to lose the write lock.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDatabase } from "@morrow/db";
import { afterAll, describe, expect, it } from "vitest";
import { revokeAllMcpTokens, revokeMcpToken } from "../src/mcp.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-mcp-revoke-"));

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

describe("revokeMcpToken concurrency", () => {
  it("holds an immediate write lock across the read and write", () => {
    const dbPath = path.join(dir, "race.db");
    const first = openDatabase({ path: dbPath });
    const second = openDatabase({ path: dbPath });
    second.sqlite.pragma("busy_timeout = 0");
    try {
      const now = new Date().toISOString();
      const record = (id: string): Record<string, unknown> => ({
        id,
        name: id,
        tokenHash: sha256(id),
        scopes: ["read"],
        createdAt: now,
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
      });
      first.sqlite
        .prepare(
          "INSERT INTO settings (key, value, rev, updated_at) VALUES ('mcp.tokens.v1', ?, 1, ?)",
        )
        .run(JSON.stringify([record("a"), record("b")]), now);

      let injected = false;
      let concurrentBusy = false;
      const originalPrepare = first.sqlite.prepare.bind(first.sqlite);
      // Better-sqlite3 exposes prepare as a writable method. Intercept only
      // the token-array read, then let the concurrent revoke-all race it.
      (first.sqlite as unknown as { prepare: typeof originalPrepare }).prepare =
        (sql: string) => {
          const statement = originalPrepare(sql);
          if (sql.includes("SELECT value FROM settings")) {
            const originalGet = statement.get.bind(statement);
            (
              statement as unknown as {
                get: (...args: unknown[]) => unknown;
              }
            ).get = (...args: unknown[]) => {
              const row = originalGet(...args);
              if (!injected) {
                injected = true;
                try {
                  revokeAllMcpTokens(second.sqlite as never);
                } catch (error) {
                  if (
                    error instanceof Error &&
                    /SQLITE_BUSY|database is locked/i.test(error.message)
                  ) {
                    concurrentBusy = true;
                  } else {
                    throw error;
                  }
                }
              }
              return row;
            };
          }
          return statement;
        };

      expect(revokeMcpToken(first.sqlite as never, "a")).toBe(true);

      const rows = JSON.parse(
        (
          second.sqlite
            .prepare("SELECT value FROM settings WHERE key = 'mcp.tokens.v1'")
            .get() as { value: string }
        ).value,
      ) as Array<{ id: string; revokedAt: string | null }>;
      expect(rows.find((row) => row.id === "a")?.revokedAt).toBeTruthy();
      // Without the immediate transaction the concurrent revoke-all wins and
      // this stale write resurrects "b". With it, the concurrent writer is
      // forced to wait or fail busy.
      expect(rows.find((row) => row.id === "b")?.revokedAt).toBeNull();
      expect(concurrentBusy).toBe(true);
      expect(injected).toBe(true);
    } finally {
      first.close();
      second.close();
    }
  });
});
