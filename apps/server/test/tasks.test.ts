/**
 * M1 tasks + search tests (§5 contract, §9 views, §11 M1).
 *
 * Covers: client-UUID create, idempotent replay, tombstone 409, 428/412,
 * ETag bumps, GET 410, complete idempotency (+ recurring advance), Today
 * excluding done, view partitioning, cursor pagination, snooze/skip, and
 * search title ranking.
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
import { enqueueDueWork } from "../src/scheduler.js";

const PASSWORD = "correct-horse-battery-staple-99";
const SETUP_TOKEN = "test-setup-token-tasks-01";

let dir = "";
let app: FastifyInstance;
let cookie = "";
const savedEnv: Record<string, string | undefined> = {};

function isoIn(msFromNow: number): string {
  return new Date(Date.now() + msFromNow).toISOString();
}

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
  const res = await app.inject({
    method: method as "GET",
    url,
    headers: { cookie, ...(opts.headers ?? {}) },
    payload: opts.payload,
  });
  return res;
}

const revOf = (res: { headers: Record<string, unknown> }): string | undefined =>
  res.headers["etag"] as string | undefined;

function itemsOf<T = Record<string, unknown>>(body: unknown): T[] {
  const row = (body ?? {}) as { items?: T[]; tasks?: T[] };
  return row.items ?? row.tasks ?? [];
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function shiftDay(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

function insertPendingDelivery(
  taskId: string,
  occurrenceKey: string,
  id: string = newId(),
): string {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO deliveries
         (id, task_id, occurrence_key, kind, channel, subscription_id,
          status, attempts, rev, created_at, updated_at)
       VALUES (?, ?, ?, 'reminder', 'webpush', '', 'pending', 0, 1, ?, ?)`,
    )
    .run(id, taskId, occurrenceKey, now, now);
  return id;
}

function pendingCount(taskId: string): number {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM deliveries
        WHERE task_id = ? AND status IN ('pending', 'retry')`,
    )
    .get(taskId) as { n: number };
  return row.n;
}

beforeAll(async () => {
  for (const k of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[k] = process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-m1-tasks-"));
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

describe("POST /api/tasks", () => {
  it("creates with a client UUID (201 + ETag rev-1)", async () => {
    const id = newId();
    const res = await api("POST", "/api/tasks", {
      payload: { id, title: "Write report" },
      headers: { "idempotency-key": id },
    });
    expect(res.statusCode).toBe(201);
    expect(revOf(res)).toBe('"rev-1"');
    const body = res.json() as Record<string, unknown>;
    expect(body["id"]).toBe(id);
    expect(body["rev"]).toBe(1);
    expect(body["title"]).toBe("Write report");
  });

  it("replays the same result for the same client UUID", async () => {
    const id = newId();
    const first = await api("POST", "/api/tasks", {
      payload: { id, title: "Replay me" },
    });
    expect(first.statusCode).toBe(201);
    const second = await api("POST", "/api/tasks", {
      payload: { id, title: "Replay me" },
    });
    expect(second.statusCode).toBe(200);
    expect(second.headers["idempotent-replayed"]).toBe("true");
    expect(second.json()).toEqual(first.json());
  });

  it("returns 409 when the UUID is a tombstone", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Doomed" },
    });
    expect(created.statusCode).toBe(201);
    const deleted = await api("DELETE", `/api/tasks/${id}`, {
      headers: { "if-match": '"rev-1"' },
    });
    expect(deleted.statusCode).toBe(200);
    const retry = await api("POST", "/api/tasks", {
      payload: { id, title: "Doomed again" },
    });
    expect(retry.statusCode).toBe(409);
    expect((retry.json() as { code?: string }).code).toBe("tombstoned");
    const conflictBody = retry.json() as {
      current?: { id?: string; rev?: number; updatedAt?: string; title?: string };
    };
    expect(conflictBody.current).toMatchObject({
      id,
      rev: 2,
      title: "Doomed",
    });
    expect(typeof conflictBody.current?.updatedAt).toBe("string");
    expect(revOf(retry)).toBe('"rev-2"');
  });
});

describe("concurrency (428/412 + ETag)", () => {
  it("PATCH without If-Match → 428", async () => {
    const id = newId();
    await api("POST", "/api/tasks", { payload: { id, title: "Guarded" } });
    const res = await api("PATCH", `/api/tasks/${id}`, {
      payload: { title: "Guarded edit" },
    });
    expect(res.statusCode).toBe(428);
    expect((res.json() as { code?: string }).code).toBe("precondition_required");
  });

  it("PATCH stale rev → 412 with the current ETag; fresh rev wins", async () => {
    const id = newId();
    await api("POST", "/api/tasks", { payload: { id, title: "Versioned" } });
    const ok = await api("PATCH", `/api/tasks/${id}`, {
      payload: { title: "Versioned v2" },
      headers: { "if-match": '"rev-1"' },
    });
    expect(ok.statusCode).toBe(200);
    expect(revOf(ok)).toBe('"rev-2"');
    expect((ok.json() as { rev?: number }).rev).toBe(2);

    const stale = await api("PATCH", `/api/tasks/${id}`, {
      payload: { title: "Versioned stale" },
      headers: { "if-match": '"rev-1"' },
    });
    expect(stale.statusCode).toBe(412);
    expect(revOf(stale)).toBe('"rev-2"');
    const staleBody = stale.json() as {
      current?: { id?: string; rev?: number; updatedAt?: string; title?: string };
    };
    expect(staleBody.current).toMatchObject({
      id,
      rev: 2,
      title: "Versioned v2",
    });
    expect(typeof staleBody.current?.updatedAt).toBe("string");
  });

  it("GET one carries ETag; deleted reads 410", async () => {
    const id = newId();
    await api("POST", "/api/tasks", { payload: { id, title: "Readable" } });
    const got = await api("GET", `/api/tasks/${id}`);
    expect(got.statusCode).toBe(200);
    expect(revOf(got)).toBe('"rev-1"');
    await api("DELETE", `/api/tasks/${id}`, {
      headers: { "if-match": '"rev-1"' },
    });
    const goneRes = await api("GET", `/api/tasks/${id}`);
    expect(goneRes.statusCode).toBe(410);
  });
});

describe("idempotency conflicts", () => {
  it("accepts a null priority from the capture sheet as no priority", async () => {
    const res = await api("POST", "/api/tasks", {
      payload: { title: "Null priority", priority: null },
    });
    expect(res.statusCode).toBe(201);
    expect((res.json() as { priority?: number }).priority).toBe(0);
  });

  it("rejects a zero recurrence interval", async () => {
    const res = await api("POST", "/api/tasks", {
      payload: {
        title: "Zero interval",
        dtstartLocal: todayKey(),
        rrule: "RRULE:FREQ=DAILY;INTERVAL=0",
      },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code?: string }).code).toBe(
      "invalid_recurrence",
    );
  });

  it("rejects an invalid BYDAY token instead of arming an empty series", async () => {
    for (const rrule of [
      "RRULE:FREQ=WEEKLY;BYDAY=XX",
      "RRULE:FREQ=WEEKLY;BYDAY=MO,XX",
      "RRULE:FREQ=MONTHLY;BYDAY=1XX",
    ]) {
      const res = await api("POST", "/api/tasks", {
        payload: {
          title: "Invalid weekday",
          dtstartLocal: todayKey(),
          rrule,
        },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json() as { code?: string; detail?: string };
      expect(body.code).toBe("invalid_recurrence");
      expect(body.detail).toMatch(/BYDAY/);
      expect(body.detail).not.toMatch(/Cannot read properties/);
    }
  });

  it("rejects a create replay with a different payload under the same key", async () => {
    const key = "create-conflict-1";
    const first = await api("POST", "/api/tasks", {
      payload: { title: "Same title", dueAt: isoIn(3_600_000) },
      headers: { "idempotency-key": key },
    });
    expect(first.statusCode).toBe(201);
    const second = await api("POST", "/api/tasks", {
      // Same title/list but a different dueAt: a title+list hash would miss it.
      payload: { title: "Same title", dueAt: isoIn(7_200_000) },
      headers: { "idempotency-key": key },
    });
    expect(second.statusCode).toBe(409);
    expect((second.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );
  });

  it("rejects a patch replay with a different payload under the same key", async () => {
    const id = newId();
    await api("POST", "/api/tasks", { payload: { id, title: "Patch target" } });
    const key = "patch-conflict-1";
    const first = await api("PATCH", `/api/tasks/${id}`, {
      payload: { title: "First patch" },
      headers: { "if-match": '"rev-1"', "idempotency-key": key },
    });
    expect(first.statusCode).toBe(200);
    const second = await api("PATCH", `/api/tasks/${id}`, {
      payload: { title: "Second patch" },
      headers: { "if-match": revOf(first)!, "idempotency-key": key },
    });
    expect(second.statusCode).toBe(409);
    expect((second.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );
  });
});

describe("complete / snooze / skip", () => {
  it("complete requires If-Match and is idempotent per occurrenceKey", async () => {
    const id = newId();
    const dueAt = isoIn(3_600_000);
    await api("POST", "/api/tasks", { payload: { id, title: "Finish me", dueAt } });

    const missing = await api("POST", `/api/tasks/${id}/complete`, {
      payload: { occurrenceKey: dueAt },
    });
    expect(missing.statusCode).toBe(428);
    expect((missing.json() as { code?: string }).code).toBe(
      "precondition_required",
    );

    const first = await api("POST", `/api/tasks/${id}/complete`, {
      payload: { occurrenceKey: dueAt },
      headers: { "if-match": '"rev-1"' },
    });
    expect(first.statusCode).toBe(200);
    expect((first.json() as { status?: string }).status).toBe("done");

    // Same occurrence replays even with the now-stale original ETag.
    const second = await api("POST", `/api/tasks/${id}/complete`, {
      payload: { occurrenceKey: dueAt },
      headers: { "if-match": '"rev-1"' },
    });
    expect(second.statusCode).toBe(200);
    expect(second.headers["idempotent-replayed"]).toBe("true");
    expect(second.json()).toEqual(first.json());
  });

  it("complete with a stale rev → 412 + current representation", async () => {
    const id = newId();
    await api("POST", "/api/tasks", { payload: { id, title: "Stale complete" } });
    const patched = await api("PATCH", `/api/tasks/${id}`, {
      payload: { title: "Stale complete v2" },
      headers: { "if-match": '"rev-1"' },
    });
    expect(patched.statusCode).toBe(200);

    const stale = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(stale.statusCode).toBe(412);
    expect(revOf(stale)).toBe('"rev-2"');
    const body = stale.json() as {
      current?: { id?: string; rev?: number; updatedAt?: string; title?: string };
    };
    expect(body.current).toMatchObject({
      id,
      rev: 2,
      title: "Stale complete v2",
    });
    expect(typeof body.current?.updatedAt).toBe("string");
  });

  it("scheduler enqueue does not strand an offline complete at rev-1", async () => {
    const id = newId();
    const dueAt = isoIn(2 * 60 * 60 * 1000);
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Fire then complete offline", dueAt },
    });
    expect(created.statusCode).toBe(201);
    expect(revOf(created)).toBe('"rev-1"');

    // The reminder fires while the client is offline (its queued complete
    // still carries If-Match rev-1).
    const enqueued = enqueueDueWork(getDb(), {
      now: new Date(Date.now() + 2.5 * 60 * 60 * 1000),
    });
    expect(enqueued.deliveriesInserted).toBeGreaterThanOrEqual(1);
    const delivery = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM deliveries WHERE task_id = ?",
      )
      .get(id) as { n: number };
    expect(delivery.n).toBeGreaterThanOrEqual(1);
    const systemActivity = getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM activity
          WHERE entity_id = ? AND action = 'reminder.enqueued' AND actor = 'scheduler'`,
      )
      .get(id) as { n: number };
    expect(systemActivity.n).toBeGreaterThanOrEqual(1);

    // Pure system activity must not move rev/ETag...
    const fetched = await api("GET", `/api/tasks/${id}`);
    expect(fetched.statusCode).toBe(200);
    expect(revOf(fetched)).toBe('"rev-1"');

    // ...so the offline complete at rev-1 lands instead of a false 412
    // that would head-of-line block the outbox behind it.
    const done = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(done.statusCode).toBe(200);
    expect((done.json() as { status?: string }).status).toBe("done");
  });

  it("undo of a user edit still works after a pure scheduler enqueue", async () => {
    const id = newId();
    const dueAt = isoIn(2 * 60 * 60 * 1000);
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Undo me after tick", dueAt },
    });
    expect(created.statusCode).toBe(201);

    const patched = await api("PATCH", `/api/tasks/${id}`, {
      payload: { title: "Undo me after tick v2" },
      headers: { "if-match": '"rev-1"' },
    });
    expect(patched.statusCode).toBe(200);
    expect(revOf(patched)).toBe('"rev-2"');
    const updateActivity = getDb()
      .prepare(
        `SELECT seq FROM activity
          WHERE entity_id = ? AND action = 'task.update'
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(id) as { seq: number } | undefined;
    expect(updateActivity).toBeDefined();

    // System enqueue between the user edit and its undo.
    enqueueDueWork(getDb(), {
      now: new Date(Date.now() + 2.5 * 60 * 60 * 1000),
    });
    const fetched = await api("GET", `/api/tasks/${id}`);
    expect(revOf(fetched)).toBe('"rev-2"');

    const undone = await api(
      "POST",
      `/api/activity/${updateActivity!.seq}/undo`,
    );
    expect(undone.statusCode).toBe(200);

    const restored = await api("GET", `/api/tasks/${id}`);
    expect(restored.statusCode).toBe(200);
    expect((restored.json() as { title?: string }).title).toBe(
      "Undo me after tick",
    );
  });

  it("completing a recurring series advances instead of closing", async () => {
    const id = newId();
    const today = new Date().toISOString().slice(0, 10);
    const dueAt = `${today}T09:00:00.000Z`;
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Daily standup",
        dueAt,
        rrule: "FREQ=DAILY",
        dtstartLocal: `${today}T09:00:00`,
        timezone: "UTC",
      },
    });
    expect(created.statusCode).toBe(201);
    const done = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(done.statusCode).toBe(200);
    const body = done.json() as Record<string, unknown>;
    expect(body["status"]).toBe("open");
    const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000)
      .toISOString()
      .slice(0, 10);
    expect(body["next_occurrence_at"]).toBe(`${tomorrow}T09:00:00.000Z`);
  });

  it("reopens a completed task, clears completed_at, re-arms future work, and is undoable", async () => {
    const id = newId();
    const dueAt = isoIn(2 * 60 * 60 * 1000);
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Reopen me", dueAt },
    });
    expect(created.statusCode).toBe(201);
    const createdBody = created.json() as Record<string, unknown>;
    expect(createdBody["remind_at"]).toBe(dueAt);

    const done = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(done.statusCode).toBe(200);
    const doneBody = done.json() as Record<string, unknown>;
    expect(doneBody["status"]).toBe("done");
    expect(typeof doneBody["completed_at"]).toBe("string");

    const reopened = await api("PATCH", `/api/tasks/${id}`, {
      payload: { status: "open" },
      headers: { "if-match": revOf(done)! },
    });
    expect(reopened.statusCode).toBe(200);
    const openBody = reopened.json() as Record<string, unknown>;
    expect(openBody["status"]).toBe("open");
    expect(openBody["completed_at"]).toBeNull();
    expect(openBody["remind_at"]).toBe(createdBody["remind_at"]);
    expect(Number(openBody["rev"])).toBe(Number(doneBody["rev"]) + 1);

    const activity = getDb()
      .prepare(
        `SELECT seq FROM activity
          WHERE entity_id = ? AND action = 'task.update'
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(id) as { seq: number } | undefined;
    expect(activity).toBeDefined();
    const undone = await api("POST", `/api/activity/${activity!.seq}/undo`);
    expect(undone.statusCode).toBe(200);

    const restored = await api("GET", `/api/tasks/${id}`);
    expect(restored.statusCode).toBe(200);
    const restoredBody = restored.json() as Record<string, unknown>;
    expect(restoredBody["status"]).toBe("done");
    expect(typeof restoredBody["completed_at"]).toBe("string");

    // Reopen again and drive the scheduler past the due instant. The
    // scheduler re-arms the still-future due field even though completion
    // cleared remind_at. With no devices the ledger records the honest
    // skipped row instead of dropping the reminder silently.
    const reopenedAgain = await api("PATCH", `/api/tasks/${id}`, {
      payload: { status: "open" },
      headers: { "if-match": revOf(restored)! },
    });
    expect(reopenedAgain.statusCode).toBe(200);
    const enqueued = enqueueDueWork(getDb(), {
      now: new Date(Date.now() + 2.5 * 60 * 60 * 1000),
    });
    expect(enqueued.deliveriesInserted).toBeGreaterThanOrEqual(1);
    const delivery = getDb()
      .prepare(
        `SELECT channel, status, last_error FROM deliveries
          WHERE task_id = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(id) as
      | { channel: string; status: string; last_error: string | null }
      | undefined;
    expect(delivery?.channel).toBe("webpush");
    expect(delivery?.status).toBe("skipped");
    expect(delivery?.last_error).toBe("no push subscriptions");

    // Reopening retired the old one-off completion row, so the user can mark
    // the reminder done again instead of hitting the idempotent replay branch.
    const latest = await api("GET", `/api/tasks/${id}`);
    expect(latest.statusCode).toBe(200);
    const completedAgain = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": revOf(latest)! },
    });
    expect(completedAgain.statusCode).toBe(200);
    const completedAgainBody = completedAgain.json() as Record<string, unknown>;
    expect(completedAgainBody["status"]).toBe("done");
    expect(typeof completedAgainBody["completed_at"]).toBe("string");
  });

  it("reopens a completed recurring occurrence back onto today and can complete it again", async () => {
    const id = newId();
    const today = todayKey();
    const tomorrow = shiftDay(1);
    const dueAt = `${today}T09:00:00.000Z`;
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Daily routine reopen",
        dueAt,
        rrule: "FREQ=DAILY",
        dtstartLocal: `${today}T09:00:00`,
        timezone: "UTC",
      },
    });
    expect(created.statusCode).toBe(201);

    const done = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(done.statusCode).toBe(200);
    const doneBody = done.json() as Record<string, unknown>;
    expect(doneBody["status"]).toBe("open");
    expect(typeof doneBody["completed_at"]).toBe("string");
    expect(doneBody["next_occurrence_at"]).toBe(`${tomorrow}T09:00:00.000Z`);

    const reopened = await api("PATCH", `/api/tasks/${id}`, {
      payload: { status: "open" },
      headers: { "if-match": revOf(done)! },
    });
    expect(reopened.statusCode).toBe(200);
    const openBody = reopened.json() as Record<string, unknown>;
    expect(openBody["status"]).toBe("open");
    expect(openBody["completed_at"]).toBeNull();
    expect(openBody["next_occurrence_at"]).toBe(dueAt);
    expect(Number(openBody["rev"])).toBe(Number(doneBody["rev"]) + 1);

    const liveCompletion = getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM task_completions
          WHERE task_id = ? AND occurrence_key = ? AND deleted_at IS NULL`,
      )
      .get(id, dueAt) as { n: number };
    expect(liveCompletion.n).toBe(0);

    const latest = await api("GET", `/api/tasks/${id}`);
    expect(latest.statusCode).toBe(200);
    const completedAgain = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": revOf(latest)! },
    });
    expect(completedAgain.statusCode).toBe(200);
    const completedAgainBody = completedAgain.json() as Record<string, unknown>;
    expect(completedAgainBody["status"]).toBe("open");
    expect(typeof completedAgainBody["completed_at"]).toBe("string");
    expect(completedAgainBody["next_occurrence_at"]).toBe(
      `${tomorrow}T09:00:00.000Z`,
    );
  });

  it("completing an overdue routine advances from completion onto the fixed grid", async () => {
    const id = newId();
    const start = shiftDay(-3);
    const dueAt = `${start}T09:00:00.000Z`;
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Overdue routine",
        dueAt,
        rrule: "FREQ=DAILY",
        dtstartLocal: `${start}T09:00:00`,
        timezone: "UTC",
      },
    });
    expect(created.statusCode).toBe(201);

    const done = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(done.statusCode).toBe(200);
    const body = done.json() as Record<string, unknown>;
    expect(body["status"]).toBe("open");
    expect(typeof body["completed_at"]).toBe("string");
    const next = String(body["next_occurrence_at"]);
    // The next boundary is the first 09:00 grid slot after the completion, not
    // the day after the original (already overdue) occurrence.
    expect(Date.parse(next)).toBeGreaterThan(
      Date.parse(String(body["completed_at"])),
    );
    expect(next.slice(11, 19)).toBe("09:00:00");
    expect(next).not.toBe(`${shiftDay(-2)}T09:00:00.000Z`);
  });

  it("lets the user complete a pinned occurrence the scheduler marked missed", async () => {
    const id = newId();
    const start = shiftDay(-2);
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Catch-up routine",
        dueAt: `${start}T09:00:00.000Z`,
        rrule: "FREQ=DAILY",
        dtstartLocal: `${start}T09:00:00`,
        timezone: "UTC",
      },
    });
    expect(created.statusCode).toBe(201);

    // A multi-occurrence catch-up records missed rows, including the pinned
    // first occurrence, without advancing the routine.
    const enqueued = enqueueDueWork(getDb(), { now: new Date() });
    expect(enqueued.missedInserted).toBeGreaterThan(0);

    const current = await api("GET", `/api/tasks/${id}`);
    expect(current.statusCode).toBe(200);
    const completed = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": revOf(current)! },
    });
    expect(completed.statusCode).toBe(200);
    const body = completed.json() as Record<string, unknown>;
    expect(body["status"]).toBe("open");
    expect(typeof body["completed_at"]).toBe("string");

    const live = getDb()
      .prepare(
        `SELECT status FROM task_completions
          WHERE task_id = ? AND occurrence_key = ? AND deleted_at IS NULL`,
      )
      .get(id, `${start}T09:00:00.000Z`) as { status: string } | undefined;
    expect(live?.status).toBe("completed");

    const completionActivity = getDb()
      .prepare(
        `SELECT seq FROM activity
          WHERE entity_id = ? AND action = 'task.complete'
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(id) as { seq: number } | undefined;
    expect(completionActivity).toBeDefined();
    const undone = await api(
      "POST",
      `/api/activity/${completionActivity!.seq}/undo`,
    );
    expect(undone.statusCode).toBe(200);
    const afterUndo = await api("GET", `/api/tasks/${id}`);
    expect(afterUndo.statusCode).toBe(200);
    const afterUndoBody = afterUndo.json() as Record<string, unknown>;
    expect(afterUndoBody["status"]).toBe("open");
    expect(afterUndoBody["completed_at"]).toBeNull();
    expect(afterUndoBody["next_occurrence_at"]).toBe(
      `${start}T09:00:00.000Z`,
    );
    const liveAfterUndo = getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM task_completions
          WHERE task_id = ? AND occurrence_key = ? AND deleted_at IS NULL`,
      )
      .get(id, `${start}T09:00:00.000Z`) as { n: number };
    expect(liveAfterUndo.n).toBe(0);
  });

  it("does not resurrect a future occurrence on a finished series", async () => {
    const id = newId();
    const today = new Date().toISOString().slice(0, 10);
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "One and done",
        dueAt: `${today}T13:00:00.000Z`,
        rrule: "FREQ=DAILY;COUNT=1",
        dtstartLocal: `${today}T13:00:00`,
        timezone: "UTC",
      },
    });
    expect(created.statusCode).toBe(201);
    const done = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(done.statusCode).toBe(200);
    const finished = done.json() as Record<string, unknown>;
    expect(finished["status"]).toBe("done");
    expect(finished["next_occurrence_at"]).toBeNull();

    const again = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": revOf(done) },
    });
    expect(again.statusCode).toBe(200);
    const replay = again.json() as Record<string, unknown>;
    expect(replay["status"]).toBe("done");
    expect(replay["series_ended_at"]).not.toBeNull();
    expect(replay["next_occurrence_at"]).toBeNull();
    expect(replay["rev"]).toBe(finished["rev"]);
  });

  it("replays a recurring complete retry that omits the occurrence key", async () => {
    const id = newId();
    const today = new Date().toISOString().slice(0, 10);
    await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Retry the daily",
        dueAt: `${today}T09:00:00.000Z`,
        rrule: "FREQ=DAILY",
        dtstartLocal: `${today}T09:00:00`,
        timezone: "UTC",
      },
    });
    const first = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"', "idempotency-key": "complete-retry-1" },
    });
    expect(first.statusCode).toBe(200);
    const second = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      // The series advanced on the first call; the original If-Match is stale
      // but a same-key retry must replay before the precondition check.
      headers: { "if-match": '"rev-1"', "idempotency-key": "complete-retry-1" },
    });
    expect(second.statusCode).toBe(200);
    expect(second.headers["idempotent-replayed"]).toBe("true");
    expect(second.json()).toEqual(first.json());
  });

  it("replays a recurring skip retry that omits the occurrence key", async () => {
    const id = newId();
    const today = new Date().toISOString().slice(0, 10);
    await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Retry the skip",
        dueAt: `${today}T09:00:00.000Z`,
        rrule: "FREQ=DAILY",
        dtstartLocal: `${today}T09:00:00`,
        timezone: "UTC",
      },
    });
    const first = await api("POST", `/api/tasks/${id}/skip`, {
      payload: {},
      headers: { "if-match": '"rev-1"', "idempotency-key": "skip-retry-1" },
    });
    expect(first.statusCode).toBe(200);
    const second = await api("POST", `/api/tasks/${id}/skip`, {
      payload: {},
      headers: { "if-match": '"rev-1"', "idempotency-key": "skip-retry-1" },
    });
    expect(second.statusCode).toBe(200);
    expect(second.headers["idempotent-replayed"]).toBe("true");
    expect(second.json()).toEqual(first.json());
  });

  it("does not rewind a recurring series when only reminder fields change", async () => {
    const id = newId();
    const today = new Date().toISOString().slice(0, 10);
    await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Keep the series",
        dueAt: `${today}T09:00:00.000Z`,
        rrule: "FREQ=DAILY",
        dtstartLocal: `${today}T09:00:00`,
        timezone: "UTC",
      },
    });
    const completed = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(completed.statusCode).toBe(200);
    const advanced = completed.json() as {
      next_occurrence_at: string;
      rev: number;
    };
    const nextOccurrence = advanced.next_occurrence_at;
    const patched = await api("PATCH", `/api/tasks/${id}`, {
      payload: { remindOffsetMinutes: -30 },
      headers: { "if-match": `"rev-${advanced.rev}"` },
    });
    expect(patched.statusCode).toBe(200);
    const body = patched.json() as { next_occurrence_at?: string };
    expect(body.next_occurrence_at).toBe(nextOccurrence);
  });

  it("keeps an advanced all-day series and its completions when a PATCH echoes unchanged schedule fields", async () => {
    const id = newId();
    const start = shiftDay(-1);
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Echoed all-day series",
        allDay: true,
        dueDate: start,
        rrule: "FREQ=DAILY",
        dtstartLocal: start,
        timezone: "UTC",
        reminderTimeLocal: "09:00:00",
      },
    });
    expect(created.statusCode).toBe(201);
    const done = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(done.statusCode).toBe(200);
    const advanced = done.json() as {
      next_occurrence_at: string | null;
      next_occurrence_local: string | null;
      occurrence_seq: number;
      rev: number;
    };
    expect(advanced.next_occurrence_at).not.toBeNull();
    expect(advanced.next_occurrence_local).not.toBeNull();
    expect(advanced.occurrence_seq).toBe(1);

    const patched = await api("PATCH", `/api/tasks/${id}`, {
      payload: {
        title: "Echoed all-day series renamed",
        allDay: true,
        dueDate: start,
        rrule: "FREQ=DAILY",
        dtstartLocal: start,
        timezone: "UTC",
        reminderTimeLocal: "09:00:00",
      },
      headers: { "if-match": `"rev-${advanced.rev}"` },
    });
    expect(patched.statusCode).toBe(200);
    const body = patched.json() as {
      title: string;
      next_occurrence_at: string | null;
      next_occurrence_local: string | null;
      occurrence_seq: number;
      rev: number;
    };
    expect(body.title).toBe("Echoed all-day series renamed");
    expect(body.next_occurrence_at).toBe(advanced.next_occurrence_at);
    expect(body.next_occurrence_local).toBe(advanced.next_occurrence_local);
    expect(body.occurrence_seq).toBe(advanced.occurrence_seq);

    // The minimal trigger — echoing only `allDay: true` beside a title edit —
    // must not re-anchor either.
    const echoed = await api("PATCH", `/api/tasks/${id}`, {
      payload: { allDay: true, title: "Echoed all-day series renamed twice" },
      headers: { "if-match": `"rev-${body.rev}"` },
    });
    expect(echoed.statusCode).toBe(200);
    const echoedBody = echoed.json() as {
      next_occurrence_at: string | null;
      next_occurrence_local: string | null;
      occurrence_seq: number;
    };
    expect(echoedBody.next_occurrence_at).toBe(advanced.next_occurrence_at);
    expect(echoedBody.next_occurrence_local).toBe(advanced.next_occurrence_local);
    expect(echoedBody.occurrence_seq).toBe(advanced.occurrence_seq);

    const completion = getDb()
      .prepare(
        `SELECT deleted_at FROM task_completions
          WHERE task_id = ? ORDER BY created_at ASC LIMIT 1`,
      )
      .get(id) as { deleted_at: string | null } | undefined;
    expect(completion).toBeTruthy();
    expect(completion?.deleted_at).toBeNull();
  });

  it("snooze requires If-Match and bumps rev", async () => {
    const id = newId();
    await api("POST", "/api/tasks", { payload: { id, title: "Snoozable" } });
    const until = isoIn(7_200_000);
    const missing = await api("POST", `/api/tasks/${id}/snooze`, {
      payload: { until },
    });
    expect(missing.statusCode).toBe(428);
    const ok = await api("POST", `/api/tasks/${id}/snooze`, {
      payload: { until },
      headers: { "if-match": '"rev-1"' },
    });
    expect(ok.statusCode).toBe(200);
    expect(revOf(ok)).toBe('"rev-2"');
    expect((ok.json() as { snoozed_until?: string }).snoozed_until).toBe(until);
  });

  it("snooze to the past → 400", async () => {
    const id = newId();
    await api("POST", "/api/tasks", { payload: { id, title: "No past snooze" } });
    const res = await api("POST", `/api/tasks/${id}/snooze`, {
      payload: { until: isoIn(-3_600_000) },
      headers: { "if-match": '"rev-1"' },
    });
    expect(res.statusCode).toBe(400);
  });

  it("early completion re-arms the reminder for the next occurrence", async () => {
    const id = newId();
    const start = new Date(Date.now() + 86_400_000);
    const dtstartLocal = `${start.toISOString().slice(0, 10)}T09:00:00`;

    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Early complete",
        rrule: "FREQ=DAILY",
        dtstartLocal,
        timezone: "UTC",
        remindOffsetMinutes: -10,
      },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json() as {
      next_occurrence_at: string;
      remind_at: string;
    };
    const firstOccurrence = body.next_occurrence_at;
    expect(body.remind_at).toBe(
      new Date(Date.parse(firstOccurrence) - 600_000).toISOString(),
    );

    // Complete before the reminder fires. The old code left remind_at on the
    // completed occurrence, so its reminder fired a day early under the next
    // occurrence's key.
    const done = await api("POST", `/api/tasks/${id}/complete`, {
      payload: { occurrenceKey: firstOccurrence },
      headers: { "if-match": revOf(created) as string },
    });
    expect(done.statusCode).toBe(200);
    const after = done.json() as {
      next_occurrence_at: string;
      remind_at: string | null;
    };
    const secondOccurrence = after.next_occurrence_at;
    expect(secondOccurrence).not.toBe(firstOccurrence);
    expect(after.remind_at).toBe(
      new Date(Date.parse(secondOccurrence) - 600_000).toISOString(),
    );
    expect(Date.parse(after.remind_at as string)).toBeGreaterThan(
      Date.parse(firstOccurrence),
    );
  });

  it("completing the last occurrence ends the series and clears reminders", async () => {
    const id = newId();
    const start = new Date(Date.now() + 86_400_000);
    const dtstartLocal = `${start.toISOString().slice(0, 10)}T09:00:00`;
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "One left",
        rrule: "FREQ=DAILY;COUNT=1",
        dtstartLocal,
        timezone: "UTC",
        remindOffsetMinutes: -10,
      },
    });
    expect(created.statusCode).toBe(201);
    const occurrence = (created.json() as { next_occurrence_at: string })
      .next_occurrence_at;

    const done = await api("POST", `/api/tasks/${id}/complete`, {
      payload: { occurrenceKey: occurrence },
      headers: { "if-match": revOf(created) as string },
    });
    const after = done.json() as {
      status: string;
      next_occurrence_at: string | null;
      remind_at: string | null;
    };
    expect(after.status).toBe("done");
    expect(after.next_occurrence_at).toBeNull();
    expect(after.remind_at).toBeNull();
  });

  it("snooze on a finished task → 409 task_not_open", async () => {
    const id = newId();
    await api("POST", "/api/tasks", { payload: { id, title: "Already done" } });
    const done = await api("POST", `/api/tasks/${id}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(done.statusCode).toBe(200);

    const res = await api("POST", `/api/tasks/${id}/snooze`, {
      payload: { until: isoIn(3_600_000) },
      headers: { "if-match": revOf(done) },
    });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { code?: string }).code).toBe("task_not_open");
  });

  it("skip requires If-Match and replays a one-shot cancellation", async () => {
    const id = newId();
    await api("POST", "/api/tasks", { payload: { id, title: "Skippable" } });

    const missing = await api("POST", `/api/tasks/${id}/skip`, { payload: {} });
    expect(missing.statusCode).toBe(428);

    const first = await api("POST", `/api/tasks/${id}/skip`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(first.statusCode).toBe(200);
    expect((first.json() as { status?: string }).status).toBe("cancelled");

    const second = await api("POST", `/api/tasks/${id}/skip`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    expect(second.statusCode).toBe(200);
    expect(second.headers["idempotent-replayed"]).toBe("true");
  });
});

describe("delivery cancellation on state change", () => {
  it("cancels pending deliveries and records activity for complete/snooze/skip/delete", async () => {
    const actions: Array<{
      name: "complete" | "snooze" | "skip" | "delete";
      activity: string;
    }> = [
      { name: "complete", activity: "task.complete" },
      { name: "snooze", activity: "task.snooze" },
      { name: "skip", activity: "task.skip" },
      { name: "delete", activity: "task.delete" },
    ];

    for (const action of actions) {
      const id = newId();
      await api("POST", "/api/tasks", {
        payload: { id, title: `Cancel ${action.name}`, dueAt: isoIn(3_600_000) },
      });
      insertPendingDelivery(id, isoIn(3_600_000));
      insertPendingDelivery(id, isoIn(7_200_000));
      expect(pendingCount(id)).toBe(2);

      const res =
        action.name === "snooze"
          ? await api("POST", `/api/tasks/${id}/snooze`, {
              payload: { until: isoIn(7_200_000) },
              headers: { "if-match": '"rev-1"' },
            })
          : action.name === "delete"
            ? await api("DELETE", `/api/tasks/${id}`, {
                headers: { "if-match": '"rev-1"' },
              })
            : await api("POST", `/api/tasks/${id}/${action.name}`, {
                payload: {},
                headers: { "if-match": '"rev-1"' },
              });
      expect(res.statusCode).toBe(200);
      expect(pendingCount(id)).toBe(0);
      const activity = getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM activity
            WHERE entity_id = ? AND action = ?`,
        )
        .get(id, action.activity) as { n: number };
      expect(activity.n).toBeGreaterThan(0);
    }
  });
});

describe("all-day recurring grouping", () => {
  it("places an all-day daily series in Today by next_occurrence_local", async () => {
    const id = newId();
    const today = todayKey();
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "all-day-daily-today",
        allDay: true,
        dueDate: shiftDay(-5),
        rrule: "FREQ=DAILY",
        dtstartLocal: shiftDay(-5),
        reminderTimeLocal: "09:00:00",
        nextOccurrenceLocal: today,
        timezone: "UTC",
      },
    });
    expect(created.statusCode).toBe(201);

    const res = await api("GET", "/api/tasks?view=today&limit=200");
    expect(res.statusCode).toBe(200);
    const ids = itemsOf<{ id: string }>(res.json()).map((t) => t.id);
    expect(ids).toContain(id);
  });

  it("does not keep a past due_date in Today after the series moved on", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "all-day-daily-upcoming",
        allDay: true,
        dueDate: shiftDay(-1),
        rrule: "FREQ=DAILY",
        dtstartLocal: shiftDay(-1),
        reminderTimeLocal: "09:00:00",
        nextOccurrenceLocal: shiftDay(1),
        timezone: "UTC",
      },
    });
    expect(created.statusCode).toBe(201);

    const todayRes = await api("GET", "/api/tasks?view=today&limit=200");
    const todayIds = itemsOf<{ id: string }>(todayRes.json()).map((t) => t.id);
    expect(todayIds).not.toContain(id);

    const upcoming = await api("GET", "/api/tasks?view=upcoming&limit=200");
    const upcomingIds = itemsOf<{ id: string }>(upcoming.json()).map((t) => t.id);
    expect(upcomingIds).toContain(id);
  });

  it("derives the armed boundary when an all-day series is rescheduled", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "reschedule the all-day series",
        allDay: true,
        dueDate: shiftDay(-3),
        rrule: "FREQ=DAILY",
        dtstartLocal: shiftDay(-3),
        timezone: "UTC",
      },
    });
    expect(created.statusCode).toBe(201);
    const today = todayKey();
    const patched = await api("PATCH", `/api/tasks/${id}`, {
      payload: { dueDate: today, dtstartLocal: today },
      headers: { "if-match": '"rev-1"' },
    });
    expect(patched.statusCode).toBe(200);
    const body = patched.json() as {
      next_occurrence_at?: string | null;
      next_occurrence_local?: string | null;
      occurrence_seq?: number;
    };
    expect(body.next_occurrence_at).not.toBeNull();
    expect(body.next_occurrence_local?.slice(0, 10)).toBe(today);
    expect(typeof body.occurrence_seq).toBe("number");
  });

  it("resolves a DST-gap wall time instead of storing an invalid local slot", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "gap series",
        dueAt: "2026-03-08T07:30:00.000Z",
        rrule: "FREQ=DAILY",
        dtstartLocal: "2026-03-08T02:30:00",
        timezone: "America/New_York",
      },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json() as {
      next_occurrence_at?: string | null;
      next_occurrence_local?: string | null;
    };
    expect(body.next_occurrence_at).toBe("2026-03-08T07:30:00.000Z");
    expect(body.next_occurrence_local).toBe("2026-03-08T03:30:00");
  });
});

describe("scheduled routines on Today", () => {
  it("keeps a due daily routine in today's view after a scheduler tick", async () => {
    const id = newId();
    const today = todayKey();
    const dueAt = `${today}T09:00:00.000Z`;
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "Routine stays on today",
        dueAt,
        rrule: "FREQ=DAILY",
        dtstartLocal: `${today}T09:00:00`,
        timezone: "UTC",
      },
    });
    expect(created.statusCode).toBe(201);

    // Just after the scheduled time. Schedule-mode routines must stay on the
    // current occurrence until the user completes/skips them, so the tick must
    // not auto-advance next_occurrence_at to tomorrow.
    enqueueDueWork(getDb(), {
      now: new Date(Date.parse(dueAt) + 60_000),
      owner: `tasks-test-${id}`,
    });

    const res = await api("GET", "/api/tasks?view=today&limit=200");
    expect(res.statusCode).toBe(200);
    const row = itemsOf<{ id: string }>(res.json()).find((t) => t.id === id);
    expect(row).toBeDefined();
  });
});

describe("views + pagination", () => {
  it("Today contains open due tasks but excludes done", async () => {
    const openId = newId();
    const doneId = newId();
    const dueAt = isoIn(-60_000);
    await api("POST", "/api/tasks", {
      payload: { id: openId, title: "today-open-marker", dueAt },
    });
    await api("POST", "/api/tasks", {
      payload: { id: doneId, title: "today-done-marker", dueAt },
    });
    await api("POST", `/api/tasks/${doneId}/complete`, {
      payload: {},
      headers: { "if-match": '"rev-1"' },
    });
    const res = await api("GET", "/api/tasks?view=today&limit=200");
    expect(res.statusCode).toBe(200);
    const ids = itemsOf<{ id: string }>(res.json()).map((t) => t.id);
    expect(ids).toContain(openId);
    expect(ids).not.toContain(doneId);
  });

  it("upcoming/inbox partition by day key", async () => {
    const futureId = newId();
    const undatedId = newId();
    await api("POST", "/api/tasks", {
      payload: { id: futureId, title: "future-marker", dueAt: isoIn(30 * 86_400_000) },
    });
    await api("POST", "/api/tasks", {
      payload: { id: undatedId, title: "undated-marker" },
    });
    const upcoming = await api("GET", "/api/tasks?view=upcoming&limit=200");
    const upcomingIds = itemsOf<{ id: string }>(upcoming.json()).map((t) => t.id);
    expect(upcomingIds).toContain(futureId);
    expect(upcomingIds).not.toContain(undatedId);

    const inbox = await api("GET", "/api/tasks?view=inbox&limit=200");
    const inboxIds = itemsOf<{ id: string }>(inbox.json()).map((t) => t.id);
    expect(inboxIds).toContain(undatedId);
    expect(inboxIds).not.toContain(futureId);
  });

  it("cursor pagination pages and terminates", async () => {
    const listRes = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Page list" },
    });
    const listId = (listRes.json() as { id: string }).id;
    for (let i = 0; i < 3; i += 1) {
      await api("POST", "/api/tasks", {
        payload: { id: newId(), title: `page-item-${i}`, listId },
      });
    }
    const first = await api(
      "GET",
      `/api/tasks?view=all&listId=${listId}&limit=2`,
    );
    expect(first.statusCode).toBe(200);
    const firstBody = first.json() as {
      items?: unknown[];
      tasks?: unknown[];
      cursor?: string | null;
      next?: string | null;
      nextCursor?: string | null;
      hasMore?: boolean;
    };
    expect(firstBody.items).toHaveLength(2);
    expect(firstBody.tasks).toHaveLength(2);
    expect(firstBody.hasMore).toBe(true);
    expect(firstBody.next).not.toBeNull();
    expect(firstBody.cursor).toBe(firstBody.next);
    const second = await api(
      "GET",
      `/api/tasks?view=all&listId=${listId}&limit=2&cursor=${firstBody.next}`,
    );
    const secondBody = second.json() as {
      items?: unknown[];
      cursor?: string | null;
      next?: string | null;
      hasMore?: boolean;
      nextCursor?: string | null;
    };
    expect(secondBody.items).toHaveLength(1);
    expect(secondBody.next).toBeNull();
    expect(secondBody.nextCursor).toBeNull();
    expect(secondBody.hasMore).toBe(false);

    const invalid = await api(
      "GET",
      `/api/tasks?view=all&listId=${listId}&limit=2&cursor=not-a-cursor`,
    );
    expect(invalid.statusCode).toBe(400);
    expect((invalid.json() as { code?: string }).code).toBe("invalid_cursor");
  });

  it("pages across pre-1970 sort timestamps and legacy long titles", async () => {
    const listRes = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Historical cursor list" },
    });
    expect(listRes.statusCode).toBe(201);
    const list = listRes.json() as { id: string; user_id: string };
    const userId = list.user_id;

    for (const [title, dueDate] of [
      ["Ancient all-day", "1960-01-01"],
      ["Later all-day", "1961-01-01"],
    ] as const) {
      const created = await api("POST", "/api/tasks", {
        payload: { id: newId(), title, listId: list.id, allDay: true, dueDate },
      });
      expect(created.statusCode).toBe(201);
    }

    const first = await api(
      "GET",
      `/api/tasks?view=all&listId=${list.id}&limit=1`,
    );
    expect(first.statusCode).toBe(200);
    const firstBody = first.json() as {
      items: Array<{ title: string; sort_ts: number }>;
      next: string | null;
    };
    expect(firstBody.items[0]?.title).toBe("Ancient all-day");
    expect(firstBody.items[0]?.sort_ts).toBeLessThan(0);
    expect(firstBody.next).toBeTruthy();

    const second = await api(
      "GET",
      `/api/tasks?view=all&listId=${list.id}&limit=1&cursor=${firstBody.next}`,
    );
    expect(second.statusCode).toBe(200);
    expect(
      (second.json() as { items: Array<{ title: string }> }).items[0]?.title,
    ).toBe("Later all-day");

    // Legacy imported rows can exceed the current 1,000-char title cap; the
    // cursor emitted from such a row must still decode on the next page.
    const now = new Date().toISOString();
    const longTitle = `A${"x".repeat(2100)}`;
    const insert = getDb().prepare(
      `INSERT INTO tasks
         (id, user_id, list_id, title, status, priority, due_at, all_day,
          recurrence_mode, clamp_policy, occurrence_seq, missed_count,
          sort_key, rev, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, 'open', 0, ?, 0, 'schedule', 'skip', 0, 0, '', 1, ?, ?, NULL)`,
    );
    insert.run(
      newId(),
      userId,
      list.id,
      longTitle,
      "1962-01-01T00:00:00.000Z",
      now,
      now,
    );
    insert.run(
      newId(),
      userId,
      list.id,
      "B after long title",
      "1963-01-01T00:00:00.000Z",
      now,
      now,
    );

    const longPage = await api(
      "GET",
      `/api/tasks?view=all&listId=${list.id}&limit=3`,
    );
    expect(longPage.statusCode).toBe(200);
    const longBody = longPage.json() as {
      items: Array<{ title: string }>;
      next: string | null;
    };
    expect(longBody.items).toHaveLength(3);
    expect(longBody.items[2]?.title).toBe(longTitle);
    expect(longBody.next).toBeTruthy();
    const afterLong = await api(
      "GET",
      `/api/tasks?view=all&listId=${list.id}&limit=3&cursor=${longBody.next}`,
    );
    expect(afterLong.statusCode).toBe(200);
    const afterBody = afterLong.json() as {
      items: Array<{ title: string }>;
      next: string | null;
    };
    expect(afterBody.items[0]?.title).toBe("B after long title");
    expect(afterBody.next).toBeNull();
  });

  it("filters, orders, and pages 500 tasks in SQL (one query per page)", async () => {
    const listRes = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Perf list" },
    });
    const listId = (listRes.json() as { id: string }).id;
    const userId = (
      getDb().prepare("SELECT id FROM users LIMIT 1").get() as { id: string }
    ).id;
    const now = new Date().toISOString();
    const base = Date.now() + 86_400_000;
    const expected: string[] = [];
    const insert = getDb().prepare(
      `INSERT INTO tasks
         (id, user_id, list_id, title, status, priority, due_at, all_day,
          recurrence_mode, clamp_policy, occurrence_seq, missed_count,
          sort_key, rev, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, 0, 'schedule', 'skip', 0, 0, '', 1, ?, ?, NULL)`,
    );
    const seed = getDb().transaction(() => {
      // Every tenth row is done: the upcoming view must exclude these in SQL.
      for (let i = 0; i < 500; i += 1) {
        const id = newId();
        if (i % 10 !== 0) expected.push(id);
        insert.run(
          id,
          userId,
          listId,
          `perf-${String(i).padStart(3, "0")}`,
          i % 10 === 0 ? "done" : "open",
          new Date(base + i * 60_000).toISOString(),
          now,
          now,
        );
      }
      // Undated open task: belongs to inbox, never to upcoming.
      insert.run(
        newId(),
        userId,
        listId,
        "perf-inbox",
        "open",
        null,
        now,
        now,
      );
    });
    seed();

    const db = getDb();
    const originalPrepare = db.prepare.bind(db);
    let taskListQueries = 0;
    let taskListSql = "";
    const mutable = db as unknown as {
      prepare: (sql: string) => ReturnType<typeof db.prepare>;
    };
    mutable.prepare = ((sql: string) => {
      if (sql.includes("FROM tasks") && sql.includes("ORDER BY")) {
        taskListQueries += 1;
        taskListSql = sql;
      }
      return originalPrepare(sql);
    }) as typeof db.prepare;
    try {
      const first = await api(
        "GET",
        `/api/tasks?view=upcoming&listId=${listId}&limit=20`,
      );
      expect(first.statusCode).toBe(200);
      const firstBody = first.json() as {
        items?: Array<{ id: string }>;
        cursor?: string | null;
        next?: string | null;
      };
      expect(firstBody.items?.map((t) => t.id)).toEqual(expected.slice(0, 20));
      expect(typeof firstBody.next).toBe("string");
      expect(firstBody.next).not.toBe("20");

      const second = await api(
        "GET",
        `/api/tasks?view=upcoming&listId=${listId}&limit=20&cursor=${firstBody.next}`,
      );
      expect(second.statusCode).toBe(200);
      const secondBody = second.json() as {
        items?: Array<{ id: string }>;
        cursor?: string | null;
        next?: string | null;
        hasMore?: boolean;
      };
      expect(secondBody.items?.map((t) => t.id)).toEqual(
        expected.slice(20, 40),
      );
      expect(typeof secondBody.next).toBe("string");
      expect(secondBody.next).not.toBe("40");
      expect(secondBody.hasMore).toBe(true);
      expect(secondBody.items?.some((t) => t.id === expected[0])).toBe(false);

      // Legacy numeric cursors remain offsets over the same stable order.
      const legacy = await api(
        "GET",
        `/api/tasks?view=upcoming&listId=${listId}&limit=20&cursor=20`,
      );
      expect(legacy.statusCode).toBe(200);
      const legacyBody = legacy.json() as { items?: Array<{ id: string }> };
      expect(legacyBody.items?.map((t) => t.id)).toEqual(
        expected.slice(20, 40),
      );
    } finally {
      mutable.prepare = originalPrepare;
    }
    // One tasks SELECT per page request: no per-row queries and no full-table
    // materialisation followed by JS sorting.
    expect(taskListQueries).toBe(3);
    expect(taskListSql).toContain("list_id = ?");
    expect(taskListSql).toContain("LIMIT ? OFFSET ?");
    expect(taskListSql).toContain("ORDER BY t.sort_ts");
    expect(taskListSql).toContain("t.sort_day_key");
    expect(taskListSql).not.toContain("morrow_task_day_key");
  });
});

describe("GET /api/search", () => {
  it("ranks title matches before notes matches", async () => {
    const titleId = newId();
    const notesId = newId();
    await api("POST", "/api/tasks", {
      payload: { id: titleId, title: "oat milk latte", notes: "unrelated" },
    });
    await api("POST", "/api/tasks", {
      payload: { id: notesId, title: "Errands", notes: "buy oat milk latte beans" },
    });
    const res = await api("GET", "/api/search?q=oat%20milk");
    expect(res.statusCode).toBe(200);
    const tasks = itemsOf<{ id: string }>(res.json());
    expect(tasks.length).toBeGreaterThanOrEqual(2);
    expect(tasks[0]?.id).toBe(titleId);
    expect(tasks.map((t) => t.id)).toContain(notesId);
  });

  it("pages with the canonical {items,cursor,next} shape", async () => {
    const marker = `search-page-${newId()}`;
    const ids = [newId(), newId(), newId()];
    for (const id of ids) {
      await api("POST", "/api/tasks", {
        payload: { id, title: `${marker} result`, notes: marker },
      });
    }

    const first = await api("GET", `/api/search?q=${marker}&limit=2`);
    expect(first.statusCode).toBe(200);
    const firstBody = first.json() as {
      items?: Array<{ id: string }>;
      cursor?: string | null;
      next?: string | null;
      nextCursor?: string | null;
      hasMore?: boolean;
    };
    expect(firstBody.items).toHaveLength(2);
    expect(firstBody.hasMore).toBe(true);
    expect(firstBody.next).not.toBeNull();
    expect(firstBody.cursor).toBe(firstBody.next);

    const second = await api(
      "GET",
      `/api/search?q=${marker}&limit=2&cursor=${firstBody.next}`,
    );
    const secondBody = second.json() as {
      items?: Array<{ id: string }>;
      next?: string | null;
      hasMore?: boolean;
    };
    expect(secondBody.items).toHaveLength(1);
    expect(secondBody.next).toBeNull();
    expect(secondBody.hasMore).toBe(false);
    const seen = [...(firstBody.items ?? []), ...(secondBody.items ?? [])].map(
      (t) => t.id,
    );
    expect(new Set(seen).size).toBe(3);
  });

  it("empty query returns no results", async () => {
    const res = await api("GET", "/api/search?q=");
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      items?: unknown[];
      tasks?: unknown[];
      next?: string | null;
      cursor?: string | null;
    };
    expect(body.items).toEqual([]);
    expect(body.tasks).toEqual([]);
    expect(body.next).toBeNull();
    expect(body.cursor).toBeNull();
  });
});
