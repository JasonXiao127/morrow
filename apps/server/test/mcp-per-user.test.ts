/**
 * ADR-06 per-user tenancy (opt-in).
 *
 * The shipped default stays owner-only (ADR-01); `MCP_TENANCY=per_user` lets a
 * member mint a bearer and act as themselves. These tests drive the real app
 * and the real MCP listener so the isolation is proven at both surfaces.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { buildApp } from "../src/index.js";
import { buildMcpApp, mcpTenancyMode } from "../src/mcp.js";
import { activityVisibleTo } from "../src/sse.js";
import { resetConfigCache } from "../src/config.js";

const OWNER_PASSWORD = "owner-password-per-user-tenancy-01";
const MEMBER_PASSWORD = "member-password-per-user-tenancy-01";
const SETUP_TOKEN = "test-setup-token-per-user-01";

let dir = "";
let app: FastifyInstance;
let mcp: FastifyInstance;
let ownerCookie = "";
let memberCookie = "";
let ownerId = "";
let memberId = "";
const savedEnv: Record<string, string | undefined> = {};

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  expect(first).toBeTruthy();
  return String(first).split(";")[0] as string;
}

async function api(
  method: string,
  url: string,
  opts: { cookie?: string; payload?: unknown } = {},
) {
  return app.inject({
    method: method as "GET",
    url,
    headers: { cookie: opts.cookie ?? ownerCookie },
    payload: opts.payload,
  });
}

const steppedUpCookies = new Set<string>();

async function stepUp(cookie: string, password: string): Promise<void> {
  // The test drives many owner/member actions in one file; repeated step-up
  // posts eventually hit the login bucket even though the session is already
  // elevated. One verified step-up per cookie is enough for the suite.
  if (steppedUpCookies.has(cookie)) return;
  const res = await api("POST", "/api/auth/password", {
    cookie,
    payload: { password },
  });
  expect(res.statusCode).toBe(200);
  steppedUpCookies.add(cookie);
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

async function mcpStatus(token: string): Promise<number> {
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
      params: { name: "morrow_get_workspace", arguments: {} },
    },
  });
  return response.statusCode;
}

async function mintToken(cookie: string, password: string): Promise<string> {
  await stepUp(cookie, password);
  const res = await api("POST", "/api/mcp/tokens/rotate", { cookie });
  expect(res.statusCode).toBe(200);
  return (res.json() as { token: string }).token;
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
  ]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-per-user-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["BACKUP_DIR"] = path.join(dir, "backups");
  process.env["MCP_TENANCY"] = "per_user";
  delete process.env["REMINDERS_MCP_TOKEN"];
  delete process.env["MCP_ENABLED"];
  fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
  resetConfigCache();
  closeDb();
  app = await buildApp();

  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: {
      token: SETUP_TOKEN,
      password: OWNER_PASSWORD,
      timezone: "UTC",
    },
  });
  expect(setup.statusCode).toBe(201);
  ownerCookie = cookieOf(setup);
  ownerId = (setup.json() as { user: { id: string } }).user.id;

  await stepUp(ownerCookie, OWNER_PASSWORD);
  const member = await api("POST", "/api/users", {
    payload: {
      username: "member",
      password: MEMBER_PASSWORD,
      timezone: "UTC",
    },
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

  mcp = await buildMcpApp({
    db: getDb(),
    bootstrapEnvToken: false,
  });
});

afterAll(async () => {
  await mcp?.close();
  await app?.close();
  closeDb();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("per-user MCP tenancy", () => {
  it("lets a member manage a token without exposing the owner's", async () => {
    const before = await api("GET", "/api/mcp/status", {
      cookie: memberCookie,
    });
    expect(before.statusCode).toBe(200);
    const beforeBody = before.json() as {
      tenancy: string;
      tokens: Array<{ id: string }>;
    };
    expect(beforeBody.tenancy).toBe("per_user");
    expect(beforeBody.tokens).toEqual([]);

    await stepUp(memberCookie, MEMBER_PASSWORD);
    const rotated = await api("POST", "/api/mcp/tokens/rotate", {
      cookie: memberCookie,
    });
    expect(rotated.statusCode).toBe(200);
    const memberTokenId = (rotated.json() as { tokenId: string }).tokenId;

    const ownerRotated = await api("POST", "/api/mcp/tokens/rotate", {
      cookie: ownerCookie,
    });
    expect(ownerRotated.statusCode).toBe(200);
    const ownerTokenId = (ownerRotated.json() as { tokenId: string }).tokenId;

    const memberStatus = await api("GET", "/api/mcp/status", {
      cookie: memberCookie,
    });
    const memberTokens = (
      memberStatus.json() as { tokens: Array<{ id: string; userId: string }> }
    ).tokens;
    expect(memberTokens.map((token) => token.id)).toEqual([memberTokenId]);
    expect(memberTokens[0]?.userId).toBe(memberId);

    // The owner keeps the administrative roster; neither response contains a
    // hash or plaintext.
    const ownerStatus = await api("GET", "/api/mcp/status");
    const ownerBody = ownerStatus.json() as {
      tokens: Array<{ id: string; userId: string; tokenHash?: string }>;
    };
    expect(ownerBody.tokens.map((token) => token.id)).toContain(ownerTokenId);
    expect(ownerBody.tokens.map((token) => token.id)).toContain(memberTokenId);
    expect(JSON.stringify(ownerBody)).not.toContain("tokenHash");

    // A member cannot revoke another account's bearer; the owner can.
    await stepUp(memberCookie, MEMBER_PASSWORD);
    const crossRevoke = await api("DELETE", `/api/mcp/tokens/${ownerTokenId}`, {
      cookie: memberCookie,
    });
    expect(crossRevoke.statusCode).toBe(200);
    expect((crossRevoke.json() as { revoked: boolean }).revoked).toBe(false);

    await stepUp(ownerCookie, OWNER_PASSWORD);
    const adminRevoke = await api("DELETE", `/api/mcp/tokens/${memberTokenId}`, {
      cookie: ownerCookie,
    });
    expect((adminRevoke.json() as { revoked: boolean }).revoked).toBe(true);
  });

  it("nulls gatewayUrl and model for a non-owner member on Hermes settings (S3)", async () => {
    const savedModel = process.env["HERMES_LLM_MODEL"];
    const savedKey = process.env["HERMES_LLM_API_KEY"];
    process.env["HERMES_LLM_MODEL"] = "owner-model-x";
    process.env["HERMES_LLM_API_KEY"] = "owner-llm-key-x";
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
      JSON.stringify("https://owner-gateway.example/ask"),
      stamp,
    );
    try {
      const member = await api("GET", "/api/hermes/settings", {
        cookie: memberCookie,
      });
      expect(member.statusCode).toBe(200);
      const memberBody = member.json() as {
        mode: string;
        available: boolean;
        llmConfigured: boolean;
        gatewayUrl: string | null;
        model: string | null;
      };
      expect(memberBody.gatewayUrl).toBeNull();
      expect(memberBody.model).toBeNull();
      expect(memberBody.mode).toBe("hermes_gateway");
      expect(memberBody.available).toBe(true);
      expect(memberBody.llmConfigured).toBe(true);

      const owner = await api("GET", "/api/hermes/settings");
      expect(owner.statusCode).toBe(200);
      const ownerBody = owner.json() as {
        gatewayUrl: string | null;
        model: string | null;
      };
      expect(ownerBody.gatewayUrl).toBe("https://owner-gateway.example/ask");
      expect(ownerBody.model).toBe("owner-model-x");
    } finally {
      if (savedModel === undefined) delete process.env["HERMES_LLM_MODEL"];
      else process.env["HERMES_LLM_MODEL"] = savedModel;
      if (savedKey === undefined) delete process.env["HERMES_LLM_API_KEY"];
      else process.env["HERMES_LLM_API_KEY"] = savedKey;
      db.prepare(
        "DELETE FROM settings WHERE key IN ('hermesMode', 'hermesGatewayUrl')",
      ).run();
    }
  });

  it("acts as the token's own user on every MCP tool call", async () => {
    const memberToken = await mintToken(memberCookie, MEMBER_PASSWORD);
    const ownerToken = await mintToken(ownerCookie, OWNER_PASSWORD);

    const proposed = await mcpCall(memberToken, "morrow_propose_changes", {
      summary: "Member-only task",
      operations: [{ kind: "create_item", title: "Member-only task" }],
    });
    expect(proposed.isError).toBeFalsy();
    const proposalId = /[?&]review=([0-9a-zA-Z-]+)/.exec(proposed.text)?.[1] as string;
    expect(proposalId).toBeTruthy();
    const detail = await api("GET", `/api/proposals/${proposalId}`, {
      cookie: memberCookie,
    });
    const proposal = (detail.json() as {
      proposal: { baseRev: number | null; payloadHash: string };
    }).proposal;
    const applied = await api("POST", `/api/proposals/${proposalId}/apply`, {
      cookie: memberCookie,
      payload: {
        baseRev: proposal.baseRev ?? undefined,
        payloadHash: proposal.payloadHash,
      },
    });
    expect(applied.statusCode).toBe(200);
    const taskId = (applied.json() as { activityIds: number[] }).activityIds.length
      ? (
          getDb()
            .prepare(
              "SELECT entity_id AS id FROM activity WHERE batch_id = ? AND action = 'task.create' LIMIT 1",
            )
            .get((applied.json() as { batchId: string }).batchId) as {
            id: string;
          }
        ).id
      : "";
    expect(taskId).toBeTruthy();

    const memberRead = await api("GET", `/api/tasks/${taskId}`, {
      cookie: memberCookie,
    });
    expect(memberRead.statusCode).toBe(200);
    expect((memberRead.json() as { title: string }).title).toBe(
      "Member-only task",
    );

    const ownerRead = await api("GET", `/api/tasks/${taskId}`);
    expect([403, 404]).toContain(ownerRead.statusCode);

    const agentRead = await mcpCall(ownerToken, "morrow_search_items", {
      query: "Member-only task",
    });
    expect(agentRead.isError).toBeFalsy();
    expect(agentRead.text).toContain("\"count\": 0");
  });

  it("rejects a member bearer when tenancy falls back to owner-only", async () => {
    const memberToken = await mintToken(memberCookie, MEMBER_PASSWORD);
    const saved = process.env["MCP_TENANCY"];
    process.env["MCP_TENANCY"] = "owner";
    try {
      expect(await mcpStatus(memberToken)).toBe(401);
      const row = getDb()
        .prepare(
          "SELECT last_used_at FROM mcp_tokens WHERE user_id = ? AND revoked_at IS NULL",
        )
        .get(memberId) as { last_used_at: string | null };
      expect(row.last_used_at).toBeNull();
    } finally {
      if (saved === undefined) delete process.env["MCP_TENANCY"];
      else process.env["MCP_TENANCY"] = saved;
    }

    const allowed = await mcpCall(memberToken, "morrow_get_workspace", {});
    expect(allowed.isError).toBeFalsy();
  });

  it("rejects a bearer whose account was soft-deleted", async () => {
    const memberToken = await mintToken(memberCookie, MEMBER_PASSWORD);
    const now = new Date().toISOString();
    getDb()
      .prepare("UPDATE users SET deleted_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, memberId);
    try {
      expect(await mcpStatus(memberToken)).toBe(401);
      const row = getDb()
        .prepare(
          "SELECT last_used_at FROM mcp_tokens WHERE user_id = ? AND revoked_at IS NULL",
        )
        .get(memberId) as { last_used_at: string | null };
      expect(row.last_used_at).toBeNull();
    } finally {
      getDb()
        .prepare("UPDATE users SET deleted_at = NULL WHERE id = ?")
        .run(memberId);
    }

    const allowed = await mcpCall(memberToken, "morrow_get_workspace", {});
    expect(allowed.isError).toBeFalsy();
  });

  it("keeps a member's proposals invisible to the owner", async () => {
    const memberToken = await mintToken(memberCookie, MEMBER_PASSWORD);

    const proposed = await mcpCall(memberToken, "morrow_propose_changes", {
      summary: "Member plan",
      operations: [{ kind: "create_item", title: "Member proposal task" }],
    });
    expect(proposed.isError).toBeFalsy();
    const proposalId = /[?&]review=([0-9a-zA-Z-]+)/.exec(
      proposed.text,
    )?.[1] as string;
    expect(proposalId).toBeTruthy();

    const memberList = await api("GET", "/api/proposals?status=all", {
      cookie: memberCookie,
    });
    expect(memberList.statusCode).toBe(200);
    const memberRows = (
      memberList.json() as { proposals: Array<{ id: string; userId: string }> }
    ).proposals;
    expect(memberRows.map((row) => row.id)).toContain(proposalId);
    expect(memberRows.find((row) => row.id === proposalId)?.userId).toBe(
      memberId,
    );

    const ownerList = await api("GET", "/api/proposals?status=all");
    expect(ownerList.statusCode).toBe(200);
    expect(
      (ownerList.json() as { proposals: Array<{ id: string }> }).proposals.map(
        (row) => row.id,
      ),
    ).not.toContain(proposalId);

    const ownerDetail = await api("GET", `/api/proposals/${proposalId}`);
    expect(ownerDetail.statusCode).toBe(404);

    const memberDetail = await api("GET", `/api/proposals/${proposalId}`, {
      cookie: memberCookie,
    });
    expect(memberDetail.statusCode).toBe(200);
  });

  it("lets each account undo only its own immediate MCP batch", async () => {
    const memberToken = await mintToken(memberCookie, MEMBER_PASSWORD);
    const ownerToken = await mintToken(ownerCookie, OWNER_PASSWORD);

    const proposeAndApply = async (
      token: string,
      cookie: string,
      title: string,
    ): Promise<{ taskId: string; batchId: string }> => {
      const proposed = await mcpCall(token, "morrow_propose_changes", {
        summary: title,
        operations: [{ kind: "create_item", title }],
      });
      expect(proposed.isError).toBeFalsy();
      const proposalId = /[?&]review=([0-9a-zA-Z-]+)/.exec(
        proposed.text,
      )?.[1] as string;
      const detail = await api("GET", `/api/proposals/${proposalId}`, {
        cookie,
      });
      const proposal = (detail.json() as {
        proposal: { baseRev: number | null; payloadHash: string };
      }).proposal;
      const applied = await api("POST", `/api/proposals/${proposalId}/apply`, {
        cookie,
        payload: {
          baseRev: proposal.baseRev ?? undefined,
          payloadHash: proposal.payloadHash,
        },
      });
      expect(applied.statusCode).toBe(200);
      const batchId = (applied.json() as { batchId: string }).batchId;
      const taskId = (
        getDb()
          .prepare(
            "SELECT entity_id AS id FROM activity WHERE batch_id = ? AND action = 'task.create' LIMIT 1",
          )
          .get(batchId) as { id: string } | undefined
      )?.id as string;
      expect(taskId).toBeTruthy();
      return { taskId, batchId };
    };

    const member = await proposeAndApply(
      memberToken,
      memberCookie,
      "Member undo probe",
    );

    // The owner cannot see or undo the member's batch: 404, no mutation.
    const ownerCrossUndo = await api("POST", "/api/assistant/undo", {
      payload: { batchId: member.batchId },
    });
    expect(ownerCrossUndo.statusCode).toBe(404);
    expect((ownerCrossUndo.json() as { code?: string }).code).toBe(
      "undo_unavailable",
    );
    const stillThere = await api("GET", `/api/tasks/${member.taskId}`, {
      cookie: memberCookie,
    });
    expect(stillThere.statusCode).toBe(200);

    const memberUndo = await api("POST", "/api/assistant/undo", {
      cookie: memberCookie,
      payload: { batchId: member.batchId },
    });
    expect(memberUndo.statusCode).toBe(200);
    expect((memberUndo.json() as { undone: number }).undone).toBe(1);

    // The reverse direction fails closed too.
    const owner = await proposeAndApply(
      ownerToken,
      ownerCookie,
      "Owner undo probe",
    );
    const memberCrossUndo = await api("POST", "/api/assistant/undo", {
      cookie: memberCookie,
      payload: { batchId: owner.batchId },
    });
    expect(memberCrossUndo.statusCode).toBe(404);
    const ownerTask = await api("GET", `/api/tasks/${owner.taskId}`);
    expect(ownerTask.statusCode).toBe(200);

    const ownerUndo = await api("POST", "/api/assistant/undo", {
      payload: { batchId: owner.batchId },
    });
    expect(ownerUndo.statusCode).toBe(200);
    expect((ownerUndo.json() as { undone: number }).undone).toBe(1);
  });

  it("restores 403 owner_only for members when tenancy is owner", async () => {
    const saved = process.env["MCP_TENANCY"];
    process.env["MCP_TENANCY"] = "owner";
    try {
      await stepUp(memberCookie, MEMBER_PASSWORD);
      const denied = await api("POST", "/api/assistant/undo", {
        cookie: memberCookie,
        payload: { batchId: "any-batch" },
      });
      expect(denied.statusCode).toBe(403);
      expect((denied.json() as { code?: string }).code).toBe("owner_only");
    } finally {
      if (saved === undefined) delete process.env["MCP_TENANCY"];
      else process.env["MCP_TENANCY"] = saved;
    }
  });

  it("keeps the global kill switch owner-only", async () => {
    await stepUp(memberCookie, MEMBER_PASSWORD);
    const denied = await api("PATCH", "/api/mcp", {
      cookie: memberCookie,
      payload: { enabled: false },
    });
    expect(denied.statusCode).toBe(403);
    expect((denied.json() as { code?: string }).code).toBe("owner_only");
  });

  it("fails closed for anything but the exact per-user opt-in", () => {
    expect(mcpTenancyMode({})).toBe("owner");
    expect(mcpTenancyMode({ MCP_TENANCY: "owner" })).toBe("owner");
    expect(mcpTenancyMode({ MCP_TENANCY: "per_user" })).toBe("per_user");
    expect(mcpTenancyMode({ MCP_TENANCY: "PER_USER" })).toBe("per_user");
    expect(mcpTenancyMode({ MCP_TENANCY: "per-user" })).toBe("owner");
    expect(mcpTenancyMode({ MCP_TENANCY: "true" })).toBe("owner");
  });

  it("keeps Hermes, quiet hours, and timezone owner-only for members", async () => {
    for (const body of [
      { hermesMode: "direct_llm" },
      { hermesApprovalPolicy: "auto_apply_simple_adds" },
      { hermesGatewayUrl: "https://gateway.example/ask" },
      { quietHours: { enabled: true, start: "22:00", end: "07:00" } },
      { timezone: "UTC" },
    ]) {
      const res = await api("PATCH", "/api/settings", {
        cookie: memberCookie,
        payload: body,
      });
      expect(res.statusCode).toBe(403);
      expect((res.json() as { code?: string }).code).toBe("owner_only");
    }

    // A member can still change a harmless UI preference.
    const preference = await api("PATCH", "/api/settings", {
      cookie: memberCookie,
      payload: { weekStartsOn: 1 },
    });
    expect(preference.statusCode).toBe(200);

    const visible = await api("GET", "/api/settings", {
      cookie: memberCookie,
    });
    const settings = (visible.json() as { settings: Record<string, unknown> })
      .settings;
    expect(settings["hermesMode"]).toBeUndefined();
    expect(settings["hermesGatewayUrl"]).toBeUndefined();
    expect(settings["quietHours"]).toBeUndefined();
    expect(settings["timezone"]).toBeUndefined();
  });

  it("isolates member UI preferences from the workspace owner", async () => {
    const beforeOwner = (
      (await api("GET", "/api/settings")).json() as {
        settings: Record<string, unknown>;
      }
    ).settings;
    const patched = await api("PATCH", "/api/settings", {
      cookie: memberCookie,
      payload: { weekStartsOn: 1, defaultRemindTime: "06:45" },
    });
    expect(patched.statusCode).toBe(200);
    const memberSettings = (patched.json() as { settings: Record<string, unknown> })
      .settings;
    expect(memberSettings["weekStartsOn"]).toBe(1);
    expect(memberSettings["defaultRemindTime"]).toBe("06:45");

    const afterOwner = (
      (await api("GET", "/api/settings")).json() as {
        settings: Record<string, unknown>;
      }
    ).settings;
    expect(afterOwner["weekStartsOn"]).toBe(beforeOwner["weekStartsOn"]);
    expect(afterOwner["defaultRemindTime"]).toBe(
      beforeOwner["defaultRemindTime"],
    );

    const memberTask = await api("POST", "/api/tasks", {
      cookie: memberCookie,
      payload: {
        id: newId(),
        title: "Member all-day default",
        allDay: true,
        dueDate: "2026-12-20",
      },
    });
    expect(memberTask.statusCode).toBe(201);
    expect(
      (memberTask.json() as { reminder_time_local?: string | null })
        .reminder_time_local,
    ).toBe("06:45:00");
    const ownerTask = await api("POST", "/api/tasks", {
      payload: {
        id: newId(),
        title: "Owner all-day default",
        allDay: true,
        dueDate: "2026-12-20",
      },
    });
    expect(ownerTask.statusCode).toBe(201);
    expect(
      (ownerTask.json() as { reminder_time_local?: string | null })
        .reminder_time_local,
    ).not.toBe("06:45:00");
  });

  it("redacts the direct-LLM model from member stream progress and maps malformed direct proposals to 502", async () => {
    const savedModel = process.env["HERMES_LLM_MODEL"];
    const savedKey = process.env["HERMES_LLM_API_KEY"];
    const savedBase = process.env["HERMES_LLM_BASE_URL"];
    process.env["HERMES_LLM_MODEL"] = "owner-secret-model";
    process.env["HERMES_LLM_API_KEY"] = "owner-llm-key-redact";
    process.env["HERMES_LLM_BASE_URL"] = "https://llm.example/v1";
    await stepUp(ownerCookie, OWNER_PASSWORD);
    const db = getDb();
    db.prepare(
      "DELETE FROM settings WHERE key IN ('hermesMode', 'hermesApprovalPolicy')",
    ).run();
    const enabled = await api("PATCH", "/api/settings", {
      cookie: ownerCookie,
      payload: {
        hermesMode: "direct_llm",
        hermesApprovalPolicy: "always_review",
      },
    });
    expect(enabled.statusCode).toBe(200);
    let content = JSON.stringify({
      reply: "Direct reply",
      proposalSummary: null,
      operations: [],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    try {
      const streamed = await api("POST", "/api/hermes/ask/stream", {
        cookie: memberCookie,
        payload: { prompt: "Hello", context: { activeView: "today" } },
      });
      expect(streamed.statusCode).toBe(200);
      expect(streamed.body).toContain("Contacting model");
      expect(streamed.body).not.toContain("owner-secret-model");

      content = JSON.stringify({
        reply: "Malformed proposal",
        proposalSummary: "Malformed direct proposal",
        operations: [
          { kind: "complete_item", itemId: "missing-task-id", completed: true },
        ],
      });
      const malformed = await api("POST", "/api/hermes/ask", {
        cookie: memberCookie,
        payload: { prompt: "Try bad ops", context: { activeView: "today" } },
      });
      expect(malformed.statusCode).toBe(502);
      expect((malformed.json() as { code?: string }).code).toBe(
        "hermes_bad_response",
      );
    } finally {
      vi.unstubAllGlobals();
      db.prepare(
        "DELETE FROM settings WHERE key IN ('hermesMode', 'hermesApprovalPolicy')",
      ).run();
      if (savedModel === undefined) delete process.env["HERMES_LLM_MODEL"];
      else process.env["HERMES_LLM_MODEL"] = savedModel;
      if (savedKey === undefined) delete process.env["HERMES_LLM_API_KEY"];
      else process.env["HERMES_LLM_API_KEY"] = savedKey;
      if (savedBase === undefined) delete process.env["HERMES_LLM_BASE_URL"];
      else process.env["HERMES_LLM_BASE_URL"] = savedBase;
    }
  });

  it("shows proposal activity only to the proposing account", () => {
    const proposalId = "01900000-0000-7000-8000-0000000000c1";
    getDb()
      .prepare(
        `INSERT INTO proposals
           (id, user_id, summary, operations_json, payload_hash, expires_at,
            status, rev, created_at, updated_at)
         VALUES (?, ?, 'SSE scoped', '[]', ?, ?, 'pending', 1, ?, ?)`,
      )
      .run(
        proposalId,
        memberId,
        "b".repeat(64),
        "2026-11-27T10:00:00.000Z",
        "2026-11-27T09:00:00.000Z",
        "2026-11-27T09:00:00.000Z",
      );
    const row = {
      seq: 1,
      actor_id: null,
      action: "proposal.create",
      entity_type: "proposal",
      entity_id: proposalId,
      created_at: "2026-11-27T09:00:00.000Z",
    };
    expect(activityVisibleTo(row, memberId)).toBe(true);
    expect(activityVisibleTo(row, ownerId)).toBe(false);
  });
});
