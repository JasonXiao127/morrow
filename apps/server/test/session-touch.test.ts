/**
 * Session touch throttling (Phase 1A-7).
 *
 * `last_seen_at` is an audit timestamp, not a licence to write on every GET.
 * Sliding `expires_at` is separate: an idle session that crosses half its
 * idle window must still extend even when the last-seen write is throttled.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { getDb } from "@morrow/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PASSWORD = "session-touch-password-123";
const SETUP_TOKEN = "session-touch-setup-token";

let app: FastifyInstance;
let cookie = "";
let dir = "";

function sessionRow(): {
  id: string;
  last_seen_at: string;
  expires_at: string;
  absolute_expires_at: string;
} {
  return getDb()
    .prepare(
      "SELECT id, last_seen_at, expires_at, absolute_expires_at FROM sessions ORDER BY created_at ASC LIMIT 1",
    )
    .get() as {
    id: string;
    last_seen_at: string;
    expires_at: string;
    absolute_expires_at: string;
  };
}

function setSessionTimes(values: {
  last_seen_at: string;
  expires_at: string;
  absolute_expires_at?: string;
}): void {
  const row = sessionRow();
  getDb()
    .prepare(
      "UPDATE sessions SET last_seen_at = ?, expires_at = ?, absolute_expires_at = COALESCE(?, absolute_expires_at) WHERE id = ?",
    )
    .run(
      values.last_seen_at,
      values.expires_at,
      values.absolute_expires_at ?? null,
      row.id,
    );
}

async function getBootstrap(): Promise<{
  headers: Record<string, unknown>;
}> {
  const res = await app.inject({
    method: "GET",
    url: "/api/bootstrap",
    headers: { cookie },
  });
  expect(res.statusCode).toBe(200);
  return res;
}

function setCookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return first === undefined ? "" : String(first);
}

function maxAgeOf(setCookie: string): number {
  const m = /Max-Age=(\d+)/i.exec(setCookie);
  expect(m, `no Max-Age in: ${setCookie}`).toBeTruthy();
  return Number(m![1]);
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-session-touch-"));
  process.env["NODE_ENV"] = "development";
  process.env["APP_URL"] = "http://127.0.0.1:4598";
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["SETUP_MODE"] = "token";
  process.env["MCP_ENABLED"] = "false";
  fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
  const { resetConfigCache } = await import("../src/config.js");
  resetConfigCache();
  const { buildApp } = await import("../src/index.js");
  app = await buildApp();
  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  const setCookie = setup.headers["set-cookie"];
  const first = Array.isArray(setCookie) ? setCookie[0] : String(setCookie);
  cookie = String(first).split(";")[0]!;
});

afterAll(async () => {
  await app.close();
  const { closeDb } = await import("@morrow/db");
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("session touch throttling", () => {
  it("does not rewrite last_seen_at on consecutive GETs inside 60s", async () => {
    const now = Date.now();
    const lastSeen = new Date(now - 10_000).toISOString();
    const expires = new Date(now + 6 * 24 * 3600 * 1000).toISOString();
    setSessionTimes({ last_seen_at: lastSeen, expires_at: expires });

    await getBootstrap();
    await getBootstrap();

    const row = sessionRow();
    expect(row.last_seen_at).toBe(lastSeen);
    expect(row.expires_at).toBe(expires);
  });

  it("extends expires_at inside the throttle window when half the idle window has elapsed", async () => {
    const now = Date.now();
    const lastSeen = new Date(now - 30_000).toISOString();
    const nearExpiry = new Date(now + 60_000).toISOString();
    const absolute = new Date(now + 30 * 24 * 3600 * 1000).toISOString();
    setSessionTimes({
      last_seen_at: lastSeen,
      expires_at: nearExpiry,
      absolute_expires_at: absolute,
    });

    await getBootstrap();

    const row = sessionRow();
    // The audit write is still throttled...
    expect(row.last_seen_at).toBe(lastSeen);
    // ...but the licence is extended, capped by the absolute expiry.
    expect(Date.parse(row.expires_at)).toBeGreaterThan(
      Date.parse(nearExpiry) + 24 * 3600 * 1000,
    );
    expect(Date.parse(row.expires_at)).toBeLessThanOrEqual(Date.parse(absolute));
  });

  it("re-issues the session cookie with the extended Max-Age only on slide", async () => {
    const now = Date.now();
    const nearExpiry = new Date(now + 60_000).toISOString();
    const absolute = new Date(now + 30 * 24 * 3600 * 1000).toISOString();
    setSessionTimes({
      last_seen_at: new Date(now - 30_000).toISOString(),
      expires_at: nearExpiry,
      absolute_expires_at: absolute,
    });

    const res = await getBootstrap();
    const setCookie = setCookieOf(res);
    expect(setCookie).toContain("reminders_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    const maxAge = maxAgeOf(setCookie);
    // Slide extends to (almost) the full 7-day idle window…
    expect(maxAge).toBeGreaterThan(6 * 24 * 3600);
    expect(maxAge).toBeLessThanOrEqual(7 * 24 * 3600);
    // …and never past the absolute cap.
    expect(maxAge).toBeLessThanOrEqual(
      Math.ceil((Date.parse(absolute) - now) / 1000),
    );
  });

  it("does not re-issue the session cookie when the window has not slid", async () => {
    const now = Date.now();
    setSessionTimes({
      last_seen_at: new Date(now - 10_000).toISOString(),
      expires_at: new Date(now + 6 * 24 * 3600 * 1000).toISOString(),
      absolute_expires_at: new Date(now + 30 * 24 * 3600 * 1000).toISOString(),
    });

    const res = await getBootstrap();
    expect(setCookieOf(res)).toBe("");
  });

  it("caps the re-issued cookie Max-Age at absolute expiry", async () => {
    const now = Date.now();
    const absolute = new Date(now + 3_600_000).toISOString();
    setSessionTimes({
      last_seen_at: new Date(now - 30_000).toISOString(),
      expires_at: new Date(now + 60_000).toISOString(),
      absolute_expires_at: absolute,
    });

    const res = await getBootstrap();
    const maxAge = maxAgeOf(setCookieOf(res));
    expect(maxAge).toBeGreaterThan(0);
    expect(maxAge).toBeLessThanOrEqual(3_600 + 5);
    const row = sessionRow();
    expect(Date.parse(row.expires_at)).toBeLessThanOrEqual(Date.parse(absolute));
  });

  it("re-issues the cookie on slide via a requireAuth route that never threads reply", async () => {
    // /api/tags authenticates through authz.requireAuth → authenticateRequest
    // (req) with no reply. The slide must still reach the browser via the
    // request stash + onSend hook, or the cookie dies at login Max-Age.
    const now = Date.now();
    const nearExpiry = new Date(now + 60_000).toISOString();
    const absolute = new Date(now + 30 * 24 * 3600 * 1000).toISOString();
    setSessionTimes({
      last_seen_at: new Date(now - 30_000).toISOString(),
      expires_at: nearExpiry,
      absolute_expires_at: absolute,
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/tags",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const setCookie = setCookieOf(res);
    expect(setCookie).toContain("reminders_session=");
    expect(setCookie).toContain("HttpOnly");
    const maxAge = maxAgeOf(setCookie);
    expect(maxAge).toBeGreaterThan(6 * 24 * 3600);
    expect(maxAge).toBeLessThanOrEqual(7 * 24 * 3600);
    const row = sessionRow();
    expect(Date.parse(row.expires_at)).toBeGreaterThan(Date.parse(nearExpiry));
    expect(Date.parse(row.expires_at)).toBeLessThanOrEqual(Date.parse(absolute));
  });

  it("does not churn Set-Cookie on a no-slide requireAuth request", async () => {
    const now = Date.now();
    setSessionTimes({
      last_seen_at: new Date(now - 10_000).toISOString(),
      expires_at: new Date(now + 6 * 24 * 3600 * 1000).toISOString(),
      absolute_expires_at: new Date(now + 30 * 24 * 3600 * 1000).toISOString(),
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/tags",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(setCookieOf(res)).toBe("");
  });

  it("refreshes last_seen_at once the 60s throttle has elapsed", async () => {
    const now = Date.now();
    const lastSeen = new Date(now - 61_000).toISOString();
    const expires = new Date(now + 6 * 24 * 3600 * 1000).toISOString();
    setSessionTimes({ last_seen_at: lastSeen, expires_at: expires });

    await getBootstrap();

    const row = sessionRow();
    expect(Date.parse(row.last_seen_at)).toBeGreaterThan(Date.parse(lastSeen));
    expect(row.expires_at).toBe(expires);
  });
});
