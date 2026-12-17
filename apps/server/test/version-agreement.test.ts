/**
 * Version agreement across the twelve release locations (see the release
 * checklist in docs/RUNBOOK.md).
 *
 * The seven package.json `version` fields and the five source literals must
 * all equal the root package.json version. The literals are found by their
 * distinctive assignment patterns at each site, not by line number or by a
 * bare search for the version string, so a change at the site fails here
 * instead of silently drifting. If a site's pattern moves, update the
 * pattern below together with the RUNBOOK release checklist.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

function readText(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function readJsonVersion(relPath: string): string {
  const parsed = JSON.parse(readText(relPath)) as { version?: unknown };
  expect(typeof parsed.version, `${relPath} should have a version field`).toBe(
    "string",
  );
  return parsed.version as string;
}

const ROOT_VERSION = readJsonVersion("package.json");

const PACKAGE_JSONS = [
  "package.json",
  "apps/server/package.json",
  "apps/web/package.json",
  "packages/shared/package.json",
  "packages/db/package.json",
  "packages/domain/package.json",
  "packages/agent/package.json",
] as const;

const SOURCE_LITERALS = [
  {
    file: "apps/server/src/routes.ts",
    symbol: "APP_VERSION",
    pattern: /const APP_VERSION = "([^"]+)";/,
  },
  {
    file: "apps/server/src/index.ts",
    symbol: "OpenAPI info.version",
    pattern: /title: "Morrow API", version: "([^"]+)"/,
  },
  {
    file: "apps/server/src/backup.ts",
    symbol: "BACKUP_APP_VERSION",
    pattern: /export const BACKUP_APP_VERSION = "([^"]+)" as const;/,
  },
  {
    file: "apps/web/src/components/settings/SettingsAboutSection.tsx",
    symbol: 'Version row (<Row label="Version" ...>)',
    pattern: /<Row label="Version" value="([^"]+)"/,
  },
  {
    file: "packages/agent/src/tools.ts",
    symbol: "McpServer version in createRemindersMcpServer",
    pattern: /new McpServer\(\{ name: "morrow-reminders", version: "([^"]+)" \}\)/,
  },
] as const;

describe("version agreement", () => {
  it.each(PACKAGE_JSONS)(
    "%s version matches the root package.json version",
    (relPath) => {
      expect(readJsonVersion(relPath)).toBe(ROOT_VERSION);
    },
  );

  it.each(SOURCE_LITERALS)(
    "$file $symbol matches the root package.json version",
    ({ file, symbol, pattern }) => {
      // matchAll (global copy of the site pattern) so a duplicate literal
      // drifting in beside the real one fails here instead of hiding
      // behind the first match: exactly one match per site file.
      const matches = [
        ...readText(file).matchAll(new RegExp(pattern.source, "g")),
      ];
      expect(
        matches,
        `${file} (${symbol}) should contain its version literal pattern ${pattern} exactly once`,
      ).toHaveLength(1);
      expect(matches[0]![1]).toBe(ROOT_VERSION);
    },
  );
});
