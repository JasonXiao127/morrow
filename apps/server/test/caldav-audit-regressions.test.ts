/**
 * Regression coverage for the adversarial audit findings in CalDAV/ICS.
 */
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb, getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import {
  CalDavIcsError,
  escapeIcs,
  parseCalDavIcs,
  vtimezoneForTask,
  type CalDavTask,
} from "../src/caldavVtodo.js";
import { parseIcsFile } from "../src/icsImport.js";
import { syncExdates } from "../src/caldavExceptions.js";
import type { CalDavCollection } from "../src/caldavCore.js";

const PASSWORD = "correct-horse-battery-staple-caldav-audit";
const SETUP_TOKEN = "test-setup-token-caldav-audit-01";
const PROPFIND_BODY_FOR_AUDIT =
  '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:resourcetype/><d:displayname/></d:prop></d:propfind>';

let dir = "";
let app: FastifyInstance;
let cookie = "";
let caldavToken = "";
const savedEnv: Record<string, string | undefined> = {};

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return String(first).split(";")[0] as string;
}

async function api(
  method: string,
  url: string,
  opts: {
    payload?: unknown;
    headers?: Record<string, string>;
    cookie?: string;
  } = {},
) {
  return app.inject({
    method: method as "GET",
    url,
    headers: { cookie: opts.cookie ?? cookie, ...(opts.headers ?? {}) },
    payload: opts.payload,
  });
}

async function dav(
  method: string,
  path: string,
  opts: {
    body?: string;
    headers?: Record<string, string>;
    token?: string;
  } = {},
) {
  return app.inject({
    method: method as "GET",
    url: `/caldav${path}`,
    headers: {
      authorization: `Basic ${Buffer.from(`owner:${opts.token ?? caldavToken}`).toString("base64")}`,
      ...(opts.body !== undefined
        ? { "content-type": "text/calendar; charset=utf-8" }
        : {}),
      ...(opts.headers ?? {}),
    },
    payload: opts.body,
  });
}

