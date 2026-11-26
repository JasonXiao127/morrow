/**
 * Phase 1B-2: a live restore closes SSE streams and pauses the poller before
 * the SQLite handle is closed. No request may hit the closed handle, and a
 * client can reconnect cleanly afterwards.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb, resolveDatabasePath } from "@morrow/db";
import { exportBackup, type BackupDb } from "../src/backup.js";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import { connectedSseClients } from "../src/sse.js";
import { restoreDatabaseFromBackup } from "../src/restore.js";

const PASSWORD = "restore-quiescence-password-01";
const SETUP_TOKEN = "restore-quiescence-token-01";

let dir = "";
let backupDir = "";
let app: FastifyInstance;
let baseUrl = "";
let cookie = "";
const savedEnv: Record<string, string | undefined> = {};

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  expect(first).toBeTruthy();
  return String(first).split(";")[0] as string;
}

interface OpenStream {
  closed: Promise<void>;
  hello: Promise<string>;
  destroy: () => void;
}

function openSse(url: string, sessionCookie: string): OpenStream {
  let resolveHello!: (text: string) => void;
  let resolveClosed!: () => void;
  const hello = new Promise<string>((resolve) => {
    resolveHello = resolve;
  });
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let buffer = "";
  let done = false;
  const request = http.get(
    `${url}/api/events`,
    { headers: { cookie: sessionCookie, accept: "text/event-stream" } },
    (response) => {
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        buffer += chunk;
        if (!done && buffer.includes("event: hello")) {
          done = true;
          resolveHello(buffer);
        }
      });
      response.on("close", () => resolveClosed());
      response.on("error", () => resolveClosed());
    },
  );
  request.on("error", () => resolveClosed());
  return {
    closed,
    hello,
    destroy: () => request.destroy(),
  };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting for ${label}`)),
        ms,
      );
      timer.unref?.();
    }),
  ]);
}

beforeAll(async () => {
  for (const key of [
    "DATABASE_PATH",
    "SETUP_TOKEN",
    "APP_URL",
    "SECRETS_DIR",
    "BACKUP_DIR",
    "MCP_ENABLED",
  ]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-restore-quiescence-"));
  backupDir = path.join(dir, "backups");
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://127.0.0.1:3000";
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["BACKUP_DIR"] = backupDir;
  process.env["MCP_ENABLED"] = "false";
  fs.mkdirSync(process.env["SECRETS_DIR"]!, { recursive: true });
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

  baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
}, 30_000);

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

describe("restore quiescence", () => {
  it("closes SSE before the swap and reconnects afterwards", async () => {
    const stream = openSse(baseUrl, cookie);
    const firstHello = await withTimeout(stream.hello, 5_000, "initial hello");
    expect(firstHello).toContain("event: hello");
    expect(connectedSseClients()).toBe(1);

    const exported = await exportBackup(getDb() as unknown as BackupDb, {
      backupDir,
      exportedAt: new Date().toISOString(),
    });

    let duringStatus = 0;
    let duringRetryAfter = "";
    await restoreDatabaseFromBackup(resolveDatabasePath(), exported.bytes, {
      backupDir,
      actor: "test",
      onMaintenance: async () => {
        expect(connectedSseClients()).toBe(0);
        const during = await fetch(`${baseUrl}/api/bootstrap`, {
          headers: { cookie },
        });
        duringStatus = during.status;
        duringRetryAfter = String(during.headers.get("retry-after") ?? "");
      },
    });

    await withTimeout(stream.closed, 5_000, "stream close");
    expect(connectedSseClients()).toBe(0);
    expect(duringStatus).toBe(503);
    expect(duringRetryAfter).toBe("5");

    // The restore revoked the old session; log in again and reconnect.
    const login = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: { username: "owner", password: PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    cookie = cookieOf(login);

    const healthy = await fetch(`${baseUrl}/api/bootstrap`, {
      headers: { cookie },
    });
    expect(healthy.status).toBe(200);
    expect(((await healthy.json()) as { tasks: unknown[] }).tasks).toBeDefined();

    const reconnected = openSse(baseUrl, cookie);
    const hello = await withTimeout(reconnected.hello, 5_000, "reconnect hello");
    expect(hello).toContain("event: hello");
    expect(connectedSseClients()).toBe(1);
    reconnected.destroy();
  }, 30_000);
});
