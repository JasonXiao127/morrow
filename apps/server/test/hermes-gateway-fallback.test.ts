/**
 * Gateway fallback taxonomy: malformed gateway result fields must fail as a
 * 502 bad-response error (JSON route and SSE error frame alike), never as a
 * leaked 400 AgentError or a silently dropped reply-only 200. Absent fields
 * — including explicit `null` for `proposalSummary`/`operations`, the common
 * gateway DTO encoding for "no proposal" — stay reply-only-OK. Field-cap
 * violations are `hermes_bad_response`; only byte-cap overflow of the raw
 * upstream body keeps `hermes_upstream_error`. A fully-read, within-cap
 * body that is not JSON at all is likewise `hermes_bad_response`: the
 * gateway was reached and responded — its response content is malformed.
 * Only transport failures (connect, timeout/abort, HTTP status, byte cap)
 * keep `hermes_upstream_error`.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import dnsPromises from "node:dns/promises";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "@morrow/db";
import { buildApp } from "../src/index.js";
import { resetConfigCache } from "../src/config.js";
import { postPinnedGateway } from "../src/routesHermes.js";

// urlGuard resolves every gateway host at send time. Keep the gateway tests
// hermetic without touching the network: the fake gateway hostname
// resolves (via this mock) to the loopback stub server below, and the
// send-time guard is told to allow http + private loopback targets. The
// gateway transport pins that validated loopback address into the socket
// lookup, so the request still reaches the stub under the fake hostname.
vi.mock("node:dns/promises", () => ({
  default: {
    lookup: vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]),
  },
}));

const PASSWORD = "correct-horse-battery-staple-gateway-01";
const SETUP_TOKEN = "test-setup-token-gateway-fallback-01";

let dir = "";
let app: FastifyInstance;
let cookie = "";
const savedEnv: Record<string, string | undefined> = {};

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  expect(first).toBeTruthy();
  return String(first).split(";")[0] as string;
}

async function api(method: string, url: string, payload?: unknown) {
  return app.inject({
    method: method as "GET",
    url,
    headers: { cookie },
    payload,
  });
}

let stepUpAt = 0;

async function stepUp(): Promise<void> {
  if (Date.now() - stepUpAt < 5 * 60 * 1000) return;
  const res = await api("POST", "/api/auth/password", {
    password: PASSWORD,
  });
  expect(res.statusCode).toBe(200);
  stepUpAt = Date.now();
}

// --- Local stub gateway -------------------------------------------------
// The gateway transport no longer goes through global fetch (it pins the
// validated address into an http/https socket lookup), so stubbing fetch
// cannot intercept it. Instead a real loopback HTTP server plays the
// gateway; the mocked DNS above maps gateway.example to 127.0.0.1.

let gatewayServer: http.Server;
let gatewayPort = 0;
let gatewayRequests: Array<{
  method: string;
  url: string;
  host: string;
  body: string;
}> = [];
let gatewayResponder: (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => void = (_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ reply: "ok" }));
};

function startGatewayStub(): Promise<void> {
  gatewayServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      gatewayRequests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        host: String(req.headers.host ?? ""),
        body: Buffer.concat(chunks).toString("utf8"),
      });
      gatewayResponder(req, res);
    });
  });
  return new Promise((resolve) => {
    gatewayServer.listen(0, "127.0.0.1", () => {
      const address = gatewayServer.address();
      gatewayPort =
        address && typeof address === "object" ? address.port : 0;
      resolve();
    });
  });
}

async function enableGateway(): Promise<void> {
  await stepUp();
  const saved = await api("PATCH", "/api/settings", {
    hermesMode: "hermes_gateway",
    hermesGatewayUrl: `http://gateway.example:${gatewayPort}/ask`,
    hermesApprovalPolicy: "always_review",
  });
  expect(saved.statusCode).toBe(200);
}

async function disableGateway(): Promise<void> {
  vi.unstubAllGlobals();
  await stepUp();
  await api("PATCH", "/api/settings", {
    hermesMode: "off",
    hermesGatewayUrl: "",
  });
}

function stubGatewayPayload(payload: unknown): void {
  gatewayResponder = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  };
}

async function askGateway(payload: unknown) {
  stubGatewayPayload(payload);
  return api("POST", "/api/hermes/ask", {
    prompt: "Gateway fallback check",
    context: { activeView: "today" },
  });
}

function stubGatewayRawBody(body: string): void {
  gatewayResponder = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  };
}

/** The direct-LLM path still uses global fetch, so its stub stays a fetch stub. */
function stubDirectRawBody(body: string): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ),
  );
}

