/**
 * M4: the Settings kill switch controls the real MCP listener, not just the
 * stored setting. A process that boots with MCP disabled must still be able to
 * open :3001 when the owner enables it, and MCP_ENABLED=false must win over
 * Settings.
 *
 * Real buildApp + temp file DB. MCP_PORT=0 keeps the listener on an ephemeral
 * loopback port so the suite never races a fixed :3001.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, getDb } from "@morrow/db";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import {
  getActiveMcpServer,
  setMcpEnabled,
  startMcpServer,
  stopMcpServer,
} from "../src/mcp.js";

const PASSWORD = "mcp-toggle-password-01";
const SETUP_TOKEN = "mcp-toggle-token-01";

const ENV_KEYS = [
  "NODE_ENV",
  "APP_URL",
  "DATABASE_PATH",
  "SECRETS_DIR",
  "SETUP_TOKEN",
  "SETUP_MODE",
  "MCP_ENABLED",
  "MCP_PORT",
  "MCP_HOST",
  "REMINDERS_MCP_TOKEN",
] as const;

let savedEnv: Record<string, string | undefined> = {};
let dir = "";
let app: FastifyInstance | null = null;
let cookie = "";

function cookieFrom(res: { headers: Record<string, unknown> }): string {
  const setCookie = res.headers["set-cookie"];
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  expect(first).toBeTruthy();
  return String(first).split(";")[0] as string;
}

function storedEnabled(): boolean | null {
  const row = getDb()
    .prepare("SELECT value FROM settings WHERE key = 'mcp.enabled'")
    .get() as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as boolean) : null;
}

async function setupOwner(): Promise<void> {
  const setup = await app!.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  cookie = cookieFrom(setup);

  const stepUp = await app!.inject({
    method: "POST",
    url: "/api/auth/password",
    headers: { cookie },
    payload: { password: PASSWORD },
  });
  expect(stepUp.statusCode).toBe(200);
}

beforeEach(async () => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-mcp-toggle-"));
  process.env["NODE_ENV"] = "development";
  process.env["APP_URL"] = "http://127.0.0.1:4577";
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["SETUP_MODE"] = "token";
  process.env["MCP_PORT"] = "0";
  process.env["MCP_HOST"] = "127.0.0.1";
  delete process.env["MCP_ENABLED"];
  delete process.env["REMINDERS_MCP_TOKEN"];
  fs.mkdirSync(process.env["SECRETS_DIR"], { recursive: true });

  closeDb();
  resetConfigCache();
  // Open/migrate first so the boot app sees the stored kill switch already off.
  setMcpEnabled(getDb(), false);
  app = await buildApp();
});

afterEach(async () => {
  await stopMcpServer();
  if (app) {
    try {
      await app.close();
    } catch {
      // ignore teardown errors
    }
    app = null;
  }
  closeDb();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  resetConfigCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("MCP kill switch starts and stops the listener", () => {
  it("opens :3001 from Settings after a disabled boot", async () => {
    expect(getActiveMcpServer()).toBeNull();
    // main() calls startMcpServer after listen; buildApp only owns injection.
    // This boot call must record the options even though it returns null.
    expect(
      await startMcpServer({ host: "127.0.0.1", port: 0 }),
    ).toBeNull();
    expect(getActiveMcpServer()).toBeNull();

    await setupOwner();

    const enabled = await app!.inject({
      method: "PATCH",
      url: "/api/mcp",
      headers: { cookie },
      payload: { enabled: true },
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json()).toEqual({
      ok: true,
      enabled: true,
      running: true,
    });

    const active = getActiveMcpServer();
    expect(active).not.toBeNull();
    const health = await active!.inject({
      method: "GET",
      url: "/healthz",
    });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: "ok" });

    const disabled = await app!.inject({
      method: "PATCH",
      url: "/api/mcp",
      headers: { cookie },
      payload: { enabled: false },
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json()).toEqual({
      ok: true,
      enabled: false,
      running: false,
    });
    expect(getActiveMcpServer()).toBeNull();
    expect(storedEnabled()).toBe(false);
  });

  it("refuses to enable when MCP_ENABLED=false wins", async () => {
    expect(
      await startMcpServer({ host: "127.0.0.1", port: 0 }),
    ).toBeNull();
    process.env["MCP_ENABLED"] = "false";
    await setupOwner();

    const enabled = await app!.inject({
      method: "PATCH",
      url: "/api/mcp",
      headers: { cookie },
      payload: { enabled: true },
    });
    expect(enabled.statusCode).toBe(409);
    expect(enabled.headers["content-type"]).toContain("application/problem+json");
    expect(enabled.json().code).toBe("mcp_env_disabled");
    expect(enabled.json().detail).toContain("MCP_ENABLED=false");
    expect(getActiveMcpServer()).toBeNull();
    // The rejected toggle must not persist enabled=true.
    expect(storedEnabled()).toBe(false);
  });
});
