/**
 * Round 4 CalDAV VTODO route tests: client hrefs/UIDs, conditional writes,
 * resource PROPFIND, calendar-query/multiget, dynamic ctag, and the separate
 * VTODO feed. The existing VEVENT feed stays separate.
 */
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb, getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { invalidateCalDavSync } from "../src/caldavSync.js";
import { buildApp } from "../src/index.js";
import { enqueueDueWork } from "../src/scheduler.js";

const PASSWORD = "correct-horse-battery-staple-caldav";
const SETUP_TOKEN = "test-setup-token-caldav-01";

let dir = "";
let app: FastifyInstance;
let cookie = "";
let caldavToken = "";
let basic = "";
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

function taskIdForUid(uid: string): string {
  const row = getDb()
    .prepare("SELECT id FROM tasks WHERE ical_uid = ? AND deleted_at IS NULL")
    .get(uid) as { id: string } | undefined;
  if (!row) throw new Error(`no task for UID ${uid}`);
  return row.id;
}

function latestActivitySeq(action: string, entityId: string): number {
  const row = getDb()
    .prepare(
      `SELECT seq FROM activity
        WHERE action = ? AND entity_id = ? ORDER BY seq DESC LIMIT 1`,
    )
    .get(action, entityId) as { seq: number } | undefined;
  if (!row) throw new Error(`no ${action} activity for ${entityId}`);
  return row.seq;
}

function liveExceptionRows(taskId: string): Array<Record<string, unknown>> {
  return getDb()
    .prepare(
      `SELECT * FROM task_recurrence_exceptions
        WHERE task_id = ? AND deleted_at IS NULL
        ORDER BY recurrence_id ASC, id ASC`,
    )
    .all(taskId) as Array<Record<string, unknown>>;
}

function tagNamesForTask(taskId: string): string[] {
  return (
    getDb()
      .prepare(
        `SELECT tg.name FROM task_tags tt JOIN tags tg ON tg.id = tt.tag_id
          WHERE tt.task_id = ? AND tg.deleted_at IS NULL ORDER BY tg.name ASC`,
      )
      .all(taskId) as Array<{ name: string }>
  ).map((row) => row.name);
}

function ctagOf(body: string): string {
  return /<cs:getctag>([^<]+)<\/cs:getctag>/.exec(body)?.[1] ?? "";
}

function syncBody(token: string, level = "1"): string {
  return `<?xml version="1.0"?><d:sync-collection xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:sync-token>${token}</d:sync-token><d:sync-level>${level}</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`;
}

function syncTokenOf(body: string): string {
  return /<d:sync-token>([^<]+)<\/d:sync-token>/.exec(body)?.[1] ?? "";
}

const PROPFIND_BODY =
  '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/"><d:prop><d:resourcetype/><cal:supported-calendar-component-set/><d:supported-report-set/><cs:getctag/></d:prop></d:propfind>';

beforeAll(async () => {
  for (const k of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[k] = process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-caldav-"));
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
  const token = await api("POST", "/api/capture/tokens", {
    payload: { name: "CalDAV", kind: "caldav" },
  });
  expect(token.statusCode).toBe(201);
  caldavToken = (token.json() as { token: string }).token;
  basic = Buffer.from(`owner:${caldavToken}`).toString("base64");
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

describe("CalDAV VTODO discovery", () => {
  it("advertises VTODO, reports, and a dynamic ctag (not VEVENT)", async () => {
    const res = await dav("PROPFIND", "/calendars/inbox/", {
      body: PROPFIND_BODY,
      headers: { depth: "0" },
    });
    expect(res.statusCode).toBe(207);
    expect(res.headers["dav"]).toBe("1, calendar-access, sync-collection");
    expect(res.body).toContain('<cal:comp name="VTODO"/>');
    expect(res.body).not.toContain('<cal:comp name="VEVENT"/>');
    expect(res.body).toContain("<cal:calendar-query/>");
    expect(res.body).toContain("<cal:calendar-multiget/>");
    expect(res.body).toContain("<d:sync-collection/>");
    expect(res.body).toContain("<d:sync-token>urn:morrow:sync:");
    expect(ctagOf(res.body)).not.toBe("");
  });

  it("redirects GET and PROPFIND from the RFC 6764 well-known URI", async () => {
    for (const method of ["GET", "PROPFIND"] as const) {
      const res = await app.inject({ method, url: "/.well-known/caldav" });
      expect(res.statusCode).toBe(301);
      expect(res.headers["location"]).toBe("/caldav/");
    }
  });

  it("authenticates with a CalDAV token and rejects no token", async () => {
    const unauthorized = await app.inject({
      method: "GET",
      url: "/caldav/calendars/inbox/nope.ics",
    });
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.headers["www-authenticate"]).toContain("Basic");
    // `?token=` auth exists only on the .ics feeds, so the DAV challenge
    // must not suggest it.
    expect(unauthorized.body).not.toContain("?token=");

    const feedUnauthorized = await app.inject({
      method: "GET",
      url: "/api/calendar.ics",
    });
    expect(feedUnauthorized.statusCode).toBe(401);
    expect(feedUnauthorized.body).toContain("?token=");
  });
});

describe("VTODO PUT/GET/DELETE round-trip", () => {
  it("accepts a client-chosen non-UUID href and preserves the client UID", async () => {
    const uid = "client-uid-roundtrip@example.test";
    const href = "client-picked-name.ics";
    const put = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "Client chosen task", [
        "DESCRIPTION:Brought by Thunderbird",
        "DTSTART:20261110T090000Z",
        "DUE:20261110T093000Z",
        "PRIORITY:5",
        "CATEGORIES:Work,Errands",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER:-PT10M",
        "END:VALARM",
      ]),
    });
    expect(put.statusCode).toBe(201);
    expect(String(put.headers["etag"])).toMatch(/^".+"$/);

    const get = await dav("GET", `/calendars/inbox/${href}`);
    expect(get.statusCode).toBe(200);
    expect(get.headers["etag"]).toBe(put.headers["etag"]);
    expect(get.body).toContain("BEGIN:VTODO");
    expect(get.body).toContain(`UID:${uid}`);
    expect(get.body).toContain("SUMMARY:Client chosen task");
    expect(get.body).toContain("DTSTART:20261110T090000Z");
    expect(get.body).toContain("DUE:20261110T093000Z");
    expect(get.body).toContain("STATUS:NEEDS-ACTION");
    expect(get.body).toContain("PRIORITY:5");
    expect(get.body).toContain("CATEGORIES:");
    expect(get.body).toContain("TRIGGER:-PT10M");
    expect(get.body).not.toContain("DTEND");
    expect(get.body).not.toContain("METHOD:");

    const id = taskIdForUid(uid);
    const stored = getDb()
      .prepare("SELECT ical_uid, caldav_href FROM tasks WHERE id = ?")
      .get(id) as { ical_uid: string; caldav_href: string };
    expect(stored.ical_uid).toBe(uid);
    expect(stored.caldav_href).toBe(href);

    // Update by the same href keeps the client UID rather than replacing it.
    const updated = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "Client chosen task v2", [
        "DUE:20261111T093000Z",
        "STATUS:IN-PROCESS",
      ]),
    });
    expect(updated.statusCode).toBe(204);
    const storedAgain = getDb()
      .prepare("SELECT ical_uid FROM tasks WHERE id = ?")
      .get(id) as { ical_uid: string };
    expect(storedAgain.ical_uid).toBe(uid);
    const getAgain = await dav("GET", `/calendars/inbox/${href}`);
    expect(getAgain.body).toContain("SUMMARY:Client chosen task v2");
    expect(getAgain.body).toContain("STATUS:NEEDS-ACTION");
  });

  it("serves REST-created tasks through the id fallback UID/href", async () => {
    const created = await api("POST", "/api/tasks", {
      payload: {
        title: "REST created, CalDAV readable",
        dueAt: "2026-11-15T12:00:00.000Z",
      },
    });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { id: string }).id;

    const get = await dav("GET", `/calendars/inbox/${id}.ics`);
    expect(get.statusCode).toBe(200);
    expect(get.body).toContain(`UID:${id}@morrow`);
    expect(get.body).toContain("DUE:20261115T120000Z");

    const update = await dav("PUT", `/calendars/inbox/${id}.ics`, {
      body: vtodo(`${id}@morrow`, "REST task updated via CalDAV"),
    });
    expect(update.statusCode).toBe(204);
    const stored = getDb()
      .prepare("SELECT ical_uid, caldav_href FROM tasks WHERE id = ?")
      .get(id) as { ical_uid: string; caldav_href: string };
    expect(stored.ical_uid).toBe(`${id}@morrow`);
    expect(stored.caldav_href).toBe(`${id}.ics`);
  });

  it("soft-deletes and then returns 404", async () => {
    const href = "delete-me.ics";
    const put = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("delete-me@example.test", "Delete me", [
        "DUE:20261110T090000Z",
      ]),
    });
    expect(put.statusCode).toBe(201);
    const del = await dav("DELETE", `/calendars/inbox/${href}`, {
      headers: { "if-match": String(put.headers["etag"]) },
    });
    expect(del.statusCode).toBe(204);
    const get = await dav("GET", `/calendars/inbox/${href}`);
    expect(get.statusCode).toBe(404);
    const deleted = getDb()
      .prepare("SELECT deleted_at FROM tasks WHERE ical_uid = ?")
      .get("delete-me@example.test") as { deleted_at: string | null };
    expect(deleted.deleted_at).not.toBeNull();
  });

  it("rejects href/UID mismatch with 409", async () => {
    const href = "mismatch.ics";
    const first = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("mismatch-a@example.test", "First owner"),
    });
    expect(first.statusCode).toBe(201);
    const second = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("mismatch-b@example.test", "Different UID"),
    });
    expect(second.statusCode).toBe(409);
    const get = await dav("GET", `/calendars/inbox/${href}`);
    expect(get.body).toContain("SUMMARY:First owner");
  });

  it("rejects duplicate UID under another href with 409 and the existing href", async () => {
    const uid = "duplicate-uid@example.test";
    const first = await dav("PUT", "/calendars/inbox/uid-one.ics", {
      body: vtodo(uid, "UID one"),
    });
    expect(first.statusCode).toBe(201);
    const second = await dav("PUT", "/calendars/inbox/uid-two.ics", {
      body: vtodo(uid, "UID two"),
    });
    expect(second.statusCode).toBe(409);
    expect(String(second.headers["location"])).toContain(
      "/caldav/calendars/inbox/uid-one.ics",
    );
    expect(second.body).toContain("no-uid-conflict");
    const get = await dav("GET", "/calendars/inbox/uid-two.ics");
    expect(get.statusCode).toBe(404);
  });

  it("computes DUE from DTSTART+DURATION and rejects malformed RRULEs", async () => {
    const duration = await dav("PUT", "/calendars/inbox/duration.ics", {
      body: vtodo("duration@example.test", "One hour", [
        "DTSTART:20261110T090000Z",
        "DURATION:PT1H",
      ]),
    });
    expect(duration.statusCode).toBe(201);
    const stored = await dav("GET", "/calendars/inbox/duration.ics");
    expect(stored.statusCode).toBe(200);
    expect(stored.body).toContain("DUE:20261110T100000Z");

    const badRule = await dav("PUT", "/calendars/inbox/bad-rrule.ics", {
      body: vtodo("bad-rrule@example.test", "Never", [
        "DTSTART:20261110T090000Z",
        "RRULE:FREQ=BOGUS",
      ]),
    });
    expect(badRule.statusCode).toBe(400);
    expect(badRule.body).toContain("valid-calendar-data");
  });

  it("rejects leap seconds and unbounded DURATION as 400", async () => {
    const cases: Array<[string, string, string[]]> = [
      [
        "leap-utc.ics",
        "leap-utc@example.test",
        ["DUE:20260101T000060Z"],
      ],
      [
        "leap-floating.ics",
        "leap-floating@example.test",
        ["DUE:20260101T000060"],
      ],
      [
        "huge-duration.ics",
        "huge-duration@example.test",
        ["DTSTART:20261110T090000Z", "DURATION:P999999999999D"],
      ],
      [
        "overflow-duration.ics",
        "overflow-duration@example.test",
        ["DTSTART:20261110T090000Z", "DURATION:P999999999999999999999D"],
      ],
    ];
    for (const [href, uid, extra] of cases) {
      const res = await dav("PUT", `/calendars/inbox/${href}`, {
        body: vtodo(uid, "Invalid parser input", extra),
      });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain("valid-calendar-data");
      const stored = await dav("GET", `/calendars/inbox/${href}`);
      expect(stored.statusCode).toBe(404);
    }
  });

  it("rejects VEVENT, METHOD, missing UID, DUE+DURATION, and unknown TZID", async () => {
    const event = await dav("PUT", "/calendars/inbox/not-an-event.ics", {
      body: [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:event@example.test",
        "DTSTART:20261110T090000Z",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    });
    expect(event.statusCode).toBe(403);
    expect(event.body).toContain("supported-calendar-component");

    const method = await dav("PUT", "/calendars/inbox/method.ics", {
      body: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "METHOD:REQUEST",
        "BEGIN:VTODO",
        "UID:method@example.test",
        "SUMMARY:Invitation-shaped VTODO",
        "END:VTODO",
        "END:VCALENDAR",
      ].join("\r\n"),
    });
    expect(method.statusCode).toBe(400);
    expect(method.body).toContain("valid-calendar-data");
    const storedMethod = await dav("GET", "/calendars/inbox/method.ics");
    expect(storedMethod.statusCode).toBe(404);

    const noUid = await dav("PUT", "/calendars/inbox/no-uid.ics", {
      body: [
        "BEGIN:VCALENDAR",
        "BEGIN:VTODO",
        "SUMMARY:No UID",
        "END:VTODO",
        "END:VCALENDAR",
      ].join("\r\n"),
    });
    expect(noUid.statusCode).toBe(400);
    expect(noUid.body).toContain("valid-calendar-data");

    const dueDuration = await dav("PUT", "/calendars/inbox/due-duration.ics", {
      body: vtodo("due-duration@example.test", "Both", [
        "DUE:20261110T090000Z",
        "DURATION:PT1H",
      ]),
    });
    expect(dueDuration.statusCode).toBe(400);
    expect(dueDuration.body).toContain("valid-calendar-data");

    const badTzid = await dav("PUT", "/calendars/inbox/bad-tzid.ics", {
      body: vtodo("bad-tzid@example.test", "Local time", [
        "DUE;TZID=Mars/Olympus:20261110T090000",
      ]),
    });
    expect(badTzid.statusCode).toBe(400);
    expect(badTzid.body).toContain("valid-calendar-data");
  });

  it("accepts an IANA TZID and stores the resolved UTC instant", async () => {
    const href = "tzid-new-york.ics";
    const put = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("tzid-new-york@example.test", "New York wall time", [
        "DUE;TZID=America/New_York:20261110T090000",
      ]),
    });
    expect(put.statusCode).toBe(201);
    const row = getDb()
      .prepare("SELECT due_at FROM tasks WHERE ical_uid = ?")
      .get("tzid-new-york@example.test") as { due_at: string };
    expect(row.due_at).toBe("2026-11-10T14:00:00.000Z");

    const get = await dav("GET", `/calendars/inbox/${href}`);
    expect(get.statusCode).toBe(200);
    // The instant remains the authority in storage, but the representation now
    // preserves the client zone as TZID with a matching VTIMEZONE.
    expect(get.body).toContain("BEGIN:VTIMEZONE");
    expect(get.body).toContain("TZID:America/New_York");
    expect(get.body).toContain("DUE;TZID=America/New_York:20261110T090000");
  });
});

describe("CalDAV conditional writes", () => {
  it("enforces current/stale If-Match and If-None-Match without mutation", async () => {
    const href = "etag-matrix.ics";
    const create = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("etag-matrix@example.test", "ETag v1", [
        "DUE:20261110T090000Z",
      ]),
    });
    expect(create.statusCode).toBe(201);
    const etag1 = String(create.headers["etag"]);

    const get = await dav("GET", `/calendars/inbox/${href}`);
    expect(get.headers["etag"]).toBe(etag1);

    const update = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("etag-matrix@example.test", "ETag v2", [
        "DUE:20261110T090000Z",
      ]),
      headers: { "if-match": etag1 },
    });
    expect(update.statusCode).toBe(204);
    const etag2 = String(update.headers["etag"]);
    expect(etag2).not.toBe(etag1);

    const stale = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("etag-matrix@example.test", "Should not land", [
        "DUE:20261110T090000Z",
      ]),
      headers: { "if-match": etag1 },
    });
    expect(stale.statusCode).toBe(412);
    expect(stale.headers["etag"]).toBe(etag2);
    const afterStale = await dav("GET", `/calendars/inbox/${href}`);
    expect(afterStale.body).toContain("SUMMARY:ETag v2");
    expect(afterStale.body).not.toContain("Should not land");

    const wildcard = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("etag-matrix@example.test", "ETag v3", [
        "DUE:20261110T090000Z",
      ]),
      headers: { "if-match": "*" },
    });
    expect(wildcard.statusCode).toBe(204);
  });

  it("rejects a lower SEQUENCE, applies an equal one, and stores the max", async () => {
    const href = "sequence.ics";
    const create = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("sequence@example.test", "Sequence v1", ["SEQUENCE:7"]),
    });
    expect(create.statusCode).toBe(201);
    const get1 = await dav("GET", `/calendars/inbox/${href}`);
    expect(get1.body).toContain("SEQUENCE:7");

    // A lower SEQUENCE is stale: 412 with no mutation (previously this was
    // applied and only the stored SEQUENCE floor was preserved).
    const stale = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("sequence@example.test", "Sequence v2 stale", ["SEQUENCE:3"]),
      headers: { "if-match": String(create.headers["etag"]) },
    });
    expect(stale.statusCode).toBe(412);
    const get2 = await dav("GET", `/calendars/inbox/${href}`);
    expect(get2.body).toContain("SUMMARY:Sequence v1");
    expect(get2.body).not.toContain("Sequence v2 stale");
    expect(get2.body).toContain("SEQUENCE:7");

    // Equal SEQUENCE applies regardless of content (many clients never
    // increment), and the stored value stays at the floor.
    const equal = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("sequence@example.test", "Sequence v2 equal", ["SEQUENCE:7"]),
      headers: { "if-match": String(stale.headers["etag"]) },
    });
    expect(equal.statusCode).toBe(204);
    const getEqual = await dav("GET", `/calendars/inbox/${href}`);
    expect(getEqual.body).toContain("SUMMARY:Sequence v2 equal");
    expect(getEqual.body).toContain("SEQUENCE:7");

    const newer = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("sequence@example.test", "Sequence v3", ["SEQUENCE:8"]),
      headers: { "if-match": String(equal.headers["etag"]) },
    });
    expect(newer.statusCode).toBe(204);
    const get3 = await dav("GET", `/calendars/inbox/${href}`);
    expect(get3.body).toContain("SUMMARY:Sequence v3");
    expect(get3.body).toContain("SEQUENCE:8");
  });

  it("enforces If-None-Match: * on create", async () => {
    const href = "if-none.ics";
    const create = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("if-none@example.test", "Created once"),
      headers: { "if-none-match": "*" },
    });
    expect(create.statusCode).toBe(201);

    const overwrite = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("if-none@example.test", "Must not overwrite"),
      headers: { "if-none-match": "*" },
    });
    expect(overwrite.statusCode).toBe(412);
    const get = await dav("GET", `/calendars/inbox/${href}`);
    expect(get.body).toContain("SUMMARY:Created once");
    expect(get.body).not.toContain("Must not overwrite");
  });

  it("enforces If-Match on DELETE (stale 412, no mutation)", async () => {
    const href = "delete-etag.ics";
    const create = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("delete-etag@example.test", "Delete with ETag"),
    });
    expect(create.statusCode).toBe(201);
    const etag = String(create.headers["etag"]);
    const update = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("delete-etag@example.test", "Delete with ETag v2"),
      headers: { "if-match": etag },
    });
    expect(update.statusCode).toBe(204);
    const stale = await dav("DELETE", `/calendars/inbox/${href}`, {
      headers: { "if-match": etag },
    });
    expect(stale.statusCode).toBe(412);
    const stillThere = await dav("GET", `/calendars/inbox/${href}`);
    expect(stillThere.statusCode).toBe(200);
    const del = await dav("DELETE", `/calendars/inbox/${href}`, {
      headers: { "if-match": String(update.headers["etag"]) },
    });
    expect(del.statusCode).toBe(204);
  });

  it("changes the ETag when CATEGORIES/tags change outside CalDAV", async () => {
    const href = "tag-etag.ics";
    const uid = "tag-etag@example.test";
    const create = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "Tag ETag", ["CATEGORIES:Initial"]),
    });
    expect(create.statusCode).toBe(201);
    const etag1 = String(create.headers["etag"]);

    const tag = await api("POST", "/api/tags", {
      payload: { name: "CalDavTag" },
    });
    expect(tag.statusCode).toBe(201);
    const tagId = (tag.json() as { id: string }).id;
    const taskId = taskIdForUid(uid);
    const putTags = await api("PUT", `/api/tasks/${taskId}/tags`, {
      payload: { tagIds: [tagId] },
    });
    expect(putTags.statusCode).toBe(200);

    const get = await dav("GET", `/calendars/inbox/${href}`);
    expect(get.statusCode).toBe(200);
    expect(String(get.headers["etag"])).not.toBe(etag1);
    expect(get.body).toContain("CATEGORIES:CalDavTag");
  });

  it("changes the ETag after a rev-less scheduler clear of remind_at", async () => {
    const href = "scheduler-etag.ics";
    const uid = "scheduler-etag@example.test";
    const create = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "Scheduler ETag", [
        "DUE:20261110T090000Z",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER;VALUE=DATE-TIME:20261110T085500Z",
        "END:VALARM",
      ]),
    });
    expect(create.statusCode).toBe(201);
    const etag1 = String(create.headers["etag"]);
    const before = await dav("GET", `/calendars/inbox/${href}`);
    expect(before.body).toContain("TRIGGER;VALUE=DATE-TIME:20261110T085500Z");

    // Scheduler-style consumption: clears armed fields without bumping rev
    // (and this update leaves updated_at untouched too).
    const taskId = taskIdForUid(uid);
    getDb()
      .prepare(
        "UPDATE tasks SET remind_at = NULL, next_occurrence_at = NULL WHERE id = ?",
      )
      .run(taskId);

    const after = await dav("GET", `/calendars/inbox/${href}`);
    expect(after.statusCode).toBe(200);
    expect(String(after.headers["etag"])).not.toBe(etag1);
    expect(after.body).not.toContain("BEGIN:VALARM");

    const conditional = await dav("GET", `/calendars/inbox/${href}`, {
      headers: { "if-none-match": etag1 },
    });
    expect(conditional.statusCode).toBe(200);
    expect(conditional.body).not.toContain("BEGIN:VALARM");
  });

  it("changes the ETag after a high-base-rev exception title/due edit", async () => {
    const uid = "high-base-rev-exception@example.test";
    const seriesHref = "high-base-rev-series.ics";
    const exceptionHref = "high-base-rev-exception.ics";
    const series = await dav("PUT", `/calendars/inbox/${seriesHref}`, {
      body: vtodo(uid, "High base rev series", [
        "DTSTART:20260115T090000Z",
        "DUE:20260115T093000Z",
        "RRULE:FREQ=DAILY;COUNT=3",
      ]),
    });
    expect(series.statusCode).toBe(201);
    const taskId = taskIdForUid(uid);
    // Make the base rev higher than any exception revision, so the virtual
    // exception's combined rev stays constant across an override edit.
    getDb().prepare("UPDATE tasks SET rev = 50 WHERE id = ?").run(taskId);

    const created = await dav("PUT", `/calendars/inbox/${exceptionHref}`, {
      body: vtodo(uid, "Override v1", [
        "RECURRENCE-ID:20260115T090000Z",
        "DUE:20260115T110000Z",
      ]),
    });
    expect(created.statusCode).toBe(201);
    const etag1 = String(created.headers["etag"]);
    const originalUpdatedAt = (
      getDb()
        .prepare(
          "SELECT updated_at FROM task_recurrence_exceptions WHERE caldav_href = ? AND deleted_at IS NULL",
        )
        .get(exceptionHref) as { updated_at: string }
    ).updated_at;

    const edited = await dav("PUT", `/calendars/inbox/${exceptionHref}`, {
      body: vtodo(uid, "Override v2", [
        "RECURRENCE-ID:20260115T090000Z",
        "DUE:20260115T120000Z",
      ]),
    });
    expect(edited.statusCode).toBe(204);
    // Freeze updated_at so the ETag change can only come from title/DUE (the
    // virtual rev is still max(base 50, exception 2) = 50).
    getDb()
      .prepare(
        "UPDATE task_recurrence_exceptions SET updated_at = ? WHERE caldav_href = ? AND deleted_at IS NULL",
      )
      .run(originalUpdatedAt, exceptionHref);

    const get = await dav("GET", `/calendars/inbox/${exceptionHref}`);
    expect(get.statusCode).toBe(200);
    expect(String(get.headers["etag"])).not.toBe(etag1);
    expect(get.body).toContain("SUMMARY:Override v2");
    expect(get.body).toContain("DUE:20260115T120000Z");
    const conditional = await dav("GET", `/calendars/inbox/${exceptionHref}`, {
      headers: { "if-none-match": etag1 },
    });
    expect(conditional.statusCode).toBe(200);
    expect(conditional.body).toContain("SUMMARY:Override v2");
  });
});

