/**
 * Guard for the repeatable real-server CalDAV radicale interop script.
 *
 * Static and CLI-behavior checks always run: the script is executable,
 * dependency-light, uses the digest-pinned official Radicale image, builds an
 * explicit allowlisted child environment, and handles `--help` / invalid
 * arguments and Morrow reuse validation. The full Docker + Radicale + isolated
 * Morrow run is opt-in with RUN_RADICALE_INTEROP=1 (the CI integration job can
 * also run the script directly). Without opt-in that test is skipped; if
 * RUN_RADICALE_INTEROP=1 is set while Docker is unavailable it fails
 * explicitly rather than silently skipping.
 *
 * This does not replace the physical-client matrix in docs/CALDAV-INTEROP.md.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const SCRIPT = path.join(REPO_ROOT, "scripts", "caldav-radicale-interop.mjs");
const RADICALE_IMAGE =
  "kozea/radicale:3.9.3@sha256:93f3677e53cab716562b33fa377457ffc994f684ef7df3764ec391bc51b42797";

function runScript(
  args: string[] = [],
  envOverrides: Record<string, string | undefined> = {},
) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.MORROW_URL;
  delete env.MORROW_CALDAV_TOKEN;
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    // Keep this above the 180s internal Docker pull budget and below the
    // 300s vitest test timeout so a hung child fails with its own spawn
    // error and output rather than a simultaneous kill.
    timeout: 240_000,
    maxBuffer: 10 * 1024 * 1024,
  });
}

function listInteropContainers(): string[] {
  const result = spawnSync(
    "docker",
    ["ps", "-a", "--format", "{{.Names}}"],
    { encoding: "utf8", timeout: 15_000 },
  );
  if (result.status !== 0) return [];
  return result.stdout
    .split(/\r?\n/)
    .map((name) => name.trim())
    .filter((name) => name.startsWith("morrow-caldav-interop-radicale-"));
}

function listInteropTempEntries(): string[] {
  try {
    return readdirSync(tmpdir()).filter(
      (name) =>
        name.startsWith("morrow-caldav-radicale-") ||
        name.startsWith("morrow-caldav-server-"),
    );
  } catch {
    return [];
  }
}

/**
 * Extract a top-level function source block by matching braces while ignoring
 * braces in strings/line and block comments (enough for this dependency-free
 * script). Returns null when the named function declaration is absent.
 */
function extractFunctionSource(source: string, name: string): string | null {
  const declaration = new RegExp(
    `(?:^|\\n)(?:async\\s+)?function\\s+${name}\\s*\\(`,
  ).exec(source);
  if (!declaration) return null;
  // Required functions use plain or destructured parameter lists; the body
  // starts at the first `{` after the closing `)` of the parameter list.
  const paramEnd = source.indexOf(")", declaration.index);
  if (paramEnd < 0) return null;
  const open = source.indexOf("{", paramEnd);
  if (open < 0) return null;
  let depth = 0;
  let quote: '"' | "'" | "`" | null = null;
  let lineComment = false;
  let blockComment = false;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (char === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (char === "\\") {
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "/" && next === "/") {
      lineComment = true;
      index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(declaration.index, index + 1).trimStart();
      }
    }
  }
  return null;
}

function probeDocker(): { available: boolean; detail: string } {
  const result = spawnSync(
    "docker",
    ["version", "--format", "{{.Server.Version}}"],
    { encoding: "utf8", timeout: 15_000 },
  );
  if (result.status === 0) return { available: true, detail: "" };
  const detail =
    [result.error?.message, result.stderr, result.stdout]
      .filter(Boolean)
      .join(" | ")
      .trim() || `exit ${String(result.status)}`;
  return { available: false, detail };
}

const RUN_INTEROP = process.env.RUN_RADICALE_INTEROP === "1";
const dockerProbe = RUN_INTEROP ? probeDocker() : { available: false, detail: "" };

