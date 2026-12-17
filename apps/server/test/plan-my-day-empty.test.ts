/**
 * Empty plan-my-day responses are idempotent results too: replaying the same
 * Idempotency-Key must return the stored `{ proposal: null }` even after the
 * workspace gains work that would now produce a proposal.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";

const PASSWORD = "correct-horse-battery-staple-plan-empty";
const SETUP_TOKEN = "test-setup-token-plan-empty-01";

let dir = "";
let app: FastifyInstance;
let cookie = "";
const savedEnv: Record<string, string | undefined> = {};

async function api(
  method: string,
  url: string,
  opts: {
    payload?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  return app.inject({
    method: method as "GET",
    url,
    headers: { cookie, ...(opts.headers ?? {}) },
    payload: opts.payload,
  });
}

function proposalCount(): number {
  return (
    getDb()
      .prepare("SELECT COUNT(*) AS n FROM proposals")
      .get() as { n: number }
  ).n;
}

beforeAll(async () => {
  for (const key of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[key] = process.env[key];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-plan-empty-"));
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
  const raw = setup.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  cookie = String(first).split(";")[0] as string;
});

afterAll(async () => {
  await app.close();
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigCache();
});

describe("plan-my-day empty idempotency", () => {
  it("stores and replays a null proposal result", async () => {
    const headers = { "idempotency-key": "empty-plan-key-1" };
    const first = await api("POST", "/api/assistant/plan-my-day", {
      payload: { timezone: "UTC" },
      headers,
    });
    expect(first.statusCode).toBe(200);
    expect((first.json() as { proposal: unknown }).proposal).toBeNull();
    expect(proposalCount()).toBe(0);

    // Add work that would now produce operations, then replay the old key.
    const task = await api("POST", "/api/tasks", {
      payload: { id: newId(), title: "Unscheduled work after empty plan" },
    });
    expect(task.statusCode).toBe(201);

    const retry = await api("POST", "/api/assistant/plan-my-day", {
      payload: { timezone: "UTC" },
      headers,
    });
    expect(retry.statusCode).toBe(200);
    expect((retry.json() as { proposal: unknown }).proposal).toBeNull();
    expect(proposalCount()).toBe(0);

    const conflict = await api("POST", "/api/assistant/plan-my-day", {
      payload: { timezone: "America/New_York" },
      headers,
    });
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );

    const fresh = await api("POST", "/api/assistant/plan-my-day", {
      payload: { timezone: "UTC" },
      headers: { "idempotency-key": "empty-plan-key-2" },
    });
    expect(fresh.statusCode).toBe(200);
    expect(
      (fresh.json() as { proposal: { id?: string } | null }).proposal?.id,
    ).toBeTruthy();
  });

describe("plan-my-day pending-proposal quota", () => {
  it("does not count expired proposals and rejects a new proposal over the live pending cap", async () => {
    const db = getDb();
    const insertProposal = db.prepare(
      `INSERT INTO proposals
         (id, user_id, conversation_id, summary, operations_json, base_rev,
          payload_hash, expires_at, status, rev, created_at, updated_at)
       VALUES (?, ?, NULL, 'quota seed', ?, 1, 'hash', ?, 'pending', 1, ?, ?)`,
    );
    const userId = (
      db.prepare("SELECT id FROM users LIMIT 1").get() as { id: string }
    ).id;
    const now = new Date().toISOString();
    const ops = JSON.stringify(
      Array.from({ length: 20 }, (_, i) => ({ operationId: `q${i}` })),
    );
    // Expired pending rows must not block the plan.
    const expiredIds: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const id = newId();
      expiredIds.push(id);
      insertProposal.run(
        id,
        userId,
        ops,
        "2020-01-01T00:00:00.000Z",
        now,
        now,
      );
    }
    const task = await api("POST", "/api/tasks", {
      payload: { id: newId(), title: "Unscheduled quota task" },
    });
    expect(task.statusCode).toBe(201);
    const before = proposalCount();
    const allowed = await api("POST", "/api/assistant/plan-my-day", {
      payload: { timezone: "UTC" },
    });
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect((allowed.json() as { proposal: unknown }).proposal).not.toBeNull();
    expect(proposalCount()).toBe(before + 1);

    // Live pending rows fill the cap; another proposal must be rejected.
    db.prepare("DELETE FROM proposals WHERE summary = 'quota seed'").run();
    for (let i = 0; i < 20; i += 1) {
      insertProposal.run(
        newId(),
        userId,
        ops,
        new Date(Date.now() + 86_400_000).toISOString(),
        now,
        now,
      );
    }
    const countBeforeDenied = proposalCount();
    const denied = await api("POST", "/api/assistant/plan-my-day", {
      payload: { timezone: "UTC" },
    });
    expect(denied.statusCode, denied.body).toBe(429);
    expect((denied.json() as { code?: string }).code).toBe("quota_proposal");
    expect(proposalCount()).toBe(countBeforeDenied);
  });
});
});
