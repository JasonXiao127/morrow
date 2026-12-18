#!/usr/bin/env node
/**
 * Cross-server JSON backup round-trip verification.
 *
 * Promotes the session-only backup-fix proof into a repeatable, dependency-free
 * drill: start a fresh source server, seed representative data through the public
 * API, verify the step-up gate and canonical export headers, dry-run and tamper
 * checks, then stop the source and restore the export into a brand-new server.
 * Parity is compared against a second export from the destination after restore
 * (owner-ID normalization for cross-instance remap), including truncation-safe
 * handling of the restore audit activity row.
 *
 * The age-encrypted nightly path is covered separately by scripts/restore-drill.mjs.
 *
 * Usage:
 *   node scripts/verify-backup-roundtrip.mjs [--keep] [--help]
 *
 * Requires `pnpm build` first. Uses temp dirs and loopback ports only; never
 * touches live data or prints cookies, passwords, tokens, or backup contents.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const SERVER_ENTRY = path.join(ROOT, "apps/server/dist/index.js");
const REQUIRED_BUILD_ENTRIES = [
  "apps/server/dist/index.js",
  "packages/shared/dist/index.js",
  "packages/db/dist/index.js",
  "packages/domain/dist/index.js",
  "packages/agent/dist/index.js",
];

const OWNER_PASSWORD = "verify-backup-owner-password-01";
const SETUP_TOKEN = crypto.randomBytes(24).toString("hex");

const args = new Set(process.argv.slice(2));
if (args.has("--help") || args.has("-h")) {
  console.log(
    "usage: node scripts/verify-backup-roundtrip.mjs [--keep] [--help]",
  );
  process.exit(0);
}
for (const arg of args) {
  if (arg !== "--keep") {
    console.error(`unknown argument: ${arg}`);
    process.exit(2);
  }
}
const KEEP = args.has("--keep");

const missingBuildEntries = REQUIRED_BUILD_ENTRIES.filter(
  (entry) => !fs.existsSync(path.join(ROOT, entry)),
);
if (missingBuildEntries.length > 0) {
  console.error(
    `FAIL missing build artifacts (${missingBuildEntries.join(", ")}); run pnpm build first`,
  );
  process.exit(2);
}

const baseDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "morrow-backup-roundtrip-"),
);
const startupFailures = [];
const MAX_START_ATTEMPTS = 5;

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Hex(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

let pass = 0;
let fail = 0;
function check(name, condition, detail = "") {
  if (condition) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function rawRequest({
  port,
  method,
  requestPath,
  headers = {},
  body,
  timeoutMs = 30_000,
}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const bytes = Buffer.concat(chunks);
          const text = bytes.toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: bytes,
            text,
            json,
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

class Session {
  constructor(port, baseUrl) {
    this.port = port;
    this.baseUrl = baseUrl;
    this.jar = new Map();
  }

  storeCookies(headers) {
    const raw = headers["set-cookie"];
    const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const value of values) {
      const [pair] = String(value).split(";");
      const eq = (pair ?? "").indexOf("=");
      if (eq > 0) {
        this.jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    }
  }

  async request(method, requestPath, options = {}) {
    const headers = { ...(options.headers ?? {}) };
    if (options.cookie !== false) {
      const cookies = [...this.jar.entries()]
        .map(([key, value]) => `${key}=${value}`)
        .join("; ");
      if (cookies) headers.cookie = cookies;
    }
    if (headers.origin === undefined) headers.origin = this.baseUrl;
    if (headers["sec-fetch-site"] === undefined) {
      headers["sec-fetch-site"] = "same-origin";
    }
    let body;
    if (options.json !== undefined) {
      headers["content-type"] = "application/json";
      body = Buffer.from(JSON.stringify(options.json));
    } else if (options.body !== undefined) {
      body = Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(String(options.body));
    }
    const response = await rawRequest({
      port: this.port,
      method,
      requestPath,
      headers,
      body,
      timeoutMs: options.timeoutMs,
    });
    this.storeCookies(response.headers);
    return response;
  }
}

function multipartUpload(bytes, { confirm } = {}) {
  const boundary = `----morrow-verify-${crypto.randomBytes(12).toString("hex")}`;
  const chunks = [
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="backup"; filename="backup.json"\r\nContent-Type: application/json\r\n\r\n`,
    ),
    bytes,
    Buffer.from("\r\n"),
  ];
  if (confirm !== undefined) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="confirm"\r\n\r\n${confirm}\r\n`,
      ),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function uploadBackup(session, bytes, options = {}) {
  const form = multipartUpload(bytes, options);
  return session.request(
    "POST",
    `/api/backup/import${options.dryRun ? "?dryRun=1" : ""}`,
    {
      body: form.body,
      headers: { "content-type": form.contentType },
      timeoutMs: 60_000,
    },
  );
}

async function waitForHealth(baseUrl, server, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null || server.child.signalCode !== null) {
      throw new Error(
        `${server.label} server exited before health check (exit=${server.child.exitCode ?? server.child.signalCode})`,
      );
    }
    try {
      const response = await fetch(`${baseUrl}/healthz`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await sleep(100);
  }
  throw new Error(`${server.label} server did not become healthy before timeout`);
}

const servers = new Set();
let cleanupPromise = null;

async function startServer(label) {
  for (let attempt = 1; attempt <= MAX_START_ATTEMPTS; attempt += 1) {
    const attemptDir = fs.mkdtempSync(
      path.join(baseDir, `${label}-attempt-`),
    );
    for (const sub of ["secrets", "backups", "attachments"]) {
      fs.mkdirSync(path.join(attemptDir, sub), {
        recursive: true,
        mode: 0o700,
      });
    }
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const childEnv = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: attemptDir,
      TMPDIR: attemptDir,
      NODE_ENV: "development",
      HOST: "127.0.0.1",
      PORT: String(port),
      APP_URL: baseUrl,
      DATABASE_PATH: path.join(attemptDir, "morrow.db"),
      SECRETS_DIR: path.join(attemptDir, "secrets"),
      BACKUP_DIR: path.join(attemptDir, "backups"),
      ATTACHMENTS_DIR: path.join(attemptDir, "attachments"),
      SETUP_MODE: "token",
      SETUP_TOKEN,
      MCP_ENABLED: "false",
      MCP_TENANCY: "owner",
      LOG_LEVEL: "error",
      TZ: "UTC",
    };
    const server = {
      label,
      dir: attemptDir,
      port,
      baseUrl,
      session: null,
      anon: null,
      child: null,
      log: [],
    };
    server.child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: ROOT,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.child.stdout.on("data", (chunk) => server.log.push(String(chunk)));
    server.child.stderr.on("data", (chunk) => server.log.push(String(chunk)));
    servers.add(server);
    server.session = new Session(port, baseUrl);
    server.anon = new Session(port, baseUrl);
    try {
      await waitForHealth(baseUrl, server);
      startupFailures.length = 0;
      return server;
    } catch (error) {
      const logText = server.log.join("").trimEnd();
      const earlyExit =
        server.child.exitCode !== null || server.child.signalCode !== null;
      const addressInUse = /EADDRINUSE/.test(logText);
      startupFailures.push({
        label,
        attempt,
        message: String(error?.message ?? error),
        log: logText,
      });
      await stopServer(server);
      servers.delete(server);
      if ((earlyExit || addressInUse) && attempt < MAX_START_ATTEMPTS) {
        fs.rmSync(attemptDir, { recursive: true, force: true });
        await sleep(50 * attempt);
        continue;
      }
      if (!KEEP) {
        fs.rmSync(attemptDir, { recursive: true, force: true });
      }
      throw new Error(
        `${label} server startup failed: ${error instanceof Error ? error.message : String(error)} after ${attempt} attempt(s)`,
      );
    }
  }
  throw new Error(`${label} server startup retry loop exhausted`);
}

async function stopServer(server) {
  const child = server?.child;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  await Promise.race([exited, sleep(5_000)]);
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      return;
    }
    await Promise.race([exited, sleep(2_000)]);
  }
}

function cleanup(keepDir) {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    for (const server of servers) {
      await stopServer(server);
    }
    if (!keepDir) {
      try {
        fs.rmSync(baseDir, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    } else {
      console.log(`artifacts kept at ${baseDir}`);
    }
  })();
  return cleanupPromise;
}

let signalExitCode = null;
let shutdownPromise = null;
function shutdown(exitCode) {
  if (signalExitCode !== null) return shutdownPromise;
  signalExitCode = exitCode;
  shutdownPromise = cleanup(KEEP)
    .catch(() => {})
    .finally(() => process.exit(exitCode));
  return shutdownPromise;
}
for (const [sig, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
]) {
  process.on(sig, () => {
    void shutdown(code);
  });
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(canonicalize(value));
}

function replaceOwnerStrings(value, from, to) {
  if (typeof value === "string") {
    return from && value.includes(from) ? value.split(from).join(to) : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => replaceOwnerStrings(entry, from, to));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = replaceOwnerStrings(entry, from, to);
    }
    return out;
  }
  return value;
}

function sortedRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => stableStringify(row)).sort();
}

function documentCounts(document) {
  const counts = {};
  for (const [key, value] of Object.entries(document.data ?? {})) {
    counts[key] = Array.isArray(value)
      ? value.length
      : value && typeof value === "object"
        ? Object.keys(value).length
        : 0;
  }
  return counts;
}

async function stepUp(session, label) {
  const response = await session.request("POST", "/api/auth/password", {
    json: { password: OWNER_PASSWORD },
  });
  if (response.status !== 200) {
    throw new Error(`${label} step-up failed with status ${response.status}`);
  }
}

let source = null;
let destination = null;

try {
  // -------------------------------------------------------------------------
  // Source server: seed representative data and export
  // -------------------------------------------------------------------------
  source = await startServer("source");

  const setup = await source.anon.request("POST", "/api/setup", {
    cookie: false,
    json: { token: SETUP_TOKEN, password: OWNER_PASSWORD, timezone: "UTC" },
  });
  source.session.storeCookies(setup.headers);
  const sourceOwnerId = setup.json?.user?.id;
  check(
    "source setup creates the owner",
    setup.status === 201 && typeof sourceOwnerId === "string",
    `status ${setup.status}`,
  );

  const settingsPatch = await source.session.request("PATCH", "/api/settings", {
    json: { theme: "dark" },
  });
  check(
    "source seed: preference setting updated",
    settingsPatch.status === 200,
    `status ${settingsPatch.status}`,
  );

  const listCreated = await source.session.request("POST", "/api/lists", {
    json: {
      name: "Backup verify list",
      headerNote: "Backup verify list header",
      mode: "tasks",
    },
  });
  const listId = listCreated.json?.id;
  const checklistCreated = await source.session.request("POST", "/api/lists", {
    json: { name: "Backup verify checklist", mode: "checklist" },
  });
  check(
    "source seed: task and checklist lists created",
    listCreated.status === 201 &&
      checklistCreated.status === 201 &&
      typeof listId === "string",
    `statuses=${listCreated.status}/${checklistCreated.status}`,
  );

  const tagCreated = await source.session.request("POST", "/api/tags", {
    json: { name: "backup-tag", color: "#336699" },
  });
  const tagId = tagCreated.json?.id ?? tagCreated.json?.tag?.id;
  const taskCreated = await source.session.request("POST", "/api/tasks", {
    json: {
      id: uuidv7(),
      title: "Backup verify task",
      notes: "backup note line\nwith unicode ✓",
      priority: 2,
      dueAt: "2026-12-20T09:00:00.000Z",
      timezone: "UTC",
      listId,
    },
  });
  const taskId = taskCreated.json?.id;
  const tagsAttached = taskId
    ? await source.session.request("PUT", `/api/tasks/${taskId}/tags`, {
        json: { tagIds: [tagId] },
      })
    : null;
  const subtaskCreated = taskId
    ? await source.session.request("POST", `/api/tasks/${taskId}/subtasks`, {
        json: { title: "Backup verify subtask" },
      })
    : null;
  check(
    "source seed: tag, subtask, and tag link created",
    tagCreated.status === 201 &&
      typeof tagId === "string" &&
      taskCreated.status === 201 &&
      typeof taskId === "string" &&
      tagsAttached?.status === 200 &&
      subtaskCreated?.status === 201,
    `tag=${tagCreated.status} task=${taskCreated.status} tags=${tagsAttached?.status} subtask=${subtaskCreated?.status}`,
  );

  const inboxTask = await source.session.request("POST", "/api/tasks", {
    json: { title: "Backup verify inbox task", timezone: "UTC" },
  });
  const completedTask = await source.session.request("POST", "/api/tasks", {
    json: {
      title: "Backup verify completed task",
      allDay: true,
      dueDate: "2026-12-21",
      timezone: "UTC",
    },
  });
  const completedTaskId = completedTask.json?.id;
  const completed = completedTaskId
    ? await source.session.request(
        "POST",
        `/api/tasks/${completedTaskId}/complete`,
        {
          json: {},
          headers: {
            "If-Match": String(completedTask.headers.etag ?? '"rev-1"'),
          },
        },
      )
    : null;
  const recurringTask = await source.session.request("POST", "/api/tasks", {
    json: {
      title: "Backup verify recurring task",
      listId,
      dueAt: "2026-12-20T09:00:00.000Z",
      dtstartLocal: "2026-12-20T09:00:00",
      rrule: "FREQ=WEEKLY;BYDAY=SU",
      timezone: "UTC",
    },
  });
  const dailyNote = await source.session.request(
    "PUT",
    "/api/daily-notes/2026-12-16",
    { json: { content: "Backup verify daily note" } },
  );
  check(
    "source seed: inbox, completed, recurring, and daily-note rows created",
    inboxTask.status === 201 &&
      completedTask.status === 201 &&
      completed?.status === 200 &&
      recurringTask.status === 201 &&
      dailyNote.status === 200,
    `inbox=${inboxTask.status} completed=${completed?.status} recurring=${recurringTask.status} note=${dailyNote.status}`,
  );

  const unauthenticatedExport = await source.anon.request(
    "GET",
    "/api/backup/export",
    { cookie: false },
  );
  check(
    "backup export rejects unauthenticated callers with 401",
    unauthenticatedExport.status === 401,
    `status ${unauthenticatedExport.status}`,
  );
  const noStepUpExport = await source.session.request(
    "GET",
    "/api/backup/export",
  );
  check(
    "backup export requires fresh step-up",
    noStepUpExport.status === 403 &&
      noStepUpExport.json?.code === "step_up_required",
    `status ${noStepUpExport.status} code=${noStepUpExport.json?.code ?? "missing"}`,
  );
  await stepUp(source.session, "source");

  // Seed a shared list member, a CalDAV-scoped token, and a recurring VTODO
  // with EXDATE so listMembers and taskRecurrenceExceptions are exercised by
  // the round-trip rather than silently staying empty.
  const memberUsername = "backup-member";
  const memberCreate = await source.session.request("POST", "/api/users", {
    json: {
      username: memberUsername,
      password: "verify-backup-member-password-01",
      timezone: "UTC",
    },
  });
  const sourceMemberId = memberCreate.json?.user?.id;
  const shareList = await source.session.request(
    "POST",
    `/api/lists/${listId}/share`,
    { json: { username: memberUsername } },
  );
  const caldavTokenResponse = await source.session.request(
    "POST",
    "/api/capture/tokens",
    { json: { name: "backup-verify-caldav", kind: "caldav" } },
  );
  const caldavToken = caldavTokenResponse.json?.token;
  let caldavPutStatus = 0;
  if (typeof caldavToken === "string" && caldavToken.length > 0) {
    const exceptionHref = `backup-verify-exception-${crypto.randomUUID()}.ics`;
    const exceptionUid = `backup-verify-exception-${crypto.randomUUID()}@example.test`;
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Morrow verify//EN",
      "BEGIN:VTODO",
      `UID:${exceptionUid}`,
      "DTSTAMP:20261216T000000Z",
      "SUMMARY:Backup verify exception series",
      "DTSTART:20261220T090000Z",
      "DUE:20261220T100000Z",
      "RRULE:FREQ=DAILY;COUNT=3",
      "EXDATE:20261221T090000Z",
      "END:VTODO",
      "END:VCALENDAR",
      "",
    ].join("\r\n");
    const caldavPut = await rawRequest({
      port: source.port,
      method: "PUT",
      requestPath: `/caldav/calendars/inbox/${exceptionHref}`,
      headers: {
        authorization: `Basic ${Buffer.from(`owner:${caldavToken}`).toString("base64")}`,
        "content-type": "text/calendar; charset=utf-8",
        "if-none-match": "*",
        origin: source.baseUrl,
        "sec-fetch-site": "same-origin",
      },
      body: Buffer.from(ics),
    });
    caldavPutStatus = caldavPut.status;
  }
  check(
    "source seed: shared list member and CalDAV recurrence exception created",
    memberCreate.status === 201 &&
      typeof sourceMemberId === "string" &&
      shareList.status === 201 &&
      caldavTokenResponse.status === 201 &&
      typeof caldavToken === "string" &&
      caldavPutStatus === 201,
    `member=${memberCreate.status} share=${shareList.status} token=${caldavTokenResponse.status} caldavPut=${caldavPutStatus}`,
  );

  const sourceBackupDir = path.join(source.dir, "backups");
  const runsBefore = await source.session.request("GET", "/api/backup/runs");
  const filesBefore = fs.readdirSync(sourceBackupDir).sort();
  const exportResponse = await source.session.request(
    "GET",
    "/api/backup/export",
  );
  const runsAfter = await source.session.request("GET", "/api/backup/runs");
  const filesAfter = fs.readdirSync(sourceBackupDir).sort();
  const sourceBytes = Buffer.from(exportResponse.body);
  let sourceDoc = null;
  try {
    sourceDoc = JSON.parse(sourceBytes.toString("utf8"));
  } catch {
    sourceDoc = null;
  }
  check(
    "export returns canonical JSON with integrity and cache headers",
    exportResponse.status === 200 &&
      /application\/json/i.test(
        String(exportResponse.headers["content-type"] ?? ""),
      ) &&
      String(exportResponse.headers["cache-control"] ?? "") === "no-store" &&
      String(exportResponse.headers["content-disposition"] ?? "").includes(
        "attachment;",
      ) &&
      sourceDoc?.format === "morrow.backup" &&
      Number.isSafeInteger(sourceDoc?.version) &&
      sourceDoc.version >= 1 &&
      typeof sourceDoc?.sha256 === "string" &&
      /^[0-9a-f]{64}$/.test(sourceDoc.sha256),
    `status ${exportResponse.status} format=${sourceDoc?.format ?? "missing"}`,
  );

  check(
    "export x-backup-sha256 matches the returned bytes",
    String(exportResponse.headers["x-backup-sha256"] ?? "") ===
      sha256Hex(sourceBytes),
    `status ${exportResponse.status}`,
  );
  check(
    "restorable export omits the not-restorable header",
    exportResponse.headers["x-morrow-backup-restorable"] === undefined,
    `header=${String(exportResponse.headers["x-morrow-backup-restorable"] ?? "")}`,
  );

  const expectedCounts = sourceDoc ? documentCounts(sourceDoc) : {};
  check(
    "export contains the seeded collections",
    sourceDoc !== null &&
      expectedCounts.lists >= 2 &&
      expectedCounts.listMembers >= 1 &&
      expectedCounts.tasks >= 4 &&
      expectedCounts.tags >= 1 &&
      expectedCounts.subtasks >= 1 &&
      expectedCounts.taskCompletions >= 1 &&
      expectedCounts.taskRecurrenceExceptions >= 1 &&
      expectedCounts.dailyNotes >= 1 &&
      expectedCounts.activity >= 1 &&
      sourceDoc.data?.tasks?.some((row) => row.title === "Backup verify task"),
    JSON.stringify(expectedCounts).slice(0, 160),
  );
  check(
    "GET export is a pure read (no new ledger row or backup file)",
    runsBefore.status === 200 &&
      runsAfter.status === 200 &&
      Array.isArray(runsBefore.json?.runs) &&
      Array.isArray(runsAfter.json?.runs) &&
      runsAfter.json.runs.length === runsBefore.json.runs.length &&
      stableStringify(filesAfter) === stableStringify(filesBefore),
    `runs ${runsBefore.json?.runs?.length ?? "?"}->${runsAfter.json?.runs?.length ?? "?"} files ${filesBefore.length}->${filesAfter.length}`,
  );

  // Post-export live changes are deliberately absent from `sourceBytes`.
  // A dry-run of the stale snapshot must preview deleting/reverting them,
  // while a dry-run of a fresh export of this state must be an empty diff.
  const markerTask = await source.session.request("POST", "/api/tasks", {
    json: {
      title: "Backup verify post-export marker",
      timezone: "UTC",
    },
  });
  const markerTaskId = markerTask.json?.id;
  const preEdit = await source.session.request(
    "GET",
    `/api/tasks/${taskId}`,
  );
  const postExportEdit = await source.session.request(
    "PATCH",
    `/api/tasks/${taskId}`,
    {
      json: { title: "Backup verify task edited after export" },
      headers: {
        "If-Match": String(preEdit.headers.etag ?? '"rev-1"'),
      },
    },
  );
  check(
    "post-export marker task and edit exist before dry-run/tamper",
    markerTask.status === 201 &&
      typeof markerTaskId === "string" &&
      preEdit.status === 200 &&
      postExportEdit.status === 200 &&
      postExportEdit.json?.title ===
        "Backup verify task edited after export",
    `marker=${markerTask.status} get=${preEdit.status} edit=${postExportEdit.status}`,
  );

  const stateBeforeImports = await source.session.request(
    "GET",
    "/api/bootstrap",
  );
  const epochBeforeImports = stateBeforeImports.json?.workspaceEpoch;
  const runsBeforeImports = await source.session.request(
    "GET",
    "/api/backup/runs",
  );
  const filesBeforeImports = fs.readdirSync(sourceBackupDir).sort();

  const dryRun = await uploadBackup(source.session, sourceBytes, {
    dryRun: true,
  });
  const staleDiff = dryRun.json?.diff;
  const staleTables = staleDiff?.tables ?? {};
  const staleTasks = staleTables.tasks ?? {};
  const untouchedTables = [
    "lists",
    "listMembers",
    "tags",
    "dailyNotes",
    "subtasks",
    "taskTags",
    "taskCompletions",
    "taskRecurrenceExceptions",
  ];
  const untouchedTablesEmpty = untouchedTables.every((table) => {
    const entry = staleTables[table];
    return (
      entry &&
      Array.isArray(entry.added) &&
      entry.added.length === 0 &&
      Array.isArray(entry.updated) &&
      entry.updated.length === 0 &&
      Array.isArray(entry.deleted) &&
      entry.deleted.length === 0
    );
  });
  const staleSettingsEmpty = ["added", "removed", "changed"].every(
    (key) =>
      Array.isArray(staleDiff?.settings?.[key]) &&
      staleDiff.settings[key].length === 0,
  );
  const editedConflict =
    Array.isArray(staleDiff?.conflicts) &&
    staleDiff.conflicts.some(
      (entry) => entry?.table === "tasks" && entry?.id === taskId,
    );
  check(
    "dry-run import reports matching counts and previews stale-snapshot changes",
    dryRun.status === 200 &&
      dryRun.json?.dryRun === true &&
      stableStringify(dryRun.json?.counts) ===
        stableStringify(expectedCounts) &&
      dryRun.json?.activityTruncated === false &&
      Array.isArray(dryRun.json?.warnings) &&
      dryRun.json.warnings.length === 0 &&
      Array.isArray(staleTasks.deleted) &&
      staleTasks.deleted.includes(markerTaskId) &&
      Array.isArray(staleTasks.updated) &&
      staleTasks.updated.includes(taskId) &&
      Array.isArray(staleTasks.added) &&
      staleTasks.added.length === 0 &&
      untouchedTablesEmpty &&
      staleSettingsEmpty &&
      staleDiff?.totals?.added === 0 &&
      staleDiff?.totals?.updated >= 1 &&
      staleDiff?.totals?.deleted >= 2 &&
      editedConflict,
    `status ${dryRun.status} totals=${JSON.stringify(staleDiff?.totals)} conflicts=${staleDiff?.conflicts?.length ?? "?"}`,
  );

  const liveMarkerAfterDryRun = await source.session.request(
    "GET",
    `/api/tasks/${markerTaskId}`,
  );
  const liveTaskAfterDryRun = await source.session.request(
    "GET",
    `/api/tasks/${taskId}`,
  );
  check(
    "dry-run leaves the post-export marker and edit untouched",
    liveMarkerAfterDryRun.status === 200 &&
      liveMarkerAfterDryRun.json?.title ===
        "Backup verify post-export marker" &&
      liveTaskAfterDryRun.status === 200 &&
      liveTaskAfterDryRun.json?.title ===
        "Backup verify task edited after export",
    `marker=${liveMarkerAfterDryRun.status} task=${liveTaskAfterDryRun.status}`,
  );

  const freshExport = await source.session.request(
    "GET",
    "/api/backup/export",
  );
  const freshDryRunResponse =
    freshExport.status === 200
      ? await uploadBackup(source.session, Buffer.from(freshExport.body), {
          dryRun: true,
        })
      : null;
  const freshDiff = freshDryRunResponse?.json?.diff;
  const freshTablesEmpty = Object.values(freshDiff?.tables ?? {}).every(
    (entry) =>
      entry &&
      Array.isArray(entry.added) &&
      entry.added.length === 0 &&
      Array.isArray(entry.updated) &&
      entry.updated.length === 0 &&
      Array.isArray(entry.deleted) &&
      entry.deleted.length === 0,
  );
  const freshSettingsEmpty = ["added", "removed", "changed"].every(
    (key) =>
      Array.isArray(freshDiff?.settings?.[key]) &&
      freshDiff.settings[key].length === 0,
  );
  check(
    "dry-run against a fresh export reports an empty diff (no changes)",
    freshExport.status === 200 &&
      freshDryRunResponse?.status === 200 &&
      freshDryRunResponse.json?.dryRun === true &&
      freshDiff?.totals?.added === 0 &&
      freshDiff?.totals?.updated === 0 &&
      freshDiff?.totals?.deleted === 0 &&
      freshTablesEmpty &&
      freshSettingsEmpty &&
      Array.isArray(freshDiff?.conflicts) &&
      freshDiff.conflicts.length === 0,
    `status ${freshDryRunResponse?.status ?? "missing"} totals=${JSON.stringify(freshDiff?.totals)}`,
  );

  const marker = Buffer.from("Backup verify task");
  const markerIndex = sourceBytes.indexOf(marker);
  const tampered = Buffer.from(sourceBytes);
  if (markerIndex >= 0) tampered[markerIndex] = "X".charCodeAt(0);
  const tamperedResult = await uploadBackup(source.session, tampered, {
    dryRun: true,
  });
  check(
    "tampered backup bytes are rejected as invalid_backup",
    markerIndex >= 0 &&
      tamperedResult.status === 400 &&
      tamperedResult.json?.code === "invalid_backup",
    `status ${tamperedResult.status} code=${tamperedResult.json?.code ?? "missing"}`,
  );
  const liveMarkerAfterTamper = await source.session.request(
    "GET",
    `/api/tasks/${markerTaskId}`,
  );
  const liveTaskAfterTamper = await source.session.request(
    "GET",
    `/api/tasks/${taskId}`,
  );
  check(
    "tampered upload leaves the post-export marker and edit untouched",
    liveMarkerAfterTamper.status === 200 &&
      liveMarkerAfterTamper.json?.title ===
        "Backup verify post-export marker" &&
      liveTaskAfterTamper.status === 200 &&
      liveTaskAfterTamper.json?.title ===
        "Backup verify task edited after export",
    `marker=${liveMarkerAfterTamper.status} task=${liveTaskAfterTamper.status}`,
  );
  const stateAfterImports = await source.session.request(
    "GET",
    "/api/bootstrap",
  );
  const runsAfterTamper = await source.session.request(
    "GET",
    "/api/backup/runs",
  );
  const filesAfterTamper = fs.readdirSync(sourceBackupDir).sort();
  check(
    "rejected dry-run/tamper writes no ledger row or file and keeps the workspace epoch",
    stateAfterImports.status === 200 &&
      stateAfterImports.json?.workspaceEpoch === epochBeforeImports &&
      runsBeforeImports.status === 200 &&
      runsAfterTamper.status === 200 &&
      Array.isArray(runsBeforeImports.json?.runs) &&
      Array.isArray(runsAfterTamper.json?.runs) &&
      runsAfterTamper.json.runs.length ===
        runsBeforeImports.json.runs.length &&
      stableStringify(filesAfterTamper) ===
        stableStringify(filesBeforeImports),
    `epoch ${epochBeforeImports}->${stateAfterImports.json?.workspaceEpoch} runs ${runsBeforeImports.json?.runs?.length ?? "?"}->${runsAfterTamper.json?.runs?.length ?? "?"} files ${filesBeforeImports.length}->${filesAfterTamper.length}`,
  );

  // -------------------------------------------------------------------------
  // Destination server: fresh host restore
  // -------------------------------------------------------------------------
  await stopServer(source);
  destination = await startServer("destination");
  const destSetup = await destination.anon.request("POST", "/api/setup", {
    cookie: false,
    json: { token: SETUP_TOKEN, password: OWNER_PASSWORD, timezone: "UTC" },
  });
  destination.session.storeCookies(destSetup.headers);
  const destOwnerId = destSetup.json?.user?.id;
  check(
    "destination setup creates a fresh owner",
    destSetup.status === 201 &&
      typeof destOwnerId === "string" &&
      destOwnerId !== sourceOwnerId,
    `status ${destSetup.status}`,
  );
  const disposable = await destination.session.request("POST", "/api/tasks", {
    json: { title: "Destination disposable pre-restore task", timezone: "UTC" },
  });
  check(
    "destination seed: pre-restore disposable task created",
    disposable.status === 201,
    `status ${disposable.status}`,
  );

  const destNoStepUp = await uploadBackup(destination.session, sourceBytes, {
    confirm: "RESTORE",
  });
  check(
    "destination restore requires fresh step-up",
    destNoStepUp.status === 403 &&
      destNoStepUp.json?.code === "step_up_required",
    `status ${destNoStepUp.status} code=${destNoStepUp.json?.code ?? "missing"}`,
  );
  await stepUp(destination.session, "destination");
  const missingConfirm = await uploadBackup(destination.session, sourceBytes);
  check(
    "restore without typed confirm is rejected before applying",
    missingConfirm.status === 400 &&
      missingConfirm.json?.code === "typed_confirm_required",
    `status ${missingConfirm.status} code=${missingConfirm.json?.code ?? "missing"}`,
  );
  const applied = await uploadBackup(destination.session, sourceBytes, {
    confirm: "RESTORE",
  });
  check(
    "destination restore applies the cross-server export",
    applied.status === 200 &&
      applied.json?.dryRun === false &&
      stableStringify(applied.json?.counts) === stableStringify(expectedCounts),
    `status ${applied.status} code=${applied.json?.code ?? ""}`,
  );
  check(
    "restore reports session revocation and reset advisories",
    applied.status === 200 &&
      Number(applied.json?.sessionsRevoked) >= 1 &&
      applied.json?.passwordResetRequired === true &&
      applied.json?.pushResubscribeRequired === true,
    `revoked=${applied.json?.sessionsRevoked ?? "?"} reset=${applied.json?.passwordResetRequired}`,
  );

  const preRestorePath = String(applied.json?.preRestore?.path ?? "");
  const preRestoreName = preRestorePath ? path.basename(preRestorePath) : "";
  const preRestoreSha = String(applied.json?.preRestore?.sha256 ?? "");
  const destBackupRoot = path.resolve(destination.dir, "backups");
  const resolvedPreRestorePath = preRestorePath
    ? path.resolve(preRestorePath)
    : "";
  const preRestoreRelative = resolvedPreRestorePath
    ? path.relative(destBackupRoot, resolvedPreRestorePath)
    : "";
  const preRestoreContained =
    Boolean(resolvedPreRestorePath) &&
    preRestoreRelative !== "" &&
    preRestoreRelative !== ".." &&
    !preRestoreRelative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(preRestoreRelative);
  let preRestoreExists = false;
  let preRestoreDoc = null;
  let preRestoreShaMatches = false;
  // Never read a server-supplied path until it resolves inside this
  // destination's own temp backup directory.
  if (preRestoreContained) {
    try {
      const stat = fs.lstatSync(resolvedPreRestorePath);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        const preBytes = fs.readFileSync(resolvedPreRestorePath);
        preRestoreExists = true;
        preRestoreShaMatches = sha256Hex(preBytes) === preRestoreSha;
        try {
          preRestoreDoc = JSON.parse(preBytes.toString("utf8"));
        } catch {
          preRestoreDoc = null;
        }
      }
    } catch {
      preRestoreExists = false;
    }
  }
  check(
    "restore writes a contained, restorable pre-restore snapshot with matching hash",
    preRestoreContained &&
      preRestoreExists &&
      preRestoreShaMatches &&
      preRestoreDoc?.format === "morrow.backup" &&
      preRestoreDoc?.data?.tasks?.some(
        (row) => row.title === "Destination disposable pre-restore task",
      ),
    `contained=${preRestoreContained} exists=${preRestoreExists} hash=${preRestoreShaMatches}`,
  );
  const oldSession = await destination.session.request("GET", "/api/bootstrap");
  check(
    "restore revokes the previous destination session",
    oldSession.status === 401,
    `status ${oldSession.status}`,
  );

  const relogin = await destination.anon.request("POST", "/api/login", {
    cookie: false,
    json: { username: "owner", password: OWNER_PASSWORD },
  });
  destination.session.storeCookies(relogin.headers);
  check(
    "owner can sign in again after restore",
    relogin.status === 200 && relogin.json?.user?.role === "owner",
    `status ${relogin.status}`,
  );
  const restoredBootstrap = await destination.session.request(
    "GET",
    "/api/bootstrap",
  );
  const restoredTitles = new Set(
    (restoredBootstrap.json?.tasks ?? []).map((row) => row.title),
  );
  check(
    "post-restore bootstrap exposes restored tasks and drops pre-restore ones",
    restoredBootstrap.status === 200 &&
      restoredBootstrap.json?.user?.role === "owner" &&
      restoredTitles.has("Backup verify task") &&
      restoredTitles.has("Backup verify inbox task") &&
      restoredTitles.has("Backup verify recurring task") &&
      !restoredTitles.has("Destination disposable pre-restore task") &&
      restoredBootstrap.json?.settings?.theme === "dark" &&
      restoredBootstrap.json?.settings?.login_reset_required === true &&
      restoredBootstrap.json?.settings?.push_resubscribe_required === true,
    `status ${restoredBootstrap.status} tasks=${restoredTitles.size}`,
  );

  const destRuns = await destination.session.request("GET", "/api/backup/runs");
  const preRestoreRun = (destRuns.json?.runs ?? []).find(
    (entry) =>
      entry.status === "pre-restore" && entry.name === preRestoreName,
  );
  check(
    "pre-restore snapshot is recorded in the destination ledger",
    destRuns.status === 200 && Boolean(preRestoreRun),
    `status ${destRuns.status}`,
  );

  await stepUp(destination.session, "destination-after-restore");
  const destExport = await destination.session.request(
    "GET",
    "/api/backup/export",
  );
  let destDoc = null;
  try {
    destDoc = JSON.parse(destExport.body.toString("utf8"));
  } catch {
    destDoc = null;
  }
  check(
    "post-restore export succeeds with canonical bytes",
    destExport.status === 200 &&
      destDoc?.format === "morrow.backup" &&
      String(destExport.headers["x-backup-sha256"] ?? "") ===
        sha256Hex(destExport.body),
    `status ${destExport.status}`,
  );

  if (sourceDoc && destDoc) {
    const rawDestData = destDoc.data ?? {};
    const remapOwnerId = (id) => (id === sourceOwnerId ? destOwnerId : id);
    const rowIdentity = (table, row) =>
      table === "dailyNotes" ? String(row.date) : String(row.id);
    const ownerColumnFailures = [];
    let remappedOwnerColumns = 0;
    for (const table of [
      "lists",
      "tasks",
      "tags",
      "dailyNotes",
      "subtasks",
      "taskRecurrenceExceptions",
    ]) {
      const sourceById = new Map(
        (sourceDoc.data?.[table] ?? []).map((row) => [
          rowIdentity(table, row),
          row,
        ]),
      );
      for (const row of rawDestData[table] ?? []) {
        const sourceRow = sourceById.get(rowIdentity(table, row));
        if (!sourceRow) {
          ownerColumnFailures.push(`${table}.unknown`);
          continue;
        }
        const expected = remapOwnerId(sourceRow.user_id);
        if (row.user_id !== expected) {
          ownerColumnFailures.push(`${table}.user_id`);
        } else if (expected === destOwnerId) {
          remappedOwnerColumns += 1;
        }
      }
    }
    const sourceActivityBySeq = new Map(
      (sourceDoc.data?.activity ?? []).map((row) => [row.seq, row]),
    );
    for (const row of rawDestData.activity ?? []) {
      if (row.action === "backup.restore") {
        if (row.actor_id !== destOwnerId || row.user_id !== destOwnerId) {
          ownerColumnFailures.push("activity.restore_owner");
        }
        continue;
      }
      const sourceRow = sourceActivityBySeq.get(row.seq);
      if (!sourceRow) {
        ownerColumnFailures.push("activity.unknown");
        continue;
      }
      if (
        row.actor_id !== remapOwnerId(sourceRow.actor_id) ||
        row.user_id !== remapOwnerId(sourceRow.user_id)
      ) {
        ownerColumnFailures.push("activity.owner");
      } else if (row.actor_id === destOwnerId) {
        remappedOwnerColumns += 1;
      }
    }
    const rawDestMembers = rawDestData.listMembers ?? [];
    const memberRowsRemappedToMember =
      rawDestMembers.length >= 1 &&
      rawDestMembers.every(
        (row) => row.user_id === sourceMemberId && row.user_id !== destOwnerId,
      );
    check(
      "destination owner columns are remapped to destOwnerId before normalization",
      ownerColumnFailures.length === 0 &&
        memberRowsRemappedToMember &&
        remappedOwnerColumns > 0,
      `ownerColumns=${ownerColumnFailures.slice(0, 6).join(",") || "ok"} remapped=${remappedOwnerColumns} listMembers=${rawDestMembers.length}`,
    );

    // Normalize the destination back onto the source owner id so both the
    // remapped owner columns and the original JSON snapshots line up with the
    // source export. (JSON snapshots keep the source id; columns do not.)
    const normalizedDest = replaceOwnerStrings(
      destDoc.data,
      destOwnerId,
      sourceOwnerId,
    );
    const collections = [
      "lists",
      "listMembers",
      "tags",
      "dailyNotes",
      "tasks",
      "taskTags",
      "subtasks",
      "taskCompletions",
      "taskRecurrenceExceptions",
    ];
    const mismatched = [];
    for (const table of collections) {
      const before = sortedRows(sourceDoc.data?.[table] ?? []);
      const after = sortedRows(normalizedDest[table] ?? []);
      if (stableStringify(before) !== stableStringify(after)) {
        mismatched.push(`${table}:${before.length}->${after.length}`);
      }
    }
    check(
      "restored allowlisted rows match the source after cross-owner remap",
      mismatched.length === 0,
      mismatched.join(", ").slice(0, 180),
    );

    const sourceActivity = sourceDoc.data?.activity ?? [];
    const destActivity = normalizedDest.activity ?? [];
    const restoreRows = destActivity.filter(
      (row) => row.action === "backup.restore",
    );
    const destNonRestore = destActivity.filter(
      (row) => row.action !== "backup.restore",
    );
    check(
      "restored activity preserves source history plus one restore audit row",
      restoreRows.length === 1 &&
        stableStringify(sortedRows(sourceActivity)) ===
          stableStringify(sortedRows(destNonRestore)),
      `source=${sourceActivity.length} dest=${destActivity.length} restoreRows=${restoreRows.length}`,
    );

    const sourceSettings = sourceDoc.data?.settings ?? {};
    const destSettings = normalizedDest.settings ?? {};
    const settingKeys = [
      ...new Set([
        ...Object.keys(sourceSettings),
        ...Object.keys(destSettings),
      ]),
    ].sort();
    const settingProblems = [];
    for (const key of settingKeys) {
      if (!(key in sourceSettings)) settingProblems.push(`extra:${key}`);
      else if (!(key in destSettings)) settingProblems.push(`missing:${key}`);
      else if (
        stableStringify(sourceSettings[key]) !==
        stableStringify(destSettings[key])
      ) {
        settingProblems.push(`changed:${key}`);
      }
    }
    check(
      "allowlisted settings round-trip exactly without missing or unexpected extras",
      settingProblems.length === 0 && Object.keys(sourceSettings).length >= 1,
      settingProblems.join(",").slice(0, 100) ||
        `keys=${settingKeys.length}`,
    );
  } else {
    check("parity comparison has both documents", false);
  }
} catch (error) {
  if (signalExitCode === null) {
    check(
      "backup round-trip completed without an exception",
      false,
      String(error?.message ?? error).slice(0, 200),
    );
    for (const failure of startupFailures) {
      console.log(
        `--- ${failure.label} startup attempt ${failure.attempt} log (${failure.message}) ---`,
      );
      if (failure.log) console.log(failure.log);
    }
    for (const server of servers) {
      const logText = server.log.join("").trimEnd();
      if (!logText) continue;
      console.log(`--- ${server.label} server log ---`);
      console.log(logText);
    }
  }
} finally {
  await cleanup(KEEP).catch(() => {});
}

if (signalExitCode !== null) {
  // Signal handler owns the exit code (130/143/129) once cleanup completes.
  await shutdownPromise;
}

console.log(`SUMMARY pass=${pass} fail=${fail}`);
if (fail > 0) process.exit(1);
process.exit(0);
