/**
 * Argon2 backpressure reaches HTTP as a retryable 503, never a 500 or a
 * misleading credential failure (Phase 1A-2).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PASSWORD = "login-overload-password-123";
const SETUP_TOKEN = "login-overload-setup-token";

let app: FastifyInstance;
let dir = "";

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-login-overload-"));
  process.env["NODE_ENV"] = "development";
  process.env["APP_URL"] = "http://127.0.0.1:4602";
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

describe("login overload", () => {
  it("returns retryable 503 auth_busy for overflow instead of 500", async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        app.inject({
          method: "POST",
          url: "/api/login",
          payload: { username: "owner", password: PASSWORD },
        }),
      ),
    );
    const statuses = responses.map((response) => response.statusCode);
    expect(statuses).not.toContain(500);
    expect(statuses.filter((status) => status === 200).length).toBeGreaterThan(0);
    const overloaded = responses.filter(
      (response) => response.statusCode === 503,
    );
    expect(overloaded.length).toBeGreaterThan(0);
    for (const response of overloaded) {
      expect(response.headers["retry-after"]).toBe("1");
      expect(response.json()).toMatchObject({
        status: 503,
        code: "auth_busy",
      });
    }
  });
});
