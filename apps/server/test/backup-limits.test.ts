/**
 * Backup upload limits (D2).
 *
 * `@fastify/multipart` was registered with a hardcoded 25 MiB fileSize, so
 * raising BACKUP_MAX_MB above 25 made the handler reject a legal backup as
 * truncated (413) before it ever reached verification.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb } from "@morrow/db";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";

const PASSWORD = "correct-horse-battery-staple-limits-01";
const SETUP_TOKEN = "test-setup-token-limits-01";
const MIB = 1024 * 1024;

let dir = "";
let app: FastifyInstance;
let cookie = "";
const savedEnv: Record<string, string | undefined> = {};

function multipartBody(bytes: number): { body: Buffer; boundary: string } {
  const boundary = "----morrow-backup-test";
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="backup"; filename="backup.json"\r\n` +
      `Content-Type: application/json\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    body: Buffer.concat([head, Buffer.alloc(bytes, 0x20), tail]),
    boundary,
  };
}

async function upload(bytes: number) {
  const { body, boundary } = multipartBody(bytes);
  return app.inject({
    method: "POST",
    url: "/api/backup/import?dryRun=1",
    headers: {
      cookie,
      "content-type": `multipart/form-data; boundary=${boundary}`,
    },
    payload: body,
  });
}

beforeAll(async () => {
  for (const k of [
    "DATABASE_PATH",
    "SETUP_TOKEN",
    "APP_URL",
    "SECRETS_DIR",
    "BACKUP_MAX_MB",
  ]) {
    savedEnv[k] = process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-limits-"));
  process.env["DATABASE_PATH"] = join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = join(dir, "secrets");
  process.env["BACKUP_MAX_MB"] = "64";
  resetConfigCache();
  closeDb();
  app = await buildApp();

  const setup = await app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { token: SETUP_TOKEN, password: PASSWORD, timezone: "UTC" },
  });
  expect(setup.statusCode).toBe(201);
  cookie = String(setup.headers["set-cookie"]).split(";")[0] as string;

  const stepUp = await app.inject({
    method: "POST",
    url: "/api/auth/password",
    headers: { cookie },
    payload: { password: PASSWORD },
  });
  expect(stepUp.statusCode).toBe(200);
});

afterAll(async () => {
  try {
    await app.close();
  } catch {
    // ignore
  }
  closeDb();
  resetConfigCache();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("BACKUP_MAX_MB", () => {
  it("accepts an upload above the old hardcoded 25 MiB cap", async () => {
    const res = await upload(26 * MIB);
    // Whatever the verification verdict, the body must not be truncated by the
    // multipart layer.
    expect(res.statusCode).not.toBe(413);
    const body = res.json() as { code?: string };
    expect(body.code).not.toBe("backup_too_large");
  });

  it("still rejects an upload above the configured cap", async () => {
    const res = await upload(65 * MIB);
    expect(res.statusCode).toBe(413);
    // Either the multipart layer (FST_REQ_FILE_TOO_LARGE) or the handler's own
    // post-read check rejects it; both are a size verdict, not a parse failure.
    const code = String((res.json() as { code?: string }).code ?? "");
    expect(code === "backup_too_large" || code.includes("FILE_TOO_LARGE")).toBe(
      true,
    );
  });

  it("rejects oversized non-multipart bodies before auth without buffering BACKUP_MAX_MB", async () => {
    // Regression: the route used to raise bodyLimit to BACKUP_MAX_MB + 1 MiB
    // for every content type, so an unauthenticated JSON/text POST was fully
    // buffered/parsed (~129 MiB default) before the handler returned 401/415.
    // Non-multipart bodies must stay under Fastify's 1 MiB parser cap.
    for (const contentType of ["application/json", "text/plain"]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/backup/import",
        headers: { "content-type": contentType },
        payload: "x".repeat(2 * MIB),
      });
      expect(res.statusCode, contentType).toBe(413);
      expect(String(res.headers["content-type"] ?? "")).toContain(
        "application/problem+json",
      );
      expect((res.json() as { code?: string }).code).toContain(
        "FST_ERR_CTP_BODY_TOO_LARGE",
      );
      expect(res.headers["cache-control"]).toBe("no-store");
    }
    // A small unauthenticated request still reaches the auth gate as 401.
    const unauthenticated = await app.inject({
      method: "POST",
      url: "/api/backup/import",
      headers: { "content-type": "application/json" },
      payload: { confirm: "RESTORE" },
    });
    expect(unauthenticated.statusCode).toBe(401);
  });
});
