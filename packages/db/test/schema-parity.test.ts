import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { is } from "drizzle-orm";
import {
  SQLiteDialect,
  SQLiteTable,
  getTableConfig,
} from "drizzle-orm/sqlite-core";
import { openDatabase, type MorrowDatabase } from "../src/index.js";
import * as schema from "../src/schema.js";

interface TableShape {
  name: string;
  columns: string[];
  indexes: string[];
  /** Normalized CHECK bodies declared in schema.ts (names stripped). */
  checkBodies: string[];
}

interface SqliteMasterRow {
  name: string;
  tbl_name: string;
  sql: string | null;
}

/**
 * Normalize a CHECK body so the schema.ts declaration and the migrated
 * `sqlite_master` text compare equal when they say the same thing:
 * strip constraint names (callers pass only the body), identifier
 * quoting (`"…"`, `` `…` ``, `[…]`), table qualifiers (`"tasks"."status"`
 * → `status`), case, and whitespace — including whitespace around
 * punctuation (`in ('a','b')` vs `in ( 'a' , 'b' )`).
 */
function normalizeCheckBody(body: string): string {
  return body
    .toLowerCase()
    .replaceAll('"', "")
    .replaceAll("`", "")
    .replaceAll("[", "")
    .replaceAll("]", "")
    .replace(/([a-z0-9_]+)\./g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([(),])\s*/g, "$1")
    .replace(/\s*(>=|<=|>|<|=)\s*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extract every CHECK body from a CREATE TABLE statement, including
 * unnamed inline/column checks (`CHECK (…)`, `` `col` … CHECK (…)``)
 * that carry no `CONSTRAINT name` prefix and are therefore invisible to a
 * name-only comparison. Parentheses inside single-quoted literals (with
 * `''` escapes) do not affect balancing.
 */
function extractCheckBodies(createTableSql: string | null): string[] {
  if (!createTableSql) return [];
  const bodies: string[] = [];
  const pattern = /\bcheck\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(createTableSql)) !== null) {
    const open = pattern.lastIndex - 1;
    let depth = 0;
    let inString = false;
    for (let i = open; i < createTableSql.length; i++) {
      const ch = createTableSql[i]!;
      if (inString) {
        if (ch === "'") {
          if (createTableSql[i + 1] === "'") i++;
          else inString = false;
        }
        continue;
      }
      if (ch === "'") {
        inString = true;
      } else if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        depth--;
        if (depth === 0) {
          bodies.push(
            normalizeCheckBody(createTableSql.slice(open + 1, i)),
          );
          pattern.lastIndex = i + 1;
          break;
        }
      }
    }
  }
  return bodies.sort();
}

/**
 * Every table exported from schema.ts, in a deterministic order. Generated
 * SQLite columns are included because the database is inspected with
 * `PRAGMA table_xinfo`, which reports them (unlike `table_info`).
 *
 * Check expectations are the normalized bodies rendered from the Drizzle
 * `check()` declarations via the SQLite dialect, so a check that exists
 * only as an unnamed inline constraint in a migration must be declared in
 * schema.ts (under any non-colliding name) for parity to hold.
 */
const dialect = new SQLiteDialect();
const TABLES: TableShape[] = Object.values(schema)
  .filter((value): value is SQLiteTable => is(value, SQLiteTable))
  .map((table) => {
    const config = getTableConfig(table);
    return {
      name: config.name,
      columns: config.columns.map((column) => column.name).sort(),
      indexes: config.indexes.map((index) => index.config.name).sort(),
      checkBodies: config.checks
        .map((check) => normalizeCheckBody(dialect.sqlToQuery(check.value).sql))
        .sort(),
    };
  })
  .sort((left, right) => left.name.localeCompare(right.name));

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function compareSets(
  label: string,
  schemaValues: string[],
  databaseValues: string[],
): string[] {
  const expected = new Set(schemaValues);
  const actual = new Set(databaseValues);
  const missing = [...expected]
    .filter((value) => !actual.has(value))
    .sort();
  const extra = [...actual]
    .filter((value) => !expected.has(value))
    .sort();
  const problems: string[] = [];

  if (missing.length > 0) {
    problems.push(`${label}: missing from migrated database: ${missing.join(", ")}`);
  }
  if (extra.length > 0) {
    problems.push(`${label}: present in migrated database but not in schema.ts: ${extra.join(", ")}`);
  }
  return problems;
}

