/**
 * GET /api/backup/export is a read (Phase 1A-8).
 *
 * It must stream canonical bytes with `Cache-Control: no-store` without
 * writing a file or a backup_runs row. POST /api/backup/run remains the
 * persisted snapshot path.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb } from "@morrow/db";
import { verifyUploadBackup } from "../src/backup.js";

const PASSWORD = "backup-export-password-123";
const SETUP_TOKEN = "backup-export-setup-token";

let app: FastifyInstance;
let cookie = "";
let dir = "";
let backupDir = "";

async function api(
  method: "GET" | "POST",
  url: string,
  payload?: unknown,
): Promise<{ statusCode: number; headers: Record<string, unknown>; raw: Buffer }> {
  const response = await app.inject({
    method,
    url,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload }),
  });
  return {
    statusCode: response.statusCode,
    headers: response.headers,
    raw: response.rawPayload,
  };
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-backup-export-"));
  backupDir = path.join(dir, "backups");
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  process.env["NODE_ENV"] = "development";
  process.env["APP_URL"] = "http://127.0.0.1:4599";
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
  process.env["BACKUP_DIR"] = backupDir;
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
  const stepUp = await api("POST", "/api/auth/password", { password: PASSWORD });
  expect(stepUp.statusCode).toBe(200);
});

afterAll(async () => {
  await app.close();
  const { closeDb } = await import("@morrow/db");
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("GET /api/backup/export", () => {
  it("streams canonical bytes without a file or ledger row", async () => {
    const beforeRuns = (
      getDb().prepare("SELECT COUNT(*) AS n FROM backup_runs").get() as {
        n: number;
      }
    ).n;
    const beforeFiles = fs.readdirSync(backupDir);

    const response = await api("GET", "/api/backup/export");
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.raw.byteLength).toBeGreaterThan(0);
    const document = verifyUploadBackup(response.raw);
    expect(document.format).toBe("morrow.backup");

    const afterRuns = (
      getDb().prepare("SELECT COUNT(*) AS n FROM backup_runs").get() as {
        n: number;
      }
    ).n;
    expect(afterRuns).toBe(beforeRuns);
    expect(fs.readdirSync(backupDir)).toEqual(beforeFiles);
  });

  it("POST /api/backup/run still persists a file and a ledger row", async () => {
    const response = await api("POST", "/api/backup/run");
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.raw.toString()) as {
      run: { id: string };
    };
    const recorded = getDb()
      .prepare("SELECT 1 AS ok FROM backup_runs WHERE id = ?")
      .get(body.run.id) as { ok: number } | undefined;
    expect(recorded?.ok).toBe(1);
    expect(fs.readdirSync(backupDir).length).toBeGreaterThan(0);
    // Same-day retention keeps one daily snapshot, so the count can stay flat;
    // the returned run id is the durable proof that the snapshot was recorded.
    const afterRuns = (
      getDb().prepare("SELECT COUNT(*) AS n FROM backup_runs").get() as {
        n: number;
      }
    ).n;
    expect(afterRuns).toBeGreaterThan(0);
  });
});
