/**
 * Phase 3 characterization matrix.
 *
 * Locks the shared write-path contract across the four task producers:
 * REST, CalDAV, capture tokens, and MCP (the agent store). The refactor moves
 * the SQL into `packages/domain`; these assertions must stay identical before
 * and after that move:
 *  - one activity row with before/after snapshots;
 *  - the completion row for task.complete;
 *  - recurrence advance (or terminal status);
 *  - pending delivery cancellation;
 *  - a flat snapshot shape (legacy envelopes stay readable by undo).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb, getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { QuotaTracker, TaskStore, applyProposal, callTool } from "@morrow/agent";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";

const PASSWORD = "correct-horse-battery-staple-phase3";
const SETUP_TOKEN = "test-setup-token-phase3-01";

let dir = "";
let app: FastifyInstance;
let cookie = "";
let captureToken = "";
let caldavToken = "";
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

function vtodo(uid: string, summary: string, extra: string[] = []): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Morrow test//EN",
    "BEGIN:VTODO",
    `UID:${uid}`,
    `SUMMARY:${summary}`,
    ...extra,
    "END:VTODO",
    "END:VCALENDAR",
  ].join("\r\n");
}

async function dav(
  method: string,
  path: string,
  opts: { body?: string; headers?: Record<string, string> } = {},
) {
  return app.inject({
    method: method as "GET",
    url: `/caldav${path}`,
    headers: {
      authorization: `Basic ${Buffer.from(`owner:${caldavToken}`).toString("base64")}`,
      ...(opts.body !== undefined
        ? { "content-type": "text/calendar; charset=utf-8" }
        : {}),
      ...(opts.headers ?? {}),
    },
    payload: opts.body,
  });
}

function latestActivity(taskId: string, action?: string): Record<string, unknown> {
  const row = (action
    ? getDb()
        .prepare(
          `SELECT * FROM activity WHERE entity_id = ? AND action = ?
            ORDER BY seq DESC LIMIT 1`,
        )
        .get(taskId, action)
    : getDb()
        .prepare(
          "SELECT * FROM activity WHERE entity_id = ? ORDER BY seq DESC LIMIT 1",
        )
        .get(taskId)) as Record<string, unknown> | undefined;
  expect(row).toBeTruthy();
  return row!;
}

function liveCompletions(taskId: string): number {
  const row = getDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND deleted_at IS NULL",
    )
    .get(taskId) as { n: number };
  return row.n;
}

function journalCount(taskId: string): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM caldav_changes WHERE task_id = ?")
    .get(taskId) as { n: number };
  return row.n;
}

beforeAll(async () => {
  for (const key of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[key] = process.env[key];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-phase3-"));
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

  const stepUp = await api("POST", "/api/auth/password", {
    payload: { password: PASSWORD },
  });
  expect(stepUp.statusCode).toBe(200);
  const capture = await api("POST", "/api/capture/tokens", {
    payload: { name: "Phase 3 capture", kind: "capture" },
  });
  expect(capture.statusCode).toBe(201);
  captureToken = (capture.json() as { token: string }).token;
  const caldav = await api("POST", "/api/capture/tokens", {
    payload: { name: "Phase 3 CalDAV", kind: "caldav" },
  });
  expect(caldav.statusCode).toBe(201);
  caldavToken = (caldav.json() as { token: string }).token;
});

afterAll(async () => {
  await app.close();
  closeDb();
  resetConfigCache();
  rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("Phase 3 path parity", () => {
  it("REST completion writes one activity row, a completion, and cancels deliveries", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: {
        id,
        title: "REST daily",
        dueAt: "2026-11-02T09:00:00.000Z",
        timezone: "UTC",
        rrule: "FREQ=DAILY",
        dtstartLocal: "2026-11-02T09:00:00",
        nextOccurrenceAt: "2026-11-02T09:00:00.000Z",
        nextOccurrenceLocal: "2026-11-02T09:00:00",
      },
    });
    expect(created.statusCode).toBe(201);
    expect(journalCount(id)).toBeGreaterThanOrEqual(1);
    const now = new Date().toISOString();
    getDb()
      .prepare(
        `INSERT INTO deliveries
           (id, task_id, occurrence_key, kind, channel, subscription_id,
            status, attempts, rev, created_at, updated_at)
         VALUES (?, ?, ?, 'reminder', 'webpush', '', 'pending', 0, 1, ?, ?)`,
      )
      .run(newId(), id, "2026-11-02T09:00:00.000Z", now, now);

    const completed = await api("POST", `/api/tasks/${id}/complete`, {
      payload: { occurrenceKey: "2026-11-02T09:00:00.000Z" },
      headers: { "if-match": '"rev-1"' },
    });
    expect(completed.statusCode).toBe(200);
    const task = getDb()
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(id) as Record<string, unknown>;
    expect(typeof task["completed_at"]).toBe("string");
    const nextOccurrence = String(task["next_occurrence_at"]);
    // Completion anchors on max(occurrence, completed_at), so the next daily
    // boundary is the first future 09:00 on the fixed grid rather than the
    // immediately following day of the stale occurrence.
    expect(Date.parse(nextOccurrence)).toBeGreaterThan(
      Date.parse(String(task["completed_at"])),
    );
    expect(nextOccurrence.slice(11, 19)).toBe("09:00:00");
    expect(liveCompletions(id)).toBe(1);
    const deliveries = getDb()
      .prepare("SELECT COUNT(*) AS n FROM deliveries WHERE task_id = ?")
      .get(id) as { n: number };
    expect(deliveries.n).toBe(0);

    const activity = latestActivity(id, "task.complete");
    const after = JSON.parse(String(activity["after_json"])) as {
      completion?: { id?: string };
    };
    expect(after.completion?.id).toBeTruthy();
    expect(JSON.parse(String(activity["before_json"]))["next_occurrence_at"]).toBe(
      "2026-11-02T09:00:00.000Z",
    );
  });

  it("capture quick-create writes a flat task.create snapshot", async () => {
    const captured = await app.inject({
      method: "POST",
      url: "/api/capture/quick",
      headers: { authorization: `Bearer ${captureToken}` },
      payload: { text: "Captured milk tomorrow 9am", timezone: "UTC" },
    });
    expect(captured.statusCode).toBe(201);
    const body = captured.json() as { task: { id: string } };
    expect(journalCount(body.task.id)).toBeGreaterThanOrEqual(1);
    const activity = latestActivity(body.task.id, "task.create");
    expect(activity["actor"]).toBe("capture-token");
    const after = JSON.parse(String(activity["after_json"])) as {
      id?: string;
      title?: string;
    };
    expect(after.id).toBe(body.task.id);
    expect(after.title).toBe("Captured milk");
    expect(after).not.toHaveProperty("task");
  });

  it("CalDAV completed PUT writes a completion inside the activity snapshot", async () => {
    const uid = `${newId()}@phase3`;
    const href = `${newId()}.ics`;
    const base = vtodo(uid, "CalDAV recurring done", [
      "DTSTART:20261102T090000Z",
      "DUE:20261102T090000Z",
      "RRULE:FREQ=DAILY;COUNT=3",
    ]);
    const created = await dav("PUT", `/calendars/inbox/${href}`, {
      body: base,
    });
    expect(created.statusCode).toBe(201);
    const task = getDb()
      .prepare("SELECT * FROM tasks WHERE ical_uid = ? AND deleted_at IS NULL")
      .get(uid) as Record<string, unknown>;
    expect(journalCount(String(task["id"]))).toBeGreaterThanOrEqual(1);
    const put = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "CalDAV recurring done", [
        "DTSTART:20261102T090000Z",
        "DUE:20261102T090000Z",
        "RRULE:FREQ=DAILY;COUNT=3",
        "STATUS:COMPLETED",
        "PERCENT-COMPLETE:100",
        "COMPLETED:20261102T120000Z",
      ]),
    });
    expect(put.statusCode).toBe(204);
    const after = getDb()
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(String(task["id"])) as Record<string, unknown>;
    expect(after["next_occurrence_at"]).toBe("2026-11-03T09:00:00.000Z");
    expect(liveCompletions(String(task["id"]))).toBe(1);
    const activity = latestActivity(String(task["id"]));
    expect(["task.update", "task.complete"]).toContain(String(activity["action"]));
    const snapshot = JSON.parse(String(activity["after_json"])) as {
      completion?: { id?: string };
    };
    expect(snapshot.completion?.id).toBeTruthy();

    // Undo parity: the recorded completion is removed with the status revert,
    // so the same occurrence can be completed again.
    const undone = await api(
      "POST",
      `/api/activity/${String(activity["seq"])}/undo`,
    );
    expect(undone.statusCode).toBe(200);
    expect(liveCompletions(String(task["id"]))).toBe(0);
    const reverted = getDb()
      .prepare("SELECT next_occurrence_at FROM tasks WHERE id = ?")
      .get(String(task["id"])) as { next_occurrence_at: string | null };
    expect(reverted.next_occurrence_at).toBe("2026-11-02T09:00:00.000Z");
  });

  it("MCP create + complete uses the same task writes and activity snapshots", async () => {
    const store = new TaskStore(getDb());
    const ctx = {
      store,
      quotas: new QuotaTracker(),
      auth: {
        tokenId: "primary",
        userId: store.getUser().id,
        scopes: ["read", "write", "propose"],
      },
      sessionId: "phase3-characterization",
      actorId: "assistant",
      now: new Date(),
    };
    const createdProposal = await callTool(ctx, "morrow_propose_changes", {
      summary: "MCP milk",
      operations: [
        {
          kind: "create_item",
          title: "MCP milk",
          dueDate: "2026-11-03",
          remindTime: "09:00",
        },
      ],
    });
    expect(createdProposal.ok).toBe(true);
    const proposalId = (createdProposal.data as { proposalId: string }).proposalId;
    const proposal = store.getProposal(proposalId);
    const applied = applyProposal(store, proposalId, {
      actorId: store.getUser().id,
      baseRev: proposal?.baseRev ?? undefined,
    });
    expect(applied.applied).toBe(1);
    const task = (
      getDb()
        .prepare("SELECT id, rev FROM tasks WHERE title = 'MCP milk'")
        .get() as { id: string; rev: number }
    );
    expect(journalCount(task.id)).toBeGreaterThanOrEqual(1);
    const createActivity = latestActivity(task.id, "task.create");
    expect(JSON.parse(String(createActivity["after_json"]))["id"]).toBe(task.id);

    const completeProposal = await callTool(ctx, "morrow_propose_changes", {
      summary: "Complete MCP milk",
      operations: [
        { kind: "complete_item", itemId: task.id, completed: true },
      ],
    });
    expect(completeProposal.ok).toBe(true);
    const completeId = (completeProposal.data as { proposalId: string }).proposalId;
    const completeRecord = store.getProposal(completeId);
    const completed = applyProposal(store, completeId, {
      actorId: store.getUser().id,
      baseRev: completeRecord?.baseRev ?? undefined,
    });
    expect(completed.applied).toBe(1);
    const completeActivity = latestActivity(task.id, "task.complete");
    const after = JSON.parse(String(completeActivity["after_json"])) as {
      status?: string;
      completion?: { id?: string };
    };
    expect(after.status).toBe("done");
    expect(after.completion?.id).toBeTruthy();
    expect(liveCompletions(task.id)).toBe(1);
  });
});
