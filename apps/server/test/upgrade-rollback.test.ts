/**
 * deploy/upgrade.sh automatic rollback and pre-cutover cleanup coverage.
 *
 * Runs the real script inside a throwaway git repository with a fake `docker`
 * shim on PATH, plus no-op `sleep`/recording `timeout` shims:
 *  - successful deploy keeps the new image tagged and removes the temporary
 *    previous-image rollback tag;
 *  - post-cutover revision mismatch, cutover `compose up` failure, and
 *    `/readyz` timeout restore the previous image with `--no-build`,
 *    `--pull never`, `--force-recreate`, preserve the failed image under a
 *    timestamped tag, print the snapshot path, and exit non-zero;
 *  - readiness probes carry AbortSignal timeouts and host timeout wrapping;
 *  - no previous app container reports a clear rollback failure; a successful
 *    first-time deploy still works;
 *  - custom compose-resolved images/overlays are used consistently;
 *  - pre-cutover build/run/candidate failures clean the rollback tag and
 *    restore the previous image tag;
 *  - stopped previous containers are captured for rollback;
 *  - digest-pinned compose images and uninspectable previous containers fail
 *    before cutover;
 *  - SIGTERM during post-cutover or rollback readiness preserves the rollback
 *    tag and prints recovery context;
 *  - fallback mkdir lock stale reclamation, live contention, and no-flock runs
 *    work without deleting an active holder's lock;
 *  - `COMPOSE_FILES` multi-file paths and `timeout -k 2 5` / fallback paths are
 *    exercised.
 */
import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const UPGRADE_SCRIPT = path.join(REPO_ROOT, "deploy", "upgrade.sh");

const APP_IMAGE = "morrow-app";
const CUSTOM_APP_IMAGE = "registry.example:5000/morrow:prod";
const PREV_IMAGE_ID = "sha256:previous111";
const NEW_IMAGE_ID = "sha256:new222";
const PREV_REVISION = "previous-revision";
const PREV_CONTAINER_ID = "previous-app-container";
const SNAPSHOT_PATH = "/data/backups/pre-upgrade-test.db";

interface FakeImage {
  revision: string;
}

interface FakeContainer {
  image: string;
  revision: string;
  running: boolean;
  service: string;
}

interface FakeState {
  appImage: string;
  previousImageId: string;
  images: Record<string, FakeImage>;
  tags: Record<string, string>;
  containers: Record<string, FakeContainer>;
  composeAppId: string | null;
  newImageId: string;
  snapshotPath: string;
  cutoverRevisionOverride: string | null;
  builtRevisionOverride: string | null;
  resolveImageFails: boolean;
  composePsFails: boolean;
  buildFails: boolean;
  runFails: boolean;
  cutoverUpFails: boolean;
  rollbackUpFails: boolean;
  failPreviousRollbackTag: boolean;
  failRollbackRestoreTag: boolean;
  failPreCutoverRestoreTag: boolean;
  failFailedImageTag: boolean;
  makeFailedImageUndeterminable: boolean;
  missingAppContainerAfterCutover: boolean;
  missingAppContainerAfterRollback: boolean;
  rollbackImageIdOverride: string | null;
  rollbackRevisionOverride: string | null;
  cutoverOccurred: boolean;
  rollbackUpOccurred: boolean;
  inspectPreviousImageFails: boolean;
  killParentOnReadyzImage: string | null;
  killParentOnCandidateExec: boolean;
  hangCandidateAttempts: number;
  candidateExecAttempts: number;
  candidateHangStarted: boolean;
  nextContainerId: number;
  readyzByImage: Record<string, boolean>;
  candidateHealthy: boolean;
  candidateName?: string | null;
  candidateImage?: string | null;
  lastComposeUp?: { noBuild: boolean; image: string; revision: string };
}

const FAKE_DOCKER = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const statePath = process.env.FAKE_STATE_FILE;
const logPath = process.env.FAKE_LOG_FILE;
const args = process.argv.slice(2);

function readState() {
  return JSON.parse(fs.readFileSync(statePath, "utf8"));
}

function writeState(state) {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
}

function parseFormatAndTargets(tokens) {
  let format = null;
  const targets = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === "--format") {
      format = tokens[i + 1];
      i += 1;
    } else if (token.indexOf("--format=") === 0) {
      format = token.slice("--format=".length);
    } else if (token.charAt(0) === "-") {
      // Ignore other flags.
    } else {
      targets.push(token);
    }
  }
  return { format: format, targets: targets };
}

function splitComposeArgs(tokens) {
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (
      token === "-f" ||
      token === "--file" ||
      token === "-p" ||
      token === "--project-name" ||
      token === "--env-file" ||
      token === "--profile" ||
      token === "--project-directory" ||
      token === "--ansi" ||
      token === "--progress"
    ) {
      i += 2;
    } else if (
      token.indexOf("--file=") === 0 ||
      token.indexOf("--project-name=") === 0 ||
      token.indexOf("--env-file=") === 0 ||
      token.indexOf("--profile=") === 0 ||
      token.indexOf("--project-directory=") === 0 ||
      token.indexOf("--ansi=") === 0 ||
      token.indexOf("--progress=") === 0
    ) {
      i += 1;
    } else if (token.charAt(0) === "-") {
      break;
    } else {
      break;
    }
  }
  return { command: tokens[i], rest: tokens.slice(i + 1) };
}

function resolveImageId(state, target) {
  if (Object.prototype.hasOwnProperty.call(state.tags, target)) {
    return state.tags[target];
  }
  if (Object.prototype.hasOwnProperty.call(state.images, target)) {
    return target;
  }
  return null;
}

function getAppContainer(state) {
  if (!state.composeAppId) return null;
  return state.containers[state.composeAppId] || null;
}

const state = readState();
fs.appendFileSync(
  logPath,
  JSON.stringify({
    args: args,
    timed: process.env.FAKE_TIMED === "1",
    timeoutKill: process.env.FAKE_TIMEOUT_KILL === "1",
  }) + "\n"
);

