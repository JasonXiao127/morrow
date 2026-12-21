/**
 * Release-tooling invariants from the Muse Ember session audit:
 *  - Node is pinned to 22 in .nvmrc, package engines, and CI workflows;
 *  - CI runs the production audit, digest-pin check, and browser e2e suite,
 *    and the nightly workflow runs the chaos fuzzer;
 *  - the local release gate enforces a clean tree and covers every automated
 *    release check;
 *  - the recurrence benchmark, CalDAV Radicale interop, local push receiver,
 *    HTTP contract, and JSON backup round-trip scripts are wired into root
 *    scripts, CI, and the release gate;
 *  - Docker builds carry a Git revision label, and deploy/upgrade.sh refuses
 *    dirty trees, verifies the deployed image revision, and rolls back failed
 *    cutovers.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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

function readJson<T>(relPath: string): T {
  return JSON.parse(readText(relPath)) as T;
}

function ciJob(ci: string, jobId: string): string {
  const lines = ci.split("\n");
  const start = lines.findIndex((line) => line === `  ${jobId}:`);
  expect(
    start,
    `CI should define a dedicated ${jobId} job`,
  ).toBeGreaterThanOrEqual(0);
  const block: string[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(line)) break;
    block.push(line);
  }
  return block.join("\n");
}

function assertOrder(
  text: string,
  before: string,
  after: string,
  label: string,
): void {
  const beforeIndex = text.indexOf(before);
  expect(
    beforeIndex,
    `${label} should include ${before}`,
  ).toBeGreaterThanOrEqual(0);
  const afterIndex = text.indexOf(after);
  expect(
    afterIndex,
    `${label} should include ${after}`,
  ).toBeGreaterThanOrEqual(0);
  expect(
    beforeIndex,
    `${label}: ${before} must appear before ${after}`,
  ).toBeLessThan(afterIndex);
}

const PACKAGE_JSONS = [
  "package.json",
  "apps/server/package.json",
  "apps/web/package.json",
  "packages/shared/package.json",
  "packages/db/package.json",
  "packages/domain/package.json",
  "packages/agent/package.json",
] as const;

describe("release tooling", () => {
  it("pins Node 22 consistently in .nvmrc, every workspace engine, and CI", () => {
    expect(readText(".nvmrc").trim()).toBe("22");

    for (const relPath of PACKAGE_JSONS) {
      const pkg = readJson<{ engines?: { node?: unknown } }>(relPath);
      expect(pkg.engines?.node, `${relPath} engines.node`).toBe(">=22 <23");
    }

    const ci = readText(".github/workflows/ci.yml");
    expect(ci).toContain("node-version: 22");
    expect(ci).toContain("version: 9.12.3");
    expect(ci).not.toContain("node-version: 24");

    const nightly = readText(".github/workflows/nightly.yml");
    expect(nightly).toContain("node-version: 22");
  });

  it("runs audit, digest-pin, and browser e2e gates in CI and chaos nightly", () => {
    const ci = readText(".github/workflows/ci.yml");
    expect(ci).toContain("pnpm audit --prod --audit-level high");
    expect(ci).toContain("./deploy/pin-images.sh --check");
    expect(ci).toContain("playwright install --with-deps chromium");
    expect(ci).toContain("run: ./e2e.sh");
    expect(ci).toContain('--build-arg GIT_SHA="${GITHUB_SHA}"');
    expect(ci).toContain("org.opencontainers.image.revision");

    const nightly = readText(".github/workflows/nightly.yml");
    expect(nightly).toContain("QA_CHAOS");
    expect(nightly).toContain("e2e-browser/chaos-state-machine.spec.ts");
    expect(nightly).toContain("schedule:");
  });

  it("ships an executable release gate covering the automated checklist", () => {
    const gatePath = path.join(REPO_ROOT, "scripts/release-gate.sh");
    const gate = readText("scripts/release-gate.sh");
    expect(statSync(gatePath).mode & 0o111).not.toBe(0);

    for (const required of [
      "git status --porcelain",
      'Node 22 is required',
      "pnpm --version",
      "pnpm build",
      "pnpm typecheck",
      "pnpm test",
      "pnpm bench:recurrence",
      "pnpm verify:caldav",
      "pnpm drill:restore",
      "pnpm verify:http",
      "pnpm verify:backup",
      "pnpm audit --prod --audit-level high",
      "./deploy/pin-images.sh --check",
      "docker compose",
      "docker info >/dev/null 2>&1",
      "docker daemon is not running",
      "compose.hermes.yaml",
      "./e2e.sh",
      "SKIP_BROWSER=1 and SKIP_FRESH_GATE=1 are not allowed in the release gate",
      "-u SKIP_BROWSER -u SKIP_FRESH_GATE",
      "-u E2E_BASE -u E2E_WORKERS -u E2E_PASSWORD -u SETUP_TOKEN",
      "-u QA_CHAOS -u QA_CHAOS_RUNS -u QA_SEED",
      "e2e-browser/chaos-state-machine.spec.ts",
      "real-device Web Push",
      "real CalDAV client",
    ]) {
      expect(gate, `release-gate.sh should include ${required}`).toContain(
        required,
      );
    }

    const root = readJson<{ scripts?: Record<string, string> }>("package.json");
    expect(root.scripts?.["release:gate"]).toBe("./scripts/release-gate.sh");
  });

  it("wires the audit-remediation scripts into package scripts, CI, and the release gate", () => {
    const root = readJson<{ scripts?: Record<string, string> }>("package.json");
    expect(root.scripts?.["bench:recurrence"]).toBe(
      "node scripts/bench-recurrence.mjs",
    );
    expect(root.scripts?.["verify:caldav"]).toBe(
      "node scripts/caldav-radicale-interop.mjs",
    );
    expect(root.scripts?.["verify:http"]).toBe(
      "node scripts/verify-http-contracts.mjs",
    );
    expect(root.scripts?.["verify:backup"]).toBe(
      "node scripts/verify-backup-roundtrip.mjs",
    );
    expect(root.scripts?.["push:receiver"]).toBe(
      "node scripts/push-receiver.mjs",
    );
    expect(root.scripts?.["test:push-local"]).toBe(
      "pnpm --filter @morrow/server exec vitest run test/push-local-receiver.test.ts",
    );

    const ci = readText(".github/workflows/ci.yml");
    const validateJob = ciJob(ci, "validate");
    expect(validateJob).toContain("pnpm verify:http");
    expect(validateJob).toContain("pnpm verify:backup");
    assertOrder(validateJob, "pnpm build", "pnpm verify:http", "CI validate job");
    assertOrder(validateJob, "pnpm build", "pnpm verify:backup", "CI validate job");

    const benchmarkJob = ciJob(ci, "recurrence-benchmark");
    expect(benchmarkJob).toContain("name: Recurrence benchmark");
    expect(benchmarkJob).toContain("node-version: 22");
    expect(benchmarkJob).toContain("version: 9.12.3");
    expect(benchmarkJob).toContain("pnpm install --frozen-lockfile");
    expect(benchmarkJob).toContain("pnpm --filter @morrow/shared build");
    expect(benchmarkJob).toContain("pnpm bench:recurrence");
    assertOrder(
      benchmarkJob,
      "pnpm --filter @morrow/shared build",
      "pnpm bench:recurrence",
      "CI recurrence-benchmark job",
    );

    const caldavJob = ciJob(ci, "caldav-interop");
    expect(caldavJob).toContain("name: CalDAV Radicale interop");
    expect(caldavJob).toContain("node-version: 22");
    expect(caldavJob).toContain("version: 9.12.3");
    expect(caldavJob).toContain("pnpm install --frozen-lockfile");
    expect(caldavJob).toContain("pnpm build");
    expect(caldavJob).toContain("pnpm verify:caldav");
    expect(caldavJob).toContain(
      "RUN_RADICALE_INTEROP=1 pnpm --filter @morrow/server exec vitest run test/caldav-radicale-interop.test.ts",
    );
    assertOrder(
      caldavJob,
      "pnpm build",
      "pnpm verify:caldav",
      "CI caldav-interop job",
    );
    assertOrder(
      caldavJob,
      "pnpm verify:caldav",
      "RUN_RADICALE_INTEROP=1 pnpm --filter @morrow/server exec vitest run test/caldav-radicale-interop.test.ts",
      "CI caldav-interop job",
    );

    const gate = readText("scripts/release-gate.sh");
    const isolatedCaldav = "env -u MORROW_URL -u MORROW_CALDAV_TOKEN pnpm verify:caldav";
    expect(gate).toContain("pnpm bench:recurrence");
    expect(gate).toContain("pnpm verify:caldav");
    expect(gate).toContain(isolatedCaldav);
    expect(gate).toContain("pnpm verify:http");
    expect(gate).toContain("pnpm verify:backup");
    assertOrder(gate, "pnpm build", "pnpm bench:recurrence", "release-gate.sh");
    assertOrder(gate, "pnpm build", isolatedCaldav, "release-gate.sh");
    assertOrder(gate, "pnpm build", "pnpm verify:http", "release-gate.sh");
    assertOrder(gate, "pnpm build", "pnpm verify:backup", "release-gate.sh");
    assertOrder(gate, "pnpm drill:restore", "pnpm verify:http", "release-gate.sh");
    assertOrder(gate, "pnpm drill:restore", "pnpm verify:backup", "release-gate.sh");

    for (const relPath of [
      "scripts/bench-recurrence.mjs",
      "scripts/caldav-radicale-interop.mjs",
      "scripts/push-receiver.mjs",
      "scripts/verify-http-contracts.mjs",
      "scripts/verify-backup-roundtrip.mjs",
    ]) {
      const stat = statSync(path.join(REPO_ROOT, relPath));
      expect(stat.isFile(), `${relPath} should be a file`).toBe(true);
      expect(
        readText(relPath).startsWith("#!/usr/bin/env node\n"),
        `${relPath} should have a Node shebang`,
      ).toBe(true);
    }
    for (const relPath of [
      "scripts/bench-recurrence.mjs",
      "scripts/caldav-radicale-interop.mjs",
    ]) {
      expect(
        statSync(path.join(REPO_ROOT, relPath)).mode & 0o111,
        `${relPath} should be executable`,
      ).not.toBe(0);
    }

    const pushTestPath = path.join(
      REPO_ROOT,
      "apps/server/test/push-local-receiver.test.ts",
    );
    expect(statSync(pushTestPath).isFile()).toBe(true);
    expect(readText("apps/server/test/push-local-receiver.test.ts")).toContain(
      "scripts/push-receiver.mjs",
    );

    const crossTabSpecPath = path.join(
      REPO_ROOT,
      "apps/web/e2e-browser/cross-tab-idb.spec.ts",
    );
    expect(statSync(crossTabSpecPath).isFile()).toBe(true);
  });

  it("covers the pinned Radicale interop image in the digest-pin gate", () => {
    const caldavSource = readText("scripts/caldav-radicale-interop.mjs");
    expect(caldavSource).toMatch(
      /kozea\/radicale:[^"'\s]+@sha256:[0-9a-f]{64}/,
    );

    const pinImagesPath = path.join(REPO_ROOT, "deploy/pin-images.sh");
    expect(statSync(pinImagesPath).mode & 0o111).not.toBe(0);
    const pinImages = readText("deploy/pin-images.sh");
    expect(pinImages).toContain("scripts/caldav-radicale-interop.mjs");
  });

  it("fails pin-images.sh --check for an unpinned Radicale script image and passes when pinned", () => {
    const root = mkdtempSync(path.join(tmpdir(), "morrow-pin-images-"));
    try {
      const deployDir = path.join(root, "deploy");
      const scriptsDir = path.join(root, "scripts");
      const binDir = path.join(root, "bin");
      for (const dir of [deployDir, scriptsDir, binDir]) {
        mkdirSync(dir, { recursive: true });
      }
      const pinScript = path.join(deployDir, "pin-images.sh");
      copyFileSync(path.join(REPO_ROOT, "deploy/pin-images.sh"), pinScript);

      // Stub docker so the test never needs a daemon; the pinned scan must
      // not call it, while the unpinned suggestion path may.
      const dockerLog = path.join(root, "docker.log");
      const dockerStub = path.join(binDir, "docker");
      writeFileSync(
        dockerStub,
        '#!/bin/sh\nprintf "%s\\n" "$*" >> "$DOCKER_LOG"\nexit 1\n',
        { mode: 0o755 },
      );
      writeFileSync(dockerLog, "");

      writeFileSync(
        path.join(root, "compose.yaml"),
        `services:\n  app:\n    image: example/app:1@sha256:${"a".repeat(64)}\n`,
      );
      writeFileSync(
        path.join(root, "Dockerfile.app"),
        `FROM example/base:1@sha256:${"b".repeat(64)}\n`,
      );
      const caldavPath = path.join(
        scriptsDir,
        "caldav-radicale-interop.mjs",
      );
      const pinnedImage = `kozea/radicale:3.9.3@sha256:${"c".repeat(64)}`;

      const env = {
        ...process.env,
        DOCKER_LOG: dockerLog,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
      };
      const runCheck = () =>
        spawnSync("bash", [pinScript, "--check"], {
          cwd: root,
          env,
          encoding: "utf8",
          timeout: 15_000,
        });

      writeFileSync(
        caldavPath,
        'const RADICALE_IMAGE = "kozea/radicale:3.9.3";\n',
      );
      const unpinned = runCheck();
      expect(unpinned.error).toBeUndefined();
      expect(unpinned.status).not.toBe(0);
      expect(unpinned.stdout).toContain("mutable  kozea/radicale:3.9.3");
      expect(unpinned.stderr).toContain(
        "FAIL: at least one image is not digest-pinned",
      );

      writeFileSync(dockerLog, "");
      writeFileSync(
        caldavPath,
        `const RADICALE_IMAGE =\n  "${pinnedImage}";\n`,
      );
      const pinned = runCheck();
      expect(pinned.error).toBeUndefined();
      expect(pinned.status, pinned.stderr || pinned.stdout).toBe(0);
      expect(pinned.stdout).toContain(`pinned   ${pinnedImage}`);
      expect(pinned.stdout).not.toContain("mutable");
      expect(pinned.stderr).toBe("");
      expect(readFileSync(dockerLog, "utf8")).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("polls /readyz with the secret-file token taking precedence over env", () => {
    const upgrade = readText("deploy/upgrade.sh");
    const match = /node -e '([\s\S]*?)' >\/dev\/null/.exec(upgrade);
    expect(match?.[1]).toBeTruthy();
    const probe = match![1]!;
    const root = mkdtempSync(path.join(tmpdir(), "morrow-readyz-probe-"));
    try {
      const secrets = path.join(root, "secrets");
      mkdirSync(secrets, { recursive: true });
      writeFileSync(path.join(secrets, "readyz_token"), "file-token\n");
      const wrapped =
        'globalThis.fetch = (url, opts) => { console.log(opts.headers["x-readyz-token"] || ""); return Promise.resolve({ ok: true }); };\n' +
        probe;
      const result = spawnSync(process.execPath, ["-e", wrapped], {
        env: {
          PATH: process.env.PATH ?? "",
          SECRETS_DIR: secrets,
          READYZ_TOKEN: "stale-env-token",
        },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("file-token");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a mismatched E2E_BASE before starting a throwaway server", () => {
    const result = spawnSync("/bin/bash", [path.join(REPO_ROOT, "e2e.sh")], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PORT: "4591",
        E2E_BASE: "http://127.0.0.1:4592",
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("E2E_BASE must target the throwaway server");
  });

  it("mirrors production container hardening in CI boot checks", () => {
    const ci = readText(".github/workflows/ci.yml");
    const bootBlocks = ci.match(/docker run -d --name morrow-ci[\s\S]*?morrow-ci[^\n]*:test/g) ?? [];
    expect(bootBlocks.length).toBeGreaterThanOrEqual(2);
    for (const block of bootBlocks) {
      for (const flag of [
        "--read-only",
        "--tmpfs /tmp:rw,noexec,nosuid,size=64m",
        "--cap-drop ALL",
        "--security-opt no-new-privileges:true",
      ]) {
        expect(block).toContain(flag);
      }
    }
  });

  it("keeps QA/benchmark artifacts and child environments private", () => {
    const playwright = readText("apps/web/playwright.config.ts");
    expect(playwright).toContain("mkdtempSync");
    expect(playwright).not.toContain('"/tmp/morrow-playwright"');
    const qaExplore = readText("scripts/qa-explore.mjs");
    expect(qaExplore).toContain("mkdtempSync");
    expect(qaExplore).not.toContain('path.join("/tmp/morrow-qa"');
    const qaStepsFn =
      /function positiveEnvInteger\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(qaExplore);
    expect(qaStepsFn).not.toBeNull();
    const parseQaSteps = new Function(
      `${qaStepsFn![0]}\nreturn positiveEnvInteger;`,
    )() as unknown as (raw: string | undefined, fallback: number) => number;
    for (const invalid of ["abc", "", "   ", "0", "-5", "1.5", "NaN", "Infinity", "9007199254740993"]) {
      expect(parseQaSteps(invalid, 40), `QA_STEPS=${invalid}`).toBe(40);
    }
    expect(parseQaSteps(" 34 ", 40)).toBe(34);
    expect(qaExplore).toContain(
      'positiveEnvInteger(process.env["QA_STEPS"], 40)',
    );
    expect(qaExplore).not.toContain('Number(process.env["QA_STEPS"]');
    const qaPersonas = readText("scripts/qa-personas.sh");
    expect(qaPersonas).toContain("set -euo pipefail");
    expect(qaPersonas).toContain('cd "${ROOT}"');
    const bench = readText("scripts/bench-baseline.mjs");
    expect(bench).not.toContain("function stripEnv");
    expect(bench).toContain("function childBaseEnv");
    expect(bench).toContain("ATTACHMENTS_DIR");
    expect(bench).toContain("signalCode !== null");
    const runbook = readText("docs/RUNBOOK.md");
    const restoreSection = runbook.slice(
      runbook.indexOf("## Restore drill"),
      runbook.indexOf("## Upgrades"),
    );
    expect(restoreSection).toContain("--user 10001:10001");
    expect(restoreSection).not.toContain("--user 0:0");
    expect(restoreSection).not.toContain("chown 10001:10001 /data/morrow.db");
    expect(restoreSection).toContain("morrow.db.restore");
    expect(restoreSection).toContain(
      "< /var/backups/morrow/morrow-<stamp>.db",
    );
    expect(runbook).not.toContain("docker run --rm -v morrow_app-data:/data");
    expect(runbook).toContain("docker compose exec -T app node -e");
  });

  it("documents private restore-drill artifacts and container-only journal repair", () => {
    const runbook = readText("docs/RUNBOOK.md");

    const restoreSection = runbook.slice(
      runbook.indexOf("## Restore drill"),
      runbook.indexOf("## Upgrades"),
    );
    expect(restoreSection).toContain("umask 077");
    expect(restoreSection).toContain("mktemp -d");
    expect(restoreSection).toContain(`trap 'rm -rf "$DRILL"' EXIT`);
    expect(restoreSection).toContain('JAR="$DRILL/cookies"');
    expect(restoreSection).not.toContain("/tmp/morrow.cookies");
    expect(restoreSection).not.toContain("/tmp/tamper-body");
    expect(restoreSection).not.toContain("-o morrow-export.json");
    expect(restoreSection).not.toContain("cp morrow-export.json");
    expect(restoreSection).not.toContain("PASS='your-current-password'");
    expect(restoreSection).toContain("--data @-");
    expect(restoreSection).toContain('"$DRILL/morrow-export.json"');

    const reverseSection = restoreSection.slice(
      restoreSection.indexOf("5. **Reverse**"),
      restoreSection.indexOf("Each apply writes another"),
    );
    expect(reverseSection).toContain("Log in");
    assertOrder(
      reverseSection,
      '-c "$JAR" -H \'content-type: application/json\' --data @- "$BASE/api/login"',
      "/api/auth/password",
      "runbook reverse restore",
    );
    assertOrder(
      reverseSection,
      "/api/auth/password",
      "/api/backup/runs",
      "runbook reverse restore",
    );
    assertOrder(
      reverseSection,
      "/api/backup/runs",
      "/api/backup/download/$ID",
      "runbook reverse restore",
    );
    assertOrder(
      reverseSection,
      "/api/backup/download/$ID",
      "/api/backup/import?dryRun=1",
      "runbook reverse restore",
    );

    const migrationSection = runbook.slice(
      runbook.indexOf("### Repairing a migration-history integrity failure"),
      runbook.indexOf("## TLS options"),
    );
    expect(migrationSection).toContain(
      "docker compose run --rm -T --no-deps -w /app/packages/db --entrypoint node app --input-type=commonjs -",
    );
    expect(migrationSection).toContain('require("better-sqlite3")');
    expect(migrationSection).toContain("VACUUM INTO");
    expect(migrationSection).not.toMatch(/sqlite3\s+"file:\/data\/morrow\.db/);
    expect(migrationSection).not.toMatch(/sqlite3\s+\/data\/morrow\.db/);
    expect(migrationSection).not.toContain(
      'sqlite3 "file:/data/morrow.db?mode=ro"',
    );
  });

  it("keeps pinning guidance consistent with upgrade.sh rollback rules", () => {
    const runbook = readText("docs/RUNBOOK.md");
    const pinning = runbook.replace(/\s+/g, " ");
    expect(runbook).not.toContain(
      "TODO comments in `compose.yaml` mark each service",
    );
    expect(pinning).toContain("already digest-pinned");
    expect(pinning).toContain("tagged Compose-managed reference");
    expect(pinning).toContain(
      "refuses a digest-pinned `app` image reference",
    );
    expect(pinning).toContain("do not use a digest `app` reference");
    expect(readText("deploy/upgrade.sh")).toContain(
      "digest references cannot be retagged for rollback",
    );
  });

  it("points backup cron logs at a user-writable path instead of /var/log", () => {
    const runbook = readText("docs/RUNBOOK.md");
    const cronScript = readText("deploy/backup-cron.sh");
    expect(runbook).not.toContain("/var/log/morrow-backup.log");
    expect(cronScript).not.toContain("/var/log/morrow-backup.log");
    expect(
      runbook.match(/>>"\$HOME\/morrow-backup\.log" 2>&1/g) ?? [],
    ).toHaveLength(2);
    expect(cronScript).toContain('>>"$HOME/morrow-backup.log" 2>&1');
  });

  it("matches README probe commands and healthcheck docs to the default stack", () => {
    const readme = readText("README.md");
    const healthcheck = readText("deploy/healthcheck.sh");
    expect(readme).toContain(
      "node scripts/hermes-smoke.mjs http://127.0.0.1:3001",
    );
    expect(readme).toContain("compose.hermes.yaml");
    expect(readme).toContain(
      "./deploy/healthcheck.sh https://morrow.example.com",
    );
    expect(readme).not.toContain("- `./deploy/healthcheck.sh`: check app liveness");
    expect(healthcheck).not.toContain(
      "Container HEALTHCHECK and host-side `docker compose exec app` both use this",
    );
    expect(healthcheck).toContain("Host-side liveness probe");
    expect(healthcheck).toContain("this script is not copied into the image");
    expect(healthcheck).toContain(
      "default stack\n# publishes Caddy on configured host ports (default 80/443)",
    );
  });

  it("keeps bundled Caddy host ports configurable in Compose", () => {
    const compose = readText("compose.yaml");
    expect(compose).toContain('"${MORROW_CADDY_HTTP_PORT:-80}:80"');
    expect(compose).toContain('"${MORROW_CADDY_HTTPS_PORT:-443}:443"');
    expect(compose).not.toMatch(/^\s*-\s*"80:80"\s*$/m);
    expect(compose).not.toMatch(/^\s*-\s*"443:443"\s*$/m);

    const dev = readText("compose.dev.yaml");
    expect(dev).not.toMatch(/^\s*-\s*"80:80"\s*$/m);
    expect(dev).not.toMatch(/^\s*-\s*"443:443"\s*$/m);

    const envExample = readText(".env.example");
    expect(envExample).toContain("MORROW_CADDY_HTTP_PORT");
    expect(envExample).toContain("MORROW_CADDY_HTTPS_PORT");

    const readme = readText("README.md");
    expect(readme).toContain("MORROW_CADDY_HTTP_PORT");
    expect(readme).toContain("MORROW_CADDY_HTTPS_PORT");

    const runbook = readText("docs/RUNBOOK.md");
    expect(runbook).toContain("MORROW_CADDY_HTTP_PORT");
    expect(runbook).toContain("MORROW_CADDY_HTTPS_PORT");
  });

  it("bounds benchmark shutdown timers and maps verify-script signals correctly", () => {
    const bench = readText("scripts/bench-baseline.mjs");
    expect(bench).toContain("async function waitForExit");
    expect(bench).not.toContain("Promise.race([done, sleep(12_000)])");
    expect(bench).toContain("activeServers");
    expect(bench).toContain("activeTempDirs");
    expect(bench).toContain('["SIGINT", 130]');
    expect(bench).toContain('["SIGTERM", 143]');
    expect(bench).toContain("clearTimeout(timer)");

    for (const relPath of [
      "scripts/verify-http-contracts.mjs",
      "scripts/verify-backup-roundtrip.mjs",
    ]) {
      const source = readText(relPath);
      expect(source).not.toContain('for (const sig of ["SIGINT", "SIGTERM"])');
      expect(source).toContain('["SIGINT", 130]');
      expect(source).toContain('["SIGTERM", 143]');
      expect(source).toMatch(/void shutdown\(code\)/);
      expect(source).toContain("let cleanupPromise = null");
      expect(source).toContain("if (cleanupPromise) return cleanupPromise;");
      expect(source).toContain("let signalExitCode = null");
      expect(source).toContain("shutdownPromise = cleanup(KEEP)");
    }
  });

  it(
    "verify scripts clean up and exit 143 on SIGTERM without SUMMARY",
    async () => {
      for (const relPath of [
        "scripts/verify-http-contracts.mjs",
        "scripts/verify-backup-roundtrip.mjs",
      ]) {
        const root = mkdtempSync(path.join(tmpdir(), "morrow-signal-test-"));
        const childTmp = path.join(root, "tmp");
        mkdirSync(childTmp, { recursive: true });
        let child: ReturnType<typeof spawn> | null = null;
        try {
          child = spawn(process.execPath, [path.join(REPO_ROOT, relPath)], {
            cwd: REPO_ROOT,
            env: { ...process.env, TMPDIR: childTmp },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          let signaled = false;
          const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
            (resolve) => {
              child!.once("exit", (code, signal) => resolve({ code, signal }));
            },
          );
          child.stdout?.on("data", (chunk) => {
            stdout += chunk.toString();
            if (!signaled && /^PASS /m.test(stdout)) {
              signaled = true;
              child!.kill("SIGTERM");
            }
          });
          child.stderr?.on("data", (chunk) => {
            stderr += chunk.toString();
          });
          const timer = setTimeout(() => {
            child?.kill("SIGKILL");
          }, 25_000);
          const result = await exited;
          clearTimeout(timer);
          expect(
            signaled,
            `${relPath} did not emit PASS output (timeout):\n${stdout}\n${stderr}`,
          ).toBe(true);
          expect(
            result.code,
            `${relPath} exit code (signal=${String(result.signal)}):\n${stdout}\n${stderr}`,
          ).toBe(143);
          expect(result.signal).toBeNull();
          expect(stdout).not.toContain("SUMMARY");
          expect(stdout).not.toContain("completed without an exception");
          expect(readdirSync(childTmp)).toEqual([]);
        } finally {
          if (child && child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
          rmSync(root, { recursive: true, force: true });
        }
      }
    },
    60_000,
  );

  it("labels app images with the source revision and verifies it on deploy", () => {
    const dockerfile = readText("Dockerfile.app");
    expect(dockerfile).toContain("ARG GIT_SHA=unknown");
    expect(dockerfile).toContain(
      'org.opencontainers.image.revision="${GIT_SHA}"',
    );

    const compose = readText("compose.yaml");
    expect(compose).toContain("GIT_SHA: ${MORROW_GIT_SHA:-unknown}");

    const upgrade = readText("deploy/upgrade.sh");
    expect(upgrade).toContain("ALLOW_DIRTY_DEPLOY");
    expect(upgrade).toContain("working tree is not clean");
    expect(upgrade).toContain("export MORROW_GIT_SHA=\"${GIT_SHA}\"");
    expect(upgrade).toContain(
      'org.opencontainers.image.revision',
    );
    expect(upgrade).toContain('if [[ "${DEPLOYED_REVISION}" != "${GIT_SHA}" ]]');
    expect(upgrade).toContain("smoke-testing candidate image");
    expect(upgrade).toContain('--network none');
    expect(upgrade).toContain("fs.chmodSync(backupDir, 0o700)");
    expect(upgrade).toContain("rollback_after_cutover_failure()");
    expect(upgrade).toContain("ROLLBACK SUCCEEDED");
    expect(upgrade).toContain("ROLLBACK FAILED");
    expect(upgrade).toContain("Failed image preserved as");
  });
});
