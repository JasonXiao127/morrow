/**
 * Phase 3 protocol polish: Idempotency-Key format/conflict gates on tags,
 * subtasks, attachments, daily notes and plan-my-day; client-UUID replay
 * semantics; RFC If-Match `*`/list forms (weak still 412); conditional GETs
 * and download ETags; CalDAV wildcard-parser scoping; hourly attachment
 * sweep wiring; Hermes disconnect proposal suppression.
 */
import crypto from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { closeDb, getDb, openDatabase } from "@morrow/db";
import { newId } from "@morrow/shared";
import { TaskStore } from "@morrow/agent";
import { resolveAttachmentsDir } from "../src/attachments.js";
import { resetConfigCache } from "../src/config.js";
import * as hermesRoutes from "../src/routesHermes.js";
import { runSchedulerTick } from "../src/scheduler.js";
import { buildApp } from "../src/index.js";

const PASSWORD = "correct-horse-battery-staple-phase3";
const SETUP_TOKEN = "test-setup-token-phase3-01";
const LONG_KEY = "x".repeat(129);

let dir = "";
let app: FastifyInstance;
let cookie = "";
let caldavBasic = "";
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
  } = {},
) {
  return app.inject({
    method: method as "GET",
    url,
    headers: { cookie, ...(opts.headers ?? {}) },
    payload: opts.payload,
  });
}

async function makeTask(title: string): Promise<string> {
  const res = await api("POST", "/api/tasks", {
    payload: { id: newId(), title },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { id: string }).id;
}

function uploadAttachment(
  taskId: string,
  body: string,
  opts: { filename?: string; key?: string } = {},
) {
  const boundary = `----phase3-${crypto.randomUUID()}`;
  const payload = [
    `--${boundary}`,
    `Content-Disposition: form-data; name="file"; filename="${opts.filename ?? "note.txt"}"`,
    "Content-Type: text/plain",
    "",
    body,
    `--${boundary}--`,
    "",
  ].join("\r\n");
  return app.inject({
    method: "POST",
    url: `/api/tasks/${taskId}/attachments`,
    headers: {
      cookie,
      "content-type": `multipart/form-data; boundary=${boundary}`,
      ...(opts.key ? { "idempotency-key": opts.key } : {}),
    },
    payload,
  });
}

function attachmentCount(taskId: string): number {
  const row = getDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM attachments WHERE task_id = ? AND deleted_at IS NULL",
    )
    .get(taskId) as { n: number };
  return row.n;
}

function proposalCount(): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM proposals")
    .get() as { n: number };
  return row.n;
}

beforeAll(async () => {
  for (const k of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[k] = process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), "morrow-phase3-"));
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
    payload: { name: "Phase3 CalDAV", kind: "caldav" },
  });
  expect(token.statusCode).toBe(201);
  const caldavToken = (token.json() as { token: string }).token;
  caldavBasic = `Basic ${Buffer.from(`owner:${caldavToken}`).toString("base64")}`;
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