function proposalTotalCount(): number {
  const count = getDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM proposals WHERE deleted_at IS NULL",
    )
    .get() as { n: number };
  return count.n;
}

function proposalCount(summary: string): number {
  const count = getDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM proposals WHERE summary = ? AND deleted_at IS NULL",
    )
    .get(summary) as { n: number };
  return count.n;
}

function sseFrames(body: string): Array<{
  event: string;
  data: Record<string, unknown>;
}> {
  return body
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const lines = block.split(/\r?\n/);
      const event =
        lines
          .find((line) => line.startsWith("event:"))
          ?.slice(6)
          .trim() ?? "message";
      const raw = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      return { event, data: JSON.parse(raw) as Record<string, unknown> };
    });
}

beforeAll(async () => {
  for (const key of [
    "DATABASE_PATH",
    "SETUP_TOKEN",
    "APP_URL",
    "SECRETS_DIR",
    "BACKUP_DIR",
    "MCP_ENABLED",
    "HERMES_LLM_API_KEY",
    "OPENAI_API_KEY",
    "HERMES_UPSTREAM_TIMEOUT_MS",
    "HERMES_GATEWAY_ALLOW_HTTP",
    "HERMES_GATEWAY_ALLOW_PRIVATE",
  ]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-gateway-fallback-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["BACKUP_DIR"] = path.join(dir, "backups");
  delete process.env["MCP_ENABLED"];
  delete process.env["HERMES_LLM_API_KEY"];
  delete process.env["OPENAI_API_KEY"];
  delete process.env["HERMES_UPSTREAM_TIMEOUT_MS"];
  process.env["HERMES_GATEWAY_ALLOW_HTTP"] = "1";
  process.env["HERMES_GATEWAY_ALLOW_PRIVATE"] = "1";
  await startGatewayStub();
  fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
  resetConfigCache();
  closeDb();
  app = await buildApp();
  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  cookie = cookieOf(setup);
});

afterAll(async () => {
  await app.close();
  gatewayServer.closeAllConnections?.();
  await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigCache();
});

describe("hermes gateway fallback taxonomy", () => {
  it("genericizes gateway guard failures: fixed detail, no hostname (S4)", async () => {
    await enableGateway();
    // Bypass PATCH validation (which would refuse credentials at save time)
    // by seeding the gateway URL directly; the send-time guard must still
    // refuse it with a fixed, hostname-free detail.
    const db = getDb();
    const stamp = new Date().toISOString();
    db.prepare(
      "DELETE FROM settings WHERE key IN ('hermesMode', 'hermesGatewayUrl')",
    ).run();
    db.prepare(
      `INSERT INTO settings (key, value, rev, updated_at) VALUES
         ('hermesMode', ?, 1, ?),
         ('hermesGatewayUrl', ?, 1, ?)`,
    ).run(
      JSON.stringify("hermes_gateway"),
      stamp,
      JSON.stringify("https://user:pass@gateway.example/ask"),
      stamp,
    );
    try {
      const before = gatewayRequests.length;
      const res = await api("POST", "/api/hermes/ask", {
        prompt: "Guard check",
        context: { activeView: "today" },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json() as { code?: string; detail?: string };
      expect(body.code).toBe("hermes_gateway_blocked");
      expect(body.detail).toBe(
        "The Hermes gateway URL must not contain credentials.",
      );
      expect(body.detail).not.toContain("gateway.example");
      expect(body.detail).not.toContain("user");
      expect(gatewayRequests.length).toBe(before);
    } finally {
      await disableGateway();
    }
  });

  it("maps operations [null] to a 502 bad response without proposing", async () => {
    await enableGateway();
    try {
      const res = await askGateway({
        reply: "Here you go.",
        proposalSummary: "Null op proposal",
        operations: [null],
      });
      expect(res.statusCode).toBe(502);
      expect((res.json() as { code?: string }).code).toBe(
        "hermes_bad_response",
      );
      expect(proposalCount("Null op proposal")).toBe(0);

      // The SSE twin reports the same failure as an error frame, not a
      // leaked 400 and not a done frame.
      stubGatewayPayload({
        reply: "Here you go.",
        proposalSummary: "Null op proposal",
        operations: [null],
      });
      const streamed = await api("POST", "/api/hermes/ask/stream", {
        prompt: "Gateway fallback check",
        context: { activeView: "today" },
      });
      expect(streamed.statusCode).toBe(200);
      const frames = sseFrames(streamed.body);
      expect(frames.some((frame) => frame.event === "done")).toBe(false);
      const error = frames.find((frame) => frame.event === "error");
      expect(error?.data).toMatchObject({
        status: 502,
        code: "hermes_bad_response",
      });
      expect(proposalCount("Null op proposal")).toBe(0);
    } finally {
      await disableGateway();
    }
  });

  it("rejects present-but-wrong-typed operations and proposalSummary with 502 hermes_bad_response", async () => {
    await enableGateway();
    try {
      const objectOps = await askGateway({
        reply: "Here you go.",
        proposalSummary: "Object ops proposal",
        operations: { kind: "create_item", title: "Should not land" },
      });
      expect(objectOps.statusCode).toBe(502);
      expect(objectOps.json()).toMatchObject({
        code: "hermes_bad_response",
        detail: "operations must be an array",
      });
      expect(proposalCount("Object ops proposal")).toBe(0);

      const numericSummary = await askGateway({
        reply: "Here you go.",
        proposalSummary: 42,
        operations: [
          { kind: "create_item", title: "Numeric summary task" },
        ],
      });
      expect(numericSummary.statusCode).toBe(502);
      expect(numericSummary.json()).toMatchObject({
        code: "hermes_bad_response",
        detail: "proposalSummary must be a string",
      });
      const taskCount = getDb()
        .prepare(
          "SELECT COUNT(*) AS n FROM tasks WHERE title = 'Numeric summary task' AND deleted_at IS NULL",
        )
        .get() as { n: number };
      expect(taskCount.n).toBe(0);
    } finally {
      await disableGateway();
    }
  });

  it("treats explicit-null operations as absent with a reply-only 200", async () => {
    await enableGateway();
    try {
      // Null is the common gateway absent-encoding, not a wrong type: a
      // reply-only 200 with no proposal, like the absent-field case below.
      const nullOps = await askGateway({
        reply: "Here you go.",
        proposalSummary: "Null operations proposal",
        operations: null,
      });
      expect(nullOps.statusCode).toBe(200);
      const nullOpsBody = nullOps.json() as {
        reply: string;
        proposal: unknown;
      };
      expect(nullOpsBody.reply).toBe("Here you go.");
      expect(nullOpsBody.proposal).toBeNull();
      expect(proposalCount("Null operations proposal")).toBe(0);

      const bothNull = await askGateway({
        reply: "Here you go.",
        proposalSummary: null,
        operations: null,
      });
      expect(bothNull.statusCode).toBe(200);
      const bothNullBody = bothNull.json() as {
        reply: string;
        proposal: unknown;
      };
      expect(bothNullBody.reply).toBe("Here you go.");
      expect(bothNullBody.proposal).toBeNull();
    } finally {
      await disableGateway();
    }
  });

  it("treats explicit-null proposalSummary as absent and still proposes valid operations", async () => {
    await enableGateway();
    try {
      const before = proposalCount("Hermes suggestion");
      const res = await askGateway({
        reply: "Here you go.",
        proposalSummary: null,
        operations: [
          { kind: "create_item", title: "Null summary task" },
        ],
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        reply: string;
        proposal: {
          operationCount?: number;
          summary?: string;
        } | null;
      };
      expect(body.reply).toBe("Here you go.");
      expect(body.proposal).not.toBeNull();
      expect(body.proposal?.operationCount).toBe(1);
      expect(body.proposal?.summary).toBe("Hermes suggestion");
      expect(proposalCount("Hermes suggestion")).toBe(before + 1);
    } finally {
      await disableGateway();
    }
  });

  it("rejects a whitespace-only reply with 502 hermes_bad_response, not a size error", async () => {
    await enableGateway();
    try {
      const res = await askGateway({
        reply: "   \n\t  ",
        proposalSummary: "Whitespace reply proposal",
        operations: [
          { kind: "create_item", title: "Whitespace reply task" },
        ],
      });
      expect(res.statusCode).toBe(502);
      const body = res.json() as { code?: string; detail?: string };
      expect(body.code).toBe("hermes_bad_response");
      expect(body.detail).toBe("reply is empty");
      expect(body.detail).not.toContain("maximum allowed size");
      expect(proposalCount("Whitespace reply proposal")).toBe(0);
    } finally {
      await disableGateway();
    }
  });

  it("rejects an 8001-char reply with 502 hermes_bad_response, not a size error", async () => {
    await enableGateway();
    try {
      const res = await askGateway({
        reply: "x".repeat(8001),
        proposalSummary: "Too-long reply proposal",
        operations: [
          { kind: "create_item", title: "Too-long reply task" },
        ],
      });
      expect(res.statusCode).toBe(502);
      const body = res.json() as { code?: string; detail?: string };
      expect(body.code).toBe("hermes_bad_response");
      expect(body.detail).toBe("reply exceeds maximum length");
      expect(body.detail).not.toContain("maximum allowed size");
      expect(proposalCount("Too-long reply proposal")).toBe(0);
    } finally {
      await disableGateway();
    }
  });

  it("keeps absent operations/proposalSummary reply-only with a 200", async () => {
    await enableGateway();
    try {
      const res = await askGateway({ reply: "Just a reply." });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { reply: string; proposal: unknown };
      expect(body.reply).toBe("Just a reply.");
      expect(body.proposal).toBeNull();
    } finally {
      await disableGateway();
    }
  });

  it("maps a malformed-JSON gateway body to 502 hermes_bad_response without proposing", async () => {
    await enableGateway();
    try {
      const proposalsBefore = proposalTotalCount();
      // Taxonomy: the gateway WAS reached and returned a fully-read,
      // within-cap body; its content is not JSON, so this is a malformed
      // response (`hermes_bad_response`), not a transport failure.
      stubGatewayRawBody("this is not json {{{");
      const res = await api("POST", "/api/hermes/ask", {
        prompt: "Gateway fallback check",
        context: { activeView: "today" },
      });
      expect(res.statusCode).toBe(502);
      expect(res.json()).toMatchObject({
        code: "hermes_bad_response",
        detail: "The Hermes gateway returned an unreadable response.",
      });

      stubGatewayRawBody("this is not json {{{");
      const streamed = await api("POST", "/api/hermes/ask/stream", {
        prompt: "Gateway fallback check",
        context: { activeView: "today" },
      });
      expect(streamed.statusCode).toBe(200);
      const frames = sseFrames(streamed.body);
      expect(frames.some((frame) => frame.event === "done")).toBe(false);
      const error = frames.find((frame) => frame.event === "error");
      expect(error?.data).toMatchObject({
        status: 502,
        code: "hermes_bad_response",
        detail: "The Hermes gateway returned an unreadable response.",
      });
      expect(proposalTotalCount()).toBe(proposalsBefore);
    } finally {
      await disableGateway();
    }
  });

  it("maps a malformed-JSON direct_llm envelope to 502 hermes_bad_response (adjacent mirror site)", async () => {
    // Adjacent site to the gateway parse above: same taxonomy (the model
    // endpoint was reached; its within-cap body content is not JSON).
    process.env["HERMES_LLM_API_KEY"] = "sk-test-key";
    await stepUp();
    const saved = await api("PATCH", "/api/settings", {
      hermesMode: "direct_llm",
      hermesApprovalPolicy: "always_review",
    });
    expect(saved.statusCode).toBe(200);
    try {
      const proposalsBefore = proposalTotalCount();
      stubDirectRawBody("this is not json {{{");
      const res = await api("POST", "/api/hermes/ask", {
        prompt: "Direct malformed check",
        context: { activeView: "today" },
      });
      expect(res.statusCode).toBe(502);
      expect(res.json()).toMatchObject({
        code: "hermes_bad_response",
        detail: "The model endpoint returned an unreadable response.",
      });
      expect(proposalTotalCount()).toBe(proposalsBefore);
    } finally {
      vi.unstubAllGlobals();
      delete process.env["HERMES_LLM_API_KEY"];
      await stepUp();
      await api("PATCH", "/api/settings", { hermesMode: "off" });
    }
  });

  it("includes a stalled gateway DNS lookup in the upstream timeout budget", async () => {
    process.env["HERMES_UPSTREAM_TIMEOUT_MS"] = "50";
    await enableGateway();
    const lookup = dnsPromises.lookup as unknown as {
      mockImplementationOnce: (fn: () => Promise<unknown>) => void;
    };
    lookup.mockImplementationOnce(() => new Promise(() => {}));
    const startedAt = Date.now();
    try {
      const res = await api("POST", "/api/hermes/ask", {
        prompt: "Stalled DNS check",
        context: { activeView: "today" },
      });
      expect(res.statusCode).toBe(502);
      expect(res.json()).toMatchObject({
        code: "hermes_upstream_error",
        detail: "The Hermes gateway timed out waiting for a response.",
      });
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    } finally {
      delete process.env["HERMES_UPSTREAM_TIMEOUT_MS"];
      await disableGateway();
    }
  });
});

describe("pinned gateway transport", () => {
  const stubUrl = () =>
    new URL(`http://gateway.example:${gatewayPort}/ask`);

  it("connects to the validated address under a fake hostname (pinned lookup)", async () => {
    stubGatewayPayload({ reply: "pinned" });
    gatewayRequests = [];
    const result = await postPinnedGateway({
      url: stubUrl(),
      address: "127.0.0.1",
      payload: JSON.stringify({ ping: true }),
    });
    expect(result.status).toBe(200);
    expect(JSON.parse(result.text)).toEqual({ reply: "pinned" });
    // The hostname only exists via DNS for the guard; the socket went to
    // the validated 127.0.0.1 stub while Host still names the gateway.
    expect(gatewayRequests).toHaveLength(1);
    expect(gatewayRequests[0]?.host).toContain("gateway.example");
    expect(JSON.parse(gatewayRequests[0]?.body ?? "{}")).toEqual({
      ping: true,
    });
  });

  it("rejects a 3xx gateway response instead of following it", async () => {
    gatewayResponder = (_req, res) => {
      res.writeHead(302, { location: "http://127.0.0.1:9/elsewhere" });
      res.end();
    };
    await expect(
      postPinnedGateway({
        url: stubUrl(),
        address: "127.0.0.1",
        payload: "{}",
      }),
    ).rejects.toMatchObject({
      status: 502,
      code: "hermes_upstream_error",
      message: "The Hermes gateway could not be reached.",
    });
  });

  it("aborts a hanging gateway when the signal fires", async () => {
    const controller = new AbortController();
    gatewayResponder = () => {
      // Never respond: abort once the request has reached the stub so only
      // the abort can end the exchange, without a wall-clock delay.
      controller.abort();
    };
    await expect(
      postPinnedGateway({
        url: stubUrl(),
        address: "127.0.0.1",
        payload: "{}",
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({
      status: 502,
      code: "hermes_upstream_error",
      message: "The Hermes gateway could not be reached.",
    });
  });

  it("words a budget-expiry abort as a timeout, distinct from a client abort", async () => {
    const controller = new AbortController();
    gatewayResponder = () => {
      // Never respond: abort once the request has reached the stub so only
      // the abort can end the exchange, without a wall-clock delay.
      controller.abort();
    };
    await expect(
      postPinnedGateway({
        url: stubUrl(),
        address: "127.0.0.1",
        payload: "{}",
        signal: controller.signal,
        // Same abort as the client-disconnect test above, but the upstream
        // budget expired: wording changes, taxonomy (502 /
        // hermes_upstream_error) does not.
        timedOut: () => true,
      }),
    ).rejects.toMatchObject({
      status: 502,
      code: "hermes_upstream_error",
      message: "The Hermes gateway timed out waiting for a response.",
    });
  });

  it("rejects an over-cap gateway body with the too-large error", async () => {
    stubGatewayRawBody("x".repeat(1024 * 1024 + 1));
    await expect(
      postPinnedGateway({
        url: stubUrl(),
        address: "127.0.0.1",
        payload: "{}",
      }),
    ).rejects.toMatchObject({
      status: 502,
      code: "hermes_upstream_error",
      message: expect.stringContaining("maximum allowed size"),
    });
  });

  it("maps a non-2xx gateway status to the HTTP status error", async () => {
    gatewayResponder = (_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("upstream down");
    };
    await expect(
      postPinnedGateway({
        url: stubUrl(),
        address: "127.0.0.1",
        payload: "{}",
      }),
    ).rejects.toMatchObject({
      status: 502,
      code: "hermes_upstream_error",
      message: "The Hermes gateway returned HTTP 500.",
    });
  });
});
