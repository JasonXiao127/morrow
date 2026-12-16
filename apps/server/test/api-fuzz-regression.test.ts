/**
 * API fuzz regressions: duplicated scalar query params, bogus plan-my-day
 * timezones, empty task PATCHes, and framework error shapes must be clean
 * 400/414 problem+json responses — never an authenticated 500.
 *
 * Duplicate-param policy (tasks + proposals + activity): scalar query
 * parameters that arrive as an array (repeated key) are REJECTED with
 * 400 `invalid_request`, never coerced to their first value. Ambiguous
 * repeats have no safe deterministic meaning, and coercion hid the bug.
 *
 * Follow-up sites follow their own route family's error shape instead:
 * search + capture-email reject dup scalars as 400 `invalid_request`;
 * the CalDAV token feeds treat a dup `token` as an invalid credential
 * (the same 401 challenge an invalid single token gets); raw ICS import
 * rejects a dup `listId` as 400 `invalid_import` like other bad params
 * in that handler. DAV (`/caldav/*`) routes never read a query token, so
 * a dup there stays ignored.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";

const PASSWORD = "correct-horse-battery-staple-99";
const SETUP_TOKEN = "test-setup-token-fuzz-01";

let dir = "";
let app: FastifyInstance;
let cookie = "";
let captureTokenFuzz = "";
let caldavTokenFuzz = "";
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

async function ensureTokens(): Promise<void> {
  if (captureTokenFuzz && caldavTokenFuzz) return;
  const stepUp = await api("POST", "/api/auth/password", {
    payload: { password: PASSWORD },
  });
  expect(stepUp.statusCode).toBe(200);
  if (!captureTokenFuzz) {
    const capture = await api("POST", "/api/capture/tokens", {
      payload: { name: "Fuzz capture" },
    });
    expect(capture.statusCode).toBe(201);
    captureTokenFuzz = (capture.json() as { token: string }).token;
  }
  if (!caldavTokenFuzz) {
    const caldav = await api("POST", "/api/capture/tokens", {
      payload: { name: "Fuzz CalDAV", kind: "caldav" },
    });
    expect(caldav.statusCode).toBe(201);
    caldavTokenFuzz = (caldav.json() as { token: string }).token;
  }
}

function importIcs(uid: string): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Morrow fuzz//EN",
    "BEGIN:VTODO",
    `UID:${uid}`,
    "SUMMARY:Fuzz import task",
    "END:VTODO",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

async function importRaw(url: string, ics: string) {
  return app.inject({
    method: "POST",
    url,
    headers: { cookie, "content-type": "text/calendar; charset=utf-8" },
    payload: ics,
  });
}

function expectInvalidRequest(res: Awaited<ReturnType<typeof api>>): void {
  expect(res.statusCode).toBe(400);
  expect(String(res.headers["content-type"] ?? "")).toContain(
    "application/problem+json",
  );
  expect((res.json() as { code?: string }).code).toBe("invalid_request");
}

beforeAll(async () => {
  for (const k of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[k] = process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-fuzz-regression-"));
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
    // A test below may already have closed the listener.
  }
  closeDb();
  resetConfigCache();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("duplicated scalar query params (tasks)", () => {
  it("rejects dup view/tagId/listId/status/limit/cursor with 400, not 500", async () => {
    for (const url of [
      "/api/tasks?view=today&view=inbox",
      "/api/tasks?tagId=a&tagId=b",
      "/api/tasks?listId=a&listId=b",
      "/api/tasks?status=open&status=done",
      "/api/tasks?limit=1&limit=2",
      "/api/tasks?cursor=a&cursor=b",
    ]) {
      expectInvalidRequest(await api("GET", url));
    }
  });

  it("keeps single-valued task views working", async () => {
    for (const url of [
      "/api/tasks?view=today",
      "/api/tasks?view=all&status=open&limit=5",
      "/api/tasks",
    ]) {
      const res = await api("GET", url);
      expect(res.statusCode).toBe(200);
    }
  });
});

describe("duplicated scalar query params (proposals)", () => {
  it("rejects dup status/conversationId/limit with 400, not 500", async () => {
    for (const url of [
      "/api/proposals?status=pending&status=all",
      "/api/proposals?conversationId=a&conversationId=b",
      "/api/proposals?limit=1&limit=2",
    ]) {
      expectInvalidRequest(await api("GET", url));
    }
  });

  it("keeps single-valued proposal listing working", async () => {
    for (const url of [
      "/api/proposals?status=all",
      "/api/proposals?status=pending&limit=5",
      "/api/proposals",
    ]) {
      const res = await api("GET", url);
      expect(res.statusCode).toBe(200);
      expect(Array.isArray((res.json() as { proposals?: unknown }).proposals)).toBe(
        true,
      );
    }
  });
});

describe("duplicated scalar query params (activity, routes.ts)", () => {
  it("rejects dup cursor/limit/order with 400", async () => {
    for (const url of [
      "/api/activity?cursor=1&cursor=2",
      "/api/activity?limit=1&limit=2",
      "/api/activity?order=asc&order=desc",
    ]) {
      expectInvalidRequest(await api("GET", url));
    }
  });

  it("keeps single-valued activity listing working", async () => {
    const res = await api("GET", "/api/activity?limit=5&order=asc");
    expect(res.statusCode).toBe(200);
  });
});

describe("POST /api/assistant/plan-my-day timezone validation", () => {
  it("rejects a bogus IANA timezone with 400 invalid_timezone, not 500", async () => {
    const res = await api("POST", "/api/assistant/plan-my-day", {
      payload: { timezone: "Bogus/Zone" },
    });
    expect(res.statusCode).toBe(400);
    expect(String(res.headers["content-type"] ?? "")).toContain(
      "application/problem+json",
    );
    expect((res.json() as { code?: string }).code).toBe("invalid_timezone");
  });

  it("keeps numeric/empty timezone rejections as 400 (existing zod contract)", async () => {
    for (const payload of [{ timezone: 123 }, { timezone: "" }]) {
      const res = await api("POST", "/api/assistant/plan-my-day", { payload });
      expect(res.statusCode).toBe(400);
    }
  });

  it("surfaces the first zod issue message as detail (UX-2)", async () => {
    const res = await api("POST", "/api/assistant/plan-my-day", {
      payload: { timezone: "" },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { detail?: string; code?: string };
    expect(body.code).toBe("invalid_request");
    expect(body.detail).toBe(
      "Too small: expected string to have >=1 characters",
    );
  });

  it("accepts a valid timezone and a missing timezone unchanged", async () => {
    for (const payload of [{ timezone: "America/New_York" }, {}, { timezone: "UTC" }]) {
      const res = await api("POST", "/api/assistant/plan-my-day", { payload });
      expect(res.statusCode).toBe(200);
    }
  });
});

describe("empty task PATCH", () => {
  it("rejects {} / unknown-only / baseRev-only patches with 400 invalid_task and no rev bump", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Fuzz target" },
      headers: { "idempotency-key": id },
    });
    expect(created.statusCode).toBe(201);
    const rev = (created.json() as { rev: number }).rev;

    for (const payload of [{}, { bogusField: 1 }, { baseRev: rev }]) {
      const res = await api("PATCH", `/api/tasks/${id}`, {
        payload,
        headers: { "if-match": `"rev-${rev}"` },
      });
      expect(res.statusCode).toBe(400);
      expect((res.json() as { code?: string }).code).toBe("invalid_task");
    }

    const after = await api("GET", `/api/tasks/${id}`);
    expect((after.json() as { rev: number }).rev).toBe(rev);
  });

  it("still bumps rev for a real field patch", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Real patch" },
      headers: { "idempotency-key": id },
    });
    expect(created.statusCode).toBe(201);
    const patched = await api("PATCH", `/api/tasks/${id}`, {
      payload: { title: "Real patch, renamed" },
      headers: { "if-match": '"rev-1"' },
    });
    expect(patched.statusCode).toBe(200);
    expect((patched.json() as { rev: number }).rev).toBe(2);
  });
});

describe("duplicated scalar query params (search)", () => {
  it("rejects dup q/limit/cursor with 400 invalid_request, not 500", async () => {
    for (const url of [
      "/api/search?q=a&q=b",
      "/api/search?q=needle&limit=1&limit=2",
      "/api/search?q=needle&cursor=a&cursor=b",
    ]) {
      expectInvalidRequest(await api("GET", url));
    }
  });

  it("keeps single-valued search (and empty q) working", async () => {
    const marker = `fuzzneedle${newId().slice(0, 8)}`;
    const created = await api("POST", "/api/tasks", {
      payload: { id: newId(), title: `${marker} task` },
      headers: { "idempotency-key": newId() },
    });
    expect(created.statusCode).toBe(201);
    const res = await api("GET", `/api/search?q=${marker}&limit=5`);
    expect(res.statusCode).toBe(200);
    const items = (res.json() as { items: Array<{ title: string }> }).items;
    expect(items.some((task) => task.title === `${marker} task`)).toBe(true);
    const empty = await api("GET", "/api/search?q=");
    expect(empty.statusCode).toBe(200);
    expect((empty.json() as { items: unknown[] }).items).toEqual([]);
  });
});

describe("duplicated scalar query params (capture email token)", () => {
  it("rejects a dup token with 400 invalid_request, not 500", async () => {
    await ensureTokens();
    const res = await app.inject({
      method: "POST",
      url: `/api/inbound/email?token=${encodeURIComponent(captureTokenFuzz)}&token=other`,
      payload: { subject: "Dup token fuzz", text: "tomorrow" },
    });
    expect(res.statusCode).toBe(400);
    expect(String(res.headers["content-type"] ?? "")).toContain(
      "application/problem+json",
    );
    const body = res.json() as { code?: string; detail?: string };
    expect(body.code).toBe("invalid_request");
    expect(body.detail).toContain("token must appear at most once.");
  });

  it("keeps a single email token working and a bad one at 401", async () => {
    await ensureTokens();
    const ok = await app.inject({
      method: "POST",
      url: `/api/inbound/email?token=${encodeURIComponent(captureTokenFuzz)}`,
      payload: { subject: "Single token fuzz", text: "tomorrow" },
    });
    expect(ok.statusCode).toBe(201);
    const bad = await app.inject({
      method: "POST",
      url: "/api/inbound/email?token=not-a-token",
      payload: { subject: "Bad token fuzz", text: "tomorrow" },
    });
    expect(bad.statusCode).toBe(401);
    expect((bad.json() as { code?: string }).code).toBe("invalid_token");
  });
});

describe("duplicated scalar query params (CalDAV feeds + import)", () => {
  it("treats a dup feed token as an invalid credential (401 challenge), not 500", async () => {
    await ensureTokens();
    for (const route of ["/api/calendar.ics", "/api/tasks.ics"]) {
      const res = await app.inject({
        method: "GET",
        url: `${route}?token=${encodeURIComponent(caldavTokenFuzz)}&token=other`,
      });
      expect(res.statusCode).toBe(401);
      expect(String(res.headers["www-authenticate"] ?? "")).toContain("Basic");
      expect(String(res.headers["content-type"] ?? "")).toContain(
        "application/problem+json",
      );
      expect((res.json() as { code?: string }).code).toBe("unauthorized");
    }
  });

  it("keeps single-valued feed tokens working", async () => {
    await ensureTokens();
    for (const route of ["/api/calendar.ics", "/api/tasks.ics"]) {
      const res = await app.inject({
        method: "GET",
        url: `${route}?token=${encodeURIComponent(caldavTokenFuzz)}`,
      });
      expect(res.statusCode).toBe(200);
      expect(String(res.headers["content-type"] ?? "")).toContain(
        "text/calendar",
      );
    }
  });

  it("ignores a dup query token on DAV routes (Basic auth governs, no query reader)", async () => {
    await ensureTokens();
    const res = await app.inject({
      method: "PROPFIND",
      url: "/caldav/calendars/inbox/?token=a&token=b",
      headers: {
        authorization: `Basic ${Buffer.from(`owner:${caldavTokenFuzz}`).toString("base64")}`,
        depth: "0",
        "content-type": "application/xml; charset=utf-8",
      },
      payload:
        '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:displayname/></d:prop></d:propfind>',
    });
    expect(res.statusCode).toBe(207);
  });

  it("rejects a dup listId on raw ICS import with 400 invalid_import, not 500", async () => {
    const res = await importRaw(
      "/api/import/ics?listId=a&listId=b",
      importIcs("dup-listid@example.test"),
    );
    expect(res.statusCode).toBe(400);
    expect(String(res.headers["content-type"] ?? "")).toContain(
      "application/problem+json",
    );
    const body = res.json() as { code?: string; detail?: string };
    expect(body.code).toBe("invalid_import");
    expect(body.detail).toContain("listId must appear at most once.");
  });

  it("keeps single-valued raw import unchanged (200 inbox, 404 bogus list)", async () => {
    const ok = await importRaw(
      "/api/import/ics",
      importIcs("single-import@example.test"),
    );
    expect(ok.statusCode).toBe(200);
    const bogus = await importRaw(
      "/api/import/ics?listId=no-such-list",
      importIcs("single-bogus-list@example.test"),
    );
    expect(bogus.statusCode).toBe(404);
    expect((bogus.json() as { code?: string }).code).toBe("list_not_found");
  });
});

describe("task PATCH null-clear semantics (D1 priority, D6 all-day orphan)", () => {
  const NUL = String.fromCharCode(0);

  async function createTask(payload: Record<string, unknown>) {
    const id = newId();
    const res = await api("POST", "/api/tasks", {
      payload: { id, ...payload },
      headers: { "idempotency-key": id },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as {
      id: string;
      rev: number;
      priority: number;
      due_date: string | null;
      due_at: string | null;
      all_day: number;
      title: string;
      notes: string | null;
    };
  }

  it("PATCH priority:null clears to 0 with exactly one rev bump; absent priority retains", async () => {
    const task = await createTask({ title: "Priority null target", priority: 3 });
    expect(task.priority).toBe(3);

    const cleared = await api("PATCH", `/api/tasks/${task.id}`, {
      payload: { priority: null },
      headers: { "if-match": `"rev-${task.rev}"` },
    });
    expect(cleared.statusCode).toBe(200);
    expect((cleared.json() as { priority: number }).priority).toBe(0);
    expect((cleared.json() as { rev: number }).rev).toBe(task.rev + 1);

    // Absent priority retains (here: the cleared 0).
    const renamed = await api("PATCH", `/api/tasks/${task.id}`, {
      payload: { title: "Priority null target, renamed" },
      headers: { "if-match": `"rev-${task.rev + 1}"` },
    });
    expect(renamed.statusCode).toBe(200);
    expect((renamed.json() as { priority: number }).priority).toBe(0);

    // Set a priority again, then patch an unrelated field: it is retained.
    const set = await api("PATCH", `/api/tasks/${task.id}`, {
      payload: { priority: 2 },
      headers: { "if-match": `"rev-${task.rev + 2}"` },
    });
    expect((set.json() as { priority: number }).priority).toBe(2);
    const noted = await api("PATCH", `/api/tasks/${task.id}`, {
      payload: { notes: "unrelated edit" },
      headers: { "if-match": `"rev-${task.rev + 3}"` },
    });
    expect(noted.statusCode).toBe(200);
    expect((noted.json() as { priority: number }).priority).toBe(2);
  });

  it("PATCH dueDate:null alone on an all-day task also clears allDay (unschedule)", async () => {
    const task = await createTask({
      title: "All-day unschedule target",
      dueDate: "2026-12-20",
      allDay: true,
    });
    expect(task.all_day).toBe(1);
    expect(task.due_date).toBe("2026-12-20");

    const res = await api("PATCH", `/api/tasks/${task.id}`, {
      payload: { dueDate: null },
      headers: { "if-match": `"rev-${task.rev}"` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { due_date: string | null; all_day: number };
    expect(body.due_date).toBeNull();
    expect(body.all_day).toBe(0);
  });

  it("PATCH dueDate:null on a timed task leaves it timed with dueAt unchanged", async () => {
    const dueAt = "2026-12-20T15:00:00.000Z";
    const task = await createTask({ title: "Timed dueDate null target", dueAt });
    expect(task.all_day).toBe(0);
    expect(task.due_at).toBe(dueAt);

    const res = await api("PATCH", `/api/tasks/${task.id}`, {
      payload: { dueDate: null },
      headers: { "if-match": `"rev-${task.rev}"` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      due_date: string | null;
      due_at: string | null;
      all_day: number;
    };
    expect(body.due_date).toBeNull();
    expect(body.due_at).toBe(dueAt);
    expect(body.all_day).toBe(0);
  });

  it("rejects NUL in title and notes (POST + PATCH) with 400 invalid_task, allows \\n/\\t/\\r in notes", async () => {
    const badTitle = await api("POST", "/api/tasks", {
      payload: { title: `bad${NUL}title` },
    });
    expect(badTitle.statusCode).toBe(400);
    expect((badTitle.json() as { code?: string }).code).toBe("invalid_task");

    const badNotes = await api("POST", "/api/tasks", {
      payload: { title: "Bad notes target", notes: `bad${NUL}notes` },
    });
    expect(badNotes.statusCode).toBe(400);
    expect((badNotes.json() as { code?: string }).code).toBe("invalid_task");

    const LF = String.fromCharCode(10);
    const TAB = String.fromCharCode(9);
    const CR = String.fromCharCode(13);
    const okNotes = `line1${LF}line2${TAB}tab${CR}${LF}`;
    const ok = await api("POST", "/api/tasks", {
      payload: { title: "Good notes target", notes: okNotes },
    });
    expect(ok.statusCode).toBe(201);
    expect((ok.json() as { notes: string }).notes).toBe(okNotes);

    const task = ok.json() as { id: string; rev: number };
    for (const payload of [
      { title: `bad${NUL}patch` },
      { notes: `bad${NUL}patch` },
    ]) {
      const res = await api("PATCH", `/api/tasks/${task.id}`, {
        payload,
        headers: { "if-match": `"rev-${task.rev}"` },
      });
      expect(res.statusCode).toBe(400);
      expect((res.json() as { code?: string }).code).toBe("invalid_task");
    }
    // No rev bump from the rejected patches.
    const after = await api("GET", `/api/tasks/${task.id}`);
    expect((after.json() as { rev: number }).rev).toBe(task.rev);
  });

  it("rejects lone surrogates in title/notes with 400 invalid_task", async () => {
    const HIGH = String.fromCharCode(0xd800);
    const LOW = String.fromCharCode(0xdc00);
    for (const payload of [
      { title: `lone${HIGH}title` },
      { title: `lone${LOW}title` },
      { title: "Lone notes title", notes: `lone${HIGH}notes` },
      { title: "Lone notes title", notes: `lone${LOW}notes` },
    ]) {
      const res = await api("POST", "/api/tasks", { payload });
      expect(res.statusCode).toBe(400);
      expect((res.json() as { code?: string }).code).toBe("invalid_task");
    }

    const task = await createTask({ title: "Surrogate patch target" });
    const res = await api("PATCH", `/api/tasks/${task.id}`, {
      payload: { title: `lone${HIGH}patch` },
      headers: { "if-match": `"rev-${task.rev}"` },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code?: string }).code).toBe("invalid_task");
  });

  it("rejects DEL and C1 characters in POST/PATCH titles with 400 invalid_task", async () => {
    const DEL = "\u007f";
    const C1 = ["\u0080", "\u0085", "\u009f"];
    for (const bad of [DEL, ...C1]) {
      const res = await api("POST", "/api/tasks", {
        payload: { title: `bad${bad}title` },
      });
      expect(res.statusCode).toBe(400);
      expect((res.json() as { code?: string }).code).toBe("invalid_task");
    }

    const task = await createTask({ title: "DEL/C1 patch target" });
    for (const bad of [DEL, ...C1]) {
      const res = await api("PATCH", `/api/tasks/${task.id}`, {
        payload: { title: `patched${bad}title` },
        headers: { "if-match": `"rev-${task.rev}"` },
      });
      expect(res.statusCode).toBe(400);
      expect((res.json() as { code?: string }).code).toBe("invalid_task");
    }
    // No rev bump from the rejected patches.
    const after = await api("GET", `/api/tasks/${task.id}`);
    expect((after.json() as { rev: number }).rev).toBe(task.rev);
  });

  it("surfaces the first zod issue as the problem detail without echoing user input (tab/newline titles, POST + PATCH)", async () => {
    const TAB = String.fromCharCode(9);
    const LF = String.fromCharCode(10);
    const SENTINEL = "echo-sentinel-42";
    for (const bad of [`bad${TAB}${SENTINEL}`, `bad${LF}${SENTINEL}`]) {
      const res = await api("POST", "/api/tasks", { payload: { title: bad } });
      expect(res.statusCode).toBe(400);
      const body = res.json() as { code?: string; detail?: string };
      expect(body.code).toBe("invalid_task");
      expect(body.detail).toContain("control characters");
      expect(JSON.stringify(body)).not.toContain(SENTINEL);
    }

    const task = await createTask({ title: "Detail surfacing target" });
    const res = await api("PATCH", `/api/tasks/${task.id}`, {
      payload: { title: `bad${TAB}${SENTINEL}` },
      headers: { "if-match": `"rev-${task.rev}"` },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code?: string; detail?: string };
    expect(body.code).toBe("invalid_task");
    expect(body.detail).toContain("control characters");
    expect(JSON.stringify(body)).not.toContain(SENTINEL);

    // No rev bump from the rejected patch.
    const after = await api("GET", `/api/tasks/${task.id}`);
    expect((after.json() as { rev: number }).rev).toBe(task.rev);
  });

  it("rejects DEL and C1 characters in list, tag, and subtask names", async () => {
    const DEL = "\u007f";
    const NEL = "\u0085";

    const list = await api("POST", "/api/lists", {
      payload: { name: `bad${DEL}list` },
    });
    expect(list.statusCode).toBe(400);

    const tag = await api("POST", "/api/tags", {
      payload: { name: `bad${NEL}tag` },
    });
    expect(tag.statusCode).toBe(400);
    expect((tag.json() as { code?: string }).code).toBe("invalid_tag");
    // UX-2: detail carries the schema refine message, not the generic text.
    expect((tag.json() as { detail?: string }).detail).toBe(
      "tag name must not contain DEL or C1 control characters",
    );

    const task = await createTask({ title: "DEL/C1 subtask target" });
    const subtask = await api("POST", `/api/tasks/${task.id}/subtasks`, {
      payload: { title: `bad${DEL}subtask` },
    });
    expect(subtask.statusCode).toBe(400);
    expect((subtask.json() as { code?: string }).code).toBe("invalid_subtask");
    expect((subtask.json() as { detail?: string }).detail).toBe(
      "title must not contain DEL or C1 control characters",
    );

    // Normal unicode names still work.
    const okList = await api("POST", "/api/lists", {
      payload: { name: "ok 🚀 中文 café" },
    });
    expect(okList.statusCode).toBe(201);
  });

  it("still accepts valid emoji, CJK, and combining characters in title/notes", async () => {
    const title = "🚀 你好世界 café done";
    const notes = "emoji 🎉, CJK 汉字, combining é — all fine";
    const res = await api("POST", "/api/tasks", { payload: { title, notes } });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { title: string; notes: string };
    expect(body.title).toBe(title);
    expect(body.notes).toBe(notes);
  });
});

describe("framework error shapes", () => {
  it("answers an over-long route param (414) as problem+json uri_too_long", async () => {
    const res = await api(
      "POST",
      `/api/activity/batch/${"a".repeat(10_000)}/undo`,
      { payload: {} },
    );
    expect(res.statusCode).toBe(414);
    expect(String(res.headers["content-type"] ?? "")).toContain(
      "application/problem+json",
    );
    const body = res.json() as { code?: string; status?: number; title?: string };
    expect(body.code).toBe("uri_too_long");
    expect(body.status).toBe(414);
  });

  it("answers a malformed raw HTTP request as problem+json bad_request (llhttp)", async () => {
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const port = Number(new URL(address).port);
    try {
      const raw = await new Promise<string>((resolve, reject) => {
        const socket = createConnection({ port, host: "127.0.0.1" });
        let data = "";
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error(`timed out waiting for llhttp response; got: ${data}`));
        }, 5_000);
        socket.on("data", (chunk: Buffer) => {
          data += chunk.toString("utf8");
        });
        socket.on("end", () => {
          clearTimeout(timer);
          resolve(data);
        });
        socket.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        socket.write("NOTHTTP\r\n\r\n");
      });
      expect(raw).toContain("400");
      expect(raw).toContain("application/problem+json");
      const body = raw.slice(raw.indexOf("{"));
      expect((JSON.parse(body) as { code?: string }).code).toBe("bad_request");
    } finally {
      await app.close().catch(() => undefined);
    }
  });
});
