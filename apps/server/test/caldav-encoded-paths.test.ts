/**
 * Encoded CalDAV/ICS request paths must be classified with the same decoded
 * router segments as the route they reach: tracked by the restore drain gate
 * and accepted by the scoped content-type parser.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb } from "@morrow/db";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import { activeWriteCount } from "../src/maintenance.js";

const PASSWORD = "encoded-caldav-paths-password-01";
const SETUP_TOKEN = "encoded-caldav-paths-token-01";

let dir = "";
let app: FastifyInstance;
let cookie = "";
let caldavToken = "";
let releaseBlocked: (() => void) | null = null;
let signalBlocked: (() => void) | null = null;
const blockedReached = new Promise<void>((resolve) => {
  signalBlocked = resolve;
});
const savedEnv: Record<string, string | undefined> = {};

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return String(first).split(";")[0] as string;
}

beforeAll(async () => {
  for (const key of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[key] = process.env[key];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-encoded-caldav-"));
  process.env["DATABASE_PATH"] = join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = join(dir, "secrets");
  resetConfigCache();
  closeDb();
  app = await buildApp();
  // Added before the app is first injected/ready, so the hook runs after the
  // global onRequest tracking hook and before the CalDAV route handler.
  app.addHook("preHandler", async (req) => {
    if (
      req.method === "GET" &&
      String(req.url).startsWith("/%63aldav/")
    ) {
      signalBlocked?.();
      await new Promise<void>((resolve) => {
        releaseBlocked = resolve;
      });
    }
  });

  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  cookie = cookieOf(setup);
  const stepUp = await app.inject({
    method: "POST",
    url: "/api/auth/password",
    headers: { cookie },
    payload: { password: PASSWORD },
  });
  expect(stepUp.statusCode).toBe(200);
  const token = await app.inject({
    method: "POST",
    url: "/api/capture/tokens",
    headers: { cookie },
    payload: { name: "Encoded CalDAV", kind: "caldav" },
  });
  expect(token.statusCode).toBe(201);
  caldavToken = (token.json() as { token: string }).token;
});

afterAll(async () => {
  await app.close();
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigCache();
});

describe("encoded CalDAV/ICS paths", () => {
  it("tracks encoded CalDAV reads in the restore drain gate", async () => {
    const basic = `Basic ${Buffer.from(`owner:${caldavToken}`).toString("base64")}`;
    const calendar = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Encoded paths//EN",
      "BEGIN:VTODO",
      "UID:audit-r3-encoded-read@example.test",
      "SUMMARY:Encoded read",
      "DUE:20261110T090000Z",
      "END:VTODO",
      "END:VCALENDAR",
    ].join("\r\n");
    const put = await app.inject({
      method: "PUT",
      url: "/caldav/calendars/inbox/encoded-read.ics",
      headers: {
        authorization: basic,
        "content-type": "text/calendar; charset=utf-8",
      },
      payload: calendar,
    });
    expect(put.statusCode).toBe(201);
    expect(activeWriteCount()).toBe(0);

    const pending = app.inject({
      method: "GET",
      url: "/%63aldav/calendars/inbox/encoded-read.ics",
      headers: { authorization: basic },
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        blockedReached,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("encoded CalDAV request did not reach handler")),
            5_000,
          );
          timeout.unref?.();
        }),
      ]);
      expect(activeWriteCount()).toBe(1);
      releaseBlocked?.();
      const got = await pending;
      expect(got.statusCode).toBe(200);
      expect(got.body).toContain("SUMMARY:Encoded read");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(activeWriteCount()).toBe(0);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      releaseBlocked?.();
    }
  });

  it("accepts encoded /api/import/ics paths in the scoped content-type parser", async () => {
    const calendar = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Encoded paths//EN",
      "BEGIN:VTODO",
      "UID:audit-r3-encoded-import@example.test",
      "SUMMARY:Encoded import",
      "END:VTODO",
      "END:VCALENDAR",
    ].join("\r\n");
    const imported = await app.inject({
      method: "POST",
      url: "/%61pi/import/ics",
      headers: {
        cookie,
        "content-type": "text/plain",
      },
      payload: calendar,
    });
    expect(imported.statusCode, imported.body).toBe(200);
    const json = imported.json() as { totals: { imported: number } };
    expect(json.totals.imported).toBe(1);
  });
});
