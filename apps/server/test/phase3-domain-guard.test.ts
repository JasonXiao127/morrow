/**
 * Phase 3 gate guards.
 *
 * These are the regression tests for the domain-consolidation work. They fail
 * on the pre-Phase-3 tree because task INSERT/UPDATE/DELETE statements still
 * live in routes, CalDAV, capture, the scheduler, timezone rebase, and the
 * agent store, and because the backup allowlist has no schema-parity contract.
 *
 * They are intentionally static/source-level checks: a future writer that
 * reintroduces a task mutation outside `packages/domain` must fail CI.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { getTableColumns, getTableName } from "drizzle-orm";
import * as schema from "@morrow/db";
import * as backup from "../src/backup.js";
import { parseCapture as serverParse } from "../src/captureParse.js";
import { parseCapture as sharedParse } from "@morrow/shared";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

function sourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(full);
      return entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
    });
}

function relative(file: string): string {
  return path.relative(ROOT, file).replaceAll(path.sep, "/");
}

const TASK_WRITE_RE =
  /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO\s+"?tasks"?|UPDATE\s+"?tasks"?|DELETE\s+FROM\s+"?tasks"?)\b/i;

describe("Phase 3 task-write boundary", () => {
  it("only packages/domain executes task INSERT/UPDATE/DELETE", () => {
    const offenders: string[] = [];
    for (const dir of ["apps/server/src", "packages/agent/src"]) {
      for (const file of sourceFiles(path.join(ROOT, dir))) {
        const text = fs.readFileSync(file, "utf8");
        if (TASK_WRITE_RE.test(text)) offenders.push(relative(file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("packages/domain exists and does not reach for the global DB", () => {
    const domain = path.join(ROOT, "packages/domain/src");
    expect(fs.existsSync(path.join(domain, "index.ts"))).toBe(true);
    const offenders = sourceFiles(domain).filter((file) =>
      /\bgetDb\s*\(/.test(fs.readFileSync(file, "utf8")),
    );
    expect(offenders.map(relative)).toEqual([]);
  });

  it("exposes the shared access, deliveries, activity, task-write, and undo surface", async () => {
    const domain = await import("@morrow/domain");
    for (const name of [
      "TASK_ACCESS_SQL",
      "canAccessList",
      "canAccessTask",
      "cancelPendingDeliveriesForTaskIds",
      "recordActivity",
      "undoActivity",
      "TaskMutationService",
    ]) {
      expect(typeof (domain as Record<string, unknown>)[name]).not.toBe(
        "undefined",
      );
    }
  });
});

describe("backup schema parity", () => {
  const TABLE_FOR_KEY: Record<string, unknown> = {
    lists: schema.lists,
    listMembers: schema.listMembers,
    tags: schema.tags,
    tasks: schema.tasks,
    taskTags: schema.taskTags,
    subtasks: schema.subtasks,
    dailyNotes: schema.dailyNotes,
    taskCompletions: schema.taskCompletions,
    taskRecurrenceExceptions: schema.taskRecurrenceExceptions,
    conversations: schema.agentConversations,
    activity: schema.activity,
  };

  const EXCLUDED_COLUMNS =
    (backup as { BACKUP_EXCLUDED_COLUMNS?: Record<string, unknown> })
      .BACKUP_EXCLUDED_COLUMNS ?? {};

  it("maps every exported backup key to a real table", () => {
    for (const key of Object.keys(backup.BACKUP_TABLE_ALLOWLIST)) {
      expect(TABLE_FOR_KEY[key], `no schema table for backup key ${key}`).toBeDefined();
    }
  });

  it("covers every schema column with the allowlist or an explicit exclusion", () => {
    const mismatches: string[] = [];
    for (const [key, table] of Object.entries(TABLE_FOR_KEY)) {
      const allowlisted = new Set<string>(
        (backup.BACKUP_TABLE_ALLOWLIST as Record<string, readonly string[]>)[key],
      );
      const excluded = new Set<string>(
        ((EXCLUDED_COLUMNS as Record<string, Array<{ column?: string } | string>>)[key] ??
          []).map((entry) =>
          typeof entry === "string" ? entry : String(entry.column ?? ""),
        ),
      );
      const schemaColumns = new Set(
        Object.values(getTableColumns(table as never)).map(
          (column) => column.name,
        ),
      );
      for (const name of schemaColumns) {
        if (!allowlisted.has(name) && !excluded.has(name)) {
          mismatches.push(`${key}.${name}`);
        }
      }
      for (const name of allowlisted) {
        if (!schemaColumns.has(name)) {
          mismatches.push(`${key}.${name} (not in schema)`);
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("puts every non-exported schema table in the explicit exclusion list", () => {
    const exportedTables = new Set(
      Object.values(TABLE_FOR_KEY).map((table) =>
        getTableName(table as never),
      ),
    );
    const excluded = new Set<string>(backup.BACKUP_EXCLUDED_TABLES);
    const missing: string[] = [];
    for (const value of Object.values(schema)) {
      if (
        typeof value !== "object" ||
        value === null ||
        typeof (value as { getSQL?: unknown }).getSQL !== "function"
      ) {
        continue;
      }
      const name = getTableName(value as never);
      if (name === "settings") continue; // key-level allowlist, not a table export
      if (!exportedTables.has(name) && !excluded.has(name)) missing.push(name);
    }
    expect(missing).toEqual([]);
  });
});

describe("capture parser unity", () => {
  it("is the same deterministic parser from @morrow/shared", () => {
    expect(serverParse).toBe(sharedParse);
    const now = new Date("2026-11-04T10:00:00.000Z");
    expect(sharedParse("Buy milk tomorrow 9am", "UTC", now)).toEqual(
      serverParse("Buy milk tomorrow 9am", "UTC", now),
    );
  });
});