function failOnDrift(problems: string[]): void {
  if (problems.length > 0) {
    throw new Error(
      `schema.ts and the migrated SQLite schema drifted:\n${problems
        .map((problem) => `  - ${problem}`)
        .join("\n")}`,
    );
  }
}

describe("CHECK body normalization and extraction", () => {
  it("treats quoting, qualifier, case, and whitespace variants as equal", () => {
    const variants = [
      `"users"."role" IN ('owner', 'member')`,
      "`role` in ('owner','member')",
      "role\n  IN( 'owner' , 'member' )",
      `[role] in ('OWNER','MEMBER')`,
    ];
    const normalized = variants.map(normalizeCheckBody);
    expect(new Set(normalized).size).toBe(1);
    expect(normalized[0]).toBe("role in('owner','member')");
  });

  it("extracts named, table-level, and unnamed inline checks alike", () => {
    const sql = `CREATE TABLE "t" (
      "id" text PRIMARY KEY,
      "role" text NOT NULL CHECK ("role" in ('owner','member')),
      CONSTRAINT "t_rev_check" CHECK ("rev" >= 1),
      CHECK ("note" <> 'a)b')
    )`;
    expect(extractCheckBodies(sql)).toEqual([
      "note<>'a)b'",
      "rev>=1",
      "role in('owner','member')",
    ]);
  });
});

