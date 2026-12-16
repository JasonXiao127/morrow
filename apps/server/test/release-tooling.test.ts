/**
 * Release-tooling invariants from the Muse Ember session audit:
 *  - Node is pinned to 22 in .nvmrc, package engines, and CI workflows;
 *  - CI runs the production audit, digest-pin check, and browser e2e suite,
 *    and the nightly workflow runs the chaos fuzzer;
 *  - the local release gate enforces a clean tree and covers every automated
 *    release check;
 *  - Docker builds carry a Git revision label, and deploy/upgrade.sh refuses
 *    dirty trees and verifies the deployed image revision.
 */
import { readFileSync, statSync } from "node:fs";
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
      "pnpm drill:restore",
      "pnpm audit --prod --audit-level high",
      "./deploy/pin-images.sh --check",
      "docker compose",
      "compose.hermes.yaml",
      "./e2e.sh",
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
  });
});
