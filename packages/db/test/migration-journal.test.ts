import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_MIGRATIONS_DIR,
  TAG_PATTERN,
  validateMigrations,
} from "../scripts/check-migrations.mjs";

interface JournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}

interface Journal {
  version: string;
  dialect: string;
  entries: JournalEntry[];
}

const JOURNAL_PATH = path.join(
  DEFAULT_MIGRATIONS_DIR,
  "meta",
  "_journal.json",
);

const REAL_JOURNAL = JSON.parse(
  fs.readFileSync(JOURNAL_PATH, "utf8"),
) as Journal;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Write a copy of the real journal (optionally mutated) plus a stub .sql file
 * for every valid tag, so each test can isolate one journal violation.
 */
function fixture(mutate?: (journal: Journal) => void): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-journal-"));
  tempDirs.push(dir);
  const migrationsDir = path.join(dir, "migrations");
  fs.mkdirSync(path.join(migrationsDir, "meta"), { recursive: true });

  const journal = structuredClone(REAL_JOURNAL);
  mutate?.(journal);

  fs.writeFileSync(
    path.join(migrationsDir, "meta", "_journal.json"),
    JSON.stringify(journal, null, 2),
  );
  for (const entry of journal.entries) {
    if (typeof entry.tag === "string" && TAG_PATTERN.test(entry.tag)) {
      fs.writeFileSync(
        path.join(migrationsDir, `${entry.tag}.sql`),
        "SELECT 1;\n",
      );
    }
  }
  return migrationsDir;
}

describe("migration journal", () => {
  it("is valid and contiguous with a matching SQL file per entry", () => {
    expect(validateMigrations(DEFAULT_MIGRATIONS_DIR)).toEqual([]);
    expect(REAL_JOURNAL.version).toBe("6");
    expect(REAL_JOURNAL.entries.length).toBeGreaterThan(0);

    const tags = REAL_JOURNAL.entries.map((entry) => entry.tag);
    expect(new Set(tags).size, "journal tags must be unique").toBe(tags.length);

    REAL_JOURNAL.entries.forEach((entry, index) => {
      expect(entry.idx, `entry[${index}] idx`).toBe(index);
      expect(entry.version, `entry[${index}] version`).toBe("6");
      expect(entry.tag, `entry[${index}] tag`).toMatch(TAG_PATTERN);
      expect(
        fs.existsSync(path.join(DEFAULT_MIGRATIONS_DIR, `${entry.tag}.sql`)),
        `entry[${index}] (${entry.tag}) must have a matching .sql file`,
      ).toBe(true);

      if (index > 0) {
        const previous = REAL_JOURNAL.entries[index - 1]!;
        expect(
          entry.when,
          `entry[${index}] (${entry.tag}) when must be greater than ${previous.tag}`,
        ).toBeGreaterThan(previous.when);
      }
    });
  });

  it("reports a wrong journal version first", () => {
    const dir = fixture((journal) => {
      journal.version = "5";
    });
    const problems = validateMigrations(dir);
    expect(problems[0]).toMatch(/journal version is "5"; expected "6"/);
  });

  it("reports a non-contiguous idx first", () => {
    const dir = fixture((journal) => {
      journal.entries[2]!.idx = 9;
    });
    const problems = validateMigrations(dir);
    expect(problems[0]).toMatch(/entry\[2\].*idx is 9; expected 2/);
  });

  it("reports an entry version mismatch first", () => {
    const dir = fixture((journal) => {
      journal.entries[1]!.version = "5";
    });
    const problems = validateMigrations(dir);
    expect(problems[0]).toMatch(/entry\[1\].*version is "5"; expected "6"/);
  });

  it("reports an invalid tag first", () => {
    const dir = fixture((journal) => {
      journal.entries[1]!.tag = "Add Feature!";
    });
    const problems = validateMigrations(dir);
    expect(problems[0]).toMatch(/entry\[1\].*invalid tag "Add Feature!"/);
  });

  it("reports a duplicate tag first", () => {
    const dir = fixture((journal) => {
      journal.entries[2]!.tag = journal.entries[1]!.tag;
    });
    const problems = validateMigrations(dir);
    expect(problems[0]).toMatch(/duplicate tag/);
  });

  it("reports a missing SQL file first", () => {
    const dir = fixture();
    fs.rmSync(
      path.join(dir, `${REAL_JOURNAL.entries[2]!.tag}.sql`),
    );
    const problems = validateMigrations(dir);
    expect(problems[0]).toMatch(/missing migration file/);
  });

  it("reports non-increasing when values first", () => {
    const dir = fixture((journal) => {
      journal.entries[2]!.when = journal.entries[1]!.when;
    });
    const problems = validateMigrations(dir);
    expect(problems[0]).toMatch(
      /when \(\d+\) must be strictly greater than entry\[1\]/,
    );
  });
});