if (args[0] === "compose") {
  const parsed = splitComposeArgs(args.slice(1));
  const command = parsed.command;
  const rest = parsed.rest;

  if (command === "ps") {
    if (state.composePsFails === true) {
      process.stderr.write("fake docker: compose ps failed\n");
      process.exit(1);
    }
    const app = getAppContainer(state);
    if (rest.indexOf("--services") !== -1) {
      if (app && app.running) process.stdout.write("app\n");
      process.exit(0);
    }
    if (rest.indexOf("-q") !== -1) {
      const all = rest.indexOf("-a") !== -1 || rest.indexOf("--all") !== -1;
      if (!all && state.missingAppContainerAfterCutover === true && state.cutoverOccurred === true) {
        state.missingAppContainerAfterCutover = false;
        writeState(state);
        process.exit(0);
      }
      if (!all && state.missingAppContainerAfterRollback === true && state.rollbackUpOccurred === true) {
        state.missingAppContainerAfterRollback = false;
        writeState(state);
        process.exit(0);
      }
      if (app && (all || app.running)) {
        process.stdout.write(state.composeAppId + "\n");
      }
      process.exit(0);
    }
    process.exit(0);
  }

  if (command === "config") {
    if (state.resolveImageFails === true) {
      process.stderr.write("fake docker: compose config failed\n");
      process.exit(1);
    }
    process.stdout.write(String(state.appImage || "morrow-app") + "\n");
    process.exit(0);
  }

  if (command === "exec") {
    if (rest.indexOf("--input-type=commonjs") !== -1) {
      try {
        fs.readFileSync(0, "utf8");
      } catch (error) {
        // Ignore stdin read failures in the fake shim.
      }
      process.stdout.write((state.snapshotPath || "/data/backups/pre-upgrade-test.db") + "\n");
      process.exit(0);
    }
    if (rest.some(function (value) { return value.indexOf("/readyz") !== -1; })) {
      const app = getAppContainer(state);
      if (!app) process.exit(1);
      if (state.killParentOnReadyzImage && app.image === state.killParentOnReadyzImage) {
        state.killParentOnReadyzImage = null;
        writeState(state);
        try {
          process.kill(process.ppid, "SIGTERM");
        } catch (error) {
          // Ignore kill races in the fake shim.
        }
        process.exit(1);
      }
      let healthy = true;
      if (state.readyzByImage && Object.prototype.hasOwnProperty.call(state.readyzByImage, app.image)) {
        healthy = state.readyzByImage[app.image] !== false;
      }
      process.exit(healthy ? 0 : 1);
    }
    process.exit(0);
  }

  if (command === "build") {
    const revision = state.builtRevisionOverride || process.env.MORROW_GIT_SHA || "unknown";
    state.images[state.newImageId] = { revision: revision };
    state.tags[state.appImage || "morrow-app"] = state.newImageId;
    writeState(state);
    if (state.buildFails === true) {
      process.stderr.write("fake docker: compose build failed after retagging\n");
      process.exit(1);
    }
    process.exit(0);
  }

  if (command === "up") {
    const noBuild = rest.indexOf("--no-build") !== -1;
    if (!noBuild) {
      state.cutoverOccurred = true;
    }
    if (!noBuild && state.cutoverUpFails === true) {
      writeState(state);
      process.stderr.write("fake docker: compose up failed during cutover\n");
      process.exit(1);
    }
    if (noBuild && state.rollbackUpFails === true) {
      process.stderr.write("fake docker: rollback compose up failed\n");
      process.exit(1);
    }
    const appImageRef = state.appImage || "morrow-app";
    const imageId = state.tags[appImageRef];
    if (!imageId || !state.images[imageId]) {
      process.stderr.write("fake docker: no image tagged " + appImageRef + "\n");
      process.exit(1);
    }
    let revision = state.images[imageId].revision;
    if (!noBuild && state.cutoverRevisionOverride) {
      revision = state.cutoverRevisionOverride;
      state.cutoverRevisionOverride = null;
    }
    if (noBuild) {
      state.rollbackUpOccurred = true;
      if (state.rollbackRevisionOverride) {
        revision = state.rollbackRevisionOverride;
      }
    }
    const containerImageId =
      noBuild && state.rollbackImageIdOverride
        ? state.rollbackImageIdOverride
        : imageId;
    if (state.composeAppId && state.containers[state.composeAppId]) {
      state.containers[state.composeAppId].running = false;
    }
    const nextId = "app-container-" + String(state.nextContainerId || 1);
    state.nextContainerId = (state.nextContainerId || 1) + 1;
    state.containers[nextId] = {
      image: containerImageId,
      revision: revision,
      running: true,
      service: "app",
    };
    state.composeAppId = nextId;
    state.lastComposeUp = { noBuild: noBuild, image: containerImageId, revision: revision };
    writeState(state);
    process.exit(0);
  }

  if (command === "logs") {
    process.exit(0);
  }

  process.stderr.write("fake docker: unhandled compose command " + JSON.stringify(args) + "\n");
  process.exit(1);
}

if (args[0] === "inspect") {
  const parsed = parseFormatAndTargets(args.slice(1));
  const target = parsed.targets[0];
  const container = state.containers[target];
  if (!container) {
    process.stderr.write("fake docker: no such container " + String(target) + "\n");
    process.exit(1);
  }
  const format = parsed.format || "";
  if (format.indexOf("revision") !== -1) {
    process.stdout.write(String(container.revision || "") + "\n");
  } else if (format.indexOf(".Image") !== -1) {
    if (state.inspectPreviousImageFails === true) {
      process.stderr.write("fake docker: cannot inspect container image\n");
      process.exit(1);
    }
    if (
      state.makeFailedImageUndeterminable === true &&
      state.cutoverOccurred === true &&
      container.image === state.newImageId
    ) {
      process.stderr.write("fake docker: cannot inspect failed container image\n");
      process.exit(1);
    }
    process.stdout.write(String(container.image || "") + "\n");
  } else {
    process.stdout.write(String(container.image || "") + "\n");
  }
  process.exit(0);
}

if (args[0] === "image" && args[1] === "inspect") {
  const parsed = parseFormatAndTargets(args.slice(2));
  const target = parsed.targets[0];
  const imageId = resolveImageId(state, target);
  if (!imageId || !state.images[imageId]) {
    process.stderr.write("fake docker: no such image " + String(target) + "\n");
    process.exit(1);
  }
  if (
    state.makeFailedImageUndeterminable === true &&
    state.cutoverOccurred === true &&
    imageId === state.newImageId
  ) {
    process.stderr.write("fake docker: cannot inspect failed image\n");
    process.exit(1);
  }
  const format = parsed.format || "";
  if (format.indexOf("revision") !== -1) {
    process.stdout.write(String(state.images[imageId].revision || "") + "\n");
  } else if (format.indexOf(".Id") !== -1) {
    process.stdout.write(imageId + "\n");
  } else {
    process.stdout.write(imageId + "\n");
  }
  process.exit(0);
}

if (args[0] === "tag") {
  const source = args[1];
  const destination = args[2];
  if (!source || !destination) {
    process.stderr.write("fake docker: cannot tag empty source or destination\n");
    process.exit(1);
  }
  const appImageRef = state.appImage || "morrow-app";
  if (
    state.failPreviousRollbackTag === true &&
    source === state.previousImageId &&
    destination.indexOf(":rollback-") !== -1
  ) {
    process.stderr.write("fake docker: failed to tag previous image rollback tag\n");
    process.exit(1);
  }
  if (
    state.failRollbackRestoreTag === true &&
    source === state.previousImageId &&
    destination === appImageRef &&
    state.cutoverOccurred === true
  ) {
    process.stderr.write("fake docker: failed to restore previous image tag during rollback\n");
    process.exit(1);
  }
  if (
    state.failPreCutoverRestoreTag === true &&
    source === state.previousImageId &&
    destination === appImageRef &&
    state.cutoverOccurred !== true
  ) {
    process.stderr.write("fake docker: failed to restore previous image tag before cutover\n");
    process.exit(1);
  }
  if (
    state.failFailedImageTag === true &&
    destination.indexOf(":failed-") !== -1
  ) {
    process.stderr.write("fake docker: failed to tag failed image for inspection\n");
    process.exit(1);
  }
  const imageId = resolveImageId(state, source);
  if (!imageId) {
    process.stderr.write("fake docker: cannot tag " + String(source) + " -> " + String(destination) + "\n");
    process.exit(1);
  }
  state.tags[destination] = imageId;
  writeState(state);
  process.exit(0);
}

if (args[0] === "image" && args[1] === "rm") {
  const target = args[2];
  if (target && Object.prototype.hasOwnProperty.call(state.tags, target)) {
    delete state.tags[target];
    writeState(state);
  }
  process.exit(0);
}

if (args[0] === "rmi") {
  const target = args[1];
  if (target && Object.prototype.hasOwnProperty.call(state.tags, target)) {
    delete state.tags[target];
    writeState(state);
  }
  process.exit(0);
}

if (args[0] === "run") {
  if (state.runFails === true) {
    process.stderr.write("fake docker: candidate container failed to start\n");
    process.exit(1);
  }
  const index = args.indexOf("--name");
  if (index !== -1) {
    state.candidateName = args[index + 1];
  }
  state.candidateImage = args[args.length - 1];
  writeState(state);
  process.exit(0);
}

if (args[0] === "exec") {
  const rest = args.slice(1);
  if (state.candidateName && rest.indexOf(state.candidateName) !== -1) {
    if (state.killParentOnCandidateExec === true) {
      state.killParentOnCandidateExec = false;
      writeState(state);
      try {
        process.kill(process.ppid, "SIGTERM");
      } catch (error) {
        // Ignore kill races in the fake shim.
      }
      process.exit(1);
    }
    state.candidateExecAttempts = (state.candidateExecAttempts || 0) + 1;
    if ((state.hangCandidateAttempts || 0) > 0) {
      state.hangCandidateAttempts = (state.hangCandidateAttempts || 0) - 1;
      state.candidateHangStarted = true;
      writeState(state);
      while (true) {
        // Keep spinning until the host timeout sends TERM/KILL.
      }
    }
    writeState(state);
    process.exit(state.candidateHealthy === false ? 1 : 0);
  }
  process.exit(0);
}