describe("Idempotency-Key format gates (400 invalid_idempotency_key)", () => {
  it("POST /api/tags with a 129-char key writes nothing", async () => {
    const res = await api("POST", "/api/tags", {
      payload: { name: "Phase3InvalidKeyTag" },
      headers: { "idempotency-key": LONG_KEY },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code?: string }).code).toBe(
      "invalid_idempotency_key",
    );
    const list = await api("GET", "/api/tags");
    const names = (list.json() as { tags: Array<{ name: string }> }).tags.map(
      (t) => t.name,
    );
    expect(names).not.toContain("Phase3InvalidKeyTag");
  });

  it("POST subtasks with a 129-char key writes nothing", async () => {
    const taskId = await makeTask("Phase3 subtask gate task");
    const res = await api("POST", `/api/tasks/${taskId}/subtasks`, {
      payload: { title: "should not exist" },
      headers: { "idempotency-key": LONG_KEY },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code?: string }).code).toBe(
      "invalid_idempotency_key",
    );
    const list = await api("GET", `/api/tasks/${taskId}/subtasks`);
    expect(
      (list.json() as { subtasks: unknown[] }).subtasks,
    ).toHaveLength(0);
  });

  it("attachment upload with a 129-char key writes nothing", async () => {
    const taskId = await makeTask("Phase3 attachment gate task");
    const res = await uploadAttachment(taskId, "nope", { key: LONG_KEY });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code?: string }).code).toBe(
      "invalid_idempotency_key",
    );
    expect(attachmentCount(taskId)).toBe(0);
  });

  it("PUT daily-notes with a 129-char key writes nothing", async () => {
    const res = await api("PUT", "/api/daily-notes/2026-06-01", {
      payload: { content: "must not save" },
      headers: { "idempotency-key": LONG_KEY },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code?: string }).code).toBe(
      "invalid_idempotency_key",
    );
    const got = await api("GET", "/api/daily-notes/2026-06-01");
    expect((got.json() as { content: string; rev: number }).content).toBe("");
    expect((got.json() as { rev: number }).rev).toBe(0);
  });

  it("POST plan-my-day with a 129-char key creates no proposal", async () => {
    await makeTask("Phase3 plan gate task");
    const before = proposalCount();
    const res = await api("POST", "/api/assistant/plan-my-day", {
      payload: { timezone: "UTC" },
      headers: { "idempotency-key": LONG_KEY },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code?: string }).code).toBe(
      "invalid_idempotency_key",
    );
    expect(proposalCount()).toBe(before);
  });
});

