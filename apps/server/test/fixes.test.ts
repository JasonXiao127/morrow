/**
 * Regression tests for the reliability bundle (2026-11 QA).
 *
 * Covers the cross-cutting fixes: idempotency-key validation, strict numeric
 * cursors, keyset search paging, account-timezone reminder rebase, terminal
 * task status guards, the capture parser, settings wall-time guards, ICS
 * SEQUENCE bounds, subtask rebalance/cap, and tag activity.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb, getDb } from "@morrow/db";
import { newId, resolveWallTime } from "@morrow/shared";
import {
  TaskStore,
  applyProposal,
  createProposal,
  normalizeItemOperations,
} from "@morrow/agent";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import { enqueueDueWork } from "../src/scheduler.js";
import { parseCapture } from "../src/captureParse.js";
import { validateSettingValue } from "../src/settingsGuards.js";
import { parseIcsFile } from "../src/icsImport.js";

const PASSWORD = "correct-horse-battery-staple-77";
const SETUP_TOKEN = "test-setup-token-fixes-01";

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

function shiftDay(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

function insertPendingDelivery(taskId: string): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO deliveries
         (id, task_id, occurrence_key, kind, channel, subscription_id,
          status, attempts, rev, created_at, updated_at)
       VALUES (?, ?, ?, 'reminder', 'webpush', '', 'pending', 0, 1, ?, ?)`,
    )
    .run(newId(), taskId, newId(), now, now);
}

function pendingCount(taskId: string): number {
  return (
    getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM deliveries
          WHERE task_id = ? AND status IN ('pending', 'retry')`,
      )
      .get(taskId) as { n: number }
  ).n;
}

beforeAll(async () => {
  for (const key of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[key] = process.env[key];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-fixes-"));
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

describe("idempotency key validation", () => {
  it("rejects a key longer than 128 characters and writes nothing", async () => {
    const key = "k".repeat(129);
    const setup = await app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
      headers: { "idempotency-key": key },
    });
    expect(setup.statusCode).toBe(400);
    expect((setup.json() as { code?: string }).code).toBe(
      "invalid_idempotency_key",
    );

    const before = (
      getDb().prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }
    ).n;
    const create = await api("POST", "/api/tasks", {
      payload: { title: "Must not be created" },
      headers: { "idempotency-key": key },
    });
    expect(create.statusCode).toBe(400);
    const after = (
      getDb().prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }
    ).n;
    expect(after).toBe(before);
  });

  it("still accepts a 128-character key", async () => {
    const res = await api("POST", "/api/tasks", {
      payload: { title: "Key at the limit" },
      headers: { "idempotency-key": "k".repeat(128) },
    });
    expect(res.statusCode).toBe(201);
  });
});

describe("cursor and activity-id validation", () => {
  it("rejects non-integer cursors and activity ids", async () => {
    expect((await api("GET", "/api/tasks?view=all&cursor=1.5")).statusCode).toBe(
      400,
    );
    expect((await api("GET", "/api/tasks?view=all&cursor=0x10")).statusCode).toBe(
      400,
    );
    expect((await api("GET", "/api/search?q=x&cursor=1.5")).statusCode).toBe(400);
    expect((await api("POST", "/api/activity/1.5/undo")).statusCode).toBe(400);
  });
});

describe("keyset search paging", () => {
  it("does not duplicate or skip rows when a newer match is inserted", async () => {
    const marker = `keyset-${newId()}`;
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const id = newId();
      ids.push(id);
      const created = await api("POST", "/api/tasks", {
        payload: { id, title: `${marker} ${i}`, notes: marker },
      });
      expect(created.statusCode).toBe(201);
    }

    const first = await api("GET", `/api/search?q=${marker}&limit=2`);
    expect(first.statusCode).toBe(200);
    const firstBody = first.json() as {
      items: Array<{ id: string }>;
      next: string | null;
    };
    expect(firstBody.items).toHaveLength(2);
    expect(firstBody.next).toBeTruthy();

    // A newer matching row lands between page reads. The offset cursor used to
    // shift page 2 by one and repeat a row.
    await api("POST", "/api/tasks", {
      payload: { title: `${marker} newest`, notes: marker },
    });

    const seen = new Set(firstBody.items.map((task) => task.id));
    let cursor = firstBody.next;
    while (cursor) {
      const page = await api(
        "GET",
        `/api/search?q=${marker}&limit=2&cursor=${encodeURIComponent(cursor)}`,
      );
      expect(page.statusCode).toBe(200);
      const body = page.json() as {
        items: Array<{ id: string }>;
        next: string | null;
      };
      for (const task of body.items) {
        expect(seen.has(task.id)).toBe(false);
        seen.add(task.id);
      }
      cursor = body.next;
    }
    for (const id of ids) expect(seen.has(id)).toBe(true);
  });
});

describe("account timezone rebase", () => {
  it("re-resolves inherited reminders and clears pending deliveries", async () => {    const id = newId();
    const tomorrow = shiftDay(1);
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Inherited timezone series",
        dueAt: `${tomorrow}T09:00:00.000Z`,
        rrule: "FREQ=DAILY",
        dtstartLocal: `${tomorrow}T09:00:00`,
        // no timezone: inherits the account zone (UTC).
      },
    });
    expect(created.statusCode).toBe(201);
    insertPendingDelivery(id);
    expect(pendingCount(id)).toBe(1);

    const patched = await api("PATCH", "/api/me", {
      payload: { timezone: "Asia/Tokyo" },
    });
    expect(patched.statusCode).toBe(200);

    const row = getDb()
      .prepare("SELECT next_occurrence_at, remind_at FROM tasks WHERE id = ?")
      .get(id) as { next_occurrence_at: string; remind_at: string };
    expect(row.next_occurrence_at).toBe(`${tomorrow}T00:00:00.000Z`);
    expect(row.remind_at).toBe(`${tomorrow}T00:00:00.000Z`);
    expect(pendingCount(id)).toBe(0);

    const activity = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM activity WHERE action = 'user.timezone'",
      )
      .get() as { n: number };
    expect(activity.n).toBeGreaterThan(0);
  });

  it("normalizes HH:mm stored reminder times during account timezone rebase", async () => {
    const resetTz = await api("PATCH", "/api/me", {
      payload: { timezone: "UTC" },
    });
    expect(resetTz.statusCode).toBe(200);
    const id = newId();
    const dueDate = shiftDay(1);
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "HH:mm all-day reminder",
        allDay: true,
        dueDate,
        reminderTimeLocal: "09:00:00",
      },
    });
    expect(created.statusCode).toBe(201);
    // Simulate a legacy/API writer that stored HH:mm without seconds.
    getDb()
      .prepare("UPDATE tasks SET reminder_time_local = '09:00' WHERE id = ?")
      .run(id);
    const before = getDb()
      .prepare("SELECT remind_at FROM tasks WHERE id = ?")
      .get(id) as { remind_at: string };
    expect(before.remind_at).toBe(`${dueDate}T09:00:00.000Z`);

    const patched = await api("PATCH", "/api/me", {
      payload: { timezone: "Asia/Tokyo" },
    });
    expect(patched.statusCode).toBe(200);
    const after = getDb()
      .prepare("SELECT remind_at FROM tasks WHERE id = ?")
      .get(id) as { remind_at: string };
    expect(after.remind_at).toBe(`${dueDate}T00:00:00.000Z`);
  });

  it("re-resolves a task-level timezone change without rewinding the series", async () => {
    const id = newId();
    const tomorrow = shiftDay(1);
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Explicit UTC series",
        dueAt: `${tomorrow}T09:00:00.000Z`,
        rrule: "FREQ=DAILY",
        dtstartLocal: `${tomorrow}T09:00:00`,
        timezone: "UTC",
      },
    });
    expect(created.statusCode).toBe(201);
    insertPendingDelivery(id);

    const patched = await api("PATCH", `/api/tasks/${id}`, {
      payload: { timezone: "Asia/Tokyo" },
      headers: { "if-match": '"rev-1"' },
    });
    expect(patched.statusCode).toBe(200);
    const body = patched.json() as {
      next_occurrence_at: string;
      occurrence_seq: number;
    };
    expect(body.next_occurrence_at).toBe(`${tomorrow}T00:00:00.000Z`);
    expect(body.occurrence_seq).toBe(0);
    expect(pendingCount(id)).toBe(0);
  });

  it("preserves an explicit absolute remind_at across account timezone rebase", async () => {
    const reset = await api("PATCH", "/api/me", { payload: { timezone: "UTC" } });
    expect(reset.statusCode).toBe(200);
    const id = newId();
    const dueDate = shiftDay(1);
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Explicit all-day trigger",
        allDay: true,
        dueDate,
        remindAt: `${dueDate}T20:00:00.000Z`,
      },
    });
    expect(created.statusCode).toBe(201);
    expect((created.json() as { reminder_time_local?: string | null })["reminder_time_local"]).toBeNull();

    const patched = await api("PATCH", "/api/me", {
      payload: { timezone: "Asia/Tokyo" },
    });
    expect(patched.statusCode).toBe(200);
    const row = getDb()
      .prepare("SELECT remind_at FROM tasks WHERE id = ?")
      .get(id) as { remind_at: string | null };
    expect(row.remind_at).toBe(`${dueDate}T20:00:00.000Z`);
  });

  it("preserves an explicit absolute remind_at across a task timezone PATCH", async () => {
    const reset = await api("PATCH", "/api/me", { payload: { timezone: "UTC" } });
    expect(reset.statusCode).toBe(200);
    const id = newId();
    const start = "2027-10-01T09:00:00.000Z";
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Explicit recurring trigger",
        dueAt: start,
        timezone: "UTC",
        rrule: "FREQ=DAILY",
        dtstartLocal: "2027-10-01T09:00:00",
        remindAt: "2027-10-01T20:00:00.000Z",
      },
    });
    expect(created.statusCode).toBe(201);
    const patched = await api("PATCH", `/api/tasks/${id}`, {
      payload: { timezone: "Asia/Tokyo" },
      headers: { "if-match": '"rev-1"' },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    const body = patched.json() as {
      next_occurrence_at: string | null;
      remind_at: string | null;
    };
    expect(body.next_occurrence_at).toBe("2027-10-01T00:00:00.000Z");
    expect(body.remind_at).toBe("2027-10-01T20:00:00.000Z");

    const allDayId = newId();
    const dueDate = shiftDay(1);
    const allDay = await api("POST", "/api/tasks", {
      payload: {
        id: allDayId,
        title: "Explicit all-day one-off",
        allDay: true,
        dueDate,
        remindAt: `${dueDate}T20:00:00.000Z`,
      },
    });
    expect(allDay.statusCode).toBe(201);
    const allDayPatched = await api("PATCH", `/api/tasks/${allDayId}`, {
      payload: { timezone: "Asia/Tokyo" },
      headers: { "if-match": '"rev-1"' },
    });
    expect(allDayPatched.statusCode, allDayPatched.body).toBe(200);
    expect(
      (allDayPatched.json() as { remind_at: string | null }).remind_at,
    ).toBe(`${dueDate}T20:00:00.000Z`);
  });

  it("normalizes legacy HH:mm reminder_time_local on a recurring timezone PATCH", async () => {
    const reset = await api("PATCH", "/api/me", { payload: { timezone: "UTC" } });
    expect(reset.statusCode).toBe(200);
    const id = newId();
    const dueDate = shiftDay(1);
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "HH:mm recurring all-day",
        allDay: true,
        dueDate,
        timezone: "UTC",
        rrule: "FREQ=DAILY",
        dtstartLocal: dueDate,
        reminderTimeLocal: "09:00:00",
      },
    });
    expect(created.statusCode).toBe(201);
    getDb()
      .prepare("UPDATE tasks SET reminder_time_local = '09:00' WHERE id = ?")
      .run(id);
    const patched = await api("PATCH", `/api/tasks/${id}`, {
      payload: { timezone: "Asia/Tokyo" },
      headers: { "if-match": '"rev-1"' },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    const body = patched.json() as {
      next_occurrence_at: string | null;
      remind_at: string | null;
      reminder_time_local: string | null;
    };
    expect(body.next_occurrence_at).toBe(`${dueDate}T00:00:00.000Z`);
    expect(body.remind_at).toBe(`${dueDate}T00:00:00.000Z`);
    expect(body.reminder_time_local).toBe("09:00:00");
  });

  it("rebases an all-day task created by an agent create_item proposal", async () => {
    const reset = await api("PATCH", "/api/me", { payload: { timezone: "UTC" } });
    expect(reset.statusCode).toBe(200);
    const user = getDb()
      .prepare(
        "SELECT id FROM users WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1",
      )
      .get() as { id: string };
    const title = `Agent all-day ${newId()}`;
    const dueDate = shiftDay(10);
    const store = new TaskStore(getDb(), user.id);
    const operations = normalizeItemOperations(store, [
      { kind: "create_item", title, dueDate },
    ]);
    const proposal = createProposal(store, {
      conversationId: null,
      summary: "Create an all-day item through the agent",
      operations,
    });
    applyProposal(store, proposal.id, {
      actorId: user.id,
      baseRev: proposal.baseRev ?? undefined,
    });
    const read = () =>
      getDb()
        .prepare("SELECT timezone, remind_at FROM tasks WHERE title = ?")
        .get(title) as { timezone: string | null; remind_at: string | null };
    expect(read()).toEqual({
      timezone: null,
      remind_at: `${dueDate}T09:00:00.000Z`,
    });

    const patched = await api("PATCH", "/api/me", {
      payload: { timezone: "Asia/Tokyo" },
    });
    expect(patched.statusCode).toBe(200);
    try {
      expect(read()).toEqual({
        timezone: null,
        remind_at: resolveWallTime(
          `${dueDate}T09:00:00`,
          "Asia/Tokyo",
        ).instantIso,
      });
    } finally {
      const restore = await api("PATCH", "/api/me", {
        payload: { timezone: "UTC" },
      });
      expect(restore.statusCode).toBe(200);
    }
  });

  it("does not resurrect a disabled reminder on timezone rebase and snooze", async () => {
    const reset = await api("PATCH", "/api/me", { payload: { timezone: "UTC" } });
    expect(reset.statusCode).toBe(200);
    const id = newId();
    const dueDate = shiftDay(10);
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Disabled all-day reminder",
        allDay: true,
        dueDate,
        reminderTimeLocal: "10:00:00",
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const createdBody = created.json() as { rev: number };
    const disabled = await api("PATCH", `/api/tasks/${id}`, {
      payload: { remindAt: null },
      headers: { "if-match": `"rev-${createdBody.rev}"` },
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    type Row = {
      timezone: string | null;
      due_date: string;
      reminder_time_local: string | null;
      reminder_disabled: number;
      remind_at: string | null;
    };
    const read = () =>
      getDb()
        .prepare(
          `SELECT timezone, due_date, reminder_time_local, reminder_disabled, remind_at
             FROM tasks WHERE id = ?`,
        )
        .get(id) as Row;
    expect(read()).toMatchObject({
      timezone: null,
      due_date: dueDate,
      reminder_time_local: "10:00:00",
      reminder_disabled: 1,
      remind_at: null,
    });

    const rebased = await api("PATCH", "/api/me", {
      payload: { timezone: "America/New_York" },
    });
    expect(rebased.statusCode).toBe(200);
    try {
      expect(read()).toMatchObject({
        reminder_disabled: 1,
        remind_at: null,
      });

      const until = new Date(Date.now() + 24 * 60 * 60 * 1000)
        .toISOString()
        .replace(/\.\d{3}Z$/, ".000Z");
      const snoozed = await api("POST", `/api/tasks/${id}/snooze`, {
        payload: { until },
        headers: { "if-match": `"rev-${disabled.json().rev}"` },
      });
      expect(snoozed.statusCode, snoozed.body).toBe(200);
      expect(read()).toMatchObject({
        reminder_disabled: 0,
        remind_at: null,
      });

      enqueueDueWork(getDb(), {
        now: new Date(Date.parse(until) + 60_000),
      });
      expect(
        getDb()
          .prepare(
            "SELECT occurrence_key FROM deliveries WHERE task_id = ? ORDER BY occurrence_key",
          )
          .all(id),
      ).toEqual([{ occurrence_key: `snooze:${until}` }]);

      // The original due-date reminder clock in New York must stay silent:
      // snoozing re-armed only the snooze instant, not the disabled reminder.
      const originalReminder = resolveWallTime(
        `${dueDate}T10:00:00`,
        "America/New_York",
      ).instantIso;
      enqueueDueWork(getDb(), {
        now: new Date(Date.parse(originalReminder) + 60_000),
      });
      expect(
        getDb()
          .prepare(
            "SELECT occurrence_key FROM deliveries WHERE task_id = ? ORDER BY occurrence_key",
          )
          .all(id),
      ).toEqual([{ occurrence_key: `snooze:${until}` }]);
    } finally {
      const restore = await api("PATCH", "/api/me", {
        payload: { timezone: "UTC" },
      });
      expect(restore.statusCode).toBe(200);
    }
  });
});

describe("CalDAV sequence independence", () => {
  it("does not change ical_sequence on a REST edit", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Sequence stays put" },
    });
    expect(created.statusCode).toBe(201);
    const patched = await api("PATCH", `/api/tasks/${id}`, {
      payload: { title: "Still zero" },
      headers: { "if-match": '"rev-1"' },
    });
    expect(patched.statusCode).toBe(200);
    const row = getDb()
      .prepare("SELECT ical_sequence, rev FROM tasks WHERE id = ?")
      .get(id) as { ical_sequence: number; rev: number };
    expect(row.rev).toBe(2);
    expect(row.ical_sequence).toBe(0);
  });
});

describe("recurrence re-anchoring", () => {
  it("retires stale completion keys when a schedule edit restarts a series", async () => {
    const id = newId();
    const startIso = "2027-10-01T09:00:00.000Z";
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Re-anchor after skip",
        dueAt: startIso,
        dtstartLocal: "2027-10-01T09:00:00",
        timezone: "UTC",
        rrule: "RRULE:FREQ=DAILY",
      },
    });
    expect(created.statusCode).toBe(201);
    type TaskJson = { rev: number; next_occurrence_at: string | null };
    const first = created.json() as TaskJson;
    expect(first.next_occurrence_at).toBe(startIso);

    const skip1 = await api("POST", `/api/tasks/${id}/skip`, {
      payload: { occurrenceKey: first.next_occurrence_at },
      headers: { "if-match": `"rev-${first.rev}"` },
    });
    expect(skip1.statusCode).toBe(200);
    const advanced = skip1.json() as TaskJson;
    expect(advanced.next_occurrence_at).not.toBe(startIso);

    // Move the series back onto the date that was just skipped. Before the fix
    // the old completion row made the next Skip replay forever.
    const reanchor = await api("PATCH", `/api/tasks/${id}`, {
      payload: {
        dueAt: startIso,
        dtstartLocal: "2027-10-01T09:00:00",
      },
      headers: { "if-match": `"rev-${advanced.rev}"` },
    });
    expect(reanchor.statusCode).toBe(200);
    const restarted = reanchor.json() as TaskJson;
    expect(restarted.next_occurrence_at).toBe(startIso);

    const skip2 = await api("POST", `/api/tasks/${id}/skip`, {
      payload: { occurrenceKey: restarted.next_occurrence_at },
      headers: { "if-match": `"rev-${restarted.rev}"` },
    });
    expect(skip2.statusCode).toBe(200);
    expect(skip2.headers["idempotent-replayed"]).not.toBe("true");
    expect((skip2.json() as TaskJson).next_occurrence_at).not.toBe(startIso);
  });
});

describe("terminal task guards", () => {
  it("refuses to complete a cancelled task", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Cancelled", status: "cancelled" },
    });
    expect(created.statusCode).toBe(201);
    const done = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(done.statusCode).toBe(409);
    expect((done.json() as { code?: string }).code).toBe("task_not_open");
  });

  it("refuses to skip a done task", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Already done", status: "done" },
    });
    expect(created.statusCode).toBe(201);
    const skipped = await api("POST", `/api/tasks/${id}/skip`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(skipped.statusCode).toBe(409);
    expect((skipped.json() as { code?: string }).code).toBe("task_not_open");
  });
});

describe("skip/reopen dead-end regressions", () => {
  type CompletionDbRow = {
    status: string;
    completed_at: string | null;
    deleted_at: string | null;
  };

  function completionRows(taskId: string): CompletionDbRow[] {
    return getDb()
      .prepare(
        `SELECT status, completed_at, deleted_at FROM task_completions
          WHERE task_id = ? ORDER BY created_at, rowid`,
      )
      .all(taskId) as CompletionDbRow[];
  }

  function liveCompletions(taskId: string): CompletionDbRow[] {
    return completionRows(taskId).filter((row) => row.deleted_at === null);
  }

  type TaskBody = {
    status?: string;
    rev?: number;
    completed_at?: string | null;
    next_occurrence_at?: string | null;
  };

  it("skip -> reopen -> complete performs a real completion, not a replay", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Skip reopen complete" },
    });
    expect(created.statusCode).toBe(201);

    const skipped = await api("POST", `/api/tasks/${id}/skip`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(skipped.statusCode).toBe(200);
    expect((skipped.json() as TaskBody).status).toBe("cancelled");
    expect(liveCompletions(id).map((row) => row.status)).toEqual(["skipped"]);

    const reopened = await api("PATCH", `/api/tasks/${id}`, {
      payload: { status: "open" },
      headers: { "if-match": '"rev-2"' },
    });
    expect(reopened.statusCode).toBe(200);
    expect((reopened.json() as TaskBody).status).toBe("open");
    expect((reopened.json() as TaskBody).rev).toBe(3);
    // Reopening retired the skipped completion instead of leaving it live.
    expect(liveCompletions(id)).toHaveLength(0);

    const completed = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-3"' },
    });
    expect(completed.statusCode).toBe(200);
    expect(completed.headers["idempotent-replayed"]).not.toBe("true");
    const body = completed.json() as TaskBody;
    expect(body.status).toBe("done");
    expect(body.rev).toBe(4);
    expect(typeof body.completed_at).toBe("string");
    expect(liveCompletions(id).map((row) => row.status)).toEqual([
      "completed",
    ]);
  });

  it("skip -> reopen -> skip again cancels again with a new skipped completion", async () => {
    const id = newId();
    await api("POST", "/api/tasks", {
      payload: { id, title: "Skip reopen skip" },
    });
    const skipped = await api("POST", `/api/tasks/${id}/skip`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(skipped.statusCode).toBe(200);

    const reopened = await api("PATCH", `/api/tasks/${id}`, {
      payload: { status: "open" },
      headers: { "if-match": '"rev-2"' },
    });
    expect(reopened.statusCode).toBe(200);

    const skipped2 = await api("POST", `/api/tasks/${id}/skip`, {
      payload: {},
      headers: { "if-match": '"rev-3"' },
    });
    expect(skipped2.statusCode).toBe(200);
    expect(skipped2.headers["idempotent-replayed"]).not.toBe("true");
    const body = skipped2.json() as TaskBody;
    expect(body.status).toBe("cancelled");
    expect(body.rev).toBe(4);
    expect(liveCompletions(id).map((row) => row.status)).toEqual(["skipped"]);
    // The retired first skip stays auditable as a soft-deleted row.
    expect(completionRows(id)).toHaveLength(2);
  });

  it("complete on a skip-cancelled task (no reopen) -> 409 task_not_open", async () => {
    const id = newId();
    await api("POST", "/api/tasks", {
      payload: { id, title: "Complete after skip" },
    });
    const skipped = await api("POST", `/api/tasks/${id}/skip`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(skipped.statusCode).toBe(200);
    expect((skipped.json() as TaskBody).status).toBe("cancelled");

    const done = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-2"' },
    });
    expect(done.statusCode).toBe(409);
    expect((done.json() as { code?: string }).code).toBe("task_not_open");
  });

  it("double-skip without reopen stays a 200 idempotent no-op", async () => {
    const id = newId();
    await api("POST", "/api/tasks", {
      payload: { id, title: "Double skip" },
    });
    const first = await api("POST", `/api/tasks/${id}/skip`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(first.statusCode).toBe(200);
    expect((first.json() as TaskBody).rev).toBe(2);

    const second = await api("POST", `/api/tasks/${id}/skip`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(second.statusCode).toBe(200);
    expect(second.headers["idempotent-replayed"]).toBe("true");
    const body = second.json() as TaskBody;
    expect(body.status).toBe("cancelled");
    expect(body.rev).toBe(2);
    expect(completionRows(id)).toHaveLength(1);
    expect(liveCompletions(id).map((row) => row.status)).toEqual(["skipped"]);
  });

  it("done -> reopen -> complete cycle still works", async () => {
    const id = newId();
    await api("POST", "/api/tasks", {
      payload: { id, title: "Done reopen complete" },
    });
    const done = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(done.statusCode).toBe(200);
    expect((done.json() as TaskBody).status).toBe("done");

    const reopened = await api("PATCH", `/api/tasks/${id}`, {
      payload: { status: "open" },
      headers: { "if-match": '"rev-2"' },
    });
    expect(reopened.statusCode).toBe(200);
    expect((reopened.json() as TaskBody).completed_at).toBeNull();

    const completed = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-3"' },
    });
    expect(completed.statusCode).toBe(200);
    expect(completed.headers["idempotent-replayed"]).not.toBe("true");
    const body = completed.json() as TaskBody;
    expect(body.status).toBe("done");
    expect(body.rev).toBe(4);
    expect(typeof body.completed_at).toBe("string");
  });

  it("recurring: PATCH-cancel -> reopen -> complete advances the occurrence", async () => {
    const id = newId();
    const startIso = "2027-10-01T09:00:00.000Z";
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Recurring cancel reopen complete",
        dueAt: startIso,
        dtstartLocal: "2027-10-01T09:00:00",
        timezone: "UTC",
        rrule: "FREQ=DAILY",
      },
    });
    expect(created.statusCode).toBe(201);
    expect((created.json() as TaskBody).next_occurrence_at).toBe(startIso);

    const cancelled = await api("PATCH", `/api/tasks/${id}`, {
      payload: { status: "cancelled" },
      headers: { "if-match": '"rev-1"' },
    });
    expect(cancelled.statusCode).toBe(200);
    expect((cancelled.json() as TaskBody).status).toBe("cancelled");

    const reopened = await api("PATCH", `/api/tasks/${id}`, {
      payload: { status: "open" },
      headers: { "if-match": '"rev-2"' },
    });
    expect(reopened.statusCode).toBe(200);
    expect((reopened.json() as TaskBody).next_occurrence_at).toBe(startIso);

    const completed = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-3"' },
    });
    expect(completed.statusCode).toBe(200);
    expect(completed.headers["idempotent-replayed"]).not.toBe("true");
    const body = completed.json() as TaskBody;
    expect(body.status).toBe("open");
    expect(body.next_occurrence_at).not.toBe(startIso);
    expect(typeof body.completed_at).toBe("string");
    expect(liveCompletions(id).map((row) => row.status)).toEqual([
      "completed",
    ]);
  });
});

describe("tags", () => {
  it("scopes open_count to accessible tasks and audits writes", async () => {
    const tag = await api("POST", "/api/tags", { payload: { name: "QA tag" } });
    expect(tag.statusCode).toBe(201);
    const tagId = (tag.json() as { id: string }).id;

    const task = await api("POST", "/api/tasks", {
      payload: { title: "Tagged task" },
    });
    const taskId = (task.json() as { id: string }).id;
    const attached = await api("PUT", `/api/tasks/${taskId}/tags`, {
      payload: { tagIds: [tagId] },
    });
    expect(attached.statusCode).toBe(200);

    const listed = await api("GET", "/api/tags");
    const row = (listed.json() as { tags: Array<{ id: string; open_count: number }> })
      .tags.find((entry) => entry.id === tagId);
    expect(row?.open_count).toBe(1);

    await api("PATCH", `/api/tags/${tagId}`, {
      payload: { name: "QA tag renamed" },
      headers: { "if-match": '"rev-1"' },
    });
    const actions = getDb()
      .prepare(
        `SELECT action FROM activity
          WHERE (entity_type = 'tag' AND entity_id = ?)
             OR (entity_type = 'task' AND entity_id = ?)`,
      )
      .all(tagId, taskId) as Array<{ action: string }>;
    const names = actions.map((entry) => entry.action);
    expect(names).toContain("tag.create");
    expect(names).toContain("tag.update");
    expect(names).toContain("task.tags.update");
  });
});

describe("subtask cap and rebalance", () => {
  it("keeps order past the midpoint limit and rejects the 201st", async () => {
    const task = await api("POST", "/api/tasks", {
      payload: { title: "Many subtasks" },
    });
    const taskId = (task.json() as { id: string }).id;
    for (let i = 0; i < 200; i += 1) {
      const created = await api("POST", `/api/tasks/${taskId}/subtasks`, {
        payload: { title: `Subtask ${String(i).padStart(3, "0")}` },
      });
      expect(created.statusCode).toBe(201);
    }
    const listed = await api("GET", `/api/tasks/${taskId}/subtasks`);
    const titles = (listed.json() as { subtasks: Array<{ title: string }> })
      .subtasks.map((entry) => entry.title);
    expect(titles).toHaveLength(200);
    expect(titles[0]).toBe("Subtask 000");
    expect(titles[199]).toBe("Subtask 199");
    expect([...titles].sort()).toEqual(titles);

    const overflow = await api("POST", `/api/tasks/${taskId}/subtasks`, {
      payload: { title: "One too many" },
    });
    expect(overflow.statusCode).toBe(400);
    expect((overflow.json() as { code?: string }).code).toBe(
      "too_many_subtasks",
    );
  });
});

describe("capture parser", () => {
  const now = new Date("2026-11-18T12:00:00.000Z");

  it("keeps a bare weekday out of the title", () => {
    expect(parseCapture("Call friend fri", "UTC", now).title).toBe(
      "Call friend",
    );
  });

  it("does not corrupt a one-digit minute", () => {
    const parsed = parseCapture("call at 9:5pm", "UTC", now);
    expect(parsed.dueAt).toBeNull();
    expect(parsed.title).toBe("call at 9:5pm");
  });

  it("parses an ISO date-time", () => {
    const parsed = parseCapture("Review 2026-12-10T14:30", "UTC", now);
    expect(parsed.dueAt).toBe("2026-12-10T14:30:00.000Z");
    expect(parsed.title).toBe("Review");
  });

  it("adds 7 days for next <weekday> on that weekday", () => {
    const wednesday = new Date("2026-11-18T12:00:00.000Z");
    const parsed = parseCapture("Standup next Wed", "UTC", wednesday);
    expect(parsed.dueDate).toBe("2026-11-25");
  });

  it("ignores an over-limit relative duration", () => {
    expect(() =>
      parseCapture("later in 999999999999999 minutes", "UTC", now),
    ).not.toThrow();
    expect(parseCapture("later in 999999999999999 minutes", "UTC", now).dueAt).toBeNull();
  });

  it("parses every weekday and a quoted list", () => {
    const recur = parseCapture("standup every weekday 9am", "UTC", now);
    expect(recur.rrule).toBe("RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR");
    expect(recur.dueAt).toBe("2026-11-19T09:00:00.000Z");

    const list = parseCapture('milk @"My List"', "UTC", now);
    expect(list.listName).toBe("My List");
    expect(list.title).toBe("milk");
  });

  it("anchors every weekday on Monday when the naive start is a weekend", () => {
    // Friday 1pm in New York: 9am has passed, so the naive next start is
    // Saturday. A weekdays-only series must not fire on the weekend.
    const fridayAfternoon = new Date("2026-11-27T18:00:00.000Z");
    const parsed = parseCapture(
      "Weekday standup every weekday at 9am",
      "America/New_York",
      fridayAfternoon,
    );
    expect(parsed.rrule).toBe("RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR");
    expect(parsed.dueAt).toBe("2026-11-30T14:00:00.000Z");
  });

  it("keeps every weekday on Friday when 9am is still ahead", () => {
    const fridayMorning = new Date("2026-11-27T13:00:00.000Z");
    const parsed = parseCapture(
      "Weekday standup every weekday at 9am",
      "America/New_York",
      fridayMorning,
    );
    expect(parsed.dueAt).toBe("2026-11-27T14:00:00.000Z");
  });
});

describe("settings wall-time guards", () => {
  it("rejects impossible clocks and zero-length quiet hours", () => {
    expect(
      validateSettingValue("quietHours", {
        enabled: true,
        start: "99:99",
        end: "23:00",
      }),
    ).toMatch(/invalid/);
    expect(
      validateSettingValue("quietHours", {
        enabled: true,
        start: "22:00",
        end: "22:00:00",
      }),
    ).toMatch(/differ/);
    expect(
      validateSettingValue("quietHours", {
        enabled: false,
        start: "22:00",
        end: "22:00",
      }),
    ).toBeNull();
    expect(
      validateSettingValue("digest", {
        morning: { enabled: true, time: "12:60" },
        weekly: { enabled: false, day: 1, time: "09:00" },
      }),
    ).toMatch(/invalid/);
  });
});

describe("ICS import bounds", () => {
  it("rounds an exclusive all-day DTEND down one day", () => {
    const parsed = parseIcsFile(
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:allday@test",
        "SUMMARY:Multi-day",
        "DTSTART;VALUE=DATE:20261210",
        "DTEND;VALUE=DATE:20261212",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    );
    expect(parsed.objects[0]?.due.date).toBe("2026-12-11");
  });

  it("fails a SEQUENCE outside the 32-bit range", () => {
    const parsed = parseIcsFile(
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:seq@test",
        "SUMMARY:Bad sequence",
        "DTSTART:20261210T090000Z",
        "SEQUENCE:99999999999999999999",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    );
    expect(parsed.objects).toHaveLength(0);
    expect(parsed.failures[0]?.code).toBe("invalid_sequence");
  });
});