function vtodo(
  uid: string,
  summary: string,
  extra: string[] = [],
): string {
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

function syncBody(token: string, level = "1", includeData = false): string {
  return `<?xml version="1.0"?><d:sync-collection xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:sync-token>${token}</d:sync-token><d:sync-level>${level}</d:sync-level><d:prop><d:getetag/>${includeData ? "<cal:calendar-data/>" : ""}</d:prop></d:sync-collection>`;
}

function syncTokenOf(body: string): string {
  return /<d:sync-token>([^<]+)<\/d:sync-token>/.exec(body)?.[1] ?? "";
}

function reportQuery(range: string) {
  return dav("REPORT", "/calendars/inbox/", {
    body: [
      '<cal:calendar-query xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">',
      "<d:prop><d:getetag/><cal:calendar-data/></d:prop>",
      `<cal:filter><cal:comp-filter name="VCALENDAR"><cal:comp-filter name="VTODO"><cal:time-range ${range}/></cal:comp-filter></cal:comp-filter></cal:filter>`,
      "</cal:calendar-query>",
    ].join(""),
    headers: { "content-type": "application/xml" },
  });
}

function taskIdForUid(uid: string): string {
  const row = getDb()
    .prepare("SELECT id FROM tasks WHERE ical_uid = ? AND deleted_at IS NULL")
    .get(uid) as { id: string } | undefined;
  if (!row) throw new Error(`no task for UID ${uid}`);
  return row.id;
}

function liveExceptionRows(taskId: string): Array<Record<string, unknown>> {
  return getDb()
    .prepare(
      `SELECT id, recurrence_id, caldav_href, patch_json, status
         FROM task_recurrence_exceptions
        WHERE task_id = ? AND deleted_at IS NULL
        ORDER BY recurrence_id ASC, id ASC`,
    )
    .all(taskId) as Array<Record<string, unknown>>;
}

async function reauth(
  password = PASSWORD,
  sessionCookie = cookie,
): Promise<void> {
  const res = await api("POST", "/api/auth/password", {
    cookie: sessionCookie,
    payload: { password },
  });
  expect(res.statusCode).toBe(200);
}

beforeAll(async () => {
  for (const k of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[k] = process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-caldav-audit-"));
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
  await reauth();
  const token = await api("POST", "/api/capture/tokens", {
    payload: { name: "CalDAV audit", kind: "caldav" },
  });
  expect(token.statusCode).toBe(201);
  caldavToken = (token.json() as { token: string }).token;
});

afterAll(async () => {
  await app.close();
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetConfigCache();
});

describe("CalDAV audit regressions", () => {
  it("preserves recurring progress across cancelled PUTs and reopen", async () => {
    const uid = "audit-nonopen-progress@example.test";
    const href = "/calendars/inbox/audit-nonopen-progress.ics";
    const base = [
      "DTSTART:20261110T090000Z",
      "DUE:20261110T093000Z",
      "RRULE:FREQ=DAILY;COUNT=5",
    ];
    expect((await dav("PUT", href, { body: vtodo(uid, "Progress", base) })).statusCode).toBe(201);
    const completed = await dav("PUT", href, {
      body: vtodo(uid, "Progress", [
        ...base,
        "STATUS:COMPLETED",
        "COMPLETED:20261110T090500Z",
      ]),
    });
    expect(completed.statusCode).toBe(204);
    const taskId = taskIdForUid(uid);
    const select = () =>
      getDb()
        .prepare(
          "SELECT status, next_occurrence_at, occurrence_seq FROM tasks WHERE id = ?",
        )
        .get(taskId) as {
        status: string;
        next_occurrence_at: string | null;
        occurrence_seq: number;
      };
    expect(select()).toEqual({
      status: "open",
      next_occurrence_at: "2026-11-11T09:00:00.000Z",
      occurrence_seq: 1,
    });
    const cancelled = await dav("PUT", href, {
      body: vtodo(uid, "Progress", [...base, "STATUS:CANCELLED"]),
    });
    expect(cancelled.statusCode).toBe(204);
    expect(select()).toEqual({
      status: "cancelled",
      next_occurrence_at: "2026-11-11T09:00:00.000Z",
      occurrence_seq: 1,
    });
    const reopened = await dav("PUT", href, {
      body: vtodo(uid, "Progress", [...base, "STATUS:NEEDS-ACTION"]),
    });
    expect(reopened.statusCode).toBe(204);
    expect(select()).toEqual({
      status: "open",
      next_occurrence_at: "2026-11-11T09:00:00.000Z",
      occurrence_seq: 1,
    });
  });

  it("rejects VTODO summaries that violate the task title schema", async () => {
    const longUid = "audit-long-title@example.test";
    const longPut = await dav("PUT", "/calendars/inbox/audit-long-title.ics", {
      body: vtodo(longUid, "x".repeat(1201)),
    });
    expect(longPut.statusCode).toBe(400);

    const controlUid = "audit-control-title@example.test";
    const controlPut = await dav(
      "PUT",
      "/calendars/inbox/audit-control-title.ics",
      { body: vtodo(controlUid, "bad\\ntitle") },
    );
    expect(controlPut.statusCode).toBe(400);

    const count = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM tasks WHERE ical_uid IN (?, ?) AND deleted_at IS NULL",
      )
      .get(longUid, controlUid) as { n: number };
    expect(count.n).toBe(0);
  });

  it("adopts UTC for new UTC and floating timed tasks instead of the account zone", async () => {
    const db = getDb();
    const before = db
      .prepare("SELECT timezone FROM users WHERE username = 'owner'")
      .get() as { timezone: string };
    db.prepare("UPDATE users SET timezone = 'Europe/Berlin' WHERE username = 'owner'").run();
    try {
      const utcUid = "audit-tz-utc@example.test";
      const utcPut = await dav("PUT", "/calendars/inbox/audit-tz-utc.ics", {
        body: vtodo(utcUid, "UTC timed", [
          "DTSTART:20261110T090000Z",
          "DUE:20261110T093000Z",
          "RRULE:FREQ=DAILY;COUNT=2",
        ]),
      });
      expect(utcPut.statusCode).toBe(201);
      const utcRow = db
        .prepare(
          "SELECT timezone, dtstart_local, due_at FROM tasks WHERE ical_uid = ? AND deleted_at IS NULL",
        )
        .get(utcUid) as {
        timezone: string | null;
        dtstart_local: string | null;
        due_at: string | null;
      };
      expect(utcRow).toEqual({
        timezone: "UTC",
        dtstart_local: "2026-11-10T09:00:00",
        due_at: "2026-11-10T09:30:00.000Z",
      });

      const floatingUid = "audit-tz-floating@example.test";
      const floatingPut = await dav("PUT", "/calendars/inbox/audit-tz-floating.ics", {
        body: vtodo(floatingUid, "Floating", ["DUE:20261110T090000"]),
      });
      expect(floatingPut.statusCode).toBe(201);
      const floatingRow = db
        .prepare(
          "SELECT timezone, due_at FROM tasks WHERE ical_uid = ? AND deleted_at IS NULL",
        )
        .get(floatingUid) as { timezone: string | null; due_at: string | null };
      expect(floatingRow).toEqual({
        timezone: "UTC",
        due_at: "2026-11-10T09:00:00.000Z",
      });
    } finally {
      db.prepare("UPDATE users SET timezone = ? WHERE username = 'owner'").run(
        before.timezone,
      );
    }
  });

  it("leaves DATE-valued VTODO timezones inherited and rebases their reminders", async () => {
    const reset = await api("PATCH", "/api/me", {
      payload: { timezone: "UTC" },
    });
    expect(reset.statusCode).toBe(200);
    const uid = "audit-tz-allday-inherit@example.test";
    const put = await dav("PUT", "/calendars/inbox/audit-tz-allday-inherit.ics", {
      body: vtodo(uid, "All-day inherited zone", [
        "DTSTART;VALUE=DATE:20261110",
        "DUE;VALUE=DATE:20261110",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER:-PT30M",
        "END:VALARM",
      ]),
    });
    expect(put.statusCode).toBe(201);
    const taskId = taskIdForUid(uid);
    type Row = {
      timezone: string | null;
      all_day: number;
      reminder_time_local: string | null;
      reminder_disabled: number;
      remind_at: string | null;
    };
    const read = () =>
      getDb()
        .prepare(
          `SELECT timezone, all_day, reminder_time_local, reminder_disabled, remind_at
             FROM tasks WHERE id = ?`,
        )
        .get(taskId) as Row;
    expect(read()).toEqual({
      timezone: null,
      all_day: 1,
      reminder_time_local: "09:00:00",
      reminder_disabled: 0,
      remind_at: "2026-11-10T08:30:00.000Z",
    });
    try {
      const patched = await api("PATCH", "/api/me", {
        payload: { timezone: "Asia/Tokyo" },
      });
      expect(patched.statusCode).toBe(200);
      expect(read().timezone).toBeNull();
      expect(read().remind_at).toBe("2026-11-09T23:30:00.000Z");
    } finally {
      const restore = await api("PATCH", "/api/me", {
        payload: { timezone: "UTC" },
      });
      expect(restore.statusCode).toBe(200);
    }
    expect(read().remind_at).toBe("2026-11-10T08:30:00.000Z");

    // A client-supplied TZID stays pinned instead of inheriting the account.
    const pinnedUid = "audit-tz-allday-pinned@example.test";
    const pinnedPut = await dav(
      "PUT",
      "/calendars/inbox/audit-tz-allday-pinned.ics",
      {
        body: vtodo(pinnedUid, "All-day pinned zone", [
          "DTSTART;TZID=America/New_York;VALUE=DATE:20261110",
          "DUE;TZID=America/New_York;VALUE=DATE:20261110",
          "BEGIN:VALARM",
          "ACTION:DISPLAY",
          "TRIGGER:-PT30M",
          "END:VALARM",
        ]),
      },
    );
    expect(pinnedPut.statusCode).toBe(201);
    const pinnedId = taskIdForUid(pinnedUid);
    const pinnedRow = () =>
      getDb()
        .prepare("SELECT timezone, remind_at FROM tasks WHERE id = ?")
        .get(pinnedId) as { timezone: string | null; remind_at: string | null };
    expect(pinnedRow()).toEqual({
      timezone: "America/New_York",
      remind_at: "2026-11-10T13:30:00.000Z",
    });
    await api("PATCH", "/api/me", { payload: { timezone: "Asia/Tokyo" } });
    try {
      expect(pinnedRow()).toEqual({
        timezone: "America/New_York",
        remind_at: "2026-11-10T13:30:00.000Z",
      });
    } finally {
      const restore = await api("PATCH", "/api/me", {
        payload: { timezone: "UTC" },
      });
      expect(restore.statusCode).toBe(200);
    }
  });

  it("moves inherited exception timing when the base series is rescheduled", async () => {
    const uid = "audit-inherited-ex-timing@example.test";
    const seriesHref = "/calendars/inbox/audit-inherited-series.ics";
    const exceptionHref = "/calendars/inbox/audit-inherited-exception.ics";
    expect(
      (
        await dav("PUT", seriesHref, {
          body: vtodo(uid, "Inherited series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", exceptionHref, {
          body: vtodo(uid, "Inherited override", [
            "RECURRENCE-ID:20260116T090000Z",
            "STATUS:NEEDS-ACTION",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", seriesHref, {
          body: vtodo(uid, "Inherited series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T103000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(204);
    const got = await dav("GET", exceptionHref);
    expect(got.statusCode).toBe(200);
    expect(got.body).toContain("DUE:20260115T103000Z");
  });

  it("keeps VTIMEZONE windows covering future occurrences of old series", () => {
    const task = {
      id: "01900000-0000-7000-8000-000000000901",
      ical_uid: "old-series@example.test",
      caldav_href: "old-series.ics",
      ical_sequence: 0,
      title: "Old series",
      notes: null,
      status: "open",
      priority: 0,
      due_at: null,
      due_date: null,
      all_day: 0,
      timezone: "America/New_York",
      remind_at: null,
      reminder_time_local: null,
      remind_offset_minutes: null,
      dtstart_local: "2000-01-15T09:00:00",
      next_occurrence_at: "2026-11-15T14:00:00.000Z",
      next_occurrence_local: "2026-11-15T09:00:00",
      rrule: "FREQ=DAILY",
      recurrence_until_utc: null,
      recurrence_until_date: null,
      recurrence_count: null,
      occurrence_seq: 0,
      wkst: null,
      recurrence_mode: "schedule",
      clamp_policy: "skip",
      series_ended_at: null,
      completed_at: null,
      rev: 1,
      created_at: "2000-01-15T14:00:00.000Z",
      updated_at: "2026-11-01T00:00:00.000Z",
    } as CalDavTask;
    const block = vtimezoneForTask(task);
    expect(block).toBeTruthy();
    expect(block).toContain("DTSTART:20260308T020000");
    expect(block).toContain("TZID:America/New_York");
  });

  it("journals legacy morrow tombstones for purged inbox tasks", async () => {
    const created = await api("POST", "/api/tasks", {
      payload: { id: newId(), title: "Purge me inbox" },
    });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { id: string }).id;
    const initial = await dav("REPORT", "/calendars/morrow/", {
      body: syncBody(""),
    });
    const token = syncTokenOf(initial.body);
    expect(token).not.toBe("");
    const del = await api("DELETE", `/api/tasks/${id}`, {
      headers: { "if-match": '"rev-1"' },
    });
    expect(del.statusCode).toBe(200);
    await reauth();
    const purge = await api("DELETE", `/api/trash/tasks/${id}`);
    expect(purge.statusCode).toBe(200);
    const delta = await dav("REPORT", "/calendars/morrow/", {
      body: syncBody(token),
    });
    expect(delta.statusCode).toBe(207);
    expect(delta.body).toContain(`/caldav/calendars/morrow/${id}.ics`);
    expect(delta.body).toContain("HTTP/1.1 404 Not Found");
  });

  it("journals legacy morrow tombstones when a shared list is deleted", async () => {
    await reauth();
    const memberPassword = "member-caldav-audit-password-01";
    const createUser = await api("POST", "/api/users", {
      payload: {
        username: "caldav-audit-member",
        password: memberPassword,
        timezone: "UTC",
      },
    });
    expect(createUser.statusCode).toBe(201);
    const memberId = (createUser.json() as { user: { id: string } }).user.id;
    const login = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: { username: "caldav-audit-member", password: memberPassword },
    });
    expect(login.statusCode).toBe(200);
    const memberCookie = cookieOf(login);
    await reauth(memberPassword, memberCookie);
    const memberTokenRes = await api("POST", "/api/capture/tokens", {
      cookie: memberCookie,
      payload: { name: "Member CalDAV audit", kind: "caldav" },
    });
    expect(memberTokenRes.statusCode).toBe(201);
    const memberToken = (memberTokenRes.json() as { token: string }).token;

    const listRes = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Audit shared delete" },
    });
    expect(listRes.statusCode).toBe(201);
    const listId = (listRes.json() as { id: string; rev: number }).id;
    const share = await api("POST", `/api/lists/${listId}/share`, {
      payload: { username: "caldav-audit-member" },
    });
    expect(share.statusCode).toBe(201);

    const taskId = newId();
    const createdTask = await api("POST", "/api/tasks", {
      payload: { id: taskId, title: "Shared task before delete", listId },
    });
    expect(createdTask.statusCode).toBe(201);
    void memberId;

    const initial = await dav("REPORT", "/calendars/morrow/", {
      token: memberToken,
      body: syncBody(""),
    });
    expect(initial.statusCode).toBe(207);
    expect(initial.body).toContain(`/caldav/calendars/morrow/${taskId}.ics`);
    const token = syncTokenOf(initial.body);

    const delList = await api("DELETE", `/api/lists/${listId}`, {
      headers: { "if-match": '"rev-1"' },
    });
    expect(delList.statusCode).toBe(200);
    const delta = await dav("REPORT", "/calendars/morrow/", {
      token: memberToken,
      body: syncBody(token),
    });
    expect(delta.statusCode).toBe(207);
    expect(delta.body).toContain(`/caldav/calendars/morrow/${taskId}.ics`);
    expect(delta.body).toContain("HTTP/1.1 404 Not Found");
  });

  it("journals CalDAV visibility for share/unshare and their undo", async () => {
    await reauth();
    const memberPassword = "member2-caldav-audit-password-01";
    const createUser = await api("POST", "/api/users", {
      payload: {
        username: "caldav-audit-member2",
        password: memberPassword,
        timezone: "UTC",
      },
    });
    expect(createUser.statusCode).toBe(201);
    const memberId = (createUser.json() as { user: { id: string } }).user.id;
    const login = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: { username: "caldav-audit-member2", password: memberPassword },
    });
    expect(login.statusCode).toBe(200);
    const memberCookie = cookieOf(login);
    await reauth(memberPassword, memberCookie);
    const memberTokenRes = await api("POST", "/api/capture/tokens", {
      cookie: memberCookie,
      payload: { name: "Member2 CalDAV audit", kind: "caldav" },
    });
    expect(memberTokenRes.statusCode).toBe(201);
    const memberToken = (memberTokenRes.json() as { token: string }).token;

    const listRes = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Audit share visibility" },
    });
    expect(listRes.statusCode).toBe(201);
    const listId = (listRes.json() as { id: string }).id;
    const taskId = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: { id: taskId, title: "Shared visibility task", listId },
        })
      ).statusCode,
    ).toBe(201);

    const beforeShare = await dav("REPORT", "/calendars/morrow/", {
      token: memberToken,
      body: syncBody(""),
    });
    expect(beforeShare.body).not.toContain(`/caldav/calendars/morrow/${taskId}.ics`);
    const token0 = syncTokenOf(beforeShare.body);

    const share = await api("POST", `/api/lists/${listId}/share`, {
      payload: { username: "caldav-audit-member2" },
    });
    expect(share.statusCode).toBe(201);
    const afterShare = await dav("REPORT", "/calendars/morrow/", {
      token: memberToken,
      body: syncBody(token0),
    });
    expect(afterShare.statusCode).toBe(207);
    expect(afterShare.body).toContain(`/caldav/calendars/morrow/${taskId}.ics`);
    expect(afterShare.body).not.toContain("HTTP/1.1 404 Not Found");
    const token1 = syncTokenOf(afterShare.body);

    const unshare = await api("DELETE", `/api/lists/${listId}/share/${memberId}`);
    expect(unshare.statusCode).toBe(200);
    await reauth();
    const afterUnshare = await dav("REPORT", "/calendars/morrow/", {
      token: memberToken,
      body: syncBody(token1),
    });
    expect(afterUnshare.body).toContain(`/caldav/calendars/morrow/${taskId}.ics`);
    expect(afterUnshare.body).toContain("HTTP/1.1 404 Not Found");
    const token2 = syncTokenOf(afterUnshare.body);

    const unshareSeq = (
      getDb()
        .prepare(
          "SELECT seq FROM activity WHERE action = 'list.unshare' AND entity_id = ? ORDER BY seq DESC LIMIT 1",
        )
        .get(listId) as { seq: number }
    ).seq;
    const undoUnshare = await api("POST", `/api/activity/${unshareSeq}/undo`);
    expect(undoUnshare.statusCode).toBe(200);
    const afterUndoUnshare = await dav("REPORT", "/calendars/morrow/", {
      token: memberToken,
      body: syncBody(token2),
    });
    expect(afterUndoUnshare.body).toContain(`/caldav/calendars/morrow/${taskId}.ics`);
    expect(afterUndoUnshare.body).not.toContain("HTTP/1.1 404 Not Found");
    const token3 = syncTokenOf(afterUndoUnshare.body);

    const shareSeq = (
      getDb()
        .prepare(
          "SELECT seq FROM activity WHERE action = 'list.share' AND entity_id = ? ORDER BY seq DESC LIMIT 1",
        )
        .get(listId) as { seq: number }
    ).seq;
    const undoShare = await api("POST", `/api/activity/${shareSeq}/undo`);
    expect(undoShare.statusCode).toBe(200);
    const afterUndoShare = await dav("REPORT", "/calendars/morrow/", {
      token: memberToken,
      body: syncBody(token3),
    });
    expect(afterUndoShare.body).toContain(`/caldav/calendars/morrow/${taskId}.ics`);
    expect(afterUndoShare.body).toContain("HTTP/1.1 404 Not Found");
  });

  it("applies nominal day durations across DST and rejects TZID+Z, BOM, RRULE-only limits", async () => {
    const uid = "audit-duration-dst@example.test";
    const href = "/calendars/inbox/audit-duration-dst.ics";
    const put = await dav("PUT", href, {
      body: vtodo(uid, "DST duration", [
        "DTSTART;TZID=America/New_York:20260307T090000",
        "DURATION:P1D",
      ]),
    });
    expect(put.statusCode).toBe(201);
    const row = getDb()
      .prepare("SELECT due_at, timezone FROM tasks WHERE ical_uid = ? AND deleted_at IS NULL")
      .get(uid) as { due_at: string | null; timezone: string | null };
    // Mar 7 09:00 EST (14:00Z) + 1 nominal day = Mar 8 09:00 EDT (13:00Z).
    expect(row).toEqual({
      due_at: "2026-03-08T13:00:00.000Z",
      timezone: "America/New_York",
    });

    const tzidZ = await dav("PUT", "/calendars/inbox/audit-tzid-z.ics", {
      body: vtodo("audit-tzid-z@example.test", "TZID Z", [
        "DUE;TZID=America/New_York:20261110T090000Z",
      ]),
    });
    expect(tzidZ.statusCode).toBe(400);

    const bom = await dav("PUT", "/calendars/inbox/audit-bom.ics", {
      body: `\uFEFF${vtodo("audit-bom@example.test", "BOM task", [
        "DUE:20261110T090000Z",
      ])}`,
    });
    expect(bom.statusCode).toBe(201);

    const onlyUntil = await dav("PUT", "/calendars/inbox/audit-until-only.ics", {
      body: vtodo("audit-until-only@example.test", "Limit only", [
        "DTSTART:20261110T090000Z",
        "DUE:20261110T093000Z",
        "RRULE:COUNT=3",
      ]),
    });
    expect(onlyUntil.statusCode).toBe(400);
    expect(onlyUntil.body).toContain("RRULE must include");
  });

  it("returns 400 for an invalid exception PUT and supports long EXDATE hrefs", async () => {
    const uid = "audit-exception-error@example.test";
    const seriesHref = "/calendars/inbox/audit-exception-series.ics";
    expect(
      (
        await dav("PUT", seriesHref, {
          body: vtodo(uid, "Exception error series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const badException = await dav(
      "PUT",
      "/calendars/inbox/audit-exception-bad.ics",
      {
        // The duration syntax parses, but applying it to year 9999 escapes
        // the supported calendar range inside exceptionPatchFromParsed; that
        // CalDavIcsError must map to 400 rather than an unhandled 500.
        body: vtodo(uid, "Bad exception", [
          "RECURRENCE-ID:20260116T090000Z",
          "DTSTART:99991201T000000Z",
          "DURATION:P365D",
        ]),
      },
    );
    expect(badException.statusCode).toBe(400);

    const longStem = "l".repeat(124);
    const longBaseHref = `${longStem}.ics`;
    expect(longBaseHref.length).toBe(128);
    const longPut = await dav("PUT", `/calendars/inbox/${longBaseHref}`, {
      body: vtodo("audit-long-exdate@example.test", "Long href", [
        "DTSTART:20260115T090000Z",
        "DUE:20260115T093000Z",
        "RRULE:FREQ=DAILY;COUNT=3",
        "EXDATE:20260116T090000Z",
      ]),
    });
    expect(longPut.statusCode).toBe(201);
    const generated = getDb()
      .prepare(
        `SELECT e.caldav_href FROM task_recurrence_exceptions e
           JOIN tasks t ON t.id = e.task_id
          WHERE t.ical_uid = 'audit-long-exdate@example.test' AND e.deleted_at IS NULL`,
      )
      .get() as { caldav_href: string } | undefined;
    expect(generated).toBeTruthy();
    expect(generated!.caldav_href.length).toBeLessThanOrEqual(128);
    const getGenerated = await dav("GET", `/calendars/inbox/${generated!.caldav_href}`);
    expect(getGenerated.statusCode).toBe(200);
    expect(getGenerated.body).toContain("RECURRENCE-ID:20260116T090000Z");
  });

  it("includes recurrence overrides in the /api/tasks.ics feed", async () => {
    const uid = "audit-feed-override@example.test";
    const seriesHref = "/calendars/inbox/audit-feed-override.ics";
    expect(
      (
        await dav("PUT", seriesHref, {
          body: vtodo(uid, "Feed override series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", "/calendars/inbox/audit-feed-override-ex.ics", {
          body: vtodo(uid, "Feed override moved", [
            "RECURRENCE-ID:20260116T090000Z",
            "DTSTART:20260116T110000Z",
            "DUE:20260116T120000Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const feed = await app.inject({
      method: "GET",
      url: `/api/tasks.ics?token=${encodeURIComponent(caldavToken)}`,
    });
    expect(feed.statusCode).toBe(200);
    expect(feed.body).toContain("SUMMARY:Feed override moved");
    expect(feed.body).toContain("RECURRENCE-ID:20260116T090000Z");
  });

  it("treats equal-SEQUENCE repeated completion import as idempotent", async () => {
    const uid = "audit-completed-import@example.test";
    const href = "/calendars/inbox/audit-completed-import.ics";
    const base = [
      "DTSTART:20261110T090000Z",
      "DUE:20261110T090000Z",
      "RRULE:FREQ=DAILY",
      "SEQUENCE:1",
    ];
    expect((await dav("PUT", href, { body: vtodo(uid, "Import complete", base) })).statusCode).toBe(201);
    const completed = vtodo(uid, "Import complete", [
      ...base,
      "STATUS:COMPLETED",
      "COMPLETED:20261110T090500Z",
    ]);
    expect((await dav("PUT", href, { body: completed })).statusCode).toBe(204);
    const calendar = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Import//EN",
      completed.split("\r\n").slice(3, -1).join("\r\n"),
      "END:VCALENDAR",
    ].join("\r\n");
    const imported = await app.inject({
      method: "POST",
      url: "/api/import/ics",
      headers: { cookie, "content-type": "text/calendar; charset=utf-8" },
      payload: calendar,
    });
    expect(imported.statusCode).toBe(200);
    const json = imported.json() as {
      results: Array<{ status: string }>;
      totals: { unchanged: number; conflict: number };
    };
    expect(json.totals.conflict).toBe(0);
    expect(json.totals.unchanged).toBe(1);
  });

  it("validates VEVENT DURATION and VALARM triggers and handles BOM/escaping purely", () => {
    expect(escapeIcs("a\rb\nc")).toBe("a\\nb\\nc");
    expect(() =>
      parseCalDavIcs(
        "\uFEFFBEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:bom-pure\r\nDUE:20261110T090000Z\r\nEND:VTODO\r\nEND:VCALENDAR",
      ),
    ).not.toThrow();
    expect(() =>
      parseCalDavIcs(
        "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:tzid-z-pure\r\nDUE;TZID=UTC:20261110T090000Z\r\nEND:VTODO\r\nEND:VCALENDAR",
      ),
    ).toThrow(CalDavIcsError);

    const file = (lines: string[]) => [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      ...lines,
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const negativeDuration = parseIcsFile(
      file([
        "UID:vevent-neg@test",
        "SUMMARY:Neg",
        "DTSTART:20261110T090000Z",
        "DURATION:-PT1H",
      ]),
    );
    expect(negativeDuration.failures[0]?.code).toBe("invalid_duration");
    const hugeTrigger = parseIcsFile(
      file([
        "UID:vevent-trigger@test",
        "SUMMARY:Trigger",
        "DTSTART:20261110T090000Z",
        "DTEND:20261110T100000Z",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER:PT999999999M",
        "END:VALARM",
      ]),
    );
    expect(hugeTrigger.failures[0]?.code).toBe("invalid_calendar_data");
    const both = parseIcsFile(
      file([
        "UID:vevent-both@test",
        "SUMMARY:Both",
        "DTSTART:20261110T090000Z",
        "DTEND:20261110T100000Z",
        "DURATION:PT1H",
      ]),
    );
    expect(both.failures[0]?.code).toBe("invalid_calendar_data");
  });

  it("keeps a timed-series override moved to an all-day due keyed to the base occurrence", async () => {
    const uid = "audit-timed-override-allday@example.test";
    const baseHref = "audit-timed-override-base.ics";
    const exceptionHref = "audit-timed-override-ex.ics";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${baseHref}`, {
          body: vtodo(uid, "Audit timed override base", [
            "DTSTART:20260108T100000Z",
            "DUE:20260108T110000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const initialSync = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(""),
    });
    const syncToken = syncTokenOf(initialSync.body);
    expect(syncToken).not.toBe("");

    const created = await dav("PUT", `/calendars/inbox/${exceptionHref}`, {
      body: vtodo(uid, "Audit timed override all-day", [
        "RECURRENCE-ID:20260109T100000Z",
        "DUE;VALUE=DATE:20260112",
      ]),
    });
    expect(created.statusCode).toBe(201);

    const got = await dav("GET", `/calendars/inbox/${exceptionHref}`);
    expect(got.statusCode).toBe(200);
    expect(got.body).toContain("RECURRENCE-ID:20260109T100000Z");
    expect(got.body).not.toContain("RECURRENCE-ID;VALUE=DATE");
    expect(got.body).toContain("DUE;VALUE=DATE:20260112");
    expect(got.body).not.toContain("DTSTART");

    const taskId = taskIdForUid(uid);
    const storedRow = () =>
      getDb()
        .prepare(
          `SELECT recurrence_id, patch_json FROM task_recurrence_exceptions
            WHERE task_id = ? AND deleted_at IS NULL LIMIT 1`,
        )
        .get(taskId) as
        | { recurrence_id: string; patch_json: string }
        | undefined;
    const firstRow = storedRow();
    expect(firstRow?.recurrence_id).toBe("2026-01-09T10:00:00.000Z");
    expect(
      Object.prototype.hasOwnProperty.call(
        JSON.parse(firstRow!.patch_json) as Record<string, unknown>,
        "dtstartLocal",
      ),
    ).toBe(false);

    // Re-PUTting the GET representation must not rewrite the stored key or
    // inherit a bogus all-day DTSTART from the timed base anchor.
    const roundTrip = await dav("PUT", `/calendars/inbox/${exceptionHref}`, {
      body: got.body,
    });
    expect(roundTrip.statusCode).toBe(204);
    const secondRow = storedRow();
    expect(secondRow?.recurrence_id).toBe("2026-01-09T10:00:00.000Z");
    expect(
      Object.prototype.hasOwnProperty.call(
        JSON.parse(secondRow!.patch_json) as Record<string, unknown>,
        "dtstartLocal",
      ),
    ).toBe(false);

    // Jan 9 is excluded from the base series and the moved override is on
    // Jan 12, so the original occurrence window matches neither resource.
    const jan9 = await reportQuery(
      'start="20260109T000000Z" end="20260110T000000Z"',
    );
    expect(jan9.statusCode).toBe(207);
    expect(jan9.body).not.toContain(baseHref);
    expect(jan9.body).not.toContain(exceptionHref);
    const jan12 = await reportQuery(
      'start="20260112T000000Z" end="20260113T000000Z"',
    );
    expect(jan12.statusCode).toBe(207);
    expect(jan12.body).toContain(exceptionHref);
    expect(jan12.body).toContain("SUMMARY:Audit timed override all-day");
    expect(jan12.body).not.toContain(baseHref);
    const jan8 = await reportQuery(
      'start="20260108T000000Z" end="20260109T000000Z"',
    );
    expect(jan8.body).toContain(baseHref);
    expect(jan8.body).not.toContain(exceptionHref);

    // The sync delta carries the same timed RECURRENCE-ID representation.
    const delta = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(syncToken, "1", true),
    });
    expect(delta.statusCode).toBe(207);
    expect(delta.body).toContain(exceptionHref);
    expect(delta.body).toContain("RECURRENCE-ID:20260109T100000Z");
    expect(delta.body).not.toContain("RECURRENCE-ID;VALUE=DATE");

    // Terminal exception DELETE resets the scheduler's timed occurrence key.
    const cancelled = await dav("PUT", `/calendars/inbox/${exceptionHref}`, {
      body: secondRow
        ? got.body.replace(
            "STATUS:NEEDS-ACTION",
            "STATUS:CANCELLED",
          )
        : got.body,
    });
    expect(cancelled.statusCode).toBe(204);
    const deliveryId = newId();
    const now = new Date().toISOString();
    getDb()
      .prepare(
        `INSERT INTO deliveries
           (id, task_id, occurrence_key, kind, channel, subscription_id,
            status, attempts, next_attempt_at, last_status, last_error,
            created_at, updated_at, rev)
         VALUES (?, ?, '2026-01-09T10:00:00.000Z', 'reminder', 'webpush',
                 'audit-timed-sub', 'skipped', 0, NULL, NULL,
                 'occurrence cancelled', ?, ?, 1)`,
      )
      .run(deliveryId, taskId, now, now);
    const deleted = await dav("DELETE", `/calendars/inbox/${exceptionHref}`);
    expect(deleted.statusCode).toBe(204);
    const delivery = getDb()
      .prepare("SELECT status, last_error FROM deliveries WHERE id = ?")
      .get(deliveryId) as { status: string; last_error: string | null };
    expect(delivery).toEqual({ status: "pending", last_error: null });
  });

  it("re-completes a CalDAV recurring task after undoing the completion", async () => {
    const uid = "audit-recomplete@example.test";
    const href = "/calendars/inbox/audit-recomplete.ics";
    const base = [
      "DTSTART:20261110T090000Z",
      "DUE:20261110T093000Z",
      "RRULE:FREQ=DAILY;COUNT=5",
    ];
    expect(
      (await dav("PUT", href, { body: vtodo(uid, "Recomplete", base) }))
        .statusCode,
    ).toBe(201);
    const completedBody = vtodo(uid, "Recomplete", [
      ...base,
      "STATUS:COMPLETED",
      "COMPLETED:20261110T090500Z",
    ]);
    expect(
      (await dav("PUT", href, { body: completedBody })).statusCode,
    ).toBe(204);
    const taskId = taskIdForUid(uid);
    const taskRow = () =>
      getDb()
        .prepare(
          "SELECT status, next_occurrence_at, occurrence_seq FROM tasks WHERE id = ?",
        )
        .get(taskId) as {
        status: string;
        next_occurrence_at: string | null;
        occurrence_seq: number;
      };
    expect(taskRow()).toEqual({
      status: "open",
      next_occurrence_at: "2026-11-11T09:00:00.000Z",
      occurrence_seq: 1,
    });

    const seq = (
      getDb()
        .prepare(
          `SELECT seq FROM activity
            WHERE action = 'task.update' AND entity_id = ?
            ORDER BY seq DESC LIMIT 1`,
        )
        .get(taskId) as { seq: number }
    ).seq;
    const undone = await api("POST", `/api/activity/${seq}/undo`);
    expect(undone.statusCode, undone.body).toBe(200);
    expect(taskRow()).toEqual({
      status: "open",
      next_occurrence_at: "2026-11-10T09:00:00.000Z",
      occurrence_seq: 0,
    });

    expect(
      (await dav("PUT", href, { body: completedBody })).statusCode,
    ).toBe(204);
    expect(taskRow()).toEqual({
      status: "open",
      next_occurrence_at: "2026-11-11T09:00:00.000Z",
      occurrence_seq: 1,
    });
    const liveCompletions = getDb()
      .prepare(
        `SELECT occurrence_key, status FROM task_completions
          WHERE task_id = ? AND deleted_at IS NULL`,
      )
      .all(taskId) as Array<{ occurrence_key: string; status: string }>;
    expect(liveCompletions).toEqual([
      { occurrence_key: "2026-11-10T09:00:00.000Z", status: "completed" },
    ]);
  });

  it("decodes percent/encoded hrefs once across PUT, GET, MOVE, and multiget", async () => {
    const literalUid = "audit-percent-href@example.test";
    const literalPut = await dav(
      "PUT",
      "/calendars/inbox/100%25%20done.ics",
      { body: vtodo(literalUid, "Percent href") },
    );
    expect(literalPut.statusCode).toBe(201);
    const literalGet = await dav(
      "GET",
      "/calendars/inbox/100%25%20done.ics",
    );
    expect(literalGet.statusCode).toBe(200);
    expect(literalGet.body).toContain("SUMMARY:Percent href");
    const storedLiteral = getDb()
      .prepare("SELECT caldav_href FROM tasks WHERE ical_uid = ?")
      .get(literalUid) as { caldav_href: string };
    expect(storedLiteral.caldav_href).toBe("100% done.ics");
    const propfind = await dav("PROPFIND", "/calendars/inbox/", {
      body: PROPFIND_BODY_FOR_AUDIT,
      headers: { depth: "1" },
    });
    expect(propfind.body).toContain(
      "/caldav/calendars/inbox/100%25%20done.ics",
    );

    const doubleUid = "audit-double-encoded@example.test";
    const doubleHref = "/calendars/inbox/audit%2520literal.ics";
    expect(
      (
        await dav("PUT", doubleHref, {
          body: vtodo(doubleUid, "Double encoded href"),
        })
      ).statusCode,
    ).toBe(201);
    const spaceUid = "audit-space-href@example.test";
    expect(
      (
        await dav("PUT", "/calendars/inbox/audit%20literal.ics", {
          body: vtodo(spaceUid, "Space href"),
        })
      ).statusCode,
    ).toBe(201);
    const doubleGet = await dav("GET", doubleHref);
    expect(doubleGet.statusCode).toBe(200);
    expect(doubleGet.body).toContain("SUMMARY:Double encoded href");
    expect(doubleGet.body).not.toContain("SUMMARY:Space href");
    const spaceGet = await dav("GET", "/calendars/inbox/audit%20literal.ics");
    expect(spaceGet.statusCode).toBe(200);
    expect(spaceGet.body).toContain("SUMMARY:Space href");

    // MOVE Destination is decoded exactly once, matching the canonical GET.
    const moved = await dav("MOVE", doubleHref, {
      headers: {
        destination:
          "/caldav/calendars/inbox/audit%2520moved.ics",
      },
    });
    expect(moved.statusCode).toBe(204);
    const movedGet = await dav(
      "GET",
      "/calendars/inbox/audit%2520moved.ics",
    );
    expect(movedGet.statusCode).toBe(200);
    expect(movedGet.body).toContain("SUMMARY:Double encoded href");
    const movedAlias = await dav(
      "GET",
      "/calendars/inbox/audit%20moved.ics",
    );
    expect(movedAlias.statusCode).toBe(404);

    // Encoded double-slash must be rejected, not collapsed into an alias.
    const slashBody = vtodo(
      "audit-encoded-slash@example.test",
      "Encoded slash",
    );
    expect(
      (
        await dav("PUT", "/calendars/inbox/audit%2F%2Fslash.ics", {
          body: slashBody,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      getDb()
        .prepare("SELECT 1 AS found FROM tasks WHERE ical_uid = ?")
        .get("audit-encoded-slash@example.test"),
    ).toBeUndefined();
    const literalPercentSlash = await dav(
      "PUT",
      "/calendars/inbox/audit%252F%252Fslash.ics",
      { body: vtodo("audit-literal-percent-slash@example.test", "Literal %2F") },
    );
    expect(literalPercentSlash.statusCode).toBe(201);
    const literalPercentSlashGet = await dav(
      "GET",
      "/calendars/inbox/audit%252F%252Fslash.ics",
    );
    expect(literalPercentSlashGet.statusCode).toBe(200);

    const multiget = await dav("REPORT", "/calendars/inbox/", {
      body: [
        '<?xml version="1.0"?>',
        '<cal:calendar-multiget xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">',
        "<d:prop><d:getetag/><cal:calendar-data/></d:prop>",
        "<d:href>/caldav/calendars/inbox/100%25%20done.ics</d:href>",
        "<d:href>/caldav/calendars/inbox/audit%2520moved.ics</d:href>",
        "</cal:calendar-multiget>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });
    expect(multiget.statusCode).toBe(207);
    expect(multiget.body).toContain("SUMMARY:Percent href");
    expect(multiget.body).toContain("SUMMARY:Double encoded href");
  });

  it("rejects encoded leading/trailing slashes instead of aliasing CalDAV hrefs", async () => {
    const baseHref = "/calendars/inbox/audit-alias-target.ics";
    const uid = "audit-alias-target@example.test";
    const created = await dav("PUT", baseHref, {
      body: vtodo(uid, "Alias target"),
    });
    expect(created.statusCode).toBe(201);

    const aliasHrefs = [
      "/calendars/inbox/%2Faudit-alias-target.ics",
      "/calendars/inbox/audit-alias-target.ics%2F",
      "/calendars/inbox/%2F%2Faudit-alias-target.ics",
    ];
    for (const [index, href] of aliasHrefs.entries()) {
      const get = await dav("GET", href);
      expect(get.statusCode, `GET ${href}`).toBe(404);
      const put = await dav("PUT", href, {
        body: vtodo(`audit-alias-overwrite-${index}@example.test`, "Overwrite"),
      });
      expect(put.statusCode, `PUT ${href}`).toBe(404);
      const del = await dav("DELETE", href);
      expect(del.statusCode, `DELETE ${href}`).toBe(404);
    }
    const original = await dav("GET", baseHref);
    expect(original.statusCode).toBe(200);
    expect(original.body).toContain("SUMMARY:Alias target");
    expect(
      getDb()
        .prepare("SELECT 1 AS found FROM tasks WHERE ical_uid LIKE ?")
        .get("audit-alias-overwrite-%@example.test"),
    ).toBeUndefined();

    // MOVE source and Destination both reject encoded leading/trailing slashes.
    for (const href of aliasHrefs) {
      const sourceMove = await dav("MOVE", href, {
        headers: { destination: "/caldav/calendars/inbox/audit-alias-moved.ics" },
      });
      expect(sourceMove.statusCode, `MOVE source ${href}`).toBe(404);
    }
    for (const destination of [
      "/caldav/calendars/inbox/%2Faudit-alias-moved.ics",
      "/caldav/calendars/inbox/audit-alias-moved.ics%2F",
      "/caldav/calendars/inbox/%2F%2Faudit-alias-moved.ics",
    ]) {
      const move = await dav("MOVE", baseHref, {
        headers: { destination },
      });
      expect(move.statusCode, `MOVE destination ${destination}`).toBe(400);
    }
    expect((await dav("GET", "/calendars/inbox/audit-alias-moved.ics")).statusCode).toBe(
      404,
    );
    expect((await dav("GET", baseHref)).statusCode).toBe(200);

    // Multiget hrefs with encoded leading/trailing slashes must not resolve.
    const multiget = await dav("REPORT", "/calendars/inbox/", {
      body: [
        '<?xml version="1.0"?>',
        '<cal:calendar-multiget xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">',
        "<d:prop><d:getetag/><cal:calendar-data/></d:prop>",
        "<d:href>/caldav/calendars/inbox/%2Faudit-alias-target.ics</d:href>",
        "<d:href>/caldav/calendars/inbox/audit-alias-target.ics%2F</d:href>",
        "<d:href>/caldav/calendars/inbox/%2F%2Faudit-alias-target.ics</d:href>",
        "</cal:calendar-multiget>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });
    expect(multiget.statusCode).toBe(207);
    expect(multiget.body).not.toContain("SUMMARY:Alias target");
  });

  it("derives VTODO DURATION on ICS import and re-imports it idempotently", async () => {
    const uid = "audit-import-duration@example.test";
    const calendar = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Import duration//EN",
      "BEGIN:VTODO",
      `UID:${uid}`,
      "SUMMARY:Import duration",
      "DTSTART:20260301T090000Z",
      "DURATION:PT2H",
      "SEQUENCE:1",
      "END:VTODO",
      "END:VCALENDAR",
    ].join("\r\n");
    const first = await api("POST", "/api/import/ics", {
      headers: { "content-type": "text/calendar; charset=utf-8" },
      payload: calendar,
    });
    expect(first.statusCode).toBe(200);
    expect(
      (first.json() as { totals: { imported: number } }).totals.imported,
    ).toBe(1);
    const row = getDb()
      .prepare(
        `SELECT due_at, dtstart_local FROM tasks
          WHERE ical_uid = ? AND deleted_at IS NULL`,
      )
      .get(uid) as { due_at: string | null; dtstart_local: string | null };
    expect(row.due_at).toBe("2026-03-01T11:00:00.000Z");
    expect(row.dtstart_local).toBe("2026-03-01T09:00:00");

    const second = await api("POST", "/api/import/ics", {
      headers: { "content-type": "text/calendar; charset=utf-8" },
      payload: calendar,
    });
    expect(second.statusCode).toBe(200);
    const json = second.json() as {
      totals: { unchanged: number; conflict: number; updated: number };
    };
    expect(json.totals.unchanged).toBe(1);
    expect(json.totals.conflict).toBe(0);
    expect(json.totals.updated).toBe(0);
  });

  it("caps calendar-multiget href count before DB serialization", async () => {
    const href = "<d:href>/caldav/calendars/inbox/audit-missing.ics</d:href>";
    const body = [
      '<?xml version="1.0"?>',
      '<cal:calendar-multiget xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">',
      "<d:prop><d:getetag/></d:prop>",
      href.repeat(1001),
      "</cal:calendar-multiget>",
    ].join("");
    const res = await dav("REPORT", "/calendars/inbox/", {
      body,
      headers: { "content-type": "application/xml" },
    });
    expect(res.statusCode).toBe(413);
  });

  it("rejects DATE EXDATE and RECURRENCE-ID on a timed series", async () => {
    const exdateUid = "audit-timed-date-exdate@example.test";
    const exdatePut = await dav(
      "PUT",
      "/calendars/inbox/audit-timed-date-exdate.ics",
      {
        body: vtodo(exdateUid, "Timed date exdate", [
          "DTSTART:20260108T100000Z",
          "DUE:20260108T110000Z",
          "RRULE:FREQ=DAILY;COUNT=3",
          "EXDATE;VALUE=DATE:20260109",
        ]),
      },
    );
    expect(exdatePut.statusCode).toBe(400);
    expect(exdatePut.body).toContain("valid-calendar-data");
    expect(
      getDb()
        .prepare("SELECT 1 AS found FROM tasks WHERE ical_uid = ?")
        .get(exdateUid),
    ).toBeUndefined();

    const ridUid = "audit-timed-date-rid@example.test";
    const baseHref = "audit-timed-date-rid-base.ics";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${baseHref}`, {
          body: vtodo(ridUid, "Timed date recurid base", [
            "DTSTART:20260108T100000Z",
            "DUE:20260108T110000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const ridPut = await dav(
      "PUT",
      "/calendars/inbox/audit-timed-date-rid-ex.ics",
      {
        body: vtodo(ridUid, "Timed date recurid override", [
          "RECURRENCE-ID;VALUE=DATE:20260109",
          "DUE;VALUE=DATE:20260112",
        ]),
      },
    );
    expect(ridPut.statusCode).toBe(400);
    expect(ridPut.body).toContain("valid-calendar-data");
    const taskId = taskIdForUid(ridUid);
    expect(
      (
        getDb()
          .prepare(
            `SELECT COUNT(*) AS n FROM task_recurrence_exceptions
              WHERE task_id = ? AND deleted_at IS NULL`,
          )
          .get(taskId) as { n: number }
      ).n,
    ).toBe(0);
  });

  it("handles all-day VEVENT DURATION with an exclusive end date", () => {
    const file = (duration: string) =>
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:audit-vevent-duration@example.test",
        "SUMMARY:All-day event",
        "DTSTART;VALUE=DATE:20260301",
        `DURATION:${duration}`,
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");
    const oneDay = parseIcsFile(file("P1D"));
    expect(oneDay.failures).toEqual([]);
    expect(oneDay.objects[0]?.due?.date).toBe("2026-03-01");
    const twoDays = parseIcsFile(file("P2D"));
    expect(twoDays.failures).toEqual([]);
    expect(twoDays.objects[0]?.due?.date).toBe("2026-03-02");
  });

  it("rejects whitespace-padded hrefs instead of serializing a trimmed alias", async () => {
    for (const encoded of ["%20audit-whitespace.ics", "audit-whitespace.ics%20"]) {
      const put = await dav("PUT", `/calendars/inbox/${encoded}`, {
        body: vtodo("audit-whitespace@example.test", "Whitespace href"),
      });
      expect(put.statusCode).toBe(404);
    }
    expect(
      getDb()
        .prepare("SELECT 1 AS found FROM tasks WHERE ical_uid = ?")
        .get("audit-whitespace@example.test"),
    ).toBeUndefined();
  });

  it("rejects control characters in imported VEVENT UIDs", async () => {
    const calendar = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:bad\\nuid-vevent",
      "SUMMARY:Control UID event",
      "DTSTART:20261110T090000Z",
      "DTEND:20261110T100000Z",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const res = await api("POST", "/api/import/ics", {
      headers: { "content-type": "text/calendar; charset=utf-8" },
      payload: calendar,
    });
    expect(res.statusCode).toBe(200);
    const json = res.json() as {
      totals: { imported: number; failed: number };
      failures: Array<{ code: string }>;
    };
    expect(json.totals.imported).toBe(0);
    expect(json.totals.failed).toBe(1);
    expect(json.failures[0]?.code).toBe("invalid_calendar_data");
    expect(
      getDb()
        .prepare(
          "SELECT 1 AS found FROM tasks WHERE title = 'Control UID event' AND deleted_at IS NULL",
        )
        .get(),
    ).toBeUndefined();
  });

  it("rejects malformed PROPPATCH XML without renaming the list", async () => {
    const slug = "audit-malformed-proppatch";
    const created = await dav("MKCALENDAR", `/calendars/${slug}/`, {
      body: [
        '<d:mkcalendar xmlns:d="DAV:">',
        "<d:set><d:prop><d:displayname>Malformed list</d:displayname></d:prop></d:set>",
        "</d:mkcalendar>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });
    expect(created.statusCode).toBe(201);
    const malformed = await dav("PROPPATCH", `/calendars/${slug}/`, {
      body: "<d:propertyupdate><d:set><d:prop><d:displayname>Renamed",
      headers: { "content-type": "application/xml" },
    });
    expect(malformed.statusCode).toBe(400);
    const row = getDb()
      .prepare("SELECT name FROM lists WHERE caldav_slug = ?")
      .get(slug) as { name: string };
    expect(row.name).toBe("Malformed list");
  });

  it("redirects bare /caldav to /caldav/", async () => {
    for (const method of ["GET", "HEAD", "PROPFIND"] as const) {
      const res = await app.inject({ method, url: "/caldav" });
      expect(res.statusCode).toBe(301);
      expect(res.headers["location"]).toBe("/caldav/");
    }
  });

  it("publishes SSE events for CalDAV collection admin mutations", async () => {
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    let buffer = "";
    const waiters = new Set<() => void>();
    const notify = () => {
      for (const waiter of [...waiters]) waiter();
    };
    const request = http.get(
      `${baseUrl}/api/events`,
      { headers: { cookie, accept: "text/event-stream" } },
      (response) => {
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          buffer += chunk;
          notify();
        });
      },
    );
    request.on("error", () => {
      // destroy() from teardown is expected
    });
    const waitFor = (needle: string, timeoutMs = 5_000): Promise<string> => {
      if (buffer.includes(needle)) return Promise.resolve(buffer);
      return new Promise<string>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const check = () => {
          if (!buffer.includes(needle)) return;
          if (timer !== undefined) clearTimeout(timer);
          waiters.delete(check);
          resolve(buffer);
        };
        timer = setTimeout(() => {
          waiters.delete(check);
          reject(
            new Error(
              `stream did not receive ${needle}; got ${buffer.slice(0, 500)}`,
            ),
          );
        }, timeoutMs);
        timer.unref?.();
        waiters.add(check);
      });
    };
    try {
      await waitFor("event: hello");
      const slug = "audit-sse-collection";
      const mk = await dav("MKCALENDAR", `/calendars/${slug}/`, {
        body: [
          '<d:mkcalendar xmlns:d="DAV:">',
          "<d:set><d:prop><d:displayname>SSE collection</d:displayname></d:prop></d:set>",
          "</d:mkcalendar>",
        ].join(""),
        headers: { "content-type": "application/xml" },
      });
      expect(mk.statusCode).toBe(201);
      await waitFor('"type":"list.create"');

      const patch = await dav("PROPPATCH", `/calendars/${slug}/`, {
        body: [
          '<d:propertyupdate xmlns:d="DAV:">',
          "<d:set><d:prop><d:displayname>SSE renamed</d:displayname></d:prop></d:set>",
          "</d:propertyupdate>",
        ].join(""),
        headers: { "content-type": "application/xml" },
      });
      expect(patch.statusCode).toBe(207);
      await waitFor('"type":"list.update"');

      const del = await dav("DELETE", `/calendars/${slug}/`);
      expect(del.statusCode).toBe(204);
      await waitFor('"type":"list.delete"');
    } finally {
      request.destroy();
    }
  });
});

describe("CalDAV round 3 audit regressions", () => {
  it("rejects RECURRENCE-ID and EXDATE keys outside the generated base series", async () => {
    const uid = "audit-r3-recur-validate@example.test";
    const baseHref = "/calendars/inbox/audit-r3-recur-validate-base.ics";
    expect(
      (
        await dav("PUT", baseHref, {
          body: vtodo(uid, "Recurrence validation", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const taskId = taskIdForUid(uid);

    for (const [href, recurrenceId] of [
      ["audit-r3-recur-wrong-time.ics", "20260116T100000Z"],
      ["audit-r3-recur-outside-count.ics", "20260120T090000Z"],
    ] as const) {
      const bad = await dav("PUT", `/calendars/inbox/${href}`, {
        body: vtodo(uid, "Phantom occurrence", [
          `RECURRENCE-ID:${recurrenceId}`,
          "DUE:20260116T113000Z",
        ]),
      });
      expect(bad.statusCode).toBe(400);
      expect(bad.body).toContain("valid-calendar-data");
    }
    expect(liveExceptionRows(taskId)).toHaveLength(0);

    // A real occurrence key is still accepted and converted to an override.
    const valid = await dav("PUT", "/calendars/inbox/audit-r3-recur-valid.ics", {
      body: vtodo(uid, "Real occurrence", [
        "RECURRENCE-ID:20260116T090000Z",
        "DUE:20260116T113000Z",
      ]),
    });
    expect(valid.statusCode).toBe(201);
    expect(liveExceptionRows(taskId)).toHaveLength(1);

    const oneOffUid = "audit-r3-recur-oneoff@example.test";
    expect(
      (
        await dav("PUT", "/calendars/inbox/audit-r3-recur-oneoff.ics", {
          body: vtodo(oneOffUid, "One-off base", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const oneOffException = await dav(
      "PUT",
      "/calendars/inbox/audit-r3-recur-oneoff-ex.ics",
      {
        body: vtodo(oneOffUid, "One-off exception", [
          "RECURRENCE-ID:20260115T090000Z",
          "DUE:20260115T113000Z",
        ]),
      },
    );
    expect(oneOffException.statusCode).toBe(400);
    expect(liveExceptionRows(taskIdForUid(oneOffUid))).toHaveLength(0);

    const noRuleUid = "audit-r3-exdate-norule@example.test";
    const noRulePut = await dav(
      "PUT",
      "/calendars/inbox/audit-r3-exdate-norule.ics",
      {
        body: vtodo(noRuleUid, "EXDATE without rule", [
          "DTSTART:20260115T090000Z",
          "DUE:20260115T093000Z",
          "EXDATE:20260116T090000Z",
        ]),
      },
    );
    expect(noRulePut.statusCode).toBe(400);
    expect(noRulePut.body).toContain("valid-calendar-data");
    expect(
      getDb()
        .prepare("SELECT 1 AS found FROM tasks WHERE ical_uid = ?")
        .get(noRuleUid),
    ).toBeUndefined();

    for (const [uidOut, exdate] of [
      ["audit-r3-exdate-outside@example.test", "20260120T090000Z"],
      ["audit-r3-exdate-wrong-time@example.test", "20260116T100000Z"],
    ] as const) {
      const bad = await dav(
        "PUT",
        `/calendars/inbox/${uidOut}.ics`,
        {
          body: vtodo(uidOut, "EXDATE outside series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
            `EXDATE:${exdate}`,
          ]),
        },
      );
      expect(bad.statusCode).toBe(400);
      expect(bad.body).toContain("valid-calendar-data");
      expect(
        getDb()
          .prepare("SELECT 1 AS found FROM tasks WHERE ical_uid = ?")
          .get(uidOut),
      ).toBeUndefined();
    }
  });

  it("removes orphan exceptions when the master RRULE is removed or invalidated, with tombstones and undo", async () => {
    const uid = "audit-r3-orphan@example.test";
    const seriesHref = "/calendars/inbox/audit-r3-orphan-series.ics";
    const overrideHref = "audit-r3-orphan-override.ics";
    const baseLines = [
      "DTSTART:20260115T090000Z",
      "DUE:20260115T093000Z",
      "RRULE:FREQ=DAILY;COUNT=3",
    ];
    expect(
      (
        await dav("PUT", seriesHref, {
          body: vtodo(uid, "Orphan series", baseLines),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", `/calendars/inbox/${overrideHref}`, {
          body: vtodo(uid, "Orphan override", [
            "RECURRENCE-ID:20260116T090000Z",
            "DUE:20260116T113000Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", seriesHref, {
          body: vtodo(uid, "Orphan series", [
            ...baseLines,
            "EXDATE:20260117T090000Z",
          ]),
        })
      ).statusCode,
    ).toBe(204);
    const taskId = taskIdForUid(uid);
    const rowsBefore = liveExceptionRows(taskId);
    expect(rowsBefore).toHaveLength(2);
    const exdateHref = rowsBefore.find(
      (row) => row["recurrence_id"] === "2026-01-17T09:00:00.000Z",
    )?.["caldav_href"] as string;
    expect(exdateHref).toBeTruthy();
    const token = syncTokenOf(
      (
        await dav("REPORT", "/calendars/inbox/", { body: syncBody("") })
      ).body,
    );

    const removed = await dav("PUT", seriesHref, {
      body: vtodo(uid, "Orphan series", [
        "DTSTART:20260115T090000Z",
        "DUE:20260115T093000Z",
      ]),
    });
    expect(removed.statusCode).toBe(204);
    expect(
      (
        getDb()
          .prepare("SELECT rrule FROM tasks WHERE id = ?")
          .get(taskId) as { rrule: string | null }
      ).rrule,
    ).toBeNull();
    expect(liveExceptionRows(taskId)).toHaveLength(0);
    expect(
      (await dav("GET", `/calendars/inbox/${overrideHref}`)).statusCode,
    ).toBe(404);
    expect(
      (await dav("GET", `/calendars/inbox/${exdateHref}`)).statusCode,
    ).toBe(404);
    const delta = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token),
    });
    expect(delta.body).toContain(`/caldav/calendars/inbox/${overrideHref}`);
    expect(delta.body).toContain(`/caldav/calendars/inbox/${exdateHref}`);
    expect(delta.body).toContain("HTTP/1.1 404 Not Found");

    // The base PUT's activity sidecar carries full removed exception rows so
    // undo restores the series and both exception resources.
    const seq = (
      getDb()
        .prepare(
          `SELECT seq FROM activity
            WHERE action = 'task.update' AND entity_id = ?
            ORDER BY seq DESC LIMIT 1`,
        )
        .get(taskId) as { seq: number }
    ).seq;
    const undone = await api("POST", `/api/activity/${seq}/undo`);
    expect(undone.statusCode, undone.body).toBe(200);
    expect(liveExceptionRows(taskId)).toHaveLength(2);
    expect(
      (await dav("GET", `/calendars/inbox/${overrideHref}`)).statusCode,
    ).toBe(200);
    expect(
      (await dav("GET", `/calendars/inbox/${exdateHref}`)).statusCode,
    ).toBe(200);

    // Rewriting the rule so an override's key is no longer generated also
    // removes that orphan resource while keeping the base series.
    const rewriteUid = "audit-r3-orphan-rewrite@example.test";
    const rewriteSeriesHref = "/calendars/inbox/audit-r3-orphan-rewrite.ics";
    const rewriteOverrideHref = "/calendars/inbox/audit-r3-orphan-rewrite-ex.ics";
    expect(
      (
        await dav("PUT", rewriteSeriesHref, {
          body: vtodo(rewriteUid, "Rewrite series", baseLines),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", rewriteOverrideHref, {
          body: vtodo(rewriteUid, "Rewrite override", [
            "RECURRENCE-ID:20260117T090000Z",
            "DUE:20260117T113000Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", rewriteSeriesHref, {
          body: vtodo(rewriteUid, "Rewrite series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=1",
          ]),
        })
      ).statusCode,
    ).toBe(204);
    expect(liveExceptionRows(taskIdForUid(rewriteUid))).toHaveLength(0);
    expect(
      (await dav("GET", rewriteOverrideHref)).statusCode,
    ).toBe(404);
    expect((await dav("GET", rewriteSeriesHref)).statusCode).toBe(200);
  });

  it("anchors DUE-only overrides at the RECURRENCE-ID slot for time-range queries", async () => {
    const uid = "audit-r3-dueonly@example.test";
    const baseHref = "audit-r3-dueonly-series.ics";
    const overrideHref = "audit-r3-dueonly-override.ics";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${baseHref}`, {
          body: vtodo(uid, "Due-only series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", `/calendars/inbox/${overrideHref}`, {
          body: vtodo(uid, "Due-only moved", [
            "RECURRENCE-ID:20260116T090000Z",
            "DUE:20260116T113000Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);

    // Serialization still inherits the base anchor DTSTART (locked contract).
    const got = await dav("GET", `/calendars/inbox/${overrideHref}`);
    expect(got.statusCode).toBe(200);
    expect(got.body).toContain("DTSTART:20260115T090000Z");
    expect(got.body).toContain("DUE:20260116T113000Z");

    const tag = (href: string) =>
      `<d:href>/caldav/calendars/inbox/${href}</d:href>`;
    // After the Jan 15 occurrence and before Jan 16: no override match.
    const between = await reportQuery(
      'start="20260115T120000Z" end="20260115T130000Z"',
    );
    expect(between.statusCode).toBe(207);
    expect(between.body).not.toContain(tag(overrideHref));
    expect(between.body).not.toContain(tag(baseHref));
    // Before the Jan 16 slot on the same day: no override match.
    const beforeSlot = await reportQuery(
      'start="20260116T000000Z" end="20260116T090000Z"',
    );
    expect(beforeSlot.body).not.toContain(tag(overrideHref));
    expect(beforeSlot.body).not.toContain(tag(baseHref));
    // The override's effective slot through its patched DUE matches.
    const effective = await reportQuery(
      'start="20260116T090000Z" end="20260116T100000Z"',
    );
    expect(effective.body).toContain(tag(overrideHref));
    expect(effective.body).not.toContain(tag(baseHref));
    const late = await reportQuery(
      'start="20260116T110000Z" end="20260116T120000Z"',
    );
    expect(late.body).toContain(tag(overrideHref));
  });

  it("covers a far-future RECURRENCE-ID year in the override VTIMEZONE", async () => {
    const uid = "audit-r3-vtimezone@example.test";
    const baseHref = "audit-r3-vtimezone-series.ics";
    const overrideHref = "audit-r3-vtimezone-override.ics";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${baseHref}`, {
          body: vtodo(uid, "Far horizon series", [
            "DTSTART;TZID=America/New_York:20260715T090000",
            "DUE;TZID=America/New_York:20260715T093000",
            "RRULE:FREQ=YEARLY;COUNT=1000",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const created = await dav(
      "PUT",
      `/calendars/inbox/${overrideHref}`,
      {
        body: vtodo(uid, "Far future override", [
          "RECURRENCE-ID:21260715T130000Z",
        ]),
      },
    );
    expect(created.statusCode, created.body).toBe(201);
    const got = await dav("GET", `/calendars/inbox/${overrideHref}`);
    expect(got.statusCode).toBe(200);
    expect(got.body).toContain(
      "RECURRENCE-ID;TZID=America/New_York:21260715T090000",
    );
    const vtimezone = /BEGIN:VTIMEZONE[\s\S]*?END:VTIMEZONE/.exec(got.body)?.[0];
    expect(vtimezone).toBeTruthy();
    expect(vtimezone).toContain("TZID:America/New_York");
    expect(vtimezone).toMatch(/DTSTART:2126\d{4}T/);
  });

  it("keeps deeply nested EXDATE exception hrefs within the addressable path cap", async () => {
    const uid = "audit-r3-deep-exdate@example.test";
    const baseHref = `${["a", "b", "c", "d"]
      .map((char) => char.repeat(125))
      .join("/")}/x.ics`;
    expect(baseHref.length).toBe(509);
    const put = await dav("PUT", `/calendars/inbox/${baseHref}`, {
      body: vtodo(uid, "Deep EXDATE", [
        "DTSTART:20260115T090000Z",
        "DUE:20260115T093000Z",
        "RRULE:FREQ=DAILY;COUNT=3",
        "EXDATE:20260116T090000Z",
      ]),
    });
    expect(put.statusCode, put.body).toBe(201);
    const exceptionHref = liveExceptionRows(taskIdForUid(uid))[0]?.[
      "caldav_href"
    ] as string;
    expect(exceptionHref).toBeTruthy();
    expect(exceptionHref.length).toBeLessThanOrEqual(512);
    for (const segment of exceptionHref.split("/")) {
      expect(segment.length).toBeGreaterThan(0);
      expect(segment.length).toBeLessThanOrEqual(128);
    }
    const got = await dav("GET", `/calendars/inbox/${exceptionHref}`);
    expect(got.statusCode, got.body).toBe(200);
    expect(got.body).toContain("RECURRENCE-ID:20260116T090000Z");
    const deleted = await dav("DELETE", `/calendars/inbox/${exceptionHref}`);
    expect(deleted.statusCode).toBe(204);
    expect(
      (await dav("GET", `/calendars/inbox/${exceptionHref}`)).statusCode,
    ).toBe(404);
  });

  it("enforces task notes and tag-name schemas on CalDAV and ICS writes", async () => {
    const longNotesUid = "audit-r3-notes-long@example.test";
    const longNotes = await dav(
      "PUT",
      "/calendars/inbox/audit-r3-notes-long.ics",
      {
        body: vtodo(longNotesUid, "Long notes", [
          `DESCRIPTION:${"n".repeat(150_000)}`,
        ]),
      },
    );
    expect(longNotes.statusCode).toBe(400);
    expect(longNotes.body).toContain("valid-calendar-data");
    expect(
      getDb()
        .prepare("SELECT 1 AS found FROM tasks WHERE ical_uid = ?")
        .get(longNotesUid),
    ).toBeUndefined();

    const nulNotesUid = "audit-r3-notes-nul@example.test";
    const nulNotes = await dav(
      "PUT",
      "/calendars/inbox/audit-r3-notes-nul.ics",
      {
        body: vtodo(nulNotesUid, "NUL notes", [
          "DESCRIPTION:before\u0000after",
        ]),
      },
    );
    expect(nulNotes.statusCode).toBe(400);
    expect(nulNotes.body).toContain("valid-calendar-data");
    expect(
      getDb()
        .prepare("SELECT 1 AS found FROM tasks WHERE ical_uid = ?")
        .get(nulNotesUid),
    ).toBeUndefined();

    const badTagsUid = "audit-r3-tags-bad@example.test";
    const badTags = await dav(
      "PUT",
      "/calendars/inbox/audit-r3-tags-bad.ics",
      {
        body: vtodo(badTagsUid, "Bad tags", [
          `CATEGORIES:${"t".repeat(200)},Bad\u007fTag`,
        ]),
      },
    );
    expect(badTags.statusCode).toBe(400);
    expect(badTags.body).toContain("valid-calendar-data");
    expect(
      getDb()
        .prepare("SELECT 1 AS found FROM tasks WHERE ical_uid = ?")
        .get(badTagsUid),
    ).toBeUndefined();
    expect(
      getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM tags
            WHERE length(name) > 80 OR instr(name, char(127)) > 0`,
        )
        .get(),
    ).toEqual({ n: 0 });

    const baseUid = "audit-r3-ex-notes-base@example.test";
    expect(
      (
        await dav("PUT", "/calendars/inbox/audit-r3-ex-notes-base.ics", {
          body: vtodo(baseUid, "Exception notes base", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const badException = await dav(
      "PUT",
      "/calendars/inbox/audit-r3-ex-notes-override.ics",
      {
        body: vtodo(baseUid, "Bad exception notes", [
          "RECURRENCE-ID:20260116T090000Z",
          "DESCRIPTION:bad\u0000exception",
          "DUE:20260116T113000Z",
        ]),
      },
    );
    expect(badException.statusCode).toBe(400);
    expect(badException.body).toContain("valid-calendar-data");
    expect(liveExceptionRows(taskIdForUid(baseUid))).toHaveLength(0);

    const importCalendar = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Round3 validation//EN",
      "BEGIN:VTODO",
      "UID:audit-r3-import-notes@example.test",
      "SUMMARY:Import NUL notes",
      "DESCRIPTION:bad\u0000import",
      "END:VTODO",
      "BEGIN:VTODO",
      "UID:audit-r3-import-tags@example.test",
      "SUMMARY:Import bad tags",
      `CATEGORIES:${"t".repeat(100)}`,
      "END:VTODO",
      "BEGIN:VEVENT",
      "UID:audit-r3-import-event-notes@example.test",
      "SUMMARY:Import event NUL notes",
      "DTSTART:20261110T090000Z",
      "DTEND:20261110T100000Z",
      "DESCRIPTION:event\u0000notes",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const imported = await app.inject({
      method: "POST",
      url: "/api/import/ics",
      headers: {
        cookie,
        "content-type": "text/calendar; charset=utf-8",
      },
      payload: importCalendar,
    });
    expect(imported.statusCode).toBe(200);
    const importJson = imported.json() as {
      totals: { imported: number; failed: number };
      failures: Array<{ code: string }>;
    };
    expect(importJson.totals.imported).toBe(0);
    expect(importJson.totals.failed).toBe(3);
    expect(importJson.failures.map((failure) => failure.code)).toEqual([
      "invalid_calendar_data",
      "invalid_calendar_data",
      "invalid_calendar_data",
    ]);
    expect(
      getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM tasks
            WHERE ical_uid LIKE 'audit-r3-import-%' AND deleted_at IS NULL`,
        )
        .get(),
    ).toEqual({ n: 0 });
  });

  it("emits unique UIDs in /api/tasks.ics across colliding collections while preserving series links", async () => {
    const uid = "audit-r3-feed-dup@example.test";
    expect(
      (
        await dav("PUT", "/calendars/inbox/audit-r3-feed-dup-series.ics", {
          body: vtodo(uid, "Feed dup inbox series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", "/calendars/inbox/audit-r3-feed-dup-override.ics", {
          body: vtodo(uid, "Feed dup inbox override", [
            "RECURRENCE-ID:20260116T090000Z",
            "DUE:20260116T113000Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);

    const list = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Feed dup list" },
    });
    expect(list.statusCode).toBe(201);
    const listId = (list.json() as { id: string }).id;
    expect(
      (
        await dav("PUT", `/calendars/${listId}/audit-r3-feed-dup-list.ics`, {
          body: vtodo(uid, "Feed dup list task"),
        })
      ).statusCode,
    ).toBe(201);

    const fetchFeed = async () =>
      app.inject({
        method: "GET",
        url: `/api/tasks.ics?token=${encodeURIComponent(caldavToken)}`,
      });
    const feed = await fetchFeed();
    expect(feed.statusCode).toBe(200);
    const blocks = feed.body
      .split("BEGIN:VTODO")
      .slice(1)
      .map((part) => part.split("END:VTODO")[0] ?? "");
    const blockFor = (summary: string): string => {
      const block = blocks.find((candidate) =>
        candidate.includes(`SUMMARY:${summary}`),
      );
      if (!block) throw new Error(`no VTODO block for ${summary}`);
      return block;
    };
    const uidOf = (block: string): string =>
      /^UID:(.+)$/m.exec(block)?.[1]?.trim() ?? "";
    const inboxUid = uidOf(blockFor("Feed dup inbox series"));
    const overrideUid = uidOf(blockFor("Feed dup inbox override"));
    const listUid = uidOf(blockFor("Feed dup list task"));
    expect(inboxUid).toBe(overrideUid);
    expect(listUid).not.toBe(inboxUid);

    const second = await fetchFeed();
    expect(second.statusCode).toBe(200);
    const secondBlocks = second.body
      .split("BEGIN:VTODO")
      .slice(1)
      .map((part) => part.split("END:VTODO")[0] ?? "");
    const secondBlockFor = (summary: string) =>
      secondBlocks.find((block) => block.includes(`SUMMARY:${summary}`)) ?? "";
    expect(uidOf(secondBlockFor("Feed dup inbox series"))).toBe(inboxUid);
    expect(uidOf(secondBlockFor("Feed dup inbox override"))).toBe(
      overrideUid,
    );
    expect(uidOf(secondBlockFor("Feed dup list task"))).toBe(listUid);
  });

  it("resolves calendar-multiget hrefs addressed through a list's UUID path", async () => {
    const slug = "audit-r3-multiget-slug";
    const created = await dav("MKCALENDAR", `/calendars/${slug}/`, {
      body: [
        '<d:mkcalendar xmlns:d="DAV:">',
        "<d:set><d:prop><d:displayname>Multiget slug</d:displayname></d:prop></d:set>",
        "</d:mkcalendar>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });
    expect(created.statusCode).toBe(201);
    const listId = (
      getDb()
        .prepare(
          "SELECT id FROM lists WHERE caldav_slug = ? AND deleted_at IS NULL",
        )
        .get(slug) as { id: string }
    ).id;
    expect(
      (
        await dav("PUT", `/calendars/${slug}/t1.ics`, {
          body: vtodo("audit-r3-multiget@example.test", "UUID multiget"),
        })
      ).statusCode,
    ).toBe(201);
    const multiget = await dav("REPORT", `/calendars/${listId}/`, {
      body: [
        '<?xml version="1.0"?>',
        '<cal:calendar-multiget xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">',
        "<d:prop><d:getetag/><cal:calendar-data/></d:prop>",
        `<d:href>/caldav/calendars/${listId}/t1.ics</d:href>`,
        "</cal:calendar-multiget>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });
    expect(multiget.statusCode).toBe(207);
    expect(multiget.body).toContain("SUMMARY:UUID multiget");
    expect(multiget.body).toContain("<cal:calendar-data>");
    expect(multiget.body).not.toContain("HTTP/1.1 404 Not Found");
    const canonical = await dav("REPORT", `/calendars/${slug}/`, {
      body: [
        '<?xml version="1.0"?>',
        '<cal:calendar-multiget xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">',
        "<d:prop><d:getetag/><cal:calendar-data/></d:prop>",
        `<d:href>/caldav/calendars/${slug}/t1.ics</d:href>`,
        "</cal:calendar-multiget>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });
    expect(canonical.statusCode).toBe(207);
    expect(canonical.body).toContain("SUMMARY:UUID multiget");
  });

  it("rejects mixed VTODO date types, DURATION without DTSTART, and inverted DUE dates", async () => {
    const cases: Array<[string, string[]]> = [
      [
        "audit-r3-mix-a",
        [
          "DTSTART:20260115T090000Z",
          "DUE;VALUE=DATE:20260120",
        ],
      ],
      [
        "audit-r3-mix-b",
        [
          "DTSTART;VALUE=DATE:20260115",
          "DUE:20260120T090000Z",
        ],
      ],
      [
        "audit-r3-duration-no-start",
        ["DURATION:PT1H"],
      ],
      [
        "audit-r3-due-before-start",
        [
          "DTSTART:20260115T100000Z",
          "DUE:20260115T090000Z",
        ],
      ],
    ];
    for (const [slug, extra] of cases) {
      const uid = `${slug}@example.test`;
      const res = await dav("PUT", `/calendars/inbox/${slug}.ics`, {
        body: vtodo(uid, slug, extra),
      });
      expect(res.statusCode, `${slug}: ${res.body}`).toBe(400);
      expect(res.body).toContain("valid-calendar-data");
      expect(
        getDb()
          .prepare("SELECT 1 AS found FROM tasks WHERE ical_uid = ?")
          .get(uid),
      ).toBeUndefined();
    }
  });

  it("does not clear list color when calendar-color appears only in an XML comment", async () => {
    const slug = "audit-r3-proppatch-comment";
    const created = await dav("MKCALENDAR", `/calendars/${slug}/`, {
      body: [
        '<d:mkcalendar xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/">',
        "<d:set><d:prop><d:displayname>Comment color</d:displayname>",
        "<ical:calendar-color>#ff0000</ical:calendar-color>",
        "</d:prop></d:set></d:mkcalendar>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });
    expect(created.statusCode).toBe(201);
    const listId = (
      getDb()
        .prepare(
          "SELECT id FROM lists WHERE caldav_slug = ? AND deleted_at IS NULL",
        )
        .get(slug) as { id: string }
    ).id;
    const colorOf = () =>
      (getDb()
        .prepare("SELECT color FROM lists WHERE id = ?")
        .get(listId) as { color: string | null }).color;
    expect(colorOf()).toBe("#ff0000");

    const commentOnly = await dav("PROPPATCH", `/calendars/${slug}/`, {
      body: [
        '<d:propertyupdate xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/">',
        "<d:set><d:prop><!-- <ical:calendar-color>#00ff00</ical:calendar-color> --></d:prop></d:set>",
        "</d:propertyupdate>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });
    expect(commentOnly.statusCode).toBe(403);
    expect(colorOf()).toBe("#ff0000");

    const renamed = await dav("PROPPATCH", `/calendars/${slug}/`, {
      body: [
        '<d:propertyupdate xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/">',
        "<d:set><d:prop><d:displayname>Comment color renamed</d:displayname>",
        "<!-- <ical:calendar-color>#00ff00</ical:calendar-color> -->",
        "</d:prop></d:set></d:propertyupdate>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });
    expect(renamed.statusCode).toBe(207);
    expect(colorOf()).toBe("#ff0000");
    expect(
      (
        getDb()
          .prepare("SELECT name FROM lists WHERE id = ?")
          .get(listId) as { name: string }
      ).name,
    ).toBe("Comment color renamed");
  });
});

describe("Round-3 final review CalDAV regressions", () => {
  it("clears a timed task's pinned timezone when a DATE VTODO converts it to all-day", async () => {
    const reset = await api("PATCH", "/api/me", {
      payload: { timezone: "UTC" },
    });
    expect(reset.statusCode).toBe(200);
    const uid = "audit-final-timed-to-date@example.test";
    const href = "/calendars/inbox/audit-final-timed-to-date.ics";
    try {
      const timed = await dav("PUT", href, {
        body: vtodo(uid, "Timed pinned", [
          "DTSTART;TZID=America/New_York:20261110T090000",
          "DUE;TZID=America/New_York:20261110T093000",
          "BEGIN:VALARM",
          "ACTION:DISPLAY",
          "TRIGGER:-PT30M",
          "END:VALARM",
        ]),
      });
      expect(timed.statusCode, timed.body).toBe(201);
      const taskId = taskIdForUid(uid);
      type Row = {
        timezone: string | null;
        all_day: number;
        due_date: string | null;
        remind_at: string | null;
      };
      const read = () =>
        getDb()
          .prepare(
            "SELECT timezone, all_day, due_date, remind_at FROM tasks WHERE id = ?",
          )
          .get(taskId) as Row;
      expect(read()).toMatchObject({
        timezone: "America/New_York",
        all_day: 0,
      });

      const converted = await dav("PUT", href, {
        body: vtodo(uid, "Timed pinned", [
          "DTSTART;VALUE=DATE:20261110",
          "DUE;VALUE=DATE:20261110",
          "BEGIN:VALARM",
          "ACTION:DISPLAY",
          "TRIGGER:-PT30M",
          "END:VALARM",
        ]),
      });
      expect(converted.statusCode, converted.body).toBe(204);
      expect(read()).toEqual({
        timezone: null,
        all_day: 1,
        due_date: "2026-11-10",
        remind_at: "2026-11-10T08:30:00.000Z",
      });

      const rebased = await api("PATCH", "/api/me", {
        payload: { timezone: "Asia/Tokyo" },
      });
      expect(rebased.statusCode).toBe(200);
      expect(read()).toEqual({
        timezone: null,
        all_day: 1,
        due_date: "2026-11-10",
        remind_at: "2026-11-09T23:30:00.000Z",
      });
    } finally {
      await api("PATCH", "/api/me", { payload: { timezone: "UTC" } });
    }
  });

  it("validates NULL-timezone recurrence keys in the account timezone and keeps valid exceptions", async () => {
    const reset = await api("PATCH", "/api/me", {
      payload: { timezone: "Asia/Tokyo" },
    });
    expect(reset.statusCode).toBe(200);
    try {
      const id = newId();
      const created = await api("POST", "/api/tasks", {
        payload: {
          id,
          title: "Account-zone series",
          dueAt: "2026-01-15T00:00:00.000Z",
          rrule: "FREQ=DAILY;COUNT=3",
          dtstartLocal: "2026-01-15T09:00:00",
        },
      });
      expect(created.statusCode, created.body).toBe(201);
      const row = getDb()
        .prepare("SELECT user_id, timezone, ical_uid, caldav_href FROM tasks WHERE id = ?")
        .get(id) as {
        user_id: string;
        timezone: string | null;
        ical_uid: string;
        caldav_href: string | null;
      };
      expect(row.timezone).toBeNull();
      const uid = row.ical_uid;

      // 09:00 UTC is not the 09:00 Asia/Tokyo series occurrence (00:00 UTC).
      const phantom = await dav(
        "PUT",
        "/calendars/inbox/audit-final-account-zone-phantom.ics",
        {
          body: vtodo(uid, "Phantom", [
            "RECURRENCE-ID:20260116T090000Z",
            "DUE:20260116T103000Z",
          ]),
        },
      );
      expect(phantom.statusCode).toBe(400);
      expect(phantom.body).toContain("valid-calendar-data");

      const validHref = "/calendars/inbox/audit-final-account-zone-valid.ics";
      const valid = await dav("PUT", validHref, {
        body: vtodo(uid, "Valid override", [
          "RECURRENCE-ID:20260116T000000Z",
          "DUE:20260116T013000Z",
        ]),
      });
      expect(valid.statusCode, valid.body).toBe(201);
      expect(liveExceptionRows(id)).toHaveLength(1);

      // An unrelated reconciliation with the NULL-timezone base series must
      // not prune the account-zone exception as an orphan.
      const collection: CalDavCollection = {
        key: "inbox",
        journalKey: "inbox",
        path: "/calendars/inbox/",
        name: "Inbox",
        color: null,
        kind: "inbox",
        listId: null,
        ownerId: row.user_id,
        shared: false,
        viewerId: row.user_id,
      };
      syncExdates(
        collection,
        {
          id,
          user_id: row.user_id,
          all_day: 0,
          timezone: null,
          rrule: "FREQ=DAILY;COUNT=3",
          dtstart_local: "2026-01-15T09:00:00",
          recurrence_count: 3,
          recurrence_until_utc: null,
          recurrence_until_date: null,
          wkst: null,
          clamp_policy: "skip",
          reminder_time_local: null,
        },
        [],
        row.caldav_href ?? `${id}.ics`,
        {},
      );
      expect(liveExceptionRows(id)).toHaveLength(1);
    } finally {
      await api("PATCH", "/api/me", { payload: { timezone: "UTC" } });
    }
  });

  it("matches DUE-only overrides moved earlier than their RECURRENCE-ID slot in time-range reports", async () => {
    const uid = "audit-final-dueonly-earlier@example.test";
    const baseHref = "audit-final-dueonly-earlier-series.ics";
    const overrideHref = "audit-final-dueonly-earlier-override.ics";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${baseHref}`, {
          body: vtodo(uid, "Weekly series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=WEEKLY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const override = await dav(
      "PUT",
      `/calendars/inbox/${overrideHref}`,
      {
        body: vtodo(uid, "Moved earlier", [
          "RECURRENCE-ID:20260122T090000Z",
          "DUE:20260116T090000Z",
        ]),
      },
    );
    expect(override.statusCode, override.body).toBe(201);

    const tag = (href: string) =>
      `<d:href>/caldav/calendars/inbox/${href}</d:href>`;
    // The patched DUE (Jan 16) is earlier than the original Jan 22 slot.
    const patched = await reportQuery(
      'start="20260116T080000Z" end="20260116T100000Z"',
    );
    expect(patched.statusCode).toBe(207);
    expect(patched.body).toContain(tag(overrideHref));
    expect(patched.body).not.toContain(tag(baseHref));
  });

  it("spans a full day for an all-day DUE-only override moved earlier than its slot", async () => {
    const uid = "audit-final-allday-dueonly-earlier@example.test";
    const baseHref = "audit-final-allday-dueonly-earlier-series.ics";
    const overrideHref = "audit-final-allday-dueonly-earlier-override.ics";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${baseHref}`, {
          body: vtodo(uid, "All-day weekly series", [
            "DTSTART;VALUE=DATE:20260115",
            "RRULE:FREQ=WEEKLY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const override = await dav(
      "PUT",
      `/calendars/inbox/${overrideHref}`,
      {
        body: vtodo(uid, "All-day moved earlier", [
          "RECURRENCE-ID;VALUE=DATE:20260122",
          "DUE;VALUE=DATE:20260121",
        ]),
      },
    );
    expect(override.statusCode, override.body).toBe(201);

    const tag = (href: string) =>
      `<d:href>/caldav/calendars/inbox/${href}</d:href>`;
    // The date-only base has no distinct DUE (zero nominal duration). DUE is
    // the exclusive end boundary, so the moved-earlier override spans Jan 20
    // in full rather than collapsing to a point at Jan 21 midnight: a midday
    // query on Jan 20 matches, and Jan 21 does not.
    const midday = await reportQuery(
      'start="20260120T120000Z" end="20260120T130000Z"',
    );
    expect(midday.statusCode).toBe(207);
    expect(midday.body).toContain(tag(overrideHref));
    expect(midday.body).not.toContain(tag(baseHref));
    const fullDay = await reportQuery(
      'start="20260120T000000Z" end="20260121T000000Z"',
    );
    expect(fullDay.statusCode).toBe(207);
    expect(fullDay.body).toContain(tag(overrideHref));
    expect(fullDay.body).not.toContain(tag(baseHref));
    const nextDay = await reportQuery(
      'start="20260121T000000Z" end="20260122T000000Z"',
    );
    expect(nextDay.statusCode).toBe(207);
    expect(nextDay.body).not.toContain(tag(overrideHref));
  });

  it("canonicalizes legacy NULL-timezone all-day keys in the account timezone", async () => {
    const reset = await api("PATCH", "/api/me", {
      payload: { timezone: "Asia/Tokyo" },
    });
    expect(reset.statusCode).toBe(200);
    try {
      const owner = getDb()
        .prepare("SELECT id FROM users WHERE username = 'owner'")
        .get() as { id: string };
      const now = new Date().toISOString();
      const taskId = newId();
      const uid = "audit-final-null-tz-legacy@example.test";
      const baseHref = "audit-final-null-tz-legacy-base.ics";
      const overrideHref = "audit-final-null-tz-legacy-override.ics";
      getDb()
        .prepare(
          `INSERT INTO tasks
             (id, user_id, title, status, priority, all_day, timezone,
              due_date, dtstart_local, next_occurrence_at,
              next_occurrence_local, occurrence_seq, rrule, recurrence_count,
              recurrence_mode, clamp_policy, missed_count, sort_key, ical_uid,
              caldav_href, created_by, updated_by, rev, created_at, updated_at)
           VALUES (?, ?, 'NULL-tz legacy all-day', 'open', 0, 1, NULL, ?,
                   ?, ?, ?, 0, 'FREQ=DAILY', 3, 'schedule', 'skip', 0,
                   'V00000000000000', ?, ?, 'user', 'user', 1, ?, ?)`,
        )
        .run(
          taskId,
          owner.id,
          "2026-01-15",
          "2026-01-15",
          "2026-01-15T00:00:00.000Z",
          "2026-01-15T09:00:00",
          uid,
          baseHref,
          now,
          now,
        );
      const insertException = getDb().prepare(
        `INSERT INTO task_recurrence_exceptions
           (id, task_id, user_id, recurrence_id, caldav_href, ical_sequence,
            patch_json, status, completed_at, ical_extra_json, rev, created_at,
            updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL, 1, ?, ?, NULL)`,
      );
      // UTC instant 15:00Z is 2026-01-16 00:00 in Asia/Tokyo: the legacy key
      // must serialize as Jan 16 under the account timezone, not Jan 15 UTC.
      insertException.run(
        newId(),
        taskId,
        owner.id,
        "2026-01-15T15:00:00.000Z",
        "audit-final-null-tz-legacy-exdate.ics",
        "{}",
        "cancelled",
        now,
        now,
      );
      insertException.run(
        newId(),
        taskId,
        owner.id,
        "2026-01-15T15:30:00.000Z",
        overrideHref,
        JSON.stringify({ title: "Account-zone legacy override" }),
        "open",
        now,
        now,
      );

      const base = await dav("GET", `/calendars/inbox/${baseHref}`);
      expect(base.statusCode).toBe(200);
      expect(base.body).toContain("EXDATE;VALUE=DATE:20260116");
      expect(base.body).not.toContain("EXDATE;VALUE=DATE:20260115");

      const override = await dav("GET", `/calendars/inbox/${overrideHref}`);
      expect(override.statusCode).toBe(200);
      expect(override.body).toContain("RECURRENCE-ID;VALUE=DATE:20260116");
      expect(override.body).not.toContain("RECURRENCE-ID;VALUE=DATE:20260115");
    } finally {
      await api("PATCH", "/api/me", { payload: { timezone: "UTC" } });
    }
  });
});
