/**
 * Direct route tests for GET /api/auth/sessions and
 * DELETE /api/auth/sessions/:id (routes.ts).
 *
 * Contract under test:
 * - the list is scoped to the caller's own sessions and exposes no token
 *   material;
 * - a foreign (or unknown) session id is a plain 404;
 * - revoking a non-current session requires a fresh step-up (403
 *   step_up_required without it, 200 with it);
 * - revoking the current session needs no step-up, clears the cookie, and
 *   the session is dead afterwards.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "@morrow/db";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";

const OWNER_PASSWORD = "owner-password-owner-password-01";
const OTHER_PASSWORD = "other-password-other-password-01";
const SETUP_TOKEN = "test-setup-token-sessions-01";

let dir = "";
let app: FastifyInstance;
const savedEnv: Record<string, string | undefined> = {};

interface SessionSummary {
  id: string;
  current: boolean;
  [key: string]: unknown;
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
  opts: { cookie?: string; payload?: unknown } = {},
) {
  return app.inject({
    method: method as "GET",
    url,
    headers: opts.cookie ? { cookie: opts.cookie } : {},
    payload: opts.payload,
  });
}

async function login(username: string, password: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/login",
    payload: { username, password },
  });
  expect(res.statusCode).toBe(200);
  return cookieOf(res);
}

async function listSessions(cookie: string): Promise<SessionSummary[]> {
  const res = await api("GET", "/api/auth/sessions", { cookie });
  expect(res.statusCode).toBe(200);
  return (res.json() as { sessions: SessionSummary[] }).sessions;
}

async function stepUp(cookie: string, password: string): Promise<void> {
  const res = await api("POST", "/api/auth/password", {
    cookie,
    payload: { password },
  });
  expect(res.statusCode).toBe(200);
}

/** Deterministically remove step-up freshness for the cookie's session. */
async function clearStepUp(cookie: string): Promise<SessionSummary> {
  const sessions = await listSessions(cookie);
  const current = sessions.find((s) => s.current);
  expect(current).toBeDefined();
  getDb()
    .prepare("UPDATE sessions SET step_up_at = NULL WHERE id = ?")
    .run(current!.id);
  return current!;
}

async function sessionAlive(cookie: string): Promise<boolean> {
  // GET /api/auth/session is 200 either way; the body carries the verdict.
  const res = await api("GET", "/api/auth/session", { cookie });
  if (res.statusCode !== 200) return false;
  return (res.json() as { authenticated?: boolean }).authenticated === true;
}

