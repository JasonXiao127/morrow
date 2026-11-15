/**
 * Attachment lifecycle on purge (D3).
 *
 * Deleting a task cascades its `attachments` rows but leaves the bytes in
 * ATTACHMENTS_DIR: an unreferenced file that no endpoint can reach and no
 * backup can restore. Purging from trash is the point of no return, so it has
 * to unlink them.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb, getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";

const PASSWORD = "correct-horse-battery-staple-attach-01";
const SETUP_TOKEN = "test-setup-token-attach-01";

let dir = "";
let app: FastifyInstance;
let cookie = "";
const savedEnv: Record<string, string | undefined> = {};

function api(
  method: string,
  url: string,
  opts: { payload?: unknown; headers?: Record<string, string> } = {},
) {
  return app.inject({
    method: method as "GET",
    url,
    headers: { cookie, ...(opts.headers ?? {}) },
    payload: opts.payload,
  });
}

async function upload(taskId: string): Promise<string> {
  const boundary = "----morrow-attach-purge";
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="note.txt"\r\nContent-Type: text/plain\r\n\r\n`,
    ),
    Buffer.from("attachment body"),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await api("POST", `/api/tasks/${taskId}/attachments`, {
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: body,
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { id: string }).id;
}

beforeAll(async () => {
  for (const k of [
    "DATABASE_PATH",
    "SETUP_TOKEN",
    "APP_URL",
    "SECRETS_DIR",
    "ATTACHMENTS_DIR",
  ]) {
    savedEnv[k] = process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-attach-"));
  process.env["DATABASE_PATH"] = join(dir, "morrow.db");
  process.env["ATTACHMENTS_DIR"] = join(dir, "attachments");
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
  cookie = String(setup.headers["set-cookie"]).split(";")[0] as string;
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

describe("task purge", () => {
  it("unlinks attachment bytes after the row is deleted", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Has an attachment" },
    });
    expect(created.statusCode).toBe(201);
    const etag = String(created.headers["etag"]);
    const attachmentId = await upload(id);

    const row = getDb()
      .prepare("SELECT storage_path FROM attachments WHERE id = ?")
      .get(attachmentId) as { storage_path: string };
    expect(existsSync(row.storage_path)).toBe(true);

    const deleted = await api("DELETE", `/api/tasks/${id}`, {
      headers: { "if-match": etag },
    });
    expect(deleted.statusCode).toBe(200);
    // Trashing keeps the file: the task can still be restored.
    expect(existsSync(row.storage_path)).toBe(true);

    const stepUp = await api("POST", "/api/auth/password", {
      payload: { password: PASSWORD },
    });
    expect(stepUp.statusCode).toBe(200);
    const purged = await api("DELETE", `/api/trash/tasks/${id}`);
    expect(purged.statusCode).toBe(200);

    expect(
      getDb().prepare("SELECT COUNT(*) AS n FROM attachments WHERE id = ?").get(attachmentId),
    ).toEqual({ n: 0 });
    expect(existsSync(row.storage_path)).toBe(false);
  });

  it("still purges when the file already disappeared", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Missing file" },
    });
    const etag = String(created.headers["etag"]);
    const attachmentId = await upload(id);
    const row = getDb()
      .prepare("SELECT storage_path FROM attachments WHERE id = ?")
      .get(attachmentId) as { storage_path: string };
    rmSync(row.storage_path, { force: true });

    await api("DELETE", `/api/tasks/${id}`, { headers: { "if-match": etag } });
    const stepUp = await api("POST", "/api/auth/password", {
      payload: { password: PASSWORD },
    });
    expect(stepUp.statusCode).toBe(200);
    const purged = await api("DELETE", `/api/trash/tasks/${id}`);
    expect(purged.statusCode).toBe(200);
    expect(
      getDb().prepare("SELECT COUNT(*) AS n FROM attachments WHERE id = ?").get(attachmentId),
    ).toEqual({ n: 0 });
  });
});
