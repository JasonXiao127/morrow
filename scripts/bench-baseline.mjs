#!/usr/bin/env node
/**
 * Morrow Phase 0 baseline benchmark harness.
 *
 * This script never touches ./data or a live deployment. Every measurement
 * runs against a fresh temp SQLite database and a freshly spawned app server.
 *
 * Usage:
 *   node scripts/bench-baseline.mjs
 *   node scripts/bench-baseline.mjs --out docs/bench-baseline.json
 *   node scripts/bench-baseline.mjs --quick            # 1k/5k, fewer samples
 *   node scripts/bench-baseline.mjs --only tasks,search,sse
 *   node scripts/bench-baseline.mjs --keep             # keep temp dirs for inspection
 *
 * Requirements:
 *   pnpm build     # this script runs apps/server/dist and packages/db/dist
 *
 * The harness records nearest-rank p50/p95 over sequential requests, plus the
 * server process high-water RSS (VmHWM) for import/login workloads. It is a
 * baseline, not a load generator: one request at a time except where the
 * scenario explicitly says concurrent.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import zlib from "node:zlib";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../packages/db/dist/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SERVER_ENTRY = path.join(ROOT, "apps", "server", "dist", "index.js");
const DB_ENTRY = path.join(ROOT, "packages", "db", "dist", "index.js");
const PASSWORD = "morrow-bench-password-1234";
const SESSION_COOKIE = "reminders_session";
const MIB = 1024 * 1024;
const activeServers = new Set();
const activeTempDirs = new Set();

const DEFAULTS = {
  samples: 30,
  warmup: 3,
  bigSamples: 20,
  bigWarmup: 2,
  caldavSamples: 15,
  caldavBigSamples: 10,
  caldavBigWarmup: 1,
  tasks: [5000, 50000],
  caldav: [1000, 5000],
  backupSizes: [25 * MIB, 128 * MIB],
  sseClients: 100,
  sseSamples: 20,
};

let requestTimeoutMs = 300_000;

function parseArgs(argv) {
  const opts = {
    out: null,
    quick: false,
    keep: false,
    only: null,
    samples: null,
    taskSizes: null,
    caldavSizes: null,
    backupSizes: null,
    sseClients: null,
    sseSamples: null,
    requestTimeoutMs: 300_000,
  };
  const numberList = (raw) =>
    raw
      .split(",")
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isSafeInteger(n) && n > 0);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") opts.out = argv[++i];
    else if (arg === "--quick") opts.quick = true;
    else if (arg === "--keep") opts.keep = true;
    else if (arg === "--only") opts.only = new Set(argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
    else if (arg === "--samples") opts.samples = Number.parseInt(argv[++i], 10);
    else if (arg === "--tasks-sizes") opts.taskSizes = numberList(argv[++i]);
    else if (arg === "--caldav-sizes") opts.caldavSizes = numberList(argv[++i]);
    else if (arg === "--backup-sizes") opts.backupSizes = numberList(argv[++i]);
    else if (arg === "--sse-clients") opts.sseClients = Number.parseInt(argv[++i], 10);
    else if (arg === "--sse-samples") opts.sseSamples = Number.parseInt(argv[++i], 10);
    else if (arg === "--request-timeout-ms") opts.requestTimeoutMs = Number.parseInt(argv[++i], 10);
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "node scripts/bench-baseline.mjs [--out FILE] [--quick] [--only tasks,caldav,backup,login,sse] [--samples N] [--tasks-sizes 5000,50000] [--caldav-sizes 1000,5000] [--backup-sizes 25,128] [--sse-clients 100] [--sse-samples 20] [--keep]",
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function log(msg) {
  process.stderr.write(`[bench] ${msg}\n`);
}

function ensureBuild() {
  for (const file of [SERVER_ENTRY, DB_ENTRY]) {
    if (!fs.existsSync(file)) {
      throw new Error(`missing ${path.relative(ROOT, file)}; run "pnpm build" first`);
    }
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length - 1, rank - 1)];
}

function latencySummary(values, unit = "ms") {
  if (values.length === 0) {
    return { samples: 0, p50: null, p95: null, p99: null, min: null, max: null, mean: null, unit };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    samples: sorted.length,
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
    mean: round(sum / sorted.length),
    unit,
  };
}

function round(value) {
  return value === null ? null : Math.round(value * 1000) / 1000;
}

function readProcStatus(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const read = (key) => {
      const match = new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, "m").exec(text);
      return match ? Number(match[1]) / 1024 : null;
    };
    return {
      vmRssMiB: round(read("VmRSS")),
      vmHwmMiB: round(read("VmHWM")),
    };
  } catch {
    return { vmRssMiB: null, vmHwmMiB: null };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForExit(exitPromise, timeoutMs) {
  let timer = null;
  try {
    await Promise.race([
      exitPromise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function childBaseEnv() {
  // Explicit allowlist: never inherit ambient app/data/provider secrets or
  // paths from the developer shell into the throwaway benchmark server.
  return {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: process.env["LANG"] ?? "C.UTF-8",
  };
}

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  absorb(headers) {
    const setCookies =
      typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const [pair, ...attrs] = raw.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => /^max-age=0$/i.test(a.trim()));
      if (expired || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  get(name) {
    return this.cookies.get(name) ?? null;
  }

  clear() {
    this.cookies.clear();
  }
}

class Server {
  constructor({ dir, backupMaxMb = null, nodeEnv = "test", extraEnv = {} }) {
    this.dir = dir;
    this.backupMaxMb = backupMaxMb;
    this.nodeEnv = nodeEnv;
    this.extraEnv = extraEnv;
    this.proc = null;
    this.port = null;
    this.url = null;
    this.jar = new CookieJar();
    this.stderr = "";
    this.stdout = "";
    this.stopPromise = null;
    activeServers.add(this);
  }

  async start() {
    this.port = await getFreePort();
    this.url = `http://127.0.0.1:${this.port}`;
    const dbPath = path.join(this.dir, "morrow.db");
    const env = {
      ...childBaseEnv(),
      HOME: path.join(this.dir, "home"),
      TMPDIR: path.join(this.dir, "tmp"),
      NODE_ENV: this.nodeEnv,
      HOST: "127.0.0.1",
      PORT: String(this.port),
      APP_URL: this.url,
      DATABASE_PATH: dbPath,
      SECRETS_DIR: path.join(this.dir, "secrets"),
      BACKUP_DIR: path.join(this.dir, "backups"),
      ATTACHMENTS_DIR: path.join(this.dir, "attachments"),
      SETUP_MODE: "open",
      MCP_ENABLED: "false",
      LOG_LEVEL: "error",
      TZ: "UTC",
      ...(this.backupMaxMb ? { BACKUP_MAX_MB: String(this.backupMaxMb) } : {}),
      ...this.extraEnv,
    };
    for (const dir of [
      env.HOME,
      env.TMPDIR,
      env.SECRETS_DIR,
      env.BACKUP_DIR,
      env.ATTACHMENTS_DIR,
    ]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    this.proc = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.proc.stdout.on("data", (chunk) => {
      this.stdout = (this.stdout + chunk.toString()).slice(-8000);
    });
    this.proc.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-8000);
    });
    const exited = new Promise((resolve) => this.proc.once("exit", resolve));

    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
        throw new Error(
          `server exited during startup (code ${this.proc.exitCode}, signal ${this.proc.signalCode})\n${this.stderr}`,
        );
      }
      try {
        const res = await fetch(`${this.url}/healthz`, {
          signal: AbortSignal.timeout(1000),
        });
        if (res.ok) return;
      } catch {
        // retry
      }
      await sleep(100);
    }
    await this.stop(exited);
    throw new Error(`server did not become healthy in 30s\n${this.stderr}`);
  }

  async stop(exited = null) {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = (async () => {
      try {
        if (
          !this.proc ||
          this.proc.exitCode !== null ||
          this.proc.signalCode !== null
        ) {
          return;
        }
        const done =
          exited ?? new Promise((resolve) => this.proc.once("exit", resolve));
        this.proc.kill("SIGTERM");
        const timer = setTimeout(() => {
          try {
            this.proc.kill("SIGKILL");
          } catch {
            // already gone
          }
        }, 10_000);
        timer.unref?.();
        try {
          // A signal death leaves exitCode null, and an already-fired exit
          // event never resolves a late listener; bound the wait after
          // SIGKILL too, and clear the timeout timer once the child exits.
          await waitForExit(done, 12_000);
        } finally {
          clearTimeout(timer);
        }
      } finally {
        activeServers.delete(this);
      }
    })();
    return this.stopPromise;
  }

  rss() {
    return readProcStatus(this.proc.pid);
  }

  async request(method, route, options = {}) {
    const headers = {
      accept: "application/json",
      "accept-encoding": "identity",
      ...(options.headers ?? {}),
    };
    if (this.jar.header()) headers.cookie = this.jar.header();
    let body = options.body;
    if (options.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.json);
    }
    const started = performance.now();
    const res = await fetch(`${this.url}${route}`, {
      method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs ?? requestTimeoutMs),
    });
    this.jar.absorb(res.headers);
    const text = await res.text();
    const elapsedMs = performance.now() - started;
    let parsed = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = null;
    }
    return {
      status: res.status,
      headers: res.headers,
      text,
      json: parsed,
      bytes: Buffer.byteLength(text),
      elapsedMs,
    };
  }

  async setup({ timezone = "UTC" } = {}) {
    const res = await this.request("POST", "/api/setup", {
      json: { password: PASSWORD, timezone },
    });
    if (res.status !== 201) {
      throw new Error(`setup failed: ${res.status} ${res.text}`);
    }
    return res.json;
  }

  async bootstrap() {
    const res = await this.request("GET", "/api/bootstrap");
    if (res.status !== 200) throw new Error(`bootstrap failed: ${res.status}`);
    return res;
  }

  async stepUp() {
    const res = await this.request("POST", "/api/auth/password", {
      json: { password: PASSWORD },
    });
    if (res.status !== 200) {
      throw new Error(`step-up failed: ${res.status} ${res.text}`);
    }
  }
}

function openSeedDb(dbPath) {
  return openDatabase({ path: dbPath, migrate: true });
}

function seedTaskSet(sqlite, { userId, inboxListId, count, label }) {
  const insert = sqlite.prepare(
    `INSERT INTO tasks
       (id, user_id, list_id, title, notes, status, priority,
        due_at, due_date, all_day, timezone, occurrence_seq,
        recurrence_mode, clamp_policy, missed_count, sort_key,
        rev, created_at, updated_at, deleted_at)
     VALUES
       (@id, @user_id, @list_id, @title, @notes, @status, @priority,
        @due_at, NULL, 0, @timezone, 0,
        'schedule', 'skip', 0, '',
        1, @created_at, @updated_at, NULL)`,
  );
  const now = Date.now();
  const today = new Date(now);
  const todayNoonUtc = Date.UTC(
    today.getUTCFullYear(),
    today.getUTCMonth(),
    today.getUTCDate(),
    12,
    0,
    0,
  );
  const tx = sqlite.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      const bucket = i % 10;
      let dueAt = null;
      let status = "open";
      if (bucket <= 2) {
        dueAt = new Date(now - ((i % 30) + 1) * 86_400_000).toISOString();
      } else if (bucket === 3) {
        dueAt = new Date(todayNoonUtc).toISOString();
      } else if (bucket <= 6) {
        dueAt = new Date(now + ((i % 60) + 1) * 86_400_000).toISOString();
      } else if (bucket === 9) {
        status = "done";
        dueAt = new Date(now - ((i % 20) + 2) * 86_400_000).toISOString();
      }
      const hasNeedle = i % 53 === 0;
      const notesNeedle = i % 97 === 0;
      const title = `${label} task ${String(i).padStart(6, "0")}${hasNeedle ? " needle" : ""} #${i % 10}`;
      const notes =
        `${notesNeedle ? "needle " : ""}` +
        `benchmark note ${i} ` +
        "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor".repeat(2);
      insert.run({
        id: crypto.randomUUID(),
        user_id: userId,
        list_id: inboxListId,
        title,
        notes,
        status,
        priority: i % 5,
        due_at: dueAt,
        timezone: "UTC",
        created_at: new Date(now - i * 1000).toISOString(),
        updated_at: new Date(now - i * 1000).toISOString(),
      });
    }
  });
  tx();
}

function insertList(sqlite, { id, userId, name, isInbox = 0 }) {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO lists
         (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, '', ?, 1, ?, ?, NULL)`,
    )
    .run(id, userId, name, isInbox, now, now);
}

function seedCalDavTasks(sqlite, { userId, listId, count, label }) {
  const insert = sqlite.prepare(
    `INSERT INTO tasks
       (id, user_id, list_id, title, notes, ical_uid, caldav_href, ical_sequence,
        status, priority, due_at, due_date, all_day, timezone, occurrence_seq,
        recurrence_mode, clamp_policy, missed_count, sort_key,
        rev, created_at, updated_at, deleted_at)
     VALUES
       (@id, @user_id, @list_id, @title, @notes, @ical_uid, @caldav_href, 0,
        'open', 0, @due_at, NULL, 0, 'America/New_York', 0,
        'schedule', 'skip', 0, '',
        1, @created_at, @updated_at, NULL)`,
  );
  const now = Date.now();
  const tx = sqlite.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      const id = crypto.randomUUID();
      const due = new Date(now + ((i % 90) + 1) * 86_400_000);
      // 09:00 America/New_York rendered as a UTC instant. The task carries a
      // non-UTC TZID, which is what the benchmark is exercising.
      const y = due.getUTCFullYear();
      const m = due.getUTCMonth();
      const d = due.getUTCDate();
      const utc = new Date(Date.UTC(y, m, d, 13, 0, 0)); // EDT = UTC-4
      insert.run({
        id,
        user_id: userId,
        list_id: listId,
        title: `${label} VTODO ${String(i).padStart(5, "0")}`,
        notes: "timezone-bearing benchmark task",
        ical_uid: `bench-${label}-${i}@example.test`,
        caldav_href: `bench-${label}-${i}.ics`,
        due_at: utc.toISOString(),
        created_at: new Date(now - i * 1000).toISOString(),
        updated_at: new Date(now - i * 1000).toISOString(),
      });
    }
  });
  tx();
}

async function measureSequential(
  name,
  server,
  route,
  { samples, warmup, method = "GET", body, headers, captureGzip = false } = {},
) {
  for (let i = 0; i < warmup; i += 1) {
    const res = await server.request(method, route, { body, headers });
    if (res.status >= 400) throw new Error(`${name} warmup failed: ${res.status} ${res.text.slice(0, 300)}`);
  }
  const latencies = [];
  let bytes = null;
  let lastBody = null;
  for (let i = 0; i < samples; i += 1) {
    const res = await server.request(method, route, { body, headers });
    if (res.status >= 400) throw new Error(`${name} failed: ${res.status} ${res.text.slice(0, 300)}`);
    latencies.push(res.elapsedMs);
    bytes = res.bytes;
    lastBody = res.text;
    if (res.elapsedMs >= 1000) {
      log(`${name} sample ${i + 1}/${samples}: ${Math.round(res.elapsedMs)}ms`);
    }
  }
  return {
    name,
    ...latencySummary(latencies),
    latencyMs: latencies.map((v) => Math.round(v * 100) / 100),
    bodyBytes: bytes,
    ...(captureGzip && lastBody !== null
      ? { gzipBytes: zlib.gzipSync(Buffer.from(lastBody)).length }
      : {}),
  };
}

function makeTempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `morrow-bench-${label}-`));
  activeTempDirs.add(dir);
  return dir;
}

function cleanupDir(dir, keep) {
  activeTempDirs.delete(dir);
  if (keep) {
    log(`kept ${dir}`);
    return;
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort
  }
}

async function runTaskScenario({ count, samples, warmup, keep }) {
  const dir = makeTempDir(`tasks-${count}`);
  const server = new Server({ dir });
  const result = { tasks: count, views: [], search: null, bootstrap: null };
  try {
    await server.start();
    await server.setup({ timezone: "UTC" });
    const boot = await server.bootstrap();
    const userId = boot.json.user.id;
    const inbox = boot.json.lists.find((l) => l.is_inbox === 1 || l.is_inbox === true) ?? boot.json.lists[0];
    if (!inbox) throw new Error("no inbox list after bootstrap");

    const { sqlite, close } = openSeedDb(path.join(dir, "morrow.db"));
    try {
      const started = performance.now();
      seedTaskSet(sqlite, { userId, inboxListId: inbox.id, count, label: `bench-${count}` });
      sqlite.pragma("wal_checkpoint(TRUNCATE)");
      log(`seeded ${count} tasks in ${Math.round(performance.now() - started)}ms`);
    } finally {
      close();
    }

    for (const view of ["today", "upcoming", "inbox", "all"]) {
      const measurement = await measureSequential(`tasks/${view}`, server, `/api/tasks?view=${view}&limit=50`, {
        samples,
        warmup,
      });
      result.views.push(measurement);
      log(`tasks ${count} ${view}: p50=${measurement.p50}ms p95=${measurement.p95}ms`);
    }

    const search = await measureSequential("search", server, "/api/search?q=needle&limit=50", {
      samples,
      warmup,
    });
    result.search = search;
    log(`search ${count}: p50=${search.p50}ms p95=${search.p95}ms`);

    if (count === 5000) {
      const bootstrap = await measureSequential("bootstrap", server, "/api/bootstrap", {
        samples: Math.max(5, Math.min(samples, 15)),
        warmup: 1,
        captureGzip: true,
      });
      result.bootstrap = bootstrap;
      log(`bootstrap ${count}: ${bootstrap.bodyBytes} bytes p95=${bootstrap.p95}ms`);
    }

    result.dbBytes = fs.statSync(path.join(dir, "morrow.db")).size;
    result.serverRss = server.rss();
  } finally {
    await server.stop();
    cleanupDir(dir, keep);
  }
  return result;
}

function backupPayload(targetBytes) {
  // Keep the skeleton well below the target and the JSON node count well
  // below the 500k cap. Large notes carry the payload.
  const taskCount = targetBytes < 8 * MIB ? 40 : 1200;
  const makeTasks = (noteLength, lastExtra = 0) => {
    const tasks = [];
    for (let i = 0; i < taskCount; i += 1) {
      tasks.push({
        id: `01900000-0000-7000-8000-${String(i).padStart(12, "0")}`,
        user_id: "01900000-0000-7000-8000-999999999999",
        list_id: "01900000-0000-7000-8000-888888888888",
        title: `restore bench ${i}`,
        notes: "a".repeat(noteLength + (i === taskCount - 1 ? lastExtra : 0)),
        status: "open",
      });
    }
    return tasks;
  };
  const build = (noteLength, lastExtra = 0) => {
    const payload = {
      format: "morrow.backup",
      version: 1,
      exportedAt: "2026-01-01T00:00:00.000Z",
      appVersion: "0.3.0",
      schemaVersion: 3,
      data: {
        lists: [],
        listMembers: [],
        tags: [],
        tasks: makeTasks(noteLength, lastExtra),
        taskTags: [],
        subtasks: [],
        taskCompletions: [],
        taskRecurrenceExceptions: [],
        settings: {},
        conversations: [],
        activity: [],
      },
    };
    const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
    const sha256 = sha256Hex(payloadBytes);
    const payloadText = payloadBytes.toString("utf8");
    const document = `${payloadText.slice(0, -1)},"sha256":"${sha256}"}`;
    return Buffer.from(document, "utf8");
  };

  // Base size with empty notes, then distribute the remaining payload across
  // notes. ASCII filler is not escaped, so byte length moves one-for-one.
  const skeleton = build(0);
  let noteLength = Math.floor((targetBytes - skeleton.length) / taskCount);
  if (noteLength < 0) throw new Error("target backup size is smaller than its skeleton");
  let document = build(noteLength);
  // Adjust only the last task's note, so the correction is exact rather than
  // multiplied by the task count.
  const lastExtra = targetBytes - document.length;
  if (noteLength + lastExtra < 0 || noteLength + lastExtra > 900_000) {
    throw new Error(
      `cannot hit target size with ${taskCount} tasks (noteLength=${noteLength + lastExtra})`,
    );
  }
  document = build(noteLength, lastExtra);
  if (document.length !== targetBytes) {
    throw new Error(`backup sizing did not converge: ${document.length} != ${targetBytes}`);
  }
  return document;
}

async function runBackupScenario({ payloadBytes, keep }) {
  const label = `backup-${Math.round(payloadBytes / MIB)}mib`;
  const dir = makeTempDir(label);
  const server = new Server({ dir, backupMaxMb: 128 });
  const result = {
    targetMiB: round(payloadBytes / MIB),
    payloadBytes,
    baselineRss: null,
    peakRss: null,
    status: null,
    latencyMs: null,
    responseBytes: null,
  };
  try {
    await server.start();
    await server.setup({ timezone: "UTC" });
    await server.stepUp();
    result.baselineRss = server.rss();

    log(`building ${round(payloadBytes / MIB)} MiB backup payload`);
    const bytes = backupPayload(payloadBytes);
    const form = new FormData();
    form.append("backup", new Blob([bytes], { type: "application/json" }), "bench-backup.json");

    const started = performance.now();
    const res = await server.request("POST", "/api/backup/import?dryRun=1", {
      body: form,
      timeoutMs: 600_000,
    });
    result.latencyMs = round(performance.now() - started);
    result.status = res.status;
    result.responseBytes = res.bytes;
    result.response = res.json;
    result.peakRss = server.rss();
    log(
      `${result.targetMiB} MiB dryRun: status=${res.status} ${result.latencyMs}ms peakRss=${result.peakRss.vmHwmMiB}MiB`,
    );
    if (res.status !== 200) {
      result.error = res.text.slice(0, 1000);
    }
  } finally {
    await server.stop();
    cleanupDir(dir, keep);
  }
  return result;
}

async function runCalDavScenario({ sizes, samples, warmup, keep }) {
  const dir = makeTempDir("caldav");
  const server = new Server({ dir });
  const result = { collections: [] };
  try {
    await server.start();
    await server.setup({ timezone: "America/New_York" });
    const boot = await server.bootstrap();
    const userId = boot.json.user.id;

    await server.stepUp();
    const tokenRes = await server.request("POST", "/api/capture/tokens", {
      json: { name: "bench-caldav", kind: "caldav" },
    });
    if (tokenRes.status !== 201) {
      throw new Error(`caldav token failed: ${tokenRes.status} ${tokenRes.text}`);
    }
    const caldavToken = tokenRes.json.token;

    const lists = sizes.map((size) => ({
      size,
      id: crypto.randomUUID(),
      name: `bench-caldav-${size}`,
    }));
    const { sqlite, close } = openSeedDb(path.join(dir, "morrow.db"));
    try {
      for (const list of lists) {
        insertList(sqlite, { id: list.id, userId, name: list.name });
        seedCalDavTasks(sqlite, { userId, listId: list.id, count: list.size, label: String(list.size) });
      }
      sqlite.pragma("wal_checkpoint(TRUNCATE)");
    } finally {
      close();
    }

    const body =
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<d:propfind xmlns:d="DAV:"><d:prop>' +
      "<d:getetag/><d:getcontenttype/><d:resourcetype/>" +
      "</d:prop></d:propfind>";
    const auth = `Basic ${Buffer.from(`owner:${caldavToken}`).toString("base64")}`;

    for (const list of lists) {
      const big = list.size >= 5000;
      const measurement = await measureSequential(
        `caldav/${list.size}`,
        server,
        `/caldav/calendars/${list.id}/`,
        {
          samples: big
            ? Math.min(samples, DEFAULTS.caldavBigSamples)
            : Math.min(samples, DEFAULTS.caldavSamples),
          warmup: big ? Math.min(warmup, DEFAULTS.caldavBigWarmup) : warmup,
          method: "PROPFIND",
          body,
          headers: { authorization: auth, depth: "1", "content-type": "application/xml" },
        },
      );
      result.collections.push({ vtodos: list.size, ...measurement });
      log(`caldav ${list.size}: p50=${measurement.p50}ms p95=${measurement.p95}ms bytes=${measurement.bodyBytes}`);
    }
    result.serverRss = server.rss();
  } finally {
    await server.stop();
    cleanupDir(dir, keep);
  }
  return result;
}

async function loginWorkload({ label, accounts, keep }) {
  const dir = makeTempDir(`login-${label}`);
  const server = new Server({ dir });
  const fire = async (username, password) => {
    const started = performance.now();
    const res = await server.request("POST", "/api/login", {
      json: { username, password },
    });
    return { status: res.status, latencyMs: round(performance.now() - started) };
  };
  try {
    await server.start();
    await server.setup({ timezone: "UTC" });
    // Login is measured as an unauthenticated request. Drop the setup session
    // so the 16 requests do not exercise session rotation instead.
    server.jar.clear();
    const baselineRss = server.rss();
    const responses = await Promise.all(
      accounts.map((account) => fire(account.username, account.password)),
    );
    const latencies = responses.map((r) => r.latencyMs);
    const statuses = responses.reduce((acc, r) => {
      acc[r.status] = (acc[r.status] ?? 0) + 1;
      return acc;
    }, {});
    const peakRss = server.rss();
    log(
      `login ${label}: statuses=${JSON.stringify(statuses)} p95=${latencySummary(latencies).p95}ms peakRss=${peakRss.vmHwmMiB}MiB`,
    );
    return {
      label,
      total: responses.length,
      statuses,
      latency: latencySummary(latencies),
      baselineRss,
      peakRss,
      perRequest: responses,
    };
  } finally {
    await server.stop();
    cleanupDir(dir, keep);
  }
}

async function runLoginScenario({ keep }) {
  // Exactly the requested workload: 16 concurrent valid owner logins.
  // The per-IP/per-account buckets are part of the surface, so the status
  // distribution is recorded rather than hidden (the account bucket caps at
  // 10 per 10 minutes, so 10 are admitted and 6 fast-fail 429).
  const owner16 = await loginWorkload({
    label: "owner16",
    accounts: Array.from({ length: 16 }, () => ({
      username: "owner",
      password: PASSWORD,
    })),
    keep,
  });
  // Auxiliary, on a fresh server so the per-IP bucket is empty: 16 concurrent
  // dummy Argon2 verifications (distinct unknown accounts). This is the
  // CPU/RSS workload the Phase 1A semaphore must bound.
  const hash16 = await loginWorkload({
    label: "hash16",
    accounts: Array.from({ length: 16 }, (_, i) => ({
      username: `missing-${i}`,
      password: PASSWORD,
    })),
    keep,
  });
  return { owner16, hash16 };
}

function openSseStream(url, cookie) {
  let buffer = "";
  const waiters = new Set();
  const request = http.get(
    `${url}/api/events`,
    { headers: { cookie, accept: "text/event-stream" } },
    (response) => {
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        buffer += chunk;
        for (const waiter of [...waiters]) {
          if (buffer.includes(waiter.needle)) {
            waiters.delete(waiter);
            waiter.resolve(performance.now());
          }
        }
      });
    },
  );
  request.on("error", () => {
    // close() from the scenario is expected
  });
  return {
    waitFor(needle, timeoutMs = 15_000) {
      if (buffer.includes(needle)) return Promise.resolve(performance.now());
      return new Promise((resolve, reject) => {
        const waiter = { needle, resolve };
        waiters.add(waiter);
        const timer = setTimeout(() => {
          waiters.delete(waiter);
          reject(new Error(`SSE stream did not receive ${needle}`));
        }, timeoutMs);
        timer.unref?.();
        const wrapped = (at) => {
          clearTimeout(timer);
          resolve(at);
        };
        waiter.resolve = wrapped;
      });
    },
    close() {
      request.destroy();
    },
  };
}

async function runSseScenario({ clients, samples, keep }) {
  const dir = makeTempDir("sse");
  const server = new Server({
    dir,
    extraEnv: {
      SSE_MAX_CONNECTIONS: String(clients + 20),
      SSE_MAX_CONNECTIONS_PER_USER: String(clients + 20),
    },
  });
  const streams = [];
  try {
    await server.start();
    await server.setup();
    log(`opening ${clients} SSE streams`);
    for (let i = 0; i < clients; i += 1) {
      streams.push(openSseStream(server.url, server.jar.header()));
    }
    await Promise.all(streams.map((stream) => stream.waitFor("event: hello")));

    const latencies = [];
    const perSampleMax = [];
    for (let sample = 0; sample < samples; sample += 1) {
      const title = `sse-${process.pid}-${sample}-${Date.now()}`;
      const waiters = streams.map((stream) => stream.waitFor(title));
      const started = performance.now();
      const response = await server.request("POST", "/api/tasks", {
        json: { title },
      });
      if (response.status !== 201) {
        throw new Error(`SSE write failed: ${response.status} ${response.text}`);
      }
      const received = await Promise.all(waiters);
      const sampleLatencies = received.map((at) => at - started);
      latencies.push(...sampleLatencies);
      perSampleMax.push(Math.max(...sampleLatencies));
      log(
        `sse ${sample + 1}/${samples}: max=${round(Math.max(...sampleLatencies))}ms`,
      );
    }
    const summary = latencySummary(latencies);
    return {
      clients,
      samples,
      events: latencies.length,
      latency: summary,
      perSampleMax: latencySummary(perSampleMax),
      serverRss: server.rss(),
    };
  } finally {
    for (const stream of streams) stream.close();
    await server.stop();
    cleanupDir(dir, keep);
  }
}

function buildReport({ startedAt, results, opts }) {
  return {
    schema: "morrow.bench-baseline.v1",
    generatedAt: new Date().toISOString(),
    startedAt,
    baselineCommit: gitValue(["rev-parse", "HEAD"]),
    baselineShort: gitValue(["rev-parse", "--short", "HEAD"]),
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      totalMemoryMiB: Math.round(os.totalmem() / MIB),
      appMemLimit: "compose.yaml app service: 1g",
      logLevel: "error",
      mcp: "disabled",
      nodeEnv: "test",
    },
    methodology: {
      transport: "localhost HTTP, keep-alive fetch, accept-encoding: identity",
      latency: "nearest-rank p50/p95/p99 over sequential requests after warmup",
      samples: opts.samples ?? DEFAULTS.samples,
      warmup: opts.warmup ?? DEFAULTS.warmup,
      caps: {
        tasks50k: `${DEFAULTS.bigSamples} samples`,
        caldav1k: `${DEFAULTS.caldavSamples} samples`,
        caldav5k: `${DEFAULTS.caldavBigSamples} samples`,
      },
      rss: "VmHWM from /proc/<server pid>/status (monotonic process high-water mark)",
      searchQuery: "needle (leading-wildcard LIKE scan over title/notes)",
      taskViewLimit: 50,
      backupPayload: "canonical Morrow backup document, one 1200-task array with large notes",
      note: "scheduler tick runs every 15s in the same process; each scenario uses a fresh temp DB and server",
    },
    results,
  };
}

function gitValue(args) {
  try {
    return execSync(`git ${args.join(" ")}`, { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

async function main() {
  ensureBuild();
  const opts = parseArgs(process.argv.slice(2));
  const startedAt = new Date().toISOString();

  requestTimeoutMs = opts.requestTimeoutMs;
  if (opts.quick) {
    opts.scenarioTasks = [1000, 5000];
    opts.scenarioCalDav = [1000, 2000];
    opts.scenarioBackups = [1 * MIB, 4 * MIB];
    opts.samples = opts.samples ?? 8;
    opts.warmup = 1;
  } else {
    opts.scenarioTasks = DEFAULTS.tasks;
    opts.scenarioCalDav = DEFAULTS.caldav;
    opts.scenarioBackups = DEFAULTS.backupSizes;
    opts.samples = opts.samples ?? DEFAULTS.samples;
    opts.warmup = opts.warmup ?? DEFAULTS.warmup;
  }
  if (opts.taskSizes) opts.scenarioTasks = opts.taskSizes;
  if (opts.caldavSizes) opts.scenarioCalDav = opts.caldavSizes;
  if (opts.backupSizes) opts.scenarioBackups = opts.backupSizes.map((mb) => mb * MIB);

  const only = opts.only;
  const wants = (name) => !only || only.has(name);
  const results = {};

  if (wants("tasks")) {
    results.tasks = [];
    for (const count of opts.scenarioTasks) {
      const samples = count >= 50_000 ? Math.min(opts.samples, DEFAULTS.bigSamples) : opts.samples;
      const warmup = count >= 50_000 ? Math.min(opts.warmup, DEFAULTS.bigWarmup) : opts.warmup;
      log(`--- task scenario: ${count} tasks ---`);
      results.tasks.push(await runTaskScenario({ count, samples, warmup, keep: opts.keep }));
    }
  }

  if (wants("caldav")) {
    log("--- caldav scenario ---");
    results.caldav = await runCalDavScenario({
      sizes: opts.scenarioCalDav,
      samples: opts.samples,
      warmup: opts.warmup,
      keep: opts.keep,
    });
  }

  if (wants("backup")) {
    results.backupImport = [];
    for (const size of opts.scenarioBackups) {
      log(`--- backup scenario: ${Math.round(size / MIB)} MiB ---`);
      results.backupImport.push(await runBackupScenario({ payloadBytes: size, keep: opts.keep }));
    }
  }

  if (wants("login")) {
    log("--- login scenario ---");
    results.login = await runLoginScenario({
      keep: opts.keep,
      samples: opts.samples,
      warmup: opts.warmup,
    });
  }

  if (wants("sse")) {
    log("--- sse fan-out scenario ---");
    results.sse = await runSseScenario({
      clients: opts.sseClients ?? DEFAULTS.sseClients,
      samples: opts.sseSamples ?? DEFAULTS.sseSamples,
      keep: opts.keep,
    });
  }

  const report = buildReport({ startedAt, results, opts });

  const payload = `${JSON.stringify(report, null, 2)}\n`;
  if (opts.out) {
    const outPath = path.resolve(ROOT, opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, payload);
    log(`wrote ${outPath}`);
  }
  process.stdout.write(payload);
}

let shuttingDown = false;
async function shutdown(exitCode) {
  if (shuttingDown) return;
  shuttingDown = true;
  await Promise.allSettled(
    [...activeServers].map((server) => server.stop()),
  );
  for (const dir of [...activeTempDirs]) {
    activeTempDirs.delete(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup on signal
    }
  }
  process.exit(exitCode);
}
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
]) {
  process.on(signal, () => {
    void shutdown(code);
  });
}

main().catch((err) => {
  console.error(`bench failed: ${err?.stack ?? err}`);
  process.exit(1);
});
