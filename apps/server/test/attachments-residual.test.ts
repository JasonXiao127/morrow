/**
 * Attachment upload temp-file cleanup on post-first-part failures.
 *
 * The first valid file used to leave its `.upload-*` temp file behind when a
 * later multipart part failed (global 2-file limit, per-part size cap,
 * premature close/field limit, etc.), allowing repeat requests to accumulate
 * unreferenced bytes until the hourly sweep grace expired.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import { resolveAttachmentsDir } from "../src/attachments.js";

const PASSWORD = "correct-horse-battery-staple-attach-residual-01";
const SETUP_TOKEN = "test-setup-token-attach-residual-01";

let dir = "";
let app: FastifyInstance;
let cookie = "";
let taskId = "";
const savedEnv: Record<string, string | undefined> = {};

function multipart(
  parts: Array<{ name?: string; filename?: string; body: Buffer | string }>,
): { payload: Buffer; contentType: string } {
  const boundary = `----morrow-attach-residual-${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const disposition = part.filename
      ? `form-data; name="${part.name ?? "file"}"; filename="${part.filename}"`
      : `form-data; name="${part.name ?? "field"}"`;
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: ${disposition}\r\n` +
          (part.filename ? "Content-Type: application/octet-stream\r\n" : "") +
          "\r\n",
      ),
    );
    chunks.push(Buffer.isBuffer(part.body) ? part.body : Buffer.from(part.body));
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function upload(payload: Buffer, contentType: string) {
  return app.inject({
    method: "POST",
    url: `/api/tasks/${taskId}/attachments`,
    headers: { cookie, "content-type": contentType },
    payload,
  });
}

function uploadLeftovers(): string[] {
  const attachmentsDir = resolveAttachmentsDir();
  if (!fs.existsSync(attachmentsDir)) return [];
  return fs
    .readdirSync(attachmentsDir)
    .filter((name) => name.startsWith(".upload-"));
}

function storedAttachmentCount(): number {
  return (
    getDb()
      .prepare("SELECT COUNT(*) AS n FROM attachments WHERE task_id = ?")
      .get(taskId) as { n: number }
  ).n;
}

beforeAll(async () => {
  for (const key of [
    "DATABASE_PATH",
    "SETUP_TOKEN",
    "APP_URL",
    "SECRETS_DIR",
    "ATTACHMENTS_DIR",
  ]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-attach-residual-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["ATTACHMENTS_DIR"] = path.join(dir, "attachments");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://localhost:3000";
  process.env["SECRETS_DIR"] = path.join(dir, "secrets");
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
  const task = await app.inject({
    method: "POST",
    url: "/api/tasks",
    headers: { cookie },
    payload: { id: newId(), title: "Attachment cleanup task" },
  });
  expect(task.statusCode).toBe(201);
  taskId = (task.json() as { id: string }).id;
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

describe("attachment upload temp cleanup", () => {
  it("unlinks the first file's temp when a third file trips the file-count limit", async () => {
    const { payload, contentType } = multipart([
      { filename: "one.bin", body: "one" },
      { filename: "two.bin", body: "two" },
      { filename: "three.bin", body: "three" },
    ]);
    const res = await upload(payload, contentType);
    expect(res.statusCode).toBe(413);
    expect(String((res.json() as { code?: string }).code ?? "")).toContain(
      "FILES_LIMIT",
    );
    expect(uploadLeftovers()).toEqual([]);
    expect(storedAttachmentCount()).toBe(0);
  });

  it("unlinks the first file's temp when a later file exceeds the per-part cap", async () => {
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 10, 0x61);
    const { payload, contentType } = multipart([
      { filename: "valid.bin", body: "valid" },
      { filename: "too-big.bin", body: oversized },
    ]);
    const res = await upload(payload, contentType);
    expect(res.statusCode).toBe(413);
    expect([
      "attachment_too_large",
      "FST_REQ_FILE_TOO_LARGE",
      "FST_FILES_LIMIT",
    ]).toContain(String((res.json() as { code?: string }).code ?? ""));
    expect(uploadLeftovers()).toEqual([]);
    expect(storedAttachmentCount()).toBe(0);
  });

  it("unlinks the first file's temp when a malformed multipart stream aborts", async () => {
    // A multipart body whose second part has too many fields trips the
    // fields limit after the first valid file was already streamed.
    const fields = Array.from({ length: 11 }, (_, index) => ({
      name: `field${index}`,
      body: `value-${index}`,
    }));
    const { payload, contentType } = multipart([
      { filename: "valid.bin", body: "valid" },
      ...fields,
    ]);
    const res = await upload(payload, contentType);
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(uploadLeftovers()).toEqual([]);
    expect(storedAttachmentCount()).toBe(0);
  });
});
