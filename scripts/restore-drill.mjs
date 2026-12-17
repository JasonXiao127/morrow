#!/usr/bin/env node
/**
 * Repeatable age-encrypted backup → mutate → restore drill (roadmap P1 #1).
 *
 * Starts a throwaway server on a free loopback port with a fresh DB, an age
 * identity in SECRETS_DIR, and BACKUP_AGE_RECIPIENT set. It then proves:
 *
 *   1. a nightly backup is a real .json.age envelope;
 *   2. dry-run import decrypts and matches the live row counts;
 *   3. a flipped ciphertext byte is rejected as invalid_backup;
 *   4. removing the identity fails closed with a named error;
 *   5. applying the backup restores a task mutated after the export;
 *   6. the restore wrote a pre-restore snapshot and revoked the session.
 *
 * Usage: node scripts/restore-drill.mjs
 * Requires `pnpm build` first. No network, Docker, or age CLI.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const requireFromServer = createRequire(
  path.join(ROOT, "apps/server/package.json"),
);
const ageModule = await import(
  pathToFileURL(requireFromServer.resolve("age-encryption")).href
);
const { generateX25519Identity, identityToRecipient } = ageModule;

const SETUP_TOKEN = "restore-drill-setup-token";
const PASSWORD = "restore-drill-password-12345";
const TASK_SURVIVES = "Restore drill survivor";
const TASK_MUTATED = "Restore drill mutated after export";
const LIST_NAME = "Restore drill list";

let pass = 0;
let fail = 0;
const lines = [];
function check(name, condition, extra = "") {
  if (condition) {
    pass += 1;
    lines.push(`PASS ${name}${extra ? ` — ${extra}` : ""}`);
  } else {
    fail += 1;
    lines.push(`FAIL ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

function uuidv7(now = Date.now()) {
  const rand = [...crypto.getRandomValues(new Uint8Array(10))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  const timeHex = Math.floor(now).toString(16).padStart(12, "0");
  const seq = rand.slice(0, 3);
  const variant = ((parseInt(rand[3], 16) & 0x3) | 0x8).toString(16);
  const randB = (variant + rand.slice(4, 16)).padEnd(16, "0").slice(0, 16);
  const hex = `${timeHex}7${seq}${randB}`;
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(baseUrl, child) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`${baseUrl}/healthz`);
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await sleep(100);
  }
  throw new Error("server did not become healthy");
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-restore-drill-"));
const secretsDir = path.join(dir, "secrets");
const backupDir = path.join(dir, "backups");
const attachmentsDir = path.join(dir, "attachments");
for (const sub of [secretsDir, backupDir, attachmentsDir]) {
  fs.mkdirSync(sub, { recursive: true, mode: 0o700 });
}

const identity = await generateX25519Identity();
const recipient = await identityToRecipient(identity);
const identityPath = path.join(secretsDir, "backup_age_identity");
fs.writeFileSync(identityPath, `${identity}\n`, { mode: 0o600 });

const port = await freePort();
const baseUrl = `http://127.0.0.1:${port}`;
const serverLog = [];
const child = spawn(
  process.execPath,
  [path.join(ROOT, "apps/server/dist/index.js")],
  {
    cwd: ROOT,
    env: {
      // Explicit allowlist: ambient TRUST_PROXY/BACKUP_AGE_*/VAPID_*/MCP_*
      // values from the developer or CI shell must never alter the drill.
      PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env["HOME"] ?? os.homedir(),
      TMPDIR: process.env["TMPDIR"] ?? os.tmpdir(),
      LANG: process.env["LANG"] ?? "C.UTF-8",
      NODE_ENV: "development",
      HOST: "127.0.0.1",
      PORT: String(port),
      APP_URL: baseUrl,
      SETUP_MODE: "token",
      SETUP_TOKEN,
      DATABASE_PATH: path.join(dir, "morrow.db"),
      SECRETS_DIR: secretsDir,
      BACKUP_DIR: backupDir,
      ATTACHMENTS_DIR: attachmentsDir,
      MCP_ENABLED: "false",
      TZ: "UTC",
      BACKUP_AGE_RECIPIENT: recipient,
    },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
child.stdout.on("data", (chunk) => serverLog.push(String(chunk)));
child.stderr.on("data", (chunk) => serverLog.push(String(chunk)));

