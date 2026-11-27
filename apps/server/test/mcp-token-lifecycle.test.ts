/**
 * MCP token lifecycle (Phase 2): a zero-token listener starts and rejects
 * /mcp with 401, an owner-minted token works immediately without a restart,
 * rotation/revoke are durable across a restart, and MCP_ENABLED=false never
 * starts the listener.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "@morrow/db";
import {
  authenticateMcpToken,
  buildMcpApp,
  ensureMcpTokenFromEnv,
  mcpGloballyEnabled,
  mcpStatus,
  revokeAllMcpTokens,
  revokeMcpToken,
  rotateMcpToken,
  startMcpServer,
  stopMcpServer,
  type McpServerOptions,
} from "../src/mcp.js";

const USER_ID = "01900000-0000-7000-8000-000000000001";

const initialize = (token?: string) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  },
  ...(token ? {} : {}),
});

function seedOwner(db: ReturnType<typeof openDatabase>["sqlite"]): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, username, password_hash, timezone, role, created_at, updated_at)
     VALUES (?, 'owner', 'hash', 'UTC', 'owner', ?, ?)`,
  ).run(USER_ID, now, now);
}

async function request(
  app: Awaited<ReturnType<typeof buildMcpApp>>,
  token?: string,
) {
  return app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    payload: initialize(token),
  });
}

let db: ReturnType<typeof openDatabase>["sqlite"];

beforeEach(() => {
  const opened = openDatabase({ path: ":memory:" });
  db = opened.sqlite;
  seedOwner(db);
});

describe("MCP token lifecycle", () => {
  it("starts with zero tokens and rejects /mcp with 401", async () => {
    const app = await buildMcpApp({ db });
    try {
      expect(mcpStatus(db).tokens).toEqual([]);
      expect((await request(app)).statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("accepts an owner-minted token immediately, without a restart", async () => {
    const app = await buildMcpApp({ db });
    try {
      const rotated = rotateMcpToken(db);
      expect(authenticateMcpToken(db, rotated.token).ok).toBe(true);
      expect((await request(app, rotated.token)).statusCode).toBe(200);
      expect(mcpStatus(db).tokens[0]?.id).toBe(rotated.record.id);
    } finally {
      await app.close();
    }
  });

  it("never resurrects a revoked env token on restart", async () => {
    const previous = process.env["REMINDERS_MCP_TOKEN"];
    process.env["REMINDERS_MCP_TOKEN"] = "env-bootstrap-token";
    try {
      ensureMcpTokenFromEnv(db);
      expect(authenticateMcpToken(db, "env-bootstrap-token").ok).toBe(true);
      const primary = mcpStatus(db).tokens.find((row) => row.id === "primary");
      expect(primary).toBeTruthy();
      revokeMcpToken(db, "primary");
      // A restart tries to bootstrap the env token again; the revoked row must
      // win instead of being flipped back to active.
      ensureMcpTokenFromEnv(db);
      expect(authenticateMcpToken(db, "env-bootstrap-token").ok).toBe(false);
      expect(revokeAllMcpTokens(db)).toBe(0);
    } finally {
      if (previous === undefined) delete process.env["REMINDERS_MCP_TOKEN"];
      else process.env["REMINDERS_MCP_TOKEN"] = previous;
    }
  });

  it("fails closed on a malformed mcp.enabled setting", () => {
    db.prepare(
      `INSERT INTO settings (key, value, rev, updated_at)
       VALUES ('mcp.enabled', '"not-a-boolean"', 1, ?)`,
    ).run(new Date().toISOString());
    expect(mcpGloballyEnabled(db)).toBe(false);
  });

  it("does not start when MCP_ENABLED=false", async () => {
    const previous = process.env["MCP_ENABLED"];
    process.env["MCP_ENABLED"] = "false";
    try {
      const app = await startMcpServer({
        db: db as McpServerOptions["db"],
        host: "127.0.0.1",
        port: 0,
      });
      expect(app).toBeNull();
    } finally {
      await stopMcpServer();
      if (previous === undefined) delete process.env["MCP_ENABLED"];
      else process.env["MCP_ENABLED"] = previous;
    }
  });
});