beforeAll(async () => {
  for (const key of [
    "DATABASE_PATH",
    "SETUP_TOKEN",
    "APP_URL",
    "SECRETS_DIR",
    "BACKUP_DIR",
    "PROVIDER_OVERLAY_PATH",
    "REMINDERS_MCP_TOKEN",
  ]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-sessions-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["BACKUP_DIR"] = path.join(dir, "backups");
  process.env["PROVIDER_OVERLAY_PATH"] = path.join(dir, "providers.json");
  delete process.env["OPENCODE_URL"];
  delete process.env["OPENCODE_PASSWORD"];
  delete process.env["REMINDERS_MCP_TOKEN"];
  fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
  resetConfigCache();
  closeDb();
  app = await buildApp();

  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: OWNER_PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  const ownerCookie = cookieOf(setup);

  await stepUp(ownerCookie, OWNER_PASSWORD);
  const other = await api("POST", "/api/users", {
    cookie: ownerCookie,
    payload: { username: "other", password: OTHER_PASSWORD, timezone: "UTC" },
  });
  expect(other.statusCode).toBe(201);
});

afterAll(async () => {
  try {
    await app.close();
  } catch {
    // ignore
  }
  closeDb();
  resetConfigCache();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("GET /api/auth/sessions", () => {
  it("lists only the caller's own sessions, marks exactly one current, and leaks no token material", async () => {
    const ownerA = await login("owner", OWNER_PASSWORD);
    const ownerB = await login("owner", OWNER_PASSWORD);
    const otherCookie = await login("other", OTHER_PASSWORD);

    const ownerSessions = await listSessions(ownerA);
    const otherSessions = await listSessions(otherCookie);

    const ownerIds = ownerSessions.map((s) => s.id);
    const otherIds = otherSessions.map((s) => s.id);
    expect(ownerIds.length).toBeGreaterThanOrEqual(2);
    expect(otherIds.length).toBeGreaterThanOrEqual(1);
    for (const id of otherIds) expect(ownerIds).not.toContain(id);
    for (const id of ownerIds) expect(otherIds).not.toContain(id);

    const ownerCurrent = ownerSessions.filter((s) => s.current);
    expect(ownerCurrent).toHaveLength(1);
    expect(ownerCurrent[0]?.id).toBe(
      ownerSessions.find((s) => s.id === ownerCurrent[0]?.id)?.id,
    );
    // The caller's own second login is listed but not current.
    expect(ownerSessions.some((s) => !s.current)).toBe(true);
    expect(otherSessions.filter((s) => s.current)).toHaveLength(1);

    for (const session of [...ownerSessions, ...otherSessions]) {
      expect(session["tokenHash"]).toBeUndefined();
      expect(session["token_hash"]).toBeUndefined();
      expect(session["token"]).toBeUndefined();
    }
    expect(await sessionAlive(ownerB)).toBe(true);
  });

  it("returns 401 without a session", async () => {
    const res = await app.inject({ method: "GET", url: "/api/auth/sessions" });
    expect(res.statusCode).toBe(401);
  });
});

describe("DELETE /api/auth/sessions/:id", () => {
  it("returns 404 for a foreign session id and leaves that session alive", async () => {
    const ownerCookie = await login("owner", OWNER_PASSWORD);
    const otherCookie = await login("other", OTHER_PASSWORD);
    const foreign = (await listSessions(otherCookie))[0]!;
    await stepUp(ownerCookie, OWNER_PASSWORD);

    const res = await api("DELETE", `/api/auth/sessions/${foreign.id}`, {
      cookie: ownerCookie,
    });
    expect(res.statusCode).toBe(404);
    expect(await sessionAlive(otherCookie)).toBe(true);
    expect((await listSessions(otherCookie)).map((s) => s.id)).toContain(
      foreign.id,
    );

    const missing = await api("DELETE", "/api/auth/sessions/no-such-session", {
      cookie: ownerCookie,
    });
    expect(missing.statusCode).toBe(404);
  });

  it("requires step-up to revoke a non-current session (403 without, 200 with)", async () => {
    const ownerA = await login("owner", OWNER_PASSWORD);
    const ownerB = await login("owner", OWNER_PASSWORD);
    const bSessions = await listSessions(ownerB);
    const target = bSessions.find((s) => s.current)!;
    expect(target).toBeDefined();

    await clearStepUp(ownerA);
    const denied = await api("DELETE", `/api/auth/sessions/${target.id}`, {
      cookie: ownerA,
    });
    expect(denied.statusCode).toBe(403);
    expect((denied.json() as { code?: string }).code).toBe("step_up_required");
    expect(await sessionAlive(ownerB)).toBe(true);

    await stepUp(ownerA, OWNER_PASSWORD);
    const allowed = await api("DELETE", `/api/auth/sessions/${target.id}`, {
      cookie: ownerA,
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toEqual({ ok: true });
    expect(await sessionAlive(ownerB)).toBe(false);
    expect(await sessionAlive(ownerA)).toBe(true);
    expect((await listSessions(ownerA)).map((s) => s.id)).not.toContain(
      target.id,
    );
  });

  it("revokes the current session without step-up, clears the cookie, and kills the session", async () => {
    const cookie = await login("owner", OWNER_PASSWORD);
    const current = await clearStepUp(cookie);

    const res = await api("DELETE", `/api/auth/sessions/${current.id}`, {
      cookie,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    const raw = res.headers["set-cookie"];
    const cleared = (Array.isArray(raw) ? raw.join("\n") : String(raw ?? ""));
    expect(cleared).toContain("reminders_session");
    expect(/Max-Age=0|Expires=.*1970/i.test(cleared)).toBe(true);

    expect(await sessionAlive(cookie)).toBe(false);
    const row = getDb()
      .prepare("SELECT id FROM sessions WHERE id = ?")
      .get(current.id);
    expect(row).toBeUndefined();
  });
});
