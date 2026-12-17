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
import { invalidateRestoredCredentials } from "../src/restore.js";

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

  it("fails closed when a token expiry is malformed or empty", () => {
    const rotated = rotateMcpToken(db);
    expect(authenticateMcpToken(db, rotated.token).ok).toBe(true);
    db.prepare("UPDATE mcp_tokens SET expires_at = ? WHERE id = ?").run(
      "not-a-date",
      rotated.record.id,
    );
    expect(authenticateMcpToken(db, rotated.token)).toMatchObject({
      ok: false,
      reason: "expired",
    });
    db.prepare("UPDATE mcp_tokens SET expires_at = ? WHERE id = ?").run(
      "",
      rotated.record.id,
    );
    expect(authenticateMcpToken(db, rotated.token)).toMatchObject({
      ok: false,
      reason: "expired",
    });
    db.prepare("UPDATE mcp_tokens SET expires_at = ? WHERE id = ?").run(
      "2999-01-01T00:00:00.000Z",
      rotated.record.id,
    );
    expect(authenticateMcpToken(db, rotated.token).ok).toBe(true);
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

  it("restore tombstones a revoked env primary instead of deleting it", () => {
    const previous = process.env["REMINDERS_MCP_TOKEN"];
    process.env["REMINDERS_MCP_TOKEN"] = "restore-tombstone-token";
    try {
      ensureMcpTokenFromEnv(db);
      expect(authenticateMcpToken(db, "restore-tombstone-token").ok).toBe(true);
      expect(revokeMcpToken(db, "primary")).toBe(true);
      const revokedAtBefore = mcpStatus(db).tokens.find(
        (row) => row.id === "primary",
      )?.revokedAt;
      expect(revokedAtBefore).toBeTruthy();

      // Restore credential invalidation must keep the tombstone (with its
      // original revocation time) rather than deleting the primary row.
      invalidateRestoredCredentials(
        db as unknown as Parameters<typeof invalidateRestoredCredentials>[0],
      );
      const primary = mcpStatus(db).tokens.find((row) => row.id === "primary");
      expect(primary).toBeTruthy();
      expect(primary?.revokedAt).toBe(revokedAtBefore);

      // A next-boot env bootstrap must not resurrect the revoked token.
      ensureMcpTokenFromEnv(db);
      expect(authenticateMcpToken(db, "restore-tombstone-token").ok).toBe(false);

      // Explicit operator reissue via rotation works and stays distinct
      // from the env token.
      const rotated = rotateMcpToken(db);
      expect(authenticateMcpToken(db, rotated.token).ok).toBe(true);
      expect(authenticateMcpToken(db, "restore-tombstone-token").ok).toBe(false);
    } finally {
      if (previous === undefined) delete process.env["REMINDERS_MCP_TOKEN"];
      else process.env["REMINDERS_MCP_TOKEN"] = previous;
    }
  });

  it("restore tombstones an active env primary so restart cannot revive it", () => {
    const previous = process.env["REMINDERS_MCP_TOKEN"];
    process.env["REMINDERS_MCP_TOKEN"] = "restore-active-token";
    try {
      ensureMcpTokenFromEnv(db);
      expect(authenticateMcpToken(db, "restore-active-token").ok).toBe(true);

      invalidateRestoredCredentials(
        db as unknown as Parameters<typeof invalidateRestoredCredentials>[0],
      );
      const primary = mcpStatus(db).tokens.find((row) => row.id === "primary");
      expect(primary?.revokedAt).toBeTruthy();
      // Non-primary rows are still deleted by restore invalidation.
      expect(mcpStatus(db).tokens.map((row) => row.id)).toEqual(["primary"]);

      ensureMcpTokenFromEnv(db);
      expect(authenticateMcpToken(db, "restore-active-token").ok).toBe(false);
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
