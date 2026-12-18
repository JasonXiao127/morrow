#!/usr/bin/env node
/**
 * HTTP-level contract verification against a fresh throwaway Morrow server.
 *
 * Starts the built server on a free loopback port with a fresh temp SQLite DB,
 * token-mode setup, and AI-off defaults. It promotes the session-only HTTP
 * probes (encoded-path CSRF, raw static traversal, owner/member boundaries,
 * bootstrap/ETag/idempotency, inbox semantics, and SSE cursor clamping) into a
 * repeatable, dependency-free check. It never reads live data, calls paid
 * models, or prints cookies, passwords, or setup tokens.
 *
 * Usage:
 *   node scripts/verify-http-contracts.mjs [--keep] [--help]
 *
 * Requires `pnpm build` first. Exits 0 when every check passes, 1 on failure.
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
  "apps/web/dist/index.html",
  "packages/shared/dist/index.js",
  "packages/db/dist/index.js",
  "packages/domain/dist/index.js",
  "packages/agent/dist/index.js",
];

const OWNER_PASSWORD = "verify-http-owner-password-01";
const MEMBER_PASSWORD = "verify-http-member-password-01";
const SETUP_TOKEN = crypto.randomBytes(24).toString("hex");

const args = new Set(process.argv.slice(2));
if (args.has("--help") || args.has("-h")) {
  console.log(
    "usage: node scripts/verify-http-contracts.mjs [--keep] [--help]",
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

let dir = null;
let child = null;
let serverLog = [];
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

let cleanupPromise = null;
async function stopChild() {
  const proc = child;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  await Promise.race([exited, sleep(5_000)]);
  if (proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill("SIGKILL");
    } catch {
      return;
    }
    await Promise.race([exited, sleep(2_000)]);
  }
}
function cleanup(keepDir = KEEP) {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    await stopChild();
    if (!keepDir) {
      if (dir) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // best-effort temp cleanup
        }
      }
    } else if (dir) {
      console.log(`artifacts kept at ${dir}`);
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
  timeoutMs = 15_000,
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

  cookieHeader() {
    return [...this.jar.entries()]
      .map(([key, value]) => `${key}=${value}`)
      .join("; ");
  }

  async request(method, requestPath, options = {}) {
    const headers = { ...(options.headers ?? {}) };
    if (options.cookie !== false) {
      const cookies = this.cookieHeader();
      if (cookies) headers.cookie = cookies;
    }
    if (!options.omitOrigin && headers.origin === undefined) {
      headers.origin = this.baseUrl;
    }
    if (!options.omitSfs && headers["sec-fetch-site"] === undefined) {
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

async function waitForHealth(baseUrl, proc, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      throw new Error(
        `server exited before health check (exit=${proc.exitCode ?? proc.signalCode})`,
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
  throw new Error("server did not become healthy before timeout");
}

function parseSseFrame(rawFrame) {
  const fields = { id: "", event: "", data: [] };
  for (const line of rawFrame.split(/\r?\n/)) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const name = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (name === "data") fields.data.push(value);
    else if (name === "id") fields.id = value;
    else if (name === "event") fields.event = value;
  }
  const dataText = fields.data.join("\n");
  let json = null;
  try {
    json = JSON.parse(dataText);
  } catch {
    json = null;
  }
  return {
    raw: rawFrame,
    id: fields.id,
    event: fields.event,
    data: dataText,
    json,
  };
}

function openSseFrameUntil(
  port,
  requestPath,
  headers,
  predicate,
  timeoutMs = 4_000,
) {
  return new Promise((resolve) => {
    let buffer = "";
    let settled = false;
    let status = 0;
    let contentType = "";
    let timer = null;
    let req = null;
    const frames = [];
    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        req?.destroy();
      } catch {
        // ignore
      }
      resolve({
        status,
        contentType,
        frames,
        raw: frames.map((frame) => frame.raw).join("\n\n"),
        ...extra,
      });
    };
    const consumeFrames = () => {
      for (;;) {
        const boundary = /\r?\n\r?\n/.exec(buffer);
        if (!boundary || boundary.index === undefined) return;
        const rawFrame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const frame = parseSseFrame(rawFrame);
        frames.push(frame);
        if (predicate(frame, frames)) {
          finish();
          return;
        }
      }
    };
    req = http.request(
      { host: "127.0.0.1", port, method: "GET", path: requestPath, headers },
      (res) => {
        status = res.statusCode ?? 0;
        contentType = String(res.headers["content-type"] ?? "");
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buffer += chunk;
          consumeFrames();
        });
        res.on("end", () => {
          consumeFrames();
          finish();
        });
        res.on("error", () => finish({ error: "response_error" }));
      },
    );
    timer = setTimeout(() => finish({ timeout: true }), timeoutMs);
    req.on("error", (err) => finish({ error: err?.code ?? "request_error" }));
    req.end();
  });
}

let port = 0;
let baseUrl = "";

async function startServerWithRetry() {
  for (let attempt = 1; attempt <= MAX_START_ATTEMPTS; attempt += 1) {
    const attemptDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "morrow-http-contracts-"),
    );
    dir = attemptDir;
    const attemptSecrets = path.join(attemptDir, "secrets");
    const attemptBackups = path.join(attemptDir, "backups");
    const attemptAttachments = path.join(attemptDir, "attachments");
    for (const sub of [attemptSecrets, attemptBackups, attemptAttachments]) {
      fs.mkdirSync(sub, { recursive: true, mode: 0o700 });
    }
    const attemptPort = await freePort();
    const attemptBaseUrl = `http://127.0.0.1:${attemptPort}`;
    const logs = [];
    const childEnv = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: attemptDir,
      TMPDIR: attemptDir,
      NODE_ENV: "development",
      HOST: "127.0.0.1",
      PORT: String(attemptPort),
      APP_URL: attemptBaseUrl,
      DATABASE_PATH: path.join(attemptDir, "morrow.db"),
      SECRETS_DIR: attemptSecrets,
      BACKUP_DIR: attemptBackups,
      ATTACHMENTS_DIR: attemptAttachments,
      SETUP_MODE: "token",
      SETUP_TOKEN,
      MCP_ENABLED: "false",
      MCP_TENANCY: "owner",
      LOG_LEVEL: "error",
      TZ: "UTC",
    };
    const proc = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: ROOT,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stdout.on("data", (chunk) => logs.push(String(chunk)));
    proc.stderr.on("data", (chunk) => logs.push(String(chunk)));
    child = proc;
    port = attemptPort;
    baseUrl = attemptBaseUrl;
    serverLog = logs;
    try {
      await waitForHealth(attemptBaseUrl, proc);
      startupFailures.length = 0;
      return;
    } catch (error) {
      const logText = logs.join("").trimEnd();
      const earlyExit =
        proc.exitCode !== null || proc.signalCode !== null;
      const addressInUse = /EADDRINUSE/.test(logText);
      startupFailures.push({
        attempt,
        message: String(error?.message ?? error),
        log: logText,
      });
      await stopChild();
      if ((earlyExit || addressInUse) && attempt < MAX_START_ATTEMPTS) {
        fs.rmSync(attemptDir, { recursive: true, force: true });
        dir = null;
        child = null;
        serverLog = [];
        await sleep(50 * attempt);
        continue;
      }
      if (!KEEP) {
        fs.rmSync(attemptDir, { recursive: true, force: true });
        dir = null;
      }
      child = null;
      throw new Error(
        `${error instanceof Error ? error.message : String(error)} after ${attempt} attempt(s)`,
      );
    }
  }
  throw new Error("server startup retry loop exhausted");
}

try {
  await startServerWithRetry();
  const owner = new Session(port, baseUrl);
  const member = new Session(port, baseUrl);
  const anon = new Session(port, baseUrl);

  // -------------------------------------------------------------------------
  // Static PWA serving + raw path traversal safety
  // -------------------------------------------------------------------------
  const root = await owner.request("GET", "/", { cookie: false });
  check(
    "static root serves the SPA HTML",
    root.status === 200 && root.text.includes('<div id="root">'),
    `status ${root.status}`,
  );
  const csp = String(root.headers["content-security-policy"] ?? "");
  check(
    "SPA response carries core security headers",
    csp.includes("default-src 'self'") &&
      csp.includes("frame-ancestors 'none'") &&
      String(root.headers["x-content-type-options"] ?? "") === "nosniff",
    `csp=${csp ? "present" : "missing"} xcto=${root.headers["x-content-type-options"] ?? "missing"}`,
  );
  const assetPath = [
    ...root.text.matchAll(/<script[^>]+src="(\/assets\/[^"]+\.js)"/g),
  ].map((match) => match[1])[0];
  check("root HTML references a hashed JS bundle", Boolean(assetPath));
  if (assetPath) {
    const asset = await owner.request("GET", assetPath, { cookie: false });
    check(
      "hashed JS bundle is served",
      asset.status === 200 &&
        asset.body.length > 1_000 &&
        /javascript/i.test(String(asset.headers["content-type"] ?? "")),
      `status ${asset.status} bytes=${asset.body.length}`,
    );
  }
  const sw = await owner.request("GET", "/sw.js", { cookie: false });
  const swCache = String(sw.headers["cache-control"] ?? "");
  check(
    "service worker is served with revalidation cache policy",
    sw.status === 200 &&
      sw.body.length > 500 &&
      /javascript/i.test(String(sw.headers["content-type"] ?? "")) &&
      swCache.includes("must-revalidate"),
    `status ${sw.status} cache-control=${swCache || "missing"}`,
  );
  const manifest = await owner.request("GET", "/manifest.webmanifest", {
    cookie: false,
  });
  const manifestCache = String(manifest.headers["cache-control"] ?? "");
  check(
    "manifest is revalidated and identifies Morrow",
    manifest.status === 200 &&
      manifestCache.includes("must-revalidate") &&
      String(manifest.json?.name ?? "").includes("Morrow"),
    `status ${manifest.status} cache-control=${manifestCache || "missing"}`,
  );

  const traversalPaths = [
    "/assets/../package.json",
    "/assets/%2e%2e/package.json",
    "/assets/%2e%2e%2fpackage.json",
    "/..%2fpackage.json",
    "/%2e%2e/%2e%2e/etc/passwd",
    "/assets/..%5c..%5cpackage.json",
  ];
  const traversalFailures = [];
  for (const traversalPath of traversalPaths) {
    const response = await rawRequest({
      port,
      method: "GET",
      requestPath: traversalPath,
    });
    const leaked =
      response.text.includes('"name": "morrow"') ||
      response.text.includes("root:x:0:0");
    const contentType = String(response.headers["content-type"] ?? "");
    // Some raw paths fall through to the SPA shell (GET 200 HTML). That is
    // fine only if it is actually the app document and never the target file.
    const spaFallback =
      response.status === 200 &&
      contentType.includes("text/html") &&
      response.text.includes('<div id="root">');
    if (
      (![400, 403, 404].includes(response.status) && !spaFallback) ||
      leaked ||
      response.status >= 500
    ) {
      traversalFailures.push(`${traversalPath}:${response.status}`);
    }
  }
  check(
    "static traversal and traversal-like encoded paths never leak files",
    traversalFailures.length === 0,
    traversalFailures.join(", ").slice(0, 160),
  );

  const setupStatus = await anon.request("GET", "/api/setup/status", {
    cookie: false,
  });
  check(
    "API responses are no-store (including plain setup status)",
    setupStatus.status === 200 &&
      String(setupStatus.headers["cache-control"] ?? "") === "no-store",
    `status ${setupStatus.status} cache-control=${setupStatus.headers["cache-control"] ?? "missing"}`,
  );
  const encodedSetup = await rawRequest({
    port,
    method: "GET",
    requestPath: "/%61pi/setup/status",
  });
  check(
    "encoded /%61pi response still gets no-store",
    encodedSetup.status === 200 &&
      String(encodedSetup.headers["cache-control"] ?? "") === "no-store",
    `status ${encodedSetup.status} cache-control=${encodedSetup.headers["cache-control"] ?? "missing"}`,
  );

  // -------------------------------------------------------------------------
  // Setup token mode
  // -------------------------------------------------------------------------
  check(
    "fresh token-mode server reports setup required",
    setupStatus.json?.setupRequired === true &&
      setupStatus.json?.tokenRequired === true,
    `body=${JSON.stringify(setupStatus.json).slice(0, 100)}`,
  );
  const wrongSetup = await anon.request("POST", "/api/setup", {
    cookie: false,
    json: {
      token: "definitely-wrong-setup-token",
      password: OWNER_PASSWORD,
      timezone: "UTC",
    },
  });
  check(
    "setup rejects an invalid token",
    wrongSetup.status === 403 && wrongSetup.json?.code === "invalid_token",
    `status ${wrongSetup.status} code=${wrongSetup.json?.code ?? "missing"}`,
  );
  const setup = await anon.request("POST", "/api/setup", {
    cookie: false,
    json: { token: SETUP_TOKEN, password: OWNER_PASSWORD, timezone: "UTC" },
  });
  const setCookieHeader = Array.isArray(setup.headers["set-cookie"])
    ? setup.headers["set-cookie"].join("; ")
    : String(setup.headers["set-cookie"] ?? "");
  check(
    "setup creates the owner and issues a hardened session cookie",
    setup.status === 201 &&
      setup.json?.user?.role === "owner" &&
      setCookieHeader.includes("HttpOnly") &&
      setCookieHeader.includes("SameSite=Strict"),
    `status ${setup.status} role=${setup.json?.user?.role ?? "missing"}`,
  );
  owner.storeCookies(setup.headers);
  const repeatSetupCases = [
    {
      label: "missing-token",
      body: { password: OWNER_PASSWORD, timezone: "UTC" },
    },
    {
      label: "wrong-token",
      body: {
        token: "definitely-wrong-setup-token",
        password: OWNER_PASSWORD,
        timezone: "UTC",
      },
    },
    {
      label: "valid-token",
      body: {
        token: SETUP_TOKEN,
        password: OWNER_PASSWORD,
        timezone: "UTC",
      },
    },
  ];
  const repeatSetupResponses = [];
  for (const repeatCase of repeatSetupCases) {
    repeatSetupResponses.push({
      label: repeatCase.label,
      response: await anon.request("POST", "/api/setup", {
        cookie: false,
        json: repeatCase.body,
      }),
    });
  }
  const repeatSetupShapes = repeatSetupResponses.map(({ response }) => {
    const body = response.json ?? {};
    const shape = {
      status: response.status,
      keys: Object.keys(body)
        .filter((key) => key !== "traceId")
        .sort(),
      type: body.type,
      title: body.title,
      problemStatus: body.status,
      detail: body.detail,
      code: body.code,
    };
    return JSON.stringify(shape);
  });
  check(
    "repeat setup returns identical setup_complete 409 for missing, wrong, and valid tokens",
    repeatSetupResponses.every(
      ({ response }) =>
        response.status === 409 &&
        response.json?.code === "setup_complete",
    ) &&
      repeatSetupShapes.every(
        (shape) => shape === repeatSetupShapes[0],
      ),
    repeatSetupResponses
      .map(
        ({ label, response }) =>
          `${label}:${response.status}:${response.json?.code ?? "?"}`,
      )
      .join(","),
  );

  // -------------------------------------------------------------------------
  // CSRF / Origin / encoded-path routing
  // -------------------------------------------------------------------------
  const evil = {
    origin: "https://evil.example",
    "sec-fetch-site": "cross-site",
  };
  const evilTask = await owner.request("POST", "/api/tasks", {
    json: { title: "CSRF evil origin should not exist" },
    headers: evil,
  });
  check(
    "cross-site Origin on POST /api/tasks is rejected with csrf",
    evilTask.status === 403 && evilTask.json?.code === "csrf",
    `status ${evilTask.status} code=${evilTask.json?.code ?? "missing"}`,
  );
  const noOrigin = await owner.request("POST", "/api/tasks", {
    json: { title: "CSRF missing origin should not exist" },
    omitOrigin: true,
    headers: { "sec-fetch-site": "cross-site" },
  });
  check(
    "Origin-less cross-site mutation is rejected with csrf",
    noOrigin.status === 403 && noOrigin.json?.code === "csrf",
    `status ${noOrigin.status} code=${noOrigin.json?.code ?? "missing"}`,
  );
  const spoofedOrigin = await owner.request("POST", "/api/tasks", {
    json: { title: "CSRF spoofed origin should not exist" },
    headers: {
      origin: `${baseUrl}@evil.example`,
      "sec-fetch-site": "same-origin",
    },
  });
  check(
    "spoofed Origin with same-origin Sec-Fetch-Site is rejected",
    spoofedOrigin.status === 403 && spoofedOrigin.json?.code === "csrf",
    `status ${spoofedOrigin.status} code=${spoofedOrigin.json?.code ?? "missing"}`,
  );
  const encodedEvil = await owner.request("POST", "/%61pi/tasks", {
    json: { title: "CSRF encoded evil should not exist" },
    headers: evil,
  });
  check(
    "encoded /%61pi/tasks with evil Origin is rejected with csrf",
    encodedEvil.status === 403 && encodedEvil.json?.code === "csrf",
    `status ${encodedEvil.status} code=${encodedEvil.json?.code ?? "missing"}`,
  );
  const encodedEvilQuery = await owner.request(
    "POST",
    "/%61pi/tasks?next=%zz",
    {
      json: { title: "CSRF encoded query should not exist" },
      headers: evil,
    },
  );
  check(
    "encoded /%61pi path with malformed query escape still rejects csrf",
    encodedEvilQuery.status === 403 && encodedEvilQuery.json?.code === "csrf",
    `status ${encodedEvilQuery.status} code=${encodedEvilQuery.json?.code ?? "missing"}`,
  );
  const encodedGood = await owner.request("POST", "/%61pi/tasks", {
    json: {
      id: uuidv7(),
      title: "Contract verify encoded task",
      timezone: "UTC",
    },
    headers: { "sec-fetch-site": "cross-site" },
  });
  check(
    "encoded /%61pi/tasks with a valid Origin is accepted",
    encodedGood.status === 201 && encodedGood.json?.title === "Contract verify encoded task",
    `status ${encodedGood.status} code=${encodedGood.json?.code ?? ""}`,
  );
  const encodedBootstrap = await owner.request("GET", "/%61pi/bootstrap");
  check(
    "encoded /%61pi/bootstrap routes and carries an ETag",
    encodedBootstrap.status === 200 &&
      /^"rev-\d+"$/.test(String(encodedBootstrap.headers.etag ?? "")),
    `status ${encodedBootstrap.status} etag=${encodedBootstrap.headers.etag ? "present" : "missing"}`,
  );
  const encodedGet = await owner.request("POST", "/api%2ftasks", {
    json: { title: "Encoded %2f must not create a task" },
    headers: evil,
  });
  check(
    "/api%2ftasks is not routed as /api (404 semantics preserved)",
    encodedGet.status === 404 && encodedGet.json?.code === "not_found",
    `status ${encodedGet.status} code=${encodedGet.json?.code ?? "missing"}`,
  );
  const malformedPath = await owner.request("POST", "/%zz/tasks", {
    json: { title: "CSRF malformed path should not exist" },
    headers: evil,
  });
  check(
    "malformed %zz path answers 400 rather than 500",
    malformedPath.status === 400,
    `status ${malformedPath.status}`,
  );
  const evilLogout = await owner.request("POST", "/api/logout", {
    headers: evil,
  });
  const ownerSessionAfterEvilLogout = await owner.request(
    "GET",
    "/api/auth/session",
  );
  check(
    "rejected cross-site logout does not revoke the session",
    evilLogout.status === 403 &&
      evilLogout.json?.code === "csrf" &&
      ownerSessionAfterEvilLogout.json?.authenticated === true,
    `logout=${evilLogout.status} session=${ownerSessionAfterEvilLogout.status}`,
  );

  // -------------------------------------------------------------------------
  // Bootstrap, ETag/If-Match, idempotency, and inbox semantics
  // -------------------------------------------------------------------------
  const bootstrap = await owner.request("GET", "/api/bootstrap");
  check(
    "bootstrap returns ETag, owner role, and non-truncated task metadata",
    bootstrap.status === 200 &&
      /^"rev-\d+"$/.test(String(bootstrap.headers.etag ?? "")) &&
      bootstrap.json?.user?.role === "owner" &&
      Array.isArray(bootstrap.json?.tasks) &&
      bootstrap.json?.tasksTruncated === false &&
      bootstrap.json?.tasksTotal === bootstrap.json.tasks.length &&
      typeof bootstrap.json?.workspaceEpoch === "number",
    `status ${bootstrap.status} etag=${bootstrap.headers.etag ?? "missing"}`,
  );
  const evilTitles = [
    "CSRF evil origin should not exist",
    "CSRF missing origin should not exist",
    "CSRF spoofed origin should not exist",
    "CSRF encoded evil should not exist",
    "CSRF encoded query should not exist",
    "Encoded %2f must not create a task",
    "CSRF malformed path should not exist",
  ];
  const allTitles = (await owner.request("GET", "/api/tasks?view=all&limit=200"))
    .json?.items;
  check(
    "rejected CSRF probes created no tasks",
    Array.isArray(allTitles) &&
      !allTitles.some((row) => evilTitles.includes(row.title)),
  );

  const createId = uuidv7();
  const idemKey = `verify-idem-${uuidv7()}`;
  const created = await owner.request("POST", "/api/tasks", {
    json: { id: createId, title: "Contract verify task", timezone: "UTC" },
    headers: { "Idempotency-Key": idemKey },
  });
  check(
    "task create returns 201 with strong revision ETag",
    created.status === 201 &&
      created.json?.id === createId &&
      String(created.headers.etag ?? "") === '"rev-1"',
    `status ${created.status} etag=${created.headers.etag ?? "missing"}`,
  );
  const replayed = await owner.request("POST", "/api/tasks", {
    json: { id: createId, title: "Contract verify task", timezone: "UTC" },
    headers: { "Idempotency-Key": idemKey },
  });
  check(
    "same Idempotency-Key + payload replays 200 without a duplicate",
    replayed.status === 200 &&
      replayed.json?.id === createId &&
      String(replayed.headers["idempotent-replayed"] ?? "") === "true",
    `status ${replayed.status} replayed=${replayed.headers["idempotent-replayed"] ?? "missing"}`,
  );
  const idemConflict = await owner.request("POST", "/api/tasks", {
    json: { id: createId, title: "Contract verify changed", timezone: "UTC" },
    headers: { "Idempotency-Key": idemKey },
  });
  check(
    "same Idempotency-Key with a different payload returns 409",
    idemConflict.status === 409 &&
      idemConflict.json?.code === "idempotency_conflict",
    `status ${idemConflict.status} code=${idemConflict.json?.code ?? "missing"}`,
  );
  const taskList = await owner.request("GET", "/api/tasks?view=all&limit=200");
  check(
    "idempotent replay did not duplicate the task",
    Array.isArray(taskList.json?.items) &&
      taskList.json.items.filter((row) => row.id === createId).length === 1,
  );
  const getTask = await owner.request("GET", `/api/tasks/${createId}`);
  const notModified = await owner.request("GET", `/api/tasks/${createId}`, {
    headers: { "If-None-Match": '"rev-1"' },
  });
  check(
    "task GET ETag and If-None-Match 304 work",
    getTask.status === 200 &&
      String(getTask.headers.etag ?? "") === '"rev-1"' &&
      notModified.status === 304 &&
      notModified.body.length === 0,
    `get=${getTask.status} etag=${getTask.headers.etag ?? "missing"} conditional=${notModified.status}`,
  );
  const missingIfMatch = await owner.request("PATCH", `/api/tasks/${createId}`, {
    json: { title: "Contract verify missing precondition" },
  });
  check(
    "PATCH without If-Match returns 428 precondition_required",
    missingIfMatch.status === 428 &&
      missingIfMatch.json?.code === "precondition_required",
    `status ${missingIfMatch.status} code=${missingIfMatch.json?.code ?? "missing"}`,
  );
  const staleIfMatch = await owner.request("PATCH", `/api/tasks/${createId}`, {
    json: { title: "Contract verify stale" },
    headers: { "If-Match": '"rev-999"' },
  });
  check(
    "PATCH with stale If-Match returns 412 stale_revision with current",
    staleIfMatch.status === 412 &&
      staleIfMatch.json?.code === "stale_revision" &&
      staleIfMatch.json?.current?.rev === 1,
    `status ${staleIfMatch.status} code=${staleIfMatch.json?.code ?? "missing"}`,
  );
  const patched = await owner.request("PATCH", `/api/tasks/${createId}`, {
    json: { title: "Contract verify task edited" },
    headers: { "If-Match": '"rev-1"' },
  });
  check(
    "PATCH with current If-Match bumps rev and ETag",
    patched.status === 200 &&
      patched.json?.rev === 2 &&
      patched.json?.title === "Contract verify task edited" &&
      String(patched.headers.etag ?? "") === '"rev-2"',
    `status ${patched.status} etag=${patched.headers.etag ?? "missing"}`,
  );

  const listCreated = await owner.request("POST", "/api/lists", {
    json: { name: "Contract verify list" },
  });
  const listId = listCreated.json?.id;
  check(
    "list create succeeds",
    listCreated.status === 201 && typeof listId === "string",
    `status ${listCreated.status}`,
  );
  const inboxUnfiled = await owner.request("POST", "/api/tasks", {
    json: { title: "Contract verify inbox task", timezone: "UTC" },
  });
  const listUndated = await owner.request("POST", "/api/tasks", {
    json: {
      title: "Contract verify list undated task",
      listId,
      timezone: "UTC",
    },
  });
  const inboxDated = await owner.request("POST", "/api/tasks", {
    json: {
      title: "Contract verify dated inbox task",
      allDay: true,
      dueDate: "2026-12-31",
      timezone: "UTC",
    },
  });
  const inboxView = await owner.request("GET", "/api/tasks?view=inbox&limit=100");
  const inboxTitles = (inboxView.json?.items ?? []).map((row) => row.title);
  check(
    "inbox contains only unfiled AND undated tasks",
    inboxUnfiled.status === 201 &&
      listUndated.status === 201 &&
      inboxDated.status === 201 &&
      inboxTitles.includes("Contract verify inbox task") &&
      !inboxTitles.includes("Contract verify list undated task") &&
      !inboxTitles.includes("Contract verify dated inbox task"),
    `statuses=${inboxUnfiled.status}/${listUndated.status}/${inboxDated.status}`,
  );

  // -------------------------------------------------------------------------
  // Owner/member authorization boundaries
  // -------------------------------------------------------------------------
  const ownerStepUp = await owner.request("POST", "/api/auth/password", {
    json: { password: OWNER_PASSWORD },
  });
  check("owner step-up succeeds", ownerStepUp.status === 200, `status ${ownerStepUp.status}`);
  const ownerTheme = await owner.request("PATCH", "/api/settings", {
    json: { theme: "dark" },
  });
  check(
    "owner can set a member-visible theme preference",
    ownerTheme.status === 200,
    `status ${ownerTheme.status}`,
  );
  const memberCreate = await owner.request("POST", "/api/users", {
    json: {
      username: "member",
      password: MEMBER_PASSWORD,
      timezone: "UTC",
    },
  });
  check(
    "owner can create a member account after step-up",
    memberCreate.status === 201 && memberCreate.json?.user?.role === "member",
    `status ${memberCreate.status}`,
  );
  const memberLogin = await member.request("POST", "/api/login", {
    cookie: false,
    json: { username: "member", password: MEMBER_PASSWORD },
  });
  const memberId = memberLogin.json?.user?.id;
  check(
    "member login issues a session",
    memberLogin.status === 200 &&
      memberLogin.json?.user?.role === "member" &&
      typeof memberId === "string" &&
      memberId.length > 0,
    `status ${memberLogin.status}`,
  );
  const memberDenied = [
    ["GET", "/api/users"],
    ["GET", "/api/backup/export"],
    ["GET", "/api/backup/runs"],
    ["GET", "/api/proposals?status=pending"],
    ["GET", "/api/mcp/status"],
    ["GET", "/api/diagnostics"],
    ["POST", "/api/mcp/tokens/rotate", {}],
    ["PATCH", "/api/settings", { theme: "dark" }],
    ["POST", "/api/assistant/plan-my-day", { timezone: "UTC" }],
  ];
  const deniedFailures = [];
  for (const [method, url, body] of memberDenied) {
    const response = await member.request(method, url, {
      json: body,
    });
    const payload = response.json ?? {};
    const leaked = ["users", "settings", "runs", "proposals"].some(
      (key) => payload[key] !== undefined,
    );
    if (
      response.status !== 403 ||
      payload.code !== "owner_only" ||
      leaked
    ) {
      deniedFailures.push(
        `${method} ${url}:${response.status}:${payload.code ?? "?"}`,
      );
    }
  }
  check(
    "member is rejected with 403 owner_only on every owner-only surface",
    deniedFailures.length === 0,
    deniedFailures.join(", ").slice(0, 200),
  );
  const memberSettings = await member.request("GET", "/api/settings");
  const memberSettingsObject = memberSettings.json?.settings;
  const hiddenSettingKeys = [
    "mcp.enabled",
    "digest",
    "timezone",
    "workspace.epoch",
    "hermesMode",
    "quietHours",
  ].filter((key) => memberSettingsObject?.[key] !== undefined);
  check(
    "member settings hide workspace-global configuration while exposing member preferences",
    memberSettings.status === 200 &&
      memberSettingsObject !== null &&
      typeof memberSettingsObject === "object" &&
      !Array.isArray(memberSettingsObject) &&
      hiddenSettingKeys.length === 0 &&
      memberSettingsObject.theme === "dark",
    `leaked=${hiddenSettingKeys.join(",")} theme=${String(memberSettingsObject?.theme ?? "missing")}`,
  );
  const memberOwnTask = await member.request("POST", "/api/tasks", {
    json: { title: "Member verify own task", timezone: "UTC" },
  });
  const memberOwnTaskId = memberOwnTask.json?.id;
  const memberCapture = await member.request("POST", "/api/capture/parse", {
    json: { text: "tomorrow at 9 buy milk" },
  });
  check(
    "member can still create tasks and use deterministic capture",
    memberOwnTask.status === 201 &&
      typeof memberOwnTaskId === "string" &&
      memberOwnTask.json?.user_id === memberId &&
      memberCapture.status === 200 &&
      typeof memberCapture.json?.title === "string" &&
      memberCapture.json.title.length > 0,
    `task=${memberOwnTask.status} owner=${memberOwnTask.json?.user_id === memberId ? "member" : "mismatch"} capture=${memberCapture.status}`,
  );
  const privateGet = await member.request("GET", `/api/tasks/${createId}`);
  const privatePatch = await member.request("PATCH", `/api/tasks/${createId}`, {
    json: { title: "Member hijack attempt" },
    headers: { "If-Match": '"rev-2"' },
  });
  const ownerTaskAfter = await owner.request("GET", `/api/tasks/${createId}`);
  check(
    "member cannot read or mutate the owner's private task (404, unchanged)",
    privateGet.status === 404 &&
      privatePatch.status === 404 &&
      ownerTaskAfter.json?.title === "Contract verify task edited",
    `get=${privateGet.status} patch=${privatePatch.status}`,
  );
  const ownerReadsMemberTask = memberOwnTaskId
    ? await owner.request("GET", `/api/tasks/${memberOwnTaskId}`)
    : { status: 0 };
  const ownerPatchesMemberTask = memberOwnTaskId
    ? await owner.request("PATCH", `/api/tasks/${memberOwnTaskId}`, {
        json: { title: "Owner hijack attempt" },
        headers: { "If-Match": '"rev-1"' },
      })
    : { status: 0 };
  const memberTaskAfter = memberOwnTaskId
    ? await member.request("GET", `/api/tasks/${memberOwnTaskId}`)
    : { status: 0, json: null };
  check(
    "owner cannot read or mutate the member's private inbox task (404, unchanged)",
    ownerReadsMemberTask.status === 404 &&
      ownerPatchesMemberTask.status === 404 &&
      memberTaskAfter.status === 200 &&
      memberTaskAfter.json?.title === "Member verify own task",
    `get=${ownerReadsMemberTask.status} patch=${ownerPatchesMemberTask.status} memberGet=${memberTaskAfter.status}`,
  );

  // -------------------------------------------------------------------------
  // SSE cursor clamping over real HTTP (complete resync frame + cursor parity)
  // -------------------------------------------------------------------------
  const preSseBootstrap = await owner.request("GET", "/api/bootstrap");
  const currentMaxSeq = preSseBootstrap.json?.cursor;
  const sse = await openSseFrameUntil(
    port,
    "/api/events",
    {
      cookie: owner.cookieHeader(),
      accept: "text/event-stream",
      "last-event-id": "999999",
    },
    (frame) => frame.event === "resync" && frame.json !== null,
  );
  const resyncFrame = sse.frames.find((frame) => frame.event === "resync");
  const helloFrame = sse.frames.find((frame) => frame.event === "hello");
  const resyncData = resyncFrame?.json;
  check(
    "stale Last-Event-ID clamps to MAX(seq) with a complete resync frame",
    sse.status === 200 &&
      sse.contentType.includes("text/event-stream") &&
      Boolean(resyncFrame) &&
      resyncData?.type === "resync" &&
      resyncData?.reason === "cursor_clamped" &&
      typeof resyncData?.cursor === "number" &&
      Number.isSafeInteger(resyncData.cursor) &&
      preSseBootstrap.status === 200 &&
      typeof currentMaxSeq === "number" &&
      resyncData.cursor === currentMaxSeq &&
      resyncData.cursor < 999999 &&
      resyncFrame.id === String(resyncData.cursor) &&
      Boolean(helloFrame) &&
      helloFrame.json?.cursor === resyncData.cursor &&
      helloFrame.id === String(resyncData.cursor),
    `status=${sse.status} frames=${sse.frames.length} cursor=${resyncData?.cursor ?? "missing"} max=${currentMaxSeq ?? "missing"} id=${resyncFrame?.id ?? "missing"} helloId=${helloFrame?.id ?? "missing"} timeout=${sse.timeout === true} error=${sse.error ?? ""}`,
  );

  // -------------------------------------------------------------------------
  // Push endpoint AI-off/dev parity (no VAPID configured in this temp env)
  // -------------------------------------------------------------------------
  const vapid = await owner.request("GET", "/api/push/vapid-public-key");
  check(
    "unconfigured push key fails typed 503 without leaking",
    vapid.status === 503 && vapid.json?.code === "push_not_configured",
    `status ${vapid.status} code=${vapid.json?.code ?? "missing"}`,
  );
} catch (error) {
  if (signalExitCode === null) {
    check(
      "HTTP contract run completed without an exception",
      false,
      String(error?.message ?? error).slice(0, 200),
    );
    if (startupFailures.length > 0) {
      for (const failure of startupFailures) {
        console.log(
          `--- server startup attempt ${failure.attempt} log (${failure.message}) ---`,
        );
        if (failure.log) console.log(failure.log);
      }
    } else {
      const logText = serverLog.join("").trimEnd();
      if (logText) {
        console.log("--- server log ---");
        console.log(logText);
      }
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
