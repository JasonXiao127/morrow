/**
 * Server-side mirror hardening for web audit finding 10.
 *
 * - PATCH converting a timed task to all-day without an explicit timezone
 *   clears a legacy pinned task timezone so reminder derivation and account
 *   timezone rebases use the account/fallback zone.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";

const PASSWORD = "correct-horse-battery-staple-88";
const SETUP_TOKEN = "test-setup-token-mirror-01";

let dir = "";
let app: FastifyInstance;
let cookie = "";
const savedEnv: Record<string, string | undefined> = {};

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return String(first).split(";")[0] as string;
}

async function api(
  method: string,
  url: string,
  opts: { payload?: unknown; headers?: Record<string, string> } = {},
) {
  return app.inject({
    method: method as "GET",
    url,
    headers: { cookie, ...(opts.headers ?? {}) },
    payload: opts.payload,
  });
}

beforeAll(async () => {
  for (const key of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[key] = process.env[key];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-mirror-hardening-"));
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
  cookie = cookieOf(setup);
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

describe("PATCH all-day conversion clears legacy task timezone", () => {
  it("clears an omitted timezone when allDay becomes true and rebases reminders to the account zone", async () => {
    const id = newId();
    const date = "2027-06-15";
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Timed task converted to all-day",
        dueAt: `${date}T15:00:00.000Z`,
        timezone: "America/New_York",
        reminderTimeLocal: "09:00:00",
      },
    });
    expect(created.statusCode).toBe(201);
    const createdBody = created.json() as { rev: number; timezone: string };
    expect(createdBody.timezone).toBe("America/New_York");

    const converted = await api("PATCH", `/api/tasks/${id}`, {
      payload: {
        allDay: true,
        dueAt: null,
        dueDate: date,
        reminderTimeLocal: "09:00:00",
      },
      headers: { "if-match": `"rev-${createdBody.rev}"` },
    });
    expect(converted.statusCode).toBe(200);
    const body = converted.json() as {
      all_day: number;
      due_at: string | null;
      due_date: string | null;
      timezone: string | null;
      remind_at: string | null;
    };
    expect(body.all_day).toBe(1);
    expect(body.due_at).toBeNull();
    expect(body.due_date).toBe(date);
    expect(body.timezone).toBeNull();
    expect(body.remind_at).toBe(`${date}T09:00:00.000Z`);

    const tzChange = await api("PATCH", "/api/me", {
      payload: { timezone: "Asia/Tokyo" },
    });
    expect(tzChange.statusCode).toBe(200);
    const after = await api("GET", `/api/tasks/${id}`);
    expect(after.statusCode).toBe(200);
    expect((after.json() as { remind_at: string }).remind_at).toBe(
      `${date}T00:00:00.000Z`,
    );

    // Restore the shared account timezone for any later tests in this file.
    const reset = await api("PATCH", "/api/me", {
      payload: { timezone: "UTC" },
    });
    expect(reset.statusCode).toBe(200);
  });

  it("keeps an explicitly supplied timezone on an all-day PATCH", async () => {
    const id = newId();
    const date = "2027-06-16";
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Timed task with explicit all-day timezone",
        dueAt: `${date}T15:00:00.000Z`,
        timezone: "America/New_York",
      },
    });
    expect(created.statusCode).toBe(201);
    const createdBody = created.json() as { rev: number };

    const converted = await api("PATCH", `/api/tasks/${id}`, {
      payload: {
        allDay: true,
        dueAt: null,
        dueDate: date,
        timezone: "America/New_York",
      },
      headers: { "if-match": `"rev-${createdBody.rev}"` },
    });
    expect(converted.statusCode).toBe(200);
    const body = converted.json() as { all_day: number; timezone: string };
    expect(body.all_day).toBe(1);
    expect(body.timezone).toBe("America/New_York");
  });

  it("preserves an existing all-day task's pinned timezone when a PATCH echoes allDay without timezone", async () => {
    const id = newId();
    const date = "2027-06-17";
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Pinned all-day reminder",
        allDay: true,
        dueDate: date,
        timezone: "America/New_York",
        reminderTimeLocal: "09:00:00",
      },
    });
    expect(created.statusCode).toBe(201);
    const createdBody = created.json() as {
      rev: number;
      timezone: string;
      remind_at: string;
    };
    expect(createdBody.timezone).toBe("America/New_York");
    expect(createdBody.remind_at).toBe(`${date}T13:00:00.000Z`);

    const patched = await api("PATCH", `/api/tasks/${id}`, {
      payload: { allDay: true, title: "Pinned all-day reminder renamed" },
      headers: { "if-match": `"rev-${createdBody.rev}"` },
    });
    expect(patched.statusCode).toBe(200);
    const body = patched.json() as {
      timezone: string | null;
      remind_at: string | null;
    };
    expect(body.timezone).toBe("America/New_York");
    expect(body.remind_at).toBe(`${date}T13:00:00.000Z`);
  });
});
