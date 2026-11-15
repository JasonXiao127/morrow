/**
 * Readiness probe semantics (D2).
 *
 * `/readyz` used to report the scheduler as "ok" whenever a `scheduler_state`
 * row existed, which is true forever after the first boot — a scheduler that
 * stopped ticking still passed. It now fails readiness on a stale tick, while
 * treating the pre-first-tick window as idle rather than broken.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb, getDb } from "@morrow/db";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";

const PASSWORD = "correct-horse-battery-staple-readyz-01";
const SETUP_TOKEN = "test-setup-token-readyz-01";

let dir = "";
let app: FastifyInstance;
const savedEnv: Record<string, string | undefined> = {};

function readyz() {
  return app.inject({ method: "GET", url: "/readyz" });
}

function setLastTick(value: string | null): void {
  getDb()
    .prepare(
      `INSERT INTO scheduler_state (id, last_tick_at) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET last_tick_at = excluded.last_tick_at`,
    )
    .run(value);
}

beforeAll(async () => {
  for (const k of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[k] = process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-readyz-"));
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

describe("GET /readyz scheduler check", () => {
  it("is idle before the first tick", async () => {
    setLastTick(null);
    const res = await readyz();
    expect(res.statusCode).toBe(200);
    expect((res.json() as { checks: { scheduler: string } }).checks.scheduler).toBe(
      "idle",
    );
  });

  it("is ready on a recent tick", async () => {
    setLastTick(new Date(Date.now() - 20_000).toISOString());
    const res = await readyz();
    expect(res.statusCode).toBe(200);
    expect((res.json() as { checks: { scheduler: string } }).checks.scheduler).toBe(
      "ok",
    );
  });

  it("fails readiness when the scheduler stopped ticking", async () => {
    setLastTick(new Date(Date.now() - 10 * 60_000).toISOString());
    const res = await readyz();
    expect(res.statusCode).toBe(503);
    const body = res.json() as { status: string; checks: { scheduler: string } };
    expect(body.status).toBe("down");
    expect(body.checks.scheduler).toBe("stale");
  });
});
