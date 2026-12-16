/**
 * `defaultRemindTime` setting wiring (creation-time derivation):
 *
 * An all-day POST /api/tasks with neither `reminderTimeLocal` nor an
 * explicit `remindAt` must arm at the user's setting in the account
 * timezone instead of the hardcoded 09:00. Explicit values always win;
 * existing tasks keep the time they were created with.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb } from "@morrow/db";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";

const PASSWORD = "correct-horse-battery-staple-99";
const SETUP_TOKEN = "test-setup-token-defremind-01";

let dir = "";
let app: FastifyInstance;
let cookie = "";
const savedEnv: Record<string, string | undefined> = {};

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  expect(first(raw)).toBeTruthy();
  return String(first(raw)).split(";")[0] as string;
}
function first(raw: unknown): string | undefined {
  return Array.isArray(raw) ? (raw[0] as string) : (raw as string | undefined);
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

async function createTask(payload: Record<string, unknown>) {
  const res = await api("POST", "/api/tasks", { payload });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as Record<string, unknown>;
}

beforeAll(async () => {
  for (const k of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[k] = process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-default-remind-"));
  process.env["DATABASE_PATH"] = join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = join(dir, "secrets");
  resetConfigCache();
  closeDb();
  app = await buildApp();
  // Non-UTC account timezone proves the setting resolves in the account
  // zone: February in New York is EST (UTC-5), so 07:30 local = 12:30Z.
  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "America/New_York" },
  });
  expect(setup.statusCode).toBe(201);
  cookie = cookieOf(setup);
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

describe("defaultRemindTime creation-time derivation", () => {
  let beforeSettingId = "";

  it("arms a new all-day task at 09:00 account-tz while the setting is unset", async () => {
    const body = await createTask({
      title: "Before setting",
      allDay: true,
      dueDate: "2027-02-01",
    });
    beforeSettingId = body["id"] as string;
    expect(body["remind_at"]).toBe("2027-02-01T14:00:00.000Z");
    expect(body["reminder_time_local"]).toBeNull();
  });

  it("uses the setting for new all-day tasks once it is set", async () => {
    const patch = await api("PATCH", "/api/settings", {
      payload: { defaultRemindTime: "07:30" },
    });
    expect(patch.statusCode).toBe(200);

    const body = await createTask({
      title: "After setting",
      allDay: true,
      dueDate: "2027-02-01",
    });
    expect(body["remind_at"]).toBe("2027-02-01T12:30:00.000Z");
    // Persisted so recurrence re-arm / PATCH recompute keep creation time.
    expect(body["reminder_time_local"]).toBe("07:30:00");
  });

  it("leaves tasks created before a later setting change unchanged", async () => {
    const patch = await api("PATCH", "/api/settings", {
      payload: { defaultRemindTime: "06:15" },
    });
    expect(patch.statusCode).toBe(200);
    try {
      const fetched = await api("GET", `/api/tasks/${beforeSettingId}`);
      expect(fetched.statusCode).toBe(200);
      expect((fetched.json() as Record<string, unknown>)["remind_at"]).toBe(
        "2027-02-01T14:00:00.000Z",
      );
      const created = await createTask({
        title: "Created under 06:15",
        allDay: true,
        dueDate: "2027-02-01",
      });
      expect(created["remind_at"]).toBe("2027-02-01T11:15:00.000Z");
    } finally {
      const restore = await api("PATCH", "/api/settings", {
        payload: { defaultRemindTime: "07:30" },
      });
      expect(restore.statusCode).toBe(200);
    }
  });

  it("lets an explicit reminderTimeLocal win over the setting", async () => {
    const body = await createTask({
      title: "Explicit time",
      allDay: true,
      dueDate: "2027-02-01",
      reminderTimeLocal: "21:00:00",
    });
    expect(body["remind_at"]).toBe("2027-02-02T02:00:00.000Z");
    expect(body["reminder_time_local"]).toBe("21:00:00");
  });

  it("lets an explicit remindAt win over the setting", async () => {
    const body = await createTask({
      title: "Explicit instant",
      allDay: true,
      dueDate: "2027-02-01",
      remindAt: "2027-02-01T05:00:00.000Z",
    });
    expect(body["remind_at"]).toBe("2027-02-01T05:00:00.000Z");
    // No setting-derived wall time is persisted behind an explicit instant.
    expect(body["reminder_time_local"]).toBeNull();
  });

  it("keeps explicit remindAt:null meaning no reminder (API semantics)", async () => {
    const body = await createTask({
      title: "Deliberately unarmed",
      allDay: true,
      dueDate: "2027-02-01",
      remindAt: null,
    });
    expect(body["remind_at"]).toBeNull();
    expect(body["reminder_time_local"]).toBeNull();
  });

  it("applies a reminder offset on top of the setting-derived time", async () => {
    const body = await createTask({
      title: "Offset on setting",
      allDay: true,
      dueDate: "2027-02-01",
      remindOffsetMinutes: -30,
    });
    expect(body["remind_at"]).toBe("2027-02-01T12:00:00.000Z");
    expect(body["reminder_time_local"]).toBe("07:30:00");
    expect(body["remind_offset_minutes"]).toBe(-30);
  });

  it("does not affect timed tasks", async () => {
    const body = await createTask({
      title: "Timed",
      dueAt: "2027-02-01T17:00:00.000Z",
    });
    expect(body["remind_at"]).toBe("2027-02-01T17:00:00.000Z");
    expect(body["reminder_time_local"]).toBeNull();
  });
});
