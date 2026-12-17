/**
 * SSE streams are bound to the authenticating session. Logout, password
 * change, explicit session revocation, out-of-band session deletion/expiry
 * (CLI reset, idle expiry), and publish-time revalidation must close the
 * stream before any further activity frame is delivered.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import {
  connectedSseClients,
  revalidateSseClients,
} from "../src/sse.js";

const OWNER_PASSWORD = "correct-horse-battery-staple-sse-rev-01";
const MEMBER_PASSWORD = "member-password-sse-revocation-01";
const CHANGED_PASSWORD = "member-password-sse-changed-02";
const SETUP_TOKEN = "test-setup-token-sse-revocation-01";

let dir = "";
let app: FastifyInstance;
let baseUrl = "";
let ownerCookie = "";
const savedEnv: Record<string, string | undefined> = {};
const openStreams = new Set<Stream>();

interface Stream {
  text: () => string;
  waitFor: (needle: string, timeoutMs?: number) => Promise<string>;
  waitClosed: (timeoutMs?: number) => Promise<void>;
  destroy: () => void;
}

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  expect(first).toBeTruthy();
  return String(first).split(";")[0] as string;
}

function openStream(cookie: string): Stream {
  let buffer = "";
  let closed = false;
  const waiters = new Set<() => void>();
  const closeWaiters = new Set<() => void>();
  const notify = () => {
    for (const waiter of [...waiters]) waiter();
    if (closed) for (const waiter of [...closeWaiters]) waiter();
  };
  const markClosed = () => {
    closed = true;
    notify();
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
      response.on("end", markClosed);
      response.on("close", markClosed);
    },
  );
  request.on("close", markClosed);
  request.on("error", () => {
    // destroy() from cleanup is expected.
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
            `stream did not receive ${needle}; got ${buffer.slice(0, 400)}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      waiters.add(check);
    });
  };
  const waitClosed = (timeoutMs = 5_000): Promise<void> => {
    if (closed) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const check = () => {
        if (!closed) return;
        if (timer !== undefined) clearTimeout(timer);
        closeWaiters.delete(check);
        resolve();
      };
      timer = setTimeout(() => {
        closeWaiters.delete(check);
        reject(new Error("stream did not close"));
      }, timeoutMs);
      timer.unref?.();
      closeWaiters.add(check);
    });
  };
  const stream: Stream = {
    text: () => buffer,
    waitFor,
    waitClosed,
    destroy: () => {
      markClosed();
      request.destroy();
      openStreams.delete(stream);
    },
  };
  openStreams.add(stream);
  return stream;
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
  const res = await api("POST", "/api/login", {
    payload: { username, password },
  });
  expect(res.statusCode).toBe(200);
  return cookieOf(res);
}

async function sessionIdOf(cookie: string): Promise<string> {
  const res = await api("GET", "/api/auth/session", { cookie });
  expect(res.statusCode).toBe(200);
  const id = (res.json() as { session?: { id?: string } }).session?.id;
  expect(id).toBeTruthy();
  return id!;
}

beforeAll(async () => {
  for (const key of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-sse-session-rev-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://127.0.0.1:3000";
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  resetConfigCache();
  closeDb();
  app = await buildApp();
  const setup = await api("POST", "/api/setup", {
    payload: { token: SETUP_TOKEN, password: OWNER_PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  ownerCookie = cookieOf(setup);
  baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });

  const stepUp = await api("POST", "/api/auth/password", {
    cookie: ownerCookie,
    payload: { password: OWNER_PASSWORD },
  });
  expect(stepUp.statusCode).toBe(200);
  for (const username of ["sse-logout", "sse-revoke", "sse-password", "sse-expire"]) {
    const created = await api("POST", "/api/users", {
      cookie: ownerCookie,
      payload: { username, password: MEMBER_PASSWORD, timezone: "UTC" },
    });
    expect(created.statusCode).toBe(201);
  }
});

afterAll(async () => {
  for (const stream of [...openStreams]) stream.destroy();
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

describe("SSE session revalidation", () => {
  it("closes the stream on logout", async () => {
    const cookie = await login("sse-logout", MEMBER_PASSWORD);
    const stream = openStream(cookie);
    await stream.waitFor("event: hello");

    const logout = await api("POST", "/api/logout", { cookie });
    expect(logout.statusCode).toBe(200);
    await stream.waitClosed();
    expect(connectedSseClients()).toBe(0);
    stream.destroy();
  });

  it("closes the stream when that session is revoked via DELETE /api/auth/sessions/:id", async () => {
    const cookieA = await login("sse-revoke", MEMBER_PASSWORD);
    const cookieB = await login("sse-revoke", MEMBER_PASSWORD);
    const stream = openStream(cookieB);
    await stream.waitFor("event: hello");

    const list = await api("GET", "/api/auth/sessions", { cookie: cookieA });
    expect(list.statusCode).toBe(200);
    const sessions = (list.json() as {
      sessions: Array<{ id: string; current: boolean }>;
    }).sessions;
    const target = sessions.find((session) => !session.current);
    expect(target).toBeTruthy();
    expect(target!.id).toBe(await sessionIdOf(cookieB));

    const stepUp = await api("POST", "/api/auth/password", {
      cookie: cookieA,
      payload: { password: MEMBER_PASSWORD },
    });
    expect(stepUp.statusCode).toBe(200);
    const revoked = await api(
      "DELETE",
      `/api/auth/sessions/${target!.id}`,
      { cookie: cookieA },
    );
    expect(revoked.statusCode).toBe(200);
    await stream.waitClosed();
    expect(connectedSseClients()).toBe(0);
    stream.destroy();
  });

  it("closes the stream when the password changes and rotates the session", async () => {
    const cookie = await login("sse-password", MEMBER_PASSWORD);
    const stream = openStream(cookie);
    await stream.waitFor("event: hello");

    const changed = await api("POST", "/api/auth/change-password", {
      cookie,
      payload: {
        currentPassword: MEMBER_PASSWORD,
        newPassword: CHANGED_PASSWORD,
      },
    });
    expect(changed.statusCode).toBe(200);
    await stream.waitClosed();
    expect(connectedSseClients()).toBe(0);

    const oldUse = await api("GET", "/api/me", { cookie });
    expect(oldUse.statusCode).toBe(401);
    stream.destroy();
  });

  it("closes a bound stream on publish after expiry without delivering the event", async () => {
    const oldCookie = await login("sse-expire", MEMBER_PASSWORD);
    const freshCookie = await login("sse-expire", MEMBER_PASSWORD);
    const stream = openStream(oldCookie);
    await stream.waitFor("event: hello");

    const oldSessionId = await sessionIdOf(oldCookie);
    getDb()
      .prepare("UPDATE sessions SET expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", oldSessionId);

    const taskId = newId();
    const created = await api("POST", "/api/tasks", {
      cookie: freshCookie,
      payload: { id: taskId, title: `post-expiry-secret-${taskId}` },
    });
    expect(created.statusCode).toBe(201);
    await stream.waitClosed();
    expect(stream.text()).not.toContain(taskId);
    expect(connectedSseClients()).toBe(0);
    stream.destroy();
  });

  it("closes a bound stream on the heartbeat revalidation sweep after out-of-band session removal", async () => {
    const cookie = await login("sse-expire", MEMBER_PASSWORD);
    const stream = openStream(cookie);
    await stream.waitFor("event: hello");

    // Simulates an out-of-band DELETE (e.g. CLI reset-password) that cannot
    // notify the in-process client set directly.
    const sessionId = await sessionIdOf(cookie);
    getDb().prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);

    expect(revalidateSseClients()).toBe(1);
    await stream.waitClosed();
    expect(connectedSseClients()).toBe(0);
    stream.destroy();
  });
});
