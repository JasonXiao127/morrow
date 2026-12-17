/**
 * M1 capture parser tests (§5 `POST /api/capture/parse`, §11 M1).
 *
 * The deterministic parser is pinned with a fixed clock (direct unit calls)
 * plus HTTP contract checks: 503 with the M4 flag when AI is requested,
 * 400 on empty text, and timezone validation.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb, getDb } from "@morrow/db";
import { resolveAllDayReminder } from "@morrow/shared";
import {
  effectiveCaptureReminderTimeLocal,
  extractAddrSpec,
} from "../src/captureTokens.js";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import { parseCapture } from "../src/captureParse.js";

const PASSWORD = "correct-horse-battery-staple-99";
const SETUP_TOKEN = "test-setup-token-capture-01";

// Wednesday 2026-11-04 10:00 UTC — pins weekday/date expectations.
const FIXED_NOW = new Date("2026-11-04T10:00:00.000Z");

let dir = "";
let app: FastifyInstance;
let cookie = "";
const savedEnv: Record<string, string | undefined> = {};

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  expect(first).toBeTruthy();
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
  for (const k of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[k] = process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-m1-capture-"));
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

describe("parseCapture (deterministic, fixed clock)", () => {
  it("parses 'tomorrow 9am' as a timed task", () => {
    const out = parseCapture("Buy milk tomorrow 9am", "UTC", FIXED_NOW);
    expect(out.title).toBe("Buy milk");
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.dueDate).toBeNull();
    expect(out.allDay).toBe(false);
    expect(out.remindAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.rrule).toBeNull();
    expect(out.confidence).toBeGreaterThan(0.6);
  });

  it("resolves a bare weekday to its date (all-day)", () => {
    const out = parseCapture("Water the plants Fri", "UTC", FIXED_NOW);
    expect(out.title).toBe("Water the plants");
    expect(out.dueDate).toBe("2026-11-06");
    expect(out.allDay).toBe(true);
    expect(out.reminderTimeLocal).toBe("09:00:00");
  });

  it("parses relative 'in 2h' as timed", () => {
    const out = parseCapture("Call mom in 2h", "UTC", FIXED_NOW);
    expect(out.title).toBe("Call mom");
    expect(out.dueAt).toBe("2026-11-04T12:00:00.000Z");
    expect(out.allDay).toBe(false);
  });

  it("parses 'everyday' as a daily series", () => {
    const out = parseCapture("Standup everyday", "UTC", FIXED_NOW);
    expect(out.title).toBe("Standup");
    expect(out.rrule).toBe("RRULE:FREQ=DAILY");
    expect(out.dtstartLocal).toBe("2026-11-04T09:00:00");
    expect(out.dueDate).toBe("2026-11-04");
    expect(out.allDay).toBe(true);
  });

  it("anchors 'every Mon' on the coming Monday, not today", () => {
    const out = parseCapture("Gym every Mon", "UTC", FIXED_NOW);
    expect(out.title).toBe("Gym");
    expect(out.rrule).toBe("RRULE:FREQ=WEEKLY;BYDAY=MO");
    expect(out.dueDate).toBe("2026-11-09");
    expect(out.dtstartLocal).toBe("2026-11-09T09:00:00");
  });

  it("parses 'remind me 15m before' as a -15 offset with a shifted remindAt", () => {
    const out = parseCapture(
      "Call Sam tomorrow at 9am remind me 15m before",
      "UTC",
      FIXED_NOW,
    );
    expect(out.title).toBe("Call Sam");
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.remindOffsetMinutes).toBe(-15);
    // Parser shifts the absolute reminder once; consumers must not shift again.
    expect(out.remindAt).toBe("2026-11-05T08:45:00.000Z");
  });

  it("extracts priority #p1 and list @name", () => {
    const out = parseCapture("Read #p1 @home", "UTC", FIXED_NOW);
    expect(out.title).toBe("Read");
    expect(out.priority).toBe(4);
    expect(out.listName).toBe("home");
    expect(out.dueAt).toBeNull();
    expect(out.dueDate).toBeNull();
  });
});

describe("POST /api/capture/parse (contract)", () => {
  it("serves the deterministic parser over HTTP", async () => {
    const res = await api("POST", "/api/capture/parse", {
      payload: { text: "Buy milk tomorrow 9am", timezone: "UTC" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    expect(typeof body["title"]).toBe("string");
    expect(body["dueAt"]).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(typeof body["confidence"]).toBe("number");
  });

  it("returns 503 with the M4 flag when AI is requested (no LLM call)", async () => {
    const res = await api("POST", "/api/capture/parse", {
      payload: { text: "Buy milk tomorrow", ai: true },
    });
    expect(res.statusCode).toBe(503);
    expect(res.headers["x-morrow-m4"]).toBe("capture-ai");
    expect((res.json() as { code?: string }).code).toBe("ai_unavailable");
  });

  it("rejects empty text and unknown timezones", async () => {
    const empty = await api("POST", "/api/capture/parse", {
      payload: { text: "   " },
    });
    expect(empty.statusCode).toBe(400);
    const badTz = await api("POST", "/api/capture/parse", {
      payload: { text: "Buy milk", timezone: "Mars/Olympus" },
    });
    expect(badTz.statusCode).toBe(400);
  });

  it("rejects NUL-containing text with 400 invalid_text, not 500", async () => {
    // The shared parser deliberately throws RangeError on NUL (pinned in
    // @morrow/shared); the route must translate it to a typed 400.
    const res = await api("POST", "/api/capture/parse", {
      payload: { text: "buy\u0000milk tomorrow", timezone: "UTC" },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code?: string; detail?: string };
    expect(body.code).toBe("invalid_text");
    expect(body.detail).toMatch(/NUL/);
  });

  it("rejects an unknown timezone on the AI path with a typed code", async () => {
    // mode=auto takes the assistant preHandler; an invalid zone used to reach
    // the Temporal polyfill and surface as an unhandled 500.
    const res = await api("POST", "/api/capture/parse", {
      payload: { text: "Buy milk tomorrow", mode: "auto", timezone: "Mars/Olympus" },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code?: string }).code).toBe("invalid_timezone");
  });
});

describe("capture-token quick create with a reminder offset", () => {
  it("stores remindOffsetMinutes=-15 for 'remind me 15m before' without double-shifting remind_at", async () => {
    const created = await api("POST", "/api/capture/tokens", {
      payload: { name: "Offset shortcuts" },
    });
    expect(created.statusCode).toBe(201);
    const token = (created.json() as { token: string }).token;

    const quick = await app.inject({
      method: "POST",
      url: "/api/capture/quick",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        text: "Call Sam tomorrow at 9am remind me 15m before",
        timezone: "UTC",
      },
    });
    expect(quick.statusCode).toBe(201);
    const body = quick.json() as {
      task: {
        title: string;
        due_at: string;
        remind_at: string;
        remind_offset_minutes: number;
      };
      parsed: { remindOffsetMinutes: number; remindAt: string };
    };
    expect(body.parsed.remindOffsetMinutes).toBe(-15);
    expect(body.task.remind_offset_minutes).toBe(-15);
    // Explicit parser remindAt (due - 15m) is stored as-is: applying the
    // offset again on top would land at due - 30m.
    const expectedRemindAt = new Date(
      Date.parse(body.task.due_at) - 15 * 60_000,
    ).toISOString();
    expect(body.task.remind_at).toBe(expectedRemindAt);
    expect(body.task.remind_at).toBe(body.parsed.remindAt);

    const stored = getDb()
      .prepare(
        "SELECT remind_offset_minutes FROM tasks WHERE title = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(body.task.title) as { remind_offset_minutes: number } | undefined;
    expect(stored?.remind_offset_minutes).toBe(-15);
  });
});

describe("effectiveCaptureReminderTimeLocal (unit)", () => {
  it("substitutes the setting only for the parser all-day default", () => {
    expect(
      effectiveCaptureReminderTimeLocal(
        { allDay: true, remindAt: null, reminderTimeLocal: "09:00:00" },
        "07:30:00",
      ),
    ).toBe("07:30:00");
  });

  it("preserves an explicit non-default reminderTimeLocal", () => {
    // The shared parser never yields a non-default all-day value (explicit
    // reminder-at-time phrases parse as timed), so this pins the guard at
    // unit level rather than through capture prose.
    expect(
      effectiveCaptureReminderTimeLocal(
        { allDay: true, remindAt: null, reminderTimeLocal: "21:00:00" },
        "07:30:00",
      ),
    ).toBe("21:00:00");
  });

  it("leaves timed parses and explicit remindAt untouched", () => {
    expect(
      effectiveCaptureReminderTimeLocal(
        {
          allDay: false,
          remindAt: "2026-11-05T09:00:00.000Z",
          reminderTimeLocal: null,
        },
        "07:30:00",
      ),
    ).toBeNull();
    expect(
      effectiveCaptureReminderTimeLocal(
        {
          allDay: true,
          remindAt: "2026-11-05T05:00:00.000Z",
          reminderTimeLocal: "09:00:00",
        },
        "07:30:00",
      ),
    ).toBe("09:00:00");
  });

  it("keeps the parser default while the setting is unset (null)", () => {
    expect(
      effectiveCaptureReminderTimeLocal(
        { allDay: true, remindAt: null, reminderTimeLocal: "09:00:00" },
        null,
      ),
    ).toBe("09:00:00");
  });
});

describe("capture-token quick create honors defaultRemindTime (all-day)", () => {
  // Account timezone is UTC (setup above), so 07:30 local = 07:30Z on the
  // due date. The `it` order matters: the unset case runs before the setting
  // is written (tests in a suite run sequentially).
  type QuickBody = {
    task: {
      id: string;
      all_day: number;
      due_date: string | null;
      due_at: string | null;
      remind_at: string | null;
      reminder_time_local: string | null;
      remind_offset_minutes: number | null;
    };
    parsed: {
      allDay: boolean;
      reminderTimeLocal: string | null;
      remindOffsetMinutes: number | null;
    };
  };

  async function makeToken(name: string): Promise<string> {
    const created = await api("POST", "/api/capture/tokens", {
      payload: { name },
    });
    expect(created.statusCode).toBe(201);
    return (created.json() as { token: string }).token;
  }

  async function quick(token: string, text: string): Promise<QuickBody> {
    const res = await app.inject({
      method: "POST",
      url: "/api/capture/quick",
      headers: { authorization: `Bearer ${token}` },
      payload: { text, timezone: "UTC" },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json() as QuickBody;
  }

  it("keeps the parser 09:00 reminder while the setting is unset", async () => {
    const token = await makeToken("Default remind unset");
    const body = await quick(token, "Submit report tomorrow");
    expect(body.parsed.allDay).toBe(true);
    expect(body.parsed.reminderTimeLocal).toBe("09:00:00");
    expect(body.task.due_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(body.task.reminder_time_local).toBe("09:00:00");
    expect(body.task.remind_at).toBe(`${body.task.due_date}T09:00:00.000Z`);
  });

  it("arms a new all-day capture at the 07:30 setting once it is set", async () => {
    const patch = await api("PATCH", "/api/settings", {
      payload: { defaultRemindTime: "07:30" },
    });
    expect(patch.statusCode).toBe(200);

    const token = await makeToken("Default remind set");
    const body = await quick(token, "Submit report tomorrow");
    expect(body.task.all_day).toBe(1);
    expect(body.task.due_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(body.task.reminder_time_local).toBe("07:30:00");
    expect(body.task.remind_at).toBe(`${body.task.due_date}T07:30:00.000Z`);
    // The parser output reported to the caller is still the raw parse.
    expect(body.parsed.reminderTimeLocal).toBe("09:00:00");

    const stored = getDb()
      .prepare(
        "SELECT reminder_time_local, remind_at FROM tasks WHERE id = ?",
      )
      .get(body.task.id) as
      | { reminder_time_local: string; remind_at: string }
      | undefined;
    expect(stored?.reminder_time_local).toBe("07:30:00");
    expect(stored?.remind_at).toBe(`${body.task.due_date}T07:30:00.000Z`);
  });

  it("applies the same default on the inbound-email path", async () => {
    const token = await makeToken("Default remind email");
    const res = await app.inject({
      method: "POST",
      url: "/api/inbound/email",
      headers: { authorization: `Bearer ${token}` },
      payload: { subject: "File taxes tomorrow" },
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as QuickBody;
    expect(body.task.all_day).toBe(1);
    expect(body.task.reminder_time_local).toBe("07:30:00");
    expect(body.task.remind_at).toBe(`${body.task.due_date}T07:30:00.000Z`);
  });

  it("leaves timed captures unchanged while the setting is set", async () => {
    const token = await makeToken("Default remind timed");
    const body = await quick(token, "Call Sam tomorrow at 9am");
    expect(body.task.all_day).toBe(0);
    expect(body.task.reminder_time_local).toBeNull();
    expect(body.task.due_at).toMatch(/T09:00:00\.000Z$/);
    expect(body.task.remind_at).toBe(body.task.due_at);
  });

  it("applies a parsed offset on top of the setting-derived time", async () => {
    const token = await makeToken("Default remind offset");
    const body = await quick(
      token,
      "Submit report tomorrow remind me 30m before",
    );
    expect(body.parsed.remindOffsetMinutes).toBe(-30);
    expect(body.task.remind_offset_minutes).toBe(-30);
    expect(body.task.reminder_time_local).toBe("07:30:00");
    expect(body.task.remind_at).toBe(`${body.task.due_date}T07:00:00.000Z`);
  });
});

describe("capture-token quick create rejects NUL text", () => {
  it("returns 400 invalid_text and creates no task", async () => {
    const created = await api("POST", "/api/capture/tokens", {
      payload: { name: "NUL shortcuts" },
    });
    expect(created.statusCode).toBe(201);
    const token = (created.json() as { token: string }).token;

    const countBefore = (
      getDb().prepare("SELECT COUNT(*) AS n FROM tasks").get() as {
        n: number;
      }
    ).n;

    const quick = await app.inject({
      method: "POST",
      url: "/api/capture/quick",
      headers: { authorization: `Bearer ${token}` },
      payload: { text: "buy\u0000milk tomorrow", timezone: "UTC" },
    });
    expect(quick.statusCode).toBe(400);
    const body = quick.json() as { code?: string; detail?: string };
    expect(body.code).toBe("invalid_text");
    expect(body.detail).toMatch(/NUL/);

    const countAfter = (
      getDb().prepare("SELECT COUNT(*) AS n FROM tasks").get() as {
        n: number;
      }
    ).n;
    expect(countAfter).toBe(countBefore);
  });
});

describe("capture-token quick create enforces the task title schema", () => {
  it("rejects overlong and control-character titles with 400 and creates no task", async () => {
    const created = await api("POST", "/api/capture/tokens", {
      payload: { name: "Title schema shortcuts" },
    });
    expect(created.statusCode).toBe(201);
    const token = (created.json() as { token: string }).token;
    const countBefore = (
      getDb().prepare("SELECT COUNT(*) AS n FROM tasks").get() as {
        n: number;
      }
    ).n;

    for (const text of [
      "x".repeat(1201),
      "Hello \u0001 world",
    ]) {
      const quick = await app.inject({
        method: "POST",
        url: "/api/capture/quick",
        headers: { authorization: `Bearer ${token}` },
        payload: { text, timezone: "UTC" },
      });
      expect(quick.statusCode, text.slice(0, 20)).toBe(400);
      expect((quick.json() as { code?: string }).code).toBe("invalid_title");
    }

    const countAfter = (
      getDb().prepare("SELECT COUNT(*) AS n FROM tasks").get() as {
        n: number;
      }
    ).n;
    expect(countAfter).toBe(countBefore);
  });
});

describe("inbound From allowlist matching", () => {
  it("extracts the addr-spec from a display-name header", () => {
    expect(extractAddrSpec("Sam Jones <sam@example.test>")).toBe(
      "sam@example.test",
    );
    expect(extractAddrSpec(" <sam@example.test> ")).toBe("sam@example.test");
    expect(extractAddrSpec("sam@example.test")).toBe("sam@example.test");
  });

  it("fails closed on anything that is not an address", () => {
    expect(extractAddrSpec("")).toBe("");
    expect(extractAddrSpec("not an address")).toBe("");
    expect(extractAddrSpec("<broken")).toBe("");
  });

  it("rejects multi-address and trailing-address headers", () => {
    expect(
      extractAddrSpec("<allowed@example.test>, <attacker@example.test>"),
    ).toBe("");
    expect(
      extractAddrSpec("Allowed <allowed@example.test> <attacker@example.test>"),
    ).toBe("");
  });
});

describe("capture task timezone inheritance", () => {
  it("leaves omitted capture timezones null and rebases them on account change", async () => {
    const tokenRes = await api("POST", "/api/capture/tokens", {
      payload: { name: "Timezone inheritance" },
    });
    expect(tokenRes.statusCode).toBe(201);
    const token = (tokenRes.json() as { token: string }).token;
    const auth = { authorization: `Bearer ${token}` };

    const quickRes = await app.inject({
      method: "POST",
      url: "/api/capture/quick",
      headers: auth,
      payload: { text: "Submit report tomorrow" },
    });
    expect(quickRes.statusCode, quickRes.body).toBe(201);
    const quickId = (quickRes.json() as { task: { id: string } }).task.id;

    const emailRes = await app.inject({
      method: "POST",
      url: "/api/inbound/email",
      headers: auth,
      payload: { subject: "File taxes tomorrow" },
    });
    expect(emailRes.statusCode, emailRes.body).toBe(201);
    const emailId = (emailRes.json() as { task: { id: string } }).task.id;

    const explicitRes = await app.inject({
      method: "POST",
      url: "/api/capture/quick",
      headers: auth,
      payload: { text: "Explicit zone tomorrow", timezone: "UTC" },
    });
    expect(explicitRes.statusCode, explicitRes.body).toBe(201);
    const explicitId = (explicitRes.json() as { task: { id: string } }).task
      .id;

    type Row = {
      timezone: string | null;
      due_date: string;
      reminder_time_local: string;
      remind_at: string;
    };
    const readRow = (id: string): Row =>
      getDb()
        .prepare(
          "SELECT timezone, due_date, reminder_time_local, remind_at FROM tasks WHERE id = ?",
        )
        .get(id) as Row;
    const quickBefore = readRow(quickId);
    const emailBefore = readRow(emailId);
    const explicitBefore = readRow(explicitId);
    expect(quickBefore.timezone).toBeNull();
    expect(emailBefore.timezone).toBeNull();
    expect(explicitBefore.timezone).toBe("UTC");
    expect(quickBefore.remind_at).toBe(
      resolveAllDayReminder(
        quickBefore.due_date,
        quickBefore.reminder_time_local,
        "UTC",
      ).instantIso,
    );

    try {
      const patched = await api("PATCH", "/api/me", {
        payload: { timezone: "Asia/Tokyo" },
      });
      expect(patched.statusCode).toBe(200);
      const quickAfter = readRow(quickId);
      const emailAfter = readRow(emailId);
      expect(quickAfter.timezone).toBeNull();
      expect(emailAfter.timezone).toBeNull();
      expect(quickAfter.remind_at).toBe(
        resolveAllDayReminder(
          quickAfter.due_date,
          quickAfter.reminder_time_local,
          "Asia/Tokyo",
        ).instantIso,
      );
      expect(emailAfter.remind_at).toBe(
        resolveAllDayReminder(
          emailAfter.due_date,
          emailAfter.reminder_time_local,
          "Asia/Tokyo",
        ).instantIso,
      );
      expect(readRow(explicitId)).toEqual(explicitBefore);
    } finally {
      await api("PATCH", "/api/me", { payload: { timezone: "UTC" } });
    }
  });
});
