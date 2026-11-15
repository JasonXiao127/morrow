/**
 * SSE fan-out (F2).
 *
 * Two properties that used to be wrong:
 * - every open stream ran its own 1s `SELECT` against SQLite, so N tabs meant N
 *   queries per second; one shared timer now serves all of them.
 * - REST mutations never published their activity row, so the bus only ever
 *   carried scheduler writes and the poll did all the work.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb, getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import { connectedSseClients, publishLatestActivity } from "../src/sse.js";

const PASSWORD = "correct-horse-battery-staple-sse-01";
const SETUP_TOKEN = "test-setup-token-sse-01";

let dir = "";
let app: FastifyInstance;
let cookie = "";
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[k] = process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-sse-"));
  process.env["DATABASE_PATH"] = join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = join(dir, "secrets");
  resetConfigCache();
  closeDb();
  app = await buildApp();

  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  cookie = String(setup.headers["set-cookie"]).split(";")[0] as string;
});

afterAll(async () => {
  try {
    await app.close();
  } catch {
    // ignore
  }
  closeDb();
  resetConfigCache();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("post-commit publish", () => {
  it("finds the activity row a REST write just committed", async () => {
    const id = newId();
    const created = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: { cookie },
      payload: { id, title: "Published task" },
    });
    expect(created.statusCode).toBe(201);

    const row = getDb()
      .prepare(
        "SELECT action FROM activity WHERE entity_type = 'task' AND entity_id = ? ORDER BY seq DESC LIMIT 1",
      )
      .get(id) as { action: string } | undefined;
    expect(row?.action).toBe("task.create");

    // The hook itself is a no-op with no listeners, but it must not throw.
    expect(() => publishLatestActivity("task", id)).not.toThrow();
  });

  it("ignores an entity with no activity row", () => {
    expect(() => publishLatestActivity("task", newId())).not.toThrow();
  });

  it("reports connected clients", () => {
    expect(connectedSseClients()).toBe(0);
  });
});
