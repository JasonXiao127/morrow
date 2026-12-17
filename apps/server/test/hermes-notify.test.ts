/**
 * Hermes proposal push notifications (server side).
 *
 * Two layers:
 *  - Direct `notifyProposalCreated` tests on in-memory DBs with a fake
 *    push transport: payload shape/no-leak, deliveryId, topic coalescing,
 *    pending-count title, setting/quiet-hours gates, VAPID-off and
 *    no-subscription safety, recipient scoping, and the audit row.
 *  - Integration through the real app: MCP `morrow_propose_changes`
 *    (per-request hook), the pocket gateway (`/api/hermes/ask` +
 *    `/api/hermes/ask/stream` publish sites), plan-my-day silence, the
 *    `hermesNotifyProposals` settings gate, and per-user tenancy.
 *
 * Replay note: an idempotent MCP replay returns the stored result without
 * re-entering `proposeOperations`, so no second send happens at all. The
 * spec also allows a second transport send carrying the *same*
 * deterministic `proposal:<id>` deliveryId (the service worker dedupes
 * those); the integration assertion is therefore "no second distinct
 * deliveryId", which both behaviours satisfy.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, openDatabase, type MorrowDatabase } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import { readHermesSettings } from "../src/hermes.js";
import {
  notifyProposalCreated,
  setHermesNotifyDefaultsForTests,
} from "../src/hermesNotify.js";
import { buildMcpApp } from "../src/mcp.js";
import {
  batchBucket,
  pushTopic,
  type PushConfig,
  type PushTransport,
  type PushTransportRequest,
} from "../src/push.js";
import { validateSettingValue } from "../src/settingsGuards.js";

// The pocket gateway guard resolves gateway.example at send time; map it to
// the loopback stub server (same hermetic pattern as v11-features.test.ts).
vi.mock("node:dns/promises", () => ({
  default: {
    lookup: vi.fn(async (host: string) => [
      {
        address: host === "gateway.example" ? "127.0.0.1" : "93.184.216.34",
        family: 4,
      },
    ]),
  },
}));

const FIXED_NOW = new Date("2026-11-08T12:00:00.000Z");
const NOW_ISO = FIXED_NOW.toISOString();
const OWNER_ID = "01900000-0000-7000-8000-000000000101";
const MEMBER_ID = "01900000-0000-7000-8000-000000000102";
const OWNER_ENDPOINT_A = "https://fcm.googleapis.com/fcm/send/notify-owner-a";
const OWNER_ENDPOINT_B = "https://fcm.googleapis.com/fcm/send/notify-owner-b";
const MEMBER_ENDPOINT = "https://fcm.googleapis.com/fcm/send/notify-member";
const SECRET_SUMMARY = "SECRET-SUMMARY-DO-NOT-PUSH-XYZ";
const SECRET_TITLE = "SECRET-TITLE-DO-NOT-PUSH-XYZ";

const PUSH_CONFIG: PushConfig = {
  enabled: true,
  publicKey: "BPublicKeyForTestsOnly",
  privateKey: "PrivateKeyForTestsOnly",
  subject: "mailto:test@example.com",
};
const VAPID_OFF_CONFIG: PushConfig = {
  enabled: false,
  publicKey: null,
  privateKey: null,
  subject: "mailto:test@example.com",
};

function recordingTransport(): {
  transport: PushTransport;
  calls: PushTransportRequest[];
} {
  const calls: PushTransportRequest[] = [];
  return {
    calls,
    transport: {
      async send(request) {
        calls.push({ ...request });
        return { statusCode: 201 };
      },
    },
  };
}

function payloadOf(call: PushTransportRequest): Record<string, unknown> {
  return JSON.parse(call.payload) as Record<string, unknown>;
}

function deliveryIdOf(call: PushTransportRequest): string {
  return String(payloadOf(call)["deliveryId"] ?? "");
}

// ---------------------------------------------------------------------------
// Direct helper tests (in-memory DBs)
// ---------------------------------------------------------------------------

function memDb(): MorrowDatabase {
  const database = openDatabase({ path: ":memory:" });
  const db = database.sqlite;
  const addUser = (
    id: string,
    username: string,
    role: "owner" | "member",
    timezone = "UTC",
  ) =>
    db
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, timezone, created_at, updated_at)
         VALUES (?, ?, 'not-a-real-hash', ?, ?, ?, ?)`,
      )
      .run(id, username, role, timezone, NOW_ISO, NOW_ISO);
  addUser(OWNER_ID, "owner", "owner");
  addUser(MEMBER_ID, "member", "member");
  return database;
}

function addSub(
  database: MorrowDatabase,
  id: string,
  userId: string,
  endpoint: string,
): void {
  database.sqlite
    .prepare(
      `INSERT INTO push_subscriptions
         (id, user_id, endpoint, endpoint_hash, p256dh, auth, enabled,
          fail_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'p256dh-test', 'auth-test', 1, 0, ?, ?)`,
    )
    .run(id, userId, endpoint, `hash-${id}`, NOW_ISO, NOW_ISO);
}

function addProposal(
  database: MorrowDatabase,
  id: string,
  userId: string,
  status: string,
): void {
  database.sqlite
    .prepare(
      `INSERT INTO proposals
         (id, user_id, conversation_id, summary, operations_json, base_rev,
          payload_hash, expires_at, status, applied_rev, applied_activity_id,
          rev, created_at, updated_at, deleted_at)
       VALUES (?, ?, NULL, ?, ?, NULL, 'hash-test', '2026-11-09T12:00:00.000Z',
               ?, NULL, NULL, 1, ?, ?, NULL)`,
    )
    .run(
      id,
      userId,
      SECRET_SUMMARY,
      JSON.stringify([
        { kind: "create_task", title: SECRET_TITLE },
      ]),
      status,
      NOW_ISO,
      NOW_ISO,
    );
}

function setSettingRow(
  db: MorrowDatabase["sqlite"],
  key: string,
  value: unknown,
): void {
  db.prepare(
    `INSERT INTO settings (key, value, rev, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value,
       rev = settings.rev + 1, updated_at = excluded.updated_at, deleted_at = NULL`,
  ).run(key, JSON.stringify(value), NOW_ISO);
}

describe("notifyProposalCreated (direct)", () => {
  it("sends one content-free payload per subscription with deterministic deliveryId and coalescing topic", async () => {
    const database = memDb();
    try {
      const db = database.sqlite;
      addSub(database, "sub-owner-a", OWNER_ID, OWNER_ENDPOINT_A);
      addSub(database, "sub-owner-b", OWNER_ID, OWNER_ENDPOINT_B);
      addProposal(database, "proposal-1", OWNER_ID, "pending");
      const { transport, calls } = recordingTransport();

      const result = await notifyProposalCreated(db, "proposal-1", {
        now: FIXED_NOW,
        transport,
        config: PUSH_CONFIG,
      });

      expect(result).toMatchObject({
        sent: 2,
        failed: 0,
        disabled: 0,
        skipped: false,
      });
      expect(calls.map((c) => c.subscription.endpoint).sort()).toEqual([
        OWNER_ENDPOINT_A,
        OWNER_ENDPOINT_B,
      ]);
      const expectedTopic = pushTopic(
        "proposal",
        OWNER_ID,
        batchBucket(FIXED_NOW),
      );
      for (const call of calls) {
        expect(call.topic).toBe(expectedTopic);
        expect(call.ttl).toBe(86_400);
        expect(call.urgency).toBe("normal");
        expect(call.payload).not.toContain(SECRET_SUMMARY);
        expect(call.payload).not.toContain(SECRET_TITLE);
        const payload = payloadOf(call);
        expect(payload["kind"]).toBe("proposal");
        expect(payload["title"]).toBe("Hermes proposal waiting");
        expect(payload["body"]).toBe("Tap to review in Morrow.");
        expect(payload["url"]).toBe("/today?review=proposal-1");
        expect(payload["taskId"]).toBeNull();
        expect(payload["deliveryId"]).toBe("proposal:proposal-1");
        expect(payload["tag"]).toBe(expectedTopic);
        expect(payload).not.toHaveProperty("taskRev");
      }

      const activity = db
        .prepare(
          `SELECT entity_type, action, after_json, summary FROM activity
            WHERE action = 'proposal.notified' AND entity_id = 'proposal-1'`,
        )
        .get() as
        | { entity_type: string; after_json: string; summary: string }
        | undefined;
      expect(activity?.entity_type).toBe("proposal");
      expect(JSON.parse(activity!.after_json)).toEqual({
        sent: 2,
        failed: 0,
        disabled: 0,
      });
      expect(activity!.summary).not.toContain(SECRET_SUMMARY);
      expect(activity!.after_json).not.toContain(SECRET_TITLE);
    } finally {
      database.close();
    }
  });

  it("title carries the pending count and same-bucket sends share a topic", async () => {
    const database = memDb();
    try {
      const db = database.sqlite;
      addSub(database, "sub-owner-a", OWNER_ID, OWNER_ENDPOINT_A);
      addProposal(database, "proposal-a", OWNER_ID, "pending");
      addProposal(database, "proposal-b", OWNER_ID, "pending");
      const { transport, calls } = recordingTransport();

      await notifyProposalCreated(db, "proposal-a", {
        now: FIXED_NOW,
        transport,
        config: PUSH_CONFIG,
      });
      await notifyProposalCreated(db, "proposal-b", {
        now: FIXED_NOW,
        transport,
        config: PUSH_CONFIG,
      });
      expect(calls).toHaveLength(2);
      expect(payloadOf(calls[0]!)["title"]).toBe(
        "2 Hermes proposals waiting",
      );
      expect(calls[1]!.topic).toBe(calls[0]!.topic);
      expect(deliveryIdOf(calls[0]!)).not.toBe(deliveryIdOf(calls[1]!));

      // A later 15-minute bucket gets a different topic.
      await notifyProposalCreated(db, "proposal-a", {
        now: new Date("2026-11-08T12:16:00.000Z"),
        transport,
        config: PUSH_CONFIG,
      });
      expect(calls).toHaveLength(3);
      expect(calls[2]!.topic).not.toBe(calls[0]!.topic);
      expect(deliveryIdOf(calls[2]!)).toBe(deliveryIdOf(calls[0]!));
    } finally {
      database.close();
    }
  });

  it("is silent for applied proposals and unknown ids", async () => {
    const database = memDb();
    try {
      const db = database.sqlite;
      addSub(database, "sub-owner-a", OWNER_ID, OWNER_ENDPOINT_A);
      addProposal(database, "proposal-applied", OWNER_ID, "applied");
      const { transport, calls } = recordingTransport();

      const applied = await notifyProposalCreated(db, "proposal-applied", {
        now: FIXED_NOW,
        transport,
        config: PUSH_CONFIG,
      });
      expect(applied.skippedReason).toBe("not_pending");
      const missing = await notifyProposalCreated(db, "proposal-nope", {
        now: FIXED_NOW,
        transport,
        config: PUSH_CONFIG,
      });
      expect(missing.skippedReason).toBe("proposal_not_found");
      expect(calls).toHaveLength(0);
    } finally {
      database.close();
    }
  });

  it("setting defaults on (absent) and explicit false disables; guard is boolean-only", async () => {
    const database = memDb();
    try {
      const db = database.sqlite;
      addSub(database, "sub-owner-a", OWNER_ID, OWNER_ENDPOINT_A);
      addProposal(database, "proposal-1", OWNER_ID, "pending");
      const { transport, calls } = recordingTransport();

      expect(readHermesSettings(db).hermesNotifyProposals).toBe(true);
      setSettingRow(db, "hermesNotifyProposals", false);
      expect(readHermesSettings(db).hermesNotifyProposals).toBe(false);
      const result = await notifyProposalCreated(db, "proposal-1", {
        now: FIXED_NOW,
        transport,
        config: PUSH_CONFIG,
      });
      expect(result.skippedReason).toBe("notifications_disabled");
      expect(calls).toHaveLength(0);

      expect(validateSettingValue("hermesNotifyProposals", true)).toBeNull();
      expect(validateSettingValue("hermesNotifyProposals", false)).toBeNull();
      expect(validateSettingValue("hermesNotifyProposals", "yes")).toContain(
        "boolean",
      );
      expect(validateSettingValue("hermesNotifyProposals", 1)).toContain(
        "boolean",
      );
    } finally {
      database.close();
    }
  });

  it("quiet hours (recipient timezone, no bypass) drop the push", async () => {
    const database = memDb();
    try {
      const db = database.sqlite;
      addSub(database, "sub-owner-a", OWNER_ID, OWNER_ENDPOINT_A);
      addProposal(database, "proposal-1", OWNER_ID, "pending");
      setSettingRow(db, "quietHours", {
        enabled: true,
        start: "11:00",
        end: "13:00",
      });
      const { transport, calls } = recordingTransport();
      const result = await notifyProposalCreated(db, "proposal-1", {
        now: FIXED_NOW,
        transport,
        config: PUSH_CONFIG,
      });
      expect(result.skippedReason).toBe("quiet_hours");
      expect(calls).toHaveLength(0);
    } finally {
      database.close();
    }

    // Same window expressed in the recipient's zone: 12:00Z is 07:00 in
    // America/New_York (EST), inside 06:00–08:00 local but outside it in UTC.
    const nyDb = memDb();
    try {
      const db = nyDb.sqlite;
      db.prepare("UPDATE users SET timezone = 'America/New_York' WHERE id = ?")
        .run(OWNER_ID);
      addSub(nyDb, "sub-owner-a", OWNER_ID, OWNER_ENDPOINT_A);
      addProposal(nyDb, "proposal-1", OWNER_ID, "pending");
      setSettingRow(db, "quietHours", {
        enabled: true,
        start: "06:00",
        end: "08:00",
      });
      const { transport, calls } = recordingTransport();
      const result = await notifyProposalCreated(db, "proposal-1", {
        now: FIXED_NOW,
        transport,
        config: PUSH_CONFIG,
      });
      expect(result.skippedReason).toBe("quiet_hours");
      expect(calls).toHaveLength(0);
    } finally {
      nyDb.close();
    }
  });

  it("VAPID off and no subscriptions never throw and never touch the transport", async () => {
    const database = memDb();
    try {
      const db = database.sqlite;
      addSub(database, "sub-owner-a", OWNER_ID, OWNER_ENDPOINT_A);
      addProposal(database, "proposal-1", OWNER_ID, "pending");
      const { transport, calls } = recordingTransport();

      const vapidOff = await notifyProposalCreated(db, "proposal-1", {
        now: FIXED_NOW,
        transport,
        config: VAPID_OFF_CONFIG,
      });
      expect(vapidOff).toMatchObject({ sent: 0, skipped: true });
      expect(calls).toHaveLength(0);

      const noSubDb = memDb();
      try {
        addProposal(noSubDb, "proposal-1", OWNER_ID, "pending");
        const noSubs = await notifyProposalCreated(
          noSubDb.sqlite,
          "proposal-1",
          { now: FIXED_NOW, transport, config: PUSH_CONFIG },
        );
        expect(noSubs).toMatchObject({ sent: 0, skipped: true });
        expect(calls).toHaveLength(0);
      } finally {
        noSubDb.close();
      }
    } finally {
      database.close();
    }
  });

  it("only the proposal owner's subscriptions receive the push (per-user)", async () => {
    const database = memDb();
    try {
      const db = database.sqlite;
      addSub(database, "sub-owner-a", OWNER_ID, OWNER_ENDPOINT_A);
      addSub(database, "sub-member", MEMBER_ID, MEMBER_ENDPOINT);
      addProposal(database, "proposal-member", MEMBER_ID, "pending");
      const { transport, calls } = recordingTransport();

      const result = await notifyProposalCreated(db, "proposal-member", {
        now: FIXED_NOW,
        transport,
        config: PUSH_CONFIG,
      });
      expect(result.sent).toBe(1);
      expect(calls.map((c) => c.subscription.endpoint)).toEqual([
        MEMBER_ENDPOINT,
      ]);
    } finally {
      database.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Integration through the real app + MCP listener + pocket gateway
// ---------------------------------------------------------------------------

const OWNER_PASSWORD = "owner-hermes-notify-password-01";
const MEMBER_PASSWORD = "member-hermes-notify-password-01";
const SETUP_TOKEN = "test-setup-token-hermes-notify-01";

let dir = "";
let app: FastifyInstance;
let mcp: FastifyInstance;
let baseUrl = "";
let ownerCookie = "";
let memberCookie = "";
let ownerId = "";
let memberId = "";
let ownerToken = "";
let memberToken = "";
const savedEnv: Record<string, string | undefined> = {};
const steppedUpCookies = new Set<string>();

const pushCalls: PushTransportRequest[] = [];
const fakeTransport: PushTransport = {
  async send(request) {
    pushCalls.push({ ...request });
    return { statusCode: 201 };
  },
};

function callsForProposal(proposalId: string): PushTransportRequest[] {
  return pushCalls.filter(
    (call) => deliveryIdOf(call) === `proposal:${proposalId}`,
  );
}

async function flushNotifications(): Promise<void> {
  // With the injected fake transport every notification step settles through
  // promises/microtasks; one event-loop turn drains that whole chain without
  // guessing a wall-clock delay.
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  expect(first).toBeTruthy();
  return String(first).split(";")[0] as string;
}

async function api(
  method: string,
  url: string,
  opts: {
    cookie?: string;
    payload?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  return app.inject({
    method: method as "GET",
    url,
    headers: { cookie: opts.cookie ?? ownerCookie, ...(opts.headers ?? {}) },
    payload: opts.payload,
  });
}

async function stepUp(cookie: string, password: string): Promise<void> {
  if (steppedUpCookies.has(cookie)) return;
  const res = await api("POST", "/api/auth/password", {
    cookie,
    payload: { password },
  });
  expect(res.statusCode).toBe(200);
  steppedUpCookies.add(cookie);
}

function clearStepUp(): void {
  getDb().prepare("UPDATE sessions SET step_up_at = NULL").run();
  steppedUpCookies.delete(ownerCookie);
}

async function mintToken(cookie: string, password: string): Promise<string> {
  await stepUp(cookie, password);
  const res = await api("POST", "/api/mcp/tokens/rotate", { cookie });
  expect(res.statusCode).toBe(200);
  return (res.json() as { token: string }).token;
}

function setSettingRowLive(key: string, value: unknown): void {
  getDb()
    .prepare(
      `INSERT INTO settings (key, value, rev, updated_at) VALUES (?, ?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value,
         rev = settings.rev + 1, updated_at = excluded.updated_at, deleted_at = NULL`,
    )
    .run(key, JSON.stringify(value), new Date().toISOString());
}

function deleteSettingRowLive(key: string): void {
  getDb().prepare("DELETE FROM settings WHERE key = ?").run(key);
}

function addLiveSubscription(
  id: string,
  userId: string,
  endpoint: string,
): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO push_subscriptions
         (id, user_id, endpoint, endpoint_hash, p256dh, auth, enabled,
          fail_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'p256dh-test', 'auth-test', 1, 0, ?, ?)`,
    )
    .run(id, userId, endpoint, `hash-${id}`, now, now);
}

function parseMcpBody(body: string): unknown {
  if (body.trim().startsWith("{")) return JSON.parse(body) as unknown;
  const data = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("");
  return JSON.parse(data) as unknown;
}

async function mcpCall(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; text: string }> {
  const response = await mcp.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      host: "app:3001",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
  });
  expect(response.statusCode).toBe(200);
  const parsed = parseMcpBody(response.body) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
  };
  return {
    isError: parsed.result?.isError,
    text: parsed.result?.content?.[0]?.text ?? "",
  };
}

function proposalIdFromMcpText(text: string): string {
  const match = /"proposalId"\s*:\s*"([^"]+)"/.exec(text);
  expect(match?.[1]).toBeTruthy();
  return match![1]!;
}

// --- Loopback stub gateway (pocket) ----------------------------------------

let gatewayServer: http.Server;
let gatewayPort = 0;
let gatewayResponder: (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => void = (_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ reply: "ok" }));
};

function stubGatewayPayload(payload: unknown): void {
  gatewayResponder = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  };
}

async function enableGateway(): Promise<void> {
  process.env["HERMES_GATEWAY_ALLOW_HTTP"] = "1";
  process.env["HERMES_GATEWAY_ALLOW_PRIVATE"] = "1";
  await stepUp(ownerCookie, OWNER_PASSWORD);
  const saved = await api("PATCH", "/api/settings", {
    payload: {
      hermesMode: "hermes_gateway",
      hermesGatewayUrl: `http://gateway.example:${gatewayPort}/ask`,
      hermesApprovalPolicy: "always_review",
    },
  });
  expect(saved.statusCode).toBe(200);
}

function postSseStream(payload: unknown) {
  let buffer = "";
  let responseRaw: http.IncomingMessage | null = null;
  const waiters = new Set<() => void>();
  const notify = () => {
    for (const waiter of [...waiters]) waiter();
  };
  let resolveEnded = (): void => {};
  const ended = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });
  const request = http.request(`${baseUrl}/api/hermes/ask/stream`, {
    method: "POST",
    headers: {
      cookie: ownerCookie,
      "content-type": "application/json",
      accept: "text/event-stream",
    },
  });
  void new Promise<http.IncomingMessage>((resolve, reject) => {
    request.once("response", (res) => {
      responseRaw = res;
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        notify();
      });
      res.once("end", resolveEnded);
      res.once("close", resolveEnded);
      res.on("error", () => {});
      resolve(res);
    });
    request.once("error", (error) => {
      if (buffer.length === 0) reject(error);
    });
  });
  request.end(JSON.stringify(payload));
  const waitFor = (needle: string, timeoutMs = 5_000): Promise<string> => {
    if (buffer.includes(needle)) return Promise.resolve(buffer);
    return new Promise<string>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const check = () => {
        if (!buffer.includes(needle)) return;
        if (timer !== undefined) clearTimeout(timer);
        waiters.delete(check);
        resolve(buffer);
      };
      timer = setTimeout(() => {
        waiters.delete(check);
        reject(
          new Error(
            `stream did not receive ${needle}; got ${buffer.slice(0, 400)}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      waiters.add(check);
    });
  };
  return {
    ended,
    text: () => buffer,
    waitFor,
    destroy: () => {
      responseRaw?.destroy();
      request.destroy();
    },
  };
}

beforeAll(async () => {
  for (const key of [
    "DATABASE_PATH",
    "SETUP_TOKEN",
    "APP_URL",
    "SECRETS_DIR",
    "BACKUP_DIR",
    "REMINDERS_MCP_TOKEN",
    "MCP_ENABLED",
    "MCP_TENANCY",
    "HERMES_GATEWAY_ALLOW_HTTP",
    "HERMES_GATEWAY_ALLOW_PRIVATE",
    "HERMES_LLM_API_KEY",
    "OPENAI_API_KEY",
  ]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-hermes-notify-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["BACKUP_DIR"] = path.join(dir, "backups");
  process.env["MCP_TENANCY"] = "per_user";
  delete process.env["REMINDERS_MCP_TOKEN"];
  delete process.env["MCP_ENABLED"];
  delete process.env["HERMES_LLM_API_KEY"];
  delete process.env["OPENAI_API_KEY"];
  fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
  resetConfigCache();
  closeDb();

  // Pocket routes are registered by buildApp without a DI seam, so tests
  // inject the fake transport through the helper's defaults hook; the MCP
  // listener below uses its explicit per-app option instead.
  setHermesNotifyDefaultsForTests({
    transport: fakeTransport,
    config: PUSH_CONFIG,
    now: FIXED_NOW,
  });

  app = await buildApp();
  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: OWNER_PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  ownerCookie = cookieOf(setup);
  ownerId = (setup.json() as { user: { id: string } }).user.id;

  await stepUp(ownerCookie, OWNER_PASSWORD);
  const member = await api("POST", "/api/users", {
    payload: { username: "member", password: MEMBER_PASSWORD },
  });
  expect(member.statusCode).toBe(201);
  memberId = (member.json() as { user: { id: string } }).user.id;
  const login = await app.inject({
    method: "POST",
    url: "/api/login",
    payload: { username: "member", password: MEMBER_PASSWORD },
  });
  expect(login.statusCode).toBe(200);
  memberCookie = cookieOf(login);

  addLiveSubscription("notify-sub-owner-a", ownerId, OWNER_ENDPOINT_A);
  addLiveSubscription("notify-sub-owner-b", ownerId, OWNER_ENDPOINT_B);
  addLiveSubscription("notify-sub-member", memberId, MEMBER_ENDPOINT);

  ownerToken = await mintToken(ownerCookie, OWNER_PASSWORD);
  memberToken = await mintToken(memberCookie, MEMBER_PASSWORD);

  mcp = await buildMcpApp({
    db: getDb(),
    bootstrapEnvToken: false,
    hermesNotifyOptions: {
      transport: fakeTransport,
      config: PUSH_CONFIG,
      now: FIXED_NOW,
    },
  });

  gatewayServer = http.createServer((req, res) => {
    res.on("error", () => {});
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => gatewayResponder(req, res));
  });
  await new Promise<void>((resolve) => {
    gatewayServer.listen(0, "127.0.0.1", () => {
      const address = gatewayServer.address();
      gatewayPort =
        address && typeof address === "object" ? address.port : 0;
      resolve();
    });
  });
  baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
});

afterAll(async () => {
  setHermesNotifyDefaultsForTests(null);
  await mcp?.close();
  await app?.close();
  gatewayServer?.closeAllConnections?.();
  await new Promise<void>((resolve) =>
    gatewayServer ? gatewayServer.close(() => resolve()) : resolve(),
  );
  closeDb();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("hermes proposal notifications (integration)", () => {
  it("hermesNotifyProposals: absent=true is a no-op, changing it needs step-up", async () => {
    const getSettings = async () =>
      (await api("GET", "/api/settings")).json() as {
        settings: Record<string, unknown>;
      };

    // Fresh install: no row exists, effective value is the default `true`.
    expect((await getSettings()).settings["hermesNotifyProposals"]).toBeUndefined();
    clearStepUp();
    const noop = await api("PATCH", "/api/settings", {
      payload: { hermesNotifyProposals: true },
    });
    expect(noop.statusCode).toBe(200);

    clearStepUp();
    const denied = await api("PATCH", "/api/settings", {
      payload: { hermesNotifyProposals: false, theme: "dark" },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe("step_up_required");
    const afterDenied = (await getSettings()).settings;
    expect(afterDenied["hermesNotifyProposals"]).toBe(true);
    expect(afterDenied["theme"]).toBeUndefined();

    await stepUp(ownerCookie, OWNER_PASSWORD);
    const allowed = await api("PATCH", "/api/settings", {
      payload: { hermesNotifyProposals: false },
    });
    expect(allowed.statusCode).toBe(200);
    expect((await getSettings()).settings["hermesNotifyProposals"]).toBe(
      false,
    );

    const invalid = await api("PATCH", "/api/settings", {
      payload: { hermesNotifyProposals: "yes" },
    });
    expect(invalid.statusCode).toBe(400);

    // Restore the absent/default-on state for the tests below.
    deleteSettingRowLive("hermesNotifyProposals");
    expect((await getSettings()).settings["hermesNotifyProposals"]).toBeUndefined();
  });

  it("MCP pending proposal pushes once per subscription, content-free", async () => {
    const before = pushCalls.length;
    const proposed = await mcpCall(ownerToken, "morrow_propose_changes", {
      summary: SECRET_SUMMARY,
      operations: [{ kind: "create_item", title: SECRET_TITLE }],
    });
    expect(proposed.isError).toBeFalsy();
    const proposalId = proposalIdFromMcpText(proposed.text);
    await vi.waitFor(
      () => {
        expect(callsForProposal(proposalId)).toHaveLength(2);
      },
      { timeout: 5_000 },
    );
    expect(pushCalls.length).toBe(before + 2);
    const calls = callsForProposal(proposalId);
    expect(calls.map((c) => c.subscription.endpoint).sort()).toEqual([
      OWNER_ENDPOINT_A,
      OWNER_ENDPOINT_B,
    ]);
    for (const call of calls) {
      expect(call.payload).not.toContain(SECRET_SUMMARY);
      expect(call.payload).not.toContain(SECRET_TITLE);
      const payload = payloadOf(call);
      expect(payload["kind"]).toBe("proposal");
      expect(payload["title"]).toBe("Hermes proposal waiting");
      expect(payload["url"]).toBe(`/today?review=${proposalId}`);
      expect(payload["deliveryId"]).toBe(`proposal:${proposalId}`);
      expect(payload["tag"]).toBe(call.topic);
    }
  });

  it("same-bucket MCP proposals coalesce on topic; clientRequestId replay adds no distinct deliveryId", async () => {
    const args = {
      summary: "Coalesce A",
      operations: [{ kind: "create_item", title: "Coalesce A item" }],
      clientRequestId: "notify-coalesce-a",
    };
    const first = await mcpCall(ownerToken, "morrow_propose_changes", args);
    const idA = proposalIdFromMcpText(first.text);
    await vi.waitFor(
      () => expect(callsForProposal(idA)).toHaveLength(2),
      { timeout: 5_000 },
    );

    const second = await mcpCall(ownerToken, "morrow_propose_changes", {
      summary: "Coalesce B",
      operations: [{ kind: "create_item", title: "Coalesce B item" }],
    });
    const idB = proposalIdFromMcpText(second.text);
    await vi.waitFor(
      () => expect(callsForProposal(idB)).toHaveLength(2),
      { timeout: 5_000 },
    );
    expect(callsForProposal(idB)[0]!.topic).toBe(
      callsForProposal(idA)[0]!.topic,
    );
    expect(payloadOf(callsForProposal(idB)[0]!)["title"]).toMatch(
      /^\d+ Hermes proposals waiting$/,
    );

    // Idempotent replay: same proposalId back, and no second distinct
    // deliveryId (this implementation sends nothing at all on replay; a
    // same-deliveryId resend would also satisfy the service-worker dedupe).
    const replay = await mcpCall(ownerToken, "morrow_propose_changes", args);
    expect(proposalIdFromMcpText(replay.text)).toBe(idA);
    await flushNotifications();
    expect(callsForProposal(idA)).toHaveLength(2);
    const distinct = new Set(pushCalls.map(deliveryIdOf));
    expect([...distinct].filter((d) => d === `proposal:${idA}`)).toHaveLength(1);
  });

  it("auto-applied MCP proposal stays silent", async () => {
    setSettingRowLive("hermesApprovalPolicy", "auto_apply_simple_adds");
    try {
      const proposed = await mcpCall(ownerToken, "morrow_propose_changes", {
        summary: "Auto apply me",
        operations: [{ kind: "create_item", title: "Auto applied item" }],
      });
      expect(proposed.isError).toBeFalsy();
      expect(proposed.text).toContain('"status": "applied"');
      const proposalId = proposalIdFromMcpText(proposed.text);
      await flushNotifications();
      expect(callsForProposal(proposalId)).toHaveLength(0);
    } finally {
      deleteSettingRowLive("hermesApprovalPolicy");
    }
  });

  it("toggle off (stored false) silences MCP notifications", async () => {
    setSettingRowLive("hermesNotifyProposals", false);
    try {
      const proposed = await mcpCall(ownerToken, "morrow_propose_changes", {
        summary: "Toggle off proposal",
        operations: [{ kind: "create_item", title: "Toggle off item" }],
      });
      const proposalId = proposalIdFromMcpText(proposed.text);
      await flushNotifications();
      expect(callsForProposal(proposalId)).toHaveLength(0);
    } finally {
      deleteSettingRowLive("hermesNotifyProposals");
    }
  });

  it("quiet hours silence MCP notifications", async () => {
    setSettingRowLive("quietHours", {
      enabled: true,
      start: "11:00",
      end: "13:00",
    });
    try {
      const proposed = await mcpCall(ownerToken, "morrow_propose_changes", {
        summary: "Quiet hours proposal",
        operations: [{ kind: "create_item", title: "Quiet hours item" }],
      });
      const proposalId = proposalIdFromMcpText(proposed.text);
      await flushNotifications();
      expect(callsForProposal(proposalId)).toHaveLength(0);
    } finally {
      deleteSettingRowLive("quietHours");
    }
  });

  it("per-user member proposal reaches only the member's subscriptions", async () => {
    const proposed = await mcpCall(memberToken, "morrow_propose_changes", {
      summary: "Member proposal",
      operations: [{ kind: "create_item", title: "Member item" }],
    });
    expect(proposed.isError).toBeFalsy();
    const proposalId = proposalIdFromMcpText(proposed.text);
    await vi.waitFor(
      () => expect(callsForProposal(proposalId)).toHaveLength(1),
      { timeout: 5_000 },
    );
    expect(callsForProposal(proposalId)[0]!.subscription.endpoint).toBe(
      MEMBER_ENDPOINT,
    );
  });

  it("plan-my-day creates a proposal but never notifies", async () => {
    const created = await api("POST", "/api/tasks", {
      payload: { id: newId(), title: "Plan-my-day unscheduled item" },
    });
    expect(created.statusCode).toBe(201);
    const planned = await api("POST", "/api/assistant/plan-my-day", {
      payload: { timezone: "UTC" },
    });
    expect(planned.statusCode).toBe(200);
    const body = planned.json() as {
      proposal: { id: string; status: string } | null;
    };
    expect(body.proposal?.status).toBe("pending");
    await flushNotifications();
    expect(callsForProposal(body.proposal!.id)).toHaveLength(0);
  });

  it("pocket gateway proposal (stub gateway) is notified; reply-only stays silent", async () => {
    await enableGateway();
    stubGatewayPayload({
      reply: "I prepared a change for you.",
      proposalSummary: SECRET_SUMMARY,
      operations: [{ kind: "create_item", title: SECRET_TITLE }],
    });
    const asked = await api("POST", "/api/hermes/ask", {
      payload: { prompt: "add the secret thing" },
    });
    expect(asked.statusCode).toBe(200);
    const askedBody = asked.json() as {
      proposal: { proposalId?: string; id?: string } | null;
    };
    const proposalId = askedBody.proposal?.proposalId ?? askedBody.proposal?.id;
    expect(proposalId).toBeTruthy();
    await vi.waitFor(
      () => expect(callsForProposal(proposalId!)).toHaveLength(2),
      { timeout: 5_000 },
    );
    for (const call of callsForProposal(proposalId!)) {
      expect(call.payload).not.toContain(SECRET_SUMMARY);
      expect(call.payload).not.toContain(SECRET_TITLE);
      expect(payloadOf(call)["deliveryId"]).toBe(`proposal:${proposalId}`);
      expect(payloadOf(call)["url"]).toBe(`/today?review=${proposalId}`);
    }

    const before = pushCalls.length;
    stubGatewayPayload({ reply: "Just chatting, no changes." });
    const replyOnly = await api("POST", "/api/hermes/ask", {
      payload: { prompt: "hello" },
    });
    expect(replyOnly.statusCode).toBe(200);
    expect((replyOnly.json() as { proposal: unknown }).proposal).toBeNull();
    await flushNotifications();
    expect(pushCalls.length).toBe(before);
  });

  it("pocket stream (/ask/stream) proposal is notified at its publish site", async () => {
    stubGatewayPayload({
      reply: "Streamed proposal ready.",
      proposalSummary: "Stream summary",
      operations: [{ kind: "create_item", title: "Stream item" }],
    });
    const stream = postSseStream({ prompt: "add a streamed item" });
    try {
      const text = await stream.waitFor("event: done");
      expect(text).toContain("proposal");
      await stream.ended;
    } finally {
      stream.destroy();
    }
    await vi.waitFor(
      () => {
        const done = stream.text();
        const match = /"proposalId"\s*:\s*"([^"]+)"/.exec(done);
        expect(match?.[1]).toBeTruthy();
        expect(callsForProposal(match![1]!)).toHaveLength(2);
      },
      { timeout: 5_000 },
    );
  });
});
