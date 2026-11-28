#!/usr/bin/env node
/**
 * Create a hand-authored, forward-only SQL migration and append it to the
 * journal with a monotonic `when`.
 *
 * Usage:
 *   pnpm --filter @morrow/db db:new-migration add_feature
 *
 * The generated SQL file is a stub. Write the DDL yourself; drizzle-kit
 * generate is not the supported path until the missing snapshots are rebuilt.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_MIGRATIONS_DIR,
  JOURNAL_VERSION,
  TAG_PATTERN,
  validateMigrations,
} from "./check-migrations.mjs";

const NAME_PATTERN = /^[a-z0-9_]+$/;

const USAGE = `Usage: pnpm --filter @morrow/db db:new-migration <name>
  <name> must match /^[a-z0-9_]+$/ (for example: add_feature).`;

/**
 * @param {string} name
 * @param {string} [migrationsDir]
 * @param {number} [now]
 * @returns {{ idx: number, when: number, tag: string, sqlPath: string, journalPath: string }}
 */
export function createMigration(
  name,
  migrationsDir = DEFAULT_MIGRATIONS_DIR,
  now = Date.now(),
) {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error(USAGE);
  }
  if (!NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid migration name ${JSON.stringify(name)}; expected /^[a-z0-9_]+$/ (for example: add_feature).`,
    );
  }

  const resolved = path.resolve(migrationsDir);
  const journalPath = path.join(resolved, "meta", "_journal.json");

  const problems = validateMigrations(resolved);
  if (problems.length > 0) {
    throw new Error(
      `Refusing to add a migration to an inconsistent journal:\n${problems
        .map((problem) => `  - ${problem}`)
        .join("\n")}`,
    );
  }

  const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  const last = journal.entries[journal.entries.length - 1];
  if (!last) {
    throw new Error("Refusing to add a migration: the journal has no entries.");
  }

  const idx = last.idx + 1;
  const when = Math.max(now, last.when + 1000);
  const tag = `${String(idx + 1).padStart(4, "0")}_${name}`;

  if (!TAG_PATTERN.test(tag)) {
    throw new Error(
      `Refusing to add a migration: generated tag ${JSON.stringify(tag)} is invalid.`,
    );
  }
  if (journal.entries.some((entry) => entry.tag === tag)) {
    throw new Error(
      `Refusing to add a migration: tag "${tag}" already exists in the journal.`,
    );
  }
  const nameInUse = journal.entries.find(
    (entry) => typeof entry.tag === "string" && entry.tag.slice(5) === name,
  );
  if (nameInUse) {
    throw new Error(
      `Refusing to add a duplicate migration name "${name}"; it is already used by "${nameInUse.tag}". Choose a different name.`,
    );
  }

  const sqlPath = path.join(resolved, `${tag}.sql`);
  const sql = `-- ${tag}
--
-- TODO: write the forward-only DDL for this migration.
-- Hand-authored SQL; drizzle-kit generate is not supported while migration
-- snapshots are missing. Never edit an applied migration.
-- See docs/RUNBOOK.md ("Upgrades").

`;

  let created = false;
  try {
    fs.writeFileSync(sqlPath, sql, { flag: "wx" });
    created = true;

    journal.entries.push({
      idx,
      version: JOURNAL_VERSION,
      when,
      tag,
      breakpoints: true,
    });
    fs.writeFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  } catch (err) {
    if (created) {
      try {
        fs.unlinkSync(sqlPath);
      } catch {
        // Keep the original error; the journal was not written.
      }
    }
    if (err && typeof err === "object" && err.code === "EEXIST") {
      throw new Error(
        `Refusing to overwrite existing migration file ${sqlPath}.`,
      );
    }
    throw err;
  }

  return { idx, when, tag, sqlPath, journalPath };
}

/**
 * @param {string[]} [argv]
 * @returns {number} process exit code
 */
export function main(argv = process.argv.slice(2)) {
  const name = argv[0];
  if (!name) {
    console.error(USAGE);
    return 1;
  }

  try {
    const created = createMigration(name);
    const relative = path.relative(process.cwd(), created.sqlPath);
    console.log(`Created ${relative}`);
    console.log(
      `Journal entry: idx=${created.idx} when=${created.when} tag=${created.tag}`,
    );
    console.log("Edit the TODO stub before running migrations.");
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  process.exit(main());
}