describe("Idempotency-Key replay and conflicts", () => {
  it("tags: same key+payload replays, same key+different payload 409s", async () => {
    const headers = { "idempotency-key": "tag-key-1" };
    const first = await api("POST", "/api/tags", {
      payload: { name: "Phase3TagAlpha" },
      headers,
    });
    expect(first.statusCode).toBe(201);
    const id = (first.json() as { id: string }).id;
    const retry = await api("POST", "/api/tags", {
      payload: { name: "Phase3TagAlpha" },
      headers,
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect((retry.json() as { id: string }).id).toBe(id);
    const conflict = await api("POST", "/api/tags", {
      payload: { name: "Phase3TagBeta" },
      headers,
    });
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );
  });

  it("tags: key recorded on UUID replay gates later different payloads; no key keeps 200", async () => {
    const id = newId();
    const created = await api("POST", "/api/tags", {
      payload: { id, name: "Phase3UuidOrig" },
    });
    expect(created.statusCode).toBe(201);
    const headers = { "idempotency-key": "tag-uuid-key-1" };
    const replayed = await api("POST", "/api/tags", {
      payload: { id, name: "Phase3UuidDiff" },
      headers,
    });
    expect(replayed.statusCode).toBe(200);
    expect((replayed.json() as { name: string }).name).toBe("Phase3UuidOrig");
    const conflict = await api("POST", "/api/tags", {
      payload: { id, name: "Phase3UuidDiff2" },
      headers,
    });
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );
    const noKey = await api("POST", "/api/tags", {
      payload: { id, name: "Phase3UuidAnything" },
    });
    expect(noKey.statusCode).toBe(200);
    expect((noKey.json() as { name: string }).name).toBe("Phase3UuidOrig");
  });

  it("subtasks: same key+payload replays, different payload 409s; UUID+key records", async () => {
    const taskId = await makeTask("Phase3 subtask replay task");
    const headers = { "idempotency-key": "sub-key-1" };
    const first = await api("POST", `/api/tasks/${taskId}/subtasks`, {
      payload: { title: "Phase3SubOne" },
      headers,
    });
    expect(first.statusCode).toBe(201);
    const id = (first.json() as { id: string }).id;
    const retry = await api("POST", `/api/tasks/${taskId}/subtasks`, {
      payload: { title: "Phase3SubOne" },
      headers,
    });
    expect(retry.statusCode).toBe(200);
    expect((retry.json() as { id: string }).id).toBe(id);
    const conflict = await api("POST", `/api/tasks/${taskId}/subtasks`, {
      payload: { title: "Phase3SubTwo" },
      headers,
    });
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );
    expect(
      (
        await api("GET", `/api/tasks/${taskId}/subtasks`)
      ).json() as { subtasks: unknown[] },
    ).toMatchObject({ subtasks: [expect.anything()] });
    const list = await api("GET", `/api/tasks/${taskId}/subtasks`);
    expect(
      (list.json() as { subtasks: unknown[] }).subtasks,
    ).toHaveLength(1);

    // Client-UUID replay records the key: a later different payload under
    // the same key conflicts instead of silently returning the original.
    const uuid = newId();
    const created = await api("POST", `/api/tasks/${taskId}/subtasks`, {
      payload: { id: uuid, title: "Phase3SubUuidOrig" },
    });
    expect(created.statusCode).toBe(201);
    const uuidHeaders = { "idempotency-key": "sub-uuid-key-1" };
    const replayed = await api("POST", `/api/tasks/${taskId}/subtasks`, {
      payload: { id: uuid, title: "Phase3SubUuidDiff" },
      headers: uuidHeaders,
    });
    expect(replayed.statusCode).toBe(200);
    expect((replayed.json() as { title: string }).title).toBe(
      "Phase3SubUuidOrig",
    );
    const uuidConflict = await api("POST", `/api/tasks/${taskId}/subtasks`, {
      payload: { id: uuid, title: "Phase3SubUuidDiff2" },
      headers: uuidHeaders,
    });
    expect(uuidConflict.statusCode).toBe(409);
    expect((uuidConflict.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );
    const noKey = await api("POST", `/api/tasks/${taskId}/subtasks`, {
      payload: { id: uuid, title: "Phase3SubUuidAnything" },
    });
    expect(noKey.statusCode).toBe(200);
    expect((noKey.json() as { title: string }).title).toBe(
      "Phase3SubUuidOrig",
    );
  });

  it("attachments: same key+bytes replays the row, different bytes 409, no duplicate file", async () => {
    const taskId = await makeTask("Phase3 attachment replay task");
    const first = await uploadAttachment(taskId, "phase3-att-body", {
      key: "att-key-1",
    });
    expect(first.statusCode).toBe(201);
    const id = (first.json() as { id: string }).id;
    const retry = await uploadAttachment(taskId, "phase3-att-body", {
      key: "att-key-1",
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect((retry.json() as { id: string }).id).toBe(id);
    expect(attachmentCount(taskId)).toBe(1);
    const conflict = await uploadAttachment(taskId, "phase3-att-other", {
      key: "att-key-1",
    });
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );
    expect(attachmentCount(taskId)).toBe(1);
    const leftovers = readdirSync(resolveAttachmentsDir()).filter((name) =>
      name.startsWith(".upload-"),
    );
    expect(leftovers).toEqual([]);
  });

  it("lists: key gate runs before UUID replay", async () => {
    const headers = { "idempotency-key": "list-key-1" };
    const first = await api("POST", "/api/lists", {
      payload: { name: "Phase3ListKey1" },
      headers,
    });
    expect(first.statusCode).toBe(201);
    const conflict = await api("POST", "/api/lists", {
      payload: { name: "Phase3ListKey2" },
      headers,
    });
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );

    const uuid = newId();
    const created = await api("POST", "/api/lists", {
      payload: { id: uuid, name: "Phase3ListUuidOrig" },
    });
    expect(created.statusCode).toBe(201);
    const uuidHeaders = { "idempotency-key": "list-uuid-key-1" };
    const replayed = await api("POST", "/api/lists", {
      payload: { id: uuid, name: "Phase3ListUuidDiff" },
      headers: uuidHeaders,
    });
    expect(replayed.statusCode).toBe(200);
    expect((replayed.json() as { name: string }).name).toBe(
      "Phase3ListUuidOrig",
    );
    const uuidConflict = await api("POST", "/api/lists", {
      payload: { id: uuid, name: "Phase3ListUuidDiff2" },
      headers: uuidHeaders,
    });
    expect(uuidConflict.statusCode).toBe(409);
    expect((uuidConflict.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );
  });

  it("lists: create payload hash covers id and sortKey", async () => {
    const headers = { "idempotency-key": "list-hash-key-1" };
    const first = await api("POST", "/api/lists", {
      payload: { name: "ListHashPayload" },
      headers,
    });
    expect(first.statusCode).toBe(201);
    const firstId = (first.json() as { id: string }).id;

    const replay = await api("POST", "/api/lists", {
      payload: { name: "ListHashPayload" },
      headers,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect((replay.json() as { id: string }).id).toBe(firstId);

    const sortKeyConflict = await api("POST", "/api/lists", {
      payload: { name: "ListHashPayload", sortKey: "Z999" },
      headers,
    });
    expect(sortKeyConflict.statusCode).toBe(409);
    expect((sortKeyConflict.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );

    const idConflict = await api("POST", "/api/lists", {
      payload: { id: newId(), name: "ListHashPayload" },
      headers,
    });
    expect(idConflict.statusCode).toBe(409);
    expect((idConflict.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );
  });

  it("lists: replays pre-v3 operation rows whose hash omitted id/sortKey", async () => {
    const key = "list-legacy-v2-key-1";
    const headers = { "idempotency-key": key };
    const payload = { name: "LegacyV2List" };
    const first = await api("POST", "/api/lists", { payload, headers });
    expect(first.statusCode).toBe(201);
    const firstId = (first.json() as { id: string }).id;
    const legacyHash = `v2:${crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          name: "LegacyV2List",
          color: null,
          icon: null,
          mode: "tasks",
          pinned: 0,
          pinnedOrder: null,
          headerNote: null,
          headerNoteCollapsed: false,
        }),
      )
      .digest("hex")}`;
    const op = getDb()
      .prepare("SELECT op_id FROM operations WHERE op_id LIKE ?")
      .get(`%:${key}`) as { op_id: string } | undefined;
    expect(op).toBeTruthy();
    getDb()
      .prepare("UPDATE operations SET payload_hash = ? WHERE op_id = ?")
      .run(legacyHash, op!.op_id);

    const replay = await api("POST", "/api/lists", { payload, headers });
    expect(replay.statusCode).toBe(200);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect((replay.json() as { id: string }).id).toBe(firstId);

    const conflict = await api("POST", "/api/lists", {
      payload: { name: "LegacyV2ListChanged" },
      headers,
    });
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );
  });

  it("plan-my-day: same key replays the prior proposal, different payload 409s", async () => {
    await makeTask("Phase3 plan replay task");
    const headers = { "idempotency-key": "plan-key-1" };
    const first = await api("POST", "/api/assistant/plan-my-day", {
      payload: { timezone: "UTC" },
      headers,
    });
    expect(first.statusCode).toBe(200);
    const proposalId = (
      first.json() as { proposal: { id: string } | null }
    ).proposal?.id;
    expect(proposalId).toBeTruthy();
    const before = proposalCount();
    const retry = await api("POST", "/api/assistant/plan-my-day", {
      payload: { timezone: "UTC" },
      headers,
    });
    expect(retry.statusCode).toBe(200);
    expect(
      (retry.json() as { proposal: { id: string } | null }).proposal?.id,
    ).toBe(proposalId);
    expect(proposalCount()).toBe(before);
    const conflict = await api("POST", "/api/assistant/plan-my-day", {
      payload: { timezone: "America/New_York" },
      headers,
    });
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );
    expect(proposalCount()).toBe(before);
  });

  it("daily notes: same key+payload replays before a stale If-Match; different payload 409s", async () => {
    const date = "2026-06-02";
    const base = await api("PUT", `/api/daily-notes/${date}`, {
      payload: { content: "v1" },
    });
    expect(base.statusCode).toBe(200);
    expect(base.json()).toMatchObject({ content: "v1", rev: 1 });

    const headers = {
      "idempotency-key": "daily-note-key-1",
      "if-match": '"rev-1"',
    };
    const first = await api("PUT", `/api/daily-notes/${date}`, {
      payload: { content: "v2" },
      headers,
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ content: "v2", rev: 2 });
    expect(first.headers.etag).toBe('"rev-2"');

    // A lost-response retry still carries the original (now stale) rev-1
    // If-Match; the key-store replay must win over the 412 precondition.
    const retry = await api("PUT", `/api/daily-notes/${date}`, {
      payload: { content: "v2" },
      headers,
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(retry.headers.etag).toBe('"rev-2"');
    expect(retry.json()).toMatchObject({ content: "v2", rev: 2 });

    const conflict = await api("PUT", `/api/daily-notes/${date}`, {
      payload: { content: "different" },
      headers,
    });
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as { code?: string }).code).toBe(
      "idempotency_conflict",
    );
    const after = await api("GET", `/api/daily-notes/${date}`);
    expect(after.json()).toMatchObject({ content: "v2", rev: 2 });

    const clearHeaders = {
      "idempotency-key": "daily-note-key-delete-1",
      "if-match": '"rev-2"',
    };
    const cleared = await api("PUT", `/api/daily-notes/${date}`, {
      payload: { content: "   " },
      headers: clearHeaders,
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({
      date,
      content: "",
      rev: 0,
      updatedAt: null,
    });
    const clearRetry = await api("PUT", `/api/daily-notes/${date}`, {
      payload: { content: "   " },
      headers: clearHeaders,
    });
    expect(clearRetry.statusCode).toBe(200);
    expect(clearRetry.headers["idempotent-replayed"]).toBe("true");
    expect(clearRetry.headers.etag).toBe('"rev-0"');
    expect(clearRetry.json()).toEqual({
      date,
      content: "",
      rev: 0,
      updatedAt: null,
    });
  });
});

describe("RFC If-Match forms on REST", () => {
  it("accepts *, comma lists (any match), and keeps exact single-tag semantics; weak is 412", async () => {
    const id = newId();
    const created = await api("POST", "/api/tasks", {
      payload: { id, title: "Phase3 IfMatch task" },
    });
    expect(created.statusCode).toBe(201);
    const star = await api("PATCH", `/api/tasks/${id}`, {
      payload: { title: "Phase3 IfMatch v2" },
      headers: { "if-match": "*" },
    });
    expect(star.statusCode).toBe(200);
    expect(star.headers["etag"]).toBe('"rev-2"');
    const list = await api("PATCH", `/api/tasks/${id}`, {
      payload: { title: "Phase3 IfMatch v3" },
      headers: { "if-match": '"rev-1", "rev-2"' },
    });
    expect(list.statusCode).toBe(200);
    expect(list.headers["etag"]).toBe('"rev-3"');
    const weak = await api("PATCH", `/api/tasks/${id}`, {
      payload: { title: "Phase3 IfMatch weak" },
      headers: { "if-match": 'W/"rev-3"' },
    });
    expect(weak.statusCode).toBe(412);
    expect((weak.json() as { code?: string }).code).toBe("stale_revision");
    expect(weak.headers["etag"]).toBe('"rev-3"');
    const noMatch = await api("PATCH", `/api/tasks/${id}`, {
      payload: { title: "Phase3 IfMatch none" },
      headers: { "if-match": '"rev-1", "rev-2"' },
    });
    expect(noMatch.statusCode).toBe(412);
  });

  it("complete and snooze accept the wildcard/list forms", async () => {
    const completeId = await makeTask("Phase3 complete star");
    const completed = await api("POST", `/api/tasks/${completeId}/complete`, {
      payload: {},
      headers: { "if-match": "*" },
    });
    expect(completed.statusCode).toBe(200);
    expect(
      (completed.json() as { status?: string }).status,
    ).toBe("done");

    const snoozeId = await makeTask("Phase3 snooze list");
    const until = new Date(Date.now() + 7_200_000).toISOString();
    const snoozed = await api("POST", `/api/tasks/${snoozeId}/snooze`, {
      payload: { until },
      headers: { "if-match": '"rev-99", "rev-1"' },
    });
    expect(snoozed.statusCode).toBe(200);
    expect(snoozed.headers["etag"]).toBe('"rev-2"');
  });
});

describe("conditional GETs and ETag polish", () => {
  it("GET /api/tasks/:id honors If-None-Match (exact, list, *) with 304", async () => {
    const id = await makeTask("Phase3 conditional task");
    const exact = await api("GET", `/api/tasks/${id}`, {
      headers: { "if-none-match": '"rev-1"' },
    });
    expect(exact.statusCode).toBe(304);
    expect(exact.headers["etag"]).toBe('"rev-1"');
    expect(exact.body).toBe("");
    const star = await api("GET", `/api/tasks/${id}`, {
      headers: { "if-none-match": "*" },
    });
    expect(star.statusCode).toBe(304);
    const list = await api("GET", `/api/tasks/${id}`, {
      headers: { "if-none-match": '"rev-42", "rev-1"' },
    });
    expect(list.statusCode).toBe(304);
    const stale = await api("GET", `/api/tasks/${id}`, {
      headers: { "if-none-match": '"rev-42"' },
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.headers["etag"]).toBe('"rev-1"');
  });

  it("subtask PATCH/DELETE and tag DELETE return ETag from the body rev", async () => {
    const taskId = await makeTask("Phase3 etag subtask task");
    const sub = await api("POST", `/api/tasks/${taskId}/subtasks`, {
      payload: { title: "Phase3 etag subtask" },
    });
    expect(sub.statusCode).toBe(201);
    const subId = (sub.json() as { id: string }).id;
    const patched = await api("PATCH", `/api/subtasks/${subId}`, {
      payload: { done: true },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.headers["etag"]).toBe('"rev-2"');
    const removed = await api("DELETE", `/api/subtasks/${subId}`);
    expect(removed.statusCode).toBe(200);
    expect(removed.headers["etag"]).toBe('"rev-3"');
    expect((removed.json() as { rev?: number }).rev).toBe(3);

    const tag = await api("POST", "/api/tags", {
      payload: { name: "Phase3TagDeleteEtag" },
    });
    expect(tag.statusCode).toBe(201);
    const tagId = (tag.json() as { id: string }).id;
    const deleted = await api("DELETE", `/api/tags/${tagId}`, {
      headers: { "if-match": '"rev-1"' },
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.headers["etag"]).toBe('"rev-2"');
    expect((deleted.json() as { rev?: number }).rev).toBe(2);
  });

  it("attachment download sends the sha256 ETag and honors If-None-Match", async () => {
    const taskId = await makeTask("Phase3 download etag task");
    const uploaded = await uploadAttachment(taskId, "phase3-download-body");
    expect(uploaded.statusCode).toBe(201);
    const att = uploaded.json() as { id: string; sha256: string };
    const expectedEtag = `"${att.sha256}"`;
    const download = await api("GET", `/api/attachments/${att.id}/download`);
    expect(download.statusCode).toBe(200);
    expect(download.headers["etag"]).toBe(expectedEtag);
    expect(download.body).toBe("phase3-download-body");
    const cached = await api("GET", `/api/attachments/${att.id}/download`, {
      headers: { "if-none-match": expectedEtag },
    });
    expect(cached.statusCode).toBe(304);
    expect(cached.headers["etag"]).toBe(expectedEtag);
    expect(cached.body).toBe("");
    const other = await api("GET", `/api/attachments/${att.id}/download`, {
      headers: { "if-none-match": '"deadbeef"' },
    });
    expect(other.statusCode).toBe(200);
    expect(other.body).toBe("phase3-download-body");
  });
});

describe("CalDAV wildcard parser scoping", () => {
  it("REST text/plain -> 415 FST_ERR_CTP_INVALID_MEDIA_TYPE problem+json", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: { cookie, "content-type": "text/plain" },
      payload: "not json",
    });
    expect(res.statusCode).toBe(415);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect((res.json() as { code?: string }).code).toBe(
      "FST_ERR_CTP_INVALID_MEDIA_TYPE",
    );
  });

  it("CalDAV PUT with no Content-Type still sniffs and stores (201)", async () => {
    const body = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Phase3 test//EN",
      "BEGIN:VTODO",
      "UID:phase3-sniff@example.test",
      "SUMMARY:Phase3 sniffed PUT",
      "END:VTODO",
      "END:VCALENDAR",
    ].join("\r\n");
    const res = await app.inject({
      method: "PUT",
      url: "/caldav/calendars/inbox/phase3-sniff.ics",
      headers: { authorization: caldavBasic },
      payload: body,
    });
    expect(res.statusCode).toBe(201);
  });

  it("raw text/plain ICS import keeps working (handler-scoped exception)", async () => {
    const body = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Phase3 test//EN",
      "BEGIN:VTODO",
      "UID:phase3-import@example.test",
      "SUMMARY:Phase3 imported task",
      "END:VTODO",
      "END:VCALENDAR",
    ].join("\r\n");
    const res = await app.inject({
      method: "POST",
      url: "/api/import/ics",
      headers: { cookie, "content-type": "text/plain" },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
  });
});

describe("scheduler attachment sweep wiring", () => {
  it("hourly tick removes an aged .upload-* temp and keeps a fresh one", async () => {
    const sweepDir = mkdtempSync(join(tmpdir(), "morrow-phase3-sweep-"));
    const savedDir = process.env["ATTACHMENTS_DIR"];
    process.env["ATTACHMENTS_DIR"] = sweepDir;
    const database = openDatabase({ path: ":memory:" });
    try {
      const now = new Date("2026-06-01T12:00:00.000Z");
      const aged = join(sweepDir, ".upload-aged");
      const fresh = join(sweepDir, ".upload-fresh");
      writeFileSync(aged, "stale");
      writeFileSync(fresh, "inflight");
      const agedTime = new Date(now.getTime() - 2 * 60 * 60 * 1000);
      const freshTime = new Date(now.getTime() - 5 * 60 * 1000);
      utimesSync(aged, agedTime, agedTime);
      utimesSync(fresh, freshTime, freshTime);
      await runSchedulerTick(
        database.sqlite as never,
        { now, skipLease: true, send: false, digests: false },
      );
      expect(existsSync(aged)).toBe(false);
      expect(existsSync(fresh)).toBe(true);
    } finally {
      database.close();
      if (savedDir === undefined) delete process.env["ATTACHMENTS_DIR"];
      else process.env["ATTACHMENTS_DIR"] = savedDir;
      rmSync(sweepDir, { recursive: true, force: true });
    }
  });
});

describe("Hermes disconnect proposal suppression", () => {
  it("an aborted signal persists no proposal; a live signal does", async () => {
    const savedToken = process.env["SETUP_TOKEN"];
    process.env["SETUP_TOKEN"] = "test-setup-token-phase3-hermes-01";
    resetConfigCache();
    const database = openDatabase({ path: ":memory:" });
    try {
      const db = database.sqlite;
      const now = "2026-06-01T12:00:00.000Z";
      const userId = "01900000-0000-7000-8000-000000000001";
      const inboxId = "01900000-0000-7000-8000-000000000002";
      db.prepare(
        `INSERT INTO users (id, username, password_hash, timezone, rev, created_at, updated_at)
         VALUES (?, 'owner', 'not-used', 'UTC', 1, ?, ?)`,
      ).run(userId, now, now);
      db.prepare(
        `INSERT INTO lists (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at)
         VALUES (?, ?, 'Inbox', 'V00000000000000', 1, 1, ?, ?)`,
      ).run(inboxId, userId, now, now);
      // proposalFromResult reads the global DB handle via the store, so
      // point TaskStore at this handle directly.
      const store = new TaskStore(db as never, userId);
      const result = {
        reply: "hi",
        operations: [{ kind: "create_item", title: "Phase3 Hermes task" }],
      };
      const aborted = new AbortController();
      aborted.abort();
      const suppressed = await hermesRoutes.proposalFromResult(
        store,
        result,
        aborted.signal,
      );
      expect(suppressed).toBeNull();
      const countAfterAbort = db
        .prepare("SELECT COUNT(*) AS n FROM proposals")
        .get() as { n: number };
      expect(countAfterAbort.n).toBe(0);
      const live = new AbortController();
      const created = await hermesRoutes.proposalFromResult(
        store,
        result,
        live.signal,
      );
      expect(created).not.toBeNull();
      const countAfterLive = db
        .prepare("SELECT COUNT(*) AS n FROM proposals")
        .get() as { n: number };
      expect(countAfterLive.n).toBe(1);
    } finally {
      database.close();
      if (savedToken === undefined) delete process.env["SETUP_TOKEN"];
      else process.env["SETUP_TOKEN"] = savedToken;
      resetConfigCache();
    }
  });
});