describe("CalDAV sync-collection", () => {
  it("returns incremental changes, tag updates, and delete tombstones", async () => {
    const initial = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(""),
    });
    expect(initial.statusCode).toBe(207);
    const token1 = syncTokenOf(initial.body);
    expect(token1).toMatch(/^urn:morrow:sync:\d+:inbox:\d+$/);

    const aId = newId();
    const bId = newId();
    const a = await api("POST", "/api/tasks", {
      payload: { id: aId, title: "Sync task A" },
    });
    expect(a.statusCode).toBe(201);
    const b = await api("POST", "/api/tasks", {
      payload: { id: bId, title: "Sync task B" },
    });
    expect(b.statusCode).toBe(201);
    const updateA = await api("PATCH", `/api/tasks/${aId}`, {
      headers: { "if-match": '"rev-1"' },
      payload: { title: "Sync task A v2" },
    });
    expect(updateA.statusCode).toBe(200);

    const incremental = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token1),
    });
    expect(incremental.statusCode).toBe(207);
    expect(incremental.body).toContain(`/caldav/calendars/inbox/${aId}.ics`);
    expect(incremental.body).toContain(`/caldav/calendars/inbox/${bId}.ics`);
    const token2 = syncTokenOf(incremental.body);
    expect(token2).not.toBe(token1);

    // Nothing changed since token2 → only the new token comes back.
    const quiet = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token2),
    });
    expect(quiet.statusCode).toBe(207);
    expect(quiet.body).not.toContain("<d:response>");

    // A tag change changes the VTODO representation, so it must be journaled.
    const tag = await api("POST", "/api/tags", {
      payload: { name: "SyncTag" },
    });
    expect(tag.statusCode).toBe(201);
    const tagId = (tag.json() as { id: string }).id;
    const attach = await api("PUT", `/api/tasks/${aId}/tags`, {
      payload: { tagIds: [tagId] },
    });
    expect(attach.statusCode).toBe(200);
    const tagged = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token2),
    });
    expect(tagged.statusCode).toBe(207);
    expect(tagged.body).toContain(`/caldav/calendars/inbox/${aId}.ics`);
    const token3 = syncTokenOf(tagged.body);

    // Renaming the tag changes CATEGORIES in the resource; it must journal
    // every linked task, not just the tag row.
    const rename = await api("PATCH", `/api/tags/${tagId}`, {
      headers: { "if-match": '"rev-1"' },
      payload: { name: "SyncTagRenamed" },
    });
    expect(rename.statusCode).toBe(200);
    const renamed = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token3),
    });
    expect(renamed.statusCode).toBe(207);
    expect(renamed.body).toContain(`/caldav/calendars/inbox/${aId}.ics`);
    const token4 = syncTokenOf(renamed.body);

    const del = await dav("DELETE", `/calendars/inbox/${bId}.ics`);
    expect(del.statusCode).toBe(204);
    const deleted = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token4),
    });
    expect(deleted.statusCode).toBe(207);
    expect(deleted.body).toContain(`/caldav/calendars/inbox/${bId}.ics`);
    expect(deleted.body).toContain("HTTP/1.1 404 Not Found");
    expect(deleted.body).not.toContain(`/caldav/calendars/inbox/${aId}.ics`);
  });

  it("rejects malformed and unknown sync tokens with valid-sync-token", async () => {
    const malformed = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody("not-a-token"),
    });
    expect(malformed.statusCode).toBe(403);
    expect(malformed.body).toContain("valid-sync-token");

    const wrongEpoch = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody("urn:morrow:sync:999:1"),
    });
    expect(wrongEpoch.statusCode).toBe(403);
    expect(wrongEpoch.body).toContain("valid-sync-token");

    const unsupportedLevel = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody("", "2"),
    });
    expect(unsupportedLevel.statusCode).toBe(403);
    expect(unsupportedLevel.body).toContain("supported-sync-level");
  });

  it("turns a tombstone back into an update when a delete is undone", async () => {
    const id = newId();
    const create = await api("POST", "/api/tasks", {
      payload: { id, title: "Sync undo task" },
    });
    expect(create.statusCode).toBe(201);
    const initial = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(""),
    });
    const token = syncTokenOf(initial.body);

    const del = await dav("DELETE", `/calendars/inbox/${id}.ics`);
    expect(del.statusCode).toBe(204);
    const tombstone = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token),
    });
    expect(tombstone.body).toContain("HTTP/1.1 404 Not Found");
    const tombstoneToken = syncTokenOf(tombstone.body);

    // Simulate the undo path restoring the soft-deleted row.
    const now = new Date().toISOString();
    getDb()
      .prepare(
        `UPDATE tasks SET deleted_at = NULL, rev = rev + 1, updated_at = ?
          WHERE id = ?`,
      )
      .run(now, id);

    const restored = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(tombstoneToken),
    });
    expect(restored.statusCode).toBe(207);
    expect(restored.body).toContain(`/caldav/calendars/inbox/${id}.ics`);
    expect(restored.body).not.toContain("HTTP/1.1 404 Not Found");
  });

  it("accepts a still-current legacy three-part token for morrow", async () => {
    const initial = await dav("REPORT", "/calendars/morrow/", {
      body: syncBody(""),
    });
    const current = syncTokenOf(initial.body);
    const match = /^urn:morrow:sync:(\d+):morrow:(\d+)$/.exec(current);
    expect(match).not.toBeNull();
    const legacy = `urn:morrow:sync:${match![1]}:${match![2]}`;

    const id = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: { id, title: "Legacy token task" },
        })
      ).statusCode,
    ).toBe(201);
    const delta = await dav("REPORT", "/calendars/morrow/", {
      body: syncBody(legacy),
    });
    expect(delta.statusCode).toBe(207);
    expect(delta.body).toContain(`/caldav/calendars/morrow/${id}.ics`);
  });

  it("invalidates issued tokens after a restore epoch bump", async () => {
    const initial = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(""),
    });
    const token = syncTokenOf(initial.body);
    expect(token).not.toBe("");
    const ctagBefore = ctagOf(
      (
        await dav("PROPFIND", "/calendars/inbox/", {
          body: PROPFIND_BODY,
          headers: { depth: "0" },
        })
      ).body,
    );
    expect(ctagBefore).toMatch(/^ctag-\d+-\d+$/);

    invalidateCalDavSync(getDb());

    const ctagAfter = ctagOf(
      (
        await dav("PROPFIND", "/calendars/inbox/", {
          body: PROPFIND_BODY,
          headers: { depth: "0" },
        })
      ).body,
    );
    expect(ctagAfter).not.toBe(ctagBefore);

    const afterRestore = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token),
    });
    expect(afterRestore.statusCode).toBe(403);
    expect(afterRestore.body).toContain("valid-sync-token");
  });

  it("returns an error instead of a fresh token when the journal read fails", async () => {
    // Seed one journal row before cutting the token so the token's boundary
    // stays inside the retained window even if earlier tests left the
    // AUTOINCREMENT sequence above the current row count.
    const seedId = newId();
    const seeded = await api("POST", "/api/tasks", {
      payload: { id: seedId, title: "Sync failure seed" },
    });
    expect(seeded.statusCode).toBe(201);
    const initial = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(""),
    });
    expect(initial.statusCode).toBe(207);
    const token = syncTokenOf(initial.body);
    expect(token).not.toBe("");

    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Sync failure sentinel" },
    });
    expect(created.statusCode).toBe(201);

    getDb().exec(
      "ALTER TABLE caldav_changes RENAME TO caldav_changes_unavailable",
    );
    try {
      const delta = await dav("REPORT", "/calendars/inbox/", {
        body: syncBody(token),
      });
      expect(delta.statusCode).toBeGreaterThanOrEqual(500);
      expect(delta.body).not.toContain("<d:sync-token>");

      const full = await dav("REPORT", "/calendars/inbox/", {
        body: syncBody(""),
      });
      expect(full.statusCode).toBeGreaterThanOrEqual(500);
      expect(full.body).not.toContain("<d:sync-token>");
    } finally {
      getDb().exec(
        "ALTER TABLE caldav_changes_unavailable RENAME TO caldav_changes",
      );
    }

    const recovered = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token),
    });
    expect(recovered.statusCode).toBe(207);
    expect(recovered.body).toContain(`/caldav/calendars/inbox/${id}.ics`);
    expect(syncTokenOf(recovered.body)).not.toBe("");
  });
});

