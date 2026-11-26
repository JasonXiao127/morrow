/**
 * Login buckets (Phase 1A-2).
 *
 * The per-account bucket is failed-attempts-only and global. Successful
 * logins must never consume it, and a valid login clears accumulated failures.
 * The per-IP bucket remains the pre-hash abuse guard.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PASSWORD = "login-bucket-password-123";
const SETUP_TOKEN = "login-bucket-setup-token";

let app: FastifyInstance;
let dir = "";

async function login(password: string) {
  return app.inject({
    method: "POST",
    url: "/api/login",
    payload: { username: "owner", password },
  });
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-login-bucket-"));
  process.env["NODE_ENV"] = "development";
  process.env["APP_URL"] = "http://127.0.0.1:4600";
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["SETUP_MODE"] = "token";
  process.env["MCP_ENABLED"] = "false";
  fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
  const { resetConfigCache } = await import("../src/config.js");
  resetConfigCache();
  const { buildApp } = await import("../src/index.js");
  app = await buildApp();
  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
});

afterAll(async () => {
  await app.close();
  const { closeDb } = await import("@morrow/db");
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("failed-only account bucket", () => {
  it("admits more than ten valid logins without consuming the account bucket", async () => {
    for (let i = 0; i < 12; i += 1) {
      const res = await login(PASSWORD);
      expect(res.statusCode, `valid login ${i + 1}`).toBe(200);
    }
  }, 30_000);

  it("throttles the eleventh failed attempt, then a valid login resets it", async () => {
    for (let i = 0; i < 10; i += 1) {
      const res = await login("not-the-password");
      expect(res.statusCode, `bad login ${i + 1}`).toBe(401);
    }
    const eleventh = await login("not-the-password");
    expect(eleventh.statusCode).toBe(429);

    const reset = await login(PASSWORD);
    expect(reset.statusCode).toBe(200);

    // The failure counter is gone, so the next bad attempt is a 401 again,
    // not an immediate 429.
    const afterReset = await login("not-the-password");
    expect(afterReset.statusCode).toBe(401);
  }, 30_000);
});