if (args[0] === "rm") {
  state.candidateName = null;
  writeState(state);
  process.exit(0);
}

if (args[0] === "logs") {
  process.exit(0);
}

process.stderr.write("fake docker: unhandled args " + JSON.stringify(args) + "\n");
process.exit(1);
`;

const SLEEP_SHIM = `#!/bin/sh
exit 0
`;

const TIMEOUT_SHIM = `#!/bin/sh
export FAKE_TIMED=1
if [ "$1" = "-k" ]; then
  export FAKE_TIMEOUT_KILL=1
  shift 3
else
  shift
fi
exec "$@"
`;

const sandboxes: string[] = [];

afterEach(async () => {
  while (sandboxes.length > 0) {
    const dir = sandboxes.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  // These shell-heavy tests block with spawnSync. Yield to the event loop
  // between them so Vitest's worker IPC (onTaskUpdate) is serviced; otherwise
  // a loaded run can exceed birpc's 60s timeout even when every test passes.
  await new Promise<void>((resolve) => setImmediate(resolve));
});

function baseState(
  options: {
    appImage?: string;
    previous?: boolean;
    previousStopped?: boolean;
    readyzByImage?: Record<string, boolean>;
    cutoverRevisionOverride?: string | null;
    builtRevisionOverride?: string | null;
    resolveImageFails?: boolean;
    composePsFails?: boolean;
    buildFails?: boolean;
    runFails?: boolean;
    cutoverUpFails?: boolean;
    rollbackUpFails?: boolean;
    failPreviousRollbackTag?: boolean;
    failRollbackRestoreTag?: boolean;
    failPreCutoverRestoreTag?: boolean;
    failFailedImageTag?: boolean;
    makeFailedImageUndeterminable?: boolean;
    missingAppContainerAfterCutover?: boolean;
    missingAppContainerAfterRollback?: boolean;
    rollbackImageIdOverride?: string | null;
    rollbackRevisionOverride?: string | null;
    inspectPreviousImageFails?: boolean;
    killParentOnReadyzImage?: string | null;
    killParentOnCandidateExec?: boolean;
    hangCandidateAttempts?: number;
    candidateHealthy?: boolean;
  } = {},
): FakeState {
  const appImage = options.appImage ?? APP_IMAGE;
  const previous = options.previous !== false;
  const previousStopped = options.previousStopped === true;
  return {
    appImage,
    previousImageId: PREV_IMAGE_ID,
    images: previous ? { [PREV_IMAGE_ID]: { revision: PREV_REVISION } } : {},
    tags: previous ? { [appImage]: PREV_IMAGE_ID } : {},
    containers: previous
      ? {
          [PREV_CONTAINER_ID]: {
            image: PREV_IMAGE_ID,
            revision: PREV_REVISION,
            running: !previousStopped,
            service: "app",
          },
        }
      : {},
    composeAppId: previous ? PREV_CONTAINER_ID : null,
    newImageId: NEW_IMAGE_ID,
    snapshotPath: SNAPSHOT_PATH,
    cutoverRevisionOverride: options.cutoverRevisionOverride ?? null,
    builtRevisionOverride: options.builtRevisionOverride ?? null,
    resolveImageFails: options.resolveImageFails ?? false,
    composePsFails: options.composePsFails ?? false,
    buildFails: options.buildFails ?? false,
    runFails: options.runFails ?? false,
    cutoverUpFails: options.cutoverUpFails ?? false,
    rollbackUpFails: options.rollbackUpFails ?? false,
    failPreviousRollbackTag: options.failPreviousRollbackTag ?? false,
    failRollbackRestoreTag: options.failRollbackRestoreTag ?? false,
    failPreCutoverRestoreTag: options.failPreCutoverRestoreTag ?? false,
    failFailedImageTag: options.failFailedImageTag ?? false,
    makeFailedImageUndeterminable:
      options.makeFailedImageUndeterminable ?? false,
    missingAppContainerAfterCutover:
      options.missingAppContainerAfterCutover ?? false,
    missingAppContainerAfterRollback:
      options.missingAppContainerAfterRollback ?? false,
    rollbackImageIdOverride: options.rollbackImageIdOverride ?? null,
    rollbackRevisionOverride: options.rollbackRevisionOverride ?? null,
    cutoverOccurred: false,
    rollbackUpOccurred: false,
    inspectPreviousImageFails: options.inspectPreviousImageFails ?? false,
    killParentOnReadyzImage: options.killParentOnReadyzImage ?? null,
    killParentOnCandidateExec: options.killParentOnCandidateExec ?? false,
    hangCandidateAttempts: options.hangCandidateAttempts ?? 0,
    candidateExecAttempts: 0,
    candidateHangStarted: false,
    nextContainerId: 1,
    readyzByImage: options.readyzByImage ?? {},
    candidateHealthy: options.candidateHealthy ?? true,
    candidateName: null,
    candidateImage: null,
  };
}

interface UpgradeInvocation {
  args: string[];
  timed: boolean;
  timeoutKill: boolean;
}

interface UpgradeRun {
  root: string;
  status: number | null;
  stdout: string;
  stderr: string;
  gitSha: string;
  state: FakeState;
  invocations: UpgradeInvocation[];
}

interface RunOptions {
  withoutFlock?: boolean;
  withoutTimeout?: boolean;
  prepare?: (root: string) => void;
}

function findOnPath(executable: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, executable);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep searching PATH.
    }
  }
  return null;
}

function runUpgrade(
  initialState: FakeState,
  extraEnv: Record<string, string> = {},
  options: RunOptions = {},
): UpgradeRun {
  const root = mkdtempSync(path.join(tmpdir(), "morrow-upgrade-rollback-"));
  sandboxes.push(root);

  const deployDir = path.join(root, "deploy");
  mkdirSync(deployDir, { recursive: true });
  const scriptPath = path.join(deployDir, "upgrade.sh");
  copyFileSync(UPGRADE_SCRIPT, scriptPath);
  chmodSync(scriptPath, 0o755);
  writeFileSync(
    path.join(root, "compose.yaml"),
    "name: morrow\nservices: {}\n",
  );
  writeFileSync(
    path.join(root, ".gitignore"),
    "bin/\nrestricted-bin/\nstate.json\ndocker.log\n",
  );

  const git = (args: string[]): string => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (result.status !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed: ${result.stderr || result.stdout}`,
      );
    }
    return result.stdout.trim();
  };
  git(["init", "-q"]);
  git(["config", "user.email", "upgrade-test@example.com"]);
  git(["config", "user.name", "Upgrade Test"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "test snapshot"]);
  const gitSha = git(["rev-parse", "HEAD"]);

  const binDir = path.join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const dockerPath = path.join(binDir, "docker");
  const fakeDocker = FAKE_DOCKER.replace(
    /^#!.*\n/,
    `#!${process.execPath}\n`,
  );
  writeFileSync(dockerPath, fakeDocker);
  chmodSync(dockerPath, 0o755);
  const sleepPath = path.join(binDir, "sleep");
  writeFileSync(sleepPath, SLEEP_SHIM);
  chmodSync(sleepPath, 0o755);
  const timeoutPath = path.join(binDir, "timeout");
  writeFileSync(timeoutPath, TIMEOUT_SHIM);
  chmodSync(timeoutPath, 0o755);

  let effectivePath = `${binDir}${path.delimiter}${process.env.PATH ?? ""}`;
  if (options.withoutFlock || options.withoutTimeout) {
    const restrictedBin = path.join(root, "restricted-bin");
    mkdirSync(restrictedBin, { recursive: true });
    const requiredCommands = [
      "dirname",
      "git",
      "head",
      "tr",
      "date",
      "seq",
      "mkdir",
      "mv",
      "rm",
      "rmdir",
      "cat",
      "mktemp",
    ];
    if (!options.withoutFlock) requiredCommands.push("flock");
    for (const command of requiredCommands) {
      const source = findOnPath(command);
      if (source) {
        symlinkSync(source, path.join(restrictedBin, command));
      }
    }
    symlinkSync(dockerPath, path.join(restrictedBin, "docker"));
    const realSleep = options.withoutTimeout ? findOnPath("sleep") : null;
    if (realSleep) {
      symlinkSync(realSleep, path.join(restrictedBin, "sleep"));
    } else {
      symlinkSync(sleepPath, path.join(restrictedBin, "sleep"));
    }
    if (!options.withoutTimeout) {
      symlinkSync(timeoutPath, path.join(restrictedBin, "timeout"));
    }
    effectivePath = restrictedBin;
  }

  const statePath = path.join(root, "state.json");
  const logPath = path.join(root, "docker.log");
  writeFileSync(statePath, JSON.stringify(initialState, null, 2));
  writeFileSync(logPath, "");
  options.prepare?.(root);

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ALLOW_DIRTY_DEPLOY;
  delete env.COMPOSE_FILES;
  delete env.COMPOSE_OVERLAY;
  delete env.MORROW_APP_IMAGE;
  delete env.FAKE_TIMED;
  delete env.FAKE_TIMEOUT_KILL;
  env.PATH = effectivePath;
  env.FAKE_STATE_FILE = statePath;
  env.FAKE_LOG_FILE = logPath;
  Object.assign(env, extraEnv);

  const result = spawnSync("/bin/bash", [scriptPath], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 25_000,
  });

  const state = JSON.parse(readFileSync(statePath, "utf8")) as FakeState;
  const invocations = readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as UpgradeInvocation);

  return {
    root,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    gitSha,
    state,
    invocations,
  };
}