describe("CalDAV PROPFIND/REPORT", () => {
  it("returns resource getetag/getcontenttype/resourcetype", async () => {
    const href = "propfind-resource.ics";
    const put = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("propfind-resource@example.test", "Propfind resource"),
    });
    expect(put.statusCode).toBe(201);
    const res = await dav("PROPFIND", `/calendars/inbox/${href}`, {
      body: PROPFIND_BODY,
      headers: { depth: "0" },
    });
    expect(res.statusCode).toBe(207);
    expect(res.body).toContain("/caldav/calendars/inbox/propfind-resource.ics");
    expect(res.body).toContain("<d:getetag>");
    expect(res.body).toContain("<d:getcontenttype>text/calendar");
    expect(res.body).toContain("<d:resourcetype/>");
  });

  it("calendar-multiget returns only requested hrefs and 404 entries", async () => {
    const a = "multi-a.ics";
    const b = "multi-b.ics";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${a}`, {
          body: vtodo("multi-a@example.test", "Multi A"),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", `/calendars/inbox/${b}`, {
          body: vtodo("multi-b@example.test", "Multi B"),
        })
      ).statusCode,
    ).toBe(201);

    const report = await dav("REPORT", "/calendars/inbox/", {
      body: [
        '<?xml version="1.0"?>',
        '<cal:calendar-multiget xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">',
        "<d:prop><d:getetag/><cal:calendar-data/></d:prop>",
        `<d:href>/caldav/calendars/inbox/${a}</d:href>`,
        "<d:href>/caldav/calendars/inbox/multi-missing.ics</d:href>",
        "</cal:calendar-multiget>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });
    expect(report.statusCode).toBe(207);
    expect(report.body).toContain("/caldav/calendars/inbox/multi-a.ics");
    expect(report.body).toContain("SUMMARY:Multi A");
    expect(report.body).toContain("/caldav/calendars/inbox/multi-missing.ics");
    expect(report.body).toContain("HTTP/1.1 404 Not Found");
    expect(report.body).not.toContain("/caldav/calendars/inbox/multi-b.ics");
    expect(report.body).not.toContain("SUMMARY:Multi B");
  });

  it("calendar-query VCALENDAR/VTODO returns VTODO data", async () => {
    const report = await dav("REPORT", "/calendars/inbox/", {
      body: [
        '<?xml version="1.0"?>',
        '<cal:calendar-query xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">',
        "<d:prop><d:getetag/><cal:calendar-data/></d:prop>",
        '<cal:filter><cal:comp-filter name="VCALENDAR"><cal:comp-filter name="VTODO"/></cal:comp-filter></cal:filter>',
        "</cal:calendar-query>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });
    expect(report.statusCode).toBe(207);
    expect(report.body).toContain("BEGIN:VTODO");
    expect(report.body).toContain("SUMMARY:Multi A");
    expect(report.body).not.toContain("BEGIN:VEVENT");
  });

  it("rejects unsupported filters/components with an explicit precondition", async () => {
    // time-range is now supported (see the time-range suite below); the
    // remaining unsupported filters still get the supported-filter
    // precondition.
    const propFilter = await dav("REPORT", "/calendars/inbox/", {
      body: [
        '<cal:calendar-query xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">',
        '<cal:filter><cal:comp-filter name="VCALENDAR"><cal:comp-filter name="VTODO"><cal:prop-filter name="SUMMARY"/></cal:comp-filter></cal:comp-filter></cal:filter>',
        "</cal:calendar-query>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });
    expect(propFilter.statusCode).toBe(403);
    expect(propFilter.body).toContain("supported-filter");

    const eventQuery = await dav("REPORT", "/calendars/inbox/", {
      body: [
        '<cal:calendar-query xmlns:cal="urn:ietf:params:xml:ns:caldav">',
        '<cal:filter><cal:comp-filter name="VCALENDAR"><cal:comp-filter name="VEVENT"/></cal:comp-filter></cal:filter>',
        "</cal:calendar-query>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });
    expect(eventQuery.statusCode).toBe(403);
    expect(eventQuery.body).toContain("supported-calendar-component");
  });

  it("changes getctag after a task update", async () => {
    const href = "ctag.ics";
    const put = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("ctag@example.test", "Ctag v1"),
    });
    expect(put.statusCode).toBe(201);
    const before = await dav("PROPFIND", "/calendars/inbox/", {
      body: PROPFIND_BODY,
      headers: { depth: "0" },
    });
    const ctag1 = ctagOf(before.body);
    expect(ctag1).not.toBe("");
    expect(ctag1).not.toBe("morrow");

    const update = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("ctag@example.test", "Ctag v2"),
      headers: { "if-match": String(put.headers["etag"]) },
    });
    expect(update.statusCode).toBe(204);
    const after = await dav("PROPFIND", "/calendars/inbox/", {
      body: PROPFIND_BODY,
      headers: { depth: "0" },
    });
    expect(ctagOf(after.body)).not.toBe(ctag1);
  });
});

describe("calendar feeds stay separate", () => {
  it("serves a VTODO feed at /api/tasks.ics", async () => {
    const feed = await app.inject({
      method: "GET",
      url: `/api/tasks.ics?token=${encodeURIComponent(caldavToken)}`,
    });
    expect(feed.statusCode).toBe(200);
    expect(feed.headers["content-type"]).toContain("text/calendar");
    expect(feed.body).toContain("BEGIN:VTODO");
    expect(feed.body).toContain("SUMMARY:Client chosen task v2");
    expect(feed.body).not.toContain("BEGIN:VEVENT");
  });

  it("keeps the existing VEVENT feed unchanged and event-shaped", async () => {
    const feed = await app.inject({
      method: "GET",
      url: `/api/calendar.ics?token=${encodeURIComponent(caldavToken)}`,
    });
    expect(feed.statusCode).toBe(200);
    expect(feed.body).toContain("METHOD:PUBLISH");
    expect(feed.body).toContain("BEGIN:VEVENT");
    expect(feed.body).toContain("DTEND");
    expect(feed.body).not.toContain("BEGIN:VTODO");
  });
});

describe("CalDAV collection management", () => {
  it("creates and updates a list collection with MKCALENDAR/PROPPATCH", async () => {
    const key = "caldav-created-list";
    const mk = await dav("MKCALENDAR", `/calendars/${key}/`, {
      body: [
        '<d:mkcalendar xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/">',
        "<d:set><d:prop>",
        "<d:displayname>CalDAV Created</d:displayname>",
        "<ical:calendar-color>#ff8800</ical:calendar-color>",
        "</d:prop></d:set>",
        "</d:mkcalendar>",
      ].join(""),
    });
    expect(mk.statusCode).toBe(201);

    const lists = await api("GET", "/api/lists");
    const created = (
      lists.json() as {
        lists: Array<{ id: string; name: string; caldav_slug?: string | null }>;
      }
    ).lists.find((row) => row.name === "CalDAV Created");
    expect(created).toBeTruthy();
    // ADR-03: the URL segment is a slug beside a UUID id, not the id itself.
    expect(created!.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(created!.caldav_slug).toBe(key);

    const home = await dav("PROPFIND", "/calendars/", {
      headers: { depth: "1" },
    });
    expect(home.body).toContain(`/caldav/calendars/${key}/`);
    expect(home.body).toContain("CalDAV Created");
    expect(home.body).toContain("#ff8800");

    const duplicate = await dav("MKCALENDAR", `/calendars/${key}/`);
    expect(duplicate.statusCode).toBe(405);

    const proppatch = await dav("PROPPATCH", `/calendars/${key}/`, {
      body: [
        '<d:propertyupdate xmlns:d="DAV:" xmlns:ical="http://apple.com/ns/ical/">',
        "<d:set><d:prop>",
        "<d:displayname>CalDAV Renamed</d:displayname>",
        "<ical:calendar-color>#112233</ical:calendar-color>",
        "</d:prop></d:set>",
        "</d:propertyupdate>",
      ].join(""),
    });
    expect(proppatch.statusCode).toBe(207);
    const renamed = await dav("PROPFIND", `/calendars/${key}/`, {
      headers: { depth: "0" },
    });
    expect(renamed.body).toContain("CalDAV Renamed");
    expect(renamed.body).toContain("#112233");
  });

  it("syncs and advances ctag for a slug-named MKCALENDAR collection", async () => {
    const key = "slug-sync-collection";
    const mk = await dav("MKCALENDAR", `/calendars/${key}/`, {
      body: [
        '<d:mkcalendar xmlns:d="DAV:">',
        "<d:set><d:prop><d:displayname>Slug Sync</d:displayname></d:prop></d:set>",
        "</d:mkcalendar>",
      ].join(""),
    });
    expect(mk.statusCode).toBe(201);

    const uid = "slug-sync@example.test";
    const href = "slug-sync.ics";
    const put = await dav("PUT", `/calendars/${key}/${href}`, {
      body: vtodo(uid, "Slug sync v1"),
    });
    expect(put.statusCode).toBe(201);

    const initial = await dav("REPORT", `/calendars/${key}/`, {
      body: syncBody(""),
    });
    expect(initial.statusCode).toBe(207);
    const token = syncTokenOf(initial.body);
    expect(token).toMatch(/^urn:morrow:sync:\d+:[A-Za-z0-9_-]+:\d+$/);

    const before = await dav("PROPFIND", `/calendars/${key}/`, {
      body: PROPFIND_BODY,
      headers: { depth: "0" },
    });
    const ctag1 = ctagOf(before.body);

    const update = await dav("PUT", `/calendars/${key}/${href}`, {
      body: vtodo(uid, "Slug sync v2"),
      headers: { "if-match": String(put.headers["etag"]) },
    });
    expect(update.statusCode).toBe(204);

    const delta = await dav("REPORT", `/calendars/${key}/`, {
      body: syncBody(token),
    });
    expect(delta.statusCode).toBe(207);
    expect(delta.body).toContain(`/caldav/calendars/${key}/${href}`);

    const after = await dav("PROPFIND", `/calendars/${key}/`, {
      body: PROPFIND_BODY,
      headers: { depth: "0" },
    });
    expect(ctagOf(after.body)).not.toBe(ctag1);
  });

  it("keeps shared and personal CalDAV slugs on distinct hrefs", async () => {
    const key = "work";
    const ownerMk = await dav("MKCALENDAR", `/calendars/${key}/`, {
      body: [
        '<d:mkcalendar xmlns:d="DAV:">',
        "<d:set><d:prop><d:displayname>Owner shared work</d:displayname></d:prop></d:set>",
        "</d:mkcalendar>",
      ].join(""),
    });
    expect(ownerMk.statusCode).toBe(201);
    const ownerList = getDb()
      .prepare(
        "SELECT id FROM lists WHERE caldav_slug = ? AND name = 'Owner shared work' AND deleted_at IS NULL",
      )
      .get(key) as { id: string } | undefined;
    expect(ownerList).toBeDefined();

    const stepUp = await api("POST", "/api/auth/password", {
      payload: { password: PASSWORD },
    });
    expect(stepUp.statusCode).toBe(200);
    const memberPassword = "member-shared-slug-password-01";
    const createdUser = await api("POST", "/api/users", {
      payload: {
        username: "caldav-shared-slug-member",
        password: memberPassword,
        timezone: "UTC",
      },
    });
    expect(createdUser.statusCode).toBe(201);
    const memberId = (createdUser.json() as { user: { id: string } }).user.id;
    const login = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: {
        username: "caldav-shared-slug-member",
        password: memberPassword,
      },
    });
    expect(login.statusCode).toBe(200);
    const memberCookie = cookieOf(login);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/auth/password",
          headers: { cookie: memberCookie },
          payload: { password: memberPassword },
        })
      ).statusCode,
    ).toBe(200);
    const memberTokenRes = await api("POST", "/api/capture/tokens", {
      cookie: memberCookie,
      payload: { name: "Member shared slug CalDAV", kind: "caldav" },
    });
    expect(memberTokenRes.statusCode).toBe(201);
    const memberToken = (memberTokenRes.json() as { token: string }).token;

    // ADR-03 scopes the slug per user, so the member may create `work` even
    // though the owner already has that collection key.
    const memberMk = await dav("MKCALENDAR", `/calendars/${key}/`, {
      token: memberToken,
      body: [
        '<d:mkcalendar xmlns:d="DAV:">',
        "<d:set><d:prop><d:displayname>Member work</d:displayname></d:prop></d:set>",
        "</d:mkcalendar>",
      ].join(""),
    });
    expect(memberMk.statusCode).toBe(201);

    const share = await api("POST", `/api/lists/${ownerList!.id}/share`, {
      payload: { username: "caldav-shared-slug-member" },
    });
    expect(share.statusCode).toBe(201);

    expect(
      (
        await dav("PUT", `/calendars/${key}/owner-work.ics`, {
          body: vtodo("shared-slug-owner@example.test", "Owner work task"),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", `/calendars/${key}/member-work.ics`, {
          token: memberToken,
          body: vtodo("shared-slug-member@example.test", "Member work task"),
        })
      ).statusCode,
    ).toBe(201);

    const memberList = getDb()
      .prepare(
        "SELECT id FROM lists WHERE user_id = ? AND caldav_slug = ? AND deleted_at IS NULL",
      )
      .get(memberId, key) as { id: string } | undefined;
    expect(memberList).toBeDefined();
    expect(memberList!.id).not.toBe(ownerList!.id);
    const memberTask = getDb()
      .prepare("SELECT list_id FROM tasks WHERE ical_uid = ?")
      .get("shared-slug-member@example.test") as { list_id: string };
    expect(memberTask.list_id).toBe(memberList!.id);
    const ownerTask = getDb()
      .prepare("SELECT list_id FROM tasks WHERE ical_uid = ?")
      .get("shared-slug-owner@example.test") as { list_id: string };
    expect(ownerTask.list_id).toBe(ownerList!.id);

    // Discovery advertises the member's own `/work/` once and the owner's
    // shared collection by UUID, not by the colliding owner slug.
    const home = await dav("PROPFIND", "/calendars/", {
      token: memberToken,
      headers: { depth: "1" },
    });
    expect(home.statusCode).toBe(207);
    expect(home.body).toContain(`/caldav/calendars/${ownerList!.id}/`);
    expect(home.body).toContain("/caldav/calendars/work/");
    expect(home.body).toContain("Owner shared work");
    expect(home.body).toContain("Member work");
    expect(
      home.body.match(
        /<d:href>\/caldav\/calendars\/work\/<\/d:href>/g,
      )?.length,
    ).toBe(1);

    // The member's `/work/` still resolves to their own list.
    const own = await dav("PROPFIND", "/calendars/work/", {
      token: memberToken,
      headers: { depth: "1" },
    });
    expect(own.statusCode).toBe(207);
    expect(own.body).toContain("/caldav/calendars/work/member-work.ics");
    expect(own.body).not.toContain("owner-work.ics");
    expect(
      (
        await dav("GET", "/calendars/work/member-work.ics", {
          token: memberToken,
        })
      ).body,
    ).toContain("Member work task");

    // The shared collection responds on its UUID and stays scoped to the
    // owner's list.
    const shared = await dav("PROPFIND", `/calendars/${ownerList!.id}/`, {
      token: memberToken,
      headers: { depth: "1" },
    });
    expect(shared.statusCode).toBe(207);
    expect(shared.body).toContain(
      `/caldav/calendars/${ownerList!.id}/owner-work.ics`,
    );
    expect(shared.body).not.toContain(
      `/caldav/calendars/work/owner-work.ics`,
    );
    const sharedGet = await dav(
      "GET",
      `/calendars/${ownerList!.id}/owner-work.ics`,
      { token: memberToken },
    );
    expect(sharedGet.statusCode).toBe(200);
    expect(sharedGet.body).toContain("Owner work task");
    expect(
      (
        await dav(
          "GET",
          `/calendars/${ownerList!.id}/member-work.ics`,
          { token: memberToken },
        )
      ).statusCode,
    ).toBe(404);
  });

  it("deletes a collection and moves its tasks to Inbox", async () => {
    const list = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Delete via CalDAV" },
    });
    const listId = (list.json() as { id: string }).id;
    const taskId = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: { id: taskId, title: "Survives collection delete", listId },
        })
      ).statusCode,
    ).toBe(201);

    const del = await dav("DELETE", `/calendars/${listId}/`);
    expect(del.statusCode).toBe(204);
    const gone = await dav("PROPFIND", `/calendars/${listId}/`, {
      headers: { depth: "0" },
    });
    expect(gone.statusCode).toBe(404);

    const stored = getDb()
      .prepare("SELECT list_id, deleted_at FROM tasks WHERE id = ?")
      .get(taskId) as { list_id: string | null; deleted_at: string | null };
    expect(stored.list_id).toBeNull();
    expect(stored.deleted_at).toBeNull();
    const inbox = await dav("GET", `/calendars/inbox/${taskId}.ics`);
    expect(inbox.statusCode).toBe(200);

    // The collection delete is activity-backed, so the normal undo path can
    // restore the list and its task membership.
    const activity = await api("GET", "/api/activity?cursor=0&limit=500");
    const rows = (activity.json() as {
      activities: Array<{ seq: number; action: string; entityId: string }>;
    }).activities;
    const seq = rows
      .filter(
        (row) => row.action === "list.delete" && row.entityId === listId,
      )
      .sort((a, b) => b.seq - a.seq)[0]?.seq;
    expect(seq).toBeDefined();
    const undo = await api("POST", `/api/activity/${seq}/undo`);
    expect(undo.statusCode, undo.body).toBe(200);
    const restored = getDb()
      .prepare("SELECT list_id FROM tasks WHERE id = ?")
      .get(taskId) as { list_id: string | null };
    expect(restored.list_id).toBe(listId);
  });

  it("refuses collection DELETE when a member task would collide in the Inbox", async () => {
    const list = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Collision via CalDAV" },
    });
    const listId = (list.json() as { id: string }).id;
    const uid = "collection-delete-collision@example.test";
    const href = "collection-delete-collision.ics";
    expect(
      (
        await dav("PUT", `/calendars/${listId}/${href}`, {
          body: vtodo(uid, "List copy"),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", `/calendars/inbox/${href}`, {
          body: vtodo(uid, "Inbox copy"),
        })
      ).statusCode,
    ).toBe(201);

    const deleted = await dav("DELETE", `/calendars/${listId}/`);
    expect(deleted.statusCode).toBe(409);
    expect(deleted.body).toContain("no-uid-conflict");

    // The failed delete changes nothing: the collection and membership stay.
    expect(
      (await dav("PROPFIND", `/calendars/${listId}/`, {
        headers: { depth: "1" },
      })).statusCode,
    ).toBe(207);
    const stored = getDb()
      .prepare("SELECT list_id FROM tasks WHERE ical_uid = ? AND list_id = ?")
      .get(uid, listId) as { list_id: string | null };
    expect(stored.list_id).toBe(listId);
  });

  it("moves a task between collections with MOVE and journals both sides", async () => {    const listA = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Move source" },
    });
    const listAId = (listA.json() as { id: string }).id;
    const listB = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Move target" },
    });
    const listBId = (listB.json() as { id: string }).id;
    const taskId = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: { id: taskId, title: "Move me", listId: listAId },
        })
      ).statusCode,
    ).toBe(201);

    const tokenA = syncTokenOf(
      (await dav("REPORT", `/calendars/${listAId}/`, { body: syncBody("") }))
        .body,
    );
    const tokenB = syncTokenOf(
      (await dav("REPORT", `/calendars/${listBId}/`, { body: syncBody("") }))
        .body,
    );

    const moved = await dav("MOVE", `/calendars/${listAId}/${taskId}.ics`, {
      headers: {
        destination: `/caldav/calendars/${listBId}/${taskId}-moved.ics`,
      },
    });
    expect(moved.statusCode).toBe(204);

    const oldSide = await dav("GET", `/calendars/${listAId}/${taskId}.ics`);
    expect(oldSide.statusCode).toBe(404);
    const newSide = await dav(
      "GET",
      `/calendars/${listBId}/${taskId}-moved.ics`,
    );
    expect(newSide.statusCode).toBe(200);
    const stored = getDb()
      .prepare("SELECT list_id, caldav_href FROM tasks WHERE id = ?")
      .get(taskId) as { list_id: string; caldav_href: string };
    expect(stored.list_id).toBe(listBId);
    expect(stored.caldav_href).toBe(`${taskId}-moved.ics`);

    const oldDelta = await dav("REPORT", `/calendars/${listAId}/`, {
      body: syncBody(tokenA),
    });
    expect(oldDelta.body).toContain(
      `/caldav/calendars/${listAId}/${taskId}.ics`,
    );
    expect(oldDelta.body).toContain("HTTP/1.1 404 Not Found");
    const newDelta = await dav("REPORT", `/calendars/${listBId}/`, {
      body: syncBody(tokenB),
    });
    expect(newDelta.body).toContain(
      `/caldav/calendars/${listBId}/${taskId}-moved.ics`,
    );
    expect(newDelta.body).not.toContain("HTTP/1.1 404 Not Found");

    const toInbox = await dav(
      "MOVE",
      `/calendars/${listBId}/${taskId}-moved.ics`,
      { headers: { destination: `/caldav/calendars/inbox/${taskId}-inbox.ics` } },
    );
    expect(toInbox.statusCode).toBe(204);
    const inboxSide = await dav(
      "GET",
      `/calendars/inbox/${taskId}-inbox.ics`,
    );
    expect(inboxSide.statusCode).toBe(200);
  });

  it("tombstones the old href on a same-collection rename", async () => {
    const list = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Rename collection" },
    });
    const listId = (list.json() as { id: string }).id;
    const taskId = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: { id: taskId, title: "Rename me", listId },
        })
      ).statusCode,
    ).toBe(201);
    const token = syncTokenOf(
      (await dav("REPORT", `/calendars/${listId}/`, { body: syncBody("") }))
        .body,
    );

    const renamed = await dav("MOVE", `/calendars/${listId}/${taskId}.ics`, {
      headers: {
        destination: `/caldav/calendars/${listId}/${taskId}-renamed.ics`,
      },
    });
    expect(renamed.statusCode).toBe(204);

    const delta = await dav("REPORT", `/calendars/${listId}/`, {
      body: syncBody(token),
    });
    expect(delta.statusCode).toBe(207);
    expect(delta.body).toContain(
      `/caldav/calendars/${listId}/${taskId}.ics`,
    );
    expect(delta.body).toContain("HTTP/1.1 404 Not Found");
    expect(delta.body).toContain(
      `/caldav/calendars/${listId}/${taskId}-renamed.ics`,
    );

    expect(
      (await dav("GET", `/calendars/${listId}/${taskId}.ics`)).statusCode,
    ).toBe(404);
    expect(
      (await dav("GET", `/calendars/${listId}/${taskId}-renamed.ics`))
        .statusCode,
    ).toBe(200);
  });

  it("does not journal exception resources on a same-collection rename", async () => {
    const list = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Rename with exceptions" },
    });
    const listId = (list.json() as { id: string }).id;
    const uid = "rename-exceptions@example.test";
    expect(
      (
        await dav("PUT", `/calendars/${listId}/rename-series.ics`, {
          body: vtodo(uid, "Rename series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", `/calendars/${listId}/rename-exception.ics`, {
          body: vtodo(uid, "Rename occurrence", [
            "RECURRENCE-ID:20260116T090000Z",
            "DUE:20260116T113000Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const token = syncTokenOf(
      (await dav("REPORT", `/calendars/${listId}/`, { body: syncBody("") }))
        .body,
    );

    expect(
      (
        await dav("MOVE", `/calendars/${listId}/rename-series.ics`, {
          headers: {
            destination: `/caldav/calendars/${listId}/rename-series-v2.ics`,
          },
        })
      ).statusCode,
    ).toBe(204);
    const delta = await dav("REPORT", `/calendars/${listId}/`, {
      body: syncBody(token),
    });
    expect(delta.statusCode).toBe(207);
    expect(delta.body).toContain(
      `/caldav/calendars/${listId}/rename-series.ics`,
    );
    expect(delta.body).toContain(
      `/caldav/calendars/${listId}/rename-series-v2.ics`,
    );
    expect(delta.body).not.toContain(
      `/caldav/calendars/${listId}/rename-exception.ics`,
    );
  });

  it("enforces MOVE preconditions, occupancy, UID conflicts, and protected targets", async () => {
    const listA = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "MOVE edge A" },
    });
    const listAId = (listA.json() as { id: string }).id;
    const listB = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "MOVE edge B" },
    });
    const listBId = (listB.json() as { id: string }).id;
    const uid = "move-conflict@example.test";
    expect(
      (
        await dav("PUT", `/calendars/${listAId}/a.ics`, {
          body: vtodo(uid, "MOVE edge A"),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", `/calendars/${listBId}/b.ics`, {
          body: vtodo(uid, "MOVE edge B"),
        })
      ).statusCode,
    ).toBe(201);

    const occupied = await dav("MOVE", `/calendars/${listAId}/a.ics`, {
      headers: { destination: `/caldav/calendars/${listBId}/b.ics` },
    });
    expect(occupied.statusCode).toBe(412);

    const uidConflictMove = await dav(
      "MOVE",
      `/calendars/${listAId}/a.ics`,
      {
        headers: {
          destination: `/caldav/calendars/${listBId}/other.ics`,
        },
      },
    );
    expect(uidConflictMove.statusCode).toBe(409);

    const legacyTarget = await dav("MOVE", `/calendars/${listAId}/a.ics`, {
      headers: {
        destination: `/caldav/calendars/morrow/legacy.ics`,
      },
    });
    expect(legacyTarget.statusCode).toBe(403);

    const stale = await dav("MOVE", `/calendars/${listAId}/a.ics`, {
      headers: {
        "if-match": '"not-the-current-etag"',
        destination: `/caldav/calendars/${listBId}/fresh.ics`,
      },
    });
    expect(stale.statusCode).toBe(412);
  });

  it("journals recurrence exceptions on both sides when the base series moves", async () => {
    const listA = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Move series source" },
    });
    const listAId = (listA.json() as { id: string }).id;
    const listB = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Move series target" },
    });
    const listBId = (listB.json() as { id: string }).id;

    const uid = "move-series@example.test";
    expect(
      (
        await dav("PUT", `/calendars/${listAId}/move-series.ics`, {
          body: vtodo(uid, "Moved series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", `/calendars/${listAId}/move-series-one.ics`, {
          body: vtodo(uid, "Moved occurrence", [
            "RECURRENCE-ID:20260115T090000Z",
            "DUE:20260115T113000Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);

    const tokenA = syncTokenOf(
      (await dav("REPORT", `/calendars/${listAId}/`, { body: syncBody("") }))
        .body,
    );
    const tokenB = syncTokenOf(
      (await dav("REPORT", `/calendars/${listBId}/`, { body: syncBody("") }))
        .body,
    );

    const moved = await dav("MOVE", `/calendars/${listAId}/move-series.ics`, {
      headers: {
        destination: `/caldav/calendars/${listBId}/move-series-moved.ics`,
      },
    });
    expect(moved.statusCode).toBe(204);

    const oldDelta = await dav("REPORT", `/calendars/${listAId}/`, {
      body: syncBody(tokenA),
    });
    expect(oldDelta.statusCode).toBe(207);
    expect(oldDelta.body).toContain(
      `/caldav/calendars/${listAId}/move-series.ics`,
    );
    expect(oldDelta.body).toContain(
      `/caldav/calendars/${listAId}/move-series-one.ics`,
    );
    expect(oldDelta.body).toContain("HTTP/1.1 404 Not Found");

    const newDelta = await dav("REPORT", `/calendars/${listBId}/`, {
      body: syncBody(tokenB),
    });
    expect(newDelta.statusCode).toBe(207);
    expect(newDelta.body).toContain(
      `/caldav/calendars/${listBId}/move-series-moved.ics`,
    );
    expect(newDelta.body).toContain(
      `/caldav/calendars/${listBId}/move-series-one.ics`,
    );
    expect(newDelta.body).not.toContain("HTTP/1.1 404 Not Found");

    const occurrence = await dav(
      "GET",
      `/calendars/${listBId}/move-series-one.ics`,
    );
    expect(occurrence.statusCode).toBe(200);
    expect(occurrence.body).toContain("RECURRENCE-ID:20260115T090000Z");
  });

  it("rejects MOVE of an exception and a destination owned by an exception", async () => {
    const list = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "MOVE exception guard" },
    });
    const listId = (list.json() as { id: string }).id;
    const uid = "move-exception@example.test";
    expect(
      (
        await dav("PUT", `/calendars/${listId}/exception-series.ics`, {
          body: vtodo(uid, "Exception series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", `/calendars/${listId}/exception-one.ics`, {
          body: vtodo(uid, "Exception occurrence", [
            "RECURRENCE-ID:20260115T090000Z",
            "DUE:20260115T113000Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", `/calendars/${listId}/ordinary.ics`, {
          body: vtodo("move-ordinary@example.test", "Ordinary task"),
        })
      ).statusCode,
    ).toBe(201);

    const exceptionMove = await dav(
      "MOVE",
      `/calendars/${listId}/exception-one.ics`,
      {
        headers: {
          destination: `/caldav/calendars/${listId}/exception-one-moved.ics`,
        },
      },
    );
    expect(exceptionMove.statusCode).toBe(409);
    expect(exceptionMove.body).toContain("recurrence-id-move");

    const shadow = await dav("MOVE", `/calendars/${listId}/ordinary.ics`, {
      headers: {
        destination: `/caldav/calendars/${listId}/exception-one.ics`,
      },
    });
    expect(shadow.statusCode).toBe(409);

    // Both original exception resources are untouched.
    expect(
      (
        await dav("GET", `/calendars/${listId}/exception-one.ics`)
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await dav("GET", `/calendars/${listId}/exception-series.ics`)
      ).statusCode,
    ).toBe(200);
  });

  it("rejects a MOVE whose exceptions would collide in the target collection", async () => {
    const source = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Exception collision source" },
    });
    const sourceId = (source.json() as { id: string }).id;
    const target = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Exception collision target" },
    });
    const targetId = (target.json() as { id: string }).id;
    const exceptionHref = "shared-exception-href.ics";

    const seedSeries = async (
      listId: string,
      uid: string,
      baseHref: string,
    ): Promise<void> => {
      expect(
        (
          await dav("PUT", `/calendars/${listId}/${baseHref}`, {
            body: vtodo(uid, "Series", [
              "DTSTART:20260115T090000Z",
              "DUE:20260115T093000Z",
              "RRULE:FREQ=DAILY;COUNT=3",
            ]),
          })
        ).statusCode,
      ).toBe(201);
      expect(
        (
          await dav("PUT", `/calendars/${listId}/${exceptionHref}`, {
            body: vtodo(uid, "Occurrence", [
              "RECURRENCE-ID:20260115T090000Z",
              "DUE:20260115T113000Z",
            ]),
          })
        ).statusCode,
      ).toBe(201);
    };
    await seedSeries(sourceId, "collision-a@example.test", "series-a.ics");
    await seedSeries(targetId, "collision-b@example.test", "series-b.ics");

    const move = await dav("MOVE", `/calendars/${sourceId}/series-a.ics`, {
      headers: {
        destination: `/caldav/calendars/${targetId}/series-a-moved.ics`,
      },
    });
    expect(move.statusCode).toBe(409);
    expect(move.body).toContain("no-uid-conflict");
    expect(
      (
        getDb()
          .prepare("SELECT list_id FROM tasks WHERE ical_uid = ?")
          .get("collision-a@example.test") as { list_id: string | null }
      ).list_id,
    ).toBe(sourceId);
    expect(
      (
        await dav(
          "GET",
          `/calendars/${sourceId}/${exceptionHref}`,
        )
      ).statusCode,
    ).toBe(200);
  });

  it("only lets the task owner move a shared-list task", async () => {
    const stepUp = await api("POST", "/api/auth/password", {
      payload: { password: PASSWORD },
    });
    expect(stepUp.statusCode).toBe(200);
    const memberPassword = "member-move-password-01";
    const createdUser = await api("POST", "/api/users", {
      payload: {
        username: "caldav-move-member",
        password: memberPassword,
        timezone: "UTC",
      },
    });
    expect(createdUser.statusCode).toBe(201);
    const login = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: { username: "caldav-move-member", password: memberPassword },
    });
    expect(login.statusCode).toBe(200);
    const memberCookie = cookieOf(login);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/auth/password",
          headers: { cookie: memberCookie },
          payload: { password: memberPassword },
        })
      ).statusCode,
    ).toBe(200);

    const list = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Shared MOVE list" },
    });
    const listId = (list.json() as { id: string }).id;
    expect(
      (
        await api("POST", `/api/lists/${listId}/share`, {
          payload: { username: "caldav-move-member" },
        })
      ).statusCode,
    ).toBe(201);

    const ownerTaskId = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: {
            id: ownerTaskId,
            title: "Owner task cannot be moved by member",
            listId,
          },
        })
      ).statusCode,
    ).toBe(201);

    const memberTokenRes = await api("POST", "/api/capture/tokens", {
      cookie: memberCookie,
      payload: { name: "Member MOVE CalDAV", kind: "caldav" },
    });
    expect(memberTokenRes.statusCode).toBe(201);
    const memberToken = (memberTokenRes.json() as { token: string }).token;

    const denied = await dav(
      "MOVE",
      `/calendars/${listId}/${ownerTaskId}.ics`,
      {
        token: memberToken,
        headers: {
          destination: `/caldav/calendars/inbox/${ownerTaskId}.ics`,
        },
      },
    );
    expect(denied.statusCode).toBe(403);
    expect(denied.body).toContain("task_owner_required");
    expect(
      (
        await dav("GET", `/calendars/${listId}/${ownerTaskId}.ics`, {
          token: memberToken,
        })
      ).statusCode,
    ).toBe(200);

    // A member's own task in the same shared list may still move to Inbox,
    // where it lands in the member's own Inbox.
    const memberTaskId = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          cookie: memberCookie,
          payload: {
            id: memberTaskId,
            title: "Member-owned task",
            listId,
          },
        })
      ).statusCode,
    ).toBe(201);
    const allowed = await dav(
      "MOVE",
      `/calendars/${listId}/${memberTaskId}.ics`,
      {
        token: memberToken,
        headers: {
          destination: `/caldav/calendars/inbox/${memberTaskId}.ics`,
        },
      },
    );
    expect(allowed.statusCode).toBe(204);
    const stored = getDb()
      .prepare("SELECT user_id, list_id FROM tasks WHERE id = ?")
      .get(memberTaskId) as { user_id: string; list_id: string | null };
    expect(stored.list_id).toBeNull();
    expect(stored.user_id).not.toBe("");
  });
});

describe("CalDAV per-list collections and sharing", () => {
  it("discovers lists and scopes resources to their collection", async () => {
    const listA = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "CalDAV Work", color: "#3366ff" },
    });
    expect(listA.statusCode).toBe(201);
    const listAId = (listA.json() as { id: string }).id;
    const listB = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "CalDAV Errands" },
    });
    expect(listB.statusCode).toBe(201);
    const listBId = (listB.json() as { id: string }).id;

    const home = await dav("PROPFIND", "/calendars/", {
      headers: { depth: "1" },
    });
    expect(home.statusCode).toBe(207);
    expect(home.body).toContain("/caldav/calendars/inbox/");
    expect(home.body).toContain(`/caldav/calendars/${listAId}/`);
    expect(home.body).toContain("CalDAV Work");
    expect(home.body).toContain("ical:calendar-color");
    // The flat collection remains reachable for existing clients but is not
    // advertised in discovery, so new clients do not subscribe twice.
    expect(home.body).not.toContain("/caldav/calendars/morrow/");

    const aTaskId = newId();
    const bTaskId = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: { id: aTaskId, title: "Work task", listId: listAId },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: { id: bTaskId, title: "Errand task", listId: listBId },
        })
      ).statusCode,
    ).toBe(201);

    const query = () =>
      [
        '<?xml version="1.0"?>',
        '<cal:calendar-query xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">',
        "<d:prop><d:getetag/><cal:calendar-data/></d:prop>",
        '<cal:filter><cal:comp-filter name="VCALENDAR"><cal:comp-filter name="VTODO"/></cal:comp-filter></cal:filter>',
        "</cal:calendar-query>",
      ].join("");

    const report = await dav("REPORT", `/calendars/${listAId}/`, {
      body: query(),
    });
    expect(report.statusCode).toBe(207);
    expect(report.body).toContain(`/caldav/calendars/${listAId}/${aTaskId}.ics`);
    expect(report.body).not.toContain(bTaskId);

    const getA = await dav("GET", `/calendars/${listAId}/${aTaskId}.ics`);
    expect(getA.statusCode).toBe(200);
    const getWrongList = await dav(
      "GET",
      `/calendars/${listBId}/${aTaskId}.ics`,
    );
    expect(getWrongList.statusCode).toBe(404);

    // PUT into a list collection creates the task with that list id.
    const createdId = newId();
    const put = await dav("PUT", `/calendars/${listAId}/${createdId}.ics`, {
      body: vtodo(`${createdId}@morrow`, "Created inside list A"),
    });
    expect(put.statusCode).toBe(201);
    const stored = getDb()
      .prepare("SELECT list_id FROM tasks WHERE id = ?")
      .get(createdId) as { list_id: string | null };
    expect(stored.list_id).toBe(listAId);

    // UID uniqueness is per collection: the same UID may exist in two lists.
    const sharedUid = "cross-list-uid@example.test";
    const crossA = await dav("PUT", `/calendars/${listAId}/cross-a.ics`, {
      body: vtodo(sharedUid, "Cross-list A"),
    });
    expect(crossA.statusCode).toBe(201);
    const crossB = await dav("PUT", `/calendars/${listBId}/cross-b.ics`, {
      body: vtodo(sharedUid, "Cross-list B"),
    });
    expect(crossB.statusCode).toBe(201);
    expect(
      await dav("GET", `/calendars/${listAId}/cross-a.ics`),
    ).toHaveProperty("statusCode", 200);
    expect(
      await dav("GET", `/calendars/${listBId}/cross-b.ics`),
    ).toHaveProperty("statusCode", 200);

    // Inbox is its own virtual collection.
    const inboxTaskId = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: { id: inboxTaskId, title: "Inbox task" },
        })
      ).statusCode,
    ).toBe(201);
    const inbox = await dav("REPORT", "/calendars/inbox/", {
      body: query(),
    });
    expect(inbox.statusCode).toBe(207);
    expect(inbox.body).toContain(`/caldav/calendars/inbox/${inboxTaskId}.ics`);
    expect(inbox.body).not.toContain(aTaskId);

    const inboxInitial = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(""),
    });
    const inboxToken = syncTokenOf(inboxInitial.body);
    const inboxTask2 = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: { id: inboxTask2, title: "Second inbox task" },
        })
      ).statusCode,
    ).toBe(201);
    const inboxDelta = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(inboxToken),
    });
    expect(inboxDelta.statusCode).toBe(207);
    expect(inboxDelta.body).toContain(
      `/caldav/calendars/inbox/${inboxTask2}.ics`,
    );
    expect(inboxDelta.body).not.toContain(aTaskId);
  });

  it("syncs each list independently and rejects another list's token", async () => {
    const listA = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Sync list A" },
    });
    const listAId = (listA.json() as { id: string }).id;
    const listB = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Sync list B" },
    });
    const listBId = (listB.json() as { id: string }).id;

    const initialA = await dav("REPORT", `/calendars/${listAId}/`, {
      body: syncBody(""),
    });
    expect(initialA.statusCode).toBe(207);
    const tokenA = syncTokenOf(initialA.body);
    expect(tokenA).toContain(`:${listAId}:`);

    const initialB = await dav("REPORT", `/calendars/${listBId}/`, {
      body: syncBody(""),
    });
    const tokenB = syncTokenOf(initialB.body);

    const aTaskId = newId();
    const bTaskId = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: { id: aTaskId, title: "New A task", listId: listAId },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: { id: bTaskId, title: "New B task", listId: listBId },
        })
      ).statusCode,
    ).toBe(201);

    const deltaA = await dav("REPORT", `/calendars/${listAId}/`, {
      body: syncBody(tokenA),
    });
    expect(deltaA.body).toContain(`/caldav/calendars/${listAId}/${aTaskId}.ics`);
    expect(deltaA.body).not.toContain(bTaskId);

    const deltaB = await dav("REPORT", `/calendars/${listBId}/`, {
      body: syncBody(tokenB),
    });
    expect(deltaB.body).toContain(`/caldav/calendars/${listBId}/${bTaskId}.ics`);
    expect(deltaB.body).not.toContain(aTaskId);

    // A token is scoped to its collection; using A's token on B fails closed.
    const wrongCollection = await dav("REPORT", `/calendars/${listBId}/`, {
      body: syncBody(tokenA),
    });
    expect(wrongCollection.statusCode).toBe(403);
    expect(wrongCollection.body).toContain("valid-sync-token");

    // Moving a task through the REST API tombstones it in the old list and
    // reports an update in the new list.
    const movedId = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: { id: movedId, title: "Moving task", listId: listAId },
        })
      ).statusCode,
    ).toBe(201);
    const move = await api("PATCH", `/api/tasks/${movedId}`, {
      headers: { "if-match": '"rev-1"' },
      payload: { listId: listBId },
    });
    expect(move.statusCode).toBe(200);

    const oldList = await dav("REPORT", `/calendars/${listAId}/`, {
      body: syncBody(tokenA),
    });
    expect(oldList.body).toContain(`/caldav/calendars/${listAId}/${movedId}.ics`);
    expect(oldList.body).toContain("HTTP/1.1 404 Not Found");
    const newList = await dav("REPORT", `/calendars/${listBId}/`, {
      body: syncBody(tokenB),
    });
    expect(newList.body).toContain(`/caldav/calendars/${listBId}/${movedId}.ics`);
    expect(newList.body).not.toContain("HTTP/1.1 404 Not Found");
  });

  it("lets a member read and write a shared list collection", async () => {
    const stepUp = await api("POST", "/api/auth/password", {
      payload: { password: PASSWORD },
    });
    expect(stepUp.statusCode).toBe(200);
    const memberPassword = "member-caldav-password-01";
    const createdUser = await api("POST", "/api/users", {
      payload: {
        username: "caldav-member",
        password: memberPassword,
        timezone: "UTC",
      },
    });
    expect(createdUser.statusCode).toBe(201);
    const memberId = (createdUser.json() as { user: { id: string } }).user.id;
    const login = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: { username: "caldav-member", password: memberPassword },
    });
    expect(login.statusCode).toBe(200);
    const memberCookie = cookieOf(login);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/auth/password",
          headers: { cookie: memberCookie },
          payload: { password: memberPassword },
        })
      ).statusCode,
    ).toBe(200);

    const sharedList = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Shared CalDAV list" },
    });
    expect(sharedList.statusCode).toBe(201);
    const sharedListId = (sharedList.json() as { id: string }).id;
    const share = await api("POST", `/api/lists/${sharedListId}/share`, {
      payload: { username: "caldav-member" },
    });
    expect(share.statusCode).toBe(201);

    // Owner-created task on the shared list must be visible to the member.
    const ownerTaskId = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: {
            id: ownerTaskId,
            title: "Owner task on shared list",
            listId: sharedListId,
          },
        })
      ).statusCode,
    ).toBe(201);

    const memberTokenRes = await api("POST", "/api/capture/tokens", {
      cookie: memberCookie,
      payload: { name: "Member CalDAV", kind: "caldav" },
    });
    expect(memberTokenRes.statusCode).toBe(201);
    const memberToken = (memberTokenRes.json() as { token: string }).token;

    const memberHome = await dav("PROPFIND", "/calendars/", {
      token: memberToken,
      headers: { depth: "1" },
    });
    expect(memberHome.statusCode).toBe(207);
    expect(memberHome.body).toContain(`/caldav/calendars/${sharedListId}/`);
    expect(memberHome.body).toContain("Shared CalDAV list");

    const memberRename = await dav(
      "PROPPATCH",
      `/calendars/${sharedListId}/`,
      {
        token: memberToken,
        body: [
          '<d:propertyupdate xmlns:d="DAV:">',
          "<d:set><d:prop><d:displayname>Member rename</d:displayname></d:prop></d:set>",
          "</d:propertyupdate>",
        ].join(""),
      },
    );
    expect(memberRename.statusCode).toBe(403);
    const memberDelete = await dav(
      "DELETE",
      `/calendars/${sharedListId}/`,
      { token: memberToken },
    );
    expect(memberDelete.statusCode).toBe(403);

    const ownerTask = await dav(
      "GET",
      `/calendars/${sharedListId}/${ownerTaskId}.ics`,
      { token: memberToken },
    );
    expect(ownerTask.statusCode).toBe(200);
    expect(ownerTask.body).toContain("Owner task on shared list");

    // Member sync token must see changes made by the list owner.
    const memberInitial = await dav(
      "REPORT",
      `/calendars/${sharedListId}/`,
      { token: memberToken, body: syncBody("") },
    );
    expect(memberInitial.statusCode).toBe(207);
    const memberToken1 = syncTokenOf(memberInitial.body);
    const lateTaskId = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: {
            id: lateTaskId,
            title: "Owner task after member sync",
            listId: sharedListId,
          },
        })
      ).statusCode,
    ).toBe(201);
    const memberDelta = await dav(
      "REPORT",
      `/calendars/${sharedListId}/`,
      { token: memberToken, body: syncBody(memberToken1) },
    );
    expect(memberDelta.statusCode).toBe(207);
    expect(memberDelta.body).toContain(
      `/caldav/calendars/${sharedListId}/${lateTaskId}.ics`,
    );

    const ownerInitial = await dav(
      "REPORT",
      `/calendars/${sharedListId}/`,
      { body: syncBody("") },
    );
    const ownerToken = syncTokenOf(ownerInitial.body);

    const memberTaskId = newId();
    const memberPut = await dav(
      "PUT",
      `/calendars/${sharedListId}/${memberTaskId}.ics`,
      {
        token: memberToken,
        body: vtodo(`${memberTaskId}@morrow`, "Member task on shared list"),
      },
    );
    expect(memberPut.statusCode).toBe(201);
    const stored = getDb()
      .prepare("SELECT user_id, list_id FROM tasks WHERE id = ?")
      .get(memberTaskId) as { user_id: string; list_id: string | null };
    expect(stored.user_id).toBe(memberId);
    expect(stored.list_id).toBe(sharedListId);

    // The owner sees the member-created task in the same collection.
    const ownerRead = await dav(
      "GET",
      `/calendars/${sharedListId}/${memberTaskId}.ics`,
    );
    expect(ownerRead.statusCode).toBe(200);
    expect(ownerRead.body).toContain("Member task on shared list");

    // The owner's list sync must also see the member's journal row even
    // though that row carries the member's user_id.
    const ownerDelta = await dav(
      "REPORT",
      `/calendars/${sharedListId}/`,
      { body: syncBody(ownerToken) },
    );
    expect(ownerDelta.statusCode).toBe(207);
    expect(ownerDelta.body).toContain(
      `/caldav/calendars/${sharedListId}/${memberTaskId}.ics`,
    );

    // A private owner list stays invisible to the member.
    const privateList = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "Owner private CalDAV list" },
    });
    expect(privateList.statusCode).toBe(201);
    const privateListId = (privateList.json() as { id: string }).id;
    const denied = await dav("PROPFIND", `/calendars/${privateListId}/`, {
      token: memberToken,
      headers: { depth: "0" },
    });
    expect(denied.statusCode).toBe(404);

    // Unsharing removes the collection from the member's next request.
    const unshare = await api(
      "DELETE",
      `/api/lists/${sharedListId}/share/${memberId}`,
    );
    expect(unshare.statusCode).toBe(200);
    const deniedAfterUnshare = await dav(
      "PROPFIND",
      `/calendars/${sharedListId}/`,
      { token: memberToken, headers: { depth: "0" } },
    );
    expect(deniedAfterUnshare.statusCode).toBe(404);
  });
});

describe("CalDAV TZID/VTIMEZONE", () => {
  it("preserves a client TZID and emits a matching VTIMEZONE", async () => {
    const body = vtodo("tz-route@example.test", "Timezone route", [
      "DTSTART;TZID=Europe/Berlin:20260115T090000",
      "DUE;TZID=Europe/Berlin:20260115T103000",
      "RRULE:FREQ=DAILY;COUNT=2",
    ]);
    const put = await dav("PUT", "/calendars/inbox/tz-route.ics", { body });
    expect(put.statusCode).toBe(201);

    const row = getDb()
      .prepare(
        "SELECT timezone, due_at, dtstart_local FROM tasks WHERE ical_uid = ? AND deleted_at IS NULL",
      )
      .get("tz-route@example.test") as
      | { timezone: string; due_at: string; dtstart_local: string }
      | undefined;
    expect(row?.timezone).toBe("Europe/Berlin");
    expect(row?.due_at).toBe("2026-01-15T09:30:00.000Z");
    expect(row?.dtstart_local).toBe("2026-01-15T09:00:00");

    const get = await dav("GET", "/calendars/inbox/tz-route.ics");
    expect(get.statusCode).toBe(200);
    expect(get.body).toContain("BEGIN:VTIMEZONE");
    expect(get.body).toContain("TZID:Europe/Berlin");
    expect(get.body).toContain("DTSTART;TZID=Europe/Berlin:20260115T090000");
    expect(get.body).toContain("DUE;TZID=Europe/Berlin:20260115T103000");
    expect(get.body.indexOf("END:VTIMEZONE")).toBeLessThan(
      get.body.indexOf("BEGIN:VTODO"),
    );
    // The representation ETag covers the VTIMEZONE and TZID values.
    expect(get.headers["etag"]).toBe(put.headers["etag"]);
  });

  it("leaves UTC resources in the previous UTC shape", async () => {
    const body = vtodo("utc-route@example.test", "UTC route", [
      "DUE:20260115T103000Z",
    ]);
    const put = await dav("PUT", "/calendars/inbox/utc-route.ics", { body });
    expect(put.statusCode).toBe(201);
    const get = await dav("GET", "/calendars/inbox/utc-route.ics");
    expect(get.statusCode).toBe(200);
    expect(get.body).toContain("DUE:20260115T103000Z");
    expect(get.body).not.toContain("BEGIN:VTIMEZONE");
    expect(get.body).not.toContain("TZID=");
  });
});

describe("CalDAV recurrence exceptions", () => {
  it("stores, exposes, syncs, and deletes a per-occurrence override", async () => {
    const uid = "recur-exception@example.test";
    const seriesHref = "recur-exception-series.ics";
    const exceptionHref = "recur-exception-one.ics";
    const series = await dav("PUT", `/calendars/inbox/${seriesHref}`, {
      body: vtodo(uid, "Daily series", [
        "DTSTART:20260115T090000Z",
        "DUE:20260115T093000Z",
        "RRULE:FREQ=DAILY;COUNT=3",
      ]),
    });
    expect(series.statusCode).toBe(201);

    const token = syncTokenOf(
      (
        await dav("REPORT", "/calendars/inbox/", {
          body: syncBody(""),
        })
      ).body,
    );

    const exception = await dav(
      "PUT",
      `/calendars/inbox/${exceptionHref}`,
      {
        body: vtodo(uid, "Changed occurrence", [
          "RECURRENCE-ID:20260115T090000Z",
          "DUE:20260115T113000Z",
          "STATUS:COMPLETED",
          "COMPLETED:20260115T100000Z",
        ]),
      },
    );
    expect(exception.statusCode).toBe(201);
    // The base series and its override have different representations and must
    // never share an ETag (the cache keys on href for exceptions).
    expect(exception.headers["etag"]).not.toBe(series.headers["etag"]);

    const get = await dav(
      "GET",
      `/calendars/inbox/${exceptionHref}`,
    );
    expect(get.statusCode).toBe(200);
    expect(get.body).toContain(`UID:${uid}`);
    expect(get.body).toContain("RECURRENCE-ID:20260115T090000Z");
    expect(get.body).toContain("SUMMARY:Changed occurrence");
    expect(get.body).toContain("STATUS:COMPLETED");

    const listing = await dav("PROPFIND", "/calendars/inbox/", {
      headers: { depth: "1" },
    });
    expect(listing.body).toContain(
      `/caldav/calendars/inbox/${seriesHref}`,
    );
    expect(listing.body).toContain(
      `/caldav/calendars/inbox/${exceptionHref}`,
    );

    const delta = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token),
    });
    expect(delta.statusCode).toBe(207);
    expect(delta.body).toContain(
      `/caldav/calendars/inbox/${exceptionHref}`,
    );

    const deleted = await dav(
      "DELETE",
      `/calendars/inbox/${exceptionHref}`,
    );
    expect(deleted.statusCode).toBe(204);
    const tombstone = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(syncTokenOf(delta.body)),
    });
    expect(tombstone.body).toContain(
      `/caldav/calendars/inbox/${exceptionHref}`,
    );
    expect(tombstone.body).toContain("HTTP/1.1 404 Not Found");
  });

  it("round-trips EXDATE and reopens the occurrence when the line is removed", async () => {
    const uid = "exdate-roundtrip@example.test";
    const href = "exdate-roundtrip.ics";
    const base = (extra: string[]): string =>
      vtodo(uid, "EXDATE round-trip", [
        "DTSTART:20260115T090000Z",
        "DUE:20260115T093000Z",
        "RRULE:FREQ=DAILY;COUNT=3",
        ...extra,
      ]);

    expect(
      (
        await dav("PUT", `/calendars/inbox/${href}`, {
          body: base(["EXDATE:20260116T090000Z"]),
        })
      ).statusCode,
    ).toBe(201);
    const withExdate = await dav("GET", `/calendars/inbox/${href}`);
    expect(withExdate.statusCode).toBe(200);
    expect(withExdate.body.replace(/\r\n[ \t]/g, "")).toContain(
      "EXDATE:20260116T090000Z",
    );
    const exception = getDb()
      .prepare(
        `SELECT e.id, e.caldav_href FROM task_recurrence_exceptions e
           JOIN tasks t ON t.id = e.task_id
          WHERE t.ical_uid = ? AND e.deleted_at IS NULL`,
      )
      .get(uid) as { id: string; caldav_href: string } | undefined;
    expect(exception).toBeDefined();

    // A full-resource PUT replaces the EXDATE set: dropping the line reopens
    // the occurrence and tombstones the synthetic exception resource.
    expect(
      (
        await dav("PUT", `/calendars/inbox/${href}`, {
          body: base([]),
        })
      ).statusCode,
    ).toBe(204);
    const withoutExdate = await dav("GET", `/calendars/inbox/${href}`);
    expect(withoutExdate.body).not.toContain("EXDATE:");
    expect(
      (
        await dav("GET", `/calendars/inbox/${exception!.caldav_href}`)
      ).statusCode,
    ).toBe(404);
    expect(
      getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM task_recurrence_exceptions
            WHERE task_id = (SELECT id FROM tasks WHERE ical_uid = ?)
              AND deleted_at IS NULL`,
        )
        .get(uid),
    ).toEqual({ n: 0 });

    // Re-adding the EXDATE creates a live cancellation again.
    expect(
      (
        await dav("PUT", `/calendars/inbox/${href}`, {
          body: base(["EXDATE:20260116T090000Z"]),
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await dav("GET", `/calendars/inbox/${href}`)
      ).body.replace(/\r\n[ \t]/g, ""),
    ).toContain("EXDATE:20260116T090000Z");
  });

  it("undoes an exception create without deleting the base task", async () => {
    const uid = "exception-undo-create@example.test";
    const seriesHref = "exception-undo-create-series.ics";
    const exceptionHref = "exception-undo-create-override.ics";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${seriesHref}`, {
          body: vtodo(uid, "Exception undo series", [
            "DTSTART:20260201T090000Z",
            "DUE:20260201T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const taskId = taskIdForUid(uid);

    expect(
      (
        await dav("PUT", `/calendars/inbox/${exceptionHref}`, {
          body: vtodo(uid, "Moved occurrence", [
            "RECURRENCE-ID:20260202T090000Z",
            "DUE:20260202T113000Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(liveExceptionRows(taskId)).toHaveLength(1);

    const seq = latestActivitySeq(
      "task.recurrence_exception.upsert",
      taskId,
    );
    const undone = await api("POST", `/api/activity/${seq}/undo`);
    expect(undone.statusCode, undone.body).toBe(200);

    // The exception is gone; the base series is alive and unchanged in title.
    expect(liveExceptionRows(taskId)).toHaveLength(0);
    expect(
      (await dav("GET", `/calendars/inbox/${exceptionHref}`)).statusCode,
    ).toBe(404);
    const base = await dav("GET", `/calendars/inbox/${seriesHref}`);
    expect(base.statusCode).toBe(200);
    expect(base.body).toContain("SUMMARY:Exception undo series");
    const taskRow = getDb()
      .prepare("SELECT deleted_at FROM tasks WHERE id = ?")
      .get(taskId) as { deleted_at: string | null };
    expect(taskRow.deleted_at).toBeNull();
  });

  it("undoes an exception update by restoring the prior exception row", async () => {
    const uid = "exception-undo-update@example.test";
    const seriesHref = "exception-undo-update-series.ics";
    const exceptionHref = "exception-undo-update-override.ics";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${seriesHref}`, {
          body: vtodo(uid, "Exception update-undo series", [
            "DTSTART:20260301T090000Z",
            "DUE:20260301T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const taskId = taskIdForUid(uid);
    const override = (summary: string): string =>
      vtodo(uid, summary, [
        "RECURRENCE-ID:20260302T090000Z",
        "DUE:20260302T113000Z",
      ]);
    expect(
      (
        await dav("PUT", `/calendars/inbox/${exceptionHref}`, {
          body: override("First override title"),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", `/calendars/inbox/${exceptionHref}`, {
          body: override("Second override title"),
        })
      ).statusCode,
    ).toBe(204);

    // The second PUT journals before=first row, after=second row.
    const seq = latestActivitySeq(
      "task.recurrence_exception.upsert",
      taskId,
    );
    const journal = getDb()
      .prepare("SELECT before_json, after_json FROM activity WHERE seq = ?")
      .get(seq) as { before_json: string; after_json: string };
    const beforeRow = JSON.parse(journal.before_json) as {
      patch_json: string;
      rev: number;
    };
    expect(JSON.parse(beforeRow.patch_json)["title"]).toBe(
      "First override title",
    );
    expect(beforeRow.rev).toBe(1);

    const undone = await api("POST", `/api/activity/${seq}/undo`);
    expect(undone.statusCode, undone.body).toBe(200);
    const restored = await dav("GET", `/calendars/inbox/${exceptionHref}`);
    expect(restored.statusCode).toBe(200);
    expect(restored.body).toContain("SUMMARY:First override title");
    expect(restored.body).not.toContain("Second override title");
    expect(liveExceptionRows(taskId)).toHaveLength(1);
  });

  it("undoes an exception delete by restoring the deleted row", async () => {
    const uid = "exception-undo-delete@example.test";
    const seriesHref = "exception-undo-delete-series.ics";
    const exceptionHref = "exception-undo-delete-override.ics";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${seriesHref}`, {
          body: vtodo(uid, "Exception delete-undo series", [
            "DTSTART:20260401T090000Z",
            "DUE:20260401T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const taskId = taskIdForUid(uid);
    expect(
      (
        await dav("PUT", `/calendars/inbox/${exceptionHref}`, {
          body: vtodo(uid, "Kept override title", [
            "RECURRENCE-ID:20260402T090000Z",
            "DUE:20260402T113000Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (await dav("DELETE", `/calendars/inbox/${exceptionHref}`)).statusCode,
    ).toBe(204);
    expect(liveExceptionRows(taskId)).toHaveLength(0);

    const seq = latestActivitySeq(
      "task.recurrence_exception.delete",
      taskId,
    );
    const undone = await api("POST", `/api/activity/${seq}/undo`);
    expect(undone.statusCode, undone.body).toBe(200);

    expect(liveExceptionRows(taskId)).toHaveLength(1);
    const restored = await dav("GET", `/calendars/inbox/${exceptionHref}`);
    expect(restored.statusCode).toBe(200);
    expect(restored.body).toContain("SUMMARY:Kept override title");
  });

  it("undoes a PUT update's EXDATE and category side effects with the task row", async () => {
    const uid = "put-txwork-undo@example.test";
    const href = "put-txwork-undo.ics";
    const baseVtodo = (extra: string[]): string =>
      vtodo(uid, "TxWork undo series", [
        "DTSTART:20260501T090000Z",
        "DUE:20260501T093000Z",
        "RRULE:FREQ=DAILY;COUNT=5",
        ...extra,
      ]);
    expect(
      (await dav("PUT", `/calendars/inbox/${href}`, { body: baseVtodo([]) }))
        .statusCode,
    ).toBe(201);
    const taskId = taskIdForUid(uid);
    expect(tagNamesForTask(taskId)).toEqual([]);
    expect(liveExceptionRows(taskId)).toHaveLength(0);

    // Full-replacement PUT: new summary + EXDATE + CATEGORIES in txWork.
    expect(
      (
        await dav("PUT", `/calendars/inbox/${href}`, {
          body: vtodo(uid, "TxWork undo series renamed", [
            "DTSTART:20260501T090000Z",
            "DUE:20260501T093000Z",
            "RRULE:FREQ=DAILY;COUNT=5",
            "EXDATE:20260503T090000Z",
            "CATEGORIES:TxWorkUndoTag",
          ]),
        })
      ).statusCode,
    ).toBe(204);
    expect(tagNamesForTask(taskId)).toEqual(["TxWorkUndoTag"]);
    expect(liveExceptionRows(taskId)).toHaveLength(1);

    const seq = latestActivitySeq("task.update", taskId);
    const journal = getDb()
      .prepare("SELECT after_json FROM activity WHERE seq = ?")
      .get(seq) as { after_json: string };
    const sidecar = (JSON.parse(journal.after_json) as {
      __txWork?: {
        addedTagIds: string[];
        addedExceptions: Array<Record<string, unknown>>;
      };
    }).__txWork;
    expect(sidecar).toBeDefined();
    expect(sidecar!.addedTagIds).toHaveLength(1);
    expect(sidecar!.addedExceptions).toHaveLength(1);

    const undone = await api("POST", `/api/activity/${seq}/undo`);
    expect(undone.statusCode, undone.body).toBe(200);

    const restored = await dav("GET", `/calendars/inbox/${href}`);
    expect(restored.statusCode).toBe(200);
    expect(restored.body).toContain("SUMMARY:TxWork undo series");
    expect(restored.body).not.toContain("TxWork undo series renamed");
    expect(restored.body).not.toContain("EXDATE:");
    expect(restored.body).not.toContain("TxWorkUndoTag");
    expect(tagNamesForTask(taskId)).toEqual([]);
    expect(liveExceptionRows(taskId)).toHaveLength(0);

    // Removing an EXDATE in a later PUT is also sidecar-captured: undoing
    // that PUT restores the removed (bare cancelled) exception row.
    expect(
      (
        await dav("PUT", `/calendars/inbox/${href}`, {
          body: baseVtodo(["EXDATE:20260503T090000Z"]),
        })
      ).statusCode,
    ).toBe(204);
    expect(liveExceptionRows(taskId)).toHaveLength(1);
    expect(
      (
        await dav("PUT", `/calendars/inbox/${href}`, {
          body: baseVtodo([]),
        })
      ).statusCode,
    ).toBe(204);
    expect(liveExceptionRows(taskId)).toHaveLength(0);
    const removeSeq = latestActivitySeq("task.update", taskId);
    const removed = await api("POST", `/api/activity/${removeSeq}/undo`);
    expect(removed.statusCode, removed.body).toBe(200);
    expect(liveExceptionRows(taskId)).toHaveLength(1);
    expect(
      (await dav("GET", `/calendars/inbox/${href}`)).body.replace(
        /\r\n[ \t]/g,
        "",
      ),
    ).toContain("EXDATE:20260503T090000Z");
  });

  it("refuses legacy partial exception journals as undo_unavailable", async () => {
    const uid = "exception-legacy-undo@example.test";
    const seriesHref = "exception-legacy-undo-series.ics";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${seriesHref}`, {
          body: vtodo(uid, "Legacy exception journal series", [
            "DTSTART:20260601T090000Z",
            "DUE:20260601T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const taskId = taskIdForUid(uid);
    const owner = getDb()
      .prepare("SELECT id FROM users WHERE username = 'owner'")
      .get() as { id: string };
    const inserted = getDb()
      .prepare(
        `INSERT INTO activity
           (batch_id, op_id, actor, actor_id, user_id, action, entity_type,
            entity_id, before_json, after_json, summary, created_at)
         VALUES (?, NULL, 'caldav', ?, ?, 'task.recurrence_exception',
           'task', ?, NULL, ?, 'legacy exception journal', ?)`,
      )
      .run(
        newId(),
        owner.id,
        owner.id,
        taskId,
        JSON.stringify({
          recurrenceId: "2026-06-02T09:00:00.000Z",
          status: "done",
          href: "legacy.ics",
        }),
        new Date().toISOString(),
      );
    const seq = Number(inserted.lastInsertRowid);
    const undone = await api("POST", `/api/activity/${seq}/undo`);
    expect(undone.statusCode).toBe(409);
    expect((undone.json() as { code?: string }).code).toBe(
      "undo_unavailable",
    );
    const taskRow = getDb()
      .prepare("SELECT deleted_at FROM tasks WHERE id = ?")
      .get(taskId) as { deleted_at: string | null };
    expect(taskRow.deleted_at).toBeNull();
  });

  it("journals the base when an EXDATE exception is deleted or converted", async () => {
    const uid = "exdate-base-journal@example.test";
    const href = "exdate-base-journal.ics";
    const base = (extra: string[]): string =>
      vtodo(uid, "EXDATE base journal", [
        "DTSTART:20260115T090000Z",
        "DUE:20260115T093000Z",
        "RRULE:FREQ=DAILY;COUNT=3",
        ...extra,
      ]);
    expect(
      (
        await dav("PUT", `/calendars/inbox/${href}`, {
          body: base(["EXDATE:20260116T090000Z"]),
        })
      ).statusCode,
    ).toBe(201);
    const synthetic = getDb()
      .prepare(
        `SELECT e.caldav_href FROM task_recurrence_exceptions e
           JOIN tasks t ON t.id = e.task_id
          WHERE t.ical_uid = ? AND e.deleted_at IS NULL`,
      )
      .get(uid) as { caldav_href: string };
    const token = syncTokenOf(
      (await dav("REPORT", "/calendars/inbox/", { body: syncBody("") })).body,
    );

    expect(
      (await dav("DELETE", `/calendars/inbox/${synthetic.caldav_href}`))
        .statusCode,
    ).toBe(204);
    const delta = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token),
    });
    expect(delta.statusCode).toBe(207);
    expect(delta.body).toContain(`/caldav/calendars/inbox/${href}`);
    expect(delta.body).toContain(
      `/caldav/calendars/inbox/${synthetic.caldav_href}`,
    );
    expect(delta.body).toContain("HTTP/1.1 404 Not Found");
    expect((await dav("GET", `/calendars/inbox/${href}`)).body).not.toContain(
      "EXDATE:",
    );

    // Re-add the exclusion, then convert the synthetic row into an explicit
    // override. The base must be journaled again because EXDATE disappears.
    expect(
      (
        await dav("PUT", `/calendars/inbox/${href}`, {
          body: base(["EXDATE:20260116T090000Z"]),
        })
      ).statusCode,
    ).toBe(204);
    const token2 = syncTokenOf(
      (await dav("REPORT", "/calendars/inbox/", { body: syncBody("") })).body,
    );
    expect(
      (
        await dav("PUT", "/calendars/inbox/exdate-converted.ics", {
          body: vtodo(uid, "Converted occurrence", [
            "RECURRENCE-ID:20260116T090000Z",
            "DUE:20260116T113000Z",
          ]),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(200);
    const convertedDelta = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token2),
    });
    expect(convertedDelta.body).toContain(`/caldav/calendars/inbox/${href}`);
    expect(convertedDelta.body).toContain(
      "/caldav/calendars/inbox/exdate-converted.ics",
    );
    expect((await dav("GET", `/calendars/inbox/${href}`)).body).not.toContain(
      "EXDATE:",
    );
  });

  it("tombstones the old href when an exception resource is renamed", async () => {
    const uid = "exception-rename@example.test";
    expect(
      (
        await dav("PUT", "/calendars/inbox/exception-rename-series.ics", {
          body: vtodo(uid, "Rename series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", "/calendars/inbox/exception-old.ics", {
          body: vtodo(uid, "Old href occurrence", [
            "RECURRENCE-ID:20260116T090000Z",
            "DUE:20260116T113000Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const token = syncTokenOf(
      (await dav("REPORT", "/calendars/inbox/", { body: syncBody("") })).body,
    );

    expect(
      (
        await dav("PUT", "/calendars/inbox/exception-new.ics", {
          body: vtodo(uid, "Renamed occurrence", [
            "RECURRENCE-ID:20260116T090000Z",
            "DUE:20260116T113000Z",
          ]),
        })
      ).statusCode,
    ).toBe(204);

    const delta = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token),
    });
    expect(delta.statusCode).toBe(207);
    expect(delta.body).toContain("/caldav/calendars/inbox/exception-old.ics");
    expect(delta.body).toContain("HTTP/1.1 404 Not Found");
    expect(delta.body).toContain("/caldav/calendars/inbox/exception-new.ics");
    expect(
      (await dav("GET", "/calendars/inbox/exception-old.ics")).statusCode,
    ).toBe(404);
    expect(
      (await dav("GET", "/calendars/inbox/exception-new.ics")).statusCode,
    ).toBe(200);
  });

  it("allocates a non-colliding href for an EXDATE-created exception", async () => {
    const uid = "exdate-collision@example.test";
    const href = "exdate-collision.ics";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${href}`, {
          body: vtodo(uid, "EXDATE collision", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);

    const second = "20260116T090000Z";
    const canonicalSecond = "2026-01-16T09:00:00.000Z";
    const generated = `exdate-collision~ex-${crypto
      .createHash("sha1")
      .update(canonicalSecond)
      .digest("hex")
      .slice(0, 10)}.ics`;
    // Occupy the name the EXDATE generator would choose for the second
    // occurrence with an explicit override on the first one.
    expect(
      (
        await dav("PUT", `/calendars/inbox/${generated}`, {
          body: vtodo(uid, "Explicit first occurrence", [
            "RECURRENCE-ID:20260115T090000Z",
            "DUE:20260115T113000Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);

    expect(
      (
        await dav("PUT", `/calendars/inbox/${href}`, {
          body: vtodo(uid, "EXDATE collision", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
            `EXDATE:${second}`,
          ]),
        })
      ).statusCode,
    ).toBe(204);

    const rows = getDb()
      .prepare(
        `SELECT e.recurrence_id, e.caldav_href
           FROM task_recurrence_exceptions e
           JOIN tasks t ON t.id = e.task_id
          WHERE t.ical_uid = ? AND e.deleted_at IS NULL
          ORDER BY e.recurrence_id`,
      )
      .all(uid) as Array<{ recurrence_id: string; caldav_href: string }>;
    expect(rows).toHaveLength(2);
    expect(rows[0]!.caldav_href).toBe(generated);
    expect(rows[1]!.recurrence_id).toBe(canonicalSecond);
    expect(rows[1]!.caldav_href).not.toBe(generated);
    expect(rows[1]!.caldav_href).toMatch(/-1\.ics$/);
  });

  it("keeps an explicit override when its EXDATE is removed", async () => {
    const uid = "exdate-explicit@example.test";
    const href = "exdate-explicit.ics";
    const base = (extra: string[]): string =>
      vtodo(uid, "EXDATE explicit", [
        "DTSTART:20260115T090000Z",
        "DUE:20260115T093000Z",
        "RRULE:FREQ=DAILY;COUNT=3",
        ...extra,
      ]);
    expect(
      (
        await dav("PUT", `/calendars/inbox/${href}`, {
          body: base(["EXDATE:20260116T090000Z"]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", "/calendars/inbox/exdate-explicit-override.ics", {
          body: vtodo(uid, "Explicit move", [
            "RECURRENCE-ID:20260116T090000Z",
            "DUE:20260116T113000Z",
          ]),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(200);

    expect(
      (
        await dav("PUT", `/calendars/inbox/${href}`, {
          body: base([]),
        })
      ).statusCode,
    ).toBe(204);
    const override = await dav(
      "GET",
      "/calendars/inbox/exdate-explicit-override.ics",
    );
    expect(override.statusCode).toBe(200);
    expect(override.body).toContain("SUMMARY:Explicit move");
  });

  it("rejects cross-series exception href reuse and base shadowing", async () => {
    const uidA = "href-owner-a@example.test";
    const uidB = "href-owner-b@example.test";
    expect(
      (
        await dav("PUT", "/calendars/inbox/href-series-a.ics", {
          body: vtodo(uidA, "Series A", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", "/calendars/inbox/href-series-b.ics", {
          body: vtodo(uidB, "Series B", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", "/calendars/inbox/href-shared-exception.ics", {
          body: vtodo(uidA, "A occurrence", [
            "RECURRENCE-ID:20260116T090000Z",
            "DUE:20260116T113000Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const ownerTask = getDb()
      .prepare("SELECT id FROM tasks WHERE ical_uid = ?")
      .get(uidA) as { id: string };

    const rebind = await dav(
      "PUT",
      "/calendars/inbox/href-shared-exception.ics",
      {
        body: vtodo(uidB, "B tries to steal the href", [
          "RECURRENCE-ID:20260116T090000Z",
          "DUE:20260116T123000Z",
        ]),
      },
    );
    expect(rebind.statusCode).toBe(409);
    expect(rebind.body).toContain("no-uid-conflict");
    const unchanged = getDb()
      .prepare(
        "SELECT task_id FROM task_recurrence_exceptions WHERE caldav_href = 'href-shared-exception.ics' AND deleted_at IS NULL",
      )
      .get() as { task_id: string };
    expect(unchanged.task_id).toBe(ownerTask.id);
    const stillA = await dav(
      "GET",
      "/calendars/inbox/href-shared-exception.ics",
    );
    expect(stillA.statusCode).toBe(200);
    expect(stillA.body).toContain("SUMMARY:A occurrence");

    const shadow = await dav(
      "PUT",
      "/calendars/inbox/href-shared-exception.ics",
      {
        body: vtodo(uidA, "Base over exception", [
          "DTSTART:20260115T090000Z",
          "DUE:20260115T093000Z",
          "RRULE:FREQ=DAILY;COUNT=3",
        ]),
      },
    );
    expect(shadow.statusCode).toBe(409);
    expect(shadow.body).toContain("no-uid-conflict");
    expect(
      (
        await dav("GET", "/calendars/inbox/href-shared-exception.ics")
      ).body,
    ).toContain("RECURRENCE-ID:20260116T090000Z");
  });

  it("turns an EXDATE into a cancelled exception resource", async () => {
    const uid = "exdate-series@example.test";
    const href = "exdate-series.ics";
    const put = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "EXDATE series", [
        "DTSTART:20260115T090000Z",
        "DUE:20260115T093000Z",
        "RRULE:FREQ=DAILY;COUNT=3",
        "EXDATE:20260116T090000Z",
      ]),
    });
    expect(put.statusCode).toBe(201);

    const row = getDb()
      .prepare(
        `SELECT e.caldav_href FROM task_recurrence_exceptions e
           JOIN tasks t ON t.id = e.task_id
          WHERE t.ical_uid = ? AND e.deleted_at IS NULL`,
      )
      .get(uid) as { caldav_href: string } | undefined;
    expect(row).toBeDefined();
    const exception = await dav(
      "GET",
      `/calendars/inbox/${row!.caldav_href}`,
    );
    expect(exception.statusCode).toBe(200);
    expect(exception.body).toContain("RECURRENCE-ID:20260116T090000Z");
    expect(exception.body).toContain("STATUS:CANCELLED");
  });
});

describe("CalDAV legacy all-tasks alias", () => {
  it("stays readable but rejects every mutation", async () => {
    const uid = "legacy-alias-read-only@example.test";
    const href = "legacy-alias-read-only.ics";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${href}`, {
          body: vtodo(uid, "Readable through the alias"),
        })
      ).statusCode,
    ).toBe(201);

    const listing = await dav("PROPFIND", "/calendars/morrow/", {
      headers: { depth: "1" },
    });
    expect(listing.statusCode).toBe(207);
    expect(listing.body).toContain(`/caldav/calendars/morrow/${href}`);

    const get = await dav("GET", `/calendars/morrow/${href}`);
    expect(get.statusCode).toBe(200);
    expect(get.body).toContain(`UID:${uid}`);

    const put = await dav("PUT", "/calendars/morrow/new-through-alias.ics", {
      body: vtodo("legacy-alias-new@example.test", "Must not be created"),
    });
    expect(put.statusCode).toBe(403);
    expect(put.body).toContain("legacy_collection_read_only");

    const del = await dav("DELETE", `/calendars/morrow/${href}`, {
      headers: { "if-match": String(get.headers["etag"]) },
    });
    expect(del.statusCode).toBe(403);
    expect(await dav("GET", `/calendars/inbox/${href}`)).toHaveProperty(
      "statusCode",
      200,
    );

    const proppatch = await dav("PROPPATCH", "/calendars/morrow/", {
      body: [
        '<d:propertyupdate xmlns:d="DAV:">',
        "<d:set><d:prop><d:displayname>Nope</d:displayname></d:prop></d:set>",
        "</d:propertyupdate>",
      ].join(""),
    });
    expect(proppatch.statusCode).toBe(403);

    const move = await dav("MOVE", `/calendars/morrow/${href}`, {
      headers: {
        destination: `/caldav/calendars/inbox/${href}`,
      },
    });
    expect(move.statusCode).toBe(403);
  });
});

describe("CalDAV attachments", () => {
  it("exposes attachments as ATTACH, downloads with CalDAV auth, and journals changes", async () => {
    const taskId = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: { id: taskId, title: "Attachment task" },
        })
      ).statusCode,
    ).toBe(201);

    const before = await dav("GET", `/calendars/inbox/${taskId}.ics`);
    expect(before.statusCode).toBe(200);
    const etagBefore = String(before.headers["etag"]);
    const token = syncTokenOf(
      (
        await dav("REPORT", "/calendars/inbox/", {
          body: syncBody(""),
        })
      ).body,
    );

    const boundary = "----morrow-caldav-attachment";
    const multipart = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="note.txt"\r\nContent-Type: text/plain\r\n\r\n`,
      ),
      Buffer.from("attachment body"),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const uploaded = await api("POST", `/api/tasks/${taskId}/attachments`, {
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipart,
    });
    expect(uploaded.statusCode).toBe(201);
    const attachmentId = (uploaded.json() as { id: string }).id;

    const after = await dav("GET", `/calendars/inbox/${taskId}.ics`);
    expect(after.statusCode).toBe(200);
    expect(String(after.headers["etag"])).not.toBe(etagBefore);
    const unfolded = after.body.replace(/\r\n[ \t]/g, "");
    expect(unfolded).toContain("ATTACH;");
    expect(unfolded).toContain(
      `/caldav/attachments/${encodeURIComponent(attachmentId)}`,
    );

    const download = await dav(
      "GET",
      `/attachments/${encodeURIComponent(attachmentId)}`,
    );
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe("attachment body");
    expect(String(download.headers["content-type"])).toContain("text/plain");

    const delta = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token),
    });
    expect(delta.statusCode).toBe(207);
    expect(delta.body).toContain(`/caldav/calendars/inbox/${taskId}.ics`);

    expect(
      (await api("DELETE", `/api/attachments/${attachmentId}`)).statusCode,
    ).toBe(200);
    const removed = await dav("GET", `/calendars/inbox/${taskId}.ics`);
    expect(removed.body).not.toContain("ATTACH;");
  });

  it("denies attachment downloads to a CalDAV user without task access", async () => {
    const stepUp = await api("POST", "/api/auth/password", {
      payload: { password: PASSWORD },
    });
    expect(stepUp.statusCode).toBe(200);
    const outsiderPassword = "outsider-attachment-password-01";
    expect(
      (
        await api("POST", "/api/users", {
          payload: {
            username: "caldav-attachment-outsider",
            password: outsiderPassword,
            timezone: "UTC",
          },
        })
      ).statusCode,
    ).toBe(201);
    const login = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: {
        username: "caldav-attachment-outsider",
        password: outsiderPassword,
      },
    });
    expect(login.statusCode).toBe(200);
    const outsiderCookie = cookieOf(login);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/auth/password",
          headers: { cookie: outsiderCookie },
          payload: { password: outsiderPassword },
        })
      ).statusCode,
    ).toBe(200);
    const outsiderTokenRes = await api("POST", "/api/capture/tokens", {
      cookie: outsiderCookie,
      payload: { name: "Outsider CalDAV", kind: "caldav" },
    });
    expect(outsiderTokenRes.statusCode).toBe(201);
    const outsiderToken = (outsiderTokenRes.json() as { token: string }).token;

    const taskId = newId();
    expect(
      (
        await api("POST", "/api/tasks", {
          payload: { id: taskId, title: "Private attachment task" },
        })
      ).statusCode,
    ).toBe(201);
    const boundary = "----morrow-private-attachment";
    const uploaded = await api("POST", `/api/tasks/${taskId}/attachments`, {
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="private.txt"\r\nContent-Type: text/plain\r\n\r\n`,
        ),
        Buffer.from("private bytes"),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    });
    expect(uploaded.statusCode).toBe(201);
    const attachmentId = (uploaded.json() as { id: string }).id;

    const owner = await dav(
      "GET",
      `/attachments/${encodeURIComponent(attachmentId)}`,
    );
    expect(owner.statusCode).toBe(200);
    const outsider = await dav(
      "GET",
      `/attachments/${encodeURIComponent(attachmentId)}`,
      { token: outsiderToken },
    );
    expect(outsider.statusCode).toBe(404);
    expect(outsider.body).not.toContain("private bytes");
  });
});

