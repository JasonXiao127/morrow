#!/usr/bin/env node
/**
 * Guard for hand-authored SQL migrations.
 *
 * The journal (`migrations/meta/_journal.json`) is the source of truth for
 * drizzle's migrator. A duplicated tag, a gap in `idx`, or a non-monotonic
 * `when` silently skips or reruns migrations, so fail loudly and early.
 *
 * Usage:
 *   pnpm --filter @morrow/db db:check
 *   node packages/db/scripts/check-migrations.mjs [migrations-dir]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_MIGRATIONS_DIR = path.resolve(HERE, "..", "migrations");
export const JOURNAL_VERSION = "6";
export const TAG_PATTERN = /^\d{4}_[a-z0-9_]+$/;

/**
 * Return every problem found in the journal and its SQL files, in a stable
 * order. An empty array means the migration set is safe to apply.
 *
 * @param {string} [migrationsDir]
 * @returns {string[]}
 */
export function validateMigrations(migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  const problems = [];
  const journalPath = path.join(migrationsDir, "meta", "_journal.json");
  let journal;

  try {
    journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  } catch (err) {
    return [
      `${journalPath}: cannot read migration journal (${err instanceof Error ? err.message : String(err)})`,
    ];
  }

  if (typeof journal !== "object" || journal === null || Array.isArray(journal)) {
    return [`${journalPath}: journal must be a JSON object`];
  }

  if (journal.version !== JOURNAL_VERSION) {
    problems.push(
      `journal version is ${JSON.stringify(journal.version)}; expected ${JSON.stringify(JOURNAL_VERSION)}`,
    );
  }

  if (!Array.isArray(journal.entries)) {
    problems.push("journal entries must be an array");
    return problems;
  }

  if (journal.entries.length === 0) {
    problems.push("journal has no entries");
  }

  const seenTags = new Map();

  journal.entries.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      problems.push(`entry[${index}]: must be a JSON object`);
      return;
    }

    const label =
      typeof entry.tag === "string"
        ? `entry[${index}] ("${entry.tag}")`
        : `entry[${index}]`;

    if (entry.idx !== index) {
      problems.push(
        `${label}: idx is ${JSON.stringify(entry.idx)}; expected ${index} (entries must be contiguous and zero-based)`,
      );
    }

    if (entry.version !== JOURNAL_VERSION) {
      problems.push(
        `${label}: version is ${JSON.stringify(entry.version)}; expected ${JSON.stringify(JOURNAL_VERSION)}`,
      );
    }

    if (typeof entry.tag !== "string" || !TAG_PATTERN.test(entry.tag)) {
      problems.push(
        `${label}: invalid tag ${JSON.stringify(entry.tag)}; expected /^\\d{4}_[a-z0-9_]+$/`,
      );
    } else {
      if (seenTags.has(entry.tag)) {
        problems.push(
          `${label}: duplicate tag "${entry.tag}" (already used by entry[${seenTags.get(entry.tag)}])`,
        );
      } else {
        seenTags.set(entry.tag, index);
      }

      const sqlPath = path.join(migrationsDir, `${entry.tag}.sql`);
      if (!fs.existsSync(sqlPath)) {
        problems.push(`${label}: missing migration file ${sqlPath}`);
      }
    }

    if (typeof entry.when !== "number" || !Number.isFinite(entry.when)) {
      problems.push(
        `${label}: when is ${JSON.stringify(entry.when)}; expected a finite number`,
      );
    } else if (index > 0) {
      const previous = journal.entries[index - 1];
      if (
        previous &&
        typeof previous.when === "number" &&
        Number.isFinite(previous.when) &&
        entry.when <= previous.when
      ) {
        problems.push(
          `${label}: when (${entry.when}) must be strictly greater than entry[${index - 1}] (${previous.when})`,
        );
      }
    }
  });

  return problems;
}

/**
 * @param {string} [migrationsDir]
 * @returns {number} process exit code
 */
export function main(migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  const resolved = path.resolve(migrationsDir);
  const problems = validateMigrations(resolved);
  if (problems.length > 0) {
    console.error(
      `Migration journal check failed (${problems.length} problem${problems.length === 1 ? "" : "s"}):`,
    );
    for (const problem of problems) console.error(`  - ${problem}`);
    return 1;
  }
  console.log(`Migration journal and SQL files are consistent: ${resolved}`);
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  process.exit(main(process.argv[2]));
}
