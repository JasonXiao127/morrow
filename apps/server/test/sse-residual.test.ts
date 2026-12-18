/**
 * SSE residual replay hardening:
 *  - pruned activity rows between cursor and oldest retained row trigger a
 *    resync instead of silently skipping the gap;
 *  - oversized replay payloads (e.g. large notes snapshots) trigger one
 *    resync instead of writing hundreds of MiB synchronously;
 *  - trailing junk after a cursor number is malformed.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "@morrow/db";
import { newId } from "@morrow/shared";
import { resetConfigCache } from "../src/config.js";
import { buildApp } from "../src/index.js";
import {
  pruneActivity,
  recordActivity,
  type ActivityDb,
} from "../src/activity.js";
import {
  connectedSseClients,
  REPLAY_MAX_BYTES,
  resolveSseCursor,
  visibleBacklogExceedsReplayMax,
} from "../src/sse.js";

const PASSWORD = "correct-horse-battery-staple-sse-residual-01";
const SETUP_TOKEN = "test-setup-token-sse-residual-01";

let dir = "";
let app: FastifyInstance;
let baseUrl = "";
let cookie = "";
let ownerId = "";
const savedEnv: Record<string, string | undefined> = {};

interface Stream {
  text: () => string;
  headers: () => http.IncomingHttpHeaders;
  waitFor: (needle: string, timeoutMs?: number) => Promise<string>;
  destroy: () => void;
}

function openStream(lastEventId?: string): Stream {
  let buffer = "";
  let responseHeaders: http.IncomingHttpHeaders = {};
  const waiters = new Set<() => void>();
  const notify = () => {
    for (const waiter of [...waiters]) waiter();
  };
  const headers: Record<string, string> = {
    cookie,
    accept: "text/event-stream",
  };
  if (lastEventId !== undefined) headers["last-event-id"] = lastEventId;
  const request = http.get(
    `${baseUrl}/api/events`,
    { headers },
    (response) => {
      responseHeaders = response.headers;
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        buffer += chunk;
        notify();
      });
    },
  );
  request.on("error", () => {
    // destroy() from test teardown is expected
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
            `stream did not receive ${needle}; got ${buffer.slice(0, 600)}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      waiters.add(check);
    });
  };
  return {
    text: () => buffer,
    headers: () => responseHeaders,
    waitFor,
    destroy: () => request.destroy(),
  };
}

function activitySeqs(text: string): number[] {
  return [...text.matchAll(/"v":1,"id":"(\d+)"/g)].map((m) => Number(m[1]));
}

async function settle(): Promise<void> {
  await vi.waitFor(() => expect(connectedSseClients()).toBe(0), {
    timeout: 5_000,
  });
}

function clearActivity(): void {
  getDb().prepare("DELETE FROM activity").run();
}

function seedActivityRows(
  count: number,
  options: { before?: string | null; after?: string | null; prefix?: string } = {},
): number[] {
  const db = getDb();
  const now = new Date().toISOString();
  const before = options.before ?? null;
  const after = options.after ?? '{"rev":1}';
  const prefix = options.prefix ?? "row";
  const stmt = db.prepare(
    `INSERT INTO activity
       (actor, actor_id, action, entity_type, entity_id, before_json, after_json, summary, created_at)
     VALUES ('owner', ?, 'task.update', 'task', ?, ?, ?, ?, ?)`,
  );
  const insert = db.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      stmt.run(ownerId, `${prefix}-${i}`, before, after, `seed ${prefix}-${i}`, now);
    }
  });
  insert();
  return (
    db
      .prepare("SELECT seq FROM activity ORDER BY seq ASC")
      .all() as Array<{ seq: number }>
  ).map((row) => row.seq);
}

beforeAll(async () => {
  for (const key of ["DATABASE_PATH", "SETUP_TOKEN", "APP_URL", "SECRETS_DIR"]) {
    savedEnv[key] = process.env[key];
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow-sse-residual-"));
  process.env["DATABASE_PATH"] = path.join(dir, "morrow.db");
  process.env["SETUP_TOKEN"] = SETUP_TOKEN;
  process.env["APP_URL"] = "http://127.0.0.1:3000";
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
  ownerId = (setup.json() as { user: { id: string } }).user.id;
  cookie = String(setup.headers["set-cookie"]).split(";")[0] as string;
  baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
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

describe("resolveSseCursor strict validation", () => {
  it("rejects trailing junk while preserving documented fractional truncation", () => {
    expect(resolveSseCursor("12abc", 42)).toEqual({
      cursor: 42,
      replay: false,
      resync: "malformed_cursor",
    });
    expect(resolveSseCursor("12.9", 42)).toEqual({ cursor: 12, replay: true });
  });
});

describe("SSE replay pruning and byte budget", () => {
  it("emits resync cursor_expired when the requested cursor is older than oldest retained activity", async () => {
    clearActivity();
    const seqs = seedActivityRows(10, { prefix: "prune" });
    expect(seqs).toHaveLength(10);
    const prunedSeqs = seqs.slice(0, 5);
    getDb()
      .prepare(
        `DELETE FROM activity WHERE seq IN (${prunedSeqs.map(() => "?").join(",")})`,
      )
      .run(...prunedSeqs);
    const cursor = seqs[1]!; // already pruned
    const maxSeq = seqs[9]!;
    const stream = openStream(String(cursor));
    try {
      const text = await stream.waitFor("event: resync");
      expect(text).toContain('"reason":"cursor_expired"');
      expect(text).toContain(`"cursor":${maxSeq}`);
      expect(activitySeqs(text)).toEqual([]);

      const id = newId();
      const created = await app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: { cookie },
        payload: { id, title: "After pruned resync" },
      });
      expect(created.statusCode).toBe(201);
      await stream.waitFor(id);
    } finally {
      stream.destroy();
    }
    await settle();
  });

  it("emits cursor_expired when a preserved old list.delete row hides a pruned gap", async () => {
    clearActivity();
    const db = getDb() as unknown as ActivityDb;
    const listId = newId();
    const old = "2024-01-01T00:00:00.000Z";
    const cutoff = "2025-01-01T00:00:00.000Z";
    const recent = new Date().toISOString();
    db.prepare(
      `INSERT INTO lists
         (id, user_id, name, sort_key, is_inbox, rev, created_at, updated_at, deleted_at)
       VALUES (?, ?, 'Trashed', 'V00000000000000', 0, 2, ?, ?, ?)`,
    ).run(listId, ownerId, old, old, old);
    const preservedSeq = recordActivity(db, {
      actor: "owner",
      actorId: ownerId,
      userId: ownerId,
      action: "list.delete",
      entityType: "list",
      entityId: listId,
      before: { id: listId, memberTaskIds: [] },
      createdAt: old,
    });
    const prunedSeqs: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      prunedSeqs.push(
        recordActivity(db, {
          actor: "owner",
          actorId: ownerId,
          userId: ownerId,
          action: "task.update",
          entityType: "task",
          entityId: `pruned-${i}`,
          before: { id: `pruned-${i}`, rev: 1 },
          after: { id: `pruned-${i}`, rev: 2 },
          createdAt: old,
        }),
      );
    }
    const newerSeq = recordActivity(db, {
      actor: "owner",
      actorId: ownerId,
      userId: ownerId,
      action: "task.update",
      entityType: "task",
      entityId: "newer",
      before: { id: "newer", rev: 1 },
      after: { id: "newer", rev: 2 },
      createdAt: recent,
    });
    expect(pruneActivity(db, { before: cutoff })).toBe(prunedSeqs.length);
    const cursor = prunedSeqs[0]!;
    expect(preservedSeq).toBeLessThanOrEqual(cursor);
    expect(newerSeq).toBeGreaterThan(cursor + 1);

    const stream = openStream(String(cursor));
    try {
      const text = await stream.waitFor("event: resync");
      expect(text).toContain('"reason":"cursor_expired"');
      expect(text).toContain(`"cursor":${newerSeq}`);
      expect(activitySeqs(text)).toEqual([]);
    } finally {
      stream.destroy();
      db.prepare("DELETE FROM lists WHERE id = ?").run(listId);
    }
    await settle();
  });

  it("resyncs instead of replaying a backlog whose serialized bytes exceed the budget", async () => {
    clearActivity();
    const marker = "LARGE-ROW-MARKER";
    const snapshot = JSON.stringify({
      id: newId(),
      rev: 1,
      notes: `${marker}-${"x".repeat(100_000)}`,
    });
    // 30 rows x ~2 x 100 KB snapshots ~= 6 MB > REPLAY_MAX_BYTES (4 MiB).
    const seqs = seedActivityRows(30, {
      before: snapshot,
      after: snapshot,
      prefix: "large",
    });
    expect(seqs).toHaveLength(30);
    const cursor = seqs[0]! - 1;
    expect(visibleBacklogExceedsReplayMax(cursor, ownerId)).toBe(true);
    expect(visibleBacklogExceedsReplayMax(cursor, null, { maxBytes: REPLAY_MAX_BYTES * 10 })).toBe(false);
    const maxSeq = seqs[seqs.length - 1]!;
    const stream = openStream(String(cursor));
    try {
      const text = await stream.waitFor("event: resync");
      expect(text).toContain('"reason":"replay_truncated"');
      expect(text).toContain(`"cursor":${maxSeq}`);
      expect(text).not.toContain(marker);
      expect(activitySeqs(text)).toEqual([]);
      expect(text.length).toBeLessThan(100_000);

      const id = newId();
      const created = await app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: { cookie },
        payload: { id, title: "After byte-budget resync" },
      });
      expect(created.statusCode).toBe(201);
      await stream.waitFor(id);
    } finally {
      stream.destroy();
    }
    await settle();
  });

  it("re-issues the rolling session cookie on a hijacked SSE connect", async () => {
    const db = getDb();
    const session = db
      .prepare("SELECT id FROM sessions ORDER BY created_at ASC LIMIT 1")
      .get() as { id: string };
    const now = Date.now();
    const nearExpiry = new Date(now + 60_000).toISOString();
    const absolute = new Date(now + 30 * 24 * 3600 * 1000).toISOString();
    db.prepare(
      "UPDATE sessions SET last_seen_at = ?, expires_at = ?, absolute_expires_at = ? WHERE id = ?",
    ).run(
      new Date(now - 30_000).toISOString(),
      nearExpiry,
      absolute,
      session.id,
    );

    const stream = openStream();
    try {
      const text = await stream.waitFor("event: hello");
      expect(text).toContain("event: hello");
      const raw = stream.headers()["set-cookie"];
      const first = Array.isArray(raw) ? raw[0] : raw;
      expect(first).toBeTruthy();
      const setCookie = String(first);
      expect(setCookie).toContain("reminders_session=");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");
      const maxAge = /Max-Age=(\d+)/i.exec(setCookie);
      expect(maxAge).toBeTruthy();
      expect(Number(maxAge![1])).toBeGreaterThan(6 * 24 * 3600);
      const row = db
        .prepare("SELECT expires_at FROM sessions WHERE id = ?")
        .get(session.id) as { expires_at: string };
      expect(Date.parse(row.expires_at)).toBeGreaterThan(
        Date.parse(nearExpiry) + 24 * 3600 * 1000,
      );
    } finally {
      stream.destroy();
    }
    await settle();
  });
});
