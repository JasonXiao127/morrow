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
let ownerCookie = "";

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
  const rawCookie = setup.headers["set-cookie"];
  const first = Array.isArray(rawCookie) ? rawCookie[0] : rawCookie;
  ownerCookie = String(first).split(";")[0]!;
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
    expect(eleventh.headers["retry-after"]).toBe("600");
    expect(eleventh.json()).toMatchObject({
      status: 429,
      code: "rate_limited",
    });

    const reset = await login(PASSWORD);
    expect(reset.statusCode).toBe(200);

    // The failure counter is gone, so the next bad attempt is a 401 again,
    // not an immediate 429.
    const afterReset = await login("not-the-password");
    expect(afterReset.statusCode).toBe(401);
  }, 30_000);

  it("keeps the account bucket across rotating client IPs", async () => {
    // Clear the single failure left by the previous test.
    const reset = await login(PASSWORD);
    expect(reset.statusCode).toBe(200);

    // TRUST_PROXY is unset here, so inject's socket address is req.ip. Ten
    // different source addresses each get a fresh per-IP budget, but the
    // account bucket is global and still reaches the 429 on the eleventh.
    for (let i = 0; i < 10; i += 1) {
      const res = await app.inject({
        method: "POST",
        url: "/api/login",
        remoteAddress: `198.51.100.${i + 1}`,
        payload: { username: "owner", password: "not-the-password" },
      });
      expect(res.statusCode, `bad login ${i + 1}`).toBe(401);
    }

    const eleventh = await app.inject({
      method: "POST",
      url: "/api/login",
      remoteAddress: "203.0.113.11",
      payload: { username: "owner", password: "not-the-password" },
    });
    expect(eleventh.statusCode).toBe(429);

    const after = await login(PASSWORD);
    expect(after.statusCode).toBe(200);
  }, 30_000);

describe("step-up shares the per-account failure budget", () => {
  it("throttles wrong step-up passwords across rotating client IPs", async () => {
    // Make sure the account bucket starts empty after the login tests.
    const resetLogin = await login(PASSWORD);
    expect(resetLogin.statusCode).toBe(200);
    for (let i = 0; i < 10; i += 1) {
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/password",
        remoteAddress: `198.51.100.${i + 31}`,
        headers: { cookie: ownerCookie },
        payload: { password: "not-the-password" },
      });
      expect(res.statusCode, `bad step-up ${i + 1}`).toBe(401);
    }
    const eleventh = await app.inject({
      method: "POST",
      url: "/api/auth/password",
      remoteAddress: "203.0.113.99",
      headers: { cookie: ownerCookie },
      payload: { password: "not-the-password" },
    });
    expect(eleventh.statusCode).toBe(429);
    expect(eleventh.json()).toMatchObject({ code: "rate_limited" });
    const good = await app.inject({
      method: "POST",
      url: "/api/auth/password",
      remoteAddress: "203.0.113.100",
      headers: { cookie: ownerCookie },
      payload: { password: PASSWORD },
    });
    expect(good.statusCode).toBe(200);
  }, 30_000);
});
});
