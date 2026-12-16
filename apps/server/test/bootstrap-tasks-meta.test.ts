/**
 * Bootstrap task-cap signal (A1): `GET /api/bootstrap` caps its task list at
 * 5,000 rows, so the response carries additive `tasksTotal` /
 * `tasksTruncated` fields computed from the same access SQL. Under the cap
 * the flag is false and the total equals the returned count; over the cap it
 * is true and the total is the real accessible count.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb } from "@morrow/db";
import {
  BOOTSTRAP_TASKS_LIMIT,
  bootstrapTasksMeta,
} from "../src/routes.js";

const PASSWORD = "bootstrap-meta-password-123";
const SETUP_TOKEN = "bootstrap-meta-setup-token";

let app: FastifyInstance;
let cookie = "";
let dir = "";
let ownerId = "";

async function apiBootstrap(): Promise<{
  tasks: Array<{ id: string }>;
  taskTags: Array<{ task_id: string; tag_id: string }>;
  tasksTotal: number;
  tasksTruncated: boolean;
  user: { id: string };
}> {
  const response = await app.inject({
    method: "GET",
    url: "/api/bootstrap",
    headers: { cookie },
  });
  expect(response.statusCode).toBe(200);
  return response.json();
}

function insertTask(
  id: string,
  deletedAt: string | null,
): void {
  getDb()
    .prepare(
      `INSERT INTO tasks
         (id, user_id, title, status, priority, all_day, timezone,
          recurrence_mode, clamp_policy, missed_count, occurrence_seq,
          created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, 'open', 1, 1, 'UTC', 'schedule', 'skip', 0, 0,
               ?, ?, ?)`,
    )
    .run(
      id,
      ownerId,
      `cap task ${id}`,
      "2026-11-02T12:00:00.000Z",
      "2026-11-02T12:00:00.000Z",
      deletedAt,
    );
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-bootstrap-meta-"));
  process.env["NODE_ENV"] = "development";
  process.env["APP_URL"] = "http://127.0.0.1:4599";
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
  const setCookie = setup.headers["set-cookie"];
  const first = Array.isArray(setCookie) ? setCookie[0] : String(setCookie);
  cookie = String(first).split(";")[0]!;
});

afterAll(async () => {
  await app.close();
  const { closeDb } = await import("@morrow/db");
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("bootstrapTasksMeta (pure)", () => {
  it("flags truncation only when the total exceeds the returned rows", () => {
    expect(bootstrapTasksMeta(6_000, BOOTSTRAP_TASKS_LIMIT)).toEqual({
      tasksTotal: 6_000,
      tasksTruncated: true,
    });
    expect(bootstrapTasksMeta(5_000, 5_000)).toEqual({
      tasksTotal: 5_000,
      tasksTruncated: false,
    });
    expect(bootstrapTasksMeta(3, 3)).toEqual({
      tasksTotal: 3,
      tasksTruncated: false,
    });
  });

  it("falls back to the returned count for a malformed total", () => {
    expect(bootstrapTasksMeta(undefined, 2)).toEqual({
      tasksTotal: 2,
      tasksTruncated: false,
    });
    expect(bootstrapTasksMeta(-1, 2)).toEqual({
      tasksTotal: 2,
      tasksTruncated: false,
    });
  });
});

describe("GET /api/bootstrap task cap fields", () => {
  it("reports tasksTotal/tasksTruncated=false under the cap (deleted excluded)", async () => {
    const before = await apiBootstrap();
    ownerId = before.user.id;
    insertTask("boot-meta-deleted", "2026-11-02T12:00:00.000Z");

    const after = await apiBootstrap();
    expect(after.tasksTotal).toBe(after.tasks.length);
    expect(after.tasksTruncated).toBe(false);
    expect(after.tasksTotal).toBe(before.tasks.length);
  });

  it("reports tasksTruncated=true with the real total over the cap", async () => {
    const before = await apiBootstrap();
    const seedCount = BOOTSTRAP_TASKS_LIMIT + 1;
    const insert = getDb().transaction(() => {
      for (let i = 0; i < seedCount; i += 1) {
        insertTask(`boot-cap-${String(i).padStart(5, "0")}`, null);
      }
    });
    insert();

    const after = await apiBootstrap();
    expect(after.tasks.length).toBe(BOOTSTRAP_TASKS_LIMIT);
    expect(after.tasksTotal).toBe(before.tasks.length + seedCount);
    expect(after.tasksTruncated).toBe(true);

    // PERF-1: taskTags must be restricted to the capped task set. Tag one
    // in-cap task (first returned row) and the single overflow seed task
    // (the seeded id missing from the capped list); only the in-cap pair
    // may appear in bootstrap taskTags.
    ownerId = before.user.id;
    const returnedIds = new Set(after.tasks.map((task) => task.id));
    const seedIds = Array.from(
      { length: seedCount },
      (_, i) => `boot-cap-${String(i).padStart(5, "0")}`,
    );
    const overflowId = seedIds.find((id) => !returnedIds.has(id));
    expect(overflowId).toBeTruthy();
    const inCapId = after.tasks[0]!.id;
    const now = "2026-11-02T12:00:00.000Z";
    const insertTag = getDb().prepare(
      `INSERT INTO tags (id, user_id, name, color, rev, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, NULL, 1, ?, ?, NULL)`,
    );
    insertTag.run("boot-cap-tag-in", ownerId, "cap-in", now, now);
    insertTag.run(
      "boot-cap-tag-overflow",
      ownerId,
      "cap-overflow",
      now,
      now,
    );
    const insertTaskTag = getDb().prepare(
      "INSERT INTO task_tags (task_id, tag_id, created_at) VALUES (?, ?, ?)",
    );
    insertTaskTag.run(inCapId, "boot-cap-tag-in", now);
    insertTaskTag.run(overflowId!, "boot-cap-tag-overflow", now);

    const tagged = await apiBootstrap();
    expect(tagged.taskTags).toContainEqual({
      task_id: inCapId,
      tag_id: "boot-cap-tag-in",
    });
    expect(tagged.taskTags).not.toContainEqual({
      task_id: overflowId,
      tag_id: "boot-cap-tag-overflow",
    });
    expect(
      tagged.taskTags.some((row) => row.task_id === overflowId),
    ).toBe(false);
  });
});