function tagBase(imageRef: string): string {
  const lastSlash = imageRef.lastIndexOf("/");
  const lastColon = imageRef.lastIndexOf(":");
  return lastColon > lastSlash ? imageRef.slice(0, lastColon) : imageRef;
}

function failedImageTags(state: FakeState): Array<[string, string]> {
  const base = tagBase(state.appImage);
  return Object.entries(state.tags).filter(([tag]) =>
    tag.startsWith(`${base}:failed-`),
  );
}

function rollbackTags(state: FakeState): string[] {
  const base = tagBase(state.appImage);
  return Object.keys(state.tags).filter((tag) =>
    tag.startsWith(`${base}:rollback-`),
  );
}

function hasInvocation(
  run: UpgradeRun,
  predicate: (args: string[]) => boolean,
): boolean {
  return run.invocations.some(({ args }) => predicate(args));
}

function findDeadPid(): number {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const result = spawnSync("/bin/sh", ["-c", "echo $$"], {
      encoding: "utf8",
    });
    const pid = Number((result.stdout ?? "").trim());
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return pid;
    }
  }
  throw new Error("could not find a dead PID for stale lock test");
}

describe("deploy/upgrade.sh rollback", () => {
  it("completes a successful upgrade without rollback and cleans up the rollback tag", () => {
    const run = runUpgrade(baseState());
    expect(run.status, run.stderr || run.stdout).toBe(0);
    expect(run.stdout).toContain("candidate image healthy on a fresh volume");
    expect(run.stdout).toContain(`Pre-upgrade snapshot: ${SNAPSHOT_PATH}`);
    expect(run.stdout).toContain(
      `upgrade complete; revision ${run.gitSha}; /readyz is healthy`,
    );
    expect(run.state.tags[APP_IMAGE]).toBe(NEW_IMAGE_ID);

    const app = run.state.containers[run.state.composeAppId ?? ""];
    expect(app?.image).toBe(NEW_IMAGE_ID);
    expect(app?.revision).toBe(run.gitSha);

    // The previous image was referenced before compose build replaced the tag.
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "tag" &&
          args[1] === PREV_IMAGE_ID &&
          (args[2] ?? "").startsWith(`${APP_IMAGE}:rollback-`),
      ),
    ).toBe(true);

    // No rollback image was preserved and the temporary rollback tag is gone.
    expect(failedImageTags(run.state)).toEqual([]);
    expect(rollbackTags(run.state)).toEqual([]);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "compose" &&
          args.includes("up") &&
          args.includes("--no-build"),
      ),
    ).toBe(false);

    // Readiness and candidate probes use AbortSignal timeouts and host wrapping.
    const probeInvocations = run.invocations.filter(
      ({ args }) =>
        args[0] === "compose" && args.includes("exec") &&
        args.some((arg) => arg.includes("/readyz")),
    );
    expect(probeInvocations.length).toBeGreaterThan(0);
    for (const probe of probeInvocations) {
      expect(probe.timed).toBe(true);
      expect(probe.timeoutKill).toBe(true);
      expect(
        probe.args.some((arg) => arg.includes("AbortSignal.timeout(3000)")),
      ).toBe(true);
    }
  });

  it("restores the previous image when the deployed revision mismatches", () => {
    const run = runUpgrade(
      baseState({ cutoverRevisionOverride: "wrong-deployed-revision" }),
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(
      "FAIL: deployed image revision is 'wrong-deployed-revision'",
    );
    expect(run.stderr).toContain("ROLLBACK SUCCEEDED");
    expect(run.stderr).toContain(`Pre-upgrade snapshot: ${SNAPSHOT_PATH}`);

    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    const app = run.state.containers[run.state.composeAppId ?? ""];
    expect(app?.image).toBe(PREV_IMAGE_ID);
    expect(app?.revision).toBe(PREV_REVISION);

    const preserved = failedImageTags(run.state);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.[1]).toBe(NEW_IMAGE_ID);
    expect(rollbackTags(run.state)).toEqual([]);

    const preserveFailedIndex = run.invocations.findIndex(
      ({ args }) =>
        args[0] === "tag" &&
        args[1] === NEW_IMAGE_ID &&
        (args[2] ?? "").startsWith(`${APP_IMAGE}:failed-`),
    );
    const restorePreviousIndex = run.invocations.findIndex(
      ({ args }) =>
        args[0] === "tag" &&
        args[1] === PREV_IMAGE_ID &&
        args[2] === APP_IMAGE,
    );
    const rollbackUpIndex = run.invocations.findIndex(
      ({ args }) =>
        args[0] === "compose" &&
        args.includes("up") &&
        args.includes("--no-build"),
    );
    expect(preserveFailedIndex).toBeGreaterThanOrEqual(0);
    expect(restorePreviousIndex).toBeGreaterThan(preserveFailedIndex);
    expect(rollbackUpIndex).toBeGreaterThan(restorePreviousIndex);
    const rollbackUpArgs = run.invocations[rollbackUpIndex]?.args ?? [];
    expect(rollbackUpArgs).toContain("--pull");
    expect(rollbackUpArgs).toContain("never");
    expect(rollbackUpArgs).toContain("--force-recreate");
    expect(rollbackUpArgs).toContain("--remove-orphans");
  });

  it("restores the previous image when /readyz times out after cutover", () => {
    const run = runUpgrade(
      baseState({
        readyzByImage: {
          [NEW_IMAGE_ID]: false,
          [PREV_IMAGE_ID]: true,
        },
      }),
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("FAIL: /readyz did not become healthy");
    expect(run.stderr).toContain("ROLLBACK SUCCEEDED");
    expect(run.stderr).toContain(`Pre-upgrade snapshot: ${SNAPSHOT_PATH}`);

    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    const app = run.state.containers[run.state.composeAppId ?? ""];
    expect(app?.image).toBe(PREV_IMAGE_ID);
    expect(app?.revision).toBe(PREV_REVISION);

    const preserved = failedImageTags(run.state);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.[1]).toBe(NEW_IMAGE_ID);
    expect(run.state.lastComposeUp?.noBuild).toBe(true);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "compose" &&
          args.includes("up") &&
          args.includes("--no-build") &&
          args.includes("--pull") &&
          args.includes("never") &&
          args.includes("--force-recreate") &&
          args.includes("--remove-orphans"),
      ),
    ).toBe(true);
  });

  it("keeps the rollback tag and warns about forward-only migrations when rollback readiness fails", () => {
    const run = runUpgrade(
      baseState({
        readyzByImage: {
          [NEW_IMAGE_ID]: false,
          [PREV_IMAGE_ID]: false,
        },
      }),
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("FAIL: /readyz did not become healthy");
    expect(run.stderr).toContain("ROLLBACK FAILED");
    expect(run.stderr).toContain("schema may have been migrated forward");
    expect(run.stderr).toContain("Manual recovery");
    expect(run.stderr).toContain("never restores the database");
    expect(run.stderr).toContain(`Pre-upgrade snapshot: ${SNAPSHOT_PATH}`);

    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    const keptRollbackTags = rollbackTags(run.state);
    expect(keptRollbackTags).toHaveLength(1);
    expect(run.state.tags[keptRollbackTags[0] ?? ""]).toBe(PREV_IMAGE_ID);
    const preserved = failedImageTags(run.state);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.[1]).toBe(NEW_IMAGE_ID);
  });

  it("restores the previous image when cutover compose up fails", () => {
    const run = runUpgrade(baseState({ cutoverUpFails: true }));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("FAIL: compose up failed during cutover");
    expect(run.stderr).toContain("ROLLBACK SUCCEEDED");
    expect(run.stderr).toContain(`Pre-upgrade snapshot: ${SNAPSHOT_PATH}`);

    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    const app = run.state.containers[run.state.composeAppId ?? ""];
    expect(app?.image).toBe(PREV_IMAGE_ID);
    expect(app?.revision).toBe(PREV_REVISION);

    const preserved = failedImageTags(run.state);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.[1]).toBe(NEW_IMAGE_ID);
    expect(rollbackTags(run.state)).toEqual([]);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "compose" &&
          args.includes("up") &&
          args.includes("--no-build") &&
          args.includes("--pull") &&
          args.includes("never") &&
          args.includes("--force-recreate") &&
          args.includes("--remove-orphans"),
      ),
    ).toBe(true);
  });

  it("reports a clear rollback failure when no previous app container existed", () => {
    const run = runUpgrade(
      baseState({
        previous: false,
        readyzByImage: { [NEW_IMAGE_ID]: false },
      }),
    );
    expect(run.status).not.toBe(0);
    expect(run.stdout).toContain(
      "app is not running; skipping the pre-upgrade snapshot",
    );
    expect(run.stderr).toContain("FAIL: /readyz did not become healthy");
    expect(run.stderr).toContain("ROLLBACK FAILED");
    expect(run.stderr).toContain("no previous app container existed before cutover");
    expect(run.stderr).toContain("Pre-upgrade snapshot: none was taken");

    // The failed image is still preserved, but the new deploy is left in place
    // and no empty image reference is passed to docker tag.
    expect(run.state.tags[APP_IMAGE]).toBe(NEW_IMAGE_ID);
    const app = run.state.containers[run.state.composeAppId ?? ""];
    expect(app?.image).toBe(NEW_IMAGE_ID);
    const preserved = failedImageTags(run.state);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.[1]).toBe(NEW_IMAGE_ID);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "tag" &&
          (args[1] === "" ||
            args[2] === "" ||
            args[1] === undefined ||
            args[2] === undefined),
      ),
    ).toBe(false);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "compose" &&
          args.includes("up") &&
          args.includes("--no-build"),
      ),
    ).toBe(false);
  });

  it("allows a successful first-time deploy with no previous app container", () => {
    const run = runUpgrade(baseState({ previous: false }));
    expect(run.status, run.stderr || run.stdout).toBe(0);
    expect(run.stdout).toContain(
      "app is not running; skipping the pre-upgrade snapshot",
    );
    expect(run.stdout).toContain(
      `upgrade complete; revision ${run.gitSha}; /readyz is healthy`,
    );
    expect(run.state.tags[APP_IMAGE]).toBe(NEW_IMAGE_ID);
    expect(failedImageTags(run.state)).toEqual([]);
    expect(rollbackTags(run.state)).toEqual([]);
  });

  it("uses the compose-resolved image reference with custom overlays for tags, smoke test, and rollback", () => {
    const run = runUpgrade(
      baseState({
        appImage: CUSTOM_APP_IMAGE,
        readyzByImage: {
          [NEW_IMAGE_ID]: false,
          [PREV_IMAGE_ID]: true,
        },
      }),
      { COMPOSE_OVERLAY: "compose.custom.yaml" },
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("ROLLBACK SUCCEEDED");
    expect(run.stderr).toContain(`Pre-upgrade snapshot: ${SNAPSHOT_PATH}`);

    const customBase = tagBase(CUSTOM_APP_IMAGE);
    expect(run.state.candidateImage).toBe(CUSTOM_APP_IMAGE);
    expect(run.state.tags[CUSTOM_APP_IMAGE]).toBe(PREV_IMAGE_ID);
    const preserved = failedImageTags(run.state);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.[0]).toMatch(
      new RegExp(`^${customBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:failed-`),
    );
    expect(preserved[0]?.[1]).toBe(NEW_IMAGE_ID);
    expect(rollbackTags(run.state)).toEqual([]);

    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "compose" &&
          args.includes("compose.custom.yaml") &&
          args.includes("config") &&
          args.includes("--images") &&
          args.includes("app"),
      ),
    ).toBe(true);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "tag" &&
          args[1] === PREV_IMAGE_ID &&
          args[2] === CUSTOM_APP_IMAGE,
      ),
    ).toBe(true);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "image" &&
          args[1] === "inspect" &&
          args.includes(CUSTOM_APP_IMAGE),
      ),
    ).toBe(true);
    const app = run.state.containers[run.state.composeAppId ?? ""];
    expect(app?.image).toBe(PREV_IMAGE_ID);
    expect(app?.revision).toBe(PREV_REVISION);
  });

  it("fails closed before building when compose ps cannot report app state", () => {
    const run = runUpgrade(baseState({ composePsFails: true }));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("could not determine whether the app is running");
    expect(
      hasInvocation(
        run,
        (args) => args[0] === "compose" && args.includes("build"),
      ),
    ).toBe(false);
    expect(
      hasInvocation(
        run,
        (args) => args[0] === "compose" && args.includes("up"),
      ),
    ).toBe(false);
  });

  it("cleans the rollback tag and restores the previous image when compose build fails", () => {
    const run = runUpgrade(baseState({ buildFails: true }));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("FAIL: compose build failed");
    expect(run.stderr).toContain(
      `Restored previous image ${PREV_IMAGE_ID} to ${APP_IMAGE}`,
    );

    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    expect(rollbackTags(run.state)).toEqual([]);
    expect(failedImageTags(run.state)).toEqual([]);
    expect(run.state.candidateImage).toBeNull();
    const app = run.state.containers[run.state.composeAppId ?? ""];
    expect(app?.image).toBe(PREV_IMAGE_ID);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "compose" &&
          args.includes("up") &&
          args.includes("--remove-orphans"),
      ),
    ).toBe(false);
  });

  it("cleans the rollback tag and restores the previous image when docker run fails", () => {
    const run = runUpgrade(baseState({ runFails: true }));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("FAIL: candidate image");
    expect(run.stderr).toContain("failed to start");
    expect(run.stderr).toContain(
      `Restored previous image ${PREV_IMAGE_ID} to ${APP_IMAGE}`,
    );

    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    expect(rollbackTags(run.state)).toEqual([]);
    expect(failedImageTags(run.state)).toEqual([]);
    const app = run.state.containers[run.state.composeAppId ?? ""];
    expect(app?.image).toBe(PREV_IMAGE_ID);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "compose" &&
          args.includes("up") &&
          args.includes("--remove-orphans"),
      ),
    ).toBe(false);
  });

  it("cleans the rollback tag and restores the previous image when the candidate is unhealthy", () => {
    const run = runUpgrade(baseState({ candidateHealthy: false }));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(
      "FAIL: candidate image did not become healthy on a fresh volume",
    );
    expect(run.stderr).toContain(
      `Restored previous image ${PREV_IMAGE_ID} to ${APP_IMAGE}`,
    );

    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    expect(rollbackTags(run.state)).toEqual([]);
    expect(failedImageTags(run.state)).toEqual([]);
    expect(run.state.candidateName).toBeNull();
    const app = run.state.containers[run.state.composeAppId ?? ""];
    expect(app?.image).toBe(PREV_IMAGE_ID);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "compose" &&
          args.includes("up") &&
          args.includes("--remove-orphans"),
      ),
    ).toBe(false);
  });

  it("cleans the rollback tag and restores the previous image when the built revision mismatches", () => {
    const run = runUpgrade(
      baseState({ builtRevisionOverride: "wrong-built-revision" }),
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(
      "FAIL: built morrow-app revision is 'wrong-built-revision'",
    );
    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    expect(rollbackTags(run.state)).toEqual([]);
    expect(failedImageTags(run.state)).toEqual([]);
    expect(run.state.candidateImage).toBeNull();
  });

  it("captures a stopped previous app container and rolls back to its image", () => {
    const run = runUpgrade(
      baseState({
        previousStopped: true,
        readyzByImage: {
          [NEW_IMAGE_ID]: false,
          [PREV_IMAGE_ID]: true,
        },
      }),
    );
    expect(run.status).not.toBe(0);
    expect(run.stdout).toContain(
      "app is not running; skipping the pre-upgrade snapshot",
    );
    expect(run.stdout).toContain(`Previous app image: ${PREV_IMAGE_ID}`);
    expect(run.stderr).toContain("FAIL: /readyz did not become healthy");
    expect(run.stderr).toContain("ROLLBACK SUCCEEDED");
    expect(run.stderr).toContain("Pre-upgrade snapshot: none was taken");

    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    const app = run.state.containers[run.state.composeAppId ?? ""];
    expect(app?.image).toBe(PREV_IMAGE_ID);
    expect(app?.revision).toBe(PREV_REVISION);
    expect(app?.running).toBe(true);
    const preserved = failedImageTags(run.state);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.[1]).toBe(NEW_IMAGE_ID);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "compose" &&
          args.includes("ps") &&
          args.includes("-a") &&
          args.includes("-q") &&
          args.includes("app"),
      ),
    ).toBe(true);
  });

  it("fails before cutover when the compose app image is a digest reference", () => {
    const digestRef = `registry.example/morrow@sha256:${"a".repeat(64)}`;
    const run = runUpgrade(baseState({ appImage: digestRef }));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("digest reference");
    expect(run.stderr).toContain("cannot be retagged for rollback");
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "compose" &&
          args.includes("config") &&
          args.includes("--images"),
      ),
    ).toBe(true);
    expect(
      hasInvocation(
        run,
        (args) => args[0] === "compose" && args.includes("build"),
      ),
    ).toBe(false);
    expect(
      hasInvocation(
        run,
        (args) => args[0] === "compose" && args.includes("up"),
      ),
    ).toBe(false);
  });

  it("fails before cutover when the compose app image cannot be resolved", () => {
    const run = runUpgrade(baseState({ resolveImageFails: true }));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("fake docker: compose config failed");
    expect(run.stderr).toContain(
      "could not resolve the app image reference from compose",
    );
    expect(
      hasInvocation(
        run,
        (args) => args[0] === "compose" && args.includes("build"),
      ),
    ).toBe(false);
  });

  it("distinguishes an uninspectable previous container image from no previous container", () => {
    const run = runUpgrade(baseState({ inspectPreviousImageFails: true }));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("previous app container");
    expect(run.stderr).toContain("image ID could not be inspected");
    expect(run.stderr).not.toContain("no previous app container existed");
    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    expect(rollbackTags(run.state)).toEqual([]);
    expect(
      hasInvocation(
        run,
        (args) => args[0] === "compose" && args.includes("build"),
      ),
    ).toBe(false);
  });

  it("reports ROLLBACK FAILED and keeps the rollback tag when rollback compose up fails", () => {
    const run = runUpgrade(
      baseState({
        readyzByImage: {
          [NEW_IMAGE_ID]: false,
          [PREV_IMAGE_ID]: true,
        },
        rollbackUpFails: true,
      }),
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("ROLLBACK FAILED");
    expect(run.stderr).toContain(
      "could not recreate the app container with the previous image",
    );
    expect(run.stderr).not.toContain("ROLLBACK SUCCEEDED");
    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    const kept = rollbackTags(run.state);
    expect(kept).toHaveLength(1);
    expect(run.state.tags[kept[0] ?? ""]).toBe(PREV_IMAGE_ID);
    const preserved = failedImageTags(run.state);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.[1]).toBe(NEW_IMAGE_ID);
    // Rollback up failed after restoring the tag; the failed cutover
    // container is still what is left running.
    const app = run.state.containers[run.state.composeAppId ?? ""];
    expect(app?.image).toBe(NEW_IMAGE_ID);
  });

  it("uses every file in COMPOSE_FILES for compose commands", () => {
    const run = runUpgrade(baseState(), {
      COMPOSE_FILES: "compose.yaml compose.second.yaml",
    });
    expect(run.status, run.stderr || run.stdout).toBe(0);
    const configInvocation = run.invocations.find(
      ({ args }) => args[0] === "compose" && args.includes("config"),
    );
    expect(configInvocation?.args.slice(0, 6)).toEqual([
      "compose",
      "-f",
      "compose.yaml",
      "-f",
      "compose.second.yaml",
      "config",
    ]);
    const buildInvocation = run.invocations.find(
      ({ args }) => args[0] === "compose" && args.includes("build"),
    );
    expect(buildInvocation?.args.slice(0, 6)).toEqual([
      "compose",
      "-f",
      "compose.yaml",
      "-f",
      "compose.second.yaml",
      "build",
    ]);
  });

  it("preserves the rollback tag and reports interrupted rollback on SIGTERM during post-cutover readiness", () => {
    const run = runUpgrade(
      baseState({ killParentOnReadyzImage: NEW_IMAGE_ID }),
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("INTERRUPTED");
    expect(run.stderr).toContain("SIGTERM");
    expect(run.stderr).toContain("automatic rollback was not attempted");
    expect(run.stderr).toContain(`Pre-upgrade snapshot: ${SNAPSHOT_PATH}`);
    expect(run.state.tags[APP_IMAGE]).toBe(NEW_IMAGE_ID);
    const kept = rollbackTags(run.state);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(new RegExp(`^${APP_IMAGE}:rollback-`));
    expect(run.state.tags[kept[0] ?? ""]).toBe(PREV_IMAGE_ID);
    expect(run.stderr).toContain(kept[0] ?? "");
    expect(failedImageTags(run.state)).toEqual([]);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "compose" &&
          args.includes("up") &&
          args.includes("--no-build"),
      ),
    ).toBe(false);
  });

  it("preserves the rollback tag when SIGTERM interrupts rollback readiness", () => {
    const run = runUpgrade(
      baseState({
        readyzByImage: {
          [NEW_IMAGE_ID]: false,
          [PREV_IMAGE_ID]: true,
        },
        killParentOnReadyzImage: PREV_IMAGE_ID,
      }),
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("INTERRUPTED");
    expect(run.stderr).toContain("while rollback was in progress");
    expect(run.stderr).toContain("rollback did not complete");
    expect(run.stderr).toContain(`Pre-upgrade snapshot: ${SNAPSHOT_PATH}`);
    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    const kept = rollbackTags(run.state);
    expect(kept).toHaveLength(1);
    expect(run.state.tags[kept[0] ?? ""]).toBe(PREV_IMAGE_ID);
    expect(run.stderr).toContain(kept[0] ?? "");
    expect(run.stderr).not.toContain("ROLLBACK SUCCEEDED");
  });

  it("reclaims a stale fallback mkdir lock when flock is unavailable", () => {
    const deadPid = findDeadPid();
    const run = runUpgrade(
      baseState(),
      {},
      {
        withoutFlock: true,
        prepare(root) {
          const lockDir = path.join(root, ".git", "morrow-upgrade.lock.d");
          mkdirSync(lockDir, { recursive: true });
          writeFileSync(path.join(lockDir, "pid"), `${deadPid}\n`);
        },
      },
    );
    expect(run.status, run.stderr || run.stdout).toBe(0);
    expect(run.stdout).toContain(
      `upgrade complete; revision ${run.gitSha}; /readyz is healthy`,
    );
    const gitEntries = readdirSync(path.join(run.root, ".git"));
    expect(
      gitEntries.some((name) => name.includes("morrow-upgrade.lock")),
    ).toBe(false);
  });

  it("does not delete an active fallback mkdir lock owned by a live process", () => {
    const run = runUpgrade(
      baseState(),
      {},
      {
        withoutFlock: true,
        prepare(root) {
          const lockDir = path.join(root, ".git", "morrow-upgrade.lock.d");
          mkdirSync(lockDir, { recursive: true });
          writeFileSync(path.join(lockDir, "pid"), `${process.pid}\n`);
        },
      },
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("another upgrade is already in progress");
    expect(run.stderr).toContain(`owner PID ${process.pid}`);
    const lockDir = path.join(run.root, ".git", "morrow-upgrade.lock.d");
    expect(existsSync(lockDir)).toBe(true);
    expect(readFileSync(path.join(lockDir, "pid"), "utf8").trim()).toBe(
      String(process.pid),
    );
    expect(
      hasInvocation(
        run,
        (args) => args[0] === "compose" && args.includes("build"),
      ),
    ).toBe(false);
  });

  it("uses the bounded pure-bash timeout fallback when timeout is unavailable", () => {
    const run = runUpgrade(baseState(), {}, { withoutTimeout: true });
    expect(run.status, run.stderr || run.stdout).toBe(0);
    const probeInvocations = run.invocations.filter(
      ({ args }) =>
        args[0] === "compose" &&
        args.includes("exec") &&
        args.some((arg) => arg.includes("/readyz")),
    );
    expect(probeInvocations.length).toBeGreaterThan(0);
    for (const probe of probeInvocations) {
      expect(probe.timed).toBe(false);
      expect(probe.timeoutKill).toBe(false);
      expect(
        probe.args.some((arg) => arg.includes("AbortSignal.timeout(3000)")),
      ).toBe(true);
    }
  });

  it("restores APP_IMAGE and removes the rollback tag when SIGTERM interrupts candidate smoke", () => {
    const run = runUpgrade(
      baseState({ killParentOnCandidateExec: true }),
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("INTERRUPTED");
    expect(run.stderr).toContain("SIGTERM");
    expect(run.stderr).toContain(
      `Restored previous image ${PREV_IMAGE_ID} to ${APP_IMAGE}`,
    );
    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    expect(rollbackTags(run.state)).toEqual([]);
    expect(failedImageTags(run.state)).toEqual([]);
    expect(run.state.candidateName).toBeNull();
    const app = run.state.containers[run.state.composeAppId ?? ""];
    expect(app?.image).toBe(PREV_IMAGE_ID);
    expect(
      hasInvocation(
        run,
        (args) => args[0] === "compose" && args.includes("up"),
      ),
    ).toBe(false);
  });

  it("restores a live lock that changed hands during stale-lock reclamation", () => {
    const deadPid = findDeadPid();
    const realMv = findOnPath("mv");
    if (!realMv) throw new Error("mv not found in PATH");
    let lockDir = "";
    const run = runUpgrade(
      baseState(),
      {},
      {
        withoutFlock: true,
        prepare(root) {
          lockDir = path.join(root, ".git", "morrow-upgrade.lock.d");
          mkdirSync(lockDir, { recursive: true });
          writeFileSync(path.join(lockDir, "pid"), `${deadPid}\n`);
          const mvShim = path.join(root, "restricted-bin", "mv");
          rmSync(mvShim, { force: true });
          writeFileSync(
            mvShim,
            `#!/bin/sh
if [ "$1" = ".git/morrow-upgrade.lock.d" ]; then
  rm -f "$1/pid"
  echo "${process.pid}" > "$1/pid"
fi
exec "${realMv}" "$@"
`,
          );
          chmodSync(mvShim, 0o755);
        },
      },
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(
      "changed hands while reclaiming a stale lock",
    );
    expect(run.stderr).toContain("refusing to steal active lock");
    expect(existsSync(lockDir)).toBe(true);
    expect(readFileSync(path.join(lockDir, "pid"), "utf8").trim()).toBe(
      String(process.pid),
    );
    expect(
      hasInvocation(
        run,
        (args) => args[0] === "compose" && args.includes("build"),
      ),
    ).toBe(false);
  });

  it("expires a hanging candidate probe through the pure-bash timeout fallback", () => {
    const realSleep = findOnPath("sleep");
    if (!realSleep) throw new Error("sleep not found in PATH");
    const run = runUpgrade(
      baseState({ hangCandidateAttempts: 1, candidateHealthy: false }),
      {},
      {
        withoutTimeout: true,
        prepare(root) {
          const sleepShim = path.join(root, "restricted-bin", "sleep");
          rmSync(sleepShim, { force: true });
          writeFileSync(
            sleepShim,
            `#!/bin/sh
# Wait until the hanging fake-docker probe records its attempt before
# letting run_timed count down its fallback timeout, so a slow Node startup
# cannot be killed mid-record. The 0.2s yield gives every normal attempt a
# 1s run_timed fallback headroom as well; the probe test has a 60s timeout.
marker=0
candidate=0
if [ -r "\${FAKE_STATE_FILE:-}" ]; then
  while IFS= read -r line; do
    case "$line" in
      *'"candidateName": "morrow-candidate-'*) candidate=1 ;;
      *'"candidateHangStarted": true'*) marker=1 ;;
    esac
  done < "$FAKE_STATE_FILE"
fi
if [ "$candidate" = 1 ] && [ "$marker" = 0 ]; then
  tries=0
  while [ "$tries" -lt 250 ] && [ "$marker" = 0 ]; do
    "${realSleep}" 0.02
    tries=$((tries + 1))
    if [ -r "\${FAKE_STATE_FILE:-}" ]; then
      while IFS= read -r line; do
        case "$line" in
          *'"candidateHangStarted": true'*) marker=1 ;;
        esac
      done < "$FAKE_STATE_FILE"
    fi
  done
fi
exec "${realSleep}" 0.2
`,
          );
          chmodSync(sleepShim, 0o755);
        },
      },
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(
      "FAIL: candidate image did not become healthy on a fresh volume",
    );
    expect(run.state.candidateHangStarted).toBe(true);
    expect(run.state.hangCandidateAttempts).toBe(0);
    expect(run.state.candidateExecAttempts).toBe(30);
    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    expect(rollbackTags(run.state)).toEqual([]);
  }, 60_000);

  it("fails before build when tagging the previous image for rollback fails", () => {
    const run = runUpgrade(baseState({ failPreviousRollbackTag: true }));
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(
      new RegExp(
        `FAIL: could not tag previous image ${PREV_IMAGE_ID} as ${APP_IMAGE}:rollback-[^ ]+ for rollback; refusing to upgrade\\.`,
      ),
    );
    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    expect(rollbackTags(run.state)).toEqual([]);
    expect(failedImageTags(run.state)).toEqual([]);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "tag" &&
          args[1] === PREV_IMAGE_ID &&
          (args[2] ?? "").startsWith(`${APP_IMAGE}:rollback-`),
      ),
    ).toBe(true);
    expect(
      hasInvocation(
        run,
        (args) => args[0] === "compose" && args.includes("build"),
      ),
    ).toBe(false);
    expect(
      hasInvocation(
        run,
        (args) => args[0] === "compose" && args.includes("up"),
      ),
    ).toBe(false);
    expect(
      hasInvocation(
        run,
        (args) => args[0] === "image" && args[1] === "rm",
      ),
    ).toBe(false);
  });

  it("reports ROLLBACK FAILED and keeps tags when restoring the previous app image tag fails", () => {
    const run = runUpgrade(
      baseState({
        cutoverUpFails: true,
        failRollbackRestoreTag: true,
      }),
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      `ROLLBACK FAILED: could not restore ${APP_IMAGE} to previous image ${PREV_IMAGE_ID}`,
    );
    expect(run.stderr).toContain(`Pre-upgrade snapshot: ${SNAPSHOT_PATH}`);
    expect(run.state.tags[APP_IMAGE]).toBe(NEW_IMAGE_ID);
    const kept = rollbackTags(run.state);
    expect(kept).toHaveLength(1);
    expect(run.state.tags[kept[0] ?? ""]).toBe(PREV_IMAGE_ID);
    const preserved = failedImageTags(run.state);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.[1]).toBe(NEW_IMAGE_ID);
    const preserveFailedIndex = run.invocations.findIndex(
      ({ args }) =>
        args[0] === "tag" &&
        args[1] === NEW_IMAGE_ID &&
        (args[2] ?? "").startsWith(`${APP_IMAGE}:failed-`),
    );
    const restoreAttemptIndex = run.invocations.findIndex(
      ({ args }) =>
        args[0] === "tag" &&
        args[1] === PREV_IMAGE_ID &&
        args[2] === APP_IMAGE,
    );
    expect(preserveFailedIndex).toBeGreaterThanOrEqual(0);
    expect(restoreAttemptIndex).toBeGreaterThan(preserveFailedIndex);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "compose" &&
          args.includes("up") &&
          args.includes("--no-build"),
      ),
    ).toBe(false);
  });

  it("rolls back when no app container is found after cutover", () => {
    const run = runUpgrade(
      baseState({ missingAppContainerAfterCutover: true }),
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      "FAIL: could not find the app container after compose up",
    );
    expect(run.stderr).toContain("ROLLBACK SUCCEEDED");
    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    const app = run.state.containers[run.state.composeAppId ?? ""];
    expect(app?.image).toBe(PREV_IMAGE_ID);
    expect(app?.revision).toBe(PREV_REVISION);
    const preserved = failedImageTags(run.state);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.[1]).toBe(NEW_IMAGE_ID);
    expect(rollbackTags(run.state)).toEqual([]);
    const cutoverUpIndex = run.invocations.findIndex(
      ({ args }) =>
        args[0] === "compose" &&
        args.includes("up") &&
        !args.includes("--no-build"),
    );
    const rollbackUpIndex = run.invocations.findIndex(
      ({ args }) =>
        args[0] === "compose" &&
        args.includes("up") &&
        args.includes("--no-build"),
    );
    expect(cutoverUpIndex).toBeGreaterThanOrEqual(0);
    expect(rollbackUpIndex).toBeGreaterThan(cutoverUpIndex);
  });

  it("reports ROLLBACK FAILED and keeps the rollback tag when the restored container is missing", () => {
    const run = runUpgrade(
      baseState({
        cutoverUpFails: true,
        missingAppContainerAfterRollback: true,
      }),
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      "ROLLBACK FAILED: could not find the app container after restoring the previous image.",
    );
    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    const kept = rollbackTags(run.state);
    expect(kept).toHaveLength(1);
    expect(run.state.tags[kept[0] ?? ""]).toBe(PREV_IMAGE_ID);
    const preserved = failedImageTags(run.state);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.[1]).toBe(NEW_IMAGE_ID);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "compose" &&
          args.includes("up") &&
          args.includes("--no-build"),
      ),
    ).toBe(true);
  });

  it("reports ROLLBACK FAILED and keeps the rollback tag when the restored image ID mismatches", () => {
    const wrongImageId = "sha256:wrongrollback";
    const run = runUpgrade(
      baseState({
        cutoverUpFails: true,
        rollbackImageIdOverride: wrongImageId,
      }),
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      `ROLLBACK FAILED: restored container image is '${wrongImageId}', expected previous image '${PREV_IMAGE_ID}'.`,
    );
    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    const kept = rollbackTags(run.state);
    expect(kept).toHaveLength(1);
    expect(run.state.tags[kept[0] ?? ""]).toBe(PREV_IMAGE_ID);
    const preserved = failedImageTags(run.state);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.[1]).toBe(NEW_IMAGE_ID);
  });

  it("reports ROLLBACK FAILED and keeps the rollback tag when the restored revision mismatches", () => {
    const wrongRevision = "wrong-rollback-revision";
    const run = runUpgrade(
      baseState({
        cutoverUpFails: true,
        rollbackRevisionOverride: wrongRevision,
      }),
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      `ROLLBACK FAILED: restored container revision is '${wrongRevision}', expected previous revision '${PREV_REVISION}'.`,
    );
    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    const kept = rollbackTags(run.state);
    expect(kept).toHaveLength(1);
    expect(run.state.tags[kept[0] ?? ""]).toBe(PREV_IMAGE_ID);
    const preserved = failedImageTags(run.state);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]?.[1]).toBe(NEW_IMAGE_ID);
  });

  it("warns and continues rollback when preserving the failed image tag fails", () => {
    const run = runUpgrade(
      baseState({
        cutoverUpFails: true,
        failFailedImageTag: true,
      }),
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(
      new RegExp(
        `WARNING: could not tag failed image ${NEW_IMAGE_ID} as ${APP_IMAGE}:failed-[^ ]+\\.`,
      ),
    );
    expect(run.stderr).toContain("ROLLBACK SUCCEEDED");
    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    expect(failedImageTags(run.state)).toEqual([]);
    expect(rollbackTags(run.state)).toEqual([]);
    const failedTagAttemptIndex = run.invocations.findIndex(
      ({ args }) =>
        args[0] === "tag" &&
        args[1] === NEW_IMAGE_ID &&
        (args[2] ?? "").startsWith(`${APP_IMAGE}:failed-`),
    );
    const restorePreviousIndex = run.invocations.findIndex(
      ({ args }) =>
        args[0] === "tag" &&
        args[1] === PREV_IMAGE_ID &&
        args[2] === APP_IMAGE,
    );
    const rollbackUpIndex = run.invocations.findIndex(
      ({ args }) =>
        args[0] === "compose" &&
        args.includes("up") &&
        args.includes("--no-build"),
    );
    expect(failedTagAttemptIndex).toBeGreaterThanOrEqual(0);
    expect(restorePreviousIndex).toBeGreaterThan(failedTagAttemptIndex);
    expect(rollbackUpIndex).toBeGreaterThan(restorePreviousIndex);
  });

  it("warns and continues rollback when the failed image ID cannot be determined", () => {
    const run = runUpgrade(
      baseState({
        cutoverRevisionOverride: "wrong-cutover-revision",
        makeFailedImageUndeterminable: true,
      }),
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      "WARNING: could not determine the failed image ID for preservation.",
    );
    expect(run.stderr).toContain("ROLLBACK SUCCEEDED");
    expect(run.state.tags[APP_IMAGE]).toBe(PREV_IMAGE_ID);
    expect(failedImageTags(run.state)).toEqual([]);
    expect(rollbackTags(run.state)).toEqual([]);
    expect(
      hasInvocation(
        run,
        (args) =>
          args[0] === "tag" && (args[2] ?? "").includes(":failed-"),
      ),
    ).toBe(false);
    const app = run.state.containers[run.state.composeAppId ?? ""];
    expect(app?.image).toBe(PREV_IMAGE_ID);
    expect(app?.revision).toBe(PREV_REVISION);
  });

  it("keeps the rollback tag and exits non-zero when pre-cutover restore of the previous image tag fails", () => {
    const run = runUpgrade(
      baseState({
        buildFails: true,
        failPreCutoverRestoreTag: true,
      }),
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("FAIL: compose build failed");
    const kept = rollbackTags(run.state);
    expect(kept).toHaveLength(1);
    expect(run.state.tags[kept[0] ?? ""]).toBe(PREV_IMAGE_ID);
    expect(run.stderr).toContain(
      `WARNING: could not restore previous image ${PREV_IMAGE_ID} to ${APP_IMAGE} after pre-cutover failure; keeping rollback tag ${kept[0]}`,
    );
    expect(run.state.tags[APP_IMAGE]).toBe(NEW_IMAGE_ID);
    expect(failedImageTags(run.state)).toEqual([]);
    expect(
      hasInvocation(
        run,
        (args) => args[0] === "compose" && args.includes("up"),
      ),
    ).toBe(false);
  });
});