describe("schema.ts parity with the migrated SQLite schema", () => {
  let dir: string;
  let handle: MorrowDatabase;
  let tablesByName: Map<string, TableShape>;
  let indexRows: Map<string, string[]>;
  let databaseTables: string[];

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-schema-parity-"));
    handle = openDatabase({ path: path.join(dir, "morrow.db") });
    tablesByName = new Map(TABLES.map((table) => [table.name, table]));

    databaseTables = (
      handle.sqlite
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'table'
             AND name NOT LIKE 'sqlite_%'
             AND name <> '__drizzle_migrations'
           ORDER BY name`,
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);

    indexRows = new Map();
    const indexMaster = handle.sqlite
      .prepare(
        `SELECT name, tbl_name FROM sqlite_master
         WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%'
         ORDER BY name`,
      )
      .all() as Array<{ name: string; tbl_name: string }>;
    for (const row of indexMaster) {
      const list = indexRows.get(row.tbl_name) ?? [];
      list.push(row.name);
      indexRows.set(row.tbl_name, list);
    }
  });

  afterAll(() => {
    handle?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function databaseColumns(tableName: string): string[] {
    const rows = handle.sqlite
      .prepare(`PRAGMA table_xinfo(${quoteIdentifier(tableName)})`)
      .all() as Array<{ name: string }>;
    return rows.map((row) => row.name).sort();
  }

  function databaseCheckBodies(tableName: string): string[] {
    const row = handle.sqlite
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(tableName) as { sql: string | null } | undefined;
    return extractCheckBodies(row?.sql ?? null);
  }

  function checkDrift(
    tableName: string,
    schemaBodies: string[],
    databaseBodies: string[],
  ): string[] {
    return compareSets(`${tableName} checks`, schemaBodies, databaseBodies);
  }

  it("declares exactly the tables present after migration", () => {
    const problems = compareSets(
      "tables",
      TABLES.map((table) => table.name),
      databaseTables,
    );
    failOnDrift(problems);
    expect(databaseTables).toHaveLength(TABLES.length);
  });

  it("declares exactly the columns for every table", () => {
    const union = new Set([
      ...TABLES.map((table) => table.name),
      ...databaseTables,
    ]);
    const problems = [...union]
      .sort()
      .flatMap((tableName) =>
        compareSets(
          `${tableName} columns`,
          tablesByName.get(tableName)?.columns ?? [],
          databaseColumns(tableName),
        ),
      );
    failOnDrift(problems);
  });

  it("declares exactly the named and unique indexes for every table", () => {
    const union = new Set([
      ...TABLES.map((table) => table.name),
      ...indexRows.keys(),
    ]);
    const problems = [...union]
      .sort()
      .flatMap((tableName) =>
        compareSets(
          `${tableName} indexes`,
          tablesByName.get(tableName)?.indexes ?? [],
          (indexRows.get(tableName) ?? []).sort(),
        ),
      );
    failOnDrift(problems);
  });

  it("declares exactly the check bodies present after migration, including unnamed inline checks", () => {
    const union = new Set([
      ...TABLES.map((table) => table.name),
      ...databaseTables,
    ]);
    const problems = [...union]
      .sort()
      .flatMap((tableName) =>
        checkDrift(
          tableName,
          tablesByName.get(tableName)?.checkBodies ?? [],
          databaseCheckBodies(tableName),
        ),
      );
    failOnDrift(problems);
  });

  it("covers the inline checks from migrations 0006 and 0026 on both sides", () => {
    // These three checks exist in migrated databases only as unnamed inline
    // column constraints; a name-only comparison cannot see them. Pin the
    // bodies explicitly so dropping any one (from schema.ts or the
    // migration text) fails here even if the sets above are loosened.
    const inlineChecks: Array<[string, string]> = [
      ["users", "role in('owner','member')"],
      ["capture_tokens", "kind in('capture','caldav')"],
      ["lists", "mode in('tasks','checklist')"],
    ];
    for (const [tableName, body] of inlineChecks) {
      expect(
        tablesByName.get(tableName)?.checkBodies,
        `${tableName} schema.ts check bodies`,
      ).toContain(body);
      expect(
        databaseCheckBodies(tableName),
        `${tableName} migrated check bodies`,
      ).toContain(body);
    }
  });

  it("fails when a check body is dropped from the schema.ts side (synthetic mutation)", () => {
    const tableName = "users";
    const schemaBodies = tablesByName.get(tableName)!.checkBodies;
    const databaseBodies = databaseCheckBodies(tableName);
    // Fixture manipulation: pretend schema.ts no longer declares the role
    // check. The same drift computation the parity test above relies on
    // must report the migrated body as undeclared.
    const mutatedSchemaBodies = schemaBodies.filter(
      (body) => body !== "role in('owner','member')",
    );
    expect(mutatedSchemaBodies.length).toBe(schemaBodies.length - 1);
    const problems = checkDrift(tableName, mutatedSchemaBodies, databaseBodies);
    expect(problems.join("\n")).toMatch(
      /present in migrated database but not in schema\.ts: .*role in\('owner','member'\)/,
    );
  });

  it("fails when a check body is dropped from the migrated database side (synthetic mutation)", () => {
    const tableName = "lists";
    const schemaBodies = tablesByName.get(tableName)!.checkBodies;
    const databaseBodies = databaseCheckBodies(tableName);
    // Fixture manipulation: pretend the migrated CREATE TABLE lost the
    // mode check (e.g. a future migration rebuilt the table without it).
    const mutatedDatabaseBodies = databaseBodies.filter(
      (body) => body !== "mode in('tasks','checklist')",
    );
    expect(mutatedDatabaseBodies.length).toBe(databaseBodies.length - 1);
    const problems = checkDrift(tableName, schemaBodies, mutatedDatabaseBodies);
    expect(problems.join("\n")).toMatch(
      /missing from migrated database: .*mode in\('tasks','checklist'\)/,
    );
  });
});