describe("CalDAV Radicale interop script", () => {
  it("is executable, dependency-light, and targets the pinned official Radicale image", () => {
    const stat = statSync(SCRIPT);
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o111).not.toBe(0);

    const source = readFileSync(SCRIPT, "utf8");
    expect(source.startsWith("#!/usr/bin/env node\n")).toBe(true);

    const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map(
      (match) => match[1],
    );
    expect(imports.length).toBeGreaterThan(0);
    for (const specifier of imports) {
      expect(specifier, `unexpected dependency import ${specifier}`).toMatch(
        /^node:/,
      );
    }

    expect(source).toContain(RADICALE_IMAGE);
    expect(source).toMatch(/@sha256:[0-9a-f]{64}/);

    // Core script functions must actually be declared (not just mentioned in
    // comments), and the child environment must be an explicit allowlist.
    const requiredFunctions = [
      "buildIsolatedServerEnv",
      "validateMorrowUrl",
      "propstatHasHrefProp",
      "europeBerlinZoneIsValid",
      "getFreePort",
      "startIsolatedMorrow",
      "removeRadicaleContainer",
      "cleanupOnce",
      "handleShutdownSignal",
    ] as const;
    const functionSources = new Map<string, string>();
    for (const name of requiredFunctions) {
      const fnSource = extractFunctionSource(source, name);
      expect(fnSource, `missing function declaration ${name}`).not.toBeNull();
      functionSources.set(name, fnSource ?? "");
    }

    // No implicit parent-environment spread anywhere in the script.
    expect([...source.matchAll(/\.\.\.\s*process\.env/g)]).toHaveLength(0);

    const envBuilder = functionSources.get("buildIsolatedServerEnv") ?? "";
    expect(envBuilder).not.toMatch(/\.\.\.\s*process\.env/);
    expect(envBuilder).not.toMatch(/\bdelete\s+env\b/);
    const returnMatch = /return\s*\{([\s\S]*?)\};/.exec(envBuilder);
    expect(
      returnMatch,
      "buildIsolatedServerEnv must return an explicit object literal",
    ).not.toBeNull();
    const envReturn = returnMatch?.[1] ?? "";
    expect(envReturn).not.toContain("...");
    const envKeys = [
      ...envReturn.matchAll(/\b([A-Z][A-Z0-9_]*)\s*:/g),
    ]
      .map((match) => match[1])
      .filter((key): key is string => Boolean(key))
      .sort();
    expect(envKeys).toEqual(
      [
        "APP_URL",
        "ATTACHMENTS_DIR",
        "BACKUP_DIR",
        "DATABASE_PATH",
        "HOME",
        "HOST",
        "LOG_LEVEL",
        "MCP_ENABLED",
        "NODE_ENV",
        "PATH",
        "PORT",
        "SECRETS_DIR",
        "SETUP_MODE",
        "SETUP_TOKEN",
        "TMPDIR",
        "TZ",
      ].sort(),
    );
    expect(envReturn).toContain('MCP_ENABLED: "false"');
    expect(envReturn).toContain('SETUP_MODE: "token"');
    for (const forbidden of [
      "ACTIVITY_RETENTION_DAYS",
      "CALDAV_TOKEN",
      "EMAIL_ALLOWED_FROM",
      "HERMES_API_KEY",
      "OPENAI_API_KEY",
      "PUSH_ENDPOINT_ALLOWLIST",
      "VAPID_PRIVATE_KEY",
      "VAPID_PUBLIC_KEY",
    ]) {
      expect(envKeys, `forbidden inherited env key ${forbidden}`).not.toContain(
        forbidden,
      );
    }

    const startSource = functionSources.get("startIsolatedMorrow") ?? "";
    expect(startSource).toContain("MORROW_START_ATTEMPTS");
    expect(startSource).toMatch(/EADDRINUSE/);
    expect(functionSources.get("removeRadicaleContainer") ?? "").toMatch(
      /docker\(\[\s*"rm",\s*"-f"/,
    );
    expect(functionSources.get("removeRadicaleContainer") ?? "").toContain(
      "removed.status === 0",
    );
    expect(functionSources.get("cleanupOnce") ?? "").toContain(
      "state.createdMorrowPaths.delete",
    );

    // Required protocol methods/headers and CLI/environment contracts.
    for (const required of [
      "MORROW_URL",
      "MORROW_CALDAV_TOKEN",
      "apps/server/dist/index.js",
      "pnpm build",
      "--help",
      "127.0.0.1::5232",
      "SIGHUP",
      "MKCALENDAR",
      "calendar-query",
      "PROPFIND",
      "if-match",
    ]) {
      expect(source, `script should contain ${required}`).toContain(required);
    }

    // Key named checks must actually be emitted via check(...) calls.
    const literalCheckNames = new Set(
      [...source.matchAll(/\bcheck\(\s*"([^"]+)"/g)].map(
        (match) => match[1] ?? "",
      ),
    );
    for (const checkName of [
      "morrow discovery: well-known PROPFIND redirects to /caldav/",
      "morrow discovery: /caldav/ PROPFIND returns principal and calendar home",
      "radicale discovery: PROPFIND returns current-user-principal",
      "radicale discovery: calendar-home-set resolves to the user home",
      "morrow stale If-Match PUT is rejected 412",
      "radicale stale If-Match PUT is rejected 412",
      "morrow DELETE with If-Match returns 204",
      "radicale DELETE with If-Match returns 200/204",
      "radicale calendar-query time-range REPORT returns the timed VTODO",
    ]) {
      expect(literalCheckNames.has(checkName), `missing check ${checkName}`).toBe(
        true,
      );
    }
  });

  it("prints usage on --help/-h without starting Docker or Morrow", () => {
    for (const flag of ["--help", "-h"]) {
      const result = runScript([flag]);
      expect(result.error).toBeUndefined();
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain("Usage:");
      expect(result.stdout).toContain("MORROW_URL");
      expect(result.stdout).toContain("MORROW_CALDAV_TOKEN");
      expect(result.stdout).toContain("apps/server/dist/index.js");
      expect(result.stdout).toContain("pnpm build");
      expect(result.stdout).toContain("Radicale");
      expect(result.stdout).toContain(RADICALE_IMAGE);
      expect(result.stdout).toContain("origin only");
      expect(result.stdout).not.toMatch(/^(?:PASS|FAIL|INFO) /m);
      expect(result.stderr).toBe("");
    }
  });

  it("rejects unknown CLI arguments with usage and no side effects", () => {
    for (const arg of ["--not-a-flag", "unexpected-positional"]) {
      const result = runScript([arg]);
      expect(result.error).toBeUndefined();
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(`Unknown argument: ${arg}`);
      expect(result.stderr).toContain("Usage:");
    }
  });

  it("rejects partial or unsafe reuse environment before touching Docker", () => {
    for (const overrides of [
      { MORROW_URL: "http://127.0.0.1:9" },
      { MORROW_CALDAV_TOKEN: "morrow_not-a-real-token" },
    ]) {
      const result = runScript([], overrides);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("MORROW_URL");
      expect(result.stderr).toContain("MORROW_CALDAV_TOKEN");
      expect(result.stdout).toBe("");
    }

    for (const badUrl of [
      "http://127.0.0.1:3000/caldav",
      "http://127.0.0.1:3000/?x=1",
      "http://127.0.0.1:3000/#frag",
      "http://user:pass@127.0.0.1:3000",
      "ftp://127.0.0.1:3000",
    ]) {
      const result = runScript([], {
        MORROW_URL: badUrl,
        MORROW_CALDAV_TOKEN: "morrow_not-a-real-token",
      });
      expect(result.error).toBeUndefined();
      expect(result.status, `${badUrl}\n${result.stderr}`).toBe(2);
      expect(result.stderr).toContain("MORROW_URL");
      expect(result.stdout).toBe("");
    }
  });

  it.skipIf(!RUN_INTEROP)(
    "runs the full Morrow <-> Radicale interop when RUN_RADICALE_INTEROP=1 (fails explicitly without Docker)",
    { timeout: 300_000 },
    () => {
      if (!dockerProbe.available) {
        throw new Error(
          `RUN_RADICALE_INTEROP=1 requires Docker with a running daemon, but the docker probe failed: ${dockerProbe.detail}`,
        );
      }
      const beforeContainers = listInteropContainers();
      const beforeTempEntries = new Set(listInteropTempEntries());
      // Poisoned parent env must not leak into the isolated Morrow child or
      // alter the run (the script builds an explicit allowlist).
      const result = runScript([], {
        OPENAI_API_KEY: "test-canary-openai",
        VAPID_PRIVATE_KEY: "test-canary-vapid-private",
        VAPID_PUBLIC_KEY: "test-canary-vapid-public",
        HERMES_API_KEY: "test-canary-hermes",
        PUSH_ENDPOINT_ALLOWLIST: "https://example.invalid",
        EMAIL_ALLOWED_FROM: "canary@example.invalid",
        ACTIVITY_RETENTION_DAYS: "1",
        CALDAV_TOKEN: "test-canary-caldav",
        MCP_ENABLED: "true",
        TRUST_PROXY: "0.0.0.0/0",
      });
      const combined = `${result.stdout}\n${result.stderr}`;
      expect(result.error).toBeUndefined();
      expect(result.status, combined).toBe(0);
      expect(result.stdout).toContain(RADICALE_IMAGE);
      expect(result.stdout).toContain("CalDAV Radicale interop: all ");
      expect(result.stdout).toContain("checks passed.");
      expect(result.stdout).not.toMatch(/^FAIL /m);
      expect(result.stderr).not.toContain("FAIL");

      const passCount = result.stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith("PASS ")).length;
      expect(passCount).toBeGreaterThanOrEqual(40);

      for (const required of [
        "morrow discovery: well-known PROPFIND redirects to /caldav/",
        "morrow discovery: /caldav/ PROPFIND returns principal and calendar home",
        "radicale discovery: PROPFIND returns current-user-principal",
        "radicale discovery: calendar-home-set resolves to the user home",
        "morrow all-day VTODO PUT creates resource (201)",
        "radicale accepts exact Morrow all-day VTODO PUT (201)",
        "morrow timed TZID VTODO PUT creates resource (201)",
        "radicale accepts exact Morrow timed TZID VTODO PUT (201)",
        "radicale GET of Morrow timed TZID VTODO: VTIMEZONE matches Europe/Berlin with valid observances/offsets",
        "morrow stale If-Match PUT is rejected 412",
        "morrow current If-Match PUT returns 204",
        "radicale stale If-Match PUT is rejected 412",
        "radicale current If-Match PUT returns 204",
        "morrow accepts exact Radicale-origin VTODO PUT (201)",
        "morrow calendar-query REPORT returns the updated VTODO",
        "radicale calendar-query REPORT returns stored VTODOs",
        "radicale calendar-query time-range REPORT returns the timed VTODO",
        "morrow DELETE with If-Match returns 204",
        "radicale DELETE with If-Match returns 200/204",
        "morrow deleted resource GET returns 404",
        "radicale deleted resource GET returns 404",
      ]) {
        expect(result.stdout).toContain(`PASS ${required}`);
      }

      const containerMatch =
        /INFO Radicale container: (morrow-caldav-interop-radicale-[^\s]+)/.exec(
          result.stdout,
        );
      expect(containerMatch, combined).not.toBeNull();
      const afterContainers = listInteropContainers();
      expect(afterContainers).not.toContain(containerMatch?.[1]);
      const newContainers = afterContainers.filter(
        (name) => !beforeContainers.includes(name),
      );
      expect(
        newContainers,
        "no leftover interop containers after full run",
      ).toEqual([]);
      const afterTempEntries = listInteropTempEntries();
      const newTempEntries = afterTempEntries.filter(
        (entry) => !beforeTempEntries.has(entry),
      );
      expect(
        newTempEntries,
        "no leftover interop temp dirs after full run",
      ).toEqual([]);
    },
  );
});
