import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { is } from "drizzle-orm";
import { SQLiteTable, getTableConfig } from "drizzle-orm/sqlite-core";
import { openDatabase, type MorrowDatabase } from "../src/index.js";
import * as schema from "../src/schema.js";

interface TableShape {
  name: string;
  columns: string[];
  indexes: string[];
  checks: string[];
}

interface SqliteMasterRow {
  name: string;
  tbl_name: string;
  sql: string | null;
}

/**
 * Every table exported from schema.ts, in a deterministic order. Generated
 * SQLite columns are included because the database is inspected with
 * `PRAGMA table_xinfo`, which reports them (unlike `table_info`).
 */
const TABLES: TableShape[] = Object.values(schema)
  .filter((value): value is SQLiteTable => is(value, SQLiteTable))
  .map((table) => {
    const config = getTableConfig(table);
    return {
      name: config.name,
      columns: config.columns.map((column) => column.name).sort(),
      indexes: config.indexes.map((index) => index.config.name).sort(),
      checks: config.checks.map((check) => check.name).sort(),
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

  function databaseChecks(tableName: string): string[] {
    const row = handle.sqlite
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(tableName) as { sql: string | null } | undefined;
    if (!row?.sql) return [];

    const names: string[] = [];
    const pattern =
      /CONSTRAINT\s+(?:"([^"]+)"|([A-Za-z0-9_]+))\s+CHECK\b/gi;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(row.sql)) !== null) {
      names.push(match[1] ?? match[2]!);
    }
    return names.sort();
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

  it("declares exactly the named checks for every table", () => {
    const union = new Set([
      ...TABLES.map((table) => table.name),
      ...databaseTables,
    ]);
    const problems = [...union]
      .sort()
      .flatMap((tableName) =>
        compareSets(
          `${tableName} checks`,
          tablesByName.get(tableName)?.checks ?? [],
          databaseChecks(tableName),
        ),
      );
    failOnDrift(problems);
  });
});