describe("CalDAV write parity", () => {
  function pendingDelivery(taskId: string): string {
    const id = newId();
    const now = new Date().toISOString();
    getDb()
      .prepare(
        `INSERT INTO deliveries
           (id, task_id, occurrence_key, kind, channel, subscription_id,
            status, attempts, rev, created_at, updated_at)
         VALUES (?, ?, ?, 'reminder', 'webpush', '', 'pending', 0, 1, ?, ?)`,
      )
      .run(id, taskId, now, now, now);
    return id;
  }

  function deliveryStatus(id: string): string | null {
    const row = getDb()
      .prepare("SELECT status FROM deliveries WHERE id = ?")
      .get(id) as { status: string } | undefined;
    return row?.status ?? null;
  }

  function pendingOccurrenceDelivery(
    taskId: string,
    occurrenceKey: string,
  ): string {
    const id = newId();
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

  function deliveryRow(id: string): Record<string, unknown> {
    return getDb()
      .prepare("SELECT * FROM deliveries WHERE id = ?")
      .get(id) as Record<string, unknown>;
  }

  it("audits create/update/delete and cancels rescheduled reminders", async () => {
    const uid = "audit-parity@example.test";
    const put = await dav("PUT", "/calendars/inbox/audit-parity.ics", {
      body: vtodo(uid, "Audit parity", ["DUE:20261110T090000Z"]),
    });
    expect(put.statusCode).toBe(201);
    const taskId = taskIdForUid(uid);
    const created = getDb()
      .prepare(
        `SELECT actor, action FROM activity
          WHERE entity_id = ? AND action = 'task.create'
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(taskId) as { actor: string; action: string };
    expect(created).toEqual({ actor: "caldav", action: "task.create" });

    const delivery = pendingDelivery(taskId);
    const update = await dav("PUT", "/calendars/inbox/audit-parity.ics", {
      body: vtodo(uid, "Audit parity", ["DUE:20261111T090000Z"]),
    });
    expect(update.statusCode).toBe(204);
    // Reschedule deletes stale queued rows (REST PATCH does the same).
    expect(deliveryStatus(delivery)).toBeNull();
    const updated = getDb()
      .prepare(
        `SELECT actor, action FROM activity
          WHERE entity_id = ? AND action = 'task.update'
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(taskId) as { actor: string; action: string };
    expect(updated).toEqual({ actor: "caldav", action: "task.update" });

    const secondDelivery = pendingDelivery(taskId);
    const del = await dav("DELETE", "/calendars/inbox/audit-parity.ics", {
      headers: { "if-match": String(update.headers["etag"]) },
    });
    expect(del.statusCode).toBe(204);
    expect(deliveryStatus(secondDelivery)).toBeNull();
    const deleted = getDb()
      .prepare(
        `SELECT actor, action FROM activity
          WHERE entity_id = ? AND action = 'task.delete'
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(taskId) as { actor: string; action: string };
    expect(deleted).toEqual({ actor: "caldav", action: "task.delete" });
  });

  it("cancels queued reminders and writes activity for a cancelled occurrence", async () => {
    const uid = "terminal-occurrence@example.test";
    const seriesHref = "terminal-occurrence-series.ics";
    const occurrenceKey = "2026-01-15T09:00:00.000Z";
    const series = await dav("PUT", `/calendars/inbox/${seriesHref}`, {
      body: vtodo(uid, "Terminal occurrence series", [
        "DTSTART:20260115T090000Z",
        "DUE:20260115T093000Z",
        "RRULE:FREQ=DAILY;COUNT=3",
      ]),
    });
    expect(series.statusCode).toBe(201);
    const taskId = taskIdForUid(uid);
    const deliveryId = pendingOccurrenceDelivery(taskId, occurrenceKey);

    const exceptionHref = "terminal-occurrence-cancelled.ics";
    const exception = await dav(
      "PUT",
      `/calendars/inbox/${exceptionHref}`,
      {
        body: vtodo(uid, "Cancelled occurrence", [
          "RECURRENCE-ID:20260115T090000Z",
          "STATUS:CANCELLED",
        ]),
      },
    );
    expect(exception.statusCode).toBe(201);

    const delivery = deliveryRow(deliveryId);
    expect(delivery["status"]).toBe("skipped");
    expect(delivery["last_error"]).toBe("occurrence cancelled");
    expect(delivery["next_attempt_at"]).toBeNull();
    expect(delivery["claim_token"]).toBeNull();
    expect(delivery["lease_until"]).toBeNull();
    expect(delivery["rev"]).toBe(2);

    const owner = getDb()
      .prepare("SELECT id FROM users WHERE username = 'owner'")
      .get() as { id: string };
    const activity = getDb()
      .prepare(
        `SELECT actor, actor_id, action, entity_type, entity_id,
                before_json, after_json, summary
           FROM activity
          WHERE action = 'task.recurrence_exception.upsert' AND entity_id = ?
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(taskId) as {
      actor: string;
      actor_id: string;
      action: string;
      entity_type: string;
      entity_id: string;
      before_json: string | null;
      after_json: string;
      summary: string;
    };
    expect(activity.actor).toBe("user");
    expect(activity.actor_id).toBe(owner.id);
    expect(activity.entity_type).toBe("task");
    // Full exception-row journal: this PUT created the exception, so before
    // is null and after is the exception row as written (undoable).
    expect(activity.before_json).toBeNull();
    const afterException = JSON.parse(activity.after_json) as {
      task_id: string;
      recurrence_id: string;
      caldav_href: string;
      status: string;
      rev: number;
      patch_json: string;
    };
    expect(afterException.task_id).toBe(taskId);
    expect(afterException.recurrence_id).toBe(occurrenceKey);
    expect(afterException.caldav_href).toBe(exceptionHref);
    expect(afterException.status).toBe("cancelled");
    expect(afterException.rev).toBe(1);
    expect(JSON.parse(afterException.patch_json)).toBeTypeOf("object");
    expect(activity.summary).toBe(
      'Updated recurrence exception for "Terminal occurrence series"',
    );
  });

  it("cancels queued reminders for completed and EXDATE occurrences", async () => {
    const completedUid = "completed-occurrence@example.test";
    const completedOccurrence = "2026-01-16T09:00:00.000Z";
    expect(
      (
        await dav("PUT", "/calendars/inbox/completed-occurrence-series.ics", {
          body: vtodo(completedUid, "Completed occurrence series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const completedTaskId = taskIdForUid(completedUid);
    const completedDelivery = pendingOccurrenceDelivery(
      completedTaskId,
      completedOccurrence,
    );
    expect(
      (
        await dav("PUT", "/calendars/inbox/completed-occurrence.ics", {
          body: vtodo(completedUid, "Completed occurrence", [
            "RECURRENCE-ID:20260116T090000Z",
            "STATUS:COMPLETED",
            "COMPLETED:20260116T090500Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const completedRow = deliveryRow(completedDelivery);
    expect(completedRow["status"]).toBe("skipped");
    expect(completedRow["last_error"]).toBe("occurrence completed");

    const exdateUid = "exdate-delivery@example.test";
    const exdateHref = "exdate-delivery-series.ics";
    const exdateOccurrence = "2026-01-17T09:00:00.000Z";
    const exdateBase = (extra: string[]): string =>
      vtodo(exdateUid, "EXDATE delivery series", [
        "DTSTART:20260115T090000Z",
        "DUE:20260115T093000Z",
        "RRULE:FREQ=DAILY;COUNT=5",
        ...extra,
      ]);
    expect(
      (
        await dav("PUT", `/calendars/inbox/${exdateHref}`, {
          body: exdateBase([]),
        })
      ).statusCode,
    ).toBe(201);
    const exdateTaskId = taskIdForUid(exdateUid);
    const exdateDelivery = pendingOccurrenceDelivery(
      exdateTaskId,
      exdateOccurrence,
    );
    expect(
      (
        await dav("PUT", `/calendars/inbox/${exdateHref}`, {
          body: exdateBase(["EXDATE:20260117T090000Z"]),
        })
      ).statusCode,
    ).toBe(204);
    const exdateRow = deliveryRow(exdateDelivery);
    expect(exdateRow["status"]).toBe("skipped");
    expect(exdateRow["last_error"]).toBe("occurrence cancelled");
  });

  it("revives exception-skipped reminders when the occurrence reopens", async () => {
    // 1. Removing an EXDATE reopens its cancelled occurrence.
    const exdateUid = "exdate-reopen-delivery@example.test";
    const exdateHref = "exdate-reopen-delivery.ics";
    const exdateOccurrence = "2026-01-18T09:00:00.000Z";
    const exdateBase = (extra: string[]): string =>
      vtodo(exdateUid, "EXDATE reopen delivery series", [
        "DTSTART:20260115T090000Z",
        "DUE:20260115T093000Z",
        "RRULE:FREQ=DAILY;COUNT=5",
        ...extra,
      ]);
    expect(
      (
        await dav("PUT", `/calendars/inbox/${exdateHref}`, {
          body: exdateBase([]),
        })
      ).statusCode,
    ).toBe(201);
    const exdateTaskId = taskIdForUid(exdateUid);
    const exdateDeliveryId = pendingOccurrenceDelivery(
      exdateTaskId,
      exdateOccurrence,
    );
    expect(
      (
        await dav("PUT", `/calendars/inbox/${exdateHref}`, {
          body: exdateBase(["EXDATE:20260118T090000Z"]),
        })
      ).statusCode,
    ).toBe(204);
    expect(deliveryRow(exdateDeliveryId)["last_error"]).toBe(
      "occurrence cancelled",
    );
    expect(
      (
        await dav("PUT", `/calendars/inbox/${exdateHref}`, {
          body: exdateBase([]),
        })
      ).statusCode,
    ).toBe(204);
    const revivedExdate = deliveryRow(exdateDeliveryId);
    expect(revivedExdate["status"]).toBe("pending");
    expect(revivedExdate["last_error"]).toBeNull();
    expect(revivedExdate["attempts"]).toBe(0);
    expect(revivedExdate["next_attempt_at"]).not.toBeNull();

    // 2. Turning a terminal RECURRENCE-ID override back to open reopens it.
    const overrideUid = "override-reopen-delivery@example.test";
    const overrideHref = "override-reopen-delivery-series.ics";
    const overrideExceptionHref = "override-reopen-delivery-exception.ics";
    const overrideOccurrence = "2026-01-16T09:00:00.000Z";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${overrideHref}`, {
          body: vtodo(overrideUid, "Override reopen delivery series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const overrideTaskId = taskIdForUid(overrideUid);
    const overrideDeliveryId = pendingOccurrenceDelivery(
      overrideTaskId,
      overrideOccurrence,
    );
    expect(
      (
        await dav("PUT", `/calendars/inbox/${overrideExceptionHref}`, {
          body: vtodo(overrideUid, "Cancelled occurrence", [
            "RECURRENCE-ID:20260116T090000Z",
            "STATUS:CANCELLED",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(deliveryRow(overrideDeliveryId)["last_error"]).toBe(
      "occurrence cancelled",
    );
    expect(
      (
        await dav("PUT", `/calendars/inbox/${overrideExceptionHref}`, {
          body: vtodo(overrideUid, "Reopened occurrence", [
            "RECURRENCE-ID:20260116T090000Z",
            "STATUS:NEEDS-ACTION",
          ]),
        })
      ).statusCode,
    ).toBe(204);
    const revivedOverride = deliveryRow(overrideDeliveryId);
    expect(revivedOverride["status"]).toBe("pending");
    expect(revivedOverride["last_error"]).toBeNull();

    // 3. Deleting a completed override also reopens its occurrence.
    const deleteUid = "override-delete-reopen-delivery@example.test";
    const deleteHref = "override-delete-reopen-series.ics";
    const deleteExceptionHref = "override-delete-reopen-exception.ics";
    const deleteOccurrence = "2026-01-17T09:00:00.000Z";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${deleteHref}`, {
          body: vtodo(deleteUid, "Delete reopen delivery series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=4",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const deleteTaskId = taskIdForUid(deleteUid);
    const deleteDeliveryId = pendingOccurrenceDelivery(
      deleteTaskId,
      deleteOccurrence,
    );
    expect(
      (
        await dav("PUT", `/calendars/inbox/${deleteExceptionHref}`, {
          body: vtodo(deleteUid, "Completed occurrence", [
            "RECURRENCE-ID:20260117T090000Z",
            "STATUS:COMPLETED",
            "COMPLETED:20260117T090500Z",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(deliveryRow(deleteDeliveryId)["last_error"]).toBe(
      "occurrence completed",
    );
    expect(
      (await dav("DELETE", `/calendars/inbox/${deleteExceptionHref}`))
        .statusCode,
    ).toBe(204);
    const revivedDelete = deliveryRow(deleteDeliveryId);
    expect(revivedDelete["status"]).toBe("pending");
    expect(revivedDelete["last_error"]).toBeNull();
  });

  it("reopens the old occurrence when a terminal override moves RECURRENCE-ID", async () => {
    const uid = "override-move-reopen@example.test";
    const seriesHref = "override-move-reopen-series.ics";
    const exceptionHref = "override-move-reopen-exception.ics";
    const oldOccurrence = "2026-01-16T09:00:00.000Z";
    const newOccurrence = "2026-01-17T09:00:00.000Z";
    expect(
      (
        await dav("PUT", `/calendars/inbox/${seriesHref}`, {
          body: vtodo(uid, "Override move reopen series", [
            "DTSTART:20260115T090000Z",
            "DUE:20260115T093000Z",
            "RRULE:FREQ=DAILY;COUNT=5",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const taskId = taskIdForUid(uid);
    const oldDeliveryId = pendingOccurrenceDelivery(taskId, oldOccurrence);
    expect(
      (
        await dav("PUT", `/calendars/inbox/${exceptionHref}`, {
          body: vtodo(uid, "Cancelled old occurrence", [
            "RECURRENCE-ID:20260116T090000Z",
            "STATUS:CANCELLED",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    expect(deliveryRow(oldDeliveryId)["last_error"]).toBe(
      "occurrence cancelled",
    );

    // Move the same exception resource to a new RECURRENCE-ID and reopen it.
    expect(
      (
        await dav("PUT", `/calendars/inbox/${exceptionHref}`, {
          body: vtodo(uid, "Open new occurrence", [
            "RECURRENCE-ID:20260117T090000Z",
            "STATUS:NEEDS-ACTION",
          ]),
        })
      ).statusCode,
    ).toBe(204);
    const oldRow = deliveryRow(oldDeliveryId);
    expect(oldRow["status"]).toBe("pending");
    expect(oldRow["last_error"]).toBeNull();

    // Moving a terminal exception to a different terminal occurrence reopens
    // the old occurrence while cancelling the new one's queued delivery.
    const newDeliveryId = pendingOccurrenceDelivery(taskId, newOccurrence);
    expect(
      (
        await dav("PUT", `/calendars/inbox/${exceptionHref}`, {
          body: vtodo(uid, "Cancelled old again", [
            "RECURRENCE-ID:20260116T090000Z",
            "STATUS:CANCELLED",
          ]),
        })
      ).statusCode,
    ).toBe(204);
    expect(deliveryRow(oldDeliveryId)["last_error"]).toBe(
      "occurrence cancelled",
    );
    expect(
      (
        await dav("PUT", `/calendars/inbox/${exceptionHref}`, {
          body: vtodo(uid, "Completed new occurrence", [
            "RECURRENCE-ID:20260117T090000Z",
            "STATUS:COMPLETED",
            "COMPLETED:20260117T090500Z",
          ]),
        })
      ).statusCode,
    ).toBe(204);
    expect(deliveryRow(oldDeliveryId)["status"]).toBe("pending");
    expect(deliveryRow(newDeliveryId)["status"]).toBe("skipped");
    expect(deliveryRow(newDeliveryId)["last_error"]).toBe(
      "occurrence completed",
    );
  });

  it("preserves a stored timezone when the client omits TZID", async () => {
    const uid = "tz-preserve@example.test";
    const first = await dav("PUT", "/calendars/inbox/tz-preserve.ics", {
      body: vtodo(uid, "Timezone", [
        "DTSTART;TZID=America/New_York:20261110T090000",
        "DUE;TZID=America/New_York:20261110T100000",
      ]),
    });
    expect(first.statusCode).toBe(201);
    const taskId = taskIdForUid(uid);
    expect(
      (
        getDb()
          .prepare("SELECT timezone FROM tasks WHERE id = ?")
          .get(taskId) as { timezone: string }
      ).timezone,
    ).toBe("America/New_York");

    const second = await dav("PUT", "/calendars/inbox/tz-preserve.ics", {
      body: vtodo(uid, "Timezone", [
        "DTSTART:20261110T140000Z",
        "DUE:20261110T150000Z",
      ]),
    });
    expect(second.statusCode).toBe(204);
    expect(
      (
        getDb()
          .prepare("SELECT timezone FROM tasks WHERE id = ?")
          .get(taskId) as { timezone: string }
      ).timezone,
    ).toBe("America/New_York");
  });
});

describe("CalDAV recurring completion", () => {
  it("advances a recurring series once and stays idempotent", async () => {
    const uid = "caldav-complete@example.test";
    const first = await dav("PUT", "/calendars/inbox/caldav-complete.ics", {
      body: vtodo(uid, "Daily via CalDAV", [
        "DTSTART:20261110T090000Z",
        "DUE:20261110T090000Z",
        "RRULE:FREQ=DAILY",
      ]),
    });
    expect(first.statusCode).toBe(201);

    const completed = await dav("PUT", "/calendars/inbox/caldav-complete.ics", {
      body: vtodo(uid, "Daily via CalDAV", [
        "DTSTART:20261110T090000Z",
        "DUE:20261110T090000Z",
        "RRULE:FREQ=DAILY",
        "STATUS:COMPLETED",
        "COMPLETED:20261110T090500Z",
      ]),
    });
    expect(completed.statusCode).toBe(204);
    const taskId = taskIdForUid(uid);
    const row = getDb()
      .prepare(
        `SELECT status, next_occurrence_at, occurrence_seq, completed_at
           FROM tasks WHERE id = ?`,
      )
      .get(taskId) as {
      status: string;
      next_occurrence_at: string | null;
      occurrence_seq: number;
      completed_at: string | null;
    };
    expect(row.status).toBe("open");
    expect(row.next_occurrence_at).toBe("2026-11-11T09:00:00.000Z");
    expect(row.occurrence_seq).toBe(1);
    expect(row.completed_at).toBeNull();
    expect(
      (
        getDb()
          .prepare(
            "SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND status = 'completed'",
          )
          .get(taskId) as { n: number }
      ).n,
    ).toBe(1);

    const repeat = await dav("PUT", "/calendars/inbox/caldav-complete.ics", {
      body: vtodo(uid, "Daily via CalDAV", [
        "DTSTART:20261110T090000Z",
        "DUE:20261110T090000Z",
        "RRULE:FREQ=DAILY",
        "STATUS:COMPLETED",
        "COMPLETED:20261110T090500Z",
      ]),
    });
    expect(repeat.statusCode).toBe(204);
    const after = getDb()
      .prepare(
        "SELECT next_occurrence_at, occurrence_seq FROM tasks WHERE id = ?",
      )
      .get(taskId) as { next_occurrence_at: string; occurrence_seq: number };
    expect(after.next_occurrence_at).toBe("2026-11-11T09:00:00.000Z");
    expect(after.occurrence_seq).toBe(1);

    // Completing the next occurrence through the same master resource keeps
    // the anchor DTSTART/DUE but sends a newer COMPLETED timestamp.
    const second = await dav("PUT", "/calendars/inbox/caldav-complete.ics", {
      body: vtodo(uid, "Daily via CalDAV", [
        "DTSTART:20261110T090000Z",
        "DUE:20261110T090000Z",
        "RRULE:FREQ=DAILY",
        "STATUS:COMPLETED",
        "COMPLETED:20261111T090500Z",
      ]),
    });
    expect(second.statusCode).toBe(204);
    const afterSecond = getDb()
      .prepare(
        `SELECT status, next_occurrence_at, occurrence_seq
           FROM tasks WHERE id = ?`,
      )
      .get(taskId) as {
      status: string;
      next_occurrence_at: string | null;
      occurrence_seq: number;
    };
    expect(afterSecond.status).toBe("open");
    expect(afterSecond.next_occurrence_at).toBe("2026-11-12T09:00:00.000Z");
    expect(afterSecond.occurrence_seq).toBe(2);
    const completionKeys = (
      getDb()
        .prepare(
          `SELECT occurrence_key FROM task_completions
            WHERE task_id = ? AND status = 'completed'
            ORDER BY occurrence_key`,
        )
        .all(taskId) as Array<{ occurrence_key: string }>
    ).map((row) => row.occurrence_key);
    expect(completionKeys).toEqual([
      "2026-11-10T09:00:00.000Z",
      "2026-11-11T09:00:00.000Z",
    ]);
  });

  it("treats a repeated completed PUT without COMPLETED as idempotent", async () => {
    const uid = "caldav-complete-no-timestamp@example.test";
    const href = "caldav-complete-no-timestamp.ics";
    const created = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "Daily without COMPLETED", [
        "DTSTART:20261110T090000Z",
        "DUE:20261110T090000Z",
        "RRULE:FREQ=DAILY",
      ]),
    });
    expect(created.statusCode).toBe(201);

    const completedBody = vtodo(uid, "Daily without COMPLETED", [
      "DTSTART:20261110T090000Z",
      "DUE:20261110T090000Z",
      "RRULE:FREQ=DAILY",
      "STATUS:COMPLETED",
    ]);
    const completed = await dav("PUT", `/calendars/inbox/${href}`, {
      body: completedBody,
    });
    expect(completed.statusCode).toBe(204);
    const taskId = taskIdForUid(uid);
    const countCompletions = () =>
      (
        getDb()
          .prepare(
            "SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND status = 'completed'",
          )
          .get(taskId) as { n: number }
      ).n;
    expect(countCompletions()).toBe(1);
    const afterFirst = getDb()
      .prepare(
        "SELECT status, next_occurrence_at, occurrence_seq, completed_at FROM tasks WHERE id = ?",
      )
      .get(taskId) as {
      status: string;
      next_occurrence_at: string | null;
      occurrence_seq: number;
      completed_at: string | null;
    };
    expect(afterFirst.status).toBe("open");
    // Without COMPLETED the completion instant defaults to now, so schedule
    // mode advances to the next occurrence after now (not the fixed Nov 11).
    expect(afterFirst.next_occurrence_at).not.toBeNull();
    expect(afterFirst.next_occurrence_at).not.toBe(
      "2026-11-10T09:00:00.000Z",
    );
    expect(afterFirst.occurrence_seq).toBeGreaterThan(0);

    // Replay without the optional COMPLETED timestamp: the occurrence key is
    // derived from the request DUE/DTSTART, so the completed occurrence is
    // recognized even though the stored series has advanced.
    const replay = await dav("PUT", `/calendars/inbox/${href}`, {
      body: completedBody,
    });
    expect(replay.statusCode).toBe(204);
    expect(countCompletions()).toBe(1);
    const afterReplay = getDb()
      .prepare(
        "SELECT status, next_occurrence_at, occurrence_seq, completed_at FROM tasks WHERE id = ?",
      )
      .get(taskId) as {
      status: string;
      next_occurrence_at: string | null;
      occurrence_seq: number;
      completed_at: string | null;
    };
    expect(afterReplay).toEqual(afterFirst);
  });
});

describe("CalDAV PUT full replacement (round 7)", () => {
  it("clears DESCRIPTION, CATEGORIES, PRIORITY, and VALARM when omitted", async () => {
    const uid = "full-replace@example.test";
    const href = "full-replace.ics";
    const create = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "Full replacement v1", [
        "DESCRIPTION:Secret notes",
        "DTSTART:20261110T090000Z",
        "DUE:20261110T100000Z",
        "PRIORITY:1",
        "CATEGORIES:Alpha,Beta",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER:-PT30M",
        "END:VALARM",
      ]),
    });
    expect(create.statusCode).toBe(201);
    const before = await dav("GET", `/calendars/inbox/${href}`);
    expect(before.body).toContain("DESCRIPTION:Secret notes");
    expect(before.body).toContain("PRIORITY:1");
    expect(before.body).toContain("CATEGORIES:Alpha,Beta");
    expect(before.body).toContain("TRIGGER:-PT30M");

    const update = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "Full replacement v2", ["DUE:20261111T100000Z"]),
    });
    expect(update.statusCode).toBe(204);
    const after = await dav("GET", `/calendars/inbox/${href}`);
    expect(after.body).toContain("SUMMARY:Full replacement v2");
    expect(after.body).not.toContain("DESCRIPTION:");
    expect(after.body).not.toContain("CATEGORIES:");
    expect(after.body).toContain("PRIORITY:0");
    expect(after.body).not.toContain("BEGIN:VALARM");

    const row = getDb()
      .prepare(
        "SELECT notes, priority, remind_offset_minutes, remind_at FROM tasks WHERE ical_uid = ?",
      )
      .get(uid) as {
      notes: string | null;
      priority: number;
      remind_offset_minutes: number | null;
      remind_at: string | null;
    };
    expect(row).toEqual({
      notes: null,
      priority: 0,
      remind_offset_minutes: null,
      remind_at: null,
    });
  });

  it("reopens a completed task when STATUS is omitted (create mapping)", async () => {
    const uid = "status-reopen@example.test";
    const href = "status-reopen.ics";
    const create = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "Done via CalDAV", [
        "DUE:20261110T090000Z",
        "STATUS:COMPLETED",
        "COMPLETED:20261110T100000Z",
      ]),
    });
    expect(create.statusCode).toBe(201);
    const done = await dav("GET", `/calendars/inbox/${href}`);
    expect(done.body).toContain("STATUS:COMPLETED");

    const reopen = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "Done via CalDAV", ["DUE:20261110T090000Z"]),
    });
    expect(reopen.statusCode).toBe(204);
    const after = await dav("GET", `/calendars/inbox/${href}`);
    expect(after.body).toContain("STATUS:NEEDS-ACTION");
    expect(after.body).not.toContain("STATUS:COMPLETED");
  });

  it("keeps the earliest VALARM trigger and drops the rest", async () => {
    const uid = "multi-alarm@example.test";
    const href = "multi-alarm.ics";
    const create = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "Raised alarms", [
        "DUE:20261110T100000Z",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER:-PT10M",
        "END:VALARM",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER:-PT60M",
        "END:VALARM",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER;VALUE=DATE-TIME:20261110T093000Z",
        "END:VALARM",
      ]),
    });
    expect(create.statusCode).toBe(201);
    // Instants: -10m -> 09:50, -60m -> 09:00, absolute -> 09:30. Earliest wins.
    const row = getDb()
      .prepare(
        "SELECT remind_offset_minutes, remind_at FROM tasks WHERE ical_uid = ?",
      )
      .get(uid) as { remind_offset_minutes: number | null; remind_at: string | null };
    expect(row.remind_offset_minutes).toBe(-60);
    const get = await dav("GET", `/calendars/inbox/${href}`);
    expect(get.body).toContain("TRIGGER:-PT60M");
    expect(get.body).not.toContain("-PT10M");
    expect(get.body.match(/BEGIN:VALARM/g)).toHaveLength(1);

    // An absolute trigger earlier than every relative one wins as absolute.
    const update = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "Raised alarms", [
        "DUE:20261110T100000Z",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER:-PT10M",
        "END:VALARM",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER;VALUE=DATE-TIME:20261110T090000Z",
        "END:VALARM",
      ]),
    });
    expect(update.statusCode).toBe(204);
    const row2 = getDb()
      .prepare(
        "SELECT remind_offset_minutes, remind_at FROM tasks WHERE ical_uid = ?",
      )
      .get(uid) as { remind_offset_minutes: number | null; remind_at: string | null };
    expect(row2.remind_offset_minutes).toBeNull();
    expect(row2.remind_at).toBe("2026-11-10T09:00:00.000Z");
  });

  it("truncates more than 20 CATEGORIES to the first 20 instead of rejecting", async () => {
    const uid = "many-categories@example.test";
    const href = "many-categories.ics";
    const names = Array.from({ length: 25 }, (_, i) =>
      `Cat${String(i + 1).padStart(2, "0")}`,
    );
    const put = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "Category overflow", [
        `CATEGORIES:${names.join(",")}`,
      ]),
    });
    expect(put.statusCode).toBe(201);
    const get = await dav("GET", `/calendars/inbox/${href}`);
    const categoriesLine = get.body
      .replaceAll("\r\n ", "")
      .split("\r\n")
      .find((line) => line.startsWith("CATEGORIES:"));
    expect(categoriesLine).toBeTruthy();
    const stored = (categoriesLine as string).slice("CATEGORIES:".length).split(",");
    expect(stored).toHaveLength(20);
    expect(stored).toContain("Cat01");
    expect(stored).toContain("Cat20");
    expect(stored).not.toContain("Cat21");
  });

  it("accepts calendar media types, sniffs a missing Content-Type, and 415s the rest", async () => {
    const calendarPuts: Array<[string, string]> = [
      ["ct-calendar.ics", "application/calendar"],
      ["ct-calendar-xml.ics", "application/calendar+xml"],
    ];
    for (const [href, contentType] of calendarPuts) {
      const put = await dav("PUT", `/calendars/inbox/${href}`, {
        body: vtodo(`ct-${href}@example.test`, "Typed PUT", [
          "DUE:20261110T090000Z",
        ]),
        headers: { "content-type": contentType },
      });
      expect(put.statusCode).toBe(201);
    }

    const sniffed = await app.inject({
      method: "PUT",
      url: "/caldav/calendars/inbox/ct-sniff.ics",
      headers: { authorization: `Basic ${basic}` },
      payload: vtodo("ct-sniff@example.test", "Sniffed PUT", [
        "DUE:20261110T090000Z",
      ]),
    });
    expect(sniffed.statusCode).toBe(201);

    const plain = await app.inject({
      method: "PUT",
      url: "/caldav/calendars/inbox/ct-plain.ics",
      headers: {
        authorization: `Basic ${basic}`,
        "content-type": "text/plain",
      },
      payload: vtodo("ct-plain@example.test", "Plain PUT"),
    });
    expect(plain.statusCode).toBe(415);
    expect(plain.body).toBe("");
    const plainStored = await dav("GET", "/calendars/inbox/ct-plain.ics");
    expect(plainStored.statusCode).toBe(404);

    const noSniff = await app.inject({
      method: "PUT",
      url: "/caldav/calendars/inbox/ct-nosniff.ics",
      headers: { authorization: `Basic ${basic}` },
      payload: "not a calendar object",
    });
    expect(noSniff.statusCode).toBe(415);
    expect(noSniff.body).toBe("");
  });
});

describe("CalDAV HEAD and unsupported methods (round 7)", () => {
  it("mirrors GET for resources and 405s collections and roots", async () => {
    const href = "head-resource.ics";
    const put = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo("head-resource@example.test", "Head target", [
        "DUE:20261110T090000Z",
      ]),
    });
    expect(put.statusCode).toBe(201);

    const get = await dav("GET", `/calendars/inbox/${href}`);
    const head = await dav("HEAD", `/calendars/inbox/${href}`);
    expect(head.statusCode).toBe(200);
    expect(head.headers["etag"]).toBe(get.headers["etag"]);
    expect(String(head.headers["content-type"])).toContain("text/calendar");
    expect(head.headers["content-length"]).toBe(
      String(Buffer.byteLength(get.body, "utf8")),
    );
    expect(head.body).toBe("");

    const headCollection = await dav("HEAD", "/calendars/inbox/");
    expect(headCollection.statusCode).toBe(405);
    expect(String(headCollection.headers["allow"])).toContain("PROPFIND");
    expect(headCollection.body).toBe("");
    expect(headCollection.headers["dav"]).toBe("1, calendar-access, sync-collection");

    for (const path of ["/", "/principal/", "/calendars/"]) {
      const headRoot = await dav("HEAD", path);
      expect(headRoot.statusCode).toBe(405);
      expect(headRoot.body).toBe("");
    }

    const headMissing = await dav("HEAD", "/calendars/inbox/head-missing.ics");
    expect(headMissing.statusCode).toBe(404);
    expect(headMissing.body).toBe("");
  });

  it("preserves the well-known 301 for HEAD", async () => {
    const res = await app.inject({ method: "HEAD", url: "/.well-known/caldav" });
    expect(res.statusCode).toBe(301);
    expect(res.headers["location"]).toBe("/caldav/");
  });

  it("answers COPY/LOCK and POST/PATCH on resources with an empty 501", async () => {
    for (const method of ["COPY", "LOCK", "POST", "PATCH"] as const) {
      const res = await dav(method, "/calendars/inbox/head-resource.ics", {
        body:
          method === "LOCK"
            ? '<d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope></d:lockinfo>'
            : method === "POST" || method === "PATCH"
              ? vtodo("head-resource@example.test", "Nope")
              : undefined,
      });
      expect(res.statusCode).toBe(501);
      expect(res.body).toBe("");
      expect(res.headers["dav"]).toBe("1, calendar-access, sync-collection");
    }
    // PUT to a collection stays 405 (unchanged).
    const putCollection = await dav("PUT", "/calendars/inbox/", {
      body: vtodo("head-resource@example.test", "Collection PUT"),
    });
    expect(putCollection.statusCode).toBe(405);
  });

  it("emits exactly one displayname on the /caldav/ root", async () => {
    const res = await dav("PROPFIND", "/", { body: PROPFIND_BODY });
    expect(res.statusCode).toBe(207);
    expect(res.body.split("<d:displayname>").length - 1).toBe(1);
    expect(res.body).toContain("<d:displayname>Morrow CalDAV</d:displayname>");
  });
});

describe("CalDAV malformed DAV bodies (round 7)", () => {
  it("rejects a malformed MKCALENDAR body with 400 instead of slug-creating", async () => {
    const res = await dav("MKCALENDAR", "/calendars/badxml-round7/", {
      body: "<d:mkcalendar><d:set>",
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toBe("");
    const lists = await api("GET", "/api/lists");
    const names = (
      lists.json() as { lists: Array<{ name: string }> }
    ).lists.map((row) => row.name);
    expect(names).not.toContain("badxml-round7");
  });

  it("rejects malformed REPORT XML with 400 but keeps 403 for unsupported reports", async () => {
    const malformed = await dav("REPORT", "/calendars/inbox/", {
      body: "<cal:calendar-query><cal:filter>",
      headers: { "content-type": "application/xml" },
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.body).toBe("");

    const unsupported = await dav("REPORT", "/calendars/inbox/", {
      body: '<d:expand-property xmlns:d="DAV:"/>',
      headers: { "content-type": "application/xml" },
    });
    expect(unsupported.statusCode).toBe(403);
    expect(unsupported.body).toContain("supported-report");
  });
});

describe("CalDAV calendar-query time-range (round 7)", () => {
  const query = (range: string) =>
    dav("REPORT", "/calendars/inbox/", {
      body: [
        '<cal:calendar-query xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">',
        "<d:prop><d:getetag/><cal:calendar-data/></d:prop>",
        `<cal:filter><cal:comp-filter name="VCALENDAR"><cal:comp-filter name="VTODO"><cal:time-range ${range}/></cal:comp-filter></cal:comp-filter></cal:filter>`,
        "</cal:calendar-query>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });

  it("filters by [DTSTART, DUE) overlap with inclusive start / exclusive end", async () => {
    const timed = await dav("PUT", "/calendars/inbox/tr-timed.ics", {
      body: vtodo("tr-timed@example.test", "TR timed interval", [
        "DTSTART:20260110T090000Z",
        "DUE:20260110T100000Z",
      ]),
    });
    expect(timed.statusCode).toBe(201);
    const point = await dav("PUT", "/calendars/inbox/tr-point.ics", {
      body: vtodo("tr-point@example.test", "TR point task", [
        "DTSTART:20260120T090000Z",
      ]),
    });
    expect(point.statusCode).toBe(201);
    const allDay = await dav("PUT", "/calendars/inbox/tr-allday.ics", {
      body: vtodo("tr-allday@example.test", "TR all-day task", [
        "DTSTART;VALUE=DATE:20260115",
        "DUE;VALUE=DATE:20260116",
      ]),
    });
    expect(allDay.statusCode).toBe(201);

    // Interval ending exactly at the range start does not match.
    const endsAtStart = await query(
      'start="20260110T100000Z" end="20260111T000000Z"',
    );
    expect(endsAtStart.statusCode).toBe(207);
    expect(endsAtStart.body).not.toContain("SUMMARY:TR timed interval");

    // Interval starting exactly at the range end does not match.
    const startsAtEnd = await query(
      'start="20260101T000000Z" end="20260110T090000Z"',
    );
    expect(startsAtEnd.body).not.toContain("SUMMARY:TR timed interval");

    // A range straddling the interval matches.
    const straddle = await query(
      'start="20260110T093000Z" end="20260110T094500Z"',
    );
    expect(straddle.body).toContain("SUMMARY:TR timed interval");

    // Open end: everything from the start bound on.
    const openEnd = await query('start="20260110T093000Z"');
    expect(openEnd.body).toContain("SUMMARY:TR timed interval");

    // Point task (no DUE): matched at the inclusive range start...
    const pointAtStart = await query(
      'start="20260120T090000Z" end="20260121T000000Z"',
    );
    expect(pointAtStart.body).toContain("SUMMARY:TR point task");
    // ...and excluded at the exclusive range end.
    const pointAtEnd = await query(
      'start="20260119T000000Z" end="20260120T090000Z"',
    );
    expect(pointAtEnd.body).not.toContain("SUMMARY:TR point task");

    // All-day DATE values use midnight boundaries: [Jan15, Jan16) matches
    // the Jan15 query day, and the interval has ended by Jan16.
    const allDayWindow = await query(
      'start="20260115T000000Z" end="20260116T000000Z"',
    );
    expect(allDayWindow.body).toContain("SUMMARY:TR all-day task");
    const allDayAfter = await query(
      'start="20260116T000000Z" end="20260117T000000Z"',
    );
    expect(allDayAfter.body).not.toContain("SUMMARY:TR all-day task");
  });

  it("expands a recurring timed series: instance inside, outside, straddling", async () => {
    const put = await dav("PUT", "/calendars/inbox/trr-timed-daily.ics", {
      body: vtodo("trr-timed-daily@example.test", "TRR daily timed series", [
        "DTSTART:20260105T090000Z",
        "DUE:20260105T100000Z",
        "RRULE:FREQ=DAILY;COUNT=10",
      ]),
    });
    expect(put.statusCode).toBe(201);

    // The Jan12 occurrence (09:00-10:00Z) is inside the Jan12 day window
    // even though the base DTSTART interval is Jan5.
    const jan12 = await query(
      'start="20260112T000000Z" end="20260113T000000Z"',
    );
    expect(jan12.statusCode).toBe(207);
    expect(jan12.body).toContain("SUMMARY:TRR daily timed series");

    const jan5 = await query(
      'start="20260105T000000Z" end="20260106T000000Z"',
    );
    expect(jan5.body).toContain("SUMMARY:TRR daily timed series");

    // COUNT=10 from Jan5 ends Jan14; Jan15 and February are fully outside.
    const jan15 = await query(
      'start="20260115T000000Z" end="20260116T000000Z"',
    );
    expect(jan15.body).not.toContain("SUMMARY:TRR daily timed series");
    const february = await query(
      'start="20260201T000000Z" end="20260202T000000Z"',
    );
    expect(february.body).not.toContain("SUMMARY:TRR daily timed series");

    // A window inside the Jan12 instance (straddling its DUE) matches.
    const inside = await query(
      'start="20260112T093000Z" end="20260112T094500Z"',
    );
    expect(inside.body).toContain("SUMMARY:TRR daily timed series");

    // The Jan12 instance ends exactly at the range start, and the next
    // instance starts after the range end, so this window misses.
    const endsAtStart = await query(
      'start="20260112T100000Z" end="20260113T000000Z"',
    );
    expect(endsAtStart.body).not.toContain("SUMMARY:TRR daily timed series");

    // Open-ended ranges with an RRULE.
    const openEnd = await query('start="20260112T093000Z"');
    expect(openEnd.body).toContain("SUMMARY:TRR daily timed series");
    const openStart = await query('end="20260106T000000Z"');
    expect(openStart.body).toContain("SUMMARY:TRR daily timed series");
    const openStartBefore = await query('end="20260105T000000Z"');
    expect(openStartBefore.body).not.toContain(
      "SUMMARY:TRR daily timed series",
    );

    // DATE bounds and a fully open time-range.
    const dateBounds = await query('start="20260112" end="20260113"');
    expect(dateBounds.body).toContain("SUMMARY:TRR daily timed series");
    const bothOpen = await query("");
    expect(bothOpen.statusCode).toBe(207);
    expect(bothOpen.body).toContain("SUMMARY:TRR daily timed series");
  });

  it("expands a DTSTART-only recurring series as point occurrences", async () => {
    const put = await dav("PUT", "/calendars/inbox/trr-point-daily.ics", {
      body: vtodo("trr-point-daily@example.test", "TRR daily point series", [
        "DTSTART:20260105T090000Z",
        "RRULE:FREQ=DAILY;COUNT=10",
      ]),
    });
    expect(put.statusCode).toBe(201);

    const atPoint = await query(
      'start="20260107T090000Z" end="20260107T100000Z"',
    );
    expect(atPoint.body).toContain("SUMMARY:TRR daily point series");
    const pointAtEnd = await query(
      'start="20260107T080000Z" end="20260107T090000Z"',
    );
    expect(pointAtEnd.body).not.toContain("SUMMARY:TRR daily point series");
    const afterCount = await query(
      'start="20260115T000000Z" end="20260116T000000Z"',
    );
    expect(afterCount.body).not.toContain("SUMMARY:TRR daily point series");
  });

  it("expands all-day recurring series (DATE occurrence, DUE duration / next day)", async () => {
    const withDue = await dav("PUT", "/calendars/inbox/trr-allday-daily.ics", {
      body: vtodo("trr-allday-daily@example.test", "TRR daily allday series", [
        "DTSTART;VALUE=DATE:20260105",
        "DUE;VALUE=DATE:20260106",
        "RRULE:FREQ=DAILY;COUNT=5",
      ]),
    });
    expect(withDue.statusCode).toBe(201);
    const dateOnly = await dav(
      "PUT",
      "/calendars/inbox/trr-allday-dateonly.ics",
      {
        body: vtodo(
          "trr-allday-dateonly@example.test",
          "TRR daily allday date-only series",
          [
            "DTSTART;VALUE=DATE:20260105",
            "RRULE:FREQ=DAILY;COUNT=5",
          ],
        ),
      },
    );
    expect(dateOnly.statusCode).toBe(201);

    // Jan7 is the third daily occurrence for both series.
    const jan7Day = await query(
      'start="20260107T000000Z" end="20260108T000000Z"',
    );
    expect(jan7Day.body).toContain("SUMMARY:TRR daily allday series");
    expect(jan7Day.body).toContain("SUMMARY:TRR daily allday date-only series");

    // Midday on Jan7 still overlaps the DATE occurrence (end = next day),
    // for both the DUE-after-DTSTART and the DTSTART-only shapes.
    const jan7Midday = await query(
      'start="20260107T120000Z" end="20260107T130000Z"',
    );
    expect(jan7Midday.body).toContain("SUMMARY:TRR daily allday series");
    expect(jan7Midday.body).toContain("SUMMARY:TRR daily allday date-only series");

    // COUNT=5 ends Jan9.
    const jan10 = await query(
      'start="20260110T000000Z" end="20260111T000000Z"',
    );
    expect(jan10.body).not.toContain("SUMMARY:TRR daily allday series");
    expect(jan10.body).not.toContain(
      "SUMMARY:TRR daily allday date-only series",
    );
  });

  it("honours UNTIL-bounded series fully before the window", async () => {
    const put = await dav("PUT", "/calendars/inbox/trr-until-daily.ics", {
      body: vtodo("trr-until-daily@example.test", "TRR daily until series", [
        "DTSTART:20260105T090000Z",
        "DUE:20260105T100000Z",
        "RRULE:FREQ=DAILY;UNTIL=20260107T090000Z",
      ]),
    });
    expect(put.statusCode).toBe(201);

    const jan7 = await query(
      'start="20260107T000000Z" end="20260108T000000Z"',
    );
    expect(jan7.body).toContain("SUMMARY:TRR daily until series");
    const jan8 = await query(
      'start="20260108T000000Z" end="20260109T000000Z"',
    );
    expect(jan8.body).not.toContain("SUMMARY:TRR daily until series");
  });

  it("excludes an EXDATE instance but not its neighbours", async () => {
    const put = await dav("PUT", "/calendars/inbox/trr-exdate-daily.ics", {
      body: vtodo("trr-exdate-daily@example.test", "TRR daily exdate series", [
        "DTSTART:20260105T090000Z",
        "DUE:20260105T100000Z",
        "RRULE:FREQ=DAILY;COUNT=10",
        "EXDATE:20260106T090000Z",
      ]),
    });
    expect(put.statusCode).toBe(201);

    // The cancelled EXDATE exception is a separate ~ex- resource sharing
    // the base UID/SUMMARY, so href (not SUMMARY) distinguishes the two.
    const hrefTag = (href: string) =>
      `<d:href>/caldav/calendars/inbox/${href}</d:href>`;
    const exceptionHrefFor = (uid: string): string => {
      const row = getDb()
        .prepare(
          `SELECT e.caldav_href FROM task_recurrence_exceptions e
             JOIN tasks t ON t.id = e.task_id
            WHERE t.ical_uid = ? AND e.deleted_at IS NULL
            ORDER BY e.recurrence_id LIMIT 1`,
        )
        .get(uid) as { caldav_href: string } | undefined;
      if (!row) throw new Error(`no exception for ${uid}`);
      return row.caldav_href;
    };
    const baseHref = "trr-exdate-daily.ics";
    const exceptionHref = exceptionHrefFor("trr-exdate-daily@example.test");
    expect(exceptionHref).toMatch(/^trr-exdate-daily~ex-[0-9a-f]+\.ics$/);

    // Jan5 09:00-10:00Z is the base interval: only the base matches. The
    // cancelled exception (RECURRENCE-ID Jan6, DTSTART inherited from the
    // base) must not shadow it here.
    const jan5 = await query(
      'start="20260105T090000Z" end="20260105T100000Z"',
    );
    expect(jan5.body).toContain(hrefTag(baseHref));
    expect(jan5.body).not.toContain(hrefTag(exceptionHref));

    // Jan6: the base series instance is excluded, and the exception
    // resource matches its own RECURRENCE-ID slot as the cancelled
    // instance (exactly one SUMMARY — the exception's, with no base).
    const jan6 = await query(
      'start="20260106T000000Z" end="20260107T000000Z"',
    );
    expect(jan6.body).not.toContain(hrefTag(baseHref));
    expect(jan6.body).toContain(hrefTag(exceptionHref));
    expect(jan6.body).toContain("RECURRENCE-ID:20260106T090000Z");
    expect(jan6.body).toContain("STATUS:CANCELLED");
    expect(
      jan6.body.match(/SUMMARY:TRR daily exdate series/g),
    ).toHaveLength(1);
    const jan7 = await query(
      'start="20260107T000000Z" end="20260108T000000Z"',
    );
    expect(jan7.body).toContain(hrefTag(baseHref));
    expect(jan7.body).not.toContain(hrefTag(exceptionHref));

    // All-day EXDATE keys are DATE occurrence keys.
    const allDayPut = await dav(
      "PUT",
      "/calendars/inbox/trr-exdate-allday.ics",
      {
        body: vtodo(
          "trr-exdate-allday@example.test",
          "TRR daily exdate allday series",
          [
            "DTSTART;VALUE=DATE:20260105",
            "DUE;VALUE=DATE:20260106",
            "RRULE:FREQ=DAILY;COUNT=5",
            "EXDATE;VALUE=DATE:20260107",
          ],
        ),
      },
    );
    expect(allDayPut.statusCode).toBe(201);
    const allDayBaseHref = "trr-exdate-allday.ics";
    const allDayExceptionHref = exceptionHrefFor(
      "trr-exdate-allday@example.test",
    );
    // Jan7: base instance excluded; the cancelled exception matches its
    // DATE RECURRENCE-ID slot as the only resource for this series.
    const allDayJan7 = await query(
      'start="20260107T000000Z" end="20260108T000000Z"',
    );
    expect(allDayJan7.body).not.toContain(hrefTag(allDayBaseHref));
    expect(allDayJan7.body).toContain(hrefTag(allDayExceptionHref));
    expect(allDayJan7.body).toContain("STATUS:CANCELLED");
    expect(
      allDayJan7.body.match(/SUMMARY:TRR daily exdate allday series/g),
    ).toHaveLength(1);
    const allDayJan8 = await query(
      'start="20260108T000000Z" end="20260109T000000Z"',
    );
    expect(allDayJan8.body).toContain(hrefTag(allDayBaseHref));
    expect(allDayJan8.body).not.toContain(hrefTag(allDayExceptionHref));
  });

  it("matches a TZID EXDATE exception by its RECURRENCE-ID slot, not the base interval", async () => {
    const hrefTag = (href: string) =>
      `<d:href>/caldav/calendars/inbox/${href}</d:href>`;
    const put = await dav("PUT", "/calendars/inbox/trr-exdate-tzid.ics", {
      body: vtodo("trr-exdate-tzid@example.test", "TRR daily exdate tzid series", [
        "DTSTART;TZID=America/New_York:20260105T040000",
        "DUE;TZID=America/New_York:20260105T050000",
        "RRULE:FREQ=DAILY;COUNT=5",
        "EXDATE;TZID=America/New_York:20260106T040000",
      ]),
    });
    expect(put.statusCode).toBe(201);
    const row = getDb()
      .prepare(
        `SELECT e.caldav_href FROM task_recurrence_exceptions e
           JOIN tasks t ON t.id = e.task_id
          WHERE t.ical_uid = ? AND e.deleted_at IS NULL
          ORDER BY e.recurrence_id LIMIT 1`,
      )
      .get("trr-exdate-tzid@example.test") as
      | { caldav_href: string }
      | undefined;
    expect(row).toBeDefined();
    const baseHref = "trr-exdate-tzid.ics";
    const exceptionHref = row!.caldav_href;

    // 04:00-05:00 EST is 09:00-10:00Z each day. The base interval (Jan5)
    // must not pull in the Jan6 exception resource.
    const jan5 = await query(
      'start="20260105T090000Z" end="20260105T100000Z"',
    );
    expect(jan5.body).toContain(hrefTag(baseHref));
    expect(jan5.body).not.toContain(hrefTag(exceptionHref));

    // Its Jan6 slot: exception only, as the cancelled instance, with the
    // TZID RECURRENCE-ID serialization; the base instance stays excluded.
    const jan6 = await query(
      'start="20260106T090000Z" end="20260106T100000Z"',
    );
    expect(jan6.body).not.toContain(hrefTag(baseHref));
    expect(jan6.body).toContain(hrefTag(exceptionHref));
    expect(jan6.body).toContain(
      "RECURRENCE-ID;TZID=America/New_York:20260106T040000",
    );
    expect(jan6.body).toContain("STATUS:CANCELLED");

    const jan7 = await query(
      'start="20260107T090000Z" end="20260107T100000Z"',
    );
    expect(jan7.body).toContain(hrefTag(baseHref));
    expect(jan7.body).not.toContain(hrefTag(exceptionHref));

    // A full query with no time-range still lists each resource once.
    const full = await dav("REPORT", "/calendars/inbox/", {
      body: [
        '<cal:calendar-query xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">',
        "<d:prop><d:getetag/><cal:calendar-data/></d:prop>",
        '<cal:filter><cal:comp-filter name="VCALENDAR"><cal:comp-filter name="VTODO"/></cal:comp-filter></cal:filter>',
        "</cal:calendar-query>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });
    expect(full.statusCode).toBe(207);
    expect(full.body.split(hrefTag(baseHref)).length - 1).toBe(1);
    expect(full.body.split(hrefTag(exceptionHref)).length - 1).toBe(1);
  });

  it("keeps matching a moved override on its DTSTART/DUE (Jan8 -> Jan12)", async () => {
    const hrefTag = (href: string) =>
      `<d:href>/caldav/calendars/inbox/${href}</d:href>`;
    const baseHref = "trr-moved-series.ics";
    const overrideHref = "trr-moved-override.ics";
    const series = await dav("PUT", `/calendars/inbox/${baseHref}`, {
      body: vtodo("trr-moved@example.test", "TRR moved series", [
        "DTSTART:20260105T090000Z",
        "DUE:20260105T100000Z",
        "RRULE:FREQ=DAILY;COUNT=10",
      ]),
    });
    expect(series.statusCode).toBe(201);
    const moved = await dav("PUT", `/calendars/inbox/${overrideHref}`, {
      body: vtodo("trr-moved@example.test", "TRR moved instance Jan12", [
        "RECURRENCE-ID:20260108T090000Z",
        "DTSTART:20260112T090000Z",
        "DUE:20260112T100000Z",
      ]),
    });
    expect(moved.statusCode).toBe(201);

    // Jan8 slot: the base instance is replaced by the override, and the
    // override itself has moved away, so neither href matches.
    const jan8 = await query(
      'start="20260108T090000Z" end="20260108T100000Z"',
    );
    expect(jan8.body).not.toContain(hrefTag(baseHref));
    expect(jan8.body).not.toContain(hrefTag(overrideHref));

    // Jan12: the regular Jan12 series instance and the moved override
    // (patched DTSTART/DUE) both match, exactly as before.
    const jan12 = await query(
      'start="20260112T090000Z" end="20260112T100000Z"',
    );
    expect(jan12.body).toContain(hrefTag(baseHref));
    expect(jan12.body).toContain(hrefTag(overrideHref));

    // The base interval window still matches the base only.
    const jan5 = await query(
      'start="20260105T090000Z" end="20260105T100000Z"',
    );
    expect(jan5.body).toContain(hrefTag(baseHref));
    expect(jan5.body).not.toContain(hrefTag(overrideHref));
  });

  it("excludes an overridden (RECURRENCE-ID) instance from the base series", async () => {
    const series = await dav("PUT", "/calendars/inbox/trr-override-series.ics", {
      body: vtodo("trr-override@example.test", "TRR override series", [
        "DTSTART:20260105T090000Z",
        "DUE:20260105T100000Z",
        "RRULE:FREQ=DAILY;COUNT=5",
      ]),
    });
    expect(series.statusCode).toBe(201);
    const moved = await dav("PUT", "/calendars/inbox/trr-override-moved.ics", {
      body: vtodo("trr-override@example.test", "TRR override moved instance", [
        "RECURRENCE-ID:20260107T090000Z",
        "DTSTART:20260107T150000Z",
        "DUE:20260107T160000Z",
      ]),
    });
    expect(moved.statusCode).toBe(201);

    // The original Jan7 09:00 instance no longer exists on the base series.
    const originalSlot = await query(
      'start="20260107T090000Z" end="20260107T100000Z"',
    );
    expect(originalSlot.body).not.toContain("SUMMARY:TRR override series");
    expect(originalSlot.body).not.toContain(
      "SUMMARY:TRR override moved instance",
    );

    // The override resource matches on its own (moved) DTSTART/DUE.
    const movedSlot = await query(
      'start="20260107T150000Z" end="20260107T160000Z"',
    );
    expect(movedSlot.body).toContain("SUMMARY:TRR override moved instance");
  });

  it("expands TZID recurring series across a DST transition via UTC instants", async () => {
    const put = await dav("PUT", "/calendars/inbox/trr-tzid-dst.ics", {
      body: vtodo("trr-tzid-dst@example.test", "TRR tzid dst series", [
        "DTSTART;TZID=America/New_York:20260307T090000",
        "DUE;TZID=America/New_York:20260307T100000",
        "RRULE:FREQ=DAILY;COUNT=5",
      ]),
    });
    expect(put.statusCode).toBe(201);

    // Mar7 is EST (09:00 = 14:00Z); after the Mar8 spring-forward, Mar9
    // 09:00 EDT = 13:00Z.
    const preDst = await query(
      'start="20260307T140000Z" end="20260307T150000Z"',
    );
    expect(preDst.body).toContain("SUMMARY:TRR tzid dst series");
    const postDst = await query(
      'start="20260309T130000Z" end="20260309T140000Z"',
    );
    expect(postDst.body).toContain("SUMMARY:TRR tzid dst series");
    const postDstOldOffset = await query(
      'start="20260309T140000Z" end="20260309T150000Z"',
    );
    expect(postDstOldOffset.body).not.toContain("SUMMARY:TRR tzid dst series");
  });

  it("rejects unparseable and inverted time-range bounds with 400 valid-calendar-query", async () => {
    const badStart = await query(
      'start="not-a-date" end="20260113T000000Z"',
    );
    expect(badStart.statusCode).toBe(400);
    expect(badStart.body).toContain("valid-calendar-query");

    const badEnd = await query(
      'start="20260112T000000Z" end="not-a-date"',
    );
    expect(badEnd.statusCode).toBe(400);
    expect(badEnd.body).toContain("valid-calendar-query");

    const invalidCalendarDate = await query(
      'start="20260230T000000Z" end="20260301T000000Z"',
    );
    expect(invalidCalendarDate.statusCode).toBe(400);
    expect(invalidCalendarDate.body).toContain("valid-calendar-query");

    const inverted = await query(
      'start="20260113T000000Z" end="20260112T000000Z"',
    );
    expect(inverted.statusCode).toBe(400);
    expect(inverted.body).toContain("valid-calendar-query");

    const empty = await query(
      'start="20260112T000000Z" end="20260112T000000Z"',
    );
    expect(empty.statusCode).toBe(400);
    expect(empty.body).toContain("valid-calendar-query");
  });
});

describe("CalDAV review-wave regressions", () => {
  const reportQuery = (range: string) =>
    dav("REPORT", "/calendars/inbox/", {
      body: [
        '<cal:calendar-query xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">',
        "<d:prop><d:getetag/><cal:calendar-data/></d:prop>",
        `<cal:filter><cal:comp-filter name="VCALENDAR"><cal:comp-filter name="VTODO"><cal:time-range ${range}/></cal:comp-filter></cal:comp-filter></cal:filter>`,
        "</cal:calendar-query>",
      ].join(""),
      headers: { "content-type": "application/xml" },
    });

  it("preserves recurring progress on non-schedule edits and advances later completions", async () => {
    const uid = "rw-progress@example.test";
    const href = "/calendars/inbox/rw-progress.ics";
    const baseLines = [
      "DTSTART:20261110T090000Z",
      "DUE:20261110T093000Z",
      "RRULE:FREQ=DAILY;COUNT=5",
    ];
    expect(
      (
        await dav("PUT", href, {
          body: vtodo(uid, "RW progress", baseLines),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", href, {
          body: vtodo(uid, "RW progress", [
            ...baseLines,
            "STATUS:COMPLETED",
            "COMPLETED:20261110T090500Z",
          ]),
        })
      ).statusCode,
    ).toBe(204);
    const taskId = taskIdForUid(uid);
    const rowAfterFirst = getDb()
      .prepare(
        "SELECT next_occurrence_at, occurrence_seq, status FROM tasks WHERE id = ?",
      )
      .get(taskId) as {
      next_occurrence_at: string | null;
      occurrence_seq: number;
      status: string;
    };
    expect(rowAfterFirst).toEqual({
      next_occurrence_at: "2026-11-11T09:00:00.000Z",
      occurrence_seq: 1,
      status: "open",
    });

    const current = await dav("GET", href);
    expect(current.statusCode).toBe(200);
    const edited = current.body.replace(
      /^SUMMARY:.*$/m,
      "SUMMARY:RW progress edited",
    );
    expect(edited).not.toBe(current.body);
    expect((await dav("PUT", href, { body: edited })).statusCode).toBe(204);
    const rowAfterEdit = getDb()
      .prepare(
        "SELECT next_occurrence_at, occurrence_seq, status, title FROM tasks WHERE id = ?",
      )
      .get(taskId) as {
      next_occurrence_at: string | null;
      occurrence_seq: number;
      status: string;
      title: string;
    };
    expect(rowAfterEdit.title).toBe("RW progress edited");
    expect(rowAfterEdit.next_occurrence_at).toBe(
      "2026-11-11T09:00:00.000Z",
    );
    expect(rowAfterEdit.occurrence_seq).toBe(1);
    expect(rowAfterEdit.status).toBe("open");

    expect(
      (
        await dav("PUT", href, {
          body: vtodo(uid, "RW progress edited", [
            ...baseLines,
            "STATUS:COMPLETED",
            "COMPLETED:20261111T090500Z",
          ]),
        })
      ).statusCode,
    ).toBe(204);
    const rowAfterSecond = getDb()
      .prepare(
        "SELECT next_occurrence_at, occurrence_seq FROM tasks WHERE id = ?",
      )
      .get(taskId) as {
      next_occurrence_at: string | null;
      occurrence_seq: number;
    };
    expect(rowAfterSecond.next_occurrence_at).toBe(
      "2026-11-12T09:00:00.000Z",
    );
    expect(rowAfterSecond.occurrence_seq).toBe(2);
  });

  it("rejects zero and overflowing COUNT instead of creating an infinite series", async () => {
    for (const [index, rule] of [
      "RRULE:FREQ=DAILY;COUNT=0",
      "RRULE:FREQ=DAILY;COUNT=99999999999999999999",
    ].entries()) {
      const uid = `rw-count-${index}@example.test`;
      const href = `/calendars/inbox/rw-count-${index}.ics`;
      const put = await dav("PUT", href, {
        body: vtodo(uid, "Bad count", [
          "DTSTART:20261110T090000Z",
          "DUE:20261110T093000Z",
          rule,
        ]),
      });
      expect(put.statusCode).toBe(400);
      expect(
        getDb()
          .prepare("SELECT 1 AS found FROM tasks WHERE ical_uid = ?")
          .get(uid),
      ).toBeUndefined();
    }
  });

  it("canonicalizes all-day EXDATE and RECURRENCE-ID datetime keys to dates", async () => {
    const uid = "rw-allday-exdate@example.test";
    const href = "/calendars/inbox/rw-allday-exdate.ics";
    const put = await dav("PUT", href, {
      body: vtodo(uid, "RW all-day EXDATE", [
        "DTSTART;VALUE=DATE:20260115",
        "DUE;VALUE=DATE:20260115",
        "RRULE:FREQ=DAILY;COUNT=3",
        "EXDATE:20260116T090000Z",
      ]),
    });
    expect(put.statusCode).toBe(201);
    const taskId = taskIdForUid(uid);
    expect(
      liveExceptionRows(taskId).map((row) => row["recurrence_id"]),
    ).toEqual(["2026-01-16"]);
    const base = await dav("GET", href);
    expect(base.body).toContain("EXDATE;VALUE=DATE:20260116");
    // The cancelled occurrence is excluded from the base expansion, while the
    // exception resource itself matches the Jan 16 range.
    const range = await reportQuery(
      'start="20260116T000000Z" end="20260117T000000Z"',
    );
    expect(range.statusCode).toBe(207);
    expect(range.body.match(/SUMMARY:RW all-day EXDATE/g) ?? []).toHaveLength(
      1,
    );
    expect(range.body).toContain("RECURRENCE-ID;VALUE=DATE:20260116");
    expect(range.body).toContain("STATUS:CANCELLED");
  });

  it("honors DURATION and preserves TZID on an exception PUT", async () => {
    const uid = "rw-ex-duration-tz@example.test";
    const seriesHref = "/calendars/inbox/rw-ex-series.ics";
    const exceptionHref = "/calendars/inbox/rw-ex-override.ics";
    expect(
      (
        await dav("PUT", seriesHref, {
          body: vtodo(uid, "RW override series", [
            "DTSTART:20260115T140000Z",
            "DUE:20260115T150000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const overrideText = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Morrow test//EN",
      "BEGIN:VTODO",
      `UID:${uid}`,
      "RECURRENCE-ID;TZID=America/New_York:20260116T090000",
      "SUMMARY:RW override",
      "DTSTART;TZID=America/New_York:20260116T100000",
      "DURATION:PT1H",
      "STATUS:NEEDS-ACTION",
      "END:VTODO",
      "END:VCALENDAR",
    ].join("\r\n");
    const put = await dav("PUT", exceptionHref, { body: overrideText });
    expect(put.statusCode).toBe(201);
    const got = await dav("GET", exceptionHref);
    expect(got.statusCode).toBe(200);
    expect(got.body).toContain(
      "RECURRENCE-ID;TZID=America/New_York:20260116T090000",
    );
    expect(got.body).toContain("DUE;TZID=America/New_York:20260116T110000");
  });

  it("journals exception updates when inherited base fields change", async () => {
    const uid = "rw-inherit-sync@example.test";
    const seriesHref = "/calendars/inbox/rw-inherit-series.ics";
    const overrideHref = "/calendars/inbox/rw-inherit-override.ics";
    const baseLines = [
      "DTSTART:20260115T090000Z",
      "DUE:20260115T093000Z",
      "RRULE:FREQ=DAILY;COUNT=3",
    ];
    expect(
      (
        await dav("PUT", seriesHref, {
          body: vtodo(uid, "RW inherited title", baseLines),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dav("PUT", overrideHref, {
          body: vtodo(uid, "RW inherited title", [
            "RECURRENCE-ID:20260116T090000Z",
            "STATUS:NEEDS-ACTION",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const taskId = taskIdForUid(uid);
    const initial = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(""),
      headers: { "content-type": "application/xml" },
    });
    expect(initial.statusCode).toBe(207);
    const token = syncTokenOf(initial.body);
    expect(token).toBeTruthy();
    const seqBefore = (
      getDb()
        .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM caldav_changes")
        .get() as { seq: number }
    ).seq;
    expect(
      (
        await dav("PUT", seriesHref, {
          body: vtodo(uid, "RW inherited title v2", baseLines),
        })
      ).statusCode,
    ).toBe(204);
    const exceptionChanges = getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM caldav_changes
          WHERE exception_id IS NOT NULL AND task_id = ? AND seq > ?`,
      )
      .get(taskId, seqBefore) as { n: number };
    expect(exceptionChanges.n).toBeGreaterThan(0);
    const delta = await dav("REPORT", "/calendars/inbox/", {
      body: syncBody(token),
      headers: { "content-type": "application/xml" },
    });
    expect(delta.statusCode).toBe(207);
    expect(delta.body).toContain("rw-inherit-override.ics");
  });

  it("rejects UID line-break injection and unclosed VTODO bodies", async () => {
    const injected = await dav("PUT", "/calendars/inbox/rw-uid-inject.ics", {
      body: vtodo("rw-inject\\nSTATUS:CANCELLED@example.test", "Injected", [
        "DTSTART:20261110T090000Z",
      ]),
    });
    expect(injected.statusCode).toBe(400);

    const unclosed = await dav("PUT", "/calendars/inbox/rw-unclosed.ics", {
      body: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VTODO",
        "UID:rw-unclosed@example.test",
        "SUMMARY:Unclosed",
      ].join("\r\n"),
    });
    expect(unclosed.statusCode).toBe(400);
    expect(
      getDb()
        .prepare("SELECT 1 AS found FROM tasks WHERE ical_uid = ?")
        .get("rw-unclosed@example.test"),
    ).toBeUndefined();
  });

  it("keeps ICS import equal-SEQUENCE idempotency for normalized recurring tasks", async () => {
    const timedUid = "rw-import-timed@example.test";
    const timedBody = vtodo(timedUid, "RW import timed", [
      "DTSTART:20261110T090000Z",
      "DUE:20261110T093000Z",
      "RRULE:FREQ=DAILY;COUNT=2",
      "SEQUENCE:3",
    ]);
    expect(
      (
        await dav("PUT", "/calendars/inbox/rw-import-timed.ics", {
          body: timedBody,
        })
      ).statusCode,
    ).toBe(201);

    const allDayUid = "rw-import-allday@example.test";
    const allDayBody = vtodo(allDayUid, "RW import all-day", [
      "DTSTART;VALUE=DATE:20261110",
      "DUE;VALUE=DATE:20261110",
      "RRULE:FREQ=DAILY;COUNT=2",
      "SEQUENCE:2",
    ]);
    expect(
      (
        await dav("PUT", "/calendars/inbox/rw-import-allday.ics", {
          body: allDayBody,
        })
      ).statusCode,
    ).toBe(201);

    const calendar = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Morrow test//EN",
      "BEGIN:VTODO",
      ...timedBody.split("\r\n").slice(4, -2),
      "END:VTODO",
      "BEGIN:VTODO",
      ...allDayBody.split("\r\n").slice(4, -2),
      "END:VTODO",
      "END:VCALENDAR",
    ].join("\r\n");
    const imported = await app.inject({
      method: "POST",
      url: "/api/import/ics",
      headers: {
        cookie,
        "content-type": "text/calendar; charset=utf-8",
      },
      payload: calendar,
    });
    expect(imported.statusCode).toBe(200);
    const json = imported.json() as {
      totals: { imported: number; unchanged: number; conflict: number };
    };
    expect(json.totals.unchanged).toBe(2);
    expect(json.totals.conflict).toBe(0);
    expect(json.totals.imported).toBe(0);
  });

  it("preserves progress for web-shaped RRULE prefixes and all-day DTSTART dates", async () => {
    const owner = getDb()
      .prepare("SELECT id FROM users WHERE username = 'owner'")
      .get() as { id: string };
    const now = new Date().toISOString();
    const timedId = newId();
    const timedUid = "rw-web-rrule@example.test";
    const timedHref = "rw-web-rrule.ics";
    getDb()
      .prepare(
        `INSERT INTO tasks
           (id, user_id, title, status, priority, all_day, timezone, due_at,
            due_date, dtstart_local, next_occurrence_at,
            next_occurrence_local, occurrence_seq, rrule, recurrence_mode,
            clamp_policy, missed_count, sort_key, ical_uid, caldav_href,
            created_by, updated_by, rev, created_at, updated_at)
         VALUES (?, ?, 'Web rule', 'open', 0, 0, 'UTC', ?, NULL, ?, ?, ?, 1,
                 'RRULE:FREQ=DAILY', 'schedule', 'skip', 0,
                 'V00000000000000', ?, ?, 'user', 'user', 1, ?, ?)`,
      )
      .run(
        timedId,
        owner.id,
        "2026-12-01T09:00:00.000Z",
        "2026-12-01T09:00:00",
        "2026-12-02T09:00:00.000Z",
        "2026-12-02T09:00:00",
        timedUid,
        timedHref,
        now,
        now,
      );
    const timedGet = await dav("GET", `/calendars/inbox/${timedHref}`);
    expect(timedGet.statusCode).toBe(200);
    const timedEdited = timedGet.body.replace(
      /^SUMMARY:.*$/m,
      "SUMMARY:Web rule edited",
    );
    expect(
      (await dav("PUT", `/calendars/inbox/${timedHref}`, { body: timedEdited }))
        .statusCode,
    ).toBe(204);
    const timedRow = getDb()
      .prepare(
        "SELECT next_occurrence_at, occurrence_seq, rrule FROM tasks WHERE id = ?",
      )
      .get(timedId) as {
      next_occurrence_at: string | null;
      occurrence_seq: number;
      rrule: string | null;
    };
    expect(timedRow).toEqual({
      next_occurrence_at: "2026-12-02T09:00:00.000Z",
      occurrence_seq: 1,
      rrule: "FREQ=DAILY",
    });

    const allDayId = newId();
    const allDayUid = "rw-web-allday-rule@example.test";
    const allDayHref = "rw-web-allday-rule.ics";
    getDb()
      .prepare(
        `INSERT INTO tasks
           (id, user_id, title, status, priority, all_day, timezone, due_at,
            due_date, dtstart_local, next_occurrence_at,
            next_occurrence_local, occurrence_seq, rrule, recurrence_mode,
            clamp_policy, missed_count, sort_key, ical_uid, caldav_href,
            created_by, updated_by, rev, created_at, updated_at)
         VALUES (?, ?, 'Web all-day rule', 'open', 0, 1, 'UTC', NULL, ?,
                 ?, ?, ?, 1, 'RRULE:FREQ=DAILY', 'schedule', 'skip', 0,
                 'V00000000000000', ?, ?, 'user', 'user', 1, ?, ?)`,
      )
      .run(
        allDayId,
        owner.id,
        "2026-12-01",
        "2026-12-01",
        "2026-12-02T09:00:00.000Z",
        "2026-12-02T09:00:00",
        allDayUid,
        allDayHref,
        now,
        now,
      );
    const allDayGet = await dav("GET", `/calendars/inbox/${allDayHref}`);
    expect(allDayGet.statusCode).toBe(200);
    const allDayEdited = allDayGet.body.replace(
      /^SUMMARY:.*$/m,
      "SUMMARY:Web all-day rule edited",
    );
    expect(
      (
        await dav("PUT", `/calendars/inbox/${allDayHref}`, {
          body: allDayEdited,
        })
      ).statusCode,
    ).toBe(204);
    const allDayRow = getDb()
      .prepare(
        "SELECT next_occurrence_local, occurrence_seq FROM tasks WHERE id = ?",
      )
      .get(allDayId) as {
      next_occurrence_local: string | null;
      occurrence_seq: number;
    };
    expect(allDayRow).toEqual({
      next_occurrence_local: "2026-12-02T09:00:00",
      occurrence_seq: 1,
    });
  });

  it("does not shift an inherited DTSTART when an override changes DUE timezone", async () => {
    const uid = "rw-ex-tz-inherit@example.test";
    const seriesHref = "/calendars/inbox/rw-ex-tz-series.ics";
    const overrideHref = "/calendars/inbox/rw-ex-tz-override.ics";
    expect(
      (
        await dav("PUT", seriesHref, {
          body: vtodo(uid, "RW tz inherit series", [
            "DTSTART:20260115T140000Z",
            "DUE:20260115T150000Z",
            "RRULE:FREQ=DAILY;COUNT=3",
          ]),
        })
      ).statusCode,
    ).toBe(201);
    const override = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Morrow test//EN",
      "BEGIN:VTODO",
      `UID:${uid}`,
      "RECURRENCE-ID:20260116T140000Z",
      "SUMMARY:RW tz inherit override",
      "DUE;TZID=America/New_York:20260116T100000",
      "STATUS:NEEDS-ACTION",
      "END:VTODO",
      "END:VCALENDAR",
    ].join("\r\n");
    expect(
      (
        await dav("PUT", overrideHref, { body: override })
      ).statusCode,
    ).toBe(201);
    const got = await dav("GET", overrideHref);
    expect(got.statusCode).toBe(200);
    expect(got.body).toContain("DTSTART:20260115T140000Z");
    expect(got.body).toContain("DUE:20260116T150000Z");
  });

  it("canonicalizes legacy all-day exception keys on lookup and reports", async () => {
    const owner = getDb()
      .prepare("SELECT id FROM users WHERE username = 'owner'")
      .get() as { id: string };
    const now = new Date().toISOString();
    const taskId = newId();
    const uid = "rw-legacy-allday-ex@example.test";
    const href = "rw-legacy-allday-ex.ics";
    getDb()
      .prepare(
        `INSERT INTO tasks
           (id, user_id, title, status, priority, all_day, timezone,
            due_date, dtstart_local, next_occurrence_at,
            next_occurrence_local, occurrence_seq, rrule, recurrence_count,
            recurrence_mode, clamp_policy, missed_count, sort_key, ical_uid,
            caldav_href, created_by, updated_by, rev, created_at, updated_at)
         VALUES (?, ?, 'Legacy all-day exception', 'open', 0, 1, 'UTC', ?,
                 ?, ?, ?, 0, 'FREQ=DAILY', 3, 'schedule', 'skip', 0,
                 'V00000000000000', ?, ?, 'user', 'user', 1, ?, ?)`,
      )
      .run(
        taskId,
        owner.id,
        "2026-01-15",
        "2026-01-15",
        "2026-01-15T09:00:00.000Z",
        "2026-01-15T09:00:00",
        uid,
        href,
        now,
        now,
      );
    getDb()
      .prepare(
        `INSERT INTO task_recurrence_exceptions
           (id, task_id, user_id, recurrence_id, caldav_href, ical_sequence,
            patch_json, status, completed_at, ical_extra_json, rev, created_at,
            updated_at, deleted_at)
         VALUES (?, ?, ?, '2026-01-16T09:00:00.000Z', 'legacy-ex.ics', 0,
                 '{}', 'cancelled', NULL, NULL, 1, ?, ?, NULL)`,
      )
      .run(newId(), taskId, owner.id, now, now);

    const range = await reportQuery(
      'start="20260116T000000Z" end="20260117T000000Z"',
    );
    expect(range.statusCode).toBe(207);
    expect(
      range.body.match(/SUMMARY:Legacy all-day exception/g) ?? [],
    ).toHaveLength(1);

    const put = await dav("PUT", "/calendars/inbox/legacy-ex-new.ics", {
      body: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Morrow test//EN",
        "BEGIN:VTODO",
        `UID:${uid}`,
        "RECURRENCE-ID;VALUE=DATE:20260116",
        "SUMMARY:Replaced legacy override",
        "STATUS:COMPLETED",
        "COMPLETED:20260116T090500Z",
        "END:VTODO",
        "END:VCALENDAR",
      ].join("\r\n"),
    });
    expect(put.statusCode).toBe(204);
    const rows = liveExceptionRows(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["recurrence_id"]).toBe("2026-01-16");
    expect(rows[0]?.["caldav_href"]).toBe("legacy-ex-new.ics");
  });

  it("canonicalizes legacy all-day exception keys in serializer and DELETE reset", async () => {
    const owner = getDb()
      .prepare("SELECT id FROM users WHERE username = 'owner'")
      .get() as { id: string };
    const now = new Date().toISOString();
    const taskId = newId();
    const uid = "rw-legacy-allday-serializer@example.test";
    const baseHref = "rw-legacy-allday-serializer-base.ics";
    const overrideHref = "rw-legacy-allday-serializer-override.ics";
    getDb()
      .prepare(
        `INSERT INTO tasks
           (id, user_id, title, status, priority, all_day, timezone,
            due_date, dtstart_local, next_occurrence_at,
            next_occurrence_local, occurrence_seq, rrule, recurrence_count,
            recurrence_mode, clamp_policy, missed_count, sort_key, ical_uid,
            caldav_href, created_by, updated_by, rev, created_at, updated_at)
         VALUES (?, ?, 'Legacy all-day serializer', 'open', 0, 1,
                 'America/New_York', ?, ?, ?, ?, 0, 'FREQ=DAILY', 3,
                 'schedule', 'skip', 0, 'V00000000000000', ?, ?, 'user', 'user',
                 1, ?, ?)`,
      )
      .run(
        taskId,
        owner.id,
        "2026-01-15",
        "2026-01-15",
        "2026-01-15T14:00:00.000Z",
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
       VALUES (?, ?, ?, ?, ?, 0, ?, 'cancelled', NULL, NULL, 1, ?, ?, NULL)`,
    );
    // Two legacy keys that canonicalize to the same local all-day date; the
    // bare cancelled rows render as one EXDATE on the base resource.
    insertException.run(
      newId(),
      taskId,
      owner.id,
      "2026-01-16T02:00:00.000Z",
      "legacy-exdate-a.ics",
      "{}",
      now,
      now,
    );
    insertException.run(
      newId(),
      taskId,
      owner.id,
      "2026-01-15",
      "legacy-exdate-b.ics",
      "{}",
      now,
      now,
    );
    // An explicit override uses the same canonical date in RECURRENCE-ID.
    insertException.run(
      newId(),
      taskId,
      owner.id,
      "2026-01-16T03:00:00.000Z",
      overrideHref,
      JSON.stringify({ title: "Moved legacy override" }),
      now,
      now,
    );
    const base = await dav("GET", `/calendars/inbox/${baseHref}`);
    expect(base.statusCode).toBe(200);
    expect(base.body.match(/EXDATE;VALUE=DATE:20260115/g) ?? []).toHaveLength(1);
    expect(base.body).not.toContain("EXDATE;VALUE=DATE:20260116");

    const override = await dav("GET", `/calendars/inbox/${overrideHref}`);
    expect(override.statusCode).toBe(200);
    expect(override.body).toContain("RECURRENCE-ID;VALUE=DATE:20260115");
    expect(override.body).not.toContain("RECURRENCE-ID;VALUE=DATE:20260116");

    const deliveryId = newId();
    getDb()
      .prepare(
        `INSERT INTO deliveries
           (id, task_id, occurrence_key, kind, channel, subscription_id,
            status, attempts, next_attempt_at, last_status, last_error,
            created_at, updated_at, rev)
         VALUES (?, ?, '2026-01-15', 'reminder', 'webpush', 'legacy-sub',
                 'skipped', 0, NULL, NULL, 'occurrence cancelled', ?, ?, 1)`,
      )
      .run(deliveryId, taskId, now, now);
    const deleted = await dav("DELETE", `/calendars/inbox/${overrideHref}`);
    expect(deleted.statusCode).toBe(204);
    const delivery = getDb()
      .prepare("SELECT status, last_error FROM deliveries WHERE id = ?")
      .get(deliveryId) as { status: string; last_error: string | null };
    expect(delivery).toEqual({ status: "pending", last_error: null });
  });
});

describe("CalDAV reminder_disabled maintenance", () => {
  it("suppresses due fallback without VALARM and re-arms when VALARM is added", async () => {
    const uid = "no-valarm-disabled@example.test";
    const href = "no-valarm-disabled.ics";
    const create = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "No alarm", [
        "DTSTART:20261110T090000Z",
        "DUE:20261110T100000Z",
      ]),
    });
    expect(create.statusCode).toBe(201);
    const taskId = taskIdForUid(uid);
    const row = getDb()
      .prepare(
        "SELECT reminder_disabled, remind_at FROM tasks WHERE id = ?",
      )
      .get(taskId) as {
      reminder_disabled: number;
      remind_at: string | null;
    };
    expect(row).toEqual({ reminder_disabled: 1, remind_at: null });

    enqueueDueWork(getDb(), {
      now: new Date("2026-11-10T10:05:00.000Z"),
      taskLimit: 5000,
    });
    const fallbackCount = (
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM deliveries WHERE task_id = ?")
        .get(taskId) as { n: number }
    ).n;
    expect(fallbackCount).toBe(0);

    const rearm = await dav("PUT", `/calendars/inbox/${href}`, {
      body: vtodo(uid, "Alarm added", [
        "DTSTART:20261110T090000Z",
        "DUE:20261110T100000Z",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER:-PT30M",
        "END:VALARM",
      ]),
    });
    expect(rearm.statusCode).toBe(204);
    const updated = getDb()
      .prepare(
        "SELECT reminder_disabled, remind_at FROM tasks WHERE id = ?",
      )
      .get(taskId) as {
      reminder_disabled: number;
      remind_at: string | null;
    };
    expect(updated).toEqual({
      reminder_disabled: 0,
      remind_at: "2026-11-10T09:30:00.000Z",
    });

    enqueueDueWork(getDb(), {
      now: new Date("2026-11-10T10:06:00.000Z"),
      taskLimit: 5000,
    });
    const deliveries = getDb()
      .prepare(
        "SELECT occurrence_key FROM deliveries WHERE task_id = ? ORDER BY occurrence_key",
      )
      .all(taskId) as Array<{ occurrence_key: string }>;
    expect(deliveries).toEqual([
      { occurrence_key: "2026-11-10T09:30:00.000Z" },
    ]);
  });
});
