/**
 * Regression coverage for the adversarial audit findings in CalDAV/ICS.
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
import {
  CalDavIcsError,
  escapeIcs,
  parseCalDavIcs,
  vtimezoneForTask,
  type CalDavTask,
} from "../src/caldavVtodo.js";
import { parseIcsFile } from "../src/icsImport.js";

const PASSWORD = "correct-horse-battery-staple-caldav-audit";
const SETUP_TOKEN = "test-setup-token-caldav-audit-01";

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

function syncBody(token: string, level = "1"): string {
  return `<?xml version="1.0"?><d:sync-collection xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:sync-token>${token}</d:sync-token><d:sync-level>${level}</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`;
}

function syncTokenOf(body: string): string {
  return /<d:sync-token>([^<]+)<\/d:sync-token>/.exec(body)?.[1] ?? "";
}

function taskIdForUid(uid: string): string {
  const row = getDb()
    .prepare("SELECT id FROM tasks WHERE ical_uid = ? AND deleted_at IS NULL")
    .get(uid) as { id: string } | undefined;
  if (!row) throw new Error(`no task for UID ${uid}`);
  return row.id;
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
});