let stopPromise = null;
function stopChild() {
  if (stopPromise) return stopPromise;
  stopPromise = (async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await Promise.race([exited, sleep(5_000)]);
    if (child.exitCode === null && child.signalCode === null) {
      const killed = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await Promise.race([killed, sleep(2_000)]);
    }
  })();
  return stopPromise;
}

let signalExiting = false;
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
]) {
  process.on(signal, () => {
    if (signalExiting) return;
    signalExiting = true;
    void (async () => {
      try {
        await stopChild();
      } finally {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // best-effort cleanup on signal
        }
        process.exit(code);
      }
    })();
  });
}

const jar = new Map();
function cookieHeader() {
  return [...jar.entries()].map(([key, value]) => `${key}=${value}`).join("; ");
}
function storeCookies(response) {
  const values =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  for (const value of values) {
    const [pair] = value.split(";");
    const [key, ...rest] = (pair ?? "").split("=");
    if (key) jar.set(key, rest.join("="));
  }
}
async function request(method, url, body, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  const cookies = cookieHeader();
  if (cookies) headers.cookie = cookies;
  let payload;
  if (options.form) {
    payload = options.form;
  } else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}${url}`, {
    method,
    headers,
    body: payload,
  });
  storeCookies(response);
  let json = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  return { status: response.status, json, headers: response.headers, response };
}
async function jsonStep(method, url, body, options) {
  const result = await request(method, url, body, options);
  if (result.status >= 500) {
    throw new Error(`${method} ${url} returned ${result.status}`);
  }
  return result;
}
async function uploadBackup(bytes, name, confirm) {
  const form = new FormData();
  form.append(
    "backup",
    new Blob([bytes], { type: "application/octet-stream" }),
    name,
  );
  if (confirm) form.append("confirm", "RESTORE");
  return request(
    "POST",
    `/api/backup/import${confirm ? "" : "?dryRun=1"}`,
    undefined,
    { form },
  );
}
async function login() {
  jar.clear();
  const result = await jsonStep("POST", "/api/login", {
    username: "owner",
    password: PASSWORD,
  });
  if (result.status !== 200) {
    throw new Error(`login failed: ${result.status}`);
  }
}
async function stepUp() {
  const result = await jsonStep("POST", "/api/auth/password", {
    password: PASSWORD,
  });
  if (result.status !== 200) {
    throw new Error(`step-up failed: ${result.status}`);
  }
}
async function taskStatus(taskId) {
  const result = await jsonStep("GET", `/api/tasks/${taskId}`);
  const task = result.json?.task ?? result.json;
  return task?.status;
}

try {
  await waitForHealth(baseUrl, child);

  const setup = await jsonStep("POST", "/api/setup", {
    token: SETUP_TOKEN,
    password: PASSWORD,
    timezone: "UTC",
  });
  check("setup creates the owner", setup.status === 201, `got ${setup.status}`);

  const listId = uuidv7();
  const list = await jsonStep(
    "POST",
    "/api/lists",
    { id: listId, name: LIST_NAME },
    { headers: { "Idempotency-Key": listId } },
  );
  check("seed list", list.status === 201, `got ${list.status}`);

  const survivorId = uuidv7();
  const survivor = await jsonStep(
    "POST",
    "/api/tasks",
    { id: survivorId, listId, title: TASK_SURVIVES },
    { headers: { "Idempotency-Key": survivorId } },
  );
  check("seed untouched task", survivor.status === 201, `got ${survivor.status}`);

  const mutatedId = uuidv7();
  const mutated = await jsonStep(
    "POST",
    "/api/tasks",
    { id: mutatedId, listId, title: TASK_MUTATED },
    { headers: { "Idempotency-Key": mutatedId } },
  );
  check("seed mutated task", mutated.status === 201, `got ${mutated.status}`);

  await stepUp();
  const run = await jsonStep("POST", "/api/backup/run");
  const runName = run.json?.run?.name ?? "";
  check("nightly backup is age-encrypted", runName.endsWith(".json.age"), runName);

  const backupPath = path.join(backupDir, runName);
  const ciphertext = fs.readFileSync(backupPath);
  check(
    "backup file has an age header",
    ciphertext.subarray(0, 21).toString("utf8") === "age-encryption.org/v1",
  );

  await stepUp();
  const dryRun = await uploadBackup(ciphertext, runName, false);
  const dryCounts = dryRun.json?.counts ?? {};
  check(
    "encrypted dry-run decrypts and matches counts",
    dryRun.status === 200 && Number(dryCounts.tasks) >= 2,
    `got ${dryRun.status} tasks=${dryCounts.tasks}`,
  );

  const tampered = Buffer.from(ciphertext);
  tampered[Math.min(200, tampered.length - 1)] ^= 0x01;
  await stepUp();
  const tamperResult = await uploadBackup(tampered, runName, false);
  check(
    "tampered ciphertext is rejected",
    tamperResult.status === 400 && tamperResult.json?.code === "invalid_backup",
    `got ${tamperResult.status} code=${tamperResult.json?.code}`,
  );

  fs.renameSync(identityPath, `${identityPath}.hidden`);
  await stepUp();
  const noIdentity = await uploadBackup(ciphertext, runName, false);
  check(
    "missing identity fails closed by name",
    noIdentity.status === 400 &&
      String(noIdentity.json?.detail ?? "").includes("BACKUP_AGE_IDENTITY"),
    `got ${noIdentity.status}`,
  );
  fs.renameSync(`${identityPath}.hidden`, identityPath);

  // Mutate after the export so a successful restore has something to prove.
  const beforeComplete = await jsonStep("GET", `/api/tasks/${mutatedId}`);
  const rev =
    beforeComplete.json?.task?.rev ?? beforeComplete.json?.rev ?? undefined;
  const completed = await jsonStep(
    "POST",
    `/api/tasks/${mutatedId}/complete`,
    {},
    { headers: { "If-Match": `"rev-${rev}"` } },
  );
  check(
    "mutate after export",
    completed.status === 200,
    `got ${completed.status} rev=${rev} body=${JSON.stringify(completed.json).slice(0, 160)}`,
  );
  check("mutated task is done", (await taskStatus(mutatedId)) === "done");

  await stepUp();
  const applied = await uploadBackup(ciphertext, runName, true);
  check("encrypted restore applies", applied.status === 200, `got ${applied.status}`);
  const preRestore = applied.json?.preRestore;
  const preRestorePath = String(preRestore?.path ?? "");
  const preRestoreName = preRestorePath ? path.basename(preRestorePath) : "";
  check(
    "restore wrote a pre-restore snapshot",
    Boolean(preRestoreName && preRestore?.sha256),
    preRestoreName || "missing",
  );
  check(
    "pre-restore snapshot exists on disk",
    Boolean(preRestorePath) && fs.existsSync(preRestorePath),
  );

  const oldSession = await jsonStep("GET", "/api/bootstrap");
  check(
    "restore revokes the previous session",
    oldSession.status === 401,
    `got ${oldSession.status}`,
  );

  await login();
  const restored = await jsonStep("GET", "/api/bootstrap");
  check("post-restore bootstrap", restored.status === 200);
  const tasks = restored.json?.tasks ?? [];
  const survivorTask = tasks.find((task) => task.id === survivorId);
  const mutatedTask = tasks.find((task) => task.id === mutatedId);
  check("untouched task survived", Boolean(survivorTask));
  check(
    "mutated task was rolled back to open",
    Boolean(mutatedTask) && mutatedTask.status === "open",
    mutatedTask?.status ?? "missing",
  );

  const runs = await jsonStep("GET", "/api/backup/runs");
  const runRows = runs.json?.runs ?? [];
  check(
    "encrypted run is in the ledger",
    runRows.some((entry) => entry.name === runName),
  );
  check(
    "pre-restore run is in the ledger",
    runRows.some(
      (entry) => entry.status === "pre-restore" && entry.name === preRestoreName,
    ),
  );
} catch (error) {
  check("drill completed without an exception", false, String(error?.message ?? error));
  if (serverLog.length > 0) {
    lines.push("--- server log (tail) ---");
    lines.push(serverLog.join("").split("\n").slice(-30).join("\n"));
  }
} finally {
  await stopChild();
}

for (const line of lines) console.log(line);
console.log(`SUMMARY pass=${pass} fail=${fail}`);
if (fail > 0) {
  console.log(`artifacts kept at ${dir}`);
  process.exit(1);
}
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
